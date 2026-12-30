import type { SQL } from "bun";
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import type { Database, Raw, Rows } from "./database";
import { migrate } from "./migrations";

/** Who and what an outcome is about, read from the schedule and the attempt's request. */
export type OutcomeSubject = { scheduleId: number; schedule: string; repository: string; workflow: string };

/** A state change someone should hear about. Successes and rate-limit re-queues are not outcomes. */
export type StoreOutcome = OutcomeSubject &
  (
    | { type: "dispatch_failed"; attemptId: number; occurrenceId: number; state: "rejected" | "not_sent"; error: string | null }
    | { type: "needs_review"; attemptId: number }
    | { type: "missed"; /** The newest missed occurrence. */ occurrenceId: number; count: number }
    | { type: "run_failed"; attemptId: number; conclusion: string | null; htmlUrl: string | null; attempt?: number }
  );

/** A deployment run ended without success. */
type DeploymentOutcome = { type: "deployment_failed"; repository: string; workflow: string; title: string; runId: number; conclusion: string | null; htmlUrl: string; attempt?: number };
export type Outcome = StoreOutcome | DeploymentOutcome;

/**
 * `seen` is the event stream's revision after what happened: an answer whose request arrived no earlier shows it already.
 * An entry with `by` is news from the copy it names for the others, and pages are not told of it.
 */
export type Change = { resource: string; repository?: string; id?: number; key?: string; seen?: string; by?: string };

/** Shared server duration constants in milliseconds. */
export const MINUTE_MS = 60_000;
export const HOUR_MS = 60 * MINUTE_MS;
export const DAY_MS = 24 * HOUR_MS;
/** How long GitHub keeps a webhook delivery in its list. */
export const DELIVERIES_KEPT_MS = 3 * DAY_MS;

/** How many of the log's entries are kept. A page that last heard of an older one reads everything. */
export const CHANGES_KEPT = 10_000;

/** A transaction under way. `open` ends with it, so work it left behind does not take it for its own. */
type Transaction = { sql: SQL; open: boolean; /** What it changed, each once. */ changes: Map<string, Change>; /** What to tell the listener. */ outcomes: Outcome[] };

/**
 * Shared database connection, transaction lock, change-log publication, and outcome emission primitives for domain stores.
 */
export class StoreCore {
  /** Hears each outcome once, after its write commits. A throwing listener never fails the write. */
  onOutcome?: (outcome: Outcome) => void;
  private readonly transaction = new AsyncLocalStorage<Transaction>();

  /** Names this process among the copies of Pipeline that use the database. */
  readonly copy = randomUUID();
  /** Names this database's change log, so its revisions are not compared with another's. */
  database = "";

  private constructor(readonly on: Database) {}

  static async open(on: Database): Promise<StoreCore> {
    try {
      return await StoreCore.ready(on);
    } catch (err) {
      await on.close().catch(() => {});
      throw err;
    }
  }

  private static async ready(on: Database): Promise<StoreCore> {
    await on.open();
    await on.transaction(async (sql) => {
      await migrate(on, sql);
      if (on.alone) await sql.unsafe("DELETE FROM copies");
    }, true);
    const core = new StoreCore(on);
    core.database = ((await core.get("SELECT database FROM change_counter")) as { database: string }).database;
    return core;
  }

  /** The connection to the database, for tests. */
  get db(): SQL {
    return this.on.db;
  }

  /** Whether this is the only copy there can be. */
  get alone(): boolean {
    return this.on.alone;
  }

  /** Call `heard` when another copy has added to the change log, with its newest entry, or without when some of that may have gone unheard. */
  listen(heard: (revision?: number) => void): Promise<void> {
    return this.on.listen((message) => {
      const [revision, copy] = message?.split(" ") ?? [];
      if (copy !== this.copy) heard(revision === undefined ? undefined : Number(revision));
    });
  }

  /** This copy is gone from here on, and another need not wait to take over. If the database can't be told, it finds out in time. */
  async close(): Promise<void> {
    await this.run("DELETE FROM copies WHERE id = ?", this.copy).catch(() => {});
    await this.on.close();
  }

  /** One statement: part of the caller's transaction, or on its own. */
  query(text: string, values: unknown[]): Promise<Rows> {
    const tx = this.transaction.getStore();
    return tx?.open ? this.on.send(tx.sql, text, values) : this.on.statement(text, values);
  }

  async all(text: string, ...values: unknown[]): Promise<Raw[]> {
    return [...(await this.query(text, values))];
  }

  async get(text: string, ...values: unknown[]): Promise<Raw | null> {
    return (await this.query(text, values))[0] ?? null;
  }

  /** The number of rows it wrote. */
  async run(text: string, ...values: unknown[]): Promise<number> {
    return (await this.query(text, values)).count;
  }

  /**
   * Run `fn` in a transaction holding the database's write lock, so concurrent ticks and processes serialize. Called
   * inside another, it is part of that one. Other writes wait meanwhile, so `fn` asks nothing of the network.
   */
  async locked<T>(fn: () => Promise<T>): Promise<T> {
    if (this.transaction.getStore()?.open) return fn();
    const { result, outcomes } = await this.on.transaction(async (sql) => {
      const tx: Transaction = { sql, open: true, changes: new Map(), outcomes: [] };
      try {
        return await this.transaction.run(tx, async () => {
          const result = await fn();
          await this.logChanges([...tx.changes.keys()]);
          return { result, outcomes: tx.outcomes };
        });
      } finally {
        tx.open = false;
      }
    });
    for (const outcome of outcomes) this.tell(outcome);
    return result;
  }

  /** Enter these in the log when the transaction commits. */
  changed(...changes: Change[]): void {
    const tx = this.transaction.getStore()!;
    for (const change of changes) tx.changes.set(JSON.stringify(change), change);
  }

  /** One write that open pages show, and what they are to read again if it wrote anything. The number of rows it wrote. */
  write(changes: Change[], text: string, ...values: unknown[]): Promise<number> {
    return this.locked(async () => {
      const count = await this.run(text, ...values);
      if (count) this.changed(...changes);
      return count;
    });
  }

  private async logChanges(entries: string[]): Promise<void> {
    if (!entries.length) return;
    const { revision } = (await this.get("UPDATE change_counter SET revision = revision + ? RETURNING revision", entries.length)) as { revision: number };
    // Bound parameters on both databases without holding the writer for a round trip per change.
    const batchSize = 250;
    for (let offset = 0; offset < entries.length; offset += batchSize) {
      const batch = entries.slice(offset, offset + batchSize);
      const first = revision - entries.length + 1 + offset;
      await this.run(`INSERT INTO changes (revision, change) VALUES ${batch.map(() => "(?, ?)").join(", ")}`,
        ...batch.flatMap((entry, i) => [first + i, entry]));
    }
    await this.run("DELETE FROM changes WHERE revision <= ?", revision - CHANGES_KEPT);
    await this.on.ring(this.transaction.getStore()!.sql, `${revision} ${this.copy}`);
  }

  tell(outcome: Outcome): void {
    const tx = this.transaction.getStore();
    if (tx?.open) return void tx.outcomes.push(outcome);
    try {
      this.onOutcome?.(outcome);
    } catch {
      // A listener's failure is its own; the write it heard about stands.
    }
  }
}

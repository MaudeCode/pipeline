import { randomUUID } from "node:crypto";
import type { Raw } from "./database";
import type { Answer, Cause } from "./github";
import type { Change, StoreCore } from "./store-core";

/** Requests made to GitHub in the hour starting at `hour`, for one cause and with one kind of answer. */
export type UsageRow = { hour: number; cause: Cause; answer: Answer; n: number };

/** One look through GitHub's list of deliveries for those that failed. */
export type CatchUp = {
  at: number;
  /** The copy that looked. Missing from a look the release before copies made. */
  copy?: string;
  /** Why GitHub could not be asked, or null. */
  error: string | null;
  failed: number;
  /** Why every repository was read again: it was the first look, the list did not reach back to the last one, or a failed delivery was about a repository Pipeline does not know. */
  everything: "first" | "gap" | "unknown" | null;
  /** The newest delivery listed when the list was last read, and when that was. A look that failed keeps those before it. */
  seen: string | null;
  reachedAt: number | null;
};

/**
 * `caughtUp` says the copy that does the background work has looked through the deliveries, which it does first: while
 * none did that work, some may have failed. `everyEvent` is whether the App sends every event, null before GitHub was asked.
 */
export type WebhookRow = { secret: string; createdAt: number; deliveredAt: number | null; event: string | null; repository: string | null; catchUp: CatchUp | null; caughtUp: boolean; everyEvent: boolean | null };

/** The time a copy that has its database to itself is alive until. */
const FOREVER = Number.MAX_SAFE_INTEGER;

type ClusterDeps = {
  endDeadTurns: (now: number) => Promise<void>;
  abandonPendingAttempts: (now: number, before: number) => Promise<number>;
};

export class ClusterStore {
  constructor(private readonly core: StoreCore, private readonly deps: ClusterDeps) {}

  // The change log

  /** Log something that happened without a write that says so, such as a delivery or a run's progress. */
  async record(changes: Change[]): Promise<void> {
    if (changes.length) await this.core.locked(async () => this.core.changed(...changes));
  }

  /** The number of the log's newest entry. */
  async revision(): Promise<number> {
    return ((await this.core.get("SELECT revision FROM change_counter")) as { revision: number }).revision;
  }

  /** The log's entries after `since` up to `through`, oldest first and each once; null when it does not have them all, or never had that `since`. */
  async changesBetween(since: number, through: number): Promise<Change[] | null> {
    if (since === through) return [];
    const rows = await this.core.all("SELECT change FROM changes WHERE revision > ? AND revision <= ? ORDER BY revision", since, through);
    return rows.length === through - since ? [...new Set(rows.map((r) => r.change as string))].map((change) => JSON.parse(change)) : null;
  }

  // Copies

  /**
   * Say that this copy is alive for another `lifeMs`, and clear up after those that are not: their rows go, one of the
   * others takes over the background work, and that one marks the attempts they left pending unknown, for they may or
   * may not have reached GitHub. How many it marked, and whether the background work is this copy's. The turns they had
   * at starting a release end as well, and so do this copy's own that the database could not be told the end of.
   */
  renew(lifeMs: number, now: number): Promise<{ leads: boolean; abandoned: number }> {
    return this.core.locked(async () => {
      const { time } = (await this.core.get(`SELECT ${this.core.on.clock} AS time`)) as { time: number };
      // Alone it never expires, so a tick with nothing to do writes nothing.
      const [until, before] = this.core.on.alone ? [FOREVER, FOREVER] : [time + lifeMs, time - lifeMs];
      await this.core.run("INSERT INTO copies (id, expires_at) VALUES (?, ?) ON CONFLICT (id) DO UPDATE SET expires_at = excluded.expires_at WHERE copies.expires_at <> excluded.expires_at", this.core.copy, until);
      await this.core.run("DELETE FROM copies WHERE expires_at <= ?", time);
      await this.deps.endDeadTurns(now);
      await this.core.run("UPDATE copies SET lease = 1 WHERE id = ? AND NOT EXISTS (SELECT 1 FROM copies WHERE lease = 1)", this.core.copy);
      if (!(await this.leads())) return { leads: false, abandoned: 0 };
      const abandoned = await this.deps.abandonPendingAttempts(now, before);
      return { leads: true, abandoned };
    });
  }

  /** Whether the background work is this copy's to do now. Asked before each piece of it: a copy that was paused, or cut off, may have lost it meanwhile. */
  async leads(): Promise<boolean> {
    return (await this.core.get(`SELECT 1 AS yes FROM copies WHERE id = ? AND lease = 1 AND expires_at > ${this.core.on.clock}`, this.core.copy)) !== null;
  }

  // GitHub usage and rate limits

  /** GitHub refuses an installation's requests until `endsAt`. The latest such time stands. */
  async limit(installation: number, endsAt: number): Promise<void> {
    await this.core.write([{ resource: "limits", by: this.core.copy }], `INSERT INTO rate_limits (installation, ends_at) VALUES (?, ?)
      ON CONFLICT (installation) DO UPDATE SET ends_at = excluded.ends_at WHERE rate_limits.ends_at < excluded.ends_at`, installation, endsAt);
  }

  /** The limits in effect. */
  async limits(now: number): Promise<{ installation: number; endsAt: number }[]> {
    return await this.core.all(`SELECT installation, ends_at AS "endsAt" FROM rate_limits WHERE ends_at > ?`, now) as { installation: number; endsAt: number }[];
  }

  /** Add counts to their hours' totals, and drop the hours before `keepSince`. */
  async addUsage(rows: Iterable<UsageRow>, keepSince: number): Promise<void> {
    // Combine duplicate keys before batching: Postgres forbids ON CONFLICT DO UPDATE touching the same row twice in one statement.
    const grouped = new Map<string, UsageRow>();
    for (const row of rows) {
      const key = `${row.hour}\0${row.cause}\0${row.answer}`;
      const existing = grouped.get(key);
      if (existing) existing.n += row.n;
      else grouped.set(key, { ...row });
    }
    const list = [...grouped.values()];
    await this.core.locked(async () => {
      const batchSize = 200;
      for (let offset = 0; offset < list.length; offset += batchSize) {
        const batch = list.slice(offset, offset + batchSize);
        await this.core.run(
          `INSERT INTO github_usage (hour, cause, answer, n) VALUES ${batch.map(() => "(?, ?, ?, ?)").join(", ")}
           ON CONFLICT (hour, cause, answer) DO UPDATE SET n = github_usage.n + excluded.n`,
          ...batch.flatMap(({ hour, cause, answer, n }) => [hour, cause, answer, n]),
        );
      }
      await this.core.run("DELETE FROM github_usage WHERE hour < ?", keepSince);
    });
  }

  /** The totals of the hours that start after `after`, oldest first. */
  async usageSince(after: number): Promise<UsageRow[]> {
    return await this.core.all("SELECT hour, cause, answer, n FROM github_usage WHERE hour > ? ORDER BY hour, cause, answer", after) as UsageRow[];
  }

  // Webhook state and receipts

  /** The webhook's secret, its last delivery and the last catch-up; null while it is off. */
  async getWebhook(): Promise<WebhookRow | null> {
    const row = await this.core.get(`SELECT secret, created_at AS "createdAt", delivered_at AS "deliveredAt", event, repository, catch_up AS "catchUp", every_event AS "everyEvent",
      (SELECT id FROM copies WHERE lease = 1) AS leader FROM webhook`) as Raw | null;
    if (!row) return null;
    const { leader, everyEvent, ...rest } = row;
    const catchUp = JSON.parse((row.catchUp as string | null) ?? "null") as CatchUp | null;
    return { ...rest, catchUp, caughtUp: leader !== null && catchUp?.copy === leader, everyEvent: everyEvent === null ? null : everyEvent === 1 } as WebhookRow;
  }

  async deleteWebhook(): Promise<void> {
    await this.core.write([{ resource: "webhook" }], "DELETE FROM webhook");
  }

  /** What a look for the webhook with this secret found. One turned off or given a new secret meanwhile is another, which it says nothing of. Nor is it kept once another copy looks. */
  async recordCatchUp(secret: string, catchUp: CatchUp): Promise<void> {
    await this.core.locked(async () => {
      if (await this.leads()) await this.core.write([{ resource: "webhook" }], "UPDATE webhook SET catch_up = ? WHERE secret = ?", JSON.stringify(catchUp), secret);
    });
  }

  /** Whether the App sends every event, as GitHub just said. */
  async recordEveryEvent(every: boolean): Promise<void> {
    await this.core.write([{ resource: "webhook" }], "UPDATE webhook SET every_event = ?1 WHERE every_event IS DISTINCT FROM ?1", every ? 1 : 0);
  }

  /** A new secret replaces the old one, and with it the record of deliveries signed by the old one. */
  async setWebhookSecret(secret: string, now: number): Promise<void> {
    await this.core.locked(async () => {
      await this.deleteWebhook();
      await this.core.write([{ resource: "webhook" }], "INSERT INTO webhook (id, secret, created_at) VALUES (1, ?, ?)", secret, now);
    });
  }

  /** Called under the same writer lock as the marks and change log. Rollback makes a retry new again. */
  async receiveWebhook(id: string, digest: string) {
    const prior = await this.core.get("SELECT digest FROM webhook_receipts WHERE id = ?", id);
    if (prior) return prior.digest === digest ? "duplicate" : "conflict";
    await this.core.run("INSERT INTO webhook_receipts (id, digest) VALUES (?, ?)", id, digest);
    return "new";
  }

  async recordDelivery(event: string, repository: string | null, now: number): Promise<void> {
    await this.core.write([{ resource: "webhook" }, ...(repository ? [{ resource: "reads", repository, by: this.core.copy }] : [])], "UPDATE webhook SET delivered_at = ?, event = ?, repository = ?", now, event, repository);
  }

  // Relay changelogs, website refreshes, replays, and incidents

  /** Allocate under the same writer lock as the observation and publication reads. The slug cannot change owners. */
  async relayRevision(app: string, scope: string, etag: string) {
    const row = await this.core.get(`SELECT r.scope, r.revision, r.etag, r.verified, w.etag AS dispatched
      FROM relay_changelogs r LEFT JOIN website_refreshes w ON w.app = r.app WHERE r.app = ?`, app);
    if (row && row.scope !== scope) throw new Error("Relay app identity changed");
    const revision = Number(row?.revision ?? 0) + (row?.etag === etag ? 0 : 1);
    if (!Number.isSafeInteger(revision)) throw new Error("Relay revision exhausted");
    if (row?.etag !== etag) {
      await this.core.run(`INSERT INTO relay_changelogs (app, scope, revision, etag, verified) VALUES (?, ?, ?, ?, 0)
        ON CONFLICT(app) DO UPDATE SET revision = excluded.revision, etag = excluded.etag, verified = 0`,
        app, scope, revision, etag);
    }
    return { revision, verified: row?.etag === etag && !!row.verified, dispatched: row?.dispatched === etag };
  }

  /** A late public read cannot confirm a different publication, even if the bytes changed back. */
  async verifyRelay(app: string, revision: number, etag: string, verified: boolean) {
    await this.core.run("UPDATE relay_changelogs SET verified = ? WHERE app = ? AND revision = ? AND etag = ?",
      verified ? 1 : 0, app, revision, etag);
  }

  /** The latest verified feed is the queue. A newer revision supersedes unsent work.
   * Do not replace a pending attempt until its result (including any retry) is durable. */
  async pendingWebsite(app: string, revision: number, etag: string, now: number) {
    const row = await this.core.get(`SELECT o.id, o.schedule_id, o.retry_at FROM relay_changelogs r
      LEFT JOIN website_refreshes w ON w.app = r.app
      LEFT JOIN occurrences o ON o.id = w.occurrence_id
      WHERE r.app = ? AND r.revision = ? AND r.etag = ? AND r.verified = 1
        AND (w.etag IS NULL OR w.etag <> r.etag)
        AND (o.retry_at IS NULL OR o.retry_at <= ?)
        AND NOT EXISTS (SELECT 1 FROM attempts a WHERE a.occurrence_id = o.id AND a.state = 'pending')`,
      app, revision, etag, now);
    if (!row) return null;
    return { retry: row.retry_at == null ? null : { id: Number(row.id), scheduleId: Number(row.schedule_id) } };
  }

  async recordWebsite(app: string, etag: string, occurrenceId: number) {
    await this.core.run(`INSERT INTO website_refreshes(app, etag, occurrence_id) VALUES (?, ?, ?)
      ON CONFLICT(app) DO UPDATE SET etag = excluded.etag, occurrence_id = excluded.occurrence_id`, app, etag, occurrenceId);
  }

  /** Record the attempt before sending it. A crash leaves the outcome unknown. */
  async beginReplay(delivery: string, generation: number, actor: string, at: number) {
    const request = randomUUID();
    await this.core.run("INSERT INTO relay_replays VALUES (?, ?, ?, ?, ?, 'unknown')", request, delivery, generation, actor, at);
    return request;
  }

  async finishReplay(request: string, result: string) {
    await this.core.run("UPDATE relay_replays SET result = ? WHERE request = ?", result, request);
  }

  /** Persist transitions and reuse the event key until Cowtail accepts it, even after leader changes. */
  async relayIncident(name: string, active: boolean) {
    return this.core.locked(async () => {
      const previous = await this.core.get("SELECT event, active, sent FROM relay_incidents WHERE name = ?", name);
      if (!previous && !active) return null;
      if (previous && !!previous.active === active) return previous.sent ? null : previous.event as string;
      const event = randomUUID();
      await this.core.run(`INSERT INTO relay_incidents VALUES (?, ?, ?, 0)
        ON CONFLICT(name) DO UPDATE SET event=excluded.event, active=excluded.active, sent=0`, name, event, Number(active));
      return event;
    });
  }

  async sentRelayIncident(event: string) {
    await this.core.run("UPDATE relay_incidents SET sent = 1 WHERE event = ?", event);
  }
}

import { DAY_MS, MINUTE_MS, type StoreCore } from "./store-core";

/** The run a release start named, as the cut's answer carries it. */
export type ReleaseRun = { id: number; htmlUrl: string | null };
/** A release, promotion or deployment GitHub was asked to start: what it is of, and the tag's runs listed before it. */
export type StartFields = { workflow: string; tag: string; sha: string; known: number[]; buildIntent?: string };
/** `run` is null while GitHub's answer is awaited, and when it was lost or named none. `at` is when that wait ended. */
export type StartRow = { id: string; buildIntent: string | null; sha: string; known: number[]; run: ReleaseRun | null; at: number };

/** The answers about a repository that are saved: its newest runs, and its release view. A `Change` names them the same. */
export const SAVED_KINDS = ["runs", "release"] as const;
export type SavedKind = (typeof SAVED_KINDS)[number];
/** The answers about a repository that cannot change: the commits between two, a tag object's commit and date, and whether a finished run deployed. */
export type FixedKind = "comparison" | "tag" | "deployment";
/** How many of each kind are kept per repository. */
const FIXED_KEPT = 20;
/** How long a saved answer is given out before GitHub is asked again: while something in it runs, and otherwise. */
const ACTIVE_ANSWER_MS = 10_000;
export const IDLE_ANSWER_MS = MINUTE_MS;
/** The second of those while webhooks are working, and so say when one no longer stands. */
export const WEBHOOK_ANSWER_MS = 10 * MINUTE_MS;
/** The answer of a row that so far only carries a mark. */
const UNREAD = "null";

/** How long a start is kept. Its run can go on for 35 days, and be run again up to 30 days after it was made. */
const START_KEPT_MS = 90 * DAY_MS;

export class ReleasesStore {
  /** The starts this process is at work on. */
  private readonly starting = new Set<string>();

  constructor(private readonly core: StoreCore) {}

  // Starts of releases, promotions and deployments

  /** Take the repository's turn for the start `id`, unless another start has it. */
  async takeTurn(id: string, repository: string, now: number): Promise<boolean> {
    this.starting.add(id);
    let taken = false;
    try {
      taken = (await this.core.run("INSERT INTO starts (id, repository, copy_id, started_at) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING", id, repository, this.core.copy, now)) > 0;
      return taken;
    } finally {
      if (!taken) this.starting.delete(id);
    }
  }

  /** Save what GitHub is about to be asked to start. False when the turn is over, as this copy was taken for dead: then it is not to be asked. */
  async saveStart(id: string, { workflow, tag, sha, known, buildIntent }: StartFields, now: number): Promise<boolean> {
    return this.core.locked(async () => {
      await this.core.run("DELETE FROM starts WHERE copy_id IS NULL AND started_at < ?", now - START_KEPT_MS);
      return (await this.core.run(
        `UPDATE starts SET number = (SELECT COALESCE(MAX(s.number), 0) + 1 FROM starts s WHERE s.repository = starts.repository),
           workflow = ?, tag = ?, sha = ?, known = ?, build_intent = ?, started_at = ? WHERE id = ? AND copy_id IS NOT NULL`,
        workflow, tag, sha, JSON.stringify(known), buildIntent ?? null, now, id,
      )) > 0;
    });
  }

  async pendingBuild(repository: string, workflow: string) {
    return !!await this.core.get("SELECT 1 FROM starts WHERE repository = ? AND workflow = ? AND build_intent IS NOT NULL AND run_id IS NULL LIMIT 1", repository, workflow);
  }

  async dispatchedBuild(repository: string, runId: string) {
    const row = await this.core.get("SELECT build_intent FROM starts WHERE repository = ? AND run_id = ? AND build_intent IS NOT NULL", repository, Number(runId));
    return row && JSON.parse(String(row.build_intent)) as Record<string, unknown>;
  }

  /** The run GitHub named for it. Kept from a copy taken for dead too, whose start it still is. */
  async saveStartedRun(id: string, run: ReleaseRun): Promise<void> {
    await this.core.run("UPDATE starts SET run_id = ?, html_url = ? WHERE id = ?", run.id, run.htmlUrl, id);
  }

  /** GitHub started nothing. */
  async forgetStart(id: string): Promise<void> {
    await this.core.run("DELETE FROM starts WHERE id = ?", id);
  }

  /** The start is done with. If the database can't be told, the next `renew` ends its turn. */
  async endTurn(id: string, now: number): Promise<void> {
    this.starting.delete(id);
    await this.core.locked(() => this.endTurns(now, "id = ?", id));
  }

  /** End turns belonging to expired copies, or to this copy when it is no longer at work on them. Called under `renew`'s lock. */
  endDeadTurns(now: number): Promise<void> {
    return this.endTurns(now, `(copy_id NOT IN (SELECT id FROM copies) OR (copy_id = ? AND id NOT IN (SELECT value FROM ${this.core.on.entries("?")})))`, this.core.copy, JSON.stringify([...this.starting]));
  }

  /** Whether GitHub started what it may have been asked to is told by its list, which from now on is given time to show it. */
  private async endTurns(now: number, which: string, ...values: unknown[]): Promise<void> {
    await this.core.run(`DELETE FROM starts WHERE sha IS NULL AND copy_id IS NOT NULL AND ${which}`, ...values);
    await this.core.run(`UPDATE starts SET copy_id = NULL, started_at = ? WHERE copy_id IS NOT NULL AND ${which}`, now, ...values);
  }

  /** What was started for a tag of a workflow, newest first. */
  async startsOf(repository: string, workflow: string, tag: string): Promise<StartRow[]> {
    const rows = await this.core.all(`SELECT id, build_intent AS "buildIntent", sha, known, run_id AS "runId", html_url AS "htmlUrl", started_at AS at FROM starts WHERE repository = ? AND workflow = ? AND tag = ? ORDER BY number DESC`, repository, workflow, tag);
    return rows.map(({ id, buildIntent, sha, known, runId, htmlUrl, at }) => ({ id, buildIntent, sha, known: JSON.parse(known as string), run: runId === null ? null : { id: runId, htmlUrl }, at }) as StartRow);
  }

  /** A dispatch response can be lost. Only a previously unseen run can belong to the newest unanswered start. */
  async matchStart(starts: StartRow[], run: ReleaseRun) {
    const named = starts.find(s => s.run?.id === run.id);
    if (named) return named;
    const pending = starts[0];
    if (!pending || pending.run || pending.known.includes(run.id)) return;
    if (!pending.buildIntent) return pending;
    const bound = await this.core.run("UPDATE starts SET run_id = ?, html_url = ? WHERE id = ? AND run_id IS NULL", run.id, run.htmlUrl, pending.id);
    if (bound || await this.core.get("SELECT 1 FROM starts WHERE id = ? AND run_id = ?", pending.id, run.id)) return pending;
  }

  // Page snapshots and fixed answers

  /**
   * The time to give a GitHub read that starts now: after whatever is saved, so that its answer replaces that, and
   * after the mark it answers. Usually it is just `now`.
   */
  async readStart(kind: SavedKind, repository: string, now: number): Promise<number> {
    const row = await this.core.get(`SELECT ${this.core.on.greatest}(checked_at + 1, marked_at + 1) AS after FROM page_snapshots WHERE kind = ? AND repository = ?`, kind, repository) as { after: number } | null;
    return Math.max(now, row?.after ?? 0);
  }

  /**
   * Save an answer unless one whose GitHub read (`checkedAt`) started later is there: reads can finish out of order.
   * `active` says something in it is still running. `outdated` saves it marked, for a read overtaken by a change.
   * A release view is saved only for a repository on the Releases page.
   */
  async remember(source: string, kind: SavedKind, repository: string, answer: { checkedAt: string }, { active, outdated }: { active: boolean; outdated: boolean }): Promise<void> {
    const checkedAt = Date.parse(answer.checkedAt);
    // In a transaction, so the repository does not leave the page between its being looked for and the answer's being saved.
    await this.core.locked(() => this.core.run(`INSERT INTO page_snapshots (kind, repository, source, answer, checked_at, active, marked_at)
      SELECT ?, ?, ?, ?, CAST(? AS BIGINT), CAST(? AS BIGINT), CAST(? AS BIGINT) WHERE ? = 'runs' OR EXISTS (SELECT 1 FROM release_repositories WHERE repository = ?)
      ON CONFLICT (kind, repository) DO UPDATE SET source = excluded.source, answer = excluded.answer, checked_at = excluded.checked_at,
        active = excluded.active, marked_at = ${this.core.on.greatest}(page_snapshots.marked_at, excluded.marked_at)
      WHERE page_snapshots.checked_at < excluded.checked_at`, kind, repository, source, JSON.stringify(answer), checkedAt, active ? 1 : 0, outdated ? checkedAt : 0, kind, repository));
  }

  /**
   * Something happened in a repository: these of its saved answers need reading again, and so does its release view if
   * it is on the Releases page and has none yet. The mark is later than any read that has started, so only one after it clears it.
   */
  async markSaved(source: string, kinds: SavedKind[], repository: string, now: number): Promise<void> {
    await this.markSavedMany(source, kinds, [repository], now);
  }

  /** Batched variant of `markSaved` for marking many repositories inside one write-lock transaction. */
  async markSavedMany(source: string, kinds: SavedKind[], repositories: string[], now: number): Promise<void> {
    if (!repositories.length || !kinds.length) return;
    await this.core.locked(async () => {
      for (const repository of repositories) {
        this.core.changed(...kinds.map((resource) => ({ resource, repository, by: this.core.copy })));
      }
      const single = repositories.length === 1;
      const matchRepo = single ? "repository = ?" : `repository IN (SELECT value FROM ${this.core.on.entries("?")})`;
      const repoParam = single ? repositories[0]! : JSON.stringify(repositories);
      if (kinds.includes("release")) {
        await this.core.run(
          `INSERT INTO page_snapshots (kind, repository, source, answer)
           SELECT 'release', repository, ?, ? FROM release_repositories WHERE ${matchRepo} ON CONFLICT DO NOTHING`,
          source, UNREAD, repoParam,
        );
      }
      await this.core.run(
        `UPDATE page_snapshots SET marked_at = ${this.core.on.greatest}(?, checked_at, marked_at + 1)
         WHERE ${matchRepo} AND kind IN (SELECT value FROM ${this.core.on.entries("?")})`,
        now, repoParam, JSON.stringify(kinds),
      );
    });
  }

  /** The saved answers marked since their read started. */
  async markedAnswers(source: string): Promise<{ kind: SavedKind; repository: string }[]> {
    return await this.core.all("SELECT kind, repository FROM page_snapshots WHERE source = ? AND marked_at > 0 AND marked_at >= checked_at", source) as { kind: SavedKind; repository: string }[];
  }

  /** One repository's saved answers marked since their read started. */
  async markedAnswersFor(source: string, repository: string): Promise<{ kind: SavedKind; repository: string }[]> {
    return await this.core.all(
      "SELECT kind, repository FROM page_snapshots WHERE kind IN ('runs', 'release') AND repository = ? AND source = ? AND marked_at > 0 AND marked_at >= checked_at",
      repository, source,
    ) as { kind: SavedKind; repository: string }[];
  }

  /** The repositories something is saved of, and those on the Releases page. */
  async knownRepositories(source: string): Promise<string[]> {
    return (await this.core.all("SELECT repository FROM release_repositories UNION SELECT repository FROM page_snapshots WHERE source = ? AND repository <> ''", source) as { repository: string }[]).map((r) => r.repository);
  }

  /** Nothing of this repository is to be read again. */
  async unmark(repository: string): Promise<void> {
    await this.core.run("UPDATE page_snapshots SET marked_at = 0 WHERE repository = ?", repository);
  }

  /** Remove saved answers for repositories the App is no longer installed on. */
  async pruneSnapshots(source: string, installed: string[]): Promise<void> {
    await this.core.run(
      `DELETE FROM page_snapshots WHERE source = ? AND repository <> '' AND LOWER(repository) NOT IN (SELECT LOWER(value) FROM ${this.core.on.entries("?")})`,
      source,
      JSON.stringify(installed),
    );
  }

  /** A saved answer that may stand for reading GitHub: nothing marked it since, and it is young enough, `idleMs` with nothing in it running. */
  async currentAnswer(source: string, kind: SavedKind, repository: string, now: number, idleMs: number): Promise<unknown> {
    const row = await this.core.get(`SELECT answer, checked_at AS "checkedAt", active FROM page_snapshots WHERE kind = ? AND repository = ? AND source = ? AND checked_at > marked_at`, kind, repository, source) as { answer: string; checkedAt: number; active: number } | null;
    // Dated further ahead than its lifetime, it was read before the clock was set back, and its age is unknown.
    return row && Math.abs(now - row.checkedAt) < (row.active ? ACTIVE_ANSWER_MS : idleMs) ? JSON.parse(row.answer) : null;
  }

  /** The saved run lists, however old: one repository's, or those of every repository `rememberAllRuns` named. */
  async savedRuns(source: string, repository: string): Promise<unknown[]> {
    const rows = await this.core.all(`SELECT answer FROM page_snapshots WHERE kind = 'runs' AND source = ?1 AND repository <> '' AND (repository = ?2 OR (?2 = '' AND repository IN (
        SELECT value FROM page_snapshots a, ${this.core.on.entries("a.answer")} WHERE a.kind = 'runs' AND a.repository = '' AND a.source = ?1)))`, source, repository) as { answer: string }[];
    return rows.map((row) => JSON.parse(row.answer));
  }

  /** Every one of these repositories has a saved run list, and together they are the list of all runs. */
  async rememberAllRuns(source: string, repositories: string[]): Promise<void> {
    await this.core.run(`INSERT INTO page_snapshots (kind, repository, source, answer) VALUES ('runs', '', ?, ?)
      ON CONFLICT (kind, repository) DO UPDATE SET source = excluded.source, answer = excluded.answer
      WHERE page_snapshots.source <> excluded.source OR page_snapshots.answer <> excluded.answer`, source, JSON.stringify(repositories));
  }

  /** A repository's saved release view, however old; null without one. */
  async savedRelease(source: string, repository: string): Promise<unknown> {
    const row = await this.core.get("SELECT answer FROM page_snapshots WHERE kind = 'release' AND repository = ? AND source = ?", repository, source) as { answer: string } | null;
    return row && JSON.parse(row.answer);
  }

  /** The Releases page's repositories, their automatic patch windows, and the saved view of each that has one, however old. */
  async releasePage(source: string): Promise<{ repositories: string[]; known: Record<string, unknown>; patchAfterDays: Record<string, number | null> }> {
    const rows = await this.core.all(`SELECT r.repository, r.patch_after_days AS "patchAfterDays", s.answer FROM release_repositories r
      LEFT JOIN page_snapshots s ON s.kind = 'release' AND s.repository = r.repository AND s.source = ? AND s.answer <> ?
      ORDER BY r.repository`, source, UNREAD) as { repository: string; patchAfterDays: number | null; answer: string | null }[];
    return {
      repositories: rows.map((r) => r.repository),
      known: Object.fromEntries(rows.flatMap((r) => r.answer ? [[r.repository, JSON.parse(r.answer)]] : [])),
      patchAfterDays: Object.fromEntries(rows.map((r) => [r.repository, r.patchAfterDays])),
    };
  }

  /** A saved answer that cannot change, or undefined. */
  async fixedAnswer(source: string, kind: FixedKind, repository: string, key: string): Promise<unknown> {
    const row = await this.core.get("SELECT answer FROM fixed_answers WHERE repository = ? AND kind = ? AND key = ? AND source = ?", repository, kind, key, source) as { answer: string } | null;
    return row ? JSON.parse(row.answer) : undefined;
  }

  /** Save an answer that cannot change, for a repository on the Releases page, in place of the oldest past the limit. */
  async keepFixed(source: string, kind: FixedKind, repository: string, key: string, answer: unknown): Promise<void> {
    await this.core.locked(async () => {
      await this.core.run("DELETE FROM fixed_answers WHERE repository = ? AND kind = ? AND key = ?", repository, kind, key);
      await this.core.run(`INSERT INTO fixed_answers (repository, kind, key, source, answer)
        SELECT ?1, ?2, ?3, ?4, ?5 WHERE EXISTS (SELECT 1 FROM release_repositories WHERE repository = ?1)`, repository, kind, key, source, JSON.stringify(answer));
      await this.core.run(`DELETE FROM fixed_answers WHERE repository = ?1 AND kind = ?2 AND id NOT IN (
        SELECT id FROM fixed_answers WHERE repository = ?1 AND kind = ?2 ORDER BY id DESC LIMIT ?3)`, repository, kind, FIXED_KEPT);
    });
  }

  // Release repositories and automatic patch checks

  /** Write one repository's row on the Releases page, logged as that row spells its name. False when there is none. */
  private releaseWrite(text: string, ...values: unknown[]): Promise<boolean> {
    return this.core.locked(async () => {
      const row = (await this.core.get(`${text} RETURNING repository`, ...values)) as { repository: string } | null;
      if (row) this.core.changed({ resource: "releases", repository: row.repository });
      return row !== null;
    });
  }

  /** The repositories on the Releases page, by name. */
  async listReleaseRepositories(): Promise<string[]> {
    return (await this.core.all("SELECT repository FROM release_repositories ORDER BY repository COLLATE NOCASE") as { repository: string }[]).map((r) => r.repository);
  }

  /** Adding one already there keeps it, with the spelling given now. */
  async addReleaseRepository(repository: string, now: number): Promise<void> {
    await this.releaseWrite("INSERT INTO release_repositories (repository, added_at) VALUES (?, ?) ON CONFLICT (repository) DO UPDATE SET repository = excluded.repository", repository, now);
  }

  async removeReleaseRepository(repository: string): Promise<boolean> {
    return this.releaseWrite("DELETE FROM release_repositories WHERE repository = ?", repository);
  }

  /** The days a repository on the Releases page may go without a release before a patch is cut; null when off. */
  async patchAfterDays(repository: string): Promise<number | null> {
    return (await this.core.get("SELECT patch_after_days AS days FROM release_repositories WHERE repository = ?", repository) as { days: number | null } | null)?.days ?? null;
  }

  /** Changing the days has the next tick check again. False when the repository is not on the page. */
  async setPatchAfterDays(repository: string, days: number | null): Promise<boolean> {
    return this.releaseWrite("UPDATE release_repositories SET patch_after_days = ?, patch_checked_at = NULL WHERE repository = ?", days, repository);
  }

  /** The automatic patch last cut for a repository and when, or null. */
  async patchCut(repository: string): Promise<{ tag: string; at: number } | null> {
    const row = await this.core.get("SELECT patch_cut_tag AS tag, patch_cut_at AS at FROM release_repositories WHERE repository = ?", repository) as { tag: string | null; at: number | null } | null;
    return row?.tag && row.at !== null ? { tag: row.tag, at: row.at } : null;
  }

  async recordPatchCut(repository: string, tag: string, at: number): Promise<void> {
    await this.releaseWrite("UPDATE release_repositories SET patch_cut_tag = ?, patch_cut_at = ? WHERE repository = ?", tag, at, repository);
  }

  /** The next repository with an automatic patch release last checked at or before `before`, now marked checked at `now`; null when there is none. */
  async claimPatchCheck(before: number, now: number): Promise<{ repository: string; days: number } | null> {
    return await this.core.get(`UPDATE release_repositories SET patch_checked_at = ? WHERE repository = (SELECT MIN(repository) FROM release_repositories
      WHERE patch_after_days IS NOT NULL AND (patch_checked_at IS NULL OR patch_checked_at <= ?)) RETURNING repository, patch_after_days AS days`, now, before) as { repository: string; days: number } | null;
  }
}

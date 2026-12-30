import type { Raw } from "./database";
import { WORKFLOWS } from "./github-workflows";
import { DEPLOY_JOBS, isFailureConclusion } from "./projection";
import type { OutcomeSubject, StoreCore, StoreOutcome } from "./store-core";
import { FULL_SHA, sameRepository } from "./validation";

export type ScheduleFields = {
  name: string;
  repository: string;
  workflow: string;
  ref: string;
  inputs: Record<string, string | number | boolean>;
  cron: string;
  timezone: string;
};

export type ScheduleRow = ScheduleFields & {
  id: number;
  enabled: boolean;
  cursorAt: number;
  nextRunAt: number | null;
  createdAt: number;
  updatedAt: number;
  /** Null means the operator created it. */
  createdByTokenId: number | null;
  createdByToken: { id: number; name: string; revoked: boolean } | null;
};

export type DispatchRequest = Pick<ScheduleFields, "repository" | "workflow" | "ref" | "inputs">;

export type OccurrenceKind = "scheduled" | "manual";
/** claimed: owned, awaiting an attempt; attempted: an attempt exists; skipped/missed: never dispatched. */
export type OccurrenceStatus = "claimed" | "attempted" | "skipped" | "missed";
export type AttemptState = "pending" | "accepted" | "rejected" | "rate_limited" | "not_sent" | "unknown" | "abandoned";

export type OccurrenceRow = {
  id: number;
  scheduleId: number;
  scheduleName: string;
  /** The schedule's repository now; an attempt's own request says where it was dispatched. */
  repository: string;
  kind: OccurrenceKind;
  scheduledAt: number;
  status: OccurrenceStatus;
  retryAt: number | null;
  createdAt: number;
};

export type AttemptRow = {
  id: number;
  occurrenceId: number;
  state: AttemptState;
  request: DispatchRequest;
  createdAt: number;
  finishedAt: number | null;
  httpStatus: number | null;
  error: string | null;
  runId: number | null;
  runUrl: string | null;
  htmlUrl: string | null;
  workflowStatus: string | null;
  workflowConclusion: string | null;
  workflowCheckedAt: number | null;
  workflowFollowedAt: number | null;
  workflowAttempt: number | null;
  minRunAttempt: number | null;
  reconcileCount: number;
  reconciledAt: number | null;
};

export type ClaimedAttempt = { attemptId: number; occurrenceId: number; request: DispatchRequest };

export type AttemptOutcome = {
  state: Exclude<AttemptState, "pending" | "abandoned">;
  httpStatus?: number | null;
  error?: string | null;
  runId?: number | null;
  runUrl?: string | null;
  htmlUrl?: string | null;
  /** For rate_limited / not_sent: when the occurrence may be attempted again. */
  retryAt?: number;
};

/**
 * A deployment Pipeline started and still follows. `title` is its run's, which names the commit. `runId` is null until
 * the run is found when GitHub's answer to the start named none; it is newer than `afterRun`.
 */
export type DeploymentRow = { id: number; repository: string; workflow: string; title: string; runId: number | null; afterRun: number; createdAt: number; minAttempt: number | null };

const SCHEDULE_SELECT = `SELECT s.id, s.name, s.repository, s.workflow, s.ref, s.inputs, s.cron, s.timezone, s.enabled,
  s.cursor_at AS "cursorAt", s.next_run_at AS "nextRunAt", s.created_at AS "createdAt", s.updated_at AS "updatedAt",
  s.created_by_token_id AS "createdByTokenId", t.name AS "creatorName", t.revoked_at AS "creatorRevokedAt"
  FROM schedules s LEFT JOIN api_tokens t ON t.id = s.created_by_token_id`;
const OCCURRENCE_COLUMNS = `o.id, o.schedule_id AS "scheduleId", s.name AS "scheduleName", s.repository, o.kind, o.scheduled_at AS "scheduledAt",
  o.status, o.retry_at AS "retryAt", o.created_at AS "createdAt"`;
const ATTEMPT_COLUMNS = `a.id, a.occurrence_id AS "occurrenceId", a.state, a.request, a.created_at AS "createdAt",
  a.finished_at AS "finishedAt", a.http_status AS "httpStatus", a.error, a.run_id AS "runId", a.run_url AS "runUrl",
  a.html_url AS "htmlUrl", a.workflow_status AS "workflowStatus", a.workflow_conclusion AS "workflowConclusion",
  a.workflow_checked_at AS "workflowCheckedAt", a.workflow_followed_at AS "workflowFollowedAt",
  a.workflow_attempt AS "workflowAttempt", a.min_run_attempt AS "minRunAttempt",
  a.reconcile_count AS "reconcileCount", a.reconciled_at AS "reconciledAt"`;
const DEPLOYMENT_COLUMNS = `id, repository, workflow, title, run_id AS "runId", after_run AS "afterRun", created_at AS "createdAt", min_attempt AS "minAttempt"`;

function schedule({ creatorName, creatorRevokedAt, ...raw }: Raw): ScheduleRow {
  return {
    ...(raw as ScheduleRow),
    inputs: JSON.parse(raw.inputs as string),
    enabled: raw.enabled === 1,
    createdByToken: creatorName === null ? null : { id: raw.createdByTokenId as number, name: creatorName as string, revoked: creatorRevokedAt !== null },
  };
}

function attempt(raw: Raw): AttemptRow {
  return { ...(raw as AttemptRow), request: JSON.parse(raw.request as string) };
}

export class SchedulesStore {
  constructor(private readonly core: StoreCore) {}

  // Schedules

  async listSchedules(): Promise<ScheduleRow[]> {
    return (await this.core.all(`${SCHEDULE_SELECT} ORDER BY s.name, s.id`)).map((r) => schedule(r));
  }

  /** Include missing next times so advance can recompute them under the schedule lock. */
  async enabledScheduleIds(through: number): Promise<number[]> {
    return (await this.core.all("SELECT id FROM schedules WHERE enabled = 1 AND (next_run_at IS NULL OR next_run_at <= ?)", through) as { id: number }[]).map((r) => r.id);
  }

  async getSchedule(id: number): Promise<ScheduleRow | null> {
    const raw = await this.core.get(`${SCHEDULE_SELECT} WHERE s.id = ?`, id);
    return raw ? schedule(raw) : null;
  }

  /** The schedule this token created under this name; the index allows at most one. */
  async tokenScheduleNamed(tokenId: number, name: string): Promise<ScheduleRow | null> {
    const raw = await this.core.get(`${SCHEDULE_SELECT} WHERE s.created_by_token_id = ? AND s.name = ?`, tokenId, name);
    return raw ? schedule(raw) : null;
  }

  async countTokenSchedules(tokenId: number): Promise<number> {
    return (await this.core.get("SELECT COUNT(*) AS n FROM schedules WHERE created_by_token_id = ?", tokenId) as { n: number }).n;
  }

  insertSchedule(f: ScheduleFields, cursorAt: number, nextRunAt: number | null, now: number, createdByTokenId: number | null): Promise<number> {
    return this.core.locked(async () => {
      const { id } = (await this.core.get(
        `INSERT INTO schedules (name, repository, workflow, ref, inputs, cron, timezone, enabled, cursor_at, next_run_at, created_at, updated_at, created_by_token_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?) RETURNING id`,
        f.name, f.repository, f.workflow, f.ref, JSON.stringify(f.inputs), f.cron, f.timezone, cursorAt, nextRunAt, now, now, createdByTokenId,
      )) as { id: number };
      this.core.changed({ resource: "schedules", id });
      return id;
    });
  }

  async updateSchedule(id: number, f: ScheduleFields, cursorAt: number, nextRunAt: number | null, now: number): Promise<void> {
    await this.core.write([{ resource: "schedules", id }],
      `UPDATE schedules SET name = ?, repository = ?, workflow = ?, ref = ?, inputs = ?, cron = ?, timezone = ?,
         cursor_at = ?, next_run_at = ?, updated_at = ? WHERE id = ?`,
      f.name, f.repository, f.workflow, f.ref, JSON.stringify(f.inputs), f.cron, f.timezone, cursorAt, nextRunAt, now, id,
    );
  }

  async setEnabled(id: number, enabled: boolean, cursorAt: number, nextRunAt: number | null, now: number): Promise<void> {
    await this.core.write([{ resource: "schedules", id }], "UPDATE schedules SET enabled = ?, cursor_at = ?, next_run_at = ?, updated_at = ? WHERE id = ?", enabled ? 1 : 0, cursorAt, nextRunAt, now, id);
  }

  async advanceCursor(id: number, cursorAt: number, nextRunAt: number | null): Promise<void> {
    await this.core.write([{ resource: "schedules", id }], "UPDATE schedules SET cursor_at = ?, next_run_at = ? WHERE id = ?", cursorAt, nextRunAt, id);
  }

  async deleteSchedule(id: number): Promise<boolean> {
    return (await this.core.write([{ resource: "schedules", id }], "DELETE FROM schedules WHERE id = ?", id)) === 1;
  }

  // Occurrences

  /** Insert an occurrence identified by (schedule, kind, instant). Returns null if it already exists. */
  insertOccurrence(scheduleId: number, kind: OccurrenceKind, at: number, status: OccurrenceStatus, now: number): Promise<number | null> {
    return this.core.locked(async () => {
      const row = (await this.core.get(
        `INSERT INTO occurrences (schedule_id, kind, scheduled_at, status, created_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (schedule_id, kind, scheduled_at) DO NOTHING RETURNING id`,
        scheduleId, kind, at, status, now,
      )) as { id: number } | null;
      if (row) this.core.changed({ resource: "attempts", id: scheduleId });
      return row?.id ?? null;
    });
  }

  async latestManualAt(scheduleId: number): Promise<number | null> {
    return (await this.core.get("SELECT MAX(scheduled_at) AS at FROM occurrences WHERE schedule_id = ? AND kind = 'manual'", scheduleId) as { at: number | null }).at;
  }

  /**
   * Atomically move a claimed occurrence to attempted and persist the outbound attempt intent,
   * snapshotting the schedule's current request. Returns null when the occurrence is not claimable.
   */
  async beginAttempt(occurrenceId: number, now: number): Promise<ClaimedAttempt | null> {
    return this.core.locked(async () => {
      const moved = await this.core.run(
        `UPDATE occurrences SET status = 'attempted', retry_at = NULL
         WHERE id = ? AND status IN ('claimed', 'attempted') AND ((status = 'claimed' AND retry_at IS NULL) OR retry_at <= ?)`,
        occurrenceId, now,
      );
      if (moved !== 1) return null;
      const s = (await this.core.get("SELECT s.repository, s.workflow, s.ref, s.inputs FROM occurrences o JOIN schedules s ON s.id = o.schedule_id WHERE o.id = ?", occurrenceId))!;
      const request: DispatchRequest = {
        repository: s.repository as string,
        workflow: s.workflow as string,
        ref: s.ref as string,
        inputs: JSON.parse(s.inputs as string),
      };
      const { id } = (await this.core.get("INSERT INTO attempts (occurrence_id, state, request, created_at, copy_id) VALUES (?, 'pending', ?, ?, ?) RETURNING id", occurrenceId, JSON.stringify(request), now, this.core.copy)) as { id: number };
      await this.attemptChanged(id);
      return { attemptId: id, occurrenceId, request };
    });
  }

  /**
   * Record the dispatch outcome. A retryable outcome hands the occurrence back for a later attempt. False, and nothing
   * is changed, when the attempt is no longer this copy's and pending: it was recorded, or this copy was taken for dead.
   */
  finishAttempt(attemptId: number, outcome: AttemptOutcome, now: number): Promise<boolean> {
    return this.core.locked(async () => {
      const finished = await this.core.run(
        `UPDATE attempts SET state = ?, http_status = ?, error = ?, run_id = ?, run_url = ?, html_url = ?, finished_at = ?
         WHERE id = ? AND state = 'pending' AND copy_id = ?`,
        outcome.state, outcome.httpStatus ?? null, outcome.error ?? null, outcome.runId ?? null, outcome.runUrl ?? null, outcome.htmlUrl ?? null, now, attemptId, this.core.copy,
      );
      if (!finished) return false;
      // Website retries must recheck the feed and target. Keep them out of the general manual retry
      // queue (including on older replicas), with the retry time still visible in History.
      if (outcome.retryAt !== undefined) {
        const website = await this.core.run(`UPDATE website_refreshes SET etag = NULL
          WHERE occurrence_id = (SELECT occurrence_id FROM attempts WHERE id = ?)`, attemptId);
        await this.core.run("UPDATE occurrences SET status = ?, retry_at = ? WHERE id = (SELECT occurrence_id FROM attempts WHERE id = ?)",
          website ? "attempted" : "claimed", outcome.retryAt, attemptId);
      }
      await this.attemptChanged(attemptId, true);
      const { state } = outcome;
      if (state === "rejected" || state === "not_sent") {
        await this.emit(attemptId, (subject, occurrenceId) => ({ ...subject, type: "dispatch_failed", attemptId, occurrenceId, state, error: outcome.error ?? null }));
      } else if (state === "unknown") {
        await this.emit(attemptId, (subject) => ({ ...subject, type: "needs_review", attemptId }));
      }
      return true;
    });
  }

  /** Mark pending attempts left by expired copies (or pre-copy releases past `before`) unknown. Called under `renew`'s lock. */
  async abandonPendingAttempts(now: number, before: number): Promise<number> {
    // One without a copy is from the release before copies, which may still be running and at work on a new one.
    const ids = (await this.core.all(
      `UPDATE attempts SET state = 'unknown', finished_at = ?,
         error = 'Service stopped before the dispatch outcome was recorded'
       WHERE state = 'pending' AND (copy_id NOT IN (SELECT id FROM copies) OR (copy_id IS NULL AND created_at <= ?)) RETURNING id`,
      now, before,
    )) as { id: number }[];
    for (const { id } of ids) {
      await this.attemptChanged(id);
      await this.emit(id, (subject) => ({ ...subject, type: "needs_review", attemptId: id }));
    }
    return ids.length;
  }

  /** Enter an attempt in the log. With `linked` it may have gained its run, which its repository's run list then shows. */
  private async attemptChanged(attemptId: number, linked = false): Promise<void> {
    const row = await this.core.get(`SELECT o.schedule_id AS "scheduleId", a.state, a.request FROM attempts a JOIN occurrences o ON o.id = a.occurrence_id WHERE a.id = ?`, attemptId);
    if (!row) return;
    this.core.changed({ resource: "attempts", id: row.scheduleId as number });
    if (linked && row.state === "accepted") this.core.changed({ resource: "runs", repository: JSON.parse(row.request as string).repository });
  }

  /** Tell the listener about an attempt's outcome, built from the attempt's subject. */
  private async emit(attemptId: number, build: (subject: OutcomeSubject, occurrenceId: number) => StoreOutcome): Promise<void> {
    if (!this.core.onOutcome) return;
    const row = (await this.core.get(
      `SELECT o.schedule_id AS "scheduleId", s.name AS schedule, a.request, a.occurrence_id AS "occurrenceId"
       FROM attempts a JOIN occurrences o ON o.id = a.occurrence_id JOIN schedules s ON s.id = o.schedule_id WHERE a.id = ?`,
      attemptId,
    )) as { scheduleId: number; schedule: string; request: string; occurrenceId: number } | null;
    if (!row) return;
    const { scheduleId, schedule, occurrenceId } = row;
    const { repository, workflow } = JSON.parse(row.request) as DispatchRequest;
    this.core.tell(build({ scheduleId, schedule, repository, workflow }, occurrenceId));
  }

  async retryableOccurrences(now: number): Promise<OccurrenceRow[]> {
    return await this.core.all(`SELECT ${OCCURRENCE_COLUMNS} FROM occurrences o JOIN schedules s ON s.id = o.schedule_id
         WHERE o.status = 'claimed' AND (o.retry_at IS NULL OR o.retry_at <= ?) AND (o.kind = 'manual' OR s.enabled = 1)`, now) as OccurrenceRow[];
  }

  /** Scheduled occurrences still awaiting a retry are dropped when a paused schedule resumes. */
  async skipClaimedScheduled(scheduleId: number): Promise<void> {
    await this.core.write([{ resource: "attempts", id: scheduleId }], "UPDATE occurrences SET status = 'skipped', retry_at = NULL WHERE schedule_id = ? AND kind = 'scheduled' AND status = 'claimed'", scheduleId);
  }

  async markMissed(occurrenceId: number): Promise<void> {
    await this.core.locked(async () => {
      if ((await this.core.run("UPDATE occurrences SET status = 'missed', retry_at = NULL WHERE id = ? AND status = 'claimed'", occurrenceId)) !== 1) return;
      const subject = (await this.core.get(
        `SELECT s.id AS "scheduleId", s.name AS schedule, s.repository, s.workflow FROM occurrences o JOIN schedules s ON s.id = o.schedule_id WHERE o.id = ?`,
        occurrenceId,
      )) as OutcomeSubject;
      this.core.changed({ resource: "attempts", id: subject.scheduleId });
      this.core.tell({ ...subject, type: "missed", occurrenceId, count: 1 });
    });
  }

  /**
   * Record due occurrences that were never dispatched (the service was down past their catch-up window). `total`
   * counts every one, including those older than the ones recorded.
   */
  async skipOccurrences(scheduleId: number, times: number[], total: number, now: number): Promise<void> {
    if (!times.length) return;
    const uniqueTimes = [...new Set(times)];
    await this.core.locked(async () => {
      const inserted = new Map<number, number>();
      // 3 parameters per row; keep batches well under SQLite's and Postgres's parameter limits.
      const batchSize = 250;
      for (let offset = 0; offset < uniqueTimes.length; offset += batchSize) {
        const batch = uniqueTimes.slice(offset, offset + batchSize);
        const rows = (await this.core.all(
          `INSERT INTO occurrences (schedule_id, kind, scheduled_at, status, created_at)
           VALUES ${batch.map(() => "(?, 'scheduled', ?, 'skipped', ?)").join(", ")}
           ON CONFLICT (schedule_id, kind, scheduled_at) DO NOTHING RETURNING id, scheduled_at AS "scheduledAt"`,
          ...batch.flatMap((t) => [scheduleId, t, now]),
        )) as { id: number; scheduledAt: number }[];
        for (const row of rows) inserted.set(row.scheduledAt, row.id);
      }
      if (!inserted.size) return;
      this.core.changed({ resource: "attempts", id: scheduleId });
      let newest: number | null = null;
      for (const t of uniqueTimes) newest = inserted.get(t) ?? newest;
      if (newest === null || !this.core.onOutcome) return;
      const s = await this.getSchedule(scheduleId);
      if (s) this.core.tell({ scheduleId, schedule: s.name, repository: s.repository, workflow: s.workflow, type: "missed", occurrenceId: newest, count: total });
    });
  }

  /** Use the per-schedule time index to seek one row per visible schedule, even for long histories. */
  async latestOccurrences(scheduleIds: number[]): Promise<OccurrenceRow[]> {
    return await this.core.all(`SELECT ${OCCURRENCE_COLUMNS} FROM schedules s JOIN occurrences o ON o.id = (
           SELECT id FROM occurrences WHERE schedule_id = s.id ORDER BY scheduled_at DESC, id DESC LIMIT 1
         ) WHERE s.id IN (SELECT CAST(value AS BIGINT) FROM ${this.core.on.entries("?")})`, JSON.stringify(scheduleIds)) as OccurrenceRow[];
  }

  async listOccurrences(opts: { scheduleIds?: number[]; limit: number }): Promise<OccurrenceRow[]> {
    if (opts.scheduleIds?.length === 0) return [];
    // A single schedule uses `=` so SQLite and Postgres read `occurrences_schedule_recent` in order without sorting.
    const single = opts.scheduleIds?.length === 1;
    const where = !opts.scheduleIds
      ? ""
      : single
        ? "WHERE o.schedule_id = ?"
        : `WHERE o.schedule_id IN (SELECT CAST(value AS BIGINT) FROM ${this.core.on.entries("?")})`;
    const params = !opts.scheduleIds ? [opts.limit] : [single ? opts.scheduleIds[0]! : JSON.stringify(opts.scheduleIds), opts.limit];
    return await this.core.all(`SELECT ${OCCURRENCE_COLUMNS} FROM occurrences o JOIN schedules s ON s.id = o.schedule_id ${where}
         ORDER BY o.scheduled_at DESC, o.id DESC LIMIT ?`, ...params) as OccurrenceRow[];
  }

  async getOccurrence(id: number): Promise<OccurrenceRow | null> {
    return (await this.core.get(`SELECT ${OCCURRENCE_COLUMNS} FROM occurrences o JOIN schedules s ON s.id = o.schedule_id WHERE o.id = ?`, id) ?? null) as OccurrenceRow | null;
  }

  // Attempts

  async attemptsFor(occurrenceIds: number[]): Promise<AttemptRow[]> {
    if (occurrenceIds.length === 0) return [];
    return (await this.core.all(`SELECT ${ATTEMPT_COLUMNS} FROM attempts a
         WHERE a.occurrence_id IN (SELECT CAST(value AS BIGINT) FROM ${this.core.on.entries("?")}) ORDER BY a.id`, JSON.stringify(occurrenceIds)))
      .map((r) => attempt(r));
  }

  async getAttempt(id: number): Promise<AttemptRow | null> {
    const raw = await this.core.get(`SELECT ${ATTEMPT_COLUMNS} FROM attempts a WHERE a.id = ?`, id);
    return raw ? attempt(raw) : null;
  }

  /** Attempts whose GitHub run is not yet linked: unknown outcomes, and accepted dispatches without run details. */
  async unlinkedAttempts(now: number, minIntervalMs: number, maxChecks: number, limit: number): Promise<AttemptRow[]> {
    return (await this.core.all(`SELECT ${ATTEMPT_COLUMNS} FROM attempts a
         WHERE a.run_id IS NULL AND a.state IN ('unknown', 'accepted')
           AND a.reconcile_count < ? AND (a.reconciled_at IS NULL OR a.reconciled_at <= ?)
         ORDER BY a.id LIMIT ?`, maxChecks, now - minIntervalMs, limit))
      .map((r) => attempt(r));
  }

  /** How many attempts wait for someone to say whether GitHub created a run. */
  async countAttemptsNeedingReview(): Promise<number> {
    return (await this.core.get("SELECT COUNT(*) AS n FROM attempts WHERE state = 'unknown'") as { n: number }).n;
  }

  /** Every attempt linked to a GitHub run. */
  async attemptsWithRuns(): Promise<AttemptRow[]> {
    return (await this.core.all(`SELECT ${ATTEMPT_COLUMNS} FROM attempts a WHERE a.run_id IS NOT NULL ORDER BY a.id`)).map((r) => attempt(r));
  }

  async linkedRunIds(candidates: number[]): Promise<Set<number>> {
    if (!candidates.length) return new Set();
    const unique = [...new Set(candidates)];
    return new Set(
      (await this.core.all(
        `SELECT run_id FROM attempts WHERE run_id IN (SELECT CAST(value AS BIGINT) FROM ${this.core.on.entries("?")})`,
        JSON.stringify(unique),
      ) as { run_id: number }[]).map((r) => r.run_id),
    );
  }

  async isRunLinked(runId: number): Promise<boolean> {
    return (await this.core.get("SELECT 1 FROM attempts WHERE run_id = ?", runId)) !== null;
  }

  /** Record a reconciliation pass; with a run, the attempt becomes accepted and linked. */
  async recordReconcile(attemptId: number, now: number, run?: { id: number; url: string; htmlUrl: string }): Promise<boolean> {
    if (!run) {
      await this.core.run("UPDATE attempts SET reconcile_count = reconcile_count + 1, reconciled_at = ? WHERE id = ?", now, attemptId);
      return false;
    }
    return this.settleAttempt(attemptId,
      `UPDATE attempts SET state = 'accepted', run_id = ?, run_url = ?, html_url = ?,
         reconcile_count = reconcile_count + 1, reconciled_at = ?
       WHERE id = ? AND run_id IS NULL AND state IN ('unknown', 'accepted')`,
      run.id, run.url, run.htmlUrl, now, attemptId,
    );
  }

  /** Write what became of an attempt, and log it. False when it no longer was one to write. */
  private settleAttempt(attemptId: number, text: string, ...values: unknown[]): Promise<boolean> {
    return this.core.locked(async () => {
      const settled = (await this.core.run(text, ...values)) === 1;
      if (settled) await this.attemptChanged(attemptId, true);
      return settled;
    });
  }

  /** Operator resolution of an unknown attempt. */
  resolveAttempt(attemptId: number, now: number, resolution: { runId: number; runUrl: string; htmlUrl: string } | null): Promise<boolean> {
    if (resolution === null) {
      return this.settleAttempt(attemptId,
        `UPDATE attempts SET state = 'abandoned', finished_at = ?,
           error = 'Operator confirmed the dispatch did not create a run' WHERE id = ? AND state = 'unknown'`,
        now, attemptId,
      );
    }
    return this.settleAttempt(attemptId,
      `UPDATE attempts SET state = 'accepted', run_id = ?, run_url = ?, html_url = ?, reconciled_at = ?
       WHERE id = ? AND state = 'unknown'`,
      resolution.runId, resolution.runUrl, resolution.htmlUrl, now, attemptId,
    );
  }

  // Deployments

  /** Follow a deployment just started until its run finishes. */
  async followDeployment(d: Omit<DeploymentRow, "id" | "createdAt" | "minAttempt"> & { minAttempt?: number | null }, now: number): Promise<void> {
    await this.core.run(
      "INSERT INTO deployments (repository, workflow, title, run_id, after_run, created_at, min_attempt) VALUES (?, ?, ?, ?, ?, ?, ?)",
      d.repository, d.workflow, d.title, d.runId, d.afterRun, now, d.minAttempt ?? null,
    );
  }

  async openDeployment(repository: string, runId: number): Promise<DeploymentRow | null> {
    return await this.core.get(`SELECT ${DEPLOYMENT_COLUMNS} FROM deployments WHERE run_id = ? AND repository = ?`, runId, repository) as DeploymentRow | null;
  }

  /** Deployments recent enough to poll, as `runsToPoll` picks a schedule's runs. One whose run is not found is looked up `maxLookups` times. */
  async deploymentsToPoll(now: number, minIntervalMs: number, maxAgeMs: number, maxLookups: number, limit: number): Promise<DeploymentRow[]> {
    return await this.core.all(`SELECT ${DEPLOYMENT_COLUMNS} FROM deployments
         WHERE created_at >= ? AND (checked_at IS NULL OR checked_at <= ?) AND (run_id IS NOT NULL OR checks < ?)
         ORDER BY checked_at IS NOT NULL, checked_at, id LIMIT ?`, now - maxAgeMs, now - minIntervalMs, maxLookups, limit) as DeploymentRow[];
  }

  /** Record the run ID and latest attempt on the matching deployment start so a later re-run can follow it again. */
  private async rememberDeploymentRun(d: DeploymentRow, run: { id: number; htmlUrl: string; attempt?: number }): Promise<void> {
    const sha = d.title.split(" ").at(-1) ?? "";
    const matchSha = FULL_SHA.test(sha) ? sha : "";
    await this.core.run(
      `UPDATE starts
       SET run_id = COALESCE(run_id, ?), html_url = COALESCE(html_url, ?), run_attempt = COALESCE(?, run_attempt)
       WHERE id = (
         SELECT id FROM starts
         WHERE repository = ? AND workflow = ? AND (run_id = ? OR (run_id IS NULL AND sha = ?))
         ORDER BY run_id IS NULL, number DESC LIMIT 1
       )`,
      run.id, run.htmlUrl, run.attempt ?? null, d.repository, d.workflow, run.id, matchSha,
    );
  }

  /** What a check of a followed deployment found; null when it found no run. A finished run is followed no longer, and told once if it did not succeed. */
  async recordDeploymentStatus(d: DeploymentRow, run: { id: number; status: string; conclusion: string | null; htmlUrl: string; attempt?: number } | null, now: number): Promise<void> {
    await this.core.locked(async () => {
      const current = (await this.core.get(
        `SELECT min_attempt AS "minAttempt" FROM deployments WHERE id = ?`,
        d.id,
      )) as { minAttempt: number | null } | null;
      if (!current) return;
      if (run && current.minAttempt !== null && run.attempt !== undefined && run.attempt < current.minAttempt) {
        await this.core.run("UPDATE deployments SET checks = checks + 1, checked_at = ? WHERE id = ?", now, d.id);
        return;
      }
      if (run?.status !== "completed") {
        await this.core.run("UPDATE deployments SET run_id = COALESCE(run_id, ?), checks = checks + 1, checked_at = ? WHERE id = ?", run?.id ?? null, now, d.id);
        if (run) await this.rememberDeploymentRun(d, run);
        return;
      }
      if (!(await this.core.run("DELETE FROM deployments WHERE id = ?", d.id))) return;
      await this.rememberDeploymentRun(d, run);
      if (run.conclusion !== null && !isFailureConclusion(run.conclusion)) return;
      this.core.tell({
        type: "deployment_failed",
        repository: d.repository,
        workflow: d.workflow,
        title: d.title,
        runId: run.id,
        conclusion: run.conclusion,
        htmlUrl: run.htmlUrl,
        ...(run.attempt !== undefined && { attempt: run.attempt }),
      });
    });
  }

  /**
   * Follow a deployment Pipeline started again when its run is re-run (or when the re-run's outcome is uncertain).
   * Returns true if a deployment was found and followed.
   */
  async refollowDeployment(repository: string, runId: number, now: number, { uncertain = false } = {}): Promise<boolean> {
    return this.core.locked(async () => {
      const start = (await this.core.get(
        `SELECT repository, workflow, sha, run_attempt AS "runAttempt" FROM starts
         WHERE repository = ? AND run_id = ? AND workflow IN (?, ?) ORDER BY number DESC LIMIT 1`,
        repository, runId, WORKFLOWS.deployStaging, WORKFLOWS.promoteProduction,
      )) as { repository: string; workflow: string; sha: string; runAttempt: number | null } | null;
      const recordedAttempt = start?.runAttempt ?? 1;
      const existing = (await this.core.get(
        `SELECT id, min_attempt AS "minAttempt" FROM deployments WHERE run_id = ? AND repository = ?`,
        runId, repository,
      )) as { id: number; minAttempt: number | null } | null;
      if (existing) {
        // Keep the pending expected attempt when an earlier uncertain re-run already raised min_attempt ahead of starts.run_attempt.
        const nextAttempt = existing.minAttempt !== null && (uncertain || existing.minAttempt > recordedAttempt)
          ? existing.minAttempt
          : Math.max(existing.minAttempt ?? 1, recordedAttempt) + 1;
        await this.core.run(
          "UPDATE deployments SET created_at = ?, checked_at = NULL, min_attempt = ? WHERE id = ?",
          now, nextAttempt, existing.id,
        );
        return true;
      }
      if (!start) return false;
      const name = start.workflow === WORKFLOWS.deployStaging ? DEPLOY_JOBS.staging : DEPLOY_JOBS.production;
      await this.followDeployment(
        { repository: start.repository, workflow: start.workflow, title: `${name} ${start.sha}`, runId, afterRun: 0, minAttempt: recordedAttempt + 1 },
        now,
      );
      return true;
    });
  }

  /** Remove deployments that have aged past the polling window or exhausted unlinked run lookups. */
  async pruneDeployments(before: number, maxLookups: number): Promise<void> {
    await this.core.run("DELETE FROM deployments WHERE created_at < ? OR (run_id IS NULL AND checks >= ?)", before, maxLookups);
  }

  /** Match the immutable dispatch request, even if its schedule has since changed repositories. */
  async openRun(repository: string, runId: number): Promise<AttemptRow | null> {
    const row = await this.core.get(
      `SELECT ${ATTEMPT_COLUMNS} FROM attempts a
       WHERE a.run_id = ?
         AND (a.workflow_status IS DISTINCT FROM 'completed'
           OR (a.min_run_attempt IS NOT NULL AND COALESCE(a.workflow_attempt, 1) < a.min_run_attempt))`,
      runId,
    );
    if (!row) return null;
    const linked = attempt(row);
    return sameRepository(linked.request.repository, repository) ? linked : null;
  }

  /** Reopen a linked dispatch attempt as queued after GitHub accepts a re-run of its run. */
  async reopenRun(repository: string, runId: number, now: number): Promise<boolean> {
    return this.core.locked(async () => {
      const row = (await this.core.get(
        `SELECT a.id, a.request, a.workflow_status AS "workflowStatus", a.workflow_attempt AS "workflowAttempt", a.min_run_attempt AS "minRunAttempt"
         FROM attempts a WHERE a.run_id = ?`,
        runId,
      )) as { id: number; request: string; workflowStatus: string | null; workflowAttempt: number | null; minRunAttempt: number | null } | null;
      if (!row) return false;
      const request = JSON.parse(row.request) as DispatchRequest;
      if (!sameRepository(request.repository, repository)) return false;
      const awaitingUncertain = row.workflowStatus === "completed" && row.minRunAttempt !== null && (row.workflowAttempt ?? 1) < row.minRunAttempt;
      const nextAttempt = awaitingUncertain ? row.minRunAttempt! : Math.max(row.workflowAttempt ?? 1, row.minRunAttempt ?? 1) + 1;
      await this.core.run(
        `UPDATE attempts SET workflow_status = 'queued', workflow_conclusion = NULL, workflow_checked_at = NULL,
           workflow_followed_at = ?, min_run_attempt = ? WHERE id = ?`,
        now, nextAttempt, row.id,
      );
      await this.attemptChanged(row.id);
      return true;
    });
  }

  /**
   * Record that a re-run request returned an uncertain outcome (timeout/5xx) so polling, webhooks, and `get_run`
   * reconcile tracking if GitHub started the next attempt, without falsely marking History as queued if it did not.
   */
  async noteUncertainRerun(repository: string, runId: number, now: number): Promise<boolean> {
    return this.core.locked(async () => {
      const row = (await this.core.get(
        `SELECT a.id, a.request, a.workflow_status AS "workflowStatus", a.workflow_attempt AS "workflowAttempt", a.min_run_attempt AS "minRunAttempt"
         FROM attempts a WHERE a.run_id = ?`,
        runId,
      )) as { id: number; request: string; workflowStatus: string | null; workflowAttempt: number | null; minRunAttempt: number | null } | null;
      if (!row) return false;
      const request = JSON.parse(row.request) as DispatchRequest;
      if (!sameRepository(request.repository, repository)) return false;
      const awaitingUncertain = row.workflowStatus === "completed" && row.minRunAttempt !== null && (row.workflowAttempt ?? 1) < row.minRunAttempt;
      const nextAttempt = awaitingUncertain ? row.minRunAttempt! : Math.max(row.workflowAttempt ?? 1, row.minRunAttempt ?? 1) + 1;
      await this.core.run(
        `UPDATE attempts SET workflow_checked_at = NULL, workflow_followed_at = ?, min_run_attempt = ? WHERE id = ?`,
        now, nextAttempt, row.id,
      );
      return true;
    });
  }

  /** Reconcile an open or uncertain re-run tracking record when a run read confirms its new attempt. */
  async reconcileRerun(
    repository: string,
    run: { id: number; status: string; conclusion: string | null; htmlUrl: string; attempt: number },
    now: number,
  ): Promise<boolean> {
    let changed = false;
    const linked = await this.openRun(repository, run.id);
    if (
      linked &&
      linked.minRunAttempt !== null &&
      run.attempt >= linked.minRunAttempt &&
      (linked.workflowStatus !== run.status || linked.workflowConclusion !== run.conclusion || linked.workflowAttempt !== run.attempt)
    ) {
      await this.recordWorkflowStatus(linked.id, run.status, run.conclusion, now, run.attempt);
      changed = true;
    }
    const deployment = await this.openDeployment(repository, run.id);
    if (deployment && deployment.minAttempt !== null && run.attempt >= deployment.minAttempt) {
      await this.recordDeploymentStatus(deployment, run, now);
      changed = true;
    }
    return changed;
  }

  /** Runs whose workflow status is still open (or awaiting confirmation of an uncertain re-run) and recent enough to poll. */
  async runsToPoll(now: number, minIntervalMs: number, maxAgeMs: number, limit: number): Promise<AttemptRow[]> {
    return (await this.core.all(`SELECT ${ATTEMPT_COLUMNS} FROM attempts a
         WHERE a.run_id IS NOT NULL
           AND (a.workflow_status IS NULL OR a.workflow_status <> 'completed'
             OR (a.min_run_attempt IS NOT NULL AND COALESCE(a.workflow_attempt, 1) < a.min_run_attempt))
           AND COALESCE(a.workflow_followed_at, a.created_at) >= ? AND (a.workflow_checked_at IS NULL OR a.workflow_checked_at <= ?)
         ORDER BY a.workflow_checked_at IS NOT NULL, a.workflow_checked_at, a.id LIMIT ?`, now - maxAgeMs, now - minIntervalMs, limit))
      .map((r) => attempt(r));
  }

  /** A null status records a failed check: the last known status stays, the check time advances. */
  async recordWorkflowStatus(attemptId: number, status: string | null, conclusion: string | null, now: number, runAttempt: number | null = null): Promise<void> {
    await this.core.locked(async () => {
      const before = (await this.core.get(
        `SELECT workflow_status AS status, html_url AS "htmlUrl", workflow_attempt AS "workflowAttempt", min_run_attempt AS "minRunAttempt" FROM attempts WHERE id = ?`,
        attemptId,
      )) as { status: string | null; htmlUrl: string | null; workflowAttempt: number | null; minRunAttempt: number | null } | null;
      if (!before) return;
      const awaitingRerun = before.minRunAttempt !== null && (before.workflowAttempt ?? 1) < before.minRunAttempt;
      // A slower periodic read may arrive after a webhook already recorded completion.
      if (before.status === "completed" && !awaitingRerun) return;
      // After a re-run (confirmed or uncertain), ignore a late read that still reports the earlier run attempt.
      if (status === null || (before.minRunAttempt !== null && runAttempt !== null && runAttempt < before.minRunAttempt)) {
        await this.core.run("UPDATE attempts SET workflow_checked_at = ? WHERE id = ?", now, attemptId);
        return;
      }
      // Never reopen a completed attempt awaiting an uncertain re-run without an attempt number proving it moved forward.
      if (before.status === "completed" && awaitingRerun && runAttempt === null) return;
      await this.core.run(
        "UPDATE attempts SET workflow_status = ?, workflow_conclusion = ?, workflow_checked_at = ?, workflow_attempt = COALESCE(?, workflow_attempt) WHERE id = ?",
        status, conclusion, now, runAttempt, attemptId,
      );
      await this.attemptChanged(attemptId);
      if (status === "completed" && (conclusion === null || isFailureConclusion(conclusion))) {
        await this.emit(attemptId, (subject) => ({
          ...subject,
          type: "run_failed",
          attemptId,
          conclusion,
          htmlUrl: before.htmlUrl,
          ...(runAttempt !== null && { attempt: runAttempt }),
        }));
      }
    });
  }
}

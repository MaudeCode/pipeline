import { randomUUID } from "node:crypto";
import { compareHistory, type Observation } from "./apple";
import type { Archive } from "./builds";
import type { Cleanup } from "./cleanup";
import type { AppleObserver } from "./config";
import type { Raw } from "./database";
import type { Catalog, FlagAudit } from "./feature-flags";
import { refreshNotes, type Edition, type Publication } from "./release-notes";
import { MINUTE_MS, type StoreCore } from "./store-core";
import type { BuildMapping } from "./validation";

export class DistributionStore {
  constructor(private readonly core: StoreCore) {}

  // Feature flags

  async flagRepositories() {
    return (await this.core.all("SELECT repository FROM flag_revisions WHERE revision = 1 ORDER BY repository")).map(r => String(r.repository));
  }

  async flagRevision(repository: string, revision?: number) {
    const row = await this.core.get(
      `SELECT revision, catalog, audit FROM flag_revisions WHERE repository = ?${revision === undefined ? "" : " AND revision = ?"} ORDER BY revision DESC LIMIT 1`,
      repository, ...(revision === undefined ? [] : [revision]));
    return row && { revision: Number(row.revision), catalog: JSON.parse(String(row.catalog)) as Catalog, audit: JSON.parse(String(row.audit)) as FlagAudit };
  }

  async flagReceipt(repository: string, requestId: string) {
    const row = await this.core.get("SELECT audit FROM flag_revisions WHERE repository = ? AND request_id = ?", repository, requestId);
    return row && JSON.parse(String(row.audit)) as FlagAudit | null;
  }

  async flagHistory(repository: string, featureId: string, through: number) {
    const rows = await this.core.all(`SELECT audit, CASE WHEN feature_id IS NULL THEN catalog END AS manifest FROM flag_revisions
      WHERE repository = ? AND (feature_id = ? OR feature_id IS NULL) AND revision <= ? ORDER BY revision`, repository, featureId, through);
    const activity: FlagAudit[] = [];
    for (const row of rows) {
      if (row.manifest) {
        const flag = (JSON.parse(String(row.manifest)) as Catalog).flags.find(f => f.id === featureId);
        if (!flag) continue;
        if (flag.retired) {
          activity.push(JSON.parse(String(row.audit)));
          break;
        }
      }
      activity.push(JSON.parse(String(row.audit)));
    }
    return activity.reverse();
  }

  async appendFlags(repository: string, catalog: Catalog, audit: FlagAudit) {
    await this.core.write([{ resource: "feature-flags", repository }, { resource: "feature-flags", repository, by: this.core.copy }],
      "INSERT INTO flag_revisions (repository, revision, request_id, feature_id, catalog, audit) VALUES (?, ?, ?, ?, ?, ?)",
      repository, audit.expectedRevision + 1, audit.requestId, audit.action === "import" ? null : audit.featureId, JSON.stringify(catalog), JSON.stringify(audit));
  }

  /** A declaration review or a decision about this flag is evidence of activity. Another flag's decision isn't. */
  async flagActivity(repository: string, through: number) {
    const rows = await this.core.all(`SELECT audit FROM flag_revisions WHERE repository = ? AND revision IN
      (SELECT MAX(revision) FROM flag_revisions WHERE repository = ? AND revision <= ? GROUP BY feature_id)
      ORDER BY revision DESC`, repository, repository, through);
    const activity = new Map<string, string>();
    for (const row of rows) {
      const audit = JSON.parse(String(row.audit)) as FlagAudit;
      if (audit.action === "import") {
        activity.set("", audit.at);
        break;
      }
      activity.set(audit.featureId, audit.at);
    }
    return activity;
  }

  // Release notes

  async noteEdits(scope: string) {
    const rows = await this.core.all("SELECT edition FROM note_editions WHERE scope = ? ORDER BY revision", scope);
    return rows.map(row => JSON.parse(String(row.edition)) as Edition);
  }

  async appendEdition(app: AppleObserver, edit: Edition) {
    await this.core.write([{ resource: "feature-flags", repository: app.repository }], "INSERT INTO note_editions(scope, revision, repository, run_id, request_id, edition) VALUES (?, ?, ?, ?, ?, ?)",
      app.scope, edit.revision, app.repository, edit.runId, edit.requestId, JSON.stringify(edit));
  }

  async verifiedEditions(scope: string) {
    const rows = await this.core.all(`SELECT e.edition, a.snapshot, a.receipt FROM note_editions e
      JOIN build_archives a ON e.repository = a.repository AND e.run_id = a.run_id
      WHERE e.scope = ? AND a.receipt IS NOT NULL AND e.revision = (
        SELECT MAX(n.revision) FROM note_editions n WHERE n.scope = e.scope AND n.run_id = e.run_id
      )`, scope);
    return rows.map(row => ({ edit: JSON.parse(String(row.edition)) as Edition, archive: this.archive(row)! }));
  }

  async notePublications(scope: string, publicOnly = false) {
    const rows = await this.core.all(`SELECT publication FROM note_publications WHERE scope = ?
      ${publicOnly ? "AND channel IN ('beta', 'store')" : ""} ORDER BY sequence`, scope);
    return rows.map(row => JSON.parse(String(row.publication)) as Publication);
  }

  async publishNotes(app: AppleObserver, publication: Publication) {
    await this.core.run(`INSERT INTO note_publications(scope, sequence, snapshot_id, channel, publication)
      SELECT ?, COALESCE(MAX(sequence), 0) + 1, ?, ?, ? FROM note_publications WHERE scope = ?`,
      app.scope, publication.snapshotId, publication.channel, JSON.stringify(publication), app.scope);
    if (app.changelog && publication.channel !== "internal") this.core.changed({ resource: "changelog", repository: app.repository });
  }

  // Build archives

  private archive(row: Raw | null | undefined): Archive | null {
    return row ? { snapshot: JSON.parse(String(row.snapshot)), receipt: row.receipt ? JSON.parse(String(row.receipt)) : null } : null;
  }

  async buildHistory(repository: string) {
    const rows = await this.core.all("SELECT snapshot, receipt FROM build_archives WHERE repository = ?", repository);
    return rows.map(row => this.archive(row)!);
  }

  async buildForRun(repository: string, runId: string) {
    return this.archive(await this.core.get("SELECT snapshot, receipt FROM build_archives WHERE repository = ? AND run_id = ?", repository, runId));
  }

  async numberedBuild(appId: string, platform: string, version: string, number: string) {
    return this.archive(await this.core.get(
      "SELECT snapshot, receipt FROM build_archives WHERE app_id = ? AND platform = ? AND version = ? AND build_number = ?",
      appId, platform, version, Number(number)));
  }

  async lastBuild(appId: string, platform: string, version: string, distributionOnly = false) {
    return this.archive(await this.core.get(
      `SELECT snapshot, receipt FROM build_archives WHERE app_id = ? AND platform = ? AND version = ?
       ${distributionOnly ? "AND variant = 'distribution'" : ""} ORDER BY build_number DESC LIMIT 1`, appId, platform, version));
  }

  async reserveBuild(snapshot: Archive["snapshot"]) {
    const { repository, runId, appId, platform, version, number, variant } = snapshot;
    return this.core.write([{ resource: "feature-flags", repository }],
      `INSERT INTO build_archives (repository, run_id, app_id, platform, version, build_number, variant, snapshot)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
      repository, runId, appId, platform, version, Number(number), variant, JSON.stringify(snapshot));
  }

  async recordProduct(repository: string, runId: string, receipt: NonNullable<Archive["receipt"]>) {
    return this.core.write([{ resource: "feature-flags", repository }],
      "UPDATE build_archives SET receipt = ? WHERE repository = ? AND run_id = ? AND receipt IS NULL",
      JSON.stringify(receipt), repository, runId);
  }

  // Flag cleanups

  /** Remember every preview until a different live shipment freezes the request permanently. */
  async recordCleanup(shipment: Cleanup["shipment"], quarantine: string | null) {
    const { repository, appId, platform, featureId, snapshotId } = shipment.evidence;
    await this.core.locked(async () => {
      const previous = await this.core.get(
        "SELECT shadow_snapshots, quarantine FROM flag_cleanups WHERE app_id = ? AND platform = ? AND feature_id = ?",
        appId, platform, featureId);
      if (previous && !previous.shadow_snapshots && !previous.quarantine) return;
      const previews: string[] = previous?.shadow_snapshots ? JSON.parse(String(previous.shadow_snapshots)) : [];
      if (previews.includes(snapshotId)) return;
      if (shipment.mode === "shadow") previews.push(snapshotId);
      await this.core.write([{ resource: "feature-flags", repository }],
        `INSERT INTO flag_cleanups (app_id, platform, feature_id, repository, shipment, quarantine, shadow_snapshots)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (app_id, platform, feature_id) DO UPDATE
         SET shipment = excluded.shipment, quarantine = excluded.quarantine, shadow_snapshots = excluded.shadow_snapshots
         WHERE flag_cleanups.repository = excluded.repository AND
           (flag_cleanups.quarantine IS NOT NULL OR flag_cleanups.shadow_snapshots IS NOT NULL)`,
        appId, platform, featureId, repository, JSON.stringify(shipment), quarantine,
        previews.length && (quarantine || shipment.mode === "shadow") ? JSON.stringify(previews) : null);
    });
  }

  async cleanups(repository: string, due?: number): Promise<Cleanup[]> {
    const rows = await this.core.all(`SELECT shipment, quarantine, ticket, problem, attempt FROM flag_cleanups WHERE repository = ?
      ${due === undefined ? "" : "AND ticket IS NULL AND shadow_snapshots IS NULL AND quarantine IS NULL AND due_at <= ?"}`, repository, ...(due === undefined ? [] : [due]));
    return rows.map(r => ({
      shipment: JSON.parse(String(r.shipment)), quarantine: r.quarantine as string | null,
      ticket: r.ticket ? JSON.parse(String(r.ticket)) : null, problem: r.problem as string | null,
      interrupted: r.attempt !== null,
    }));
  }

  async beginCleanup(shipment: Cleanup["shipment"], now: number) {
    const { appId, platform, featureId } = shipment.evidence;
    const attempt = randomUUID();
    const won = await this.core.run(`UPDATE flag_cleanups SET attempt = ?, due_at = ?, shipment = ?
      WHERE app_id = ? AND platform = ? AND feature_id = ? AND ticket IS NULL AND shadow_snapshots IS NULL AND quarantine IS NULL AND due_at <= ?`,
      attempt, now + MINUTE_MS, JSON.stringify(shipment), appId, platform, featureId, now);
    return won ? attempt : null;
  }

  async finishCleanup(repository: string, attempt: string, ticket: Cleanup["ticket"], problem: string | null, next: number) {
    await this.core.write([{ resource: "feature-flags", repository }],
      "UPDATE flag_cleanups SET ticket = ?, problem = ?, due_at = ?, attempt = NULL WHERE attempt = ?",
      ticket && JSON.stringify(ticket), problem, next, attempt);
  }

  // Apple observers

  /** Every observer transition, including the start of a refresh, changes the release page's freshness. */
  private writeDistribution(repository: string, sql: string, ...values: unknown[]) {
    return this.core.write([{ resource: "distribution", repository }], sql, ...values);
  }

  /** A signed event only brings the next read forward. Keep a bounded replay window, including across restarts. */
  async wakeApple({ scope, repository }: AppleObserver, digest: string): Promise<void> {
    await this.core.locked(async () => {
      const row = await this.core.get("SELECT deliveries FROM apple_observers WHERE scope = ?", scope);
      const recent: string[] = row ? JSON.parse(String(row.deliveries)) : [];
      if (recent.includes(digest)) return;
      await this.writeDistribution(repository, `INSERT INTO apple_observers(scope, deliveries) VALUES (?, ?)
        ON CONFLICT(scope) DO UPDATE SET due_at = 0, deliveries = excluded.deliveries`, scope, JSON.stringify([digest, ...recent.slice(0, 127)]));
    });
  }

  /** A read outlives no more than one lease. If the process disappears, another can start when it expires. */
  async beginApple({ scope, repository }: AppleObserver, account: string, ticket: string, now: number): Promise<boolean> {
    const row = await this.core.get("SELECT due_at, reading_until, retry_at FROM apple_observers WHERE scope = ?", scope);
    if (row && Math.max(Number(row.due_at), Number(row.reading_until), Number(row.retry_at)) > now) return false;
    return this.core.locked(async () => {
      if (await this.core.get("SELECT 1 FROM apple_observers WHERE account = ? AND problem = 'rate_limited' AND retry_at > ?", account, now)) return false;
      await this.core.run("INSERT INTO apple_observers(scope) VALUES (?) ON CONFLICT DO NOTHING", scope);
      return !!await this.writeDistribution(repository, `UPDATE apple_observers SET account = ?, ticket = ?, reading_until = ?, due_at = ?
        WHERE scope = ? AND due_at <= ? AND reading_until <= ? AND retry_at <= ?`, account, ticket, now + 120_000, now + 120_000, scope, now, now, now);
    });
  }

  async appleObservation(scope: string) {
    const row = await this.core.get("SELECT observation, problem, due_at, retry_at, ticket FROM apple_observers WHERE scope = ?", scope);
    const observation: Observation | null = row?.observation ? JSON.parse(String(row.observation)) : null;
    return {
      observation, problem: row?.problem ?? null, reading: !!row?.ticket,
      dueAt: Math.max(Number(row?.due_at ?? 0), Number(row?.retry_at ?? 0)),
    };
  }

  async finishApple(app: AppleObserver, ticket: string, next: number, update: (previous: Observation | null) => Observation): Promise<Observation | null> {
    const { scope } = app;
    return this.core.locked(async () => {
      const { observation } = await this.appleObservation(scope);
      const current = update(observation);
      // A webhook received after this read began has set due_at back to zero. Leave it due.
      const saved = await this.writeDistribution(app.repository, `UPDATE apple_observers SET observation = ?, ticket = NULL, reading_until = 0, problem = NULL,
        retry_at = 0, due_at = CASE WHEN due_at = 0 THEN 0 ELSE CAST(? AS BIGINT) END WHERE scope = ? AND ticket = ?`,
        JSON.stringify(current), next, scope, ticket);
      if (saved) await refreshNotes(this, app, current);
      return saved ? current : null;
    });
  }

  async failApple({ scope, repository }: AppleObserver, ticket: string, retry: number, problem: string): Promise<void> {
    await this.writeDistribution(repository, `UPDATE apple_observers SET ticket = NULL, reading_until = 0, problem = ?, retry_at = ?, due_at = 0
      WHERE scope = ? AND ticket = ?`, problem, retry, scope, ticket);
  }

  async appleHistory({ scope, repository }: AppleObserver, records: BuildMapping[], apply: boolean) {
    const compare = async () => {
      const { observation } = await this.appleObservation(scope);
      const result = compareHistory(observation, records);
      if (apply && !result.conflicts.length && result.additions.length) {
        await this.writeDistribution(repository, "UPDATE apple_observers SET observation = ? WHERE scope = ?", JSON.stringify(observation), scope);
      }
      return result;
    };
    return apply ? this.core.locked(compare) : compare();
  }
}

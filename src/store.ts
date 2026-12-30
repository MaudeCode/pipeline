import type { SQL } from "bun";
import type { Observation } from "./apple";
import type { Archive } from "./builds";
import type { Cleanup } from "./cleanup";
import type { AppleObserver } from "./config";
import type { Database, Rows } from "./database";
import type { Catalog, FlagAudit } from "./feature-flags";
import type { Edition, Publication } from "./release-notes";
import { AuthStore, type SessionRecord, type SignInKind, type TokenFields, type TokenRow } from "./store-auth";
import { ClusterStore, type CatchUp, type UsageRow, type WebhookRow } from "./store-cluster";
import { StoreCore, type Change, type Outcome } from "./store-core";
import { DistributionStore } from "./store-distribution";
import { ReleasesStore, type FixedKind, type ReleaseRun, type SavedKind, type StartFields, type StartRow } from "./store-releases";
import {
  SchedulesStore, type AttemptOutcome, type AttemptRow, type ClaimedAttempt, type DeploymentRow,
  type OccurrenceKind, type OccurrenceRow, type OccurrenceStatus, type ScheduleFields, type ScheduleRow,
} from "./store-schedules";
import type { BuildMapping } from "./validation";

export { SCHEMA_VERSION } from "./migrations";
export { CHANGES_KEPT, DAY_MS, DELIVERIES_KEPT_MS, HOUR_MS, MINUTE_MS, type Change, type Outcome } from "./store-core";
export { LIMIT_KEYS, NO_PERMISSIONS, type Permissions, type SessionRecord, type TokenFields, type TokenLimits, type TokenRow } from "./store-auth";
export { IDLE_ANSWER_MS, SAVED_KINDS, WEBHOOK_ANSWER_MS, type FixedKind, type ReleaseRun, type SavedKind } from "./store-releases";
export { type CatchUp, type UsageRow, type WebhookRow } from "./store-cluster";
export {
  type AttemptOutcome, type AttemptRow, type AttemptState, type ClaimedAttempt, type DeploymentRow,
  type DispatchRequest, type OccurrenceRow, type ScheduleFields, type ScheduleRow,
} from "./store-schedules";

/**
 * Persistence facade over Bun's SQL client, on SQLite or Postgres. Every state transition that guards against duplicate
 * dispatch is a single guarded write. A write that open pages show enters the change log in its own transaction.
 */
export class Store {
  private readonly auth: AuthStore;
  private readonly releases: ReleasesStore;
  private readonly distribution: DistributionStore;
  private readonly schedules: SchedulesStore;
  private readonly cluster: ClusterStore;

  private constructor(private readonly core: StoreCore) {
    this.auth = new AuthStore(core);
    this.releases = new ReleasesStore(core);
    this.distribution = new DistributionStore(core);
    this.schedules = new SchedulesStore(core);
    this.cluster = new ClusterStore(core, {
      endDeadTurns: (now) => this.releases.endDeadTurns(now),
      abandonPendingAttempts: (now, before) => this.schedules.abandonPendingAttempts(now, before),
    });
  }

  static async open(on: Database): Promise<Store> {
    return new Store(await StoreCore.open(on));
  }

  /** Hears each outcome once, after its write commits. A throwing listener never fails the write. */
  get onOutcome(): ((outcome: Outcome) => void) | undefined {
    return this.core.onOutcome;
  }

  set onOutcome(listener: ((outcome: Outcome) => void) | undefined) {
    this.core.onOutcome = listener;
  }

  /** Names this process among the copies of Pipeline that use the database. */
  get copy(): string {
    return this.core.copy;
  }

  /** Names this database's change log, so its revisions are not compared with another's. */
  get database(): string {
    return this.core.database;
  }

  /** The connection to the database, for tests. */
  get db(): SQL {
    return this.core.db;
  }

  /** Whether this is the only copy there can be. */
  get alone(): boolean {
    return this.core.alone;
  }

  listen(heard: (revision?: number) => void): Promise<void> {
    return this.core.listen(heard);
  }

  close(): Promise<void> {
    return this.core.close();
  }

  query(text: string, values: unknown[]): Promise<Rows> {
    return this.core.query(text, values);
  }

  locked<T>(fn: () => Promise<T>): Promise<T> {
    return this.core.locked(fn);
  }

  // Feature flags, release notes, build archives, flag cleanups, and Apple observers

  flagRepositories() {
    return this.distribution.flagRepositories();
  }

  flagRevision(repository: string, revision?: number) {
    return this.distribution.flagRevision(repository, revision);
  }

  flagReceipt(repository: string, requestId: string) {
    return this.distribution.flagReceipt(repository, requestId);
  }

  flagHistory(repository: string, featureId: string, through: number) {
    return this.distribution.flagHistory(repository, featureId, through);
  }

  appendFlags(repository: string, catalog: Catalog, audit: FlagAudit) {
    return this.distribution.appendFlags(repository, catalog, audit);
  }

  flagActivity(repository: string, through: number) {
    return this.distribution.flagActivity(repository, through);
  }

  noteEdits(scope: string) {
    return this.distribution.noteEdits(scope);
  }

  appendEdition(app: AppleObserver, edit: Edition) {
    return this.distribution.appendEdition(app, edit);
  }

  verifiedEditions(scope: string) {
    return this.distribution.verifiedEditions(scope);
  }

  notePublications(scope: string, publicOnly = false) {
    return this.distribution.notePublications(scope, publicOnly);
  }

  publishNotes(app: AppleObserver, publication: Publication) {
    return this.distribution.publishNotes(app, publication);
  }

  buildHistory(repository: string) {
    return this.distribution.buildHistory(repository);
  }

  buildForRun(repository: string, runId: string) {
    return this.distribution.buildForRun(repository, runId);
  }

  numberedBuild(appId: string, platform: string, version: string, number: string) {
    return this.distribution.numberedBuild(appId, platform, version, number);
  }

  lastBuild(appId: string, platform: string, version: string, distributionOnly = false) {
    return this.distribution.lastBuild(appId, platform, version, distributionOnly);
  }

  reserveBuild(snapshot: Archive["snapshot"]) {
    return this.distribution.reserveBuild(snapshot);
  }

  recordProduct(repository: string, runId: string, receipt: NonNullable<Archive["receipt"]>) {
    return this.distribution.recordProduct(repository, runId, receipt);
  }

  recordCleanup(shipment: Cleanup["shipment"], quarantine: string | null) {
    return this.distribution.recordCleanup(shipment, quarantine);
  }

  cleanups(repository: string, due?: number): Promise<Cleanup[]> {
    return this.distribution.cleanups(repository, due);
  }

  beginCleanup(shipment: Cleanup["shipment"], now: number) {
    return this.distribution.beginCleanup(shipment, now);
  }

  finishCleanup(repository: string, attempt: string, ticket: Cleanup["ticket"], problem: string | null, next: number) {
    return this.distribution.finishCleanup(repository, attempt, ticket, problem, next);
  }

  wakeApple(app: AppleObserver, digest: string): Promise<void> {
    return this.distribution.wakeApple(app, digest);
  }

  beginApple(app: AppleObserver, account: string, ticket: string, now: number): Promise<boolean> {
    return this.distribution.beginApple(app, account, ticket, now);
  }

  appleObservation(scope: string) {
    return this.distribution.appleObservation(scope);
  }

  finishApple(app: AppleObserver, ticket: string, next: number, update: (previous: Observation | null) => Observation): Promise<Observation | null> {
    return this.distribution.finishApple(app, ticket, next, update);
  }

  failApple(app: AppleObserver, ticket: string, retry: number, problem: string): Promise<void> {
    return this.distribution.failApple(app, ticket, retry, problem);
  }

  appleHistory(app: AppleObserver, records: BuildMapping[], apply: boolean) {
    return this.distribution.appleHistory(app, records, apply);
  }

  // Change log, copies, rate limits, usage, webhook, and relay

  record(changes: Change[]): Promise<void> {
    return this.cluster.record(changes);
  }

  revision(): Promise<number> {
    return this.cluster.revision();
  }

  changesBetween(since: number, through: number): Promise<Change[] | null> {
    return this.cluster.changesBetween(since, through);
  }

  renew(lifeMs: number, now: number): Promise<{ leads: boolean; abandoned: number }> {
    return this.cluster.renew(lifeMs, now);
  }

  leads(): Promise<boolean> {
    return this.cluster.leads();
  }

  limit(installation: number, endsAt: number): Promise<void> {
    return this.cluster.limit(installation, endsAt);
  }

  limits(now: number): Promise<{ installation: number; endsAt: number }[]> {
    return this.cluster.limits(now);
  }

  addUsage(rows: Iterable<UsageRow>, keepSince: number): Promise<void> {
    return this.cluster.addUsage(rows, keepSince);
  }

  usageSince(after: number): Promise<UsageRow[]> {
    return this.cluster.usageSince(after);
  }

  getWebhook(): Promise<WebhookRow | null> {
    return this.cluster.getWebhook();
  }

  deleteWebhook(): Promise<void> {
    return this.cluster.deleteWebhook();
  }

  recordCatchUp(secret: string, catchUp: CatchUp): Promise<void> {
    return this.cluster.recordCatchUp(secret, catchUp);
  }

  recordEveryEvent(every: boolean): Promise<void> {
    return this.cluster.recordEveryEvent(every);
  }

  setWebhookSecret(secret: string, now: number): Promise<void> {
    return this.cluster.setWebhookSecret(secret, now);
  }

  receiveWebhook(id: string, digest: string) {
    return this.cluster.receiveWebhook(id, digest);
  }

  recordDelivery(event: string, repository: string | null, now: number): Promise<void> {
    return this.cluster.recordDelivery(event, repository, now);
  }

  relayRevision(app: string, scope: string, etag: string) {
    return this.cluster.relayRevision(app, scope, etag);
  }

  verifyRelay(app: string, revision: number, etag: string, verified: boolean) {
    return this.cluster.verifyRelay(app, revision, etag, verified);
  }

  pendingWebsite(app: string, revision: number, etag: string, now: number) {
    return this.cluster.pendingWebsite(app, revision, etag, now);
  }

  recordWebsite(app: string, etag: string, occurrenceId: number) {
    return this.cluster.recordWebsite(app, etag, occurrenceId);
  }

  beginReplay(delivery: string, generation: number, actor: string, at: number) {
    return this.cluster.beginReplay(delivery, generation, actor, at);
  }

  finishReplay(request: string, result: string) {
    return this.cluster.finishReplay(request, result);
  }

  relayIncident(name: string, active: boolean) {
    return this.cluster.relayIncident(name, active);
  }

  sentRelayIncident(event: string) {
    return this.cluster.sentRelayIncident(event);
  }

  // Sign-ins, sessions, API tokens, and connections

  dropExpired(now: number): Promise<void> {
    return this.auth.dropExpired(now);
  }

  saveSignIn(kind: SignInKind, keyHash: string, contents: string, expiresAt: number, now: number, most: number): Promise<boolean> {
    return this.auth.saveSignIn(kind, keyHash, contents, expiresAt, now, most);
  }

  takeSignIn(kind: SignInKind, keyHash: string, now: number): Promise<string | null> {
    return this.auth.takeSignIn(kind, keyHash, now);
  }

  insertSession(idHash: string, identity: string, expiresAt: number, now: number): Promise<void> {
    return this.auth.insertSession(idHash, identity, expiresAt, now);
  }

  getSession(idHash: string, now: number): Promise<SessionRecord | null> {
    return this.auth.getSession(idHash, now);
  }

  updateSessionIdentity(idHash: string, identity: string, now: number, was: string | null = null): Promise<boolean> {
    return this.auth.updateSessionIdentity(idHash, identity, now, was);
  }

  claimRenewal(idHash: string, was: string, now: number, until: number): Promise<boolean> {
    return this.auth.claimRenewal(idHash, was, now, until);
  }

  releaseRenewal(idHash: string, until: number): Promise<void> {
    return this.auth.releaseRenewal(idHash, until);
  }

  endRefusedSession(idHash: string, was: string, now: number): Promise<boolean> {
    return this.auth.endRefusedSession(idHash, was, now);
  }

  renewSession(idHash: string, now: number, expiresAt: number, unless: number): Promise<boolean> {
    return this.auth.renewSession(idHash, now, expiresAt, unless);
  }

  deleteSession(idHash: string): Promise<void> {
    return this.auth.deleteSession(idHash);
  }

  listTokens(): Promise<TokenRow[]> {
    return this.auth.listTokens();
  }

  getToken(id: number): Promise<TokenRow | null> {
    return this.auth.getToken(id);
  }

  tokenByHash(hash: string): Promise<TokenRow | null> {
    return this.auth.tokenByHash(hash);
  }

  insertToken(f: TokenFields, hash: string, now: number): Promise<TokenRow> {
    return this.auth.insertToken(f, hash, now);
  }

  updateToken(id: number, f: TokenFields): Promise<void> {
    return this.auth.updateToken(id, f);
  }

  setTokenHash(id: number, hash: string): Promise<void> {
    return this.auth.setTokenHash(id, hash);
  }

  revokeToken(id: number, now: number): Promise<boolean> {
    return this.auth.revokeToken(id, now);
  }

  touchToken(token: Pick<TokenRow, "id" | "lastUsedAt">, now: number, minIntervalMs: number): Promise<void> {
    return this.auth.touchToken(token, now, minIntervalMs);
  }

  getConnections(): Promise<string | null> {
    return this.auth.getConnections();
  }

  setConnections(contents: string): Promise<void> {
    return this.auth.setConnections(contents);
  }

  // Starts, page snapshots, fixed answers, and release repositories

  takeTurn(id: string, repository: string, now: number): Promise<boolean> {
    return this.releases.takeTurn(id, repository, now);
  }

  saveStart(id: string, fields: StartFields, now: number): Promise<boolean> {
    return this.releases.saveStart(id, fields, now);
  }

  pendingBuild(repository: string, workflow: string) {
    return this.releases.pendingBuild(repository, workflow);
  }

  dispatchedBuild(repository: string, runId: string) {
    return this.releases.dispatchedBuild(repository, runId);
  }

  saveStartedRun(id: string, run: ReleaseRun): Promise<void> {
    return this.releases.saveStartedRun(id, run);
  }

  forgetStart(id: string): Promise<void> {
    return this.releases.forgetStart(id);
  }

  endTurn(id: string, now: number): Promise<void> {
    return this.releases.endTurn(id, now);
  }

  startsOf(repository: string, workflow: string, tag: string): Promise<StartRow[]> {
    return this.releases.startsOf(repository, workflow, tag);
  }

  matchStart(starts: StartRow[], run: ReleaseRun) {
    return this.releases.matchStart(starts, run);
  }

  readStart(kind: SavedKind, repository: string, now: number): Promise<number> {
    return this.releases.readStart(kind, repository, now);
  }

  remember(source: string, kind: SavedKind, repository: string, answer: { checkedAt: string }, opts: { active: boolean; outdated: boolean }): Promise<void> {
    return this.releases.remember(source, kind, repository, answer, opts);
  }

  markSaved(source: string, kinds: SavedKind[], repository: string, now: number): Promise<void> {
    return this.releases.markSaved(source, kinds, repository, now);
  }

  markSavedMany(source: string, kinds: SavedKind[], repositories: string[], now: number): Promise<void> {
    return this.releases.markSavedMany(source, kinds, repositories, now);
  }

  markedAnswers(source: string): Promise<{ kind: SavedKind; repository: string }[]> {
    return this.releases.markedAnswers(source);
  }

  markedAnswersFor(source: string, repository: string): Promise<{ kind: SavedKind; repository: string }[]> {
    return this.releases.markedAnswersFor(source, repository);
  }

  knownRepositories(source: string): Promise<string[]> {
    return this.releases.knownRepositories(source);
  }

  unmark(repository: string): Promise<void> {
    return this.releases.unmark(repository);
  }

  pruneSnapshots(source: string, installed: string[]): Promise<void> {
    return this.releases.pruneSnapshots(source, installed);
  }

  currentAnswer(source: string, kind: SavedKind, repository: string, now: number, idleMs: number): Promise<unknown> {
    return this.releases.currentAnswer(source, kind, repository, now, idleMs);
  }

  savedRuns(source: string, repository: string): Promise<unknown[]> {
    return this.releases.savedRuns(source, repository);
  }

  rememberAllRuns(source: string, repositories: string[]): Promise<void> {
    return this.releases.rememberAllRuns(source, repositories);
  }

  savedRelease(source: string, repository: string): Promise<unknown> {
    return this.releases.savedRelease(source, repository);
  }

  releasePage(source: string): Promise<{ repositories: string[]; known: Record<string, unknown>; patchAfterDays: Record<string, number | null> }> {
    return this.releases.releasePage(source);
  }

  fixedAnswer(source: string, kind: FixedKind, repository: string, key: string): Promise<unknown> {
    return this.releases.fixedAnswer(source, kind, repository, key);
  }

  keepFixed(source: string, kind: FixedKind, repository: string, key: string, answer: unknown): Promise<void> {
    return this.releases.keepFixed(source, kind, repository, key, answer);
  }

  listReleaseRepositories(): Promise<string[]> {
    return this.releases.listReleaseRepositories();
  }

  addReleaseRepository(repository: string, now: number): Promise<void> {
    return this.releases.addReleaseRepository(repository, now);
  }

  removeReleaseRepository(repository: string): Promise<boolean> {
    return this.releases.removeReleaseRepository(repository);
  }

  patchAfterDays(repository: string): Promise<number | null> {
    return this.releases.patchAfterDays(repository);
  }

  setPatchAfterDays(repository: string, days: number | null): Promise<boolean> {
    return this.releases.setPatchAfterDays(repository, days);
  }

  patchCut(repository: string): Promise<{ tag: string; at: number } | null> {
    return this.releases.patchCut(repository);
  }

  recordPatchCut(repository: string, tag: string, at: number): Promise<void> {
    return this.releases.recordPatchCut(repository, tag, at);
  }

  claimPatchCheck(before: number, now: number): Promise<{ repository: string; days: number } | null> {
    return this.releases.claimPatchCheck(before, now);
  }

  // Schedules, occurrences, attempts, and deployments

  listSchedules(): Promise<ScheduleRow[]> {
    return this.schedules.listSchedules();
  }

  enabledScheduleIds(through: number): Promise<number[]> {
    return this.schedules.enabledScheduleIds(through);
  }

  getSchedule(id: number): Promise<ScheduleRow | null> {
    return this.schedules.getSchedule(id);
  }

  tokenScheduleNamed(tokenId: number, name: string): Promise<ScheduleRow | null> {
    return this.schedules.tokenScheduleNamed(tokenId, name);
  }

  countTokenSchedules(tokenId: number): Promise<number> {
    return this.schedules.countTokenSchedules(tokenId);
  }

  insertSchedule(f: ScheduleFields, cursorAt: number, nextRunAt: number | null, now: number, createdByTokenId: number | null): Promise<number> {
    return this.schedules.insertSchedule(f, cursorAt, nextRunAt, now, createdByTokenId);
  }

  updateSchedule(id: number, f: ScheduleFields, cursorAt: number, nextRunAt: number | null, now: number): Promise<void> {
    return this.schedules.updateSchedule(id, f, cursorAt, nextRunAt, now);
  }

  setEnabled(id: number, enabled: boolean, cursorAt: number, nextRunAt: number | null, now: number): Promise<void> {
    return this.schedules.setEnabled(id, enabled, cursorAt, nextRunAt, now);
  }

  advanceCursor(id: number, cursorAt: number, nextRunAt: number | null): Promise<void> {
    return this.schedules.advanceCursor(id, cursorAt, nextRunAt);
  }

  deleteSchedule(id: number): Promise<boolean> {
    return this.schedules.deleteSchedule(id);
  }

  insertOccurrence(scheduleId: number, kind: OccurrenceKind, at: number, status: OccurrenceStatus, now: number): Promise<number | null> {
    return this.schedules.insertOccurrence(scheduleId, kind, at, status, now);
  }

  latestManualAt(scheduleId: number): Promise<number | null> {
    return this.schedules.latestManualAt(scheduleId);
  }

  beginAttempt(occurrenceId: number, now: number): Promise<ClaimedAttempt | null> {
    return this.schedules.beginAttempt(occurrenceId, now);
  }

  finishAttempt(attemptId: number, outcome: AttemptOutcome, now: number): Promise<boolean> {
    return this.schedules.finishAttempt(attemptId, outcome, now);
  }

  retryableOccurrences(now: number): Promise<OccurrenceRow[]> {
    return this.schedules.retryableOccurrences(now);
  }

  skipClaimedScheduled(scheduleId: number): Promise<void> {
    return this.schedules.skipClaimedScheduled(scheduleId);
  }

  markMissed(occurrenceId: number): Promise<void> {
    return this.schedules.markMissed(occurrenceId);
  }

  skipOccurrences(scheduleId: number, times: number[], total: number, now: number): Promise<void> {
    return this.schedules.skipOccurrences(scheduleId, times, total, now);
  }

  latestOccurrences(scheduleIds: number[]): Promise<OccurrenceRow[]> {
    return this.schedules.latestOccurrences(scheduleIds);
  }

  listOccurrences(opts: { scheduleIds?: number[]; limit: number }): Promise<OccurrenceRow[]> {
    return this.schedules.listOccurrences(opts);
  }

  getOccurrence(id: number): Promise<OccurrenceRow | null> {
    return this.schedules.getOccurrence(id);
  }

  attemptsFor(occurrenceIds: number[]): Promise<AttemptRow[]> {
    return this.schedules.attemptsFor(occurrenceIds);
  }

  getAttempt(id: number): Promise<AttemptRow | null> {
    return this.schedules.getAttempt(id);
  }

  unlinkedAttempts(now: number, minIntervalMs: number, maxChecks: number, limit: number): Promise<AttemptRow[]> {
    return this.schedules.unlinkedAttempts(now, minIntervalMs, maxChecks, limit);
  }

  countAttemptsNeedingReview(): Promise<number> {
    return this.schedules.countAttemptsNeedingReview();
  }

  attemptsWithRuns(): Promise<AttemptRow[]> {
    return this.schedules.attemptsWithRuns();
  }

  linkedRunIds(candidates: number[]): Promise<Set<number>> {
    return this.schedules.linkedRunIds(candidates);
  }

  isRunLinked(runId: number): Promise<boolean> {
    return this.schedules.isRunLinked(runId);
  }

  recordReconcile(attemptId: number, now: number, run?: { id: number; url: string; htmlUrl: string }): Promise<boolean> {
    return this.schedules.recordReconcile(attemptId, now, run);
  }

  resolveAttempt(attemptId: number, now: number, resolution: { runId: number; runUrl: string; htmlUrl: string } | null): Promise<boolean> {
    return this.schedules.resolveAttempt(attemptId, now, resolution);
  }

  followDeployment(d: Omit<DeploymentRow, "id" | "createdAt" | "minAttempt"> & { minAttempt?: number | null }, now: number): Promise<void> {
    return this.schedules.followDeployment(d, now);
  }

  openDeployment(repository: string, runId: number): Promise<DeploymentRow | null> {
    return this.schedules.openDeployment(repository, runId);
  }

  deploymentsToPoll(now: number, minIntervalMs: number, maxAgeMs: number, maxLookups: number, limit: number): Promise<DeploymentRow[]> {
    return this.schedules.deploymentsToPoll(now, minIntervalMs, maxAgeMs, maxLookups, limit);
  }

  recordDeploymentStatus(d: DeploymentRow, run: { id: number; status: string; conclusion: string | null; htmlUrl: string; attempt?: number } | null, now: number): Promise<void> {
    return this.schedules.recordDeploymentStatus(d, run, now);
  }

  refollowDeployment(repository: string, runId: number, now: number, opts?: { uncertain?: boolean }): Promise<boolean> {
    return this.schedules.refollowDeployment(repository, runId, now, opts);
  }

  pruneDeployments(before: number, maxLookups: number): Promise<void> {
    return this.schedules.pruneDeployments(before, maxLookups);
  }

  openRun(repository: string, runId: number): Promise<AttemptRow | null> {
    return this.schedules.openRun(repository, runId);
  }

  reopenRun(repository: string, runId: number, now: number): Promise<boolean> {
    return this.schedules.reopenRun(repository, runId, now);
  }

  noteUncertainRerun(repository: string, runId: number, now: number): Promise<boolean> {
    return this.schedules.noteUncertainRerun(repository, runId, now);
  }

  reconcileRerun(repository: string, run: { id: number; status: string; conclusion: string | null; htmlUrl: string; attempt: number }, now: number): Promise<boolean> {
    return this.schedules.reconcileRerun(repository, run, now);
  }

  runsToPoll(now: number, minIntervalMs: number, maxAgeMs: number, limit: number): Promise<AttemptRow[]> {
    return this.schedules.runsToPoll(now, minIntervalMs, maxAgeMs, limit);
  }

  recordWorkflowStatus(attemptId: number, status: string | null, conclusion: string | null, now: number, runAttempt: number | null = null): Promise<void> {
    return this.schedules.recordWorkflowStatus(attemptId, status, conclusion, now, runAttempt);
  }
}

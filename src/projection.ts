import { createHash } from "node:crypto";
import { compareBuilds, type Publication } from "./release-notes";
import type { Cleanup } from "./cleanup";
import { archiveProblem, type Archive } from "./builds";
import type { AppleApp, AppleObserver } from "./config";
import { buildFlags, enabledForDistribution, type Flag } from "./feature-flags";
import { formatLocal } from "./cron";
import type { ReleaseState, UnreleasedCommit, WorkflowJob, WorkflowRun } from "./github";
import type { AttemptRow, AttemptState, CatchUp, OccurrenceRow, ScheduleRow, Store, TokenRow, WebhookRow } from "./store";
import { DAY_MS, MINUTE_MS } from "./store-core";
import { FULL_SHA, compareVersions, parseVersion, type nextReleases, type suggestRelease } from "./validation";

/** Format a count with its singular or plural noun (defaults to appending `"s"`). */
export function pluralize(count: number, singular: string, plural = `${singular}s`): string {
  return `${count} ${count === 1 ? singular : plural}`;
}

/** Server-owned presentation state. The UI renders these fields and makes no status decisions. */
type Tone = "ok" | "pending" | "warn" | "error" | "neutral";

const DISPATCH: Record<AttemptState, { label: string; tone: Tone }> = {
  pending: { label: "Sending", tone: "pending" },
  accepted: { label: "Accepted", tone: "ok" },
  rejected: { label: "Rejected", tone: "error" },
  rate_limited: { label: "Rate limited", tone: "warn" },
  not_sent: { label: "Not sent", tone: "warn" },
  unknown: { label: "Needs review", tone: "error" },
  abandoned: { label: "Not dispatched", tone: "neutral" },
};

const iso = (t: number | null) => (t === null ? null : new Date(t).toISOString());

/** GitHub lets a completed run be re-run for up to 30 days after it was first started. */
const RERUN_WINDOW_MS = 30 * DAY_MS;
/** Conclusions of a completed run whose failed jobs can be re-run. */
const RERUN_FAILED_CONCLUSIONS = new Set(["failure", "timed_out", "cancelled"]);

/** What actions GitHub allows on a workflow run, decided solely on the server from its state and start time. */
function runCan(status: string | null, conclusion: string | null, createdAt: number, now: number) {
  const active = status !== "completed";
  const rerun = !active && now - createdAt <= RERUN_WINDOW_MS;
  return {
    rerun,
    rerunFailed: rerun && conclusion !== null && RERUN_FAILED_CONCLUSIONS.has(conclusion),
    cancel: active,
  };
}

function attemptView(a: AttemptRow, now: number) {
  return {
    id: a.id,
    dispatch: { state: a.state, ...DISPATCH[a.state], httpStatus: a.httpStatus, error: a.error },
    createdAt: iso(a.createdAt),
    finishedAt: iso(a.finishedAt),
    request: a.request,
    run: a.runId === null ? null : { id: a.runId, url: a.htmlUrl, apiUrl: a.runUrl, can: runCan(a.workflowStatus, a.workflowConclusion, a.createdAt, now) },
    workflow: a.runId === null ? null : workflowView(a),
    needsReview: a.state === "unknown",
  };
}

/** Conclusions of a completed run that are not failures. */
const QUIET_CONCLUSIONS = new Set(["success", "skipped", "neutral"]);

/** Whether a completed run's conclusion represents a failure (non-null and not success, skipped or neutral). */
export function isFailureConclusion(conclusion: string | null): boolean {
  return conclusion !== null && !QUIET_CONCLUSIONS.has(conclusion);
}

/** The one status table for GitHub runs, jobs and steps. */
export function workflowBadge(status: string, conclusion: string | null): { label: string; tone: Tone } {
  const done = status === "completed";
  const tone: Tone = !done ? "pending" : conclusion === "success" ? "ok" : isFailureConclusion(conclusion) || conclusion === null ? "error" : "neutral";
  // A finished run is named by how it ended ("Success", "Timed out"); one still going by where it is ("In progress").
  const words = (done ? (conclusion ?? "unknown") : status).replace(/_/g, " ");
  return { label: words.charAt(0).toUpperCase() + words.slice(1), tone };
}

function workflowView(a: AttemptRow) {
  if (a.workflowStatus === null) return { status: null, conclusion: null, label: "Not checked yet", tone: "pending" as Tone, checkedAt: iso(a.workflowCheckedAt) };
  return { status: a.workflowStatus, conclusion: a.workflowConclusion, ...workflowBadge(a.workflowStatus, a.workflowConclusion), checkedAt: iso(a.workflowCheckedAt) };
}

export type RefType = "branch" | "tag";

/** GitHub Actions events whose `head_branch` is always a branch, never a tag. */
const BRANCH_EVENTS = new Set(["pull_request", "pull_request_target", "merge_group", "schedule"]);

/** Strip any `@ref` suffix from GitHub's workflow `path`, preserving `@` characters inside `.yml`/`.yaml` filenames. */
function workflowPath(path: string | null): string | null {
  const trimmed = path?.trim() ?? "";
  if (!trimmed) return null;
  const yamlWithRef = trimmed.match(/^(.+?\.ya?ml)@.*$/i);
  if (yamlWithRef) return yamlWithRef[1]!.trim() || null;
  if (/\.ya?ml$/i.test(trimmed)) return trimmed;
  const at = trimmed.indexOf("@");
  const clean = (at >= 0 ? trimmed.slice(0, at) : trimmed).trim();
  return clean || null;
}

/** A GitHub run as the API shows it. `active` says whether it can still change, so a page knows to keep following it. */
export function runView(r: WorkflowRun, repository: string, refType?: RefType, now = Date.now()) {
  return {
    id: r.id,
    repository,
    workflow: r.name,
    workflowPath: workflowPath(r.path),
    title: r.title,
    event: r.event,
    branch: r.headBranch,
    refType: !r.headBranch ? null : (refType ?? (BRANCH_EVENTS.has(r.event) ? "branch" : null)),
    sha: r.headSha,
    attempt: r.attempt,
    status: r.status,
    conclusion: r.conclusion,
    badge: workflowBadge(r.status, r.conclusion),
    active: r.status !== "completed",
    can: runCan(r.status, r.conclusion, r.createdAt, now),
    createdAt: iso(r.createdAt),
    updatedAt: iso(r.updatedAt),
    htmlUrl: r.htmlUrl,
  };
}

/** What follows `<name> ` in a run's title; null for a run titled otherwise. */
const titledSubject = (r: WorkflowRun, name: string) => (r.title?.startsWith(`${name} `) ? r.title.slice(name.length + 1) : null);

/** The version a run is for when its title is exactly `<name> <tag>`; null for any other run. */
function titledVersion(r: WorkflowRun, name: string): string | null {
  const tag = titledSubject(r, name);
  return tag && parseVersion(tag) ? tag : null;
}

/** Contract run-title prefixes (and deployment job names) from `RELEASES.md` in `MaudeCode/.github`. */
export const RUN_TITLES = {
  release: "Release",
  rebuild: "Rebuild",
  testflightPublic: "TestFlight Public",
  deployStaging: "Deploy Staging",
  promoteProduction: "Promote Production",
} as const;

/** The version a tag-last release run is for, from its title `Release <tag>`; null for any other run. */
export const releaseRunTag = (r: WorkflowRun) => titledVersion(r, RUN_TITLES.release);
export const rebuildRunTag = (r: WorkflowRun) => titledVersion(r, RUN_TITLES.rebuild);

/** The version a TestFlight Public run makes public, from its title `TestFlight Public <tag>`; null for any other run. */
export const promotionRunTag = (r: WorkflowRun) => titledVersion(r, RUN_TITLES.testflightPublic);

/**
 * How making `tag` public went: its newest TestFlight Public run, queued, running, succeeded or failed (a cancelled
 * run included, so it is offered again). Null when it has none. `runs` are newest first.
 */
export function promotionView(runs: WorkflowRun[], tag: string, repository: string, now = Date.now()) {
  const run = runs.find((r) => promotionRunTag(r) === tag);
  if (!run) return null;
  const state = run.status !== "completed" ? (run.status === "in_progress" ? "running" : "queued") : isFailureConclusion(run.conclusion) || run.conclusion !== "success" ? "failed" : "succeeded";
  return { tag, state: state as "queued" | "running" | "succeeded" | "failed", run: runView(run, repository, undefined, now) };
}

/** What a deployment's run title starts with, which is also the name of the job that deploys. */
export const DEPLOY_JOBS = { staging: RUN_TITLES.deployStaging, production: RUN_TITLES.promoteProduction } as const;
export type Environment = keyof typeof DEPLOY_JOBS;

/** The commit a run deploys to `environment`, from its title `Deploy Staging <sha>` or `Promote Production <sha>`; null for any other run. */
export function deployedRunSha(r: WorkflowRun, environment: Environment): string | null {
  const sha = titledSubject(r, DEPLOY_JOBS[environment]);
  return sha && FULL_SHA.test(sha) ? sha : null;
}

/** Whether a run was started by Vercel announcing a deployment, of whichever project and environment. */
export const announced = (r: WorkflowRun) => r.event === "repository_dispatch";

/** One environment: the commit it runs, its newest deployment run, and how that run went. `deployed` says whether a successful one deployed anything. */
export function environmentView(workflow: string | null, deployedSha: string | null, latest: { run: WorkflowRun; sha: string; deployed: boolean } | null, repository: string, now = Date.now()) {
  let badge = { label: "No deployment yet", tone: "neutral" as Tone };
  if (latest?.run.conclusion === "success" && !latest.deployed) badge = { label: "Nothing deployed", tone: "neutral" };
  else if (latest) {
    badge = workflowBadge(latest.run.status, latest.run.conclusion);
    // Shown beside the commit that runs there, so a run of another commit says whose it is.
    if (latest.sha !== deployedSha) badge.label = `${latest.sha.slice(0, 7)} ${badge.label.toLowerCase()}`;
  }
  return { workflow, deployedSha, latestRun: latest && runView(latest.run, repository, "branch", now), badge };
}

/** How long a release run that succeeded is given for its tag to show in GitHub's tag list. */
const RELEASE_SETTLE_MS = 2 * MINUTE_MS;

/**
 * A tag-last release under way: the newest release run for a version after `latest` that started after the latest
 * shipped release run, running or failed. One that succeeded is not an attempt once its tag is the latest release.
 * Just after it succeeds the tag list may not hold the tag yet; for that moment it is still the release in progress,
 * so a page following it keeps looking and does not settle on the release before. `runs` are newest first.
 */
export function releaseAttempt(runs: WorkflowRun[], latest: string | null, repository: string, now: number) {
  const after = (tag: string) => !latest || compareVersions(parseVersion(tag)!, parseVersion(latest)!) > 0;
  const shipped = latest === null ? -1 : runs.findIndex((r) => releaseRunTag(r) === latest && r.conclusion === "success");
  const candidates = shipped < 0 ? runs : runs.slice(0, shipped);
  const run = candidates.find((r) => releaseRunTag(r) !== null && after(releaseRunTag(r)!));
  if (!run) return null;
  const succeeded = run.conclusion === "success";
  if (succeeded && now - run.updatedAt > RELEASE_SETTLE_MS) return null;
  const tag = releaseRunTag(run)!;
  const running = succeeded || run.status !== "completed";
  return {
    tag,
    state: running ? ("running" as const) : ("failed" as const),
    badge: running ? { label: `Releasing ${tag}`, tone: "pending" as Tone } : { label: `${tag} failed`, tone: "error" as Tone },
    run: runView(run, repository, undefined, now),
  };
}

export type ReleaseRebuild = {
  tag: string | null;
  publicTag: string | null;
  available: boolean;
  run: ReturnType<typeof runView> | null;
};

export type ReleaseComparison = {
  unreleased: number | null;
  commits: Omit<UnreleasedCommit, "body">[];
  compareUrl: string | null;
  next: ReturnType<typeof nextReleases>;
  suggested: ReturnType<typeof suggestRelease>;
};

export type ReleasePublic = {
  workflow: string;
  runs: NonNullable<ReturnType<typeof promotionView>>[];
};

export type ReleaseDeployment = {
  staging: ReturnType<typeof environmentView>;
  production: ReturnType<typeof environmentView>;
  aheadOfProduction: boolean;
  canPromote: boolean;
  promoteBlocked: { ci: "running" | "failed" | "missing"; reason: string } | null;
};

export type ReleaseViewInput = {
  repository: string;
  checkedAt: string;
  workflow?: string | null;
  buildIntent?: boolean;
  rebuild?: ReleaseRebuild | null;
  attempt?: ReturnType<typeof releaseAttempt>;
  htmlUrl: string;
  defaultBranch: string;
  head: ReleaseState["head"];
  latest: { tag: string; releasedAt: number | null } | null;
  comparison: ReleaseComparison;
  runs: WorkflowRun[];
  public?: ReleasePublic | null;
  deployment?: ReleaseDeployment | null;
};

/** Assemble a repository's release view with one canonical shape across live reads and demo snapshots. */
export function buildReleaseView(input: ReleaseViewInput) {
  const workflow = input.workflow ?? null;
  const at = Date.parse(input.checkedAt);
  const now = Number.isFinite(at) ? at : Date.now();
  return {
    rebuild: input.rebuild ?? null,
    repository: input.repository,
    checkedAt: input.checkedAt,
    mode: workflow ? ("dispatch" as const) : ("tag" as const),
    workflow,
    ...(input.buildIntent && { buildIntent: true }),
    attempt: input.attempt ?? null,
    htmlUrl: input.htmlUrl,
    defaultBranch: input.defaultBranch,
    head: input.head,
    latest: input.latest && {
      tag: input.latest.tag,
      url: `${input.htmlUrl}/releases/tag/${encodeURIComponent(input.latest.tag)}`,
      releasedAt: iso(input.latest.releasedAt),
    },
    ...input.comparison,
    runs: input.runs.map((r) => runView(r, input.repository, !workflow && input.latest && r.headBranch === input.latest.tag ? "tag" : undefined, now)),
    public: input.public ?? null,
    deployment: input.deployment ?? null,
  };
}

export type ReleaseView = ReturnType<typeof buildReleaseView>;

export function jobView(j: WorkflowJob) {
  return {
    ...j,
    badge: workflowBadge(j.status, j.conclusion),
    active: j.status !== "completed",
    running: j.status === "in_progress",
    steps: j.steps.map((s) => ({
      ...s,
      badge: workflowBadge(s.status, s.conclusion),
      active: s.status !== "completed",
      running: s.status === "in_progress",
    })),
  };
}

export const OUTCOMES = ["attention", "pending", "ok"] as const;
export type Outcome = (typeof OUTCOMES)[number];

function occurrenceView(o: OccurrenceRow, attempts: AttemptRow[], now: number) {
  const views = attempts.map((a) => attemptView(a, now));
  const latest = views.at(-1) ?? null;
  const summary =
    o.status === "skipped"
      ? { label: "Skipped", tone: "neutral" as Tone }
      : o.status === "missed"
        ? { label: "Missed: could not dispatch within 30 minutes", tone: "error" as Tone }
        : latest
          ? { label: latest.dispatch.label, tone: latest.dispatch.tone }
          : { label: "Queued", tone: "pending" as Tone };
  // How a dispatch turned out, in the three ways a person filters by: it needs attention, it is still going, or it is fine.
  const tones = [summary.tone, latest?.workflow?.tone];
  const outcome: Outcome = tones.includes("error") || tones.includes("warn") ? "attention" : tones.includes("pending") ? "pending" : "ok";
  return {
    id: o.id,
    scheduleId: o.scheduleId,
    scheduleName: o.scheduleName,
    repository: o.repository,
    outcome,
    trigger: o.kind,
    scheduledAt: iso(o.scheduledAt),
    status: o.status,
    retryAt: iso(o.retryAt),
    summary,
    latestAttempt: latest,
    attempts: views,
  };
}

type OccurrenceView = ReturnType<typeof occurrenceView>;

export async function occurrenceViews(store: Store, rows: OccurrenceRow[], allowedRepository?: (repository: string) => boolean, now = Date.now()): Promise<OccurrenceView[]> {
  const attempts = await store.attemptsFor(rows.map((o) => o.id));
  const byOccurrence = Map.groupBy(attempts, (a) => a.occurrenceId);
  const views: OccurrenceView[] = [];
  for (const o of rows) {
    const all = byOccurrence.get(o.id) ?? [];
    const visible = allowedRepository ? all.filter((a) => allowedRepository(a.request.repository)) : all;
    if (all.length > 0 && visible.length === 0) continue;
    views.push(occurrenceView(o, visible, now));
  }
  return views;
}

export async function scheduleViews(store: Store, rows: ScheduleRow[], allowedRepository?: (repository: string) => boolean, now = Date.now()) {
  const occurrences = rows.length ? await store.latestOccurrences(rows.map((s) => s.id)) : [];
  const latest = new Map((await occurrenceViews(store, occurrences, allowedRepository, now)).map((view) => [view.scheduleId, view]));
  return rows.map((s) => projectSchedule(s, latest.get(s.id) ?? null));
}

export async function scheduleView(store: Store, s: ScheduleRow, allowedRepository?: (repository: string) => boolean, now = Date.now()) {
  return (await scheduleViews(store, [s], allowedRepository, now))[0]!;
}

function projectSchedule(s: ScheduleRow, last: OccurrenceView | null) {
  return {
    id: s.id,
    name: s.name,
    repository: s.repository,
    workflow: s.workflow,
    ref: s.ref,
    inputs: s.inputs,
    cron: s.cron,
    timezone: s.timezone,
    enabled: s.enabled,
    state: s.enabled ? { label: "Active", tone: "ok" as Tone } : { label: "Paused", tone: "neutral" as Tone },
    nextRunAt: iso(s.nextRunAt),
    nextRunLocal: s.nextRunAt === null ? null : formatLocal(s.nextRunAt, s.timezone),
    lastOccurrence: last,
    createdByToken: s.createdByToken,
    createdAt: iso(s.createdAt),
    updatedAt: iso(s.updatedAt),
  };
}

export function tokenView(t: TokenRow) {
  return {
    id: t.id,
    name: t.name,
    permissions: t.permissions,
    repositories: t.repositories,
    limits: t.limits,
    state: t.lastUsedAt !== null ? { label: "In use", tone: "ok" as Tone } : { label: "Never used", tone: "neutral" as Tone },
    createdAt: iso(t.createdAt),
    lastUsedAt: iso(t.lastUsedAt),
  };
}

/** The App's events whose deliveries refresh saved answers and open pages: GitHub's key for each, its name in the App's settings, and what is late without it. */
const WEBHOOK_EVENTS = [
  { event: "workflow_run", name: "Workflow runs", late: "New and finished runs show late" },
  { event: "workflow_job", name: "Workflow jobs", late: "A run's jobs show late" },
  { event: "push", name: "Pushes", late: "New commits and version tags can show late" },
  { event: "create", name: "Branch or tag creation", late: "New version tags can show late" },
  { event: "delete", name: "Branch or tag deletion", late: "Deleted version tags can show late" },
];

/** Each of those events, on or missing in the App as GitHub describes it. */
export function webhookEventsView(app: { events: string[]; settingsUrl: string }) {
  const events = WEBHOOK_EVENTS.map(({ event, name, late }) =>
    app.events.includes(event) ? { name, badge: { label: "On", tone: "ok" as Tone }, late: null } : { name, badge: { label: "Missing", tone: "warn" as Tone }, late },
  );
  return { events, settingsUrl: app.settingsUrl };
}

const WEBHOOK_BADGES = {
  off: { label: "Off", tone: "neutral" },
  unheard: { label: "No delivery yet", tone: "pending" },
  failed: { label: "Catch-up failed", tone: "warn" },
  catchingUp: { label: "Catching up", tone: "pending" },
  incomplete: { label: "Events missing", tone: "warn" },
  working: { label: "Working", tone: "ok" },
} satisfies Record<string, { label: string; tone: Tone }>;

/** Whether deliveries can be relied on to tell of every change, and why not. */
function webhookState(w: WebhookRow | null): keyof typeof WEBHOOK_BADGES {
  if (!w) return "off";
  if (w.deliveredAt === null) return "unheard";
  if (w.catchUp?.error) return "failed";
  if (!w.caughtUp) return "catchingUp";
  return w.everyEvent ? "working" : "incomplete";
}

export const webhookWorks = (w: WebhookRow | null) => webhookState(w) === "working";

/** What a catch-up found, in a sentence. */
function catchUpFound({ error, failed, everything }: CatchUp): string {
  if (error) return error;
  if (everything === "first") return "First catch-up. Every repository was read again.";
  if (everything === "gap") return "GitHub's list did not reach back far enough. Every repository was read again.";
  if (!failed) return "Nothing missed";
  const missed = `${pluralize(failed, "failed delivery", "failed deliveries")}.`;
  return everything ? `${missed} Every repository was read again.` : `${missed} What ${failed === 1 ? "it was" : "they were"} about was read again.`;
}

/** The webhook as its page shows it: whether it is working, its last delivery, and its last catch-up. */
export function webhookView(w: WebhookRow | null) {
  const state = webhookState(w);
  return {
    badge: WEBHOOK_BADGES[state],
    working: state === "working",
    events: WEBHOOK_EVENTS.map((e) => e.name),
    secret: w?.secret ?? null,
    createdAt: iso(w?.createdAt ?? null),
    delivery: w?.deliveredAt ? { at: iso(w.deliveredAt), event: w.event, repository: w.repository } : null,
    catchUp: w?.catchUp ? { at: iso(w.catchUp.at), found: catchUpFound(w.catchUp) } : null,
  };
}

/** Whether Apple is being read for an app, and since when its last answer stands. */
export function trackingView(app: Pick<AppleObserver, "repository" | "appId">, saved: Awaited<ReturnType<Store["appleObservation"]>>) {
  const { observation, problem } = saved;
  const badge = problem === "rate_limited" ? { label: "Rate limited", tone: "warn" as Tone } :
    problem ? { label: "Apple unavailable", tone: "warn" as Tone } :
    observation ? { label: "Tracking", tone: "ok" as Tone } : { label: "Checking", tone: "pending" as Tone };
  return { repository: app.repository, appId: app.appId, badge, checkedAt: iso(observation?.verifiedAt ?? null) };
}

/** The last complete Apple answer, with its age. A stale answer must never advertise a current install. */
export function distributionView(app: AppleObserver, saved: Awaited<ReturnType<Store["appleObservation"]>>, now: number) {
  const { observation, dueAt, problem, reading } = saved;
  const { repository, appId, bundleId, platform, storefront, groupId } = app;
  const fresh = !!observation && !problem && !reading && dueAt > now;
  const current = new Map(observation?.builds.map(build => [build.id, build]));
  const builds = (observation?.history ?? []).map(item => {
    const build = current.get(item.id);
    const expired = build ? build.expired || (build.expiresAt !== null && build.expiresAt <= now) : null;
    return {
      ...item, ...build, present: !!build, expired, expiresAt: iso(build?.expiresAt ?? null),
      internalAt: iso(item.internalAt ?? null), publicAt: iso(item.publicAt ?? null), storeAt: iso(item.storeAt ?? null),
      mapping: item.mapping ?? null,
      lastVerified: build ? { internal: build.internalActive, public: build.publicActive, store: build.storeActive } : null,
      internalActive: fresh && !expired && !!build?.internalActive,
      publicActive: fresh && !expired && !!build?.publicActive,
      storeActive: fresh && !!build?.storeActive,
    };
  });
  return {
    repository, appId, bundleId, platform, storefront, groupId, fresh, problem, reading,
    verifiedAt: iso(observation?.verifiedAt ?? null), nextReadAt: iso(dueAt || null),
    groupEnabled: observation?.groupEnabled ?? null, builds,
    selections: (observation?.selections ?? []).map(s => ({ ...s, lastVerifiedLive: s.live, live: fresh && s.live })),
  };
}

/** Workflow products and Apple observations have independent identities. Only an exact verified product can join
 * them, unless imported source evidence contradicts it. A run, tag or matching version alone proves nothing. */
export function buildHistoryView(repository: string, distribution: ReturnType<typeof distributionView> | null,
  archives: Archive[], selected: string | null) {
  const { builds: observed = [], ...observer } = distribution ?? {};
  const productKey = (b: { version: string; number: string }) => JSON.stringify([b.version, b.number]);
  const products = new Map(archives.filter(({ snapshot: s }) => s.variant !== "dev" &&
    s.appId === distribution?.appId && s.platform === distribution.platform && s.bundleId === distribution.bundleId)
    .map(archive => [productKey(archive.snapshot), archive]));
  const linked = new Set<Archive>();
  // Duplicate provider IDs for a numbered product would make attribution ambiguous.
  const counts = new Map<string, number>();
  for (const apple of observed) counts.set(productKey(apple), (counts.get(productKey(apple)) ?? 0) + 1);
  const rows = observed.map(apple => {
    const candidate = products.get(productKey(apple));
    const archive = candidate && !archiveProblem(candidate, apple.mapping, counts.get(productKey(apple))!) &&
      (candidate.snapshot.variant === "distribution" || !(apple.publicAt || apple.storeAt || apple.mapping?.publicAt || apple.mapping?.storeAt))
      ? candidate : null;
    if (archive) linked.add(archive);
    return { apple, archive };
  });
  const entries = [...rows, ...archives.filter(a => !linked.has(a)).map(archive => ({ apple: null, archive }))];
  const details = entries.map(({ apple, archive }) => {
    const snapshot = archive?.snapshot;
    const { version, number } = apple ?? snapshot!;
    const { appId, platform } = apple ? distribution! : snapshot!;
    const key = apple ? "apple-" + apple.id : "run-" + snapshot!.runId;
    const sha = apple?.mapping?.sha ?? snapshot?.sha ?? null;
    const status = !sha ? { label: "Source unknown", tone: "warn" } :
      !archive ? { label: "No archive", tone: "neutral" } :
      archive.receipt ? { label: "Verified archive", tone: "ok" } : { label: "Reserved", tone: "pending" };
    const summary = { key, version, number, appId, platform, appleId: apple?.id ?? null, sha, status, verified: !!archive?.receipt,
      variant: snapshot?.variant ?? null, workflow: snapshot?.workflow ?? null,
      href: "/releases?" + new URLSearchParams({ repository, build: key }) };
    return { ...summary, apple, archive };
  }).sort((a, b) => b.version.localeCompare(a.version, "en", { numeric: true }) ||
    b.number.localeCompare(a.number, "en", { numeric: true }) || a.key.localeCompare(b.key));
  const builds = details.map(({ apple: _, archive: __, ...summary }) => summary);
  const detail = selected === null ? undefined : details.find(d => d.key === selected ||
    (d.archive && "run-" + d.archive.snapshot.runId === selected)) ?? null;
  const channels = distribution && (["internal", "public", "store"] as const).map(channel => {
    const label = { internal: "Internal", public: "Public beta", store: "App Store" }[channel];
    const active = details.findIndex(d => d.apple?.[`${channel}Active`]);
    const last = details.findIndex(d => d.apple?.lastVerified?.[channel]);
    const historical = details.findIndex(d => d.apple?.[`${channel}At`]);
    const available = active >= 0;
    const build = builds[active] ?? builds[last] ?? builds[historical] ?? null;
    const uncertain = channel === "store" && distribution.selections.some(s => s.uncertainty);
    const badge = !distribution.fresh || (!available && uncertain) ? { label: "Unverified", tone: "warn" } :
      available ? { label: "Available", tone: "ok" } : { label: "Unavailable", tone: "neutral" };
    return { channel, label, available, badge, build };
  });
  const milestones = detail?.apple && channels?.map(({ channel, label }) => {
    const apple = detail?.apple;
    const state = channel === "store" ? apple?.storeState : channel === "public" ? apple?.external : apple?.internal;
    return { label, state: state?.replaceAll("_", " ") ?? null, first: apple?.[`${channel}At`] ?? null,
      imported: channel === "internal" ? null : apple?.mapping?.[`${channel}At`] ?? null };
  });
  if (detail?.archive) {
    // Snapshots from earlier releases predate the decision label. Never consult today's catalog.
    for (const flag of detail.archive.snapshot.flags) flag.decision ??= flagDecision(flag.included, flag.hold);
  }
  return { repository, observer: distribution ? observer : null, channels, builds,
    detail: detail ? { ...detail, milestones } : detail };
}

function flagDecision(included: boolean, hold: string | null) {
  return included ? "Included" : hold ? "Held" : "Excluded";
}

/** Where a feature ships, in one word. */
export const FLAG_STATES = {
  dev: { label: "Dev", tone: "neutral" },
  internal: { label: "Internal", tone: "pending" },
  public: { label: "Public", tone: "ok" },
  retired: { label: "Retired", tone: "neutral" },
} satisfies Record<string, { label: string; tone: Tone }>;

export function cleanupView(flag: Flag, cleanup: Cleanup | undefined) {
  if (!cleanup) return null;
  const { shipment, ticket, problem, quarantine } = cleanup;
  const state = flag.retired ? "archived" : quarantine ? "quarantined" : shipment.mode === "shadow" ? "shadow" :
    !enabledForDistribution(flag) ? "suspended" : problem ? "failed" : ticket ? "outstanding" : "pending";
  return { state, evidence: shipment.evidence, ticket, problem: quarantine ?? problem };
}

export function flagView(flag: Flag) {
  const state = flag.retired ? "retired" : flag.availability === "distribution" ? "public" : flag.availability;
  return { ...flag, state, ...FLAG_STATES[state] };
}

/** What a repository's flags still need from someone. `status` compares what was imported with the default branch. */
export function catalogView(status: string, flags: (Flag & { cleanup: ReturnType<typeof cleanupView> })[]): { label: string; tone: Tone } {
  if (status !== "current") return { label: "Changed in Git", tone: "warn" };
  const active = flags.filter(f => !f.retired);
  const held = active.filter(f => f.availability !== "distribution").length;
  const cleanup = active.filter(f => f.cleanup ? ["pending", "failed", "outstanding"].includes(f.cleanup.state) : f.shipped && f.availability === "distribution").length;
  const needs = [held && `${held} not public`, cleanup && `${cleanup} for cleanup`].filter(Boolean).join(" · ");
  return { label: needs || "All public", tone: held ? "neutral" : "ok" };
}

/** Use the same owner decisions for a preview and a reservation. A feature without one stays out and never blocks a build. */
export function buildView(rows: ReturnType<typeof flagView>[], variant: Parameters<typeof buildFlags>[1], activity: Map<string, string>, now: number) {
  const included = buildFlags(rows, variant).sort();
  const flags = rows.filter(f => !f.retired).map(({ id, availability, hold, state, label, tone }) => {
    const compiled = included.includes(id);
    const reason = hold ?? (availability === "internal" ? "Internal builds only" : label);
    const decision = flagDecision(compiled, hold);
    const since = activity.get(id) ?? activity.get("");
    const unchangedSince = !compiled && since && Date.parse(since) <= now - DAY_MS ? since : null;
    return { id, availability, hold, state, label, tone, decision, unchangedSince, included: compiled, reason };
  });
  return { variant, declared: flags.map(f => f.id).sort(), included, flags };
}

/** The only public serialization, including all nested history. Source IDs and feature decisions stay private. */
export function changelogView(app: AppleApp, publications: Publication[], builds: ReturnType<typeof distributionView>["builds"]) {
  const publicRows = publications.filter(p => p.channel === "beta" || p.channel === "store").sort(compareBuilds);
  const notes = (rows: Publication["delta"]) => rows.map(({ sourceId, text, highlights }) => ({
    anchor: createHash("sha256").update(JSON.stringify([app.appId, sourceId])).digest("hex").slice(0, 32),
    text, highlights,
  }));
  const identity = ({ number, channel, releasedAt }: Publication) => ({ number, channel, releasedAt });
  const versions = [...Map.groupBy(publicRows, p => p.version)].reverse().map(([version, rows]) => {
    const selected = rows.findLast(p => p.channel === "store") ?? rows.at(-1)!;
    return {
      version, ...identity(selected), notes: notes(selected.storeNotes ?? selected.versionNotes),
      active: selected.channel === "beta" && builds.some(b => b.id === selected.appleBuildId && b.publicActive),
      history: rows.map(p => ({ ...identity(p), delta: notes(p.delta) })),
    };
  });
  return { schema: 1, versions };
}

export function relayView({ state, copies, queue }: Awaited<ReturnType<typeof import("./relay").relayHealth>>) {
  const status = {
    healthy: { label: "Connected", tone: "ok" },
    degraded: { label: "Degraded", tone: "warn" },
    disconnected: { label: "No delivery workers", tone: "error" },
    offline: { label: "Disconnected", tone: "error" },
    stale: { label: "Stale connection", tone: "warn" },
  };
  return {
    state, badge: status[state],
    copies: copies.map(copy => ({ ...copy, peers: copy.peers.map(peer => ({ ...peer,
      badge: peer.connected === null ? null : { label: "Pipeline " + peer.name.slice(-1).toUpperCase() + (peer.connected ? " connected" : " disconnected"),
        tone: peer.connected ? "ok" : "error" },
    })), badge: copy.state === "online" ? status.healthy :
      copy.state === "offline" ? status.offline : status.stale })),
    queue: queue && {
      ...queue, storage: queue.pressure ? { label: "Free space or drain queue", tone: "error" } : null, oldest: iso(queue.oldest), lastSuccess: iso(queue.lastSuccess),
      failures: queue.failures.map(row => ({
        ...row, reason: row.reason === "expired" ? "Lease expired. Check worker connectivity." : "Refused. Check signing settings and processing logs.",
      })),
    },
  };
}

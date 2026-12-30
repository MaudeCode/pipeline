import { randomUUID } from "node:crypto";
import type { Answer } from "./answers";
import type { Principal } from "./auth";
import type { BuildRun } from "./builds";
import type { AppleObserver } from "./config";
import { pollBackoff } from "./database";
import { GitHubError, orNotFound, WORKFLOWS, type GitHubClient, type ReleaseState, type TagRef, type WorkflowRun } from "./github";
import { createFromGitHub, HttpError, json, SCHEDULER, who, type Action } from "./http";
import type { Logger } from "./log";
import {
  announced, buildHistoryView, buildReleaseView, buildView, DEPLOY_JOBS, deployedRunSha, distributionView,
  environmentView, promotionRunTag, promotionView, rebuildRunTag, releaseAttempt, releaseRunTag, RUN_TITLES, runView,
  type Environment,
} from "./projection";
import { DAY_MS, type FixedKind, type ReleaseRun, type SavedKind, type Store } from "./store";
import { compareVersions, FULL_SHA, latestRelease, nextReleases, parseVersion, sameRepository, suggestRelease, type DeploymentFields, type ReleaseFields } from "./validation";

/** How long a start stands for a run GitHub has not listed yet. */
const RELEASE_START_MS = 30_000;
/** How long a start waits for the one before it in its repository. */
const TURN_WAIT_MS = 30_000;
/** How often a repository with an automatic patch release is checked, and so how soon a failed one is tried again. */
const PATCH_CHECK_MS = DAY_MS;
/** How many unreleased commits a release view lists; its count and its suggested version cover them all. */
const UNRELEASED_SHOWN = 20;
/** How many of an environment's newest successful runs are asked whether they deployed. One is, unless they skipped for want of credentials. */
// ponytail: a commit deployed before that many skipped runs shows as not deployed; deploying it again shows it.
const DEPLOYED_LOOKBACK = 10;

export type ReleaseBuild = ReturnType<typeof buildView> & {
  repository: string;
  dispatchSha: string;
  sha: string;
  revision: number;
  blocked: string[];
  appId?: string;
  bundleId?: string;
  platform?: string;
};

type ReleasesDeps = {
  store: Store;
  source: string;
  github: GitHubClient;
  log: Logger;
  now: () => number;
  answerFor: (principal: Principal, kind: SavedKind, action: Action, url: URL) => Promise<Answer>;
  observer: (repository: string) => AppleObserver | undefined;
  releaseBuild: (
    repository: string,
    state: Pick<ReleaseState, "head" | "workflow" | "defaultBranch"> & { buildIntent?: boolean },
    sha: string,
    variant?: BuildRun["variant"],
  ) => Promise<ReleaseBuild | null>;
  changedProduct: (build: ReleaseBuild, tag: string, successfulRun?: number) => Promise<boolean>;
  isLeaving: () => boolean;
};

export function createReleases({ store, source, github, log, now, answerFor, observer, releaseBuild, changedProduct, isLeaving }: ReleasesDeps) {
  const fromGitHub = createFromGitHub(log);

  /**
   * When a release was made: its tag's date, or when the scheduler cut it as an automatic patch if that is later. A
   * tag without a date of its own is dated by its commit, and a patch of an unchanged head would read as old as ever.
   */
  async function madeAt(repository: string, tag: string, tagged: number | null): Promise<number | null> {
    const cut = await store.patchCut(repository);
    const cutAt = cut?.tag === tag ? cut.at : null;
    return tagged === null ? cutAt : Math.max(tagged, cutAt ?? 0);
  }

  /**
   * An answer that cannot change once given, known by the SHAs or run attempt it is about: the saved one, or what
   * `read` gets from GitHub. That is saved unless `final` says it can still change.
   */
  async function fixed<T>(kind: FixedKind, repository: string, key: string, read: () => Promise<T>, final = () => true): Promise<T> {
    const saved = await store.fixedAnswer(source, kind, repository, key);
    if (saved !== undefined) return saved as T;
    const answer = await read();
    if (final()) await store.keepFixed(source, kind, repository, key, answer);
    return answer;
  }

  /** The commit a release is of and when it was tagged. Known by what the tag points at, because a tag can be moved. */
  const taggedAs = (repository: string, ref: TagRef, head?: { sha: string; committedAt: string | null }) =>
    fixed("tag", repository, ref.sha, () => fromGitHub("the release's date", () => github.tagged(repository, ref, head)));

  /** A dispatch repository's release runs, newest first. Each names its version in its title. */
  // A release is a dispatch of its workflow. Asking for those alone, a full page of them, keeps a release that is
  // still running in view when the workflow also runs for pushes or pull requests.
  const releaseRuns = (repository: string, workflow: string) => fromGitHub("the release's runs", () => github.listRuns(repository, { workflow, event: "workflow_dispatch", limit: 100 }));

  /**
   * An environment's runs on the default branch, newest first, started by CI's success or by dispatch, and staging's
   * also by Vercel announcing a deployment (`repository_dispatch`). GitHub runs that event from the default branch's own
   * workflow file, and sending it needs write access. No other event counts: a fork's pull request from its own "main"
   * also runs on "main", with a workflow file and title of its making.
   */
  // ponytail: the newest 100, so promoting a commit that staging deployed before those means deploying it there again.
  const deploymentRuns = async (repository: string, workflow: string, branch: string, environment: Environment) =>
    (await fromGitHub("the deployment runs", () => github.listRuns(repository, { workflow, branch, limit: 100 })))
      .filter((r) => r.event === "workflow_run" || r.event === "workflow_dispatch" || (environment === "staging" && announced(r)));

  type DeployChecks = Map<string, Promise<boolean>>;

  /** A run counts only when its deploying job succeeded: one without credentials skips that job and still ends "success". */
  function didDeploy(repository: string, run: WorkflowRun, environment: Environment, seen?: DeployChecks): Promise<boolean> {
    if (run.conclusion !== "success") return Promise.resolve(false);
    const key = `${environment}:${run.id}.${run.attempt}`;
    const existing = seen?.get(key);
    if (existing) return existing;
    const check = (async () => {
      let finished = false;
      return fixed("deployment", repository, `${run.id}.${run.attempt}`, async () => {
        const jobs = await fromGitHub("the deployment's jobs", () => github.listJobs(repository, run.id));
        // GitHub's job list can trail the run, and a re-run's jobs take the place of these.
        finished = jobs.length > 0 && jobs.every((j) => j.status === "completed");
        return jobs.some((j) => j.name === DEPLOY_JOBS[environment] && j.conclusion === "success");
      }, () => finished);
    })();
    seen?.set(key, check);
    return check;
  }

  /** The commit an environment runs: that of the successful run that finished last, which a re-run of an older one can be. */
  async function deployedCommit(repository: string, runs: WorkflowRun[], environment: Environment, seen?: DeployChecks): Promise<string | null> {
    const succeeded = runs.filter((r) => r.conclusion === "success" && deployedRunSha(r, environment)).sort((a, b) => b.updatedAt - a.updatedAt);
    for (const run of succeeded.slice(0, DEPLOYED_LOOKBACK)) if (await didDeploy(repository, run, environment, seen)) return deployedRunSha(run, environment);
    return null;
  }

  /**
   * An environment's newest run that was a deployment, or is going to be one. A run skipped as a whole, as staging's is
   * for a commit whose CI failed, never was. Vercel announces every deployment of every project of the repository, and
   * only a finished run whose job was not skipped tells that it was about staging.
   */
  async function latestDeployment(repository: string, runs: WorkflowRun[], environment: Environment, seen?: DeployChecks) {
    for (const run of runs) {
      const sha = deployedRunSha(run, environment);
      if (!sha || run.conclusion === "skipped" || (announced(run) && run.status !== "completed")) continue;
      const deployed = await didDeploy(repository, run, environment, seen);
      if (announced(run) && run.conclusion === "success" && !deployed) continue;
      return { run, sha, deployed };
    }
    return null;
  }

  /** Explicit default-branch CI triggers accepted by the production promotion gate. */
  const CI_EVENTS = new Set(["push", "workflow_dispatch", "schedule"]);

  /** Why CI keeps a commit from production: it needs a successful run on the default branch, as the promotion workflow checks too. Null when it has one. */
  async function ciBlock(repository: string, sha: string, branch: string) {
    // Only explicit default-branch triggers count: fork pull requests, pull_request_target and merge_group can also report "main".
    const runs = (await fromGitHub("the commit's CI", () => orNotFound(github.listRuns(repository, { workflow: WORKFLOWS.ci, branch, sha, limit: 100 }), []))).filter((r) => CI_EVENTS.has(r.event));
    if (runs.some((r) => r.conclusion === "success")) return null;
    const [ci, why] = runs.some((r) => r.status !== "completed") ? (["running", "its CI is still running"] as const) : runs.length ? (["failed", "its CI did not pass"] as const) : (["missing", "CI has not run on it"] as const);
    return { ci, reason: `${sha.slice(0, 7)} can't be promoted: ${why}` };
  }

  /** What runs where, for a repository with a staging or promotion workflow. */
  async function deploymentView(repository: string, state: Pick<ReleaseState, "stagingWorkflow" | "promoteWorkflow" | "defaultBranch">, runs: Record<Environment, WorkflowRun[]>) {
    const seen: DeployChecks = new Map();
    const side = async (environment: Environment, workflow: string | null) => {
      const [sha, latest] = await Promise.all([
        deployedCommit(repository, runs[environment], environment, seen),
        latestDeployment(repository, runs[environment], environment, seen),
      ]);
      return environmentView(workflow, sha, latest, repository, now());
    };
    const [staging, production] = await Promise.all([side("staging", state.stagingWorkflow), side("production", state.promoteWorkflow)]);
    const aheadOfProduction = staging.deployedSha !== null && staging.deployedSha !== production.deployedSha;
    const promoting = runs.production.some((r) => r.status !== "completed" && deployedRunSha(r, "production"));
    const promotable = state.promoteWorkflow !== null && aheadOfProduction && !promoting;
    const promoteBlocked = promotable ? await ciBlock(repository, staging.deployedSha!, state.defaultBranch) : null;
    return { staging, production, aheadOfProduction, canPromote: promotable && !promoteBlocked, promoteBlocked };
  }

  async function compareRelease(repository: string, state: Omit<ReleaseState, "tags">, latest: string | null, base: string | null) {
    const head = state.head.sha;
    // Asked for by both SHAs, as it is saved: the tag's name could have moved since it was read.
    const unreleased = base ? await fixed("comparison", repository, `${base}...${head}`, () => fromGitHub("unreleased commits", () => github.unreleased(repository, base, head))) : null;
    return {
      unreleased: unreleased && unreleased.count,
      commits: (unreleased?.commits ?? []).slice(0, UNRELEASED_SHOWN).map(({ body: _, ...c }) => c),
      compareUrl: latest && `${state.htmlUrl}/compare/${encodeURIComponent(latest)}...${state.head.sha}`,
      next: nextReleases(latest),
      // Which of them the commits since the latest release call for, by their Conventional Commits types.
      suggested: suggestRelease(latest, (unreleased?.commits ?? []).map((c) => c.body), unreleased?.count),
    };
  }

  /** A repository's release view, all of it read from GitHub. */
  async function readRelease(repository: string, checkedAt: string) {
    const { tags, ...state } = await fromGitHub("the repository's releases", () => github.releaseState(repository));
    const latest = latestRelease(tags);
    const stable = state.rebuild ? latestRelease(tags, true) : null;
    const tagged = latest ? taggedAs(repository, state.refs.get(latest)!, state.head) : null;
    const stableTagged = stable === latest ? tagged : stable ? taggedAs(repository, state.refs.get(stable)!, state.head) : null;
    const stagingPromise = state.stagingWorkflow ? deploymentRuns(repository, state.stagingWorkflow, state.defaultBranch, "staging") : Promise.resolve([]);
    const productionPromise = state.promoteWorkflow ? deploymentRuns(repository, state.promoteWorkflow, state.defaultBranch, "production") : Promise.resolve([]);
    const deploymentPromise = state.stagingWorkflow || state.promoteWorkflow
      ? Promise.all([stagingPromise, productionPromise]).then(([staging, production]) => deploymentView(repository, state, { staging, production }))
      : Promise.resolve(null);
    const [comparison, runs, released, promotions, staging, production, deployment, stableInfo] = await Promise.all([
      Promise.resolve(tagged).then((t) => compareRelease(repository, state, latest, t && t.commit)),
      state.workflow
        ? releaseRuns(repository, state.workflow)
        : latest ? fromGitHub("the release's runs", () => github.listRuns(repository, { branch: latest, event: "push", limit: 10 })) : [],
      Promise.resolve(tagged).then((t) => t && madeAt(repository, latest!, t.at)),
      state.publicWorkflow ? releaseRuns(repository, state.publicWorkflow) : [],
      stagingPromise,
      productionPromise,
      deploymentPromise,
      stableTagged,
    ]);
    const attempt = state.workflow ? releaseAttempt(runs, latest, repository, now()) : null;
    const builds = stable ? runs.filter((r) => rebuildRunTag(r) === stable) : null;
    const processed = builds?.find((r) => r.conclusion === "success");
    // Public review belongs to a specific build. An older promotion cannot cover a replacement.
    const currentPromotions = processed ? promotions.filter((r) => promotionRunTag(r) !== stable || r.id > processed.id) : promotions;
    const publicTag = processed ? stable : latest;
    const view = buildReleaseView({
      repository,
      checkedAt,
      workflow: state.workflow,
      buildIntent: state.buildIntent,
      rebuild: builds && {
        tag: stable,
        publicTag,
        available: stableInfo!.commit !== state.head.sha && processed?.headSha !== state.head.sha &&
          !runs.some((r) => r.status !== "completed") && !promotions.some((r) => r.status !== "completed"),
        run: builds[0] ? runView(builds[0], repository, undefined, now()) : null,
      },
      attempt,
      htmlUrl: state.htmlUrl,
      defaultBranch: state.defaultBranch,
      head: state.head,
      latest: latest ? { tag: latest, releasedAt: released } : null,
      comparison,
      runs: state.workflow ? runs.filter((r) => latest !== null && (releaseRunTag(r) === latest || rebuildRunTag(r) === latest)) : runs,
      // Making the shipped version's TestFlight build public, when the repository has the workflow for it: the newest
      // run for the version the page shows.
      public: state.publicWorkflow ? {
        workflow: state.publicWorkflow,
        runs: [publicTag ? promotionView(currentPromotions, publicTag, repository, now()) : null].filter((p) => p !== null),
      } : null,
      // What staging and production run, when the repository has a workflow for either.
      deployment,
    });
    const active = [...runs, ...promotions, ...staging, ...production].some((r) => r.status !== "completed") || view.deployment?.promoteBlocked?.ci === "running";
    // A successful tag-last run can precede its tag in GitHub's list, and no delivery says when the tag appears.
    return { ...view, active, settling: attempt?.run.conclusion === "success" };
  }

  async function buildHistoryFor(repository: string, selected: string | null) {
    const app = observer(repository);
    const [saved, archives] = await Promise.all([app && store.appleObservation(app.scope), store.buildHistory(repository)]);
    return buildHistoryView(repository, app && saved ? distributionView(app, saved, now()) : null, archives, selected);
  }

  async function releaseAnswer(principal: Principal, url: URL) {
    const view = await answerFor(principal, "release", "release", url) as Awaited<ReturnType<typeof readRelease>>;
    const sha = url.searchParams.get("sha") ?? view.head.sha;
    if (url.searchParams.has("sha") && !FULL_SHA.test(sha)) throw new HttpError(400, { error: "Supply a full selected commit SHA" });
    const variant = url.searchParams.get("variant") ?? "distribution";
    if (variant !== "distribution" && variant !== "internalOnly" && variant !== "dev") throw new HttpError(400, { error: "Unknown build variant" });
    const selected = url.searchParams.get("build");
    const [build, history] = await Promise.all([
      releaseBuild(view.repository, view, sha, variant),
      buildHistoryFor(view.repository, selected),
    ]);
    const answer = history.observer || history.builds.length || selected !== null ? { ...view, history } : view;
    if (!build) return withPatch(answer);
    const rebuild = view.rebuild && { ...view.rebuild };
    if (rebuild) {
      const success = rebuild.run?.conclusion === "success" ? rebuild.run.id : undefined;
      const idle = !view.active;
      rebuild.available = variant === "distribution" && !build.blocked.length && sha === view.head.sha &&
        (rebuild.available || (idle && !!rebuild.tag && await changedProduct(build, rebuild.tag, success)));
    }
    return withPatch({ ...answer, rebuild, build });
  }

  async function releasesView(url: URL) {
    const { repositories, known, patchAfterDays } = await store.releasePage(source);
    // A flag link may name a repository that was never pinned on Releases. Do not add it as a side effect.
    const target = url.searchParams.get("repository");
    const linked = target && !repositories.includes(target) && await store.flagRevision(target) ? target : null;
    return {
      repositories,
      linked,
      known: Object.fromEntries(Object.entries(known).map(([r, view]) => [r, attachPatch(view, patchAfterDays[r] ?? null)])),
    };
  }

  /**
   * A release view as it is given out. The operator's automatic patch release is Pipeline's own setting, so it is
   * added here and never out of date: the days allowed without a release, and when the next is due. A repository with
   * no release yet has nothing to patch, so none is due.
   */
  function attachPatch(view: unknown, days: number | null) {
    const { latest } = view as { latest: { releasedAt: string | null } | null };
    const released = latest?.releasedAt ?? null;
    return { ...(view as object), patch: days && { afterDays: days, dueAt: released === null ? null : new Date(Date.parse(released) + days * DAY_MS).toISOString() } };
  }

  async function withPatch(view: unknown) {
    const { repository } = view as { repository: string };
    return attachPatch(view, await store.patchAfterDays(repository));
  }

  /**
   * A release or deployment was just started: its repository belongs on the Releases page whoever started it, so what
   * an agent releases is what the page shows. The write to GitHub already had its saved answers read again.
   */
  async function afterRelease(repository: string): Promise<void> {
    await store.addReleaseRepository(repository, now());
  }

  /**
   * Release a commit of the default branch: its head, or for a tag-last repository any commit since the last release.
   * Safe to retry: a tag already at that commit is the same release. Versions only go up. A repository releasing by tag gets the tag, which starts
   * its tag-triggered workflow; one releasing by dispatch gets its release workflow started, which tags last.
   */
  async function cutRelease(principal: Principal, { repository, tag, sha }: ReleaseFields, rebuild = false, expectedRevision?: unknown): Promise<Response> {
    github.invalidateReads(repository);
    const state = await fromGitHub("the repository's releases", () => github.releaseState(repository));
    const existingRef = state.refs.get(tag);
    const existing = existingRef
      ? existingRef.type === "commit" ? existingRef.sha : await fromGitHub("the tag", () => github.peelTag(repository, existingRef))
      : null;
    const release = { repository, tag, sha, tagUrl: `${state.htmlUrl}/releases/tag/${encodeURIComponent(tag)}` };
    if (!rebuild && existing === sha) return json({ release });
    const build = await releaseBuild(repository, state, sha);
    if (expectedRevision !== undefined && expectedRevision !== build?.revision) throw new HttpError(409, { error: "Refresh the build revision", build });
    if (build?.blocked.length) throw new HttpError(409, { error: build.blocked[0], build });
    if (rebuild) {
      if (!state.workflow || !state.rebuild) throw new HttpError(422, { error: "The release workflow does not support TestFlight rebuilds" });
      if (!existing || tag !== latestRelease(state.tags, true)) throw new HttpError(422, { error: "Choose the latest stable release" });
      if (sha !== state.head.sha || (!build && sha === existing)) throw new HttpError(409, { error: "Refresh and select a newer default branch head" });
      return dispatchRelease(principal, release, state.workflow, state.defaultBranch, build, sha === existing ? "same" : "new");
    }
    const alreadyAt = (commit: string) => new HttpError(409, { error: `${tag} already exists at ${commit.slice(0, 7)}`, fields: { tag: `${tag} already exists` } });
    if (existing !== null) throw alreadyAt(existing);
    // A tag-last repository releases any commit of its default branch, which its release workflow checks. A tag is
    // created here, at the head that was shown.
    if (!state.workflow && state.head.sha !== sha) {
      throw new HttpError(409, { error: `${state.defaultBranch} has moved to ${state.head.sha.slice(0, 7)}. Review it and cut the release again.`, head: state.head });
    }
    const latest = latestRelease(state.tags);
    if (latest && compareVersions(parseVersion(tag)!, parseVersion(latest)!) <= 0) {
      return json({ error: "Invalid release", fields: { tag: `Choose a version after ${latest}` } }, 400);
    }
    if (state.workflow) {
      if (build && latest) {
        const last = await taggedAs(repository, state.refs.get(latest)!, state.head);
        if (!await fromGitHub("the release source", () => github.isAncestor(repository, last.commit, sha))) {
          throw new HttpError(409, { error: "Select a commit on the default branch since the latest release", build });
        }
      }
      return dispatchRelease(principal, release, state.workflow, state.defaultBranch, build);
    }
    let outcome: "created" | "exists";
    try {
      outcome = await github.createTag(repository, tag, sha, `${repository.split("/")[1]} ${tag.slice(1)}`);
    } catch (err) {
      const refused = err instanceof GitHubError && err.status !== null && err.status >= 400 && err.status < 500 && err.retryAt === undefined;
      log.warn("Creating a release tag failed", { repository, tag, error: err });
      if (refused) throw new HttpError(409, { error: `GitHub refused ${tag}: ${err.message}` });
      throw new HttpError(502, { error: `Could not create ${tag}: ${(err as Error).message}. Retrying is safe.` });
    }
    if (outcome === "exists") {
      // Created by a concurrent request or an earlier try whose answer was lost.
      const commit = await fromGitHub("the tag", () => github.taggedCommit(repository, tag));
      if (commit !== sha) throw alreadyAt(commit ?? "an unknown commit");
      return json({ release });
    }
    await afterRelease(repository);
    log.info("Release tag created", { repository, tag, sha, by: who(principal) });
    return json({ release }, 201);
  }

  /**
   * Cut the next patch of each repository whose automatic patch release is due: its latest release is older than the
   * operator's days. The default branch's head is released even with nothing new, so a build that expires (a TestFlight
   * build lasts 90 days) is replaced in time. A repository with no release yet is left for its first to be cut by hand.
   */
  async function patchStale(): Promise<void> {
    for (;;) {
      if (isLeaving()) return;
      const next = (await store.leads()) && (await store.claimPatchCheck(now() - PATCH_CHECK_MS, now()));
      if (!next || isLeaving()) return;
      const { repository, days } = next;
      try {
        const state = await github.releaseState(repository);
        const latest = latestRelease(state.tags);
        if (!latest) continue;
        if (parseVersion(latest)!.pre.length > 0) {
          log.warn("Skipping automatic patch release for prerelease", { repository, latest });
          continue;
        }
        const made = await madeAt(repository, latest, (await taggedAs(repository, state.refs.get(latest)!, state.head)).at);
        if (made === null || !Number.isFinite(made)) {
          log.warn("Skipping automatic patch release without a release date", { repository, latest });
          continue;
        }
        if (now() - made < days * DAY_MS) continue;
        // ponytail: a tag-last release of another version still running is not waited for; its tag makes this patch's preflight refuse it, and the next check cuts after it.
        const tag = nextReleases(latest).patch;
        // Lost meanwhile, it is left for the next day's check, as after a stop.
        if (isLeaving() || !(await store.leads())) return;
        const cut = await cutRelease(SCHEDULER, { repository, tag, sha: state.head.sha });
        if (!cut.ok) throw new HttpError(cut.status, (await cut.json()) as Record<string, unknown>);
        // Counts only once that tag is the latest release, so a patch that fails is tried again.
        await store.recordPatchCut(repository, tag, now());
      } catch (err) {
        log.warn("Automatic patch release failed", { repository, error: err instanceof HttpError ? err.body.error : err });
      }
    }
  }

  /**
   * Start a dispatch repository's release workflow with the version and commit; the workflow creates the tag when it
   * succeeds. While that version's run is queued or running, cutting it again returns that run and starts nothing.
   */
  async function dispatchRelease(principal: Principal, release: ReleaseFields & { tagUrl: string }, workflow: string, branch: string, build: ReleaseBuild | null, rebuild?: "same" | "new"): Promise<Response> {
    const { repository, tag, sha } = release;
    const inputs: Record<string, string> = { tag, sha };
    if (rebuild) inputs.rebuild = "true";
    if (build) {
      const { flags: _, blocked: __, ...intent } = build;
      inputs.build_intent = JSON.stringify({ ...intent, version: tag.slice(1) });
    }
    const started = await dispatchOnce({
      repository,
      workflow,
      branch,
      tag,
      inputs,
      sha,
      runTag: rebuild ? rebuildRunTag : releaseRunTag,
      // A run still going, or one that succeeded and whose tag is about to show. Only a failure is retried.
      standing: async (runs) => {
        const active = runs.find(r => r.status !== "completed");
        if (active) return active;
        const success = runs.find(r => r.conclusion === "success" && (!rebuild || r.headSha === sha));
        if (build && rebuild && (success || rebuild === "same")) {
          if (await changedProduct(build, tag, success?.id)) return undefined;
          if (!success) throw new HttpError(409, { error: "A same-source rebuild needs a verified product with different distribution flags", build });
        }
        return success;
      },
      what: "a release workflow",
      again: "Cutting it again",
    });
    // The same release only when it is of the same commit: a version under way from another commit is not this
    // request's, and answering as if it were would report a commit no workflow was given.
    if (started.from !== sha) throw new HttpError(409, { error: `${tag} is already being released from ${started.from.slice(0, 7)}`, fields: { tag: `${tag} is already being released` } });
    if (!started.created) {
      const saved = build && started.run && await store.buildForRun(repository, String(started.run.id));
      const frozen = saved && { revision: saved.snapshot.revision, included: saved.snapshot.included, flags: saved.snapshot.flags };
      return json({ release: { ...release, run: started.run, ...(build && { build: frozen }) } });
    }
    await afterRelease(repository);
    log.info("Release workflow started", { repository, tag, sha, workflow, by: who(principal) });
    return json({ release: { ...release, run: started.run, ...(build && { build }) } }, 202);
  }

  /**
   * Make a shipped version's TestFlight build public: start the repository's TestFlight Public workflow with its tag.
   * While a run for that tag is queued or running, it is returned and nothing starts; after one finished, it starts again.
   */
  async function makePublic(principal: Principal, { repository, tag }: { repository: string; tag: string }): Promise<Response> {
    if (!(await store.listReleaseRepositories()).some((r) => sameRepository(r, repository))) throw new HttpError(404, { error: `${repository} is not on the Releases page` });
    github.invalidateReads(repository);
    const state = await fromGitHub("the repository's releases", () => github.releaseState(repository));
    const workflow = state.publicWorkflow;
    if (!workflow) throw new HttpError(422, { error: `${repository} has no ${RUN_TITLES.testflightPublic} workflow (.github/workflows/${WORKFLOWS.testflightPublic} taking a tag)` });
    const unreleased = `${tag} is not a released version of ${repository}`;
    if (!parseVersion(tag) || !state.tags.includes(tag)) throw new HttpError(422, { error: unreleased, fields: { tag: unreleased } });
    const started = await dispatchOnce({
      repository,
      workflow,
      branch: state.defaultBranch,
      tag,
      inputs: { tag },
      sha: state.head.sha,
      runTag: promotionRunTag,
      standing: (runs) => runs.find((r) => r.status !== "completed"),
      what: `the ${RUN_TITLES.testflightPublic} workflow`,
      again: "Making it public again",
    });
    const promotion = { repository, tag, run: started.run };
    if (!started.created) return json({ promotion });
    log.info(`${RUN_TITLES.testflightPublic} workflow started`, { repository, tag, workflow, by: who(principal) });
    return json({ promotion }, 202);
  }

  /**
   * Deploy a commit of the default branch: to staging, its head unless another is named, or from staging to production,
   * what staging runs unless another commit staging deployed is named. Asking again for a commit on its way to staging
   * returns that run. Production takes one promotion at a time, whatever its commit, so asking during one is refused.
   */
  async function deploy(principal: Principal, environment: Environment, { repository, sha: asked }: DeploymentFields): Promise<Response> {
    github.invalidateReads(repository);
    const state = await fromGitHub("the repository's workflows", () => github.releaseState(repository));
    const workflow = environment === "staging" ? state.stagingWorkflow : state.promoteWorkflow;
    const name = DEPLOY_JOBS[environment];
    if (!workflow) throw new HttpError(422, { error: `${repository} has no ${name} workflow (.github/workflows/${environment === "staging" ? WORKFLOWS.deployStaging : WORKFLOWS.promoteProduction} taking a sha)` });
    const seen: DeployChecks = new Map();
    const staged = environment === "production" && state.stagingWorkflow ? await deploymentRuns(repository, state.stagingWorkflow, state.defaultBranch, "staging") : [];
    const sha = asked ?? (environment === "staging" ? state.head.sha : await deployedCommit(repository, staged, "staging", seen));
    if (!sha) throw new HttpError(409, { error: `Staging has not deployed any commit of ${repository}` });
    const short = sha.slice(0, 7);
    if (!(await fromGitHub("the commit", () => github.isAncestor(repository, sha, state.head.sha)))) {
      const error = `${short} is not a commit on ${state.defaultBranch}`;
      throw new HttpError(422, { error, fields: { sha: error } });
    }
    if (environment === "production") {
      const onStaging = await Promise.all(staged.filter((r) => deployedRunSha(r, "staging") === sha).map((r) => didDeploy(repository, r, "staging", seen)));
      if (!onStaging.includes(true)) throw new HttpError(409, { error: `Staging has not deployed ${short}. Deploy it there first.` });
      const blocked = await ciBlock(repository, sha, state.defaultBranch);
      if (blocked) throw new HttpError(409, { error: blocked.reason });
    }
    const started = await dispatchOnce({
      repository,
      workflow,
      branch: state.defaultBranch,
      // Any promotion stands in the way of another, so they all go by one name.
      tag: environment === "staging" ? sha : environment,
      label: short,
      inputs: { sha },
      sha,
      // An announced run only records what Vercel deployed, or skips, so it never stands in for a start.
      list: async () => (await deploymentRuns(repository, workflow, state.defaultBranch, environment)).filter((r) => !announced(r)),
      runTag: (r) => (environment === "staging" ? deployedRunSha(r, environment) : deployedRunSha(r, environment) && environment),
      standing: (runs) => runs.find((r) => r.status !== "completed"),
      what: `the ${name} workflow`,
      again: "Asking again",
      onStart: (run, before) => store.followDeployment({ repository, workflow, title: `${name} ${sha}`, runId: run?.id ?? null, afterRun: Math.max(0, ...before.map((r) => r.id)) }, now()),
    });
    if (!started.created && environment === "production") throw new HttpError(409, { error: `A promotion of ${repository} is already queued or running`, run: started.run });
    const deployment = { repository, environment, sha, run: started.run };
    if (!started.created) return json({ deployment });
    await afterRelease(repository);
    log.info(`${name} workflow started`, { repository, sha, workflow, by: who(principal) });
    return json({ deployment }, 202);
  }

  /**
   * Dispatch `workflow` for `tag` unless a run for it stands: returns that run and the commit it is for, or the run just
   * started. Starts take turns per repository, and a start moments ago stands until GitHub lists its run, so a version
   * is never started twice by requests that each looked before the other dispatched. Both are kept in the database, so
   * that holds whichever copies of Pipeline the requests reach, and after a restart.
   */
  async function dispatchOnce(o: {
    repository: string;
    workflow: string;
    branch: string;
    /** What a run is for and asked about by: a version, or a deployment's commit. */
    tag: string;
    /** How messages name it; `tag` when left out. */
    label?: string;
    inputs: Record<string, string>;
    /** The commit this start is for. */
    sha: string;
    /** The workflow's runs, newest first; its dispatches when left out. */
    list?: () => Promise<WorkflowRun[]>;
    /** The version a run of the workflow is for, from its title. */
    runTag: (r: WorkflowRun) => string | null;
    /** Of the tag's runs, newest first, the one that makes starting again unneeded. */
    standing: (runs: WorkflowRun[]) => WorkflowRun | undefined | Promise<WorkflowRun | undefined>;
    /** For messages: what is being started, and what asking again is. */
    what: string;
    again: string;
    /** Hears a start GitHub accepted or may have: its run when GitHub named one, and the tag's runs listed before it. */
    onStart?: (run: ReleaseRun | null, before: WorkflowRun[]) => Promise<void>;
  }): Promise<{ run: ReleaseRun | null; from: string; created: boolean }> {
    const { repository, workflow, tag, label = tag } = o;
    const id = randomUUID();
    const lost = () => new HttpError(503, { error: `Another start in ${repository} is still under way. Retrying is safe.` });
    // One start at a time per repository: a dispatch has no uniqueness of its own, so two requests that both
    // looked before either dispatched would each start a run.
    const giveUpAt = now() + TURN_WAIT_MS;
    for (let attempt = 0; !(await store.takeTurn(id, repository, now())); attempt++) {
      const remaining = giveUpAt - now();
      if (remaining <= 0) throw lost();
      await Bun.sleep(pollBackoff(attempt, remaining));
    }
    try {
      return await start();
    } finally {
      await store.endTurn(id, now()).catch((err) => log.error("Ending a start's turn failed, and is tried again", { repository, tag, error: err }));
    }

    async function start() {
      github.invalidateReads(repository);
      const runs = (await (o.list?.() ?? releaseRuns(repository, workflow))).filter((r) => o.runTag(r) === tag);
      const standing = await o.standing(runs);
      const fields = { workflow, tag: o.inputs.rebuild ? `rebuild ${tag}` : tag, sha: o.sha, known: runs.map((r) => r.id), buildIntent: o.inputs.build_intent };
      const starts = await store.startsOf(repository, fields.workflow, fields.tag);
      const started = starts[0];
      // A run is on the branch's head whatever commit it releases, so the commit is the one Pipeline started it for:
      // the run GitHub named, or, when the newest start's answer was lost, the one that was not listed before it. A run
      // Pipeline did not start is taken to be of its own commit.
      const mine = standing && await store.matchStart(starts, standing);
      if (standing) return { run: { id: standing.id, htmlUrl: standing.htmlUrl }, from: mine ? mine.sha : standing.headSha, created: false };
      // GitHub's run list can trail a dispatch it accepted. Until a run it did not list before shows up, the start
      // made moments ago stands; once one has, and finished, asking again is a retry.
      if (started && now() - started.at < RELEASE_START_MS && runs.every((r) => started.known.includes(r.id))) return { run: started.run, from: started.sha, created: false };
      // Saved first, so whatever becomes of this copy, another knows that GitHub may have been asked.
      if (!(await store.saveStart(id, fields, now()))) throw lost();
      const outcome = await github.dispatch({ repository, workflow, ref: o.branch, inputs: o.inputs });
      const failed = `Starting ${o.what} failed`;
      if (outcome.state === "rejected") {
        await store.forgetStart(id);
        log.warn(failed, { repository, tag, error: outcome.error });
        throw new HttpError(409, { error: `GitHub refused ${label}: ${outcome.error}` });
      }
      if (outcome.state === "not_sent" || outcome.state === "rate_limited") {
        // Nothing reached GitHub, or it turned the request away for now: there is no start to remember, and the
        // next request dispatches.
        await store.forgetStart(id);
        log.warn(failed, { repository, tag, error: outcome.error });
        const retryAt = outcome.retryAt ? { retryAt: new Date(outcome.retryAt).toISOString() } : {};
        throw new HttpError(outcome.state === "rate_limited" ? 503 : 502, { error: `Could not start ${label}: ${outcome.error}. Retrying is safe.`, ...retryAt });
      }
      // The start stands for an unknown outcome too: a lost answer or a 5xx can follow a run GitHub did create, and a
      // second dispatch before that run is listed would start the version twice.
      const run: ReleaseRun | null = outcome.runId ? { id: outcome.runId, htmlUrl: outcome.htmlUrl ?? null } : null;
      if (run) await store.saveStartedRun(id, run);
      await o.onStart?.(run, runs);
      if (outcome.state === "unknown") {
        log.warn(`Starting ${o.what} may have failed`, { repository, tag, error: outcome.error });
        throw new HttpError(502, { error: `Could not confirm ${label} started: ${outcome.error}. ${o.again} is safe: a run GitHub did start is found, not started twice.` });
      }
      return { run, from: o.sha, created: true };
    }
  }

  return {
    readRelease,
    buildHistoryFor,
    releaseAnswer,
    releasesView,
    cutRelease,
    patchStale,
    makePublic,
    deploy,
  };
}

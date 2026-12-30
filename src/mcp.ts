import { createMcpHandler, fromJsonSchema, McpServer } from "@modelcontextprotocol/server";
import type { Principal } from "./auth";
import { WORKFLOWS } from "./github";
import type { Logger } from "./log";
import { RUN_TITLES } from "./projection";
import { FLAG_ACTIONS, PATCH_AFTER_MAX_DAYS } from "./validation";

type Args = Record<string, unknown>;

const INSTRUCTIONS =
  "Manages cron schedules that dispatch GitHub Actions workflows. To add a schedule: call list_repositories, then list_workflows and list_refs for the repository, then preview_cron to check the timing, then create_schedule. To follow workflow runs, including ones Pipeline did not start: list_runs, then get_run for its jobs, steps and what can be done with it, and get_job_log for a finished job; rerun_run re-runs a finished run on its original commit and cancel_run cancels one still going, after checking can in get_run. To cut a release: get_release, then cut_release with a tag and the SHA of the commit to release (the head it returned, or in dispatch mode any commit since the latest release), then get_release again to follow its runs. A release puts its repository on the operator's Releases page; to set a repository up for releases before its first, or to give it an automatic patch release, call add_release_repository, and list_release_repositories shows the page's list. A repository with mode \"tag\" is released by creating the tag; one with mode \"dispatch\" by starting its release workflow, which creates the tag when it succeeds, and a failed attempt's version can be cut again. When get_release shows rebuild.available, call rebuild_release with the repository, rebuild.tag and head.sha to publish another TestFlight build without moving the tag. When get_release returns public, the repository can make a shipped version's TestFlight build public: call make_release_public with that version's tag, then get_release to follow the run. When get_release returns deployment, the repository deploys commits to staging and promotes them to production, apart from its releases: call deploy_staging, then promote_release once canPromote is true, and get_release to follow either. Feature flags decide which builds a feature ships in: dev, internal or public. list_flag_repositories and list_feature_flags show them, and decide_feature_flag moves one for the next build. A repository declares its flags in .github/feature-flags.json; once a change to that file is on the default branch, call preview_flag_import, then import_feature_flags with its sha. A refused call returns the API's JSON error, which names any permission this token lacks; the operator grants permissions.";

const ID = { type: "integer", minimum: 1 };
const REPOSITORY = { type: "string", description: "owner/repo, as list_repositories returns it" };
const CRON = { type: "string", description: "Five-field cron expression" };
const TIMEZONE = { type: "string", description: "IANA time zone, such as Europe/Berlin" };
const SCHEDULE = {
  name: { type: "string" },
  repository: REPOSITORY,
  workflow: { type: "string", description: "The value of a workflow from list_workflows" },
  ref: { type: "string", description: "Branch or tag from list_refs" },
  cron: CRON,
  timezone: TIMEZONE,
  inputs: { type: "object", description: "workflow_dispatch inputs", additionalProperties: { type: ["string", "number", "boolean"] } },
};
const SCHEDULE_REQUIRED = ["name", "repository", "workflow", "ref", "cron", "timezone"];

type Tool = {
  /** The API route. `:id` comes from the `id` argument; the rest are the query of a GET and otherwise the JSON body. */
  route: string;
  description: string;
  properties?: Record<string, object>;
  required?: string[];
  readOnly?: boolean;
  destructive?: boolean;
  view?(body: Args): unknown;
};

const BUILD_KEY = { type: "string", description: "Exact key from history.builds" };
const releaseTarget = {
  properties: {
    repository: REPOSITORY,
    tag: { type: "string", description: "The version tag, such as v1.2.3" },
    sha: { type: "string", description: "Full commit SHA from get_release" },
    expectedRevision: { ...ID, description: "Reviewed build.revision for an enrolled release" },
  },
  required: ["repository", "tag", "sha"],
};
const byId = { properties: { id: ID }, required: ["id"] };
const repositoryOnly = { properties: { repository: REPOSITORY }, required: ["repository"], readOnly: true };
const inRepository = { properties: { id: ID, repository: REPOSITORY }, required: ["id", "repository"], readOnly: true };

const TOOLS: Record<string, Tool> = {
  get_relay_health: {
    route: "GET /api/relay", description: "Relay connections and delivery queue for one repository. Needs relay. Pass the last deliveryId as after for another page.",
    ...repositoryOnly, properties: { repository: REPOSITORY, after: { type: "string" } },
  },
  replay_webhook: {
    route: "POST /api/relay/replay", description: "Requeue one retained failure after correcting its cause. Needs relay. Use deliveryId and generation from get_relay_health.",
    properties: { repository: REPOSITORY, deliveryId: { type: "string" }, generation: { type: "integer", minimum: 0 } },
    required: ["repository", "deliveryId", "generation"],
  },
  list_repositories: {
    route: "GET /api/meta",
    description: "Repositories this token can schedule.",
    readOnly: true,
    view: ({ repositories, repositoriesError }) => ({ repositories, repositoriesError }),
  },
  list_workflows: { route: "GET /api/workflows", description: "Workflows in a repository. Needs the create or edit permission.", ...repositoryOnly },
  list_refs: { route: "GET /api/refs", description: "Branches and tags in a repository. Needs the create or edit permission.", ...repositoryOnly },
  preview_cron: {
    route: "GET /api/cron-preview",
    description: "The next three runs of a cron expression in a time zone.",
    properties: { cron: CRON, timezone: TIMEZONE },
    required: ["cron", "timezone"],
    readOnly: true,
  },
  list_schedules: { route: "GET /api/schedules", description: "Schedules with next run, state and last occurrence.", readOnly: true },
  get_schedule: { route: "GET /api/schedules/:id", description: "One schedule and its last 50 occurrences.", ...byId, readOnly: true },
  create_schedule: {
    route: "POST /api/schedules",
    description: "Create a schedule. With an API token this is safe to retry: the token's name finds a schedule from an earlier try, and different fields under that name are refused. The operator token creates another schedule on every call, so check list_schedules before retrying with it.",
    properties: SCHEDULE,
    required: SCHEDULE_REQUIRED,
  },
  update_schedule: {
    route: "PUT /api/schedules/:id",
    description: "Replace a schedule's fields. Inputs left out are cleared.",
    properties: { id: ID, ...SCHEDULE },
    required: ["id", ...SCHEDULE_REQUIRED],
  },
  pause_schedule: { route: "POST /api/schedules/:id/pause", description: "Stop a schedule dispatching.", ...byId },
  resume_schedule: { route: "POST /api/schedules/:id/resume", description: "Resume a paused schedule from its next future run.", ...byId },
  trigger_schedule: { route: "POST /api/schedules/:id/trigger", description: "Dispatch a schedule now. Works on a paused schedule.", ...byId },
  delete_schedule: { route: "DELETE /api/schedules/:id", description: "Delete a schedule and its history.", ...byId, destructive: true },
  list_occurrences: {
    route: "GET /api/occurrences",
    description: "Dispatch history, newest first.",
    properties: {
      scheduleId: ID,
      repository: REPOSITORY,
      outcome: { type: "string", enum: ["attention", "pending", "ok"], description: "attention: rejected, missed, unknown or the workflow failed; pending: still going; ok: went fine" },
      limit: { type: "integer", minimum: 1, maximum: 500, description: "Defaults to 100" },
    },
    readOnly: true,
  },
  reconcile_attempt: { route: "POST /api/attempts/:id/reconcile", description: "Look for the run of an unknown or unlinked accepted attempt.", ...byId },
  resolve_attempt: {
    route: "POST /api/attempts/:id/resolve",
    description: "Settle an unknown attempt: not_dispatched records that no run exists, dispatched links the run with this runId.",
    properties: { id: ID, outcome: { type: "string", enum: ["not_dispatched", "dispatched"] }, runId: ID },
    required: ["id", "outcome"],
  },
  list_runs: {
    route: "GET /api/runs",
    description: "Recent workflow runs, newest first: of one repository (every workflow and event unless filtered), or with no repository the newest across every repository this token can reach, where the filters do not apply. Needs the runs permission.",
    properties: {
      repository: REPOSITORY,
      workflow: { type: "string", description: "Only this workflow: its file name or ID" },
      branch: { type: "string", description: "Only runs on this branch or tag" },
      event: { type: "string", description: "Only runs started by this event, such as push or workflow_dispatch" },
      limit: { type: "integer", minimum: 1, maximum: 100, description: "Defaults to 30" },
    },
    readOnly: true,
  },
  get_run: { route: "GET /api/runs/:id", description: "One workflow run with its jobs, their steps and what can be done with it (can). Needs the runs permission.", ...inRepository },
  rerun_run: {
    route: "POST /api/runs/:id/rerun",
    description: "Re-run a finished workflow run (all jobs, or only failed jobs when failedOnly is true). Uses the run's original commit, not the newest one, so re-running an older deployment puts that commit back. Check can.rerun or can.rerunFailed in get_run first. On a 502 error, GitHub may have started the re-run; call get_run before trying again. Needs the manageRuns permission.",
    properties: {
      id: ID,
      repository: REPOSITORY,
      failedOnly: { type: "boolean", description: "Re-run only failed jobs when true; defaults to false (all jobs)" },
    },
    required: ["id", "repository"],
  },
  cancel_run: {
    route: "POST /api/runs/:id/cancel",
    description: "Cancel a queued, waiting or running workflow run. Steps that already ran are not undone. Check can.cancel in get_run first. On a 502 error, GitHub may have cancelled the run; call get_run before trying again. Needs the manageRuns permission.",
    properties: { id: ID, repository: REPOSITORY },
    required: ["id", "repository"],
    destructive: true,
  },
  preview_release_notes: {
    route: "GET /api/release-notes",
    description: "Preview internal, beta and Store notes for a frozen workflow run. Needs release or flagOwner.",
    properties: { repository: REPOSITORY, runId: { type: "string" } },
    required: ["repository", "runId"], readOnly: true,
  },
  release_note_history: {
    route: "GET /api/release-notes/history",
    description: "Read editorial revisions and confirmed publications. Needs release or flagOwner.",
    ...repositoryOnly,
  },
  edit_release_notes: {
    route: "POST /api/release-notes",
    description: "Replace this snapshot's entries. Needs flagOwner. Only approved summaries and highlights can become public. Reuse requestId for an identical retry.",
    properties: {
      repository: REPOSITORY, runId: { type: "string" }, snapshotId: { type: "string" }, expectedRevision: { type: "integer", minimum: 0 },
      reason: { type: "string" }, requestId: { type: "string" },
      entries: { type: "array", items: { type: "object", additionalProperties: false, required: ["sourceId", "approved"], properties: {
        sourceId: { type: "string" }, featureId: { type: "string" }, testing: { type: "string" }, summary: { type: "string" },
        approved: { type: "boolean" }, highlights: { type: "array", items: { type: "string" } },
      } } },
    },
    required: ["repository", "runId", "snapshotId", "entries", "expectedRevision", "reason", "requestId"],
  },
  list_flag_repositories: {
    route: "GET /api/feature-flags/repositories",
    description: "Repositories with feature flags in Pipeline that this token can reach. One that is missing has never been imported. Needs release or flagOwner.",
    readOnly: true,
  },
  list_feature_flags: {
    route: "GET /api/feature-flags",
    description: "A repository's feature flags. Each flag's state is where it ships: dev (Dev builds only), internal (adds internal TestFlight), public (adds public TestFlight and the App Store) or retired. builds lists the flags in each kind of build. status is current, unregistered (never imported), inconsistent (the file changed in Git since the import) or missing (no file). For unregistered and inconsistent, use preview_flag_import. Pass revision for a past catalog. Needs release or flagOwner.",
    ...repositoryOnly,
    properties: { repository: REPOSITORY, revision: ID },
  },
  get_feature_flag: {
    route: "GET /api/feature-flags",
    description: "One feature flag: where it ships, the builds verified to include it (included), its history and its cleanup ticket, opened once the feature is in public TestFlight. Before removing a flag from the code, check that it is still public and has no hold. Needs release or flagOwner.",
    properties: { repository: REPOSITORY, featureId: { type: "string" } },
    required: ["repository", "featureId"],
    readOnly: true,
  },
  decide_feature_flag: {
    route: "POST /api/feature-flags/decision",
    description: "Choose where a feature ships, from the next build on. Nothing is built or committed. Only move a flag to internal or public when the user asked for it. Needs flagOwner.",
    properties: {
      repository: REPOSITORY, featureId: { type: "string" },
      action: { type: "string", enum: FLAG_ACTIONS.map(a => a === "distribution" ? "public" : a),
        description: "dev, internal or public. hold keeps the flag in Dev, with a reason, until the owner chooses again or release_hold lifts it. shipped records an App Store release that Pipeline cannot see." },
      reason: { type: "string", description: "Shown in the flag's history. Required for hold." },
      expectedRevision: { ...ID, description: "The revision you read, to refuse the change if anything moved since. The current one by default." },
      requestId: { type: "string", description: "Send the same ID to repeat a call whose answer was lost." },
    },
    required: ["repository", "featureId", "action"],
  },
  preview_flag_import: {
    route: "GET /api/feature-flags/import",
    description: "What importing .github/feature-flags.json from the default branch would add, change and retire, or why it would be refused. Writes nothing. Needs flagOwner.",
    ...repositoryOnly,
  },
  import_feature_flags: {
    route: "POST /api/feature-flags/import",
    description: "Import the flags a repository's default branch declares, after merging a change to .github/feature-flags.json. New flags start in Dev and existing ones keep where they ship. A flag no longer in the file is retired for good, and its ID can't be used again. After a repository's first import, its releases need a trusted build workflow. Needs flagOwner.",
    properties: {
      repository: REPOSITORY, sha: { type: "string", description: "sha from preview_flag_import" },
      reason: { type: "string" }, expectedRevision: { type: "integer", minimum: 0, description: "revision from preview_flag_import" },
      requestId: { type: "string", description: "Send the same ID to repeat a call whose answer was lost." },
    },
    required: ["repository", "sha"],
    destructive: true,
  },
  get_build_history: {
    route: "GET /api/releases/builds",
    description: "Read Apple channels, verification and build history. Pass a build key for source, frozen flags, notes, receipt and Apple milestones. Needs release permission.",
    ...repositoryOnly,
    properties: { ...repositoryOnly.properties, build: BUILD_KEY },
  },
  get_release: {
    route: "GET /api/releases",
    description: `history reports verified Apple availability separately from submission runs. Use get_build_history for details. Preview a variant (cuts and rebuilds always use distribution). Enrolled builds include build.revision, flags and blocking actions for sha (default head). The default branch's head, the latest vX.Y.Z release tag, how many commits are unreleased, suggested next tags, and the latest release's runs. mode says how the repository releases: "tag" (the tag starts its workflow) or "dispatch" (its release workflow is started and tags last). For dispatch, attempt is the newest release run for a later version that is running or failed ({tag, state, run}), or null. rebuild.available indicates whether to offer a new TestFlight build of rebuild.tag at head.sha. public is null unless the repository has a ${RUN_TITLES.testflightPublic} workflow (${WORKFLOWS.testflightPublic} taking tag); then it is {workflow, runs}, where runs holds the latest release's newest ${RUN_TITLES.testflightPublic} run as {tag, state, run}, state being queued, running, succeeded or failed, and is empty when no matching submission run was found. Success describes the workflow, not Apple approval. deployment is null unless the repository has a staging or promotion workflow (${WORKFLOWS.deployStaging} or ${WORKFLOWS.promoteProduction} taking sha); then it is {staging, production, aheadOfProduction, canPromote, promoteBlocked}, where staging and production are each {workflow, deployedSha, latestRun, badge}: deployedSha is the commit that runs there, null when none was found, and latestRun its newest deployment run. canPromote is true when staging runs another commit than production, CI passed on it and no promotion is queued or running. promoteBlocked is {ci, reason} when only CI stands in the way, ci being running, failed or missing, else null. Needs the release permission.`,
    ...repositoryOnly,
    properties: { ...repositoryOnly.properties, sha: releaseTarget.properties.sha, build: BUILD_KEY, variant: { type: "string", enum: ["dev", "internalOnly", "distribution"] }, fresh: { type: "string", enum: ["1"] } },
  },
  cut_release: {
    route: "POST /api/releases",
    description: "Release a commit of the default branch. In tag mode this creates the tag at the head, which starts the tag-triggered release workflow, and sha must be the head from get_release. In dispatch mode it starts the release workflow with tag and sha, and the workflow creates the tag when it succeeds; sha is the head or any commit since the latest release, and the release stays on it whatever is merged afterwards. tag is a version after the latest. Safe to retry: while a version's run is going, cutting it again returns that run; after it failed, cutting it again starts a new run. Needs the release permission.",
    ...releaseTarget,
  },
  rebuild_release: {
    route: "POST /api/releases/rebuild",
    description: "Publish another TestFlight build without moving the tag. Only when get_release shows rebuild.available, use rebuild.tag and head.sha. Requires release permission. Public distribution is separate.",
    ...releaseTarget,
  },
  make_release_public: {
    route: "POST /api/releases/public",
    description: `Submit a shipped TestFlight build for external review by starting the repository's ${RUN_TITLES.testflightPublic} workflow with its tag, on the default branch. tag must be an existing vX.Y.Z release tag, and the repository must be on the Releases page with public set in get_release. Safe to retry: while that version's run is queued or running, it is returned and nothing starts; after it finished, calling again starts a new run. The run's result is GitHub's, not Apple's review verdict. Needs the release permission.`,
    properties: {
      repository: REPOSITORY,
      tag: { type: "string", description: "The shipped version to make public, such as v1.2.3" },
    },
    required: ["repository", "tag"],
  },
  deploy_staging: {
    route: "POST /api/releases/staging",
    description: `Deploy a commit of the default branch to staging by starting the repository's ${RUN_TITLES.deployStaging} workflow. Only when get_release shows deployment.staging.workflow. Safe to retry: while that commit's deployment is queued or running, it is returned and nothing starts. Needs the release permission.`,
    properties: { repository: REPOSITORY, sha: { type: "string", description: "Full commit SHA on the default branch; its head when left out" } },
    required: ["repository"],
  },
  promote_release: {
    route: "POST /api/releases/promote",
    description: `Deploy to production a commit that staging has deployed, by starting the repository's ${RUN_TITLES.promoteProduction} workflow. Only when get_release shows deployment.production.workflow. Refused with 409 when staging has not deployed the commit, when CI has no successful run for it on the default branch (the error says whether it is running, failed or never ran), or while any promotion is queued or running, whose run the answer names; a repeated call therefore never promotes twice at once. Needs the release permission.`,
    properties: { repository: REPOSITORY, sha: { type: "string", description: "Full commit SHA that staging has deployed; deployment.staging.deployedSha when left out" } },
    required: ["repository"],
  },
  list_release_repositories: {
    route: "GET /api/release-repositories",
    description: "The repositories on the Releases page that this token can reach. Needs the release permission.",
    readOnly: true,
  },
  add_release_repository: {
    route: "POST /api/release-repositories",
    description: "Put a repository on the Releases page, and optionally set its automatic patch release: how many days it may go without a release before Pipeline cuts the next patch from the head of its default branch (null for off; left out, the setting stays as it is). get_release returns it as patch. Safe to retry. Needs the release permission.",
    properties: {
      repository: REPOSITORY,
      patchAfterDays: { type: ["integer", "null"], minimum: 1, maximum: PATCH_AFTER_MAX_DAYS, description: "Whole days, such as 80 for a TestFlight build, which lasts 90; null turns it off" },
    },
    required: ["repository"],
  },
  get_job_log: { route: "GET /api/jobs/:id/log", description: "A finished job's log as text, at most its last 512 KB. Needs the runs permission.", ...inRepository },
};

const textResult = (text: string, isError?: true) => ({ content: [{ type: "text" as const, text }], isError });

/**
 * The /mcp handler. Tools hold no logic: each becomes an internal request reusing the authenticated
 * principal from /mcp, so permissions, repository rules and limits apply once, in the API.
 */
export function createMcp(
  respond: (req: Request, principal: Principal) => Promise<Response>,
  version: string,
  log: Logger,
  tokenRoutes: ReadonlySet<string>,
) {
  // A tool for a route no API token can reach would be refused for every token: fail at startup, not at the first call.
  const tools = Object.entries(TOOLS).map(([name, { route, description, properties = {}, required = [], readOnly, destructive, view }]) => {
    if (!tokenRoutes.has(route.replace("/api/", ""))) throw new Error(`MCP tool ${name} uses ${route}, which API tokens cannot reach`);
    const [method, path] = route.split(" ") as [string, string];
    const annotations = { ...(readOnly && { readOnlyHint: true }), ...(destructive && { destructiveHint: true }) };
    const inputSchema = fromJsonSchema<Args>({ type: "object", properties, required, additionalProperties: false });
    return { name, method, path, description, inputSchema, annotations, view };
  });
  const { fetch } = createMcpHandler(
    ({ requestInfo, authInfo }) => {
      const principal = authInfo!.extra!.principal as Principal;
      const server = new McpServer({ name: "pipeline", version }, { instructions: INSTRUCTIONS });
      for (const { name, method, path, description, inputSchema, annotations, view } of tools) {
        server.registerTool(name, { description, inputSchema, annotations }, async (args) => {
          const { id, ...rest } = args;
          const url = new URL(path.replace(":id", String(id)), requestInfo!.url);
          if (method === "GET") for (const [key, value] of Object.entries(rest)) url.searchParams.set(key, String(value));
          const res = await respond(
            new Request(url, {
              method,
              headers: { "content-type": "application/json" },
              body: method === "GET" ? undefined : JSON.stringify(rest),
            }),
            principal,
          );
          const text = await res.text();
          if (!res.ok) return textResult(text, true);
          return textResult(view ? JSON.stringify(view(JSON.parse(text))) : text || "Done");
        });
      }
      return server;
    },
    { legacy: "stateless", responseMode: "json", onerror: (error) => log.warn("MCP request failed", { error }) },
  );
  return (req: Request, principal: Principal) =>
    fetch(req, { authInfo: { token: "", clientId: "", scopes: [], extra: { principal } } });
}

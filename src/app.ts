import { randomBytes, randomUUID } from "node:crypto";
import { ALL_RUNS_LIMIT, asksFresh, createAnswers, RecentWrites, RUNS_LIMIT } from "./answers";
import { checkAppleKey, observeApple } from "./apple";
import { Auth, ProviderUnavailable, RateLimiter, SESSION_COOKIE, mintTokenSecret, type Principal, type VerifiedSession } from "./auth";
import { matches, workflowAuth, type BuildRun } from "./builds";
import { deliverCleanups } from "./cleanup";
import { appleKey, type AppleApp, type AppleObserver, type Config } from "./config";
import { ConnectionError, connectedApps, kanvilProjects, seal, unseal, type Connections } from "./connections";
import { TIME_ZONES, occurrences, parseCron, runsCloserThan } from "./cron";
import { DatabaseUnavailable, postgres, sqlite } from "./database";
import { createEvents } from "./events";
import { buildFlags, decideFlag, enabledForDistribution, importChanges, importFlags, manifestStatus, promotes, type Catalog, type FlagAudit } from "./feature-flags";
import { GitHubClient, GitHubError, LOG_LIMIT_BYTES, type ReleaseState } from "./github";
import {
  authorize, canRead, conditional, createFromGitHub, encoder, HttpError, id, inRepositories,
  json, limitParam, operatorOnly, readJson, representation, who, WRITTEN, type Action,
} from "./http";
import { Logger, registerDatabaseSecret } from "./log";
import { createMcp } from "./mcp";
import { CowtailNotifier } from "./notify";
import { AASA_PATH, appleAppSiteAssociation, CALLBACK_PATH, Oidc, PKCE_TOKEN_PATTERN, SignInBusyError } from "./oidc";
import { createPages, DUO_USER_AGENT_PREFIX, SECURITY_HEADERS, sessionView, signedInDocument } from "./pages";
import {
  buildView, catalogView, changelogView, cleanupView, distributionView, FLAG_STATES, flagView, jobView,
  occurrenceViews, OUTCOMES, pluralize, rebuildRunTag, relayView, releaseRunTag, runView, scheduleView, scheduleViews,
  tokenView, trackingView, webhookView, webhookWorks, type Outcome,
} from "./projection";
import { connectRelay, diagnostics, RELAY_BODY_LIMIT, relayApp, relayHealth, replay, type CachePeer, type RelayQuery } from "./relay";
import { notesFor, prepareEdition, refreshNotes, type Edition, type Publication } from "./release-notes";
import { createReleases, type ReleaseBuild } from "./releases";
import { CATCH_UP_MS, Scheduler } from "./scheduler";
import { HOUR_MS, MINUTE_MS, Store, type ScheduleFields, type ScheduleRow, type TokenRow } from "./store";
import {
  buildInput, flagWrite, FULL_SHA, isValidWorkflow, noteWrite, productReceipt, relayId, relayReplay, repositoryKey,
  sameRepository, validateAppleKey, validateAppleWebhook, validateDeployment, validateHistory, validateKanvil,
  validatePatchAfterDays, validatePromotion, validateRelease, validateSchedule, validateTicketProject, validateTiming,
  validateToken, workflowReference, type FieldErrors, type Validation,
} from "./validation";
import { APPLE_PATH, WEBHOOK_PATH } from "./webhook";
import { createWebhookWorker } from "./webhook-worker";

export { DUO_USER_AGENT_PREFIX };

const HISTORY_LIMIT = 100;
/** How far back a history filtered by outcome looks. */
const HISTORY_SCAN = 500;
/** Job logs downloading at once. Each holds up to LOG_LIMIT_BYTES, so this bounds their memory. */
const LOG_DOWNLOADS = 4;
/** How long the counts of requests to GitHub are kept, in hours. */
const USAGE_HOURS = 30 * 24;
/** How long a copy that says nothing is taken to be alive. Longer when that is less than three of its ticks. */
const COPY_LIFE_MS = 45_000;

/** A schedule's fields, for comparing with a validated body. */
const fieldsOf = ({ name, repository, workflow, ref, inputs, cron, timezone }: ScheduleRow): ScheduleFields => ({ name, repository, workflow, ref, inputs, cron, timezone });

type PeerServer = Pick<Bun.Server<unknown>, "requestIP">;

/** Per-client rate-limit key from the socket peer, ignoring caller-controlled forwarding headers. */
function clientKey(req: Request, server?: PeerServer): string {
  return server?.requestIP(req)?.address || "direct";
}

/** Reject cross-origin or same-site browser form POSTs while allowing direct same-origin and non-browser callers. */
function requireSameOrigin(req: Request, url: URL, publicUrl: string | null): void {
  const fetchSite = req.headers.get("sec-fetch-site");
  if (fetchSite !== null && fetchSite !== "same-origin" && fetchSite !== "none") {
    throw new HttpError(403, { error: "Cross-origin request rejected" });
  }
  const origin = req.headers.get("origin");
  const publicOrigin = publicUrl ? new URL(publicUrl).origin : null;
  if (origin !== null && origin !== url.origin && origin !== publicOrigin) {
    throw new HttpError(403, { error: "Cross-origin request rejected" });
  }
}

/** The only API routes an API token can reach; `authorize` then decides what it may do there. */
const TOKEN_ROUTES = new Set([
  "GET relay", "POST relay/replay",
  "GET meta",
  "GET cron-preview",
  "GET workflows",
  "GET refs",
  "GET events",
  "GET schedules",
  "POST schedules",
  "GET schedules/:id",
  "PUT schedules/:id",
  "DELETE schedules/:id",
  "POST schedules/:id/pause",
  "POST schedules/:id/resume",
  "POST schedules/:id/trigger",
  "GET occurrences",
  "POST attempts/:id/reconcile",
  "POST attempts/:id/resolve",
  "GET runs",
  "GET runs/:id",
  "POST runs/:id/rerun",
  "POST runs/:id/cancel",
  "GET jobs/:id/log",
  "GET distribution",
  "POST distribution/compare",
  "GET release-notes",
  "GET release-notes/history",
  "POST release-notes",
  "GET feature-flags",
  "GET feature-flags/repositories",
  "GET feature-flags/import",
  "POST feature-flags/import",
  "POST feature-flags/decision",
  "GET releases",
  "GET releases/builds",
  "POST releases",
  "POST releases/public",
  "POST releases/rebuild",
  "POST releases/staging",
  "POST releases/promote",
  "GET release-repositories",
  "POST release-repositories",
]);

type AppOptions = { config: Config; demoRelay?: RelayQuery; demoObserver?: AppleObserver; now?: () => number; deadline?: (ms: number) => AbortSignal; log?: Logger; /** Transport for Cowtail, Apple and Kanvil. */ fetch?: typeof fetch };
export type App = Awaited<ReturnType<typeof createApp>>;

type ApiContext = {
  req: Request;
  method: string;
  url: URL;
  principal: Principal;
  parts: string[];
  resource: string | undefined;
  rawId: string | undefined;
  action: string | undefined;
};
type ApiHandler = (ctx: ApiContext) => Promise<Response | null>;

export async function createApp({ config, demoRelay, demoObserver, now = Date.now, deadline, log = new Logger(undefined, now), fetch: send = globalThis.fetch }: AppOptions) {
  /** What the server's own settings name. What the operator connects on the page adds to it, in `applyConnections`. */
  const given = { apple: config.apple, kanvil: config.kanvil, cleanupToken: config.cleanupToken };
  config = { ...config };
  log.addSecret(config.operatorToken);
  if (config.cleanupToken) log.addSecret(config.cleanupToken);
  if (config.kanvil) log.addSecret(config.kanvil.token);
  log.addSecret(config.github.privateKey);
  log.addSecret(config.relay?.token);
  if (config.databaseUrl) {
    registerDatabaseSecret(log, config.databaseUrl);
    log.info("DATABASE_URL is set, so Postgres is used and any SQLite database in DATA_DIR is not");
  }
  const store = await Store.open(config.databaseUrl ? postgres(config.databaseUrl) : sqlite(config.dbPath));
  const source = JSON.stringify([config.github.apiUrl, config.github.appId, config.fakeGitHub]);
  const queryRelay = config.relay ? diagnostics(config.relay) : demoRelay;
  const notifier = config.cowtail && new CowtailNotifier(config.cowtail, log, send);
  if (config.cowtail && notifier) {
    log.addSecret(config.cowtail.token);
    store.onOutcome = notifier.notify;
  }
  const trustedApps = config.builds?.apps.filter(a => a.platform === "IOS") ?? [];
  /** The server's settings decide what is tracked of an app they name, whatever the page has saved. */
  const serverApp = ({ appId, repository }: Pick<AppleObserver, "appId" | "repository">) =>
    given.apple.find(a => a.appId === appId || sameRepository(a.repository, repository));
  const appleFixed = given.apple.length > 0 && trustedApps.every(serverApp);
  const readConnections = async (): Promise<Connections | null> => {
    const contents = await store.getConnections();
    return contents === null ? {} : unseal(contents, config.operatorToken);
  };
  /** Use what is saved from now on. The demo world shows connections and never reads Apple. */
  async function applyConnections() {
    const saved = await readConnections();
    if (!saved) log.warn("The saved connections were sealed with another operator token. Connect App Store Connect and Kanvil again");
    const { apple, kanvil } = saved ?? {};
    log.addSecret(apple?.privateKey);
    log.addSecret(kanvil?.token);
    config.kanvil = given.kanvil ?? kanvil ?? null;
    config.cleanupToken = given.kanvil ? given.cleanupToken : kanvil?.token;
    // Without a token that may create tickets, no shipment waits for one.
    config.apple = demoObserver ? [] : [...given.apple, ...connectedApps({ ...saved, ...(!config.cleanupToken && { tickets: {} }) }, trustedApps)
      .filter(app => !serverApp(app))];
    for (const app of config.apple) for (const secret of app.webhookSecrets) log.addSecret(secret);
  }
  await applyConnections();
  async function syncWebhookSecret() {
    const secret = (await store.getWebhook())?.secret;
    if (secret) log.addSecret(secret);
  }
  await syncWebhookSecret();
  /** When each repository was last written to through Pipeline: a tag or a dispatch. */
  const writtenAt = new RecentWrites(now);

  let answers!: ReturnType<typeof createAnswers>;
  let events!: Awaited<ReturnType<typeof createEvents>>;
  let webhookWorker!: ReturnType<typeof createWebhookWorker>;

  const github = new GitHubClient({
    ...config.github, timeoutMs: config.dispatchTimeoutMs, deadline, now, log,
    async onWrite(repository) {
      writtenAt.note(repository);
      // What GitHub did stands whether or not this can be noted, and its answer must reach whoever asked for it.
      try {
        await store.record([{ resource: WRITTEN, repository, by: store.copy }]);
        await webhookWorker.markEverything(repository);
      } catch (err) {
        log.error("Marking saved answers failed", { error: err, repository });
      }
    },
    async onLimit(installation, endsAt) {
      try {
        await store.limit(installation, endsAt);
      } catch (err) {
        log.error("Saving a GitHub rate limit failed", { error: err, installation });
      }
    },
    async onInstalled(repositories) {
      try {
        await store.pruneSnapshots(source, repositories);
      } catch (err) {
        log.error("Pruning saved answers failed", { error: err });
      }
    },
  });
  /** Whether this copy was told to stop and is waiting for requests to go elsewhere. */
  let leaving = false;
  const isLeaving = () => leaving;
  const heedLimits = async () => (await store.limits(now())).forEach((l) => github.block(l.installation, l.endsAt));
  await heedLimits();
  const scheduler = new Scheduler(store, github, now, log, isLeaving);
  const oidc = config.oidc && new Oidc(config.oidc, config.cookieSecure, now, log, store);
  const publicUrl = config.publicUrl ?? config.oidc?.publicUrl ?? config.cowtail?.publicUrl ?? null;
  const auth = new Auth(
    config.operatorToken,
    config.cookieSecure,
    now,
    store,
    config.sessionMs,
    oidc ? (...args) => oidc.recheck(...args) : undefined,
    (hash) => events?.endSessionStreams(hash),
  );
  if (config.oidc) log.addSecret(config.oidc.clientSecret);
  // Everything comes from this server, except profile pictures, which the identity provider serves.
  const CONTENT_SECURITY_POLICY = `default-src 'self'; img-src 'self'${oidc ? ` ${oidc.origin}` : ""}; frame-ancestors 'none'; form-action 'self'; base-uri 'none'`;
  const REPOSITORIES_UNAVAILABLE = "Could not load repositories from GitHub";
  const fromGitHub = createFromGitHub(log);

  /** Narrow a repository list to what this caller may reach. */
  const filterReachable = (principal: Principal, repositories: string[]) =>
    principal.kind === "token" ? repositories.filter((r) => inRepositories(principal.token, r)) : repositories;

  /** Run a read against the installed-repository list, turning failures into the standard 503. */
  async function withInstalled<T>(read: () => Promise<T>): Promise<T> {
    try {
      return await read();
    } catch (err) {
      log.warn(REPOSITORIES_UNAVAILABLE, { error: err });
      throw new HttpError(503, { error: REPOSITORIES_UNAVAILABLE });
    }
  }

  /** GitHub's spelling of an installed repository, or null. 503 when the installed list can't be loaded. */
  const installedRepository = (name: string) => withInstalled(() => github.canonicalRepository(name));

  /** Every installed repository this caller can reach. 503 when the installed list can't be loaded. */
  async function reachableRepositories(principal: Principal): Promise<string[]> {
    return filterReachable(principal, await withInstalled(() => github.installedRepositories()));
  }

  /** The same, as this caller sees it: to a token, a repository outside its list is not installed. */
  async function reachableRepository(principal: Principal, name: string): Promise<string | null> {
    const repository = await installedRepository(name);
    return repository && principal.kind === "token" && !inRepositories(principal.token, repository) ? null : repository;
  }

  /** The repository a request body names, as GitHub spells it; null when this caller can't reach it. */
  async function bodyRepository(principal: Principal, body: unknown): Promise<string | null> {
    const name = (body as { repository?: unknown } | null)?.repository;
    return typeof name === "string" && name.trim() ? reachableRepository(principal, name.trim()) : null;
  }

  /**
   * The repository a GitHub-backed route is about: the `repository` query parameter as GitHub spells it. The
   * permission is checked first, so a token without it gets 403 whether or not the repository exists; one it
   * can't reach is 404.
   */
  async function repositoryFor(principal: Principal, actions: Action | Action[], url: URL): Promise<string> {
    authorize(principal, actions);
    const repository = url.searchParams.get("repository")?.trim() ?? "";
    const installed = repository ? await reachableRepository(principal, repository) : null;
    if (!installed) throw new HttpError(404, { error: `GitHub App is not installed on ${repository || "that repository"}` });
    return installed;
  }

  /** Whether deliveries can be relied on to tell of every change, so GitHub need not be asked as often. */
  const webhooksWork = async () => webhookWorks(await store.getWebhook());
  const webhook = async () => webhookView(await store.getWebhook());

  async function reviewBadge() {
    const reviewCount = await store.countAttemptsNeedingReview();
    return { reviewCount, reviewTitle: `${reviewCount} waiting for review` };
  }

  const authenticateWorkflow = workflowAuth(config.builds, send, now);
  const buildApp = (repository: string) => config.builds?.apps.find(a => sameRepository(a.repository, repository));

  function observer(repository: string): AppleObserver | undefined {
    return config.apple.find(a => sameRepository(a.repository, repository)) ??
      (demoObserver?.repository === repository ? demoObserver : undefined);
  }

  const manifestFor = (repository: string) => fromGitHub("feature flags", () => github.flagManifest(repository));

  async function cleanupHistory(repository: string) {
    const app = observer(repository);
    const rows = await store.cleanups(repository);
    const records = new Map(rows.filter(c => !app || c.shipment.evidence.appId === app.appId)
      .map(c => [c.shipment.evidence.featureId, c]));
    return { app, records };
  }

  async function flagRepositories() {
    return [...new Set([...(await store.flagRepositories()), ...trustedApps.map(app => app.repository)])].sort();
  }

  async function checkRetirement(repository: string, previous: Catalog, catalog: Catalog, automatic = false) {
    const removed = previous.flags.filter(f => !f.retired && catalog.flags.some(next => next.id === f.id && next.retired));
    if (!removed.length) return true;
    const { app, records } = await cleanupHistory(repository);
    const products = await store.buildHistory(repository);
    for (const flag of removed) {
      const record = records.get(flag.id);
      // A feature in no product made for people outside the team has nothing to prove. One that is in such a product
      // may be public already, before Apple has been read and its ticket opened.
      if (!automatic && !record && !(app?.cleanup && products.some(p => p.receipt?.variant === "distribution" && p.receipt.included.includes(flag.id)))) continue;
      if (!enabledForDistribution(flag) || !record?.ticket || record.quarantine || record.shipment.evidence.appId !== app?.appId) {
        if (automatic) return false;
        throw new HttpError(409, { error: `Retiring ${flag.id} requires Distribution and a verified cleanup ticket` });
      }
    }
    return true;
  }

  // Only a trusted app's default branch can discover flags. Importing preserves
  // decisions and never promotes a new ID. Old revisions and retries stay frozen.
  async function currentFlags(repository: string) {
    const row = await store.flagRevision(repository);
    if (!buildApp(repository)) return row;
    const manifest = await manifestFor(repository);
    if (!manifest.contents || row?.catalog.blob === manifest.blob) return row;
    const { catalog } = importFlags(row?.catalog ?? null, manifest);
    if (!catalog) return row;
    return store.locked(async () => {
      const current = await store.flagRevision(repository);
      if (current?.revision !== row?.revision) return current;
      if (row && !await checkRetirement(repository, row.catalog, catalog, true)) return row;
      await store.appendFlags(repository, catalog, {
        action: "import", actor: "pipeline:default-branch", authority: "pipeline", at: new Date(now()).toISOString(),
        before: row?.catalog.sha ?? null, after: catalog.sha, sha: catalog.sha, reason: "Sync declared build flags",
        requestId: crypto.randomUUID(), expectedRevision: row?.revision ?? 0,
      });
      return store.flagRevision(repository);
    });
  }

  /** Compare both ends of a pinned release with the reviewed declaration, never a moving branch name. */
  async function resolveBuild(repository: string, dispatchSha: string, sha: string, variant: BuildRun["variant"], row: { revision: number; catalog: Catalog }) {
    const { revision, catalog } = row;
    const blocked: string[] = [];
    const [compatible, activity] = await Promise.all([
      fromGitHub("build declarations", async () => {
        if (!await github.isAncestor(repository, sha, dispatchSha) || !await github.isAncestor(repository, catalog.sha, dispatchSha)) return false;
        const manifests = await Promise.all([...new Set([dispatchSha, sha])].map(commit => github.flagManifest(repository, commit)));
        return manifests.every(m => manifestStatus(catalog, m) === "current");
      }),
      store.flagActivity(repository, revision),
    ]);
    if (!compatible) blocked.push("Select a compatible default branch commit and review its feature declarations");
    return { repository, dispatchSha, sha, revision, ...buildView(catalog.flags.map(flagView), variant, activity, now()), blocked };
  }

  async function releaseBuild(repository: string, state: Pick<ReleaseState, "head" | "workflow" | "defaultBranch"> & { buildIntent?: boolean }, sha: string, variant: BuildRun["variant"] = "distribution"): Promise<ReleaseBuild | null> {
    const row = await currentFlags(repository);
    const app = buildApp(repository);
    if (!row && !app) return null;
    const build = row ? await resolveBuild(repository, state.head.sha, sha, variant, row) : {
      repository, dispatchSha: state.head.sha, sha, revision: 0, variant, flags: [], declared: [], included: [],
      blocked: ["Import the reviewed feature declarations before releasing this configured app"],
    };
    if (variant !== "distribution") {
      if (!app || app.branch !== state.defaultBranch || !Object.values(app.workflows).includes(variant)) build.blocked.push("Configure a trusted workflow for this variant");
    } else if (!app || !state.workflow || !state.buildIntent || app.branch !== state.defaultBranch || app.workflows[state.workflow] !== "distribution") {
      build.blocked.push("Configure a trusted distribution workflow with a build_intent input");
    }
    return { ...build, appId: app?.appId, bundleId: app?.bundleId, platform: app?.platform };
  }

  /** Only the latest numbered distribution product can establish a difference. A reservation alone proves nothing. */
  async function changedProduct(build: ReleaseBuild, tag: string, successfulRun?: number) {
    if (!build.appId || !build.platform || build.blocked.length) return false;
    const archive = await store.lastBuild(build.appId, build.platform, tag.slice(1), true);
    return Boolean(archive?.receipt && (!successfulRun || archive.snapshot.runId === String(successfulRun)) &&
      matches(archive.snapshot, { repository: build.repository, sha: build.sha, bundleId: build.bundleId }) &&
      !Bun.deepEquals(archive.receipt.included, build.included));
  }

  const releases = createReleases({
    store,
    source,
    github,
    log,
    now,
    answerFor: (...args) => answers.answerFor(...args),
    observer,
    releaseBuild,
    changedProduct,
    isLeaving,
  });

  answers = createAnswers({
    store,
    source,
    github,
    log,
    now,
    writtenAt,
    webhooksWork,
    publish: () => events.publish(),
    readRelease: releases.readRelease,
    reachableRepositories,
    repositoryFor,
  });

  events = await createEvents({
    store,
    github,
    auth,
    writtenAt,
    heedLimits,
    applyConnections,
    syncWebhookSecret,
    detach: answers.detach,
    webhooksWork,
    reviewBadge,
  });

  const loginLimiter = new RateLimiter(10, MINUTE_MS, now);
  const oidcLoginLimiter = new RateLimiter(20, MINUTE_MS, now);
  const nativeExchangeLimiter = new RateLimiter(20, MINUTE_MS, now);
  const webhookFailureLimiter = new RateLimiter(30, MINUTE_MS, now);

  webhookWorker = createWebhookWorker({
    store,
    source,
    github,
    scheduler,
    log,
    now,
    operatorToken: config.operatorToken,
    givenApple: given.apple,
    trustedApps,
    serverApp,
    detach: answers.detach,
    answerAbout: answers.answerAbout,
    publish: events.publish,
    installedChanged: events.installedChanged,
    revision: events.revision,
    webhookLimiter: webhookFailureLimiter,
    isLeaving,
  });

  /** Authorize when requested, parse JSON, resolve its target repository for this caller, and run `validate`. */
  async function validateForRepository<T>(
    req: Request,
    principal: Principal,
    validate: (body: Record<string, unknown>, repository: () => string | null) => Validation<T>,
    opts: { action?: Action; error: string; status?: (errors: FieldErrors<T>) => number },
  ): Promise<{ value: T; body: Record<string, unknown> }> {
    if (opts.action) authorize(principal, opts.action);
    const body = await readJson(req);
    const repository = await bodyRepository(principal, body);
    const v = validate(body, () => repository);
    if (!v.ok) throw new HttpError(opts.status ? opts.status(v.errors) : 400, { error: opts.error, fields: v.errors });
    return { value: v.value, body };
  }

  /** Validate a schedule body against the repositories and shortest run interval this caller can use. */
  async function validateBody(req: Request, principal: Principal, action?: Action): Promise<ScheduleFields> {
    const { value } = await validateForRepository(req, principal, (body, repository) => {
      const v = validateSchedule(body, repository);
      const interval = principal.kind === "token" ? principal.token.limits.minIntervalMinutes : undefined;
      if (v.ok && interval && runsCloserThan(parseCron(v.value.cron), v.value.timezone, now(), interval * MINUTE_MS)) {
        return { ok: false, errors: { cron: `This token's schedules must run at least ${pluralize(interval, "minute")} apart` } };
      }
      return v;
    }, { action, error: "Invalid schedule" });
    return value;
  }

  /** A token's create: its name finds a schedule from an earlier try, so a retry can't leave a duplicate. */
  function createForToken(token: TokenRow, fields: ScheduleFields): Promise<Response> {
    const allowed = allowedRepositoryFor({ kind: "token", token });
    return store.locked(async () => {
      const existing = await store.tokenScheduleNamed(token.id, fields.name);
      if (existing) {
        if (Bun.deepEquals(fieldsOf(existing), fields)) return json({ schedule: await scheduleView(store, existing, allowed, now()) });
        throw new HttpError(409, { error: `This token already has a different schedule named ${fields.name}`, scheduleId: existing.id });
      }
      const { maxSchedules } = token.limits;
      if (maxSchedules && (await store.countTokenSchedules(token.id)) >= maxSchedules) {
        throw new HttpError(409, { error: `This token may create at most ${pluralize(maxSchedules, "schedule")}` });
      }
      return json({ schedule: await scheduleView(store, await scheduleOr404(await scheduler.create(fields, token.id)), allowed, now()) }, 201);
    });
  }

  // ponytail: two concurrent writes of one new name can both pass this check; the unique index stops the second with a 500, never a duplicate.
  /** Validate a token body against the repositories the GitHub App is installed on. */
  async function validateTokenBody(req: Request, own?: TokenRow) {
    const body = await readJson(req);
    const requested = (body as { repositories?: unknown })?.repositories;
    const installed = new Map<string, string | null>();
    for (const r of Array.isArray(requested) ? requested : []) {
      if (typeof r === "string" && r.trim()) installed.set(r.trim(), await installedRepository(r.trim()));
    }
    const tokens = await store.listTokens();
    const taken = (name: string) => tokens.some((t) => t.name === name && t.id !== own?.id);
    return validateToken(body, taken, (r) => installed.get(r) ?? null, own?.limits);
  }

  let lastTickAt: number | null = null;
  let logDownloads = 0;

  /** Whether the background work was this copy's when it last renewed. */
  let leading: boolean | undefined;

  /** Say that this copy is alive, and find whether the background work is its own. */
  async function renew(): Promise<boolean> {
    const { leads, abandoned } = await store.renew(Math.max(COPY_LIFE_MS, 3 * config.tickSeconds * 1000), now());
    if (abandoned) log.warn("Marked interrupted dispatch attempts unknown", { count: abandoned });
    if (leads !== leading) log.info(leads ? "This copy does the background work" : "Another copy does the background work", { copy: store.copy });
    return (leading = leads);
  }

  await renew();

  let dispatching: Promise<void> | undefined;
  let maintenance: Promise<void> | undefined;
  let monitoring: Promise<void> | undefined;
  const ticks = new Set<Promise<void>>();

  function tick(): Promise<void> {
    const ticking = (async () => {
      // For what was not heard of, and first, so that a rate limit another copy met holds here too.
      await events.publish().catch((err) => log.error("Reading the change log failed", { error: err }));
      try {
        // A copy that can't renew does no background work, and still dispatches what is due.
        const leads = await renew().catch((err) => {
          log.error("Renewing this copy failed", { error: err });
          return false;
        });
        if (leads && queryRelay && notifier && !monitoring && !leaving) {
          monitoring = notifier.monitor(store, queryRelay, now)
            .catch(() => log.warn("Relay monitoring failed"))
            .finally(() => { monitoring = undefined; });
        }
        await Promise.all([pass(leads), leads && !leaving && webhookWorker.catchUp()]);
        if (leads && !leaving) await webhookWorker.rereadMarked();
        if (leads && !leaving && config.apple.length) {
          await observeApple(store, config, send, now, deadline);
          await events.publish();
          await deliverCleanups(store, config, send, now, deadline);
        }
        await saveUsage();
        writtenAt.prune();
        await store.dropExpired(now());
        await relay?.refresh();
        await monitoring;
      } catch (err) {
        // The database is away, and the next tick finds whether it is back.
        log.error("Tick failed", { error: err });
      }
    })();
    ticks.add(ticking);
    void ticking.then(() => ticks.delete(ticking));
    return ticking;
  }

  /** Save the requests to GitHub counted since the last save. Kept for the next one if the database refuses. */
  async function saveUsage(): Promise<void> {
    const rows = github.takeUsage();
    if (!rows.length) return;
    try {
      await store.addUsage(rows, now() - USAGE_HOURS * HOUR_MS);
    } catch (err) {
      github.count(...rows);
      log.error("Saving GitHub usage failed", { error: err });
    }
  }

  /** One dispatch pass and one bounded maintenance pass may run side by side. Every copy dispatches; one does the maintenance. */
  async function pass(leads: boolean): Promise<void> {
    if (dispatching) return;
    try {
      dispatching = scheduler.dispatchDue();
      await dispatching;
      lastTickAt = now();
    } catch (err) {
      log.error("Scheduler tick failed", { error: err });
      return;
    } finally {
      dispatching = undefined;
      await events.publish();
    }
    if (maintenance || !leads || leaving) return;
    try {
      maintenance = scheduler.maintain().then(() => (leaving ? undefined : github.countAs("patch", releases.patchStale)));
      await maintenance;
    } catch (err) {
      log.error("Scheduler maintenance failed", { error: err });
    } finally {
      maintenance = undefined;
      await events.publish();
    }
  }

  /**
   * Ends once the ticks under way have finished. On shutdown (`leaving`), pending settle timers are cancelled
   * without starting fresh GitHub rereads (durable marks stay persisted for another copy or the next boot).
   */
  async function drain(): Promise<void> {
    if (leaving) await relay?.drained;
    await Promise.allSettled(ticks);
    await monitoring;
    await webhookWorker.drain();
    await saveUsage();
  }

  async function scheduleOr404(scheduleId: number) {
    const s = await store.getSchedule(scheduleId);
    if (!s) throw new HttpError(404, { error: "Schedule not found" });
    return s;
  }

  async function tokenOr404(tokenId: number) {
    const t = await store.getToken(tokenId);
    if (!t) throw new HttpError(404, { error: "Token not found" });
    return t;
  }

  /** The schedule this caller is about to act on, after its permission is known to allow the action at all. */
  async function scheduleFor(principal: Principal, action: Action, scheduleId: number) {
    authorize(principal, action);
    const s = await scheduleOr404(scheduleId);
    authorize(principal, action, s);
    return s;
  }

  /** The attempt this caller is about to act on, judged against its schedule and the repository it dispatched to. */
  async function attemptFor(principal: Principal, attemptId: number) {
    authorize(principal, "attempts");
    const missing = "Attempt not found";
    const attempt = await store.getAttempt(attemptId);
    if (!attempt) throw new HttpError(404, { error: missing });
    authorize(principal, "attempts", await scheduleOr404((await store.getOccurrence(attempt.occurrenceId))!.scheduleId), missing);
    if (principal.kind === "token" && !inRepositories(principal.token, attempt.request.repository)) throw new HttpError(404, { error: missing });
    return attempt;
  }

  const allowedRepositoryFor = (principal: Principal) =>
    principal.kind === "token" && principal.token.repositories !== null
      ? (repository: string) => inRepositories(principal.token, repository)
      : undefined;
  const readableSchedules = async (principal: Principal) => {
    const all = await store.listSchedules();
    return principal.kind === "token" ? all.filter((s) => canRead(principal.token, s)) : all;
  };
  const schedulesView = async (rows?: ScheduleRow[], allowedRepository?: (repository: string) => boolean) =>
    scheduleViews(store, rows ?? (await store.listSchedules()), allowedRepository, now());

  /**
   * Dispatch history, newest first, of the given schedules (all of them when undefined), narrowed to a repository
   * and to how the dispatch turned out. An outcome is not a stored column, so that filter looks through the newest
   * `HISTORY_SCAN` dispatches.
   */
  async function historyView(scheduleIds?: number[], limit = HISTORY_LIMIT, filter: { repository?: string; outcome?: Outcome } = {}, allowedRepository?: (repository: string) => boolean) {
    const { repository, outcome } = filter;
    if (repository) {
      const inRepository = (await store.listSchedules()).filter((s) => sameRepository(s.repository, repository)).map((s) => s.id);
      scheduleIds = scheduleIds ? scheduleIds.filter((i) => inRepository.includes(i)) : inRepository;
    }
    const scan = outcome || allowedRepository ? Math.max(HISTORY_SCAN, limit) : limit;
    const views = await occurrenceViews(store, await store.listOccurrences({ scheduleIds, limit: scan }), allowedRepository, now());
    const filtered = outcome ? views.filter((o) => o.outcome === outcome) : views;
    return filtered.slice(0, limit);
  }

  /** The repository and outcome filters a history request carries, in both `/history` and `/api/occurrences`. */
  function historyFilter(params: URLSearchParams) {
    const outcome = params.get("outcome");
    return {
      repository: params.get("repository")?.trim() || undefined,
      outcome: OUTCOMES.find((o) => o === outcome),
    };
  }

  /** What is connected, without any secret. `fixed` says the server's settings decide, and the page cannot. */
  async function connectionsView() {
    const saved = await readConnections();
    const { apple, kanvil, tickets } = saved ?? {};
    const tracked = !demoObserver ? config.apple : apple ? [demoObserver] : [];
    return {
      unreadable: !saved,
      apple: appleFixed ? { keyId: given.apple[0]!.keyId, fixed: true } : apple ? { keyId: apple.keyId, fixed: false } : null,
      kanvil: given.kanvil ? { url: given.kanvil.url, fixed: true } : kanvil ? { url: kanvil.url, fixed: false } : null,
      apps: await Promise.all(tracked.map(async app => {
        const fixed = serverApp(app);
        const project = !fixed ? tickets?.[repositoryKey(app.repository)] :
          fixed.cleanup?.mode === "live" && config.kanvil && config.cleanupToken ? { id: fixed.cleanup.projectId, name: "Set on the server" } : null;
        return { ...trackingView(app, await store.appleObservation(app.scope)), fixed: !!fixed, project: project ?? null };
      })),
    };
  }

  /** The projects tickets can go to. Server settings may name a Kanvil that is only read. */
  async function ticketProjects(signal: AbortSignal) {
    if (!config.kanvil) return [];
    if (!config.cleanupToken) throw new HttpError(422, { error: "Set KANVIL_CLEANUP_TOKEN on the server to open tickets" });
    return kanvilProjects(config.kanvil, send, signal);
  }

  /** Check what was entered with the service itself, then save it for every copy. */
  async function changeConnections(req: Request, method: string, what: string | undefined) {
    const signal = (deadline ?? AbortSignal.timeout)(15_000);
    const body = method === "PUT" ? await readJson(req) : {};
    const checked = <T>(v: Validation<T>): T => {
      if (!v.ok) throw new HttpError(422, { error: "Invalid connection", fields: v.errors });
      return v.value;
    };
    let change: (saved: Connections) => Connections;
    if (what === "apple") {
      if (method === "DELETE") change = ({ apple: _, ...rest }) => rest;
      else {
        if (appleFixed) throw new HttpError(409, { error: "The server's settings already track every app" });
        const apple = checked(validateAppleKey(body));
        await checkAppleKey({ ...apple, key: appleKey(apple.privateKey)! }, trustedApps.filter(a => !serverApp(a)), send, now, signal);
        change = saved => ({ ...saved, apple: { ...apple, webhooks: saved.apple?.issuerId === apple.issuerId ? saved.apple.webhooks : undefined } });
      }
    } else if (what === "apple-webhook") {
      const { appId, secrets } = checked(validateAppleWebhook(body));
      const app = trustedApps.find(a => a.appId === appId);
      if (!app) throw new HttpError(404, { error: "Unknown app" });
      if (serverApp(app)) throw new HttpError(409, { error: "The server manages this app's webhook" });
      change = saved => {
        if (!saved.apple) throw new HttpError(409, { error: "Connect App Store Connect first" });
        const { [appId]: _, ...webhooks } = saved.apple.webhooks ?? {};
        const used = [...Object.values(webhooks).flat(), ...given.apple.flatMap(a => a.webhookSecrets)];
        if (secrets.some(s => used.includes(s))) throw new ConnectionError("Use a different secret for each app", "secrets");
        if (secrets.length) webhooks[appId] = secrets;
        return { ...saved, apple: { ...saved.apple, webhooks } };
      };
    } else if (what === "kanvil") {
      // Projects belong to the Kanvil they were chosen from.
      if (method === "DELETE") change = ({ kanvil: _, tickets: __, ...rest }) => rest;
      else {
        const kanvil = checked(validateKanvil(body));
        if (!(await kanvilProjects(kanvil, send, signal)).length) throw new ConnectionError("This token can add tickets to no project", "token");
        change = ({ tickets, ...saved }) => ({ ...saved, kanvil, ...(saved.kanvil?.url === kanvil.url && { tickets }) });
      }
    } else {
      const { repository, projectId } = checked(validateTicketProject(body));
      const app = (demoObserver ? [demoObserver] : trustedApps).find(a => a.repository === repository);
      if (!app) throw new HttpError(404, { error: "Unknown app" });
      if (serverApp(app)) throw new HttpError(409, { error: "The server's settings decide where this app's tickets go" });
      const project = projectId === null ? undefined : (await ticketProjects(signal)).find(p => p.id === projectId);
      if (projectId !== null && !project) throw new HttpError(422, { error: "Choose a project this Kanvil token can add tickets to" });
      change = saved => {
        const key = repositoryKey(app.repository);
        const { [key]: _, ...tickets } = saved.tickets ?? {};
        return { ...saved, tickets: project ? { ...tickets, [key]: project } : tickets };
      };
    }
    await connect(change);
    await events.publish();
  }

  async function connect(change: (saved: Connections) => Connections) {
    await store.locked(async () => store.setConnections(seal(change(await readConnections() ?? {}), config.operatorToken)));
    await applyConnections();
  }

  const pages = createPages({
    version: config.version,
    oidcEnabled: Boolean(oidc),
    reviewBadge,
    data: {
      schedules: async () => ({ schedules: await schedulesView() }),
      history: async (url) => {
        const rows = await store.listSchedules();
        const scheduleParam = Number(url.searchParams.get("schedule"));
        const scheduleId = Number.isSafeInteger(scheduleParam) && scheduleParam > 0 && rows.some((s) => s.id === scheduleParam) ? scheduleParam : null;
        const schedules = rows.map(({ id, name, repository }) => ({ id, name, repository }));
        return { schedules, occurrences: await historyView(scheduleId === null ? undefined : [scheduleId], HISTORY_LIMIT, historyFilter(url.searchParams)) };
      },
      runs: async (url) => ({ known: await answers.knownRuns(url.searchParams.get("repository")?.trim() ?? "") }),
      releases: (url) => releases.releasesView(url),
      featureFlags: async () => ({ repositories: await flagRepositories(), states: FLAG_STATES }),
      tokens: async () => ({ tokens: (await store.listTokens()).map(tokenView) }),
      webhook: async () => ({ webhook: await webhook(), path: WEBHOOK_PATH, relay: !!queryRelay }),
      connections: async () => ({ connections: await connectionsView() }),
    },
  });

  async function occurrenceResponse(occurrenceId: number, status = 200, allowedRepository?: (repository: string) => boolean): Promise<Response> {
    const o = await store.getOccurrence(occurrenceId);
    if (!o) throw new HttpError(404, { error: "Occurrence not found" });
    return json({ occurrence: (await occurrenceViews(store, [o], allowedRepository, now()))[0] ?? null }, status);
  }

  /** Only a trusted job can read or write its own run. Operator and release tokens have no workflow authority. */
  async function buildApi(req: Request, path: string, url: URL) {
    const identity = await authenticateWorkflow(req);
    if (!identity) throw new HttpError(identity === null ? 401 : 403, { error: "A trusted GitHub Actions workflow is required" });
    const { app, run } = identity;
    const { repository, runId, dispatchSha, variant } = run;
    const scope = { appId: app.appId, platform: app.platform, bundleId: app.bundleId };
    const conflict = (error: string) => new HttpError(409, { error });
    const read = async () => {
      const saved = await store.buildForRun(repository, runId);
      if (saved && !matches(saved.snapshot, { ...run, ...scope })) throw conflict("Run identity differs from the original reservation");
      return saved;
    };
    if (path === "snapshot" && req.method === "GET") {
      const saved = await read();
      if (!saved) throw new HttpError(404, { error: "No reservation for this run" });
      return json(saved);
    }
    if (path === "receipt" && req.method === "POST") {
      const product = productReceipt(await readJson(req));
      if (!product) throw new HttpError(400, { error: "Supply complete archive evidence" });
      return store.locked(async () => {
        const saved = await read();
        if (!saved) throw conflict("Reserve this build before reporting a product");
        const { snapshotId, exportMethod, archiveSha256: _, ...observed } = product;
        const method = { dev: "development", internalOnly: "app-store-connect-internal", distribution: "app-store-connect" }[variant];
        if (saved.snapshot.id !== snapshotId || exportMethod !== method || !matches(saved.snapshot, observed) ||
            (saved.receipt && !matches(saved.receipt, product))) throw conflict("Product differs from the frozen build or prior receipt");
        if (!saved.receipt) {
          saved.receipt = { ...product, verifiedAt: new Date(now()).toISOString() };
          await store.recordProduct(repository, runId, saved.receipt);
          const observerApp = observer(repository);
          if (observerApp) await refreshNotes(store, observerApp, (await store.appleObservation(observerApp.scope)).observation);
        }
        return json(saved);
      });
    }
    // The build's own notes, from its reviewed source. Which build that is comes from GitHub's signature, not the request.
    const editing = path === "notes" && req.method === "POST";
    if (editing || (req.method === "GET" && (path === "notes" || path === "notes/history"))) {
      const reserved = async () => {
        if (!await read()) throw new HttpError(404, { error: "No reservation for this run" });
      };
      await reserved();
      const body = editing ? { ...await readJson(req), repository, runId } : null;
      const response = await editions(repository, body, runId, path === "notes/history", "workflow:" + runId, reserved);
      response.headers.set("Cache-Control", "no-store");
      return response;
    }
    const preview = path === "preview" && req.method === "GET";
    if (!preview && !(path === "reserve" && req.method === "POST")) throw new HttpError(404, { error: "Unknown build operation" });
    const input = preview ? null : buildInput(await readJson(req));
    if (!preview && !input) throw new HttpError(400, { error: "Supply complete build inputs" });
    if (input && !matches(input, { ...scope, repository, variant, dispatchSha })) throw new HttpError(403, { error: "Workflow does not cover this build" });
    const replay = async () => {
      const saved = await read();
      if (saved && input && !matches(saved.snapshot, input)) throw conflict("Retry with the original build inputs, including approved notes");
      return saved && json(saved);
    };
    const prior = await replay();
    if (prior) return prior;
    const row = await currentFlags(repository);
    if (!row) throw conflict("Enroll this repository before reserving builds");
    // A workflow can arrive before the dispatch response, or be the only evidence that GitHub accepted it.
    // Recover by GitHub's title, never by a version or source supplied in the reservation.
    if (input && await store.pendingBuild(repository, run.workflow) && !await store.dispatchedBuild(repository, runId)) {
      const observed = await fromGitHub("the build run", () => github.getRun(repository, Number(runId)));
      if (String(observed.id) !== runId || observed.headSha !== dispatchSha) throw conflict("Check the original dispatch identity");
      const rebuild = rebuildRunTag(observed);
      const tag = rebuild ? `rebuild ${rebuild}` : releaseRunTag(observed);
      if (observed.event === "workflow_dispatch" && tag) {
        await store.locked(async () => {
          const starts = await store.startsOf(repository, run.workflow, tag);
          await store.matchStart(starts, observed);
        });
      }
    }
    const sha = input?.sha ?? url.searchParams.get("sha") ?? dispatchSha;
    if (!FULL_SHA.test(sha)) throw new HttpError(400, { error: "Supply a full selected commit SHA" });
    const build = await resolveBuild(repository, dispatchSha, sha, variant, row);
    const current = await manifestFor(repository);
    if (manifestStatus(row.catalog, current) !== "current" ||
        !await fromGitHub("the dispatch source", () => github.isAncestor(repository, dispatchSha, current.sha))) {
      build.blocked.push("Refresh the default branch and review its feature declarations");
    }
    if (!input) return json({ build: { ...build, ...scope } });
    return store.locked(async () => {
      const concurrent = await replay();
      if (concurrent) return concurrent;
      const intent = await store.dispatchedBuild(repository, runId);
      if (intent && !matches(input, intent)) throw conflict("Use the original dispatch inputs for this run");
      if (build.blocked.length) throw conflict(build.blocked.join(". "));
      const { declared, revision, included } = build;
      if (!matches(input, { declared, revision, included }) || (await store.flagRevision(repository))?.revision !== revision) {
        throw conflict("Refresh the reviewed revision, declarations and included flags before starting a new run");
      }
      const previous = await store.lastBuild(app.appId, app.platform, input.version);
      const snapshot = { ...input, ...run, id: randomUUID(), reservedAt: new Date(now()).toISOString(), flags: build.flags };
      if ((previous && Number(input.number) <= Number(previous.snapshot.number)) || !await store.reserveBuild(snapshot)) {
        throw conflict("Use a new, higher build number for this app and version");
      }
      return json({ snapshot, receipt: null });
    });
  }

  async function flagsFor(repository: string, query: URLSearchParams) {
    const revision = query.has("revision") ? id(query.get("revision")!) : undefined;
    const row = revision ? await store.flagRevision(repository, revision) : await currentFlags(repository);
    const featureId = query.get("featureId");
    if (!row) {
      if (revision || featureId !== null) throw new HttpError(404, { error: "Feature or revision not found" });
      return json({ repository, status: "unregistered", revision: 0, flags: [], builds: null });
    }
    const { catalog } = row;
    const selected = catalog.flags.filter(f => featureId === null || f.id === featureId);
    if (featureId !== null && !selected.length) throw new HttpError(404, { error: "Feature not found" });
    const base = { repository, revision: row.revision, sha: catalog.sha };
    if (revision) return json({ ...base, status: "historical", flags: selected, audit: row.audit });
    const manifest = await manifestFor(repository);
    const status = manifestStatus(catalog, manifest);
    const flags = selected.map(flagView);
    const { records } = await cleanupHistory(repository);
    const cleanup = (flag: Catalog["flags"][number]) => cleanupView(flag, records.get(flag.id));
    const current = { ...base, status, head: manifest.sha };
    if (featureId !== null) {
      const activity = await store.flagHistory(repository, featureId, row.revision);
      const included = (await store.buildHistory(repository)).flatMap(({ snapshot, receipt }) =>
        receipt?.included.includes(featureId) ? [{ runId: snapshot.runId, variant: snapshot.variant, number: snapshot.number,
          version: snapshot.version, verifiedAt: receipt.verifiedAt }] : []);
      return json({ ...current, flag: flags[0], cleanup: cleanup(flags[0]!), history: activity.filter(a => a.action !== "import"), activity, included });
    }
    const builds = status === "current" ? {
      dev: buildFlags(flags, "dev"), internalOnly: buildFlags(flags, "internalOnly"), distribution: buildFlags(flags, "distribution"),
    } : null;
    const listed = flags.map(flag => ({ ...flag, cleanup: cleanup(flag) }));
    return json({ ...current, badge: catalogView(status, listed), flags: listed, builds });
  }

  function ownerActor(principal: Principal) {
    return principal.kind === "token" ? `token:${principal.token.id}` :
      principal.via === "session" && principal.session.identity.method === "oidc" ? `oidc:${principal.session.identity.subject}` : `operator:${principal.via}`;
  }

  async function checkOwner(principal: Principal, repository: string) {
    if (principal.kind === "token") {
      const token = await store.getToken(principal.token.id);
      if (!token?.permissions.flagOwner || !inRepositories(token, repository)) throw new HttpError(403, { error: "Owner grant revoked" });
    }
  }

  async function releaseNotes(req: Request, principal: Principal, url: URL, history: boolean) {
    const editing = req.method === "POST";
    const body = editing ? await readJson(req) : null;
    const target = new URL(url);
    if (body) target.searchParams.set("repository", typeof body.repository === "string" ? body.repository : "");
    const repository = await repositoryFor(principal, editing ? "flagOwner" : ["release", "flagOwner"], target);
    return editions(repository, body, url.searchParams.get("runId"), history, editing ? ownerActor(principal) : "", () => checkOwner(principal, repository));
  }

  /** Read or save the release notes of one build, or their history, for whoever may: `check` says so again under the lock. */
  async function editions(repository: string, body: Record<string, unknown> | null, reading: string | null, history: boolean, actor: string, check: () => Promise<unknown>) {
    const app = observer(repository);
    if (!app) throw new HttpError(404, { error: "No Apple observer for this repository" });
    const write = body && noteWrite(body);
    if (body && !write) throw new HttpError(400, { error: "Invalid release notes" });
    return store.locked(async () => {
      if (write) await check();
      const edits = await store.noteEdits(app.scope);
      const revision = edits.at(-1)?.revision ?? 0;
      const publications = await store.notePublications(app.scope);
      if (history) return json({ revision, edits, publications });
      const runId = write?.runId ?? reading ?? "";
      const saved = await store.buildForRun(repository, runId);
      if (!saved || saved.snapshot.appId !== app.appId || saved.snapshot.bundleId !== app.bundleId ||
          saved.snapshot.platform !== app.platform) throw new HttpError(404, { error: "Build not found" });
      const { snapshot } = saved;
      if (!write) {
        const edit = edits.findLast(e => e.snapshotId === snapshot.id);
        const preview = (channel: Publication["channel"]) => publications.find(p => p.snapshotId === snapshot.id && p.channel === channel)
          ?? (edit && notesFor(edit, channel, publications)) ?? null;
        return json({ revision, snapshotId: snapshot.id, verified: !!saved.receipt, edit: edit ?? null,
          internal: preview("internal"), beta: preview("beta"), store: preview("store") });
      }
      const previous = edits.find(e => e.requestId === write.requestId);
      const receipt = (audit: Edition) => json({ revision: audit.revision, audit });
      if (previous) {
        if (actor !== previous.actor || !matches(previous, write)) throw new HttpError(409, { error: "Request ID already used for another change" });
        return receipt(previous);
      }
      if (snapshot.id !== write.snapshotId || revision !== write.expectedRevision ||
          publications.some(p => p.snapshotId === snapshot.id && p.channel !== "internal")) {
        throw new HttpError(409, { error: "Snapshot or revision changed, or already public" });
      }
      const edit = prepareEdition(snapshot, write, edits, actor, new Date(now()).toISOString());
      if (!edit) throw new HttpError(409, { error: "Unknown flag or changed source association" });
      await store.appendEdition(app, edit);
      await refreshNotes(store, app, (await store.appleObservation(app.scope)).observation);
      return receipt(edit);
    });
  }

  /** The same reading and refusals for the preview an operator reviews and for the import itself. */
  async function importable(repository: string, previous: Catalog | null) {
    const manifest = await manifestFor(repository);
    const result = importFlags(previous, manifest);
    if (!result.catalog) throw new HttpError(result.status, { error: result.error });
    return { manifest, catalog: result.catalog };
  }

  async function previewImport(repository: string) {
    const row = await store.flagRevision(repository);
    const previous = row?.catalog ?? null;
    const { manifest, catalog } = await importable(repository, previous);
    if (previous) await checkRetirement(repository, previous, catalog);
    return json({ repository, revision: row?.revision ?? 0, sha: manifest.sha,
      status: previous ? manifestStatus(previous, manifest) : "unregistered", changes: importChanges(previous, catalog) });
  }

  async function writeFlags(req: Request, principal: Principal, importing: boolean) {
    authorize(principal, "flagOwner");
    const body = await readJson(req);
    const repository = await bodyRepository(principal, body);
    if (!repository) throw new HttpError(404, { error: "GitHub App is not installed on that repository" });
    // A caller that reviewed nothing in particular changes the flag as it is now.
    if (body.requestId === undefined) body.requestId = crypto.randomUUID();
    // The same request sent again means the revision it was first applied to.
    if (body.expectedRevision === undefined) {
      body.expectedRevision = (await store.flagReceipt(repository, String(body.requestId)))?.expectedRevision ?? (await store.flagRevision(repository))?.revision ?? 0;
    }
    const write = flagWrite(body, importing);
    if (!write) throw new HttpError(400, { error: "Invalid feature flag request" });
    const actor = ownerActor(principal);
    const authority = principal.kind === "token" ? "flagOwner" : "operator";
    const receipt = (audit: FlagAudit) => json({ repository, revision: audit.expectedRevision + 1, audit });
    const replay = async () => {
      const saved = await store.flagReceipt(repository, write.requestId);
      if (!saved) return null;
      if (saved.actor !== actor || !Object.entries(write).every(([key, value]) => Reflect.get(saved, key) === value)) {
        throw new HttpError(409, { error: "Request ID already used for another change" });
      }
      return receipt(saved);
    };
    // Check the receipt after reading the revision so a concurrent retry sees the winning write.
    const current = async () => {
      const row = await store.flagRevision(repository);
      const saved = await replay();
      if (!saved && (row?.revision ?? 0) !== write.expectedRevision) {
        throw new HttpError(409, { error: "Feature revision changed. Read the catalog again." });
      }
      return { row, saved };
    };
    // Read peers outside the database lock. Recheck under the lock before committing.
    const { row, saved } = await current();
    if (saved) return saved;
    let catalog: Catalog;
    let values: Pick<FlagAudit, "before" | "after">;
    if (write.action === "import") {
      const next = await importable(repository, row?.catalog ?? null);
      if (next.manifest.sha !== write.sha) throw new HttpError(409, { error: "Import the current default branch commit" });
      catalog = next.catalog;
      values = { before: row?.catalog.sha ?? null, after: catalog.sha };
    } else {
      const flag = row?.catalog.flags.find(f => f.id === write.featureId);
      if (!row || !flag) throw new HttpError(404, { error: "Feature not found" });
      catalog = row.catalog;
      if (promotes(flag, write.action) && manifestStatus(catalog, await manifestFor(repository)) !== "current") {
        throw new HttpError(409, { error: "Import the current declarations first" });
      }
      const result = decideFlag(flag, write, authority);
      if (!result.after) throw new HttpError(409, { error: result.error });
      Object.assign(flag, result.after);
      values = result;
    }
    return store.locked(async () => {
      await checkOwner(principal, repository);
      const retried = await current();
      if (retried.saved) return retried.saved;
      if (write.action === "import" && row) await checkRetirement(repository, row.catalog, catalog);
      const audit: FlagAudit = { ...write, ...values, actor, authority, at: new Date(now()).toISOString() };
      await store.appendFlags(repository, catalog, audit);
      return receipt(audit);
    });
  }

  async function handleRelayApi({ req, method, url, principal, parts, rawId }: ApiContext): Promise<Response | null> {
    if (!((method === "GET" && parts.length === 1) || (method === "POST" && rawId === "replay" && parts.length === 2))) return null;
    const body = method === "POST" ? await readJson(req) : null;
    const target = new URL(url);
    if (body) target.searchParams.set("repository", typeof body.repository === "string" ? body.repository : "");
    const repository = principal.kind === "operator" && !target.searchParams.get("repository")
      ? null : await repositoryFor(principal, "relay", target);
    const scope = repository ? { repository, appId: observer(repository)?.appId ?? null } : null;
    if (!queryRelay) throw new HttpError(404, { error: "Relay is not configured" });
    if (!body) {
      const after = url.searchParams.get("after");
      if (after !== null && !relayId(after)) throw new HttpError(400, { error: "Invalid cursor" });
      return json(relayView(await relayHealth(queryRelay, scope, after)));
    }
    const input = relayReplay(body);
    if (!input) throw new HttpError(400, { error: "Choose a failed delivery and its generation" });
    const { deliveryId, generation } = input;
    const request = await store.beginReplay(deliveryId, generation, ownerActor(principal), now());
    const result = await replay(queryRelay, scope, deliveryId, generation);
    await store.finishReplay(request, result);
    if (result === "queued") return json({ result }, 202);
    if (result === "stale") throw new HttpError(409, { error: "This failure is no longer available" });
    throw new HttpError(503, { error: result === "offline" ? "Relay is offline" : "Replay unconfirmed. Refresh delivery status." });
  }

  async function handleMetaApi({ req, method, url, principal, parts, resource }: ApiContext): Promise<Response | null> {
    if (parts.length !== 1 || method !== "GET") return null;
    if (resource === "meta") {
      let repositories: string[] = [];
      let repositoriesError: string | undefined;
      try {
        repositories = await reachableRepositories(principal);
      } catch (err) {
        if (!(err instanceof HttpError) || err.status !== 503) throw err;
        repositoriesError = REPOSITORIES_UNAVAILABLE;
      }
      return json({
        repositories,
        repositoriesError,
        timeZones: TIME_ZONES,
        catchUpMinutes: CATCH_UP_MS / MINUTE_MS,
        session: principal.kind === "token"
          ? { method: "apiToken", label: `Token ${principal.token.name}` }
          : sessionView(principal.via === "session" ? principal.session.identity : { method: "token" }),
        version: config.version,
      });
    }
    if (resource === "events") {
      authorize(principal, "read");
      return events.events(req, principal);
    }
    if (resource === "cron-preview") {
      const { parsed, timezone, errors } = validateTiming(url.searchParams.get("cron"), url.searchParams.get("timezone"));
      if (!parsed || Object.keys(errors).length) return json({ error: "Invalid schedule", fields: errors }, 400);
      const next: string[] = [];
      for (const t of occurrences(parsed, timezone, now(), Number.POSITIVE_INFINITY)) {
        next.push(new Date(t).toISOString());
        if (next.length === 3) break;
      }
      return json({ next });
    }
    if (resource === "workflows" || resource === "refs") {
      const installed = await repositoryFor(principal, ["create", "edit"], url);
      if (resource === "refs") return json(await fromGitHub("branches and tags", () => github.listRefs(installed)));
      const { workflows, filtered } = await fromGitHub("workflows", () => github.listWorkflows(installed));
      return json({ workflows: workflows.map((w) => ({ ...w, value: workflowReference(w.file, w.id) })), filtered });
    }
    if (resource === "github-usage") {
      operatorOnly(principal);
      const hours = limitParam(url, 24, USAGE_HOURS, "hours");
      return json({
        usage: (await store.usageSince(now() - hours * HOUR_MS)).map((row) => ({ ...row, hour: new Date(row.hour).toISOString() })),
        installations: [...github.remaining].map(([installation, { remaining, resetAt }]) => ({ installation, remaining, resetAt: new Date(resetAt).toISOString() })),
      });
    }
    return null;
  }

  async function handleRunsApi({ req, method, url, principal, parts, resource, rawId, action }: ApiContext): Promise<Response | null> {
    if (method === "POST" && resource === "runs" && parts.length === 3 && (action === "rerun" || action === "cancel")) {
      authorize(principal, "manageRuns");
      const body = await readJson(req);
      let failedOnly = false;
      if (action === "rerun" && body.failedOnly !== undefined) {
        if (typeof body.failedOnly !== "boolean") {
          return json({ error: "Invalid request", fields: { failedOnly: "failedOnly must be a boolean" } }, 400);
        }
        failedOnly = body.failedOnly;
      }
      const repository = await bodyRepository(principal, body);
      if (!repository) throw new HttpError(404, { error: "GitHub App is not installed on that repository" });
      const runId = id(rawId);
      const result = action === "rerun" ? await github.rerunRun(repository, runId, failedOnly) : await github.cancelRun(repository, runId);
      if (!result.ok) {
        if (result.kind === "not_found") throw new HttpError(404, { error: "Run not found" });
        if (result.kind === "refused") {
          github.invalidateReads(repository);
          await webhookWorker.markEverything(repository).catch((err) => log.error("Marking saved answers failed", { error: err, repository }));
          log.warn(action === "cancel" ? "Cancelling workflow run refused" : "Re-running workflow run refused", {
            repository, runId, ...(action === "rerun" && { failedOnly }), by: who(principal), status: result.status, error: result.message,
          });
          throw new HttpError(409, { error: result.message });
        }
        if (action === "rerun") {
          await store.noteUncertainRerun(repository, runId, now());
          await store.refollowDeployment(repository, runId, now(), { uncertain: true });
        }
        log.warn(action === "cancel" ? "Cancelling workflow run failed" : "Re-running workflow run failed", {
          repository, runId, ...(action === "rerun" && { failedOnly }), by: who(principal), status: result.status, error: result.message,
        });
        const verb = action === "cancel" ? "cancel" : "re-run";
        const done = action === "cancel" ? "cancelled it" : "started it";
        throw new HttpError(502, { error: `Could not confirm ${verb} for run #${runId}: ${result.message}. GitHub may have ${done}; call get_run before trying again.` });
      }
      if (action === "rerun") {
        await store.reopenRun(repository, runId, now());
        await store.refollowDeployment(repository, runId, now());
      }
      log.info(action === "cancel" ? "Workflow run cancel requested" : "Workflow run re-run requested", {
        repository, runId, ...(action === "rerun" && { failedOnly }), by: who(principal),
      });
      return json({ repository, runId, ...(action === "rerun" && { failedOnly }) }, 202);
    }
    if (method !== "GET") return null;
    if (resource === "runs" && parts.length === 1) {
      if (!url.searchParams.get("repository")?.trim()) {
        authorize(principal, "runs");
        return json(await answers.allRuns(principal, limitParam(url, ALL_RUNS_LIMIT, 100), asksFresh(url)));
      }
      // Only the plain list is saved, since that is what the page opens on.
      if (!["workflow", "branch", "event", "limit"].some((k) => url.searchParams.has(k))) return json(await answers.answerFor(principal, "runs", "runs", url));
      const repository = await repositoryFor(principal, "runs", url);
      const filter = Object.fromEntries(["workflow", "branch", "event"].map((k) => [k, url.searchParams.get(k)?.trim() || undefined]));
      if (filter.workflow !== undefined && !isValidWorkflow(filter.workflow)) {
        return json({ error: "Invalid workflow", fields: { workflow: "Enter a workflow ID or file name ending in .yml or .yaml" } }, 400);
      }
      const limit = limitParam(url, RUNS_LIMIT, 100);
      const checkedAt = new Date(now()).toISOString();
      const runs = await fromGitHub("workflow runs", () => github.listRuns(repository, { ...filter, limit }));
      return json({ repository, checkedAt, runs: runs.map((r) => runView(r, repository, undefined, now())) });
    }
    if (resource === "runs" && parts.length === 2) {
      const repository = await repositoryFor(principal, "runs", url);
      const runId = id(rawId);
      const [run, jobs] = await fromGitHub("the run", () => Promise.all([github.getRun(repository, runId), github.listJobs(repository, runId)]), "Run not found");
      if (await store.reconcileRerun(repository, run, now())) await events.publish();
      return json({ repository, run: runView(run, repository, undefined, now()), jobs: jobs.map(jobView) });
    }
    if (resource === "jobs" && parts.length === 3 && action === "log") {
      const repository = await repositoryFor(principal, "runs", url);
      const jobId = id(rawId);
      const job = await fromGitHub("the job", () => github.getJob(repository, jobId), "Job not found");
      // GitHub keeps a job's log only once it has finished.
      if (job.status !== "completed") throw new HttpError(409, { error: "The log is available once the job completes" });
      if (logDownloads >= LOG_DOWNLOADS) return json({ error: "Other logs are loading. Try again in a moment." }, 503, { "Retry-After": "5" });
      logDownloads++;
      let read;
      try {
        read = await fromGitHub("the job log", () => github.jobLog(repository, jobId), "Log not found");
      } finally {
        logDownloads--;
      }
      const { text, truncated } = read;
      const head = truncated ? `[The last ${LOG_LIMIT_BYTES / 1024} KB of the log]\n` : "";
      return new Response(head + text, { headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" } });
    }
    return null;
  }

  async function handleFeatureFlagsApi({ req, method, url, principal, parts, resource, rawId }: ApiContext): Promise<Response | null> {
    if (resource === "release-notes" && ((parts.length === 1 && (method === "GET" || method === "POST")) ||
        (parts.length === 2 && rawId === "history" && method === "GET"))) {
      const response = await releaseNotes(req, principal, url, rawId === "history");
      response.headers.set("Cache-Control", "no-store");
      return response;
    }
    if (resource === "feature-flags") {
      if (method === "GET" && parts.length === 2 && rawId === "repositories") {
        authorize(principal, ["release", "flagOwner"]);
        return json({ repositories: filterReachable(principal, await flagRepositories()) });
      }
      if (method === "GET" && parts.length === 2 && rawId === "import") return previewImport(await repositoryFor(principal, "flagOwner", url));
      if (method === "GET" && parts.length === 1) return flagsFor(await repositoryFor(principal, ["release", "flagOwner"], url), url.searchParams);
      if (method === "POST" && parts.length === 2 && (rawId === "import" || rawId === "decision")) return writeFlags(req, principal, rawId === "import");
    }
    return null;
  }

  async function handleReleasesApi({ req, method, url, principal, parts, resource, rawId }: ApiContext): Promise<Response | null> {
    // The Releases page's list. It is not a limit: what a token may release is its permission and repositories. A token
    // with release sees and adds its own repositories; changing the days on the page and taking one off are the operator's.
    if (resource === "release-repositories" && parts.length === 1) {
      if (method === "GET" || method === "POST") authorize(principal, "release");
      else operatorOnly(principal);
      const listed = async () => filterReachable(principal, await store.listReleaseRepositories());
      if (method === "GET") return json({ repositories: await listed() });
      if (method === "POST") {
        const body = await readJson(req);
        const installed = await bodyRepository(principal, body);
        // Left out, the automatic patch release stays as it is.
        const days = body && typeof body === "object" && "patchAfterDays" in body ? validatePatchAfterDays(body) : null;
        const fields = { ...(!installed && { repository: "Choose a repository the GitHub App is installed on" }), ...(days && !days.ok && days.errors) };
        if (!installed || (days && !days.ok)) return json({ error: installed ? "Invalid automatic patch release" : "Invalid repository", fields }, 400);
        await store.addReleaseRepository(installed, now());
        if (days) {
          await store.setPatchAfterDays(installed, days.value.patchAfterDays);
          log.info("Automatic patch release set", { repository: installed, days: days.value.patchAfterDays, by: who(principal) });
        }
        return json({ repositories: await listed() }, 201);
      }
      const repository = url.searchParams.get("repository")?.trim() ?? "";
      if (method === "PUT") {
        const v = validatePatchAfterDays(await readJson(req));
        if (!v.ok) return json({ error: "Invalid automatic patch release", fields: v.errors }, 400);
        if (!(await store.setPatchAfterDays(repository, v.value.patchAfterDays))) throw new HttpError(404, { error: "That repository is not on the list" });
        log.info("Automatic patch release set", { repository, days: v.value.patchAfterDays, by: who(principal) });
        return json({ repository, patchAfterDays: v.value.patchAfterDays });
      }
      if (method === "DELETE") {
        // By stored name, so a repository the App was removed from can still be taken off the list.
        if (!(await store.removeReleaseRepository(repository))) throw new HttpError(404, { error: "That repository is not on the list" });
        webhookWorker.clearFailure(repository);
        return json({ repositories: await store.listReleaseRepositories() });
      }
      return null;
    }

    if (resource === "distribution" && ((method === "GET" && parts.length === 1) ||
      (method === "POST" && parts.length === 2 && (rawId === "compare" || rawId === "import")))) {
      const repository = await repositoryFor(principal, "release", url);
      const app = observer(repository);
      if (!app) return json({ error: "No Apple observer for this repository" }, 404);
      if (method === "GET") return json(distributionView(app, await store.appleObservation(app.scope), now()));
      const apply = rawId === "import";
      if (apply) operatorOnly(principal);
      const records = validateHistory(await readJson(req), app, now());
      if (!records) return json({ error: "Expected this app, platform and 1–500 historical build records" }, 400);
      const result = await store.appleHistory(app, records, apply);
      return json(result, apply && result.conflicts.length ? 409 : 200);
    }

    if (resource === "releases") {
      if (method === "GET" && rawId === "builds" && parts.length === 2) {
        const repository = await repositoryFor(principal, "release", url);
        const history = await releases.buildHistoryFor(repository, url.searchParams.get("build"));
        return history.detail === null ? json({ error: "Unknown build for this repository" }, 404) : json(history);
      }
      const rebuild = rawId === "rebuild" && parts.length === 2 && method === "POST";
      if (rebuild || (parts.length === 1 && (method === "GET" || method === "POST"))) {
        if (method === "GET") return json(await releases.releaseAnswer(principal, url));
        const { value, body } = await validateForRepository(req, principal, validateRelease, { action: "release", error: "Invalid release" });
        return releases.cutRelease(principal, value, rebuild, body.expectedRevision);
      }
      if (rawId === "public" && parts.length === 2 && method === "POST") {
        const { value } = await validateForRepository(req, principal, validatePromotion, {
          action: "release",
          error: "Invalid release",
          // A tag that is no version, like one that names no release, is 422; a repository out of reach is 400 as for a cut.
          status: (errors) => (errors.repository ? 400 : 422),
        });
        return releases.makePublic(principal, value);
      }
      if ((rawId === "staging" || rawId === "promote") && parts.length === 2 && method === "POST") {
        const { value } = await validateForRepository(req, principal, validateDeployment, { action: "release", error: "Invalid deployment" });
        return releases.deploy(principal, rawId === "staging" ? "staging" : "production", value);
      }
    }
    return null;
  }

  async function handleSchedulesApi({ req, method, url, principal, parts, resource, rawId, action }: ApiContext): Promise<Response | null> {
    const allowed = allowedRepositoryFor(principal);
    if (resource === "schedules" && parts.length === 1) {
      if (method === "GET") {
        authorize(principal, "read");
        const rows = await readableSchedules(principal);
        if (url.searchParams.get("fields") === "summary") {
          return json({ schedules: rows.map(({ id, name, repository }) => ({ id, name, repository })) });
        }
        return json({ schedules: await schedulesView(rows, allowed) });
      }
      if (method === "POST") {
        const fields = await validateBody(req, principal, "create");
        if (principal.kind === "token") return createForToken(principal.token, fields);
        return json({ schedule: await scheduleView(store, await scheduleOr404(await scheduler.create(fields, null)), undefined, now()) }, 201);
      }
    }

    if (resource === "schedules" && parts.length === 2) {
      const scheduleId = id(rawId);
      if (method === "GET") {
        const s = await scheduleFor(principal, "read", scheduleId);
        const occurrences = await historyView([scheduleId], 50, {}, allowed);
        return json({ schedule: await scheduleView(store, s, allowed, now()), occurrences });
      }
      if (method === "PUT") {
        const { createdByTokenId } = await scheduleFor(principal, "edit", scheduleId);
        const fields = await validateBody(req, principal);
        const { name } = fields;
        await store.locked(async () => {
          const other = createdByTokenId === null ? null : await store.tokenScheduleNamed(createdByTokenId, name);
          if (other && other.id !== scheduleId) {
            const error = `The token that created this schedule already has one named ${name}`;
            throw new HttpError(409, { error, fields: { name: error } });
          }
          await scheduler.update(scheduleId, fields);
        });
        return json({ schedule: await scheduleView(store, await scheduleOr404(scheduleId), allowed, now()) });
      }
      if (method === "DELETE") {
        await scheduleFor(principal, "delete", scheduleId);
        if (!(await scheduler.delete(scheduleId))) throw new HttpError(404, { error: "Schedule not found" });
        return new Response(null, { status: 204 });
      }
    }

    if (resource === "schedules" && parts.length === 3 && method === "POST") {
      const scheduleId = id(rawId);
      if (action === "pause" || action === "resume") {
        await scheduleFor(principal, "pause", scheduleId);
        const done = action === "pause" ? await scheduler.pause(scheduleId) : await scheduler.resume(scheduleId);
        if (!done) throw new HttpError(404, { error: "Schedule not found" });
        return json({ schedule: await scheduleView(store, await scheduleOr404(scheduleId), allowed, now()) });
      }
      if (action === "trigger") {
        await scheduleFor(principal, "trigger", scheduleId);
        const cooldown = principal.kind === "token" ? (principal.token.limits.triggerCooldownMinutes ?? 0) : 0;
        const result = await scheduler.trigger(scheduleId, cooldown * MINUTE_MS);
        if (result === "not_found") throw new HttpError(404, { error: "Schedule not found" });
        if (result === "conflict") throw new HttpError(409, { error: "A manual trigger for this schedule is already in progress" });
        if ("retryAfterMs" in result) {
          return json({ error: `This token may trigger a schedule once every ${pluralize(cooldown, "minute")}` }, 429, { "Retry-After": String(Math.ceil(result.retryAfterMs / 1000)) });
        }
        return occurrenceResponse(result.occurrenceId, 201, allowed);
      }
    }

    if (resource === "occurrences" && parts.length === 1 && method === "GET") {
      const scheduleParam = url.searchParams.get("scheduleId");
      const limit = limitParam(url, HISTORY_LIMIT, 500);
      authorize(principal, "read");
      const requested = scheduleParam ? [id(scheduleParam)] : undefined;
      const filter = historyFilter(url.searchParams);
      if (principal.kind === "operator") return json({ occurrences: await historyView(requested, limit, filter) });
      const readable = (await readableSchedules(principal)).map((s) => s.id);
      return json({ occurrences: await historyView(requested?.filter((i) => readable.includes(i)) ?? readable, limit, filter, allowed) });
    }

    if (resource === "attempts" && parts.length === 3 && method === "POST") {
      const attempt = await attemptFor(principal, id(rawId));
      if (action === "reconcile") {
        if (attempt.runId !== null || !["unknown", "accepted"].includes(attempt.state)) {
          throw new HttpError(409, { error: "Only unknown or unlinked accepted attempts can be reconciled" });
        }
        await scheduler.reconcile(attempt);
        return occurrenceResponse(attempt.occurrenceId, 200, allowed);
      }
      if (action === "resolve") {
        if (attempt.state !== "unknown") throw new HttpError(409, { error: "Only unknown attempts can be resolved" });
        const body = await readJson(req);
        // The attempt may have been resolved or linked while this request waited; then nothing is written.
        const changed = new HttpError(409, { error: "This attempt was resolved by someone else" });
        if (body.outcome === "not_dispatched") {
          if (!(await store.resolveAttempt(attempt.id, now(), null))) throw changed;
        } else if (body.outcome === "dispatched" && Number.isSafeInteger(body.runId) && (body.runId as number) > 0) {
          let run;
          try {
            run = await github.getRun(attempt.request.repository, body.runId as number);
          } catch (err) {
            const status = err instanceof GitHubError && err.status === 404 ? 400 : 502;
            throw new HttpError(status, { error: `Could not read run ${body.runId}: ${(err as Error).message}` });
          }
          await store.locked(async () => {
            if (await store.isRunLinked(run.id)) throw new HttpError(409, { error: `Run ${run.id} is already linked to another attempt` });
            if (!(await store.resolveAttempt(attempt.id, now(), { runId: run.id, runUrl: run.url, htmlUrl: run.htmlUrl }))) throw changed;
          });
        } else {
          throw new HttpError(400, { error: 'Send {"outcome":"not_dispatched"} or {"outcome":"dispatched","runId":<id>}' });
        }
        return occurrenceResponse(attempt.occurrenceId, 200, allowed);
      }
    }
    return null;
  }

  async function handleWebhookApi({ method, principal, parts, rawId }: ApiContext): Promise<Response | null> {
    if (parts.length === 1 && ["GET", "POST", "DELETE"].includes(method)) {
      operatorOnly(principal);
      // Making a secret replaces the one before; deliveries signed with the old one are refused from then on.
      if (method === "POST") {
        const secret = randomBytes(32).toString("base64url");
        log.addSecret(secret);
        await store.setWebhookSecret(secret, now());
        log.info("Webhook secret made", { by: who(principal) });
      }
      if (method === "DELETE") {
        await store.deleteWebhook();
        log.info("Webhook turned off", { by: who(principal) });
      }
      return json(await webhook(), method === "POST" ? 201 : 200);
    }
    if (rawId === "events" && parts.length === 2 && method === "GET") {
      operatorOnly(principal);
      const eventsView = await fromGitHub("the App's events", webhookWorker.readEvents);
      // Someone back from the App's settings may have turned on the last one missing, or turned one off.
      await events.publish();
      return json(eventsView);
    }
    return null;
  }

  async function handleConnectionsApi({ req, method, principal, rawId, action }: ApiContext): Promise<Response | null> {
    if (action !== undefined) return null;
    operatorOnly(principal);
    const change = method === "PUT" ? ["apple", "apple-webhook", "kanvil", "tickets"].includes(rawId!) : method === "DELETE" && ["apple", "kanvil"].includes(rawId!);
    const projects = method === "GET" && rawId === "projects";
    if (!change && !projects && !(method === "GET" && rawId === undefined)) return null;
    try {
      if (projects) return json({ projects: await ticketProjects((deadline ?? AbortSignal.timeout)(15_000)) });
      if (change) {
        await changeConnections(req, method, rawId);
        log.info("Connections changed", { what: rawId, method, by: who(principal) });
      }
      return json(await connectionsView());
    } catch (err) {
      if (!(err instanceof ConnectionError)) throw err;
      throw new HttpError(err.field ? 422 : 502, { error: err.message, ...(err.field && { fields: { [err.field]: err.message } }) });
    }
  }

  async function handleTokensApi({ req, method, principal, parts, rawId, action }: ApiContext): Promise<Response | null> {
    operatorOnly(principal);
    if (parts.length === 1) {
      if (method === "GET") return json({ tokens: (await store.listTokens()).map(tokenView) });
      if (method === "POST") {
        const v = await validateTokenBody(req);
        if (!v.ok) return json({ error: "Invalid token", fields: v.errors }, 400);
        const { secret, hash } = mintTokenSecret();
        return json({ token: tokenView(await store.insertToken(v.value, hash, now())), secret }, 201);
      }
    }
    if (parts.length === 2) {
      const tokenId = id(rawId);
      if (method === "PUT") {
        const v = await validateTokenBody(req, await tokenOr404(tokenId));
        if (!v.ok) return json({ error: "Invalid token", fields: v.errors }, 400);
        await store.updateToken(tokenId, v.value);
        return json({ token: tokenView(await tokenOr404(tokenId)) });
      }
      if (method === "DELETE") {
        if (!(await store.revokeToken(tokenId, now()))) throw new HttpError(404, { error: "Token not found" });
        return new Response(null, { status: 204 });
      }
    }
    if (parts.length === 3 && action === "regenerate" && method === "POST") {
      const tokenId = id(rawId);
      await tokenOr404(tokenId);
      const { secret, hash } = mintTokenSecret();
      await store.setTokenHash(tokenId, hash);
      return json({ token: tokenView(await tokenOr404(tokenId)), secret });
    }
    return null;
  }

  const apiHandlers = new Map<string, ApiHandler>([
    ["relay", handleRelayApi],
    ["meta", handleMetaApi],
    ["events", handleMetaApi],
    ["cron-preview", handleMetaApi],
    ["workflows", handleMetaApi],
    ["refs", handleMetaApi],
    ["github-usage", handleMetaApi],
    ["runs", handleRunsApi],
    ["jobs", handleRunsApi],
    ["release-notes", handleFeatureFlagsApi],
    ["feature-flags", handleFeatureFlagsApi],
    ["release-repositories", handleReleasesApi],
    ["distribution", handleReleasesApi],
    ["releases", handleReleasesApi],
    ["schedules", handleSchedulesApi],
    ["occurrences", handleSchedulesApi],
    ["attempts", handleSchedulesApi],
    ["webhook", handleWebhookApi],
    ["connections", handleConnectionsApi],
    ["tokens", handleTokensApi],
  ]);

  async function api(req: Request, path: string, url: URL, principal: Principal): Promise<Response> {
    const method = req.method;
    const parts = path.split("/").slice(2); // ["schedules", "1", "pause"]
    const [resource, rawId, action] = parts;

    // A second part is an ID, as in schedules/:id, or a word of the route itself, as in releases/public.
    const route = (id: boolean) => `${method} ${parts.map((p, i) => (id && i === 1 ? ":id" : p)).join("/")}`;
    if (principal.kind === "token" && !TOKEN_ROUTES.has(route(true)) && !TOKEN_ROUTES.has(route(false))) {
      throw new HttpError(403, { error: "API tokens cannot use this route" });
    }

    const handler = resource ? apiHandlers.get(resource) : undefined;
    const response = handler ? await handler({ req, method, url, principal, parts, resource, rawId, action }) : null;
    if (response) return response;
    throw new HttpError(404, { error: "Not found" });
  }

  async function beginOidc(req: Request, server: PeerServer | undefined, options: Parameters<Oidc["begin"]>[0] = {}): Promise<Response> {
    const retry = oidcLoginLimiter.take(clientKey(req, server));
    if (retry !== null) {
      if (options.silent) {
        const res = await pages.page("login", 429, "Too many sign-in attempts. Try again in a moment.");
        res.headers.set("Retry-After", String(retry));
        return res;
      }
      return json({ error: "Too many requests" }, 429, { "Retry-After": String(retry) });
    }
    try {
      const { location, cookie } = await oidc!.begin(options);
      return new Response(null, { status: 302, headers: { Location: location, "Set-Cookie": cookie, "Cache-Control": "no-store" } });
    } catch (err) {
      if (err instanceof DatabaseUnavailable || err instanceof SignInBusyError) throw err;
      const code = (err as { code?: unknown }).code;
      log.warn("OIDC provider unavailable", { error: typeof code === "string" ? code : (err as Error).name });
      const res = await pages.page("login", 502, "Pocket ID is unavailable. Sign in with the operator token.");
      // Ends automatic sign-in here, so the next page shows this choice instead of trying again.
      res.headers.append("Set-Cookie", auth.ssoCookie(false));
      return res;
    }
  }

  /** The HTTP response and the Relay publication use exactly the same anonymous projection and strong validator. */
  async function changelog(app: AppleApp) {
    const distribution = distributionView(app, await store.appleObservation(app.scope), now());
    const feed = changelogView(app, await store.notePublications(app.scope, true), distribution.builds);
    return { ...representation(encoder.encode(JSON.stringify(feed))), fresh: distribution.fresh, empty: !feed.versions.length };
  }

  async function syncChangelog(peer: CachePeer) {
    const app = config.apple.find(a => a.changelog === relayApp);
    if (!app) return;
    const snapshot = await store.locked(async () => {
      const { bytes, etag, fresh, empty } = await changelog(app);
      if (!fresh || empty || bytes.length > RELAY_BODY_LIMIT) return;
      return { bytes, etag, ...await store.relayRevision(relayApp, app.scope, etag) };
    });
    if (!snapshot) return;
    const { revision, etag, bytes, verified } = snapshot;
    const matches = peer.current.revision === revision && peer.current.etag === etag;
    const refresh = async () => {
      const repository = repositoryKey(app.repository);
      if (snapshot.dispatched || repository !== "xenonbrowser/browser") return;
      await scheduler.refreshWebsite(relayApp, repository, revision, etag, async () => {
        // An Apple wake, receipt or new observation may have overtaken the public read.
        const latest = await changelog(app);
        return config.apple.includes(app) && latest.fresh && latest.etag === etag;
      });
    };
    if (matches && verified && peer.confirmed === revision) return refresh();
    if (verified) await store.verifyRelay(relayApp, revision, etag, false);
    if (!matches) {
      if (peer.current.revision >= revision || !await peer.publish(revision, etag, bytes)) {
        log.warn("Relay refused the changelog revision", { revision });
        return;
      }
    }
    const origin = config.relay?.publicUrl;
    if (!origin) return;
    const response = await send(origin + "/changelog/v1/" + relayApp, {
      redirect: "error", headers: { "If-None-Match": etag }, signal: AbortSignal.timeout(10_000),
    });
    await response.body?.cancel();
    if (response.status !== 304 || response.headers.get("etag") !== etag) {
      log.warn("Relay public changelog has not confirmed the revision", { revision });
      return;
    }
    await store.verifyRelay(relayApp, revision, etag, true);
    peer.confirmed = revision;
    await refresh();
  }

  type RouteOptions = { onRevision?: (revision: string) => void; onSession?: (session: VerifiedSession) => void; principal?: Principal };

  async function route(req: Request, server?: PeerServer, opts?: RouteOptions): Promise<Response> {
    const url = new URL(req.url);
    const path = url.pathname;
    const method = req.method;

    if (path.startsWith("/changelog/")) {
      const stream = path.endsWith("/events");
      const app = config.apple.find(a => a.changelog && path === "/changelog/v1/" + a.changelog + (stream ? "/events" : ""));
      if (!app || method !== "GET") return json({ error: "Not found" }, 404, { "Cache-Control": "no-store" });
      try {
        if (stream) return await events.events(req, { kind: "changelog", repository: app.repository, peer: server?.requestIP(req)?.address || "unknown" });
        const { bytes, etag } = await changelog(app);
        return conditional(req, bytes, new Headers({ "Content-Type": "application/json", "Cache-Control": "public, no-cache", ETag: etag }));
      } catch {
        return json({ error: "Unavailable" }, 503, { "Cache-Control": "no-store" });
      }
    }
    if (method === "GET" && path === AASA_PATH && config.iosAppleTeamId) {
      return json(appleAppSiteAssociation(config.iosAppleTeamId));
    }
    if (path === "/healthz") return json({ status: "ok" });
    if (path === "/readyz") {
      // Null when the database does not answer.
      const backgroundWork = await store.leads().catch(() => null);
      const ready = backgroundWork !== null && !leaving;
      return json(
        { status: leaving ? "stopping" : ready ? "ready" : "not_ready", version: config.version, lastTickAt: lastTickAt && new Date(lastTickAt).toISOString(), backgroundWork },
        ready ? 200 : 503,
      );
    }
    const asset = pages.staticAsset(req, path);
    if (asset) return asset;
    // The manual-login URL: both ways to sign in, without starting single sign-on.
    if (method === "GET" && path === "/login") return pages.page("login");
    if (method === "POST" && path === "/login") {
      requireSameOrigin(req, url, publicUrl);
      const retry = loginLimiter.take(clientKey(req, server));
      if (retry !== null) {
        const res = await pages.page("login", 429, "Too many sign-in attempts. Try again in a moment.");
        res.headers.set("Retry-After", String(retry));
        return res;
      }
      const form = await req.formData().catch(() => null);
      const token = form?.get("token");
      if (typeof token === "string" && auth.checkToken(token)) {
        log.info("Sign-in", { method: "token", outcome: "accepted" });
        const headers = await auth.startSession({ method: "token" });
        if (oidc) headers.append("Set-Cookie", oidc.clearLoginCookie());
        headers.set("Location", "/");
        return new Response(null, { status: 303, headers });
      }
      log.warn("Sign-in", { method: "token", outcome: "rejected" });
      return pages.page("login", 401, "Invalid token");
    }
    if (method === "GET" && path === "/auth/oidc/login" && oidc) {
      const challenge = url.searchParams.get("native_challenge");
      if (challenge !== null && !PKCE_TOKEN_PATTERN.test(challenge)) return json({ error: "Invalid sign-in challenge" }, 400);
      const callback = url.searchParams.get("native_callback");
      if (callback !== null) {
        if (!challenge || callback !== "https") return json({ error: "Invalid sign-in callback" }, 400);
        if (!oidc.supportsHttpsNativeCallback) return json({ error: "HTTPS native callback requires an HTTPS PUBLIC_URL" }, 400);
      }
      return beginOidc(req, server, {
        nativeChallenge: challenge ?? undefined,
        nativeCallback: callback === "https" ? "https" : undefined,
      });
    }
    if (method === "POST" && path === "/auth/native/exchange" && oidc) {
      const retry = nativeExchangeLimiter.take(clientKey(req, server));
      if (retry !== null) return json({ error: "Too many requests" }, 429, { "Retry-After": String(retry) });
      if (req.headers.get("content-type")?.split(";")[0] !== "application/json") return json({ error: "Expected JSON" }, 415);
      const { code, verifier } = await readJson(req);
      const result = await oidc.redeem(code, verifier);
      if (!result) return json({ error: "Sign-in expired or invalid" }, 401);
      const headers = await auth.startSession(result.identity, result.provider);
      headers.set("Cache-Control", "no-store");
      return Response.json({ returnTo: result.returnTo }, { headers });
    }
    if (method === "GET" && path === CALLBACK_PATH && oidc) {
      const result = await oidc.complete(req);
      if (!result.ok) {
        // A silent attempt gets one interactive sign-in; that attempt is never silent, so it cannot lead to another.
        if (result.interactive !== undefined) return beginOidc(req, server, { returnTo: result.interactive });
        const res = await pages.page("login", result.status, result.message);
        res.headers.append("Set-Cookie", oidc.clearLoginCookie());
        res.headers.append("Set-Cookie", auth.ssoCookie(false));
        return res;
      }
      if (result.nativeChallenge) {
        return new Response(null, { status: 302, headers: {
          Location: (await oidc.handoff(result, result.nativeChallenge, result.nativeCallback)).href,
          "Cache-Control": "no-store", "Set-Cookie": oidc.clearLoginCookie(),
        } });
      }
      // Finish on a same-site navigation after the provider's callback.
      const headers = await auth.startSession(result.identity, result.provider);
      headers.set("Content-Type", "text/html; charset=utf-8");
      headers.set("Cache-Control", "no-store");
      headers.append("Set-Cookie", oidc.clearLoginCookie());
      return new Response(signedInDocument(result.returnTo), { status: 200, headers });
    }
    if (method === "POST" && path === "/logout") {
      requireSameOrigin(req, url, publicUrl);
      const headers = await auth.endSession(req);
      if (oidc) headers.append("Set-Cookie", oidc.clearLoginCookie());
      headers.set("Location", "/");
      headers.set("Clear-Site-Data", '"cache"');
      return new Response(null, { status: 303, headers });
    }
    if (method === "POST" && (path === WEBHOOK_PATH || path.startsWith(APPLE_PATH))) {
      return webhookWorker.receive(req, path, undefined, clientKey(req, server));
    }
    const signedInPage = method === "GET" ? pages.PAGES[path] : undefined;
    if (signedInPage) {
      // An API token can't load a page, only the operator can.
      const principal = await auth.authenticate(req);
      if (principal?.kind !== "operator") {
        // Single sign-on starts by itself unless this browser chose manual login; the phone app signs in natively.
        if (oidc && auth.signInChoice(req) !== "manual" && !req.headers.get("user-agent")?.includes(DUO_USER_AGENT_PREFIX)) return beginOidc(req, server, { silent: true, returnTo: url.pathname + url.search });
        return pages.page("login");
      }
      if (principal.via === "session") opts?.onSession?.(principal.session);
      const identity = principal.via === "session" ? principal.session.identity : { method: "token" as const };
      const firstView = { session: sessionView(identity), version: config.version, revision: events.revision(), page: signedInPage.name, ...(await signedInPage.data(url)) };
      const res = await pages.page(signedInPage.name, 200, undefined, firstView, await pages.header(path, firstView.session));
      // Existing OIDC sessions acquire the recovery hint without another sign-in after an upgrade.
      if (identity.method === "oidc" && auth.signInChoice(req) !== "sso") res.headers.append("Set-Cookie", auth.ssoCookie(true));
      return res;
    }
    if (path === "/mcp") {
      const principal = await auth.authenticate(req);
      if (!principal || (principal.kind === "operator" && principal.via === "session")) return json({ error: "Authentication required" }, 401, { "WWW-Authenticate": "Bearer" });
      // The only callers in scope are command-line agents, which send no Origin; browsers have no reason to reach this.
      if (req.headers.has("origin")) return json({ error: "Requests with an Origin header are not allowed" }, 403);
      return mcp(req, principal);
    }
    if (path.startsWith("/api/builds/v1/")) {
      return github.countAs("api", () => buildApi(req, path.slice("/api/builds/v1/".length), url));
    }
    if (path.startsWith("/api/")) {
      const principal = opts?.principal ?? (await auth.authenticate(req));
      if (!principal) return json({ error: "Authentication required" }, 401, { "WWW-Authenticate": "Bearer" });
      if (principal.kind === "operator" && principal.via === "session") opts?.onSession?.(principal.session);
      // What another copy heard of before this request holds for its answer, however late the news of it is.
      // Opening /api/events also flushes on SQLite so a token's own touchToken is published before its stream subscribes.
      if (method === "GET" && (!store.alone || path === "/api/events")) await events.publish();
      if (method === "GET") opts?.onRevision?.(events.revision());
      // Browsers cannot send a cross-site JSON request without a CORS preflight, which this server never grants.
      if (principal.kind === "operator" && principal.via === "session" && method !== "GET" && !req.headers.get("content-type")?.startsWith("application/json")) {
        return json({ error: "Content-Type must be application/json" }, 415);
      }
      return github.countAs(principal.kind === "operator" && principal.via === "session" ? "page" : "api", () => api(req, path, url, principal));
    }
    return json({ error: "Not found" }, 404);
  }

  /**
   * `route` with its errors turned into responses, then open pages told of any write. MCP tools come through
   * here but not `fetch`, so they log no request line of their own. They need the `publish` here: a legacy
   * MCP client's response is a stream that `fetch` gets back before the tool has run.
   */
  async function respond(req: Request, server?: PeerServer, opts?: RouteOptions): Promise<Response> {
    let res: Response;
    try {
      res = await route(req, server, opts);
    } catch (err) {
      const signedInPage = req.method === "GET" && pages.PAGES[new URL(req.url).pathname];
      if (err instanceof ProviderUnavailable) err = new HttpError(503, { error: err.message });
      if (err instanceof HttpError && err.status === 503 && signedInPage) {
        res = await pages.page("login", 503, "Pocket ID verification is temporarily unavailable. Try again or sign in with the operator token.");
      } else if (err instanceof SignInBusyError) {
        res = await pages.page("login", 429, err.message);
        res.headers.set("Retry-After", "60");
      } else if (err instanceof HttpError) res = json(err.body, err.status, err.headers);
      else if (err instanceof DatabaseUnavailable) {
        log.error("Request failed", { method: req.method, path: new URL(req.url).pathname, error: err, reason: err.reason });
        res = signedInPage ? await pages.page("login", 503, `${err.message}. Try again in a moment.`) : json({ error: err.message }, 503);
      } else {
        log.error("Request failed", { method: req.method, path: new URL(req.url).pathname, error: err });
        res = json({ error: "Internal error" }, 500);
      }
    }
    // What was done stands, and the log keeps what pages are to be told until they can be.
    if (req.method !== "GET") await events.publish().catch((err) => log.error("Telling open pages failed", { error: err }));
    return res;
  }
  const mcp = createMcp((req, principal) => respond(req, undefined, { principal }), config.version, log, TOKEN_ROUTES);
  await store.listen((revision) => void events.publish([], revision).catch((err) => log.error("Reading the change log failed", { error: err })));
  await events.publish();

  const relay = config.relay && connectRelay(config.relay, webhookWorker.receive, respond, syncChangelog, log);

  async function fetch(req: Request, server?: PeerServer): Promise<Response> {
    const started = performance.now();
    const path = new URL(req.url).pathname;
    let arrivedAt = events.revision();
    let session: VerifiedSession | null = null;
    const res = await respond(req, server, {
      onRevision: (rev) => { arrivedAt = rev; },
      onSession: (s) => { session = s; },
    });
    if (!res.headers.has("cache-control")) res.headers.set("Cache-Control", "no-store");
    // Anything a signed-in browser asks for keeps its session going: a page, or the requests an open page makes.
    // Not when this response already sets the session (signing in or out), which must stand.
    if (session && !res.headers.getSetCookie().some((c) => c.startsWith(`${SESSION_COOKIE}=`))) {
      const renewed = await auth.renewSession(session).catch((err) => {
        if (!(err instanceof DatabaseUnavailable)) throw err;
        return null; // The next request renews it.
      });
      if (renewed) res.headers.append("Set-Cookie", renewed);
    }
    for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.headers.set(k, v);
    res.headers.set("Content-Security-Policy", CONTENT_SECURITY_POLICY);
    // The answer is at least this new, so a page can tell whether it has seen what the event stream announces.
    if (req.method === "GET" && path.startsWith("/api/") && res.status !== 401) res.headers.set("X-Scheduler-Revision", arrivedAt);
    if (path !== "/healthz" && path !== "/readyz") {
      log.info("request", { method: req.method, path, status: res.status, ms: Math.round(performance.now() - started) });
    }
    return res;
  }

  return {
    fetch,
    tick,
    /** Save connections without asking their services, as the demo world does. */
    connect,
    /** From here on `/readyz` says that this copy is stopping, while everything else is answered as before. */
    leave() {
      leaving = true;
      webhookWorker.cancelSettling();
      relay?.leave();
    },
    drain,
    store,
    /** What saved answers are kept under: the GitHub they came from. */
    source,
    endStreams: events.endStreams,
    async close() {
      relay?.leave();
      await relay?.drained;
      events.endStreams(true);
      webhookWorker.close();
      return store.close();
    },
  };
}

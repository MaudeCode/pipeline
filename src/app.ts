import { prepareEdition, notesFor, refreshNotes, type Edition, type Publication } from "./release-notes";
import { deliverCleanups } from "./cleanup";
import { matches, workflowAuth, type BuildRun } from "./builds";
import { buildFlags, decideFlag, enabledForDistribution, importChanges, importFlags, manifestStatus, promotes, type Catalog, type FlagAudit } from "./feature-flags";
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { extname, join } from "node:path";
import { checkAppleKey, observeApple } from "./apple";
import { Auth, ProviderUnavailable, SESSION_COOKIE, mintTokenSecret, type Identity, type Principal } from "./auth";
import { appleKey, type AppleApp, type AppleObserver, type Config } from "./config";
import { ConnectionError, connectedApps, kanvilProjects, seal, unseal, type Connections } from "./connections";
import { DatabaseUnavailable, postgres, sqlite } from "./database";
import { GitHubClient, GitHubError, LOG_LIMIT_BYTES, WORKFLOWS, type ReleaseState, type TagRef, type WorkflowRun } from "./github";
import { Logger } from "./log";
import { createMcp } from "./mcp";
import { CALLBACK_PATH, Oidc, PKCE_TOKEN_PATTERN } from "./oidc";
import { relayView, DEPLOY_JOBS, FLAG_STATES, OUTCOMES, RUN_TITLES, announced, buildHistoryView, buildReleaseView, buildView, catalogView, changelogView, cleanupView, deployedRunSha, distributionView, environmentView, flagView, jobView, occurrenceViews, promotionRunTag, promotionView, rebuildRunTag, releaseAttempt, releaseRunTag, runView, scheduleView, scheduleViews, tokenView, webhookEventsView, webhookView, webhookWorks, type Environment, type Outcome, trackingView } from "./projection";
import { TIME_ZONES, occurrences, parseCron, runsCloserThan } from "./cron";
import { CowtailNotifier } from "./notify";
import { CATCH_UP_MS, Scheduler } from "./scheduler";
import { IDLE_ANSWER_MS, SAVED_KINDS, Store, WEBHOOK_ANSWER_MS, type CatchUp, type Change, type FixedKind, type Permissions, type ReleaseRun, type SavedKind, type ScheduleFields, type ScheduleRow, type TokenRow, type WebhookRow } from "./store";
import { relayId, relayReplay, FULL_SHA, buildInput, noteWrite, productReceipt, compareVersions, flagWrite, latestRelease, nextReleases, parseVersion, suggestRelease, validateAppleKey, validateAppleWebhook, validateDeployment, validateHistory, validateKanvil, validatePatchAfterDays, validatePromotion, validateRelease, validateSchedule, validateTicketProject, validateTiming, validateToken, workflowReference, type DeploymentFields, type FieldErrors, type ReleaseFields, type Validation } from "./validation";
import { connectRelay, relayApp, RELAY_BODY_LIMIT, type CachePeer, diagnostics, relayHealth, replay, type RelayQuery } from "./relay";
import { APPLE_PATH, WEBHOOK_PATH, webhookLimit, madeStale, type Delivery, type SavedRelease } from "./webhook";

const PUBLIC_DIR = join(import.meta.dir, "..", "public");
/**
 * Everything in `public/` a browser may fetch, found once at startup, so a new script or image needs no entry here.
 * Page templates (.html) are not in it: they are rendered by `page`, never served as files.
 */
const TYPES: Record<string, string> = { ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".png": "image/png", ".webmanifest": "application/manifest+json" };
// Strong validators identify the bytes on the wire, so gzip and identity have different tags.
function representation(bytes: Uint8Array<ArrayBuffer>) {
  return { bytes, etag: `"${createHash("sha256").update(bytes).digest("hex").slice(0, 32)}"` };
}
function conditional(req: Request, bytes: Uint8Array<ArrayBuffer>, headers: Headers) {
  const etag = headers.get("ETag");
  const condition = req.headers.get("if-none-match");
  if (condition === "*" || condition?.split(",").some((tag) => tag.trim().replace(/^W\//, "") === etag)) {
    return new Response(null, { status: 304, headers });
  }
  return new Response(bytes, { headers });
}
const STATIC = new Map(
  readdirSync(PUBLIC_DIR, { recursive: true, encoding: "utf8" }).flatMap((file) => {
    const type = TYPES[extname(file)];
    if (!type) return [];
    const bytes = readFileSync(join(PUBLIC_DIR, file));
    const gzip = type === "image/png" ? null : representation(Bun.gzipSync(bytes));
    const path = `/${file.replaceAll("\\", "/")}`;
    return [[path, { type, plain: representation(bytes), gzip }] as const];
  }),
);

/** An explicit gzip preference (including q=0) takes precedence over the wildcard. */
function acceptsGzip(header: string | null): boolean {
  let wildcard = false;
  for (const item of header?.split(",") ?? []) {
    const match = /^\s*(gzip|\*)\s*(?:;\s*q\s*=\s*(0(?:\.\d{0,3})?|1(?:\.0{0,3})?))?\s*$/i.exec(item);
    if (!match) continue;
    const allowed = Number(match[2] ?? 1) > 0;
    if (match[1] !== "*") return allowed;
    wildcard = allowed;
  }
  return wildcard;
}

/** A release's files can be cached for good under its own version. */
const VERSIONED = /^\/v\/([^/]+)(\/.+)$/;
/** User-Agent prefix sent by the iOS Duo client (`applicationNameForUserAgent` in `ios/Scheduler/Scheduler.swift`). */
export const DUO_USER_AGENT_PREFIX = "SchedulerDuo/";
const TITLE = "Pipeline";
const SECURITY_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
};

/** A template in `public/`, read once: the files of a running build do not change. */
const templates = new Map<string, Promise<string>>();
function template(file: string): Promise<string> {
  if (!templates.has(file)) {
    const text = Bun.file(join(PUBLIC_DIR, file)).text().then((html) => {
      // Keep the license in the standalone sprite. Prefix inline IDs so they cannot collide with page elements.
      if (file === "icons.svg") return html.replace(/<!--[\s\S]*?-->/g, "").replace("<svg ", '<svg class="sprite" aria-hidden="true" ').replaceAll('<symbol id="', '<symbol id="i-');
      return html.replaceAll('href="/icons.svg#', 'href="#i-');
    });
    templates.set(file, text);
  }
  return templates.get(file)!;
}

const escapeHtml = (text: string) => text.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
/** A release build's version, which links to its release notes; a dev build has none. */
const RELEASE = /^\d+\.\d+\.\d+$/;

function signedInDocument(returnTo: string): string {
  const href = escapeHtml(returnTo);
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta http-equiv="refresh" content="0;url=${href}"><title>${TITLE}</title></head><body><a href="${href}">Continue</a></body></html>`;
}
/** How often GitHub's list of deliveries is looked through for those that failed. */
const DELIVERIES_EVERY_MS = 15 * 60_000;
/** How long GitHub keeps a delivery in that list, and how many pages of 100 are read to get back to the last one seen. */
const DELIVERIES_KEPT_MS = 3 * 24 * 60 * 60_000;
const DELIVERY_PAGES = 10;
/** Comment lines on the event stream, so neither Bun's idle timeout nor a proxy closes a quiet stream. */
const HEARTBEAT_MS = 5_000;
const PUBLIC_STREAMS = 32;
const PUBLIC_STREAMS_PER_PEER = 4;
const PUBLIC_STREAM_LIFETIME_MS = 5 * 60_000;
const HISTORY_LIMIT = 100;
/** How far back a history filtered by outcome looks. */
const HISTORY_SCAN = 500;
const RUNS_LIMIT = 30;
/** Across every repository: how many runs are listed. */
const ALL_RUNS_LIMIT = 50;
/** Saved answers are read again once deliveries about their repository pause for this long, or this long after the first at most. */
const SETTLE_MS = 1_000;
const SETTLE_LIMIT_MS = 5_000;
/** After a start, how long GitHub's lists may take to show its run. Until then an answer without it is not taken for idle. */
const START_SHOWS_MS = 2 * 60_000;
/** Job logs downloading at once. Each holds up to LOG_LIMIT_BYTES, so this bounds their memory. */
const LOG_DOWNLOADS = 4;
const encoder = new TextEncoder();
const OIDC_SIGN_IN = `<a class="button primary" data-native-handoff="1" href="/auth/oidc/login">Sign in with Pocket ID</a><p class="divider">or</p>`;
/** Who is signed in, for the sidebar: a name, a line under it, and a picture when the provider gave one. */
function sessionView(identity: Identity) {
  return identity.method === "oidc"
    ? { method: "oidc", label: `Signed in as ${identity.name}`, name: identity.name, detail: identity.email ?? "Single sign-on", picture: identity.picture ?? null }
    : { method: "token", label: "Signed in with the operator token", name: "Operator", detail: "Token sign-in", picture: null };
}

/** The first letters of up to two words of a name, for someone with no picture. */
const initials = (name: string) => (name.match(/\p{L}+/gu) ?? []).slice(0, 2).map((w) => w[0]!.toUpperCase()).join("");

export type AppOptions = { config: Config; demoRelay?: RelayQuery; demoObserver?: AppleObserver; now?: () => number; deadline?: (ms: number) => AbortSignal; log?: Logger; /** Transport for Cowtail, Apple and Kanvil. */ fetch?: typeof fetch };
export type App = Awaited<ReturnType<typeof createApp>>;

class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly body: Record<string, unknown>,
  ) {
    super(String(body.error ?? status));
  }
}

const json = (data: unknown, status = 200, headers: Record<string, string> = {}) => Response.json(data, { status, headers });
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** How long the counts of requests to GitHub are kept, in hours. */
const USAGE_HOURS = 30 * 24;
/** How long a copy that says nothing is taken to be alive. Longer when that is less than three of its ticks. */
const COPY_LIFE_MS = 45_000;
/** How often a repository with an automatic patch release is checked, and so how soon a failed one is tried again. */
const PATCH_CHECK_MS = DAY;
/** How many unreleased commits a release view lists; its count and its suggested version cover them all. */
const UNRELEASED_SHOWN = 20;
/** How many of an environment's newest successful runs are asked whether they deployed. One is, unless they skipped for want of credentials. */
// ponytail: a commit deployed before that many skipped runs shows as not deployed; deploying it again shows it.
const DEPLOYED_LOOKBACK = 10;
/** Names in the change log that Pipeline itself wrote to a repository, for the other copies. */
const WRITTEN = "written";
const SCHEDULER: Principal = { kind: "operator", via: "scheduler" };
const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`;
/** A schedule's fields, for comparing with a validated body. */
const fieldsOf = ({ name, repository, workflow, ref, inputs, cron, timezone }: ScheduleRow): ScheduleFields => ({ name, repository, workflow, ref, inputs, cron, timezone });

/** The request's JSON object; anything else that parses (a list, a number) reads as an empty one. */
async function readJson(req: Request): Promise<Record<string, unknown>> {
  const text = await req.text();
  if (!text) return {};
  try {
    const body: unknown = JSON.parse(text);
    return body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
  } catch {
    throw new HttpError(400, { error: "Request body is not valid JSON" });
  }
}

function id(raw: string | undefined): number {
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n <= 0) throw new HttpError(404, { error: "Not found" });
  return n;
}

/** The only API routes an API token can reach; `authorize` then decides what it may do there. */
export const TOKEN_ROUTES = new Set([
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

type Action = keyof Permissions;

/** Routes for the operator alone say so themselves; `TOKEN_ROUTES` leaving them out is the second lock, not the only one. */
/** Who acted, for the log. */
const who = (principal: Principal) => (principal.kind === "token" ? `token ${principal.token.name}` : principal.via === "scheduler" ? "automatic patch" : "operator");

function operatorOnly(principal: Principal): void {
  if (principal.kind !== "operator") throw new HttpError(403, { error: "API tokens cannot use this route" });
}

/** The `limit` query parameter, or another number, between 1 and `max`. */
const limitParam = (url: URL, fallback: number, max: number, name = "limit") => Math.min(Math.max(Number(url.searchParams.get(name)) || fallback, 1), max);

const inRepositories = (token: TokenRow, repository: string) => token.repositories === null || token.repositories.some((r) => r.toLowerCase() === repository.toLowerCase());
const covers = (scope: Permissions[Action], token: TokenRow, schedule: ScheduleRow) => scope === true || scope === "all" || (scope === "own" && schedule.createdByTokenId === token.id);
const canRead = (token: TokenRow, schedule: ScheduleRow) => inRepositories(token, schedule.repository) && covers(token.permissions.read, token, schedule);

/**
 * The one authorization check. The operator may do anything. An API token needs one of the actions'
 * permissions; on a schedule it can't read, it gets the 404 a missing one would, so existence doesn't leak.
 */
function authorize(principal: Principal, actions: Action | Action[], schedule?: ScheduleRow, missing = "Schedule not found"): void {
  if (principal.kind === "operator") return;
  const { token } = principal;
  const wanted = [actions].flat();
  const scopes = wanted.map((a) => token.permissions[a]);
  const denied = new HttpError(403, { error: `This token needs the ${wanted.join(" or ")} permission` });
  if (scopes.every((s) => s === "none" || s === false)) throw denied;
  if (!schedule) return;
  if (!canRead(token, schedule)) throw new HttpError(404, { error: missing });
  if (!scopes.some((s) => covers(s, token, schedule))) throw denied;
}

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
    log.addSecret(config.databaseUrl);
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
    given.apple.find(a => a.appId === appId || a.repository.toLowerCase() === repository.toLowerCase());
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
  const webhookSecret = (await store.getWebhook())?.secret;
  if (webhookSecret) log.addSecret(webhookSecret);
  /** When each repository was last written to through Pipeline: a tag or a dispatch. */
  const writtenAt = new Map<string, number>();
  const github = new GitHubClient({
    ...config.github, timeoutMs: config.dispatchTimeoutMs, deadline, now, log,
    async onWrite(repository) {
      writtenAt.set(repository.toLowerCase(), now());
      // What GitHub did stands whether or not this can be noted, and its answer must reach whoever asked for it.
      try {
        await store.record([{ resource: WRITTEN, repository, by: store.copy }]);
        await markEverything(repository);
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
  });
  const heedLimits = async () => (await store.limits(now())).forEach((l) => github.block(l.installation, l.endsAt));
  await heedLimits();
  const scheduler = new Scheduler(store, github, now, log);
  const oidc = config.oidc && new Oidc(config.oidc, config.cookieSecure, now, log, store);
  const auth = new Auth(config.operatorToken, config.cookieSecure, now, store, config.sessionMs, oidc ? (...args) => oidc.recheck(...args) : undefined);
  if (config.oidc) log.addSecret(config.oidc.clientSecret);
  // Everything comes from this server, except profile pictures, which the identity provider serves.
  const CONTENT_SECURITY_POLICY = `default-src 'self'; img-src 'self'${oidc ? ` ${oidc.origin}` : ""}; frame-ancestors 'none'; form-action 'self'; base-uri 'none'`;
  const REPOSITORIES_UNAVAILABLE = "Could not load repositories from GitHub";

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

  /** A GitHub read for a route: a failure is a 502 naming why, except GitHub's 404 when the route names what is `missing`. */
  async function fromGitHub<T>(what: string, read: () => Promise<T>, missing?: string): Promise<T> {
    try {
      return await read();
    } catch (err) {
      if (err instanceof DatabaseUnavailable) throw err;
      if (missing && err instanceof GitHubError && err.status === 404) throw new HttpError(404, { error: missing });
      log.warn(`Loading ${what} failed`, { error: err });
      const refused = err instanceof GitHubError && err.retryAt === undefined && [401, 403, 404].includes(err.status ?? 0);
      throw new HttpError(502, { error: `Could not load ${what} from GitHub: ${(err as Error).message}`, ...(refused && { retryable: false }) });
    }
  }

  /** How long a start stands for a run GitHub has not listed yet. */
  const RELEASE_START_MS = 30_000;
  /** How long a start waits for the one before it in its repository, and how often it looks whether that is done. */
  const TURN_WAIT_MS = 30_000;
  const TURN_LOOK_MS = 100;

  /** An answer about a repository as it is saved. */
  type Answer = { checkedAt: string };
  type RunsAnswer = Answer & { repository: string; runs: ReturnType<typeof runView>[] };
  /** Reads of GitHub under way for each kind of answer and repository, which callers at the same moment share. */
  const reads = new Map<string, Promise<Answer>>();
  /** Reads that started before a change they may not show. */
  const overtaken = new WeakSet<Promise<Answer>>();
  const readKey = (kind: SavedKind, repository: string) => `${kind} ${repository.toLowerCase()}`;

  /** From here on, whoever wants an answer of this kind about the repository, or without them any answer, has GitHub asked anew. */
  function detach(kind?: SavedKind, repository?: string): void {
    for (const [key, read] of reads) {
      if (kind && repository && key !== readKey(kind, repository)) continue;
      overtaken.add(read);
      reads.delete(key);
    }
  }

  /** What is saved while it is current. Deliveries that are working say when it no longer is, so it then stands for longer. */
  const currentAnswer = async (kind: SavedKind, repository: string) => await store.currentAnswer(source, kind, repository, now(), (await webhooksWork()) ? WEBHOOK_ANSWER_MS : IDLE_ANSWER_MS) as Answer | null;

  /**
   * An answer about a repository. The saved one stands while it is current: read after the last change Pipeline heard
   * of, and young enough. Otherwise, or when asked for a `fresh` one, GitHub is read and what it says is saved.
   */
  async function answerAbout(kind: SavedKind, repository: string, fresh = false): Promise<Answer> {
    const key = readKey(kind, repository);
    if (!fresh) {
      // One that ends while the saved answer is asked for can be too late for that and gone from `reads`.
      const before = reads.get(key);
      const saved = await currentAnswer(kind, repository);
      if (saved) return saved;
      const reading = reads.get(key) ?? before;
      if (reading && !overtaken.has(reading)) return reading;
    }
    // The read is known from here on, so a change that comes even before it has its time overtakes it.
    const readAndSave = async (): Promise<Answer> => {
      const checkedAt = new Date(await store.readStart(kind, repository, now())).toISOString();
      const { active, settling, ...answer } = kind === "runs" ? await readRuns(repository, checkedAt) : await readRelease(repository, checkedAt);
      // Another copy's news of a change overtakes this read too, and may not have been heard yet.
      if (!store.alone) await publish();
      const started = now() - (writtenAt.get(repository.toLowerCase()) ?? -Infinity) < START_SHOWS_MS;
      await store.remember(source, kind, repository, answer, { active: active || started, outdated: settling || overtaken.has(read) });
      return answer;
    };
    const read = readAndSave();
    reads.set(key, read);
    const done = () => void (reads.get(key) === read && reads.delete(key));
    read.then(done, done);
    return read;
  }

  /** The answer a route gives about the repository its query names, to a caller with the permission for it. */
  async function answerFor(principal: Principal, kind: SavedKind, action: Action, url: URL): Promise<Answer> {
    authorize(principal, action);
    const fresh = asksFresh(url);
    const name = url.searchParams.get("repository")?.trim() ?? "";
    // A current answer was read a moment ago, so the App is installed there, and GitHub need not be asked that either.
    const saved = !fresh && (principal.kind === "operator" || inRepositories(principal.token, name)) ? await currentAnswer(kind, name) : null;
    return saved ?? answerAbout(kind, await repositoryFor(principal, action, url), fresh);
  }
  const asksFresh = (url: URL) => url.searchParams.get("fresh") === "1";

  async function readRuns(repository: string, checkedAt: string) {
    const runs = (await fromGitHub("workflow runs", () => github.listRuns(repository, { limit: RUNS_LIMIT }))).map((r) => runView(r, repository));
    return { repository, checkedAt, runs, active: runs.some((r) => r.active), settling: false };
  }

  /** The newest of several repositories' runs. The list is as old as the oldest of them. */
  function mergeRuns(lists: RunsAnswer[], limit = ALL_RUNS_LIMIT, unavailable: string[] = []) {
    const runs = lists.flatMap((l) => l.runs).sort((a, b) => (b.createdAt ?? "").localeCompare(a.createdAt ?? "") || b.id - a.id);
    const checkedAt = lists.map((l) => l.checkedAt).sort()[0] ?? new Date(now()).toISOString();
    return { repository: null, checkedAt, runs: runs.slice(0, limit), unavailable };
  }

  /** The newest runs across every repository this caller can reach. A repository GitHub would not answer for is named, not fatal. */
  async function allRuns(principal: Principal, limit: number, fresh: boolean) {
    const repositories = await reachableRepositories(principal);
    const lists = await Promise.all(repositories.map((r) => answerAbout("runs", r, fresh).catch((err) => {
      if (err instanceof DatabaseUnavailable) throw err;
      return null;
    })));
    const unavailable = repositories.filter((_, i) => lists[i] === null);
    if (repositories.length && unavailable.length === repositories.length) throw new HttpError(502, { error: "Could not load workflow runs from GitHub" });
    if (principal.kind === "operator" && !unavailable.length) await store.rememberAllRuns(source, repositories);
    return mergeRuns(lists.filter((l) => l !== null) as RunsAnswer[], limit, unavailable);
  }

  /** The run list the Runs page opens on, from what is saved: null when nothing is. */
  async function knownRuns(repository: string) {
    const lists = (await store.savedRuns(source, repository)) as RunsAnswer[];
    return !lists.length ? null : repository ? lists[0] : mergeRuns(lists);
  }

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
  const taggedAs = (repository: string, ref: TagRef) => fixed("tag", repository, ref.sha, () => fromGitHub("the release's date", () => github.tagged(repository, ref)));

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
  const deploymentRuns = async (repository: string, workflow: string, branch: string, environment: Environment) => (await fromGitHub("the deployment runs", () => github.listRuns(repository, { workflow, branch, limit: 100 }))).filter((r) => r.event === "workflow_run" || r.event === "workflow_dispatch" || (environment === "staging" && announced(r)));

  /** A run counts only when its deploying job succeeded: one without credentials skips that job and still ends "success". */
  async function didDeploy(repository: string, run: WorkflowRun, environment: Environment): Promise<boolean> {
    if (run.conclusion !== "success") return false;
    let finished = false;
    return fixed("deployment", repository, `${run.id}.${run.attempt}`, async () => {
      const jobs = await fromGitHub("the deployment's jobs", () => github.listJobs(repository, run.id));
      // GitHub's job list can trail the run, and a re-run's jobs take the place of these.
      finished = jobs.length > 0 && jobs.every((j) => j.status === "completed");
      return jobs.some((j) => j.name === DEPLOY_JOBS[environment] && j.conclusion === "success");
    }, () => finished);
  }

  /** The commit an environment runs: that of the successful run that finished last, which a re-run of an older one can be. */
  async function deployedCommit(repository: string, runs: WorkflowRun[], environment: Environment): Promise<string | null> {
    const succeeded = runs.filter((r) => r.conclusion === "success" && deployedRunSha(r, environment)).sort((a, b) => b.updatedAt - a.updatedAt);
    for (const run of succeeded.slice(0, DEPLOYED_LOOKBACK)) if (await didDeploy(repository, run, environment)) return deployedRunSha(run, environment);
    return null;
  }

  /**
   * An environment's newest run that was a deployment, or is going to be one. A run skipped as a whole, as staging's is
   * for a commit whose CI failed, never was. Vercel announces every deployment of every project of the repository, and
   * only a finished run whose job was not skipped tells that it was about staging.
   */
  async function latestDeployment(repository: string, runs: WorkflowRun[], environment: Environment) {
    for (const run of runs) {
      const sha = deployedRunSha(run, environment);
      if (!sha || run.conclusion === "skipped" || (announced(run) && run.status !== "completed")) continue;
      const deployed = await didDeploy(repository, run, environment);
      if (announced(run) && run.conclusion === "success" && !deployed) continue;
      return { run, sha, deployed };
    }
    return null;
  }

  /** Why CI keeps a commit from production: it needs a successful run on the default branch, as the promotion workflow checks too. Null when it has one. */
  async function ciBlock(repository: string, sha: string, branch: string) {
    // A pull request from a fork's own "main" runs on "main" as well.
    const runs = (await fromGitHub("the commit's CI", () => github.listRuns(repository, { workflow: WORKFLOWS.ci, branch, sha, limit: 100 }).catch((err) => {
      if (err instanceof GitHubError && err.status === 404) return []; // no such workflow
      throw err;
    }))).filter((r) => r.event !== "pull_request");
    if (runs.some((r) => r.conclusion === "success")) return null;
    const [ci, why] = runs.some((r) => r.status !== "completed") ? (["running", "its CI is still running"] as const) : runs.length ? (["failed", "its CI did not pass"] as const) : (["missing", "CI has not run on it"] as const);
    return { ci, reason: `${sha.slice(0, 7)} can't be promoted: ${why}` };
  }

  /** What runs where, for a repository with a staging or promotion workflow. */
  async function deploymentView(repository: string, state: Pick<ReleaseState, "stagingWorkflow" | "promoteWorkflow" | "defaultBranch">, runs: Record<Environment, WorkflowRun[]>) {
    const side = async (environment: Environment, workflow: string | null) => {
      const [sha, latest] = await Promise.all([deployedCommit(repository, runs[environment], environment), latestDeployment(repository, runs[environment], environment)]);
      return environmentView(workflow, sha, latest, repository);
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
    const tagged = latest ? taggedAs(repository, state.refs.get(latest)!) : null;
    const [comparison, runs, released, promotions, staging, production] = await Promise.all([
      Promise.resolve(tagged).then((t) => compareRelease(repository, state, latest, t && t.commit)),
      state.workflow
        ? releaseRuns(repository, state.workflow)
        : latest ? fromGitHub("the release's runs", () => github.listRuns(repository, { branch: latest, event: "push", limit: 10 })) : [],
      Promise.resolve(tagged).then((t) => t && madeAt(repository, latest!, t.at)),
      state.publicWorkflow ? releaseRuns(repository, state.publicWorkflow) : [],
      state.stagingWorkflow ? deploymentRuns(repository, state.stagingWorkflow, state.defaultBranch, "staging") : [],
      state.promoteWorkflow ? deploymentRuns(repository, state.promoteWorkflow, state.defaultBranch, "production") : [],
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
        available: (stable !== latest || Boolean(comparison.unreleased)) && processed?.headSha !== state.head.sha &&
          !runs.some((r) => r.status !== "completed") && !promotions.some((r) => r.status !== "completed"),
        run: builds[0] ? runView(builds[0], repository) : null,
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
        runs: [publicTag ? promotionView(currentPromotions, publicTag, repository) : null].filter((p) => p !== null),
      } : null,
      // What staging and production run, when the repository has a workflow for either.
      deployment: state.stagingWorkflow || state.promoteWorkflow ? await deploymentView(repository, state, { staging, production }) : null,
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

  /**
   * A release view as it is given out. The operator's automatic patch release is Pipeline's own setting, so it is
   * added here and never out of date: the days allowed without a release, and when the next is due. A repository with
   * no release yet has nothing to patch, so none is due.
   */
  async function withPatch(view: unknown) {
    const { repository, latest } = view as { repository: string; latest: { releasedAt: string | null } | null };
    const days = await store.patchAfterDays(repository);
    const released = latest?.releasedAt ?? null;
    return { ...(view as object), patch: days && { afterDays: days, dueAt: released === null ? null : new Date(Date.parse(released) + days * DAY).toISOString() } };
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
    const [existing, state] = await Promise.all([
      fromGitHub("the tag", () => github.taggedCommit(repository, tag)),
      fromGitHub("the repository's releases", () => github.releaseState(repository)),
    ]);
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
        const last = await taggedAs(repository, state.refs.get(latest)!);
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
      const next = (await store.leads()) && (await store.claimPatchCheck(now() - PATCH_CHECK_MS, now()));
      if (!next) return;
      const { repository, days } = next;
      try {
        const state = await github.releaseState(repository);
        const latest = latestRelease(state.tags);
        if (!latest) continue;
        const made = await madeAt(repository, latest, (await taggedAs(repository, state.refs.get(latest)!)).at);
        if (made !== null && now() - made < days * DAY) continue;
        // ponytail: a tag-last release of another version still running is not waited for; its tag makes this patch's preflight refuse it, and the next check cuts after it.
        const tag = nextReleases(latest).patch;
        // Lost meanwhile, it is left for the next day's check, as after a stop.
        if (!(await store.leads())) return;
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
    if (!(await store.listReleaseRepositories()).some((r) => r.toLowerCase() === repository.toLowerCase())) throw new HttpError(404, { error: `${repository} is not on the Releases page` });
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
    const staged = environment === "production" && state.stagingWorkflow ? await deploymentRuns(repository, state.stagingWorkflow, state.defaultBranch, "staging") : [];
    const sha = asked ?? (environment === "staging" ? state.head.sha : await deployedCommit(repository, staged, "staging"));
    if (!sha) throw new HttpError(409, { error: `Staging has not deployed any commit of ${repository}` });
    const short = sha.slice(0, 7);
    if (!(await fromGitHub("the commit", () => github.isAncestor(repository, sha, state.head.sha)))) {
      const error = `${short} is not a commit on ${state.defaultBranch}`;
      throw new HttpError(422, { error, fields: { sha: error } });
    }
    if (environment === "production") {
      const onStaging = await Promise.all(staged.filter((r) => deployedRunSha(r, "staging") === sha).map((r) => didDeploy(repository, r, "staging")));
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
    for (const giveUpAt = now() + TURN_WAIT_MS; !(await store.takeTurn(id, repository, now())); await Bun.sleep(TURN_LOOK_MS)) {
      if (now() >= giveUpAt) throw lost();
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
      if (v.ok && interval && runsCloserThan(parseCron(v.value.cron), v.value.timezone, now(), interval * MINUTE)) {
        return { ok: false, errors: { cron: `This token's schedules must run at least ${count(interval, "minute")} apart` } };
      }
      return v;
    }, { action, error: "Invalid schedule" });
    return value;
  }

  /** A token's create: its name finds a schedule from an earlier try, so a retry can't leave a duplicate. */
  function createForToken(token: TokenRow, fields: ScheduleFields): Promise<Response> {
    return store.locked(async () => {
      const existing = await store.tokenScheduleNamed(token.id, fields.name);
      if (existing) {
        if (Bun.deepEquals(fieldsOf(existing), fields)) return json({ schedule: await scheduleView(store, existing) });
        throw new HttpError(409, { error: `This token already has a different schedule named ${fields.name}`, scheduleId: existing.id });
      }
      const { maxSchedules } = token.limits;
      if (maxSchedules && (await store.countTokenSchedules(token.id)) >= maxSchedules) {
        throw new HttpError(409, { error: `This token may create at most ${count(maxSchedules, "schedule")}` });
      }
      return json({ schedule: await scheduleView(store, await scheduleOr404(await scheduler.create(fields, token.id))) }, 201);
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
  /** Whether this copy was told to stop and is waiting for requests to go elsewhere. */
  let leaving = false;
  /** This version as it stands in the address of its files. */
  const ownVersion = encodeURIComponent(config.version);
  const versioned = `/v/${ownVersion}`;
  const BRAND_ICON = `<img class="brand-icon" src="${versioned}/favicon.png" width="24" height="24" alt="" />`;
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
      await publish().catch((err) => log.error("Reading the change log failed", { error: err }));
      try {
        // A copy that can't renew does no background work, and still dispatches what is due.
        const leads = await renew().catch((err) => {
          log.error("Renewing this copy failed", { error: err });
          return false;
        });
        if (leads && queryRelay && notifier && !monitoring) {
          monitoring = notifier.monitor(store, queryRelay, now)
            .catch(() => log.warn("Relay monitoring failed"))
            .finally(() => { monitoring = undefined; });
        }
        await Promise.all([pass(leads), leads && catchUp()]);
        if (leads) await rereadMarked();
        if (leads && config.apple.length) {
          await observeApple(store, config, send, now, deadline);
          await publish();
          await deliverCleanups(store, config, send, now, deadline);
        }
        await saveUsage();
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
      await store.addUsage(rows, now() - USAGE_HOURS * HOUR);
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
      await publish();
    }
    if (maintenance || !leads) return;
    try {
      maintenance = scheduler.maintain().then(() => github.countAs("patch", patchStale));
      await maintenance;
    } catch (err) {
      log.error("Scheduler maintenance failed", { error: err });
    } finally {
      maintenance = undefined;
      await publish();
    }
  }

  /** Ends once the ticks under way have, and what deliveries made out of date is read again. */
  async function drain(): Promise<void> {
    if (leaving) await relay?.drained;
    await Promise.allSettled(ticks);
    await monitoring;
    for (const key of settling.keys()) settled(key);
    await checking;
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

  const readableSchedules = async (principal: Principal) => {
    const all = await store.listSchedules();
    return principal.kind === "token" ? all.filter((s) => canRead(principal.token, s)) : all;
  };
  const schedulesView = async (rows?: ScheduleRow[]) => scheduleViews(store, rows ?? (await store.listSchedules()));
  /**
   * Dispatch history, newest first, of the given schedules (all of them when undefined), narrowed to a repository
   * and to how the dispatch turned out. An outcome is not a stored column, so that filter looks through the newest
   * `HISTORY_SCAN` dispatches.
   */
  async function historyView(scheduleIds?: number[], limit = HISTORY_LIMIT, filter: { repository?: string; outcome?: Outcome } = {}) {
    const { repository, outcome } = filter;
    if (repository) {
      const inRepository = (await store.listSchedules()).filter((s) => s.repository.toLowerCase() === repository.toLowerCase()).map((s) => s.id);
      scheduleIds = scheduleIds ? scheduleIds.filter((i) => inRepository.includes(i)) : inRepository;
    }
    const views = await occurrenceViews(store, await store.listOccurrences({ scheduleIds, limit: outcome ? HISTORY_SCAN : limit }));
    return outcome ? views.filter((o) => o.outcome === outcome).slice(0, limit) : views;
  }

  /** The filters a history request carries: `schedule` on the page, `scheduleId` in the API, and `repository` and `outcome` in both. */
  async function historyFilter(params: URLSearchParams, scheduleKey: "schedule" | "scheduleId") {
    const scheduleId = Number(params.get(scheduleKey));
    const outcome = params.get("outcome");
    return {
      scheduleId: Number.isSafeInteger(scheduleId) && scheduleId > 0 && (await store.getSchedule(scheduleId)) ? scheduleId : null,
      repository: params.get("repository")?.trim() || undefined,
      outcome: OUTCOMES.find((o) => o === outcome),
    };
  }

  async function releasesView(url: URL) {
    const { repositories, known } = await store.releasePage(source);
    // A flag link may name a repository that was never pinned on Releases. Do not add it as a side effect.
    const target = url.searchParams.get("repository");
    const linked = target && !repositories.includes(target) && await store.flagRevision(target) ? target : null;
    return { repositories, linked, known: Object.fromEntries(await Promise.all(Object.entries(known).map(async ([r, view]) => [r, await withPatch(view)]))) };
  }

  /** The signed-in pages in navigation order. `data` is what the page shows, so its first paint needs no request. */
  const PAGES: Record<string, { name: string; label: string; icon: string; /** SF Symbol projected onto the native Duo rail. */ symbol: string; /** Listed under Settings, not in the sidebar. */ settings?: true; data(url: URL): Promise<object> }> = {
    "/": { name: "schedules", label: "Schedules", icon: "calendar-sync", symbol: "calendar", data: async () => ({ schedules: await schedulesView() }) },
    "/history": {
      name: "history",
      label: "History",
      icon: "history",
      symbol: "clock.arrow.circlepath",
      async data(url) {
        const { scheduleId, ...filter } = await historyFilter(url.searchParams, "schedule");
        return { schedules: await schedulesView(), occurrences: await historyView(scheduleId === null ? undefined : [scheduleId], HISTORY_LIMIT, filter) };
      },
    },
    "/runs": { name: "runs", label: "Runs", icon: "activity", symbol: "play.circle", data: async (url) => ({ known: await knownRuns(url.searchParams.get("repository")?.trim() ?? "") }) },
    "/releases": { name: "releases", label: "Releases", icon: "tag", symbol: "tag", data: releasesView },
    "/feature-flags": { name: "feature-flags", label: "Feature Flags", icon: "flag", symbol: "flag", data: async () => ({ repositories: await flagRepositories(), states: FLAG_STATES }) },
    "/tokens": { name: "tokens", label: "Tokens", icon: "key-round", symbol: "gearshape", settings: true, data: async () => ({ tokens: (await store.listTokens()).map(tokenView) }) },
    "/webhook": { name: "webhook", label: "Webhook", icon: "webhook", symbol: "gearshape", settings: true, data: async () => ({ webhook: await webhook(), path: WEBHOOK_PATH, relay: !!queryRelay }) },
    "/connections": { name: "connections", label: "Connections", icon: "link", symbol: "gearshape", settings: true, data: async () => ({ connections: await connectionsView() }) },
  };

  const SETTINGS_PAGES = () => Object.entries(PAGES).filter(([, p]) => p.settings);

  /** The settings pages as tabs, at the top of each of them. */
  const subnav = (current: string) =>
    `<nav class="subnav" aria-label="Settings">${SETTINGS_PAGES().map(([path, { label }]) => `<a href="${path}"${path === current ? ' aria-current="page"' : ""}>${label}</a>`).join("")}<span class="subnav-session">${VERSION}${SIGN_OUT}</span></nav>`;

  /** The running version, linked to its release notes once it is a release. */
  const VERSION = RELEASE.test(config.version) ? `<a href="https://github.com/MaudeCode/pipeline/releases/tag/v${config.version}">v${config.version}</a>` : `v${escapeHtml(config.version)}`;
  /** Signing out: in the sidebar, and where the navigation is a tab bar, at the end of the Settings tabs. */
  const SIGN_OUT = `<form method="post" action="/logout"><button type="submit" class="icon quiet" aria-label="Sign out" title="Sign out"><svg aria-hidden="true"><use href="#i-log-out"></use></svg></button></form>`;

  /** Folds the sidebar to a rail and back. `reveal.js` owns the state and names the button; both icons are here and the stylesheet shows the one that applies. */
  const SIDE_TOGGLE = `<button type="button" id="side-toggle" class="icon quiet" aria-label="Collapse sidebar" title="Collapse sidebar" aria-expanded="true"><svg class="when-full" aria-hidden="true"><use href="#i-panel-left-close"></use></svg><svg class="when-rail" aria-hidden="true"><use href="#i-panel-left-open"></use></svg></button>`;

  async function reviewBadge() {
    const reviewCount = await store.countAttemptsNeedingReview();
    return { reviewCount, reviewTitle: `${reviewCount} waiting for review` };
  }

  /** The sidebar of every signed-in page. */
  async function header(current: string, session: ReturnType<typeof sessionView>): Promise<string> {
    // A picture comes from the provider; without one, a person's initials, and for the operator token a figure.
    const avatar = session.picture
      ? `<img src="${escapeHtml(session.picture)}" alt="" data-initials="${escapeHtml(initials(session.name))}" />`
      : session.method === "oidc"
        ? escapeHtml(initials(session.name))
        : `<svg aria-hidden="true"><use href="#i-user"></use></svg>`;
    // What is waiting for a person is counted on the page that deals with it.
    const { reviewCount, reviewTitle } = await reviewBadge();
    // The settings pages are one entry, Settings, which opens the first of them and is current on each.
    const settingsPages = SETTINGS_PAGES();
    const settings = settingsPages[0]![0];
    const settingsPaths = settingsPages.map(([path]) => path).join(" ");
    const entries = Object.entries(PAGES).flatMap(([path, p]): [string, string, string, string, boolean, boolean][] =>
      !p.settings
        ? [[path, p.label, p.icon, p.symbol, path === current, false]]
        : path === settings
          ? [[path, "Settings", "settings", p.symbol, Boolean(PAGES[current]?.settings), true]]
          : [],
    );
    const links = entries.map(
      // The name is on the link itself, so it survives the narrow widths where the stylesheet hides the label.
      ([path, label, icon, symbol, isCurrent, isSettings]) => `<a href="${path}" aria-label="${label}" title="${label}" data-symbol="${symbol}"${isSettings ? ` data-settings-root="${settingsPaths}"` : ""}${isCurrent ? ' aria-current="page"' : ""}><svg aria-hidden="true"><use href="#i-${icon}"></use></svg><span>${path === "/feature-flags" ? "Flags" : label}</span>${path === "/history" && reviewCount ? `<b class="nav-count" title="${reviewTitle}">${reviewCount}</b>` : ""}</a>`,
    );
    return `<aside class="side"><a class="brand" href="/">${BRAND_ICON}<h1>${TITLE}</h1></a><nav aria-label="Pages">${links.join("")}</nav><div class="session" title="${escapeHtml(session.label)}"><span class="avatar">${avatar}</span><span class="who"><b>${escapeHtml(session.name)}</b><span>${escapeHtml(session.detail)}</span></span>${SIGN_OUT}<span id="version">${VERSION}</span>${SIDE_TOGGLE}</div></aside>`;
  }

  // Only scoped operator streams receive record identifiers. Public feeds get a refresh signal alone.
  type Stream = { tokenId: number | null; change(scoped: string, changes: Change[] | null): void; end(): void };
  const streams = new Set<Stream>();
  // Bounded across all public names. Removing a stream also forgets its peer.
  const publicPeers = new Map<Stream, string>();
  /** Whether the server is stopping, so a stream still being let in ends too. */
  let ended = false;
  /** The change log's entry open pages were last told up to. The log outlives this process, and so does what this says. */
  let published = await store.revision();
  const revision = () => `${store.database}:${published}`;
  /** The entry of this database's log a revision names, or null for another's. */
  const entryOf = (revision: string | null) => {
    const [database, entry] = revision?.split(":") ?? [];
    return database === store.database && Number.isSafeInteger(Number(entry)) ? Number(entry) : null;
  };

  /** Telling pages and letting one in take turns, so a page hears of each change once: in what it is let in with, or after. */
  let telling: Promise<unknown> = Promise.resolve();
  function inStep<T>(work: () => Promise<T>): Promise<T> {
    const turn = telling.then(work);
    telling = turn.catch(() => {});
    return turn;
  }

  /**
   * Act on what another copy logged for the others, as if it had happened here. What GitHub was asked about its
   * repository can be out of date, and so is the saved answer it names.
   */
  async function hear({ resource, repository, by }: Change): Promise<void> {
    if (!by || by === store.copy) return;
    if (resource === "limits") await heedLimits();
    if (resource === "installed") github.invalidateInstalled();
    if (resource === "connections") await applyConnections();
    if (!repository) return;
    github.invalidateReads(repository);
    if (resource === WRITTEN) writtenAt.set(repository.toLowerCase(), now());
    const kind = SAVED_KINDS.find((k) => k === resource);
    if (kind) detach(kind, repository);
  }

  /** The log no longer has all that happened, so anything may have. */
  async function missedAll(): Promise<void> {
    github.invalidateReads();
    github.invalidateInstalled();
    await applyConnections();
    detach();
    await heedLimits();
    endTokenStreams();
  }

  /** What of the log pages are told. */
  const forPages = (changes: Change[] | null) => changes && changes.filter((c) => !c.by);

  /**
   * Hear what was logged since this was last done, by any copy, and tell open pages of it. `extra` goes in the log
   * first. With `upTo`, only if that entry has not been heard yet.
   */
  async function publish(extra: Change[] = [], upTo = Infinity): Promise<void> {
    await store.record(extra);
    await inStep(async () => {
      if (published >= upTo) return;
      const newest = await store.revision();
      if (newest === published) return;
      const logged = await store.changesBetween(published, newest);
      if (!logged) await missedAll();
      for (const change of logged ?? []) {
        await hear(change);
        if (change.resource === "tokens" && change.id !== undefined) endTokenStreams(change.id);
      }
      const changes = forPages(logged);
      const review = !changes || changes.some((c) => c.resource === "attempts" || c.resource === "schedules") ? await reviewBadge() : null;
      const webhooks = await webhooksWork();
      const previous = revision();
      published = newest;
      // Without `changes`, the log no longer had them all, and a page reads everything.
      const scoped = JSON.stringify({ previous, revision: revision(), ...(changes && { changes }), webhooks, ...review });
      for (const stream of streams) stream.change(scoped, changes);
    });
  }

  /** The App was added to repositories or left some, so the run list across all of them covers others than it did. */
  async function installedChanged(): Promise<void> {
    github.invalidateInstalled();
    await store.record([{ resource: "runs" }, { resource: "installed", by: store.copy }]);
  }

  /** A stream outlives the request that authorized it, so changing a token, or any, ends its streams; a client that reconnects is judged anew. */
  function endTokenStreams(tokenId?: number): void {
    for (const s of streams) if (s.tokenId !== null && (tokenId === undefined || s.tokenId === tokenId)) s.end();
  }

  async function events(req: Request, principal: Principal | { kind: "changelog"; repository: string; peer: string }): Promise<Response> {
    const url = new URL(req.url);
    const scoped = principal.kind === "operator" && url.searchParams.get("scoped") === "1";
    // A browser that reconnects by itself sends the last `id` it got, with the address it first asked for.
    const since = entryOf(req.headers.get("last-event-id") ?? url.searchParams.get("since"));
    let end: (() => void) | undefined;
    const open = async () => {
      if (principal.kind === "changelog") {
        let fromPeer = 0;
        for (const peer of publicPeers.values()) if (peer === principal.peer) fromPeer++;
        if (publicPeers.size >= PUBLIC_STREAMS || fromPeer >= PUBLIC_STREAMS_PER_PEER) return null;
      }
      const changes = forPages(scoped && since !== null ? await store.changesBetween(since, published) : null);
      const sync = scoped && { revision: revision(), ...(changes && { changes }), webhooks: await webhooksWork(), ...(await reviewBadge()) };
      return new ReadableStream<Uint8Array>({
        start(controller) {
          const send = (text: string) => {
            try {
              controller.enqueue(encoder.encode(text));
            } catch {
              stream.end();
            }
          };
          const event = (name: string, data: unknown) => `event: ${name}\n${scoped ? `id: ${revision()}\n` : ""}data: ${data}\n\n`;
          const refresh = event("refresh", "{}");
          let heartbeat: ReturnType<typeof setInterval> | undefined;
          let expiry: ReturnType<typeof setTimeout> | undefined;
          const stream: Stream = {
            tokenId: principal.kind === "token" ? principal.token.id : null,
            change: (data, changes) => {
              if (principal.kind === "changelog") {
                if (!changes || changes.some(c => c.resource === "changelog" && c.repository === principal.repository)) send(refresh);
              } else if (scoped || !changes || changes.length) send(event("change", scoped ? data : published));
            },
            end: () => {
              if (!streams.delete(stream)) return;
              publicPeers.delete(stream);
              clearInterval(heartbeat);
              clearTimeout(expiry);
              req.signal.removeEventListener("abort", stream.end);
              try {
                controller.close();
              } catch {
                // Already closed by the client.
              }
            },
          };
          end = stream.end;
          streams.add(stream);
          if (principal.kind === "changelog") {
            publicPeers.set(stream, principal.peer);
            expiry = setTimeout(stream.end, PUBLIC_STREAM_LIFETIME_MS);
          }
          heartbeat = setInterval(() => send(": ping\n\n"), HEARTBEAT_MS);
          req.signal.addEventListener("abort", stream.end);
          send("retry: 3000\n\n" + (principal.kind === "changelog" ? refresh : sync ? event("sync", JSON.stringify(sync)) : ""));
          if (ended || req.signal.aborted) stream.end();
        },
        cancel: () => end?.(),
      });
    };
    try {
      // A public stream starts with an unconditional refresh. Admit it synchronously
      // so even refused connections never queue behind a change-log read.
      const body = await (principal.kind === "changelog" ? open() : inStep(open));
      if (!body) return json({ error: "Too many connections" }, 429, { "Cache-Control": "no-store", "Retry-After": "30" });
      // A token changed after it was judged and before its stream was there to end is judged again.
      if (principal.kind === "token") {
        const again = await auth.authenticate(req);
        if (!again) throw new HttpError(401, { error: "Authentication required" });
        authorize(again, "read");
      }
      return new Response(body, { headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-store" } });
    } catch (err) {
      end?.();
      throw err;
    }
  }

  // Deliveries are hints. One worker acts on them: it checks linked runs, keeping at most one follow-up per run, and
  // then reads the saved answers again, one repository at a time. A burst of runs larger than the queue falls back to
  // the normal poll. Marks are stored, so a repository this process never gets to is found by a later tick. A copy that
  // does not do the background work leaves the marked answers to the one that does, and tells pages, which ask for them.
  const pendingRuns = new Map<number, string>();
  /** A repository whose saved answers are to be read again, and what pages are told of then: the changes, each once, and `seen` as in `Change`. */
  type Reread = { repository: string; changes: Map<string, Change>; seen?: string };
  /** `mark` is the newest change's own. */
  type Settling = Reread & { since: number; timer?: ReturnType<typeof setTimeout>; mark?: object };
  /** Repositories still being heard of, each until it goes quiet. */
  const settling = new Map<string, Settling>();
  /** Repositories whose turn it is. */
  const due = new Map<string, Reread>();
  /** Repositories whose last re-read failed, and when a tick may try again: at once after one failure, then each minute. */
  const failing = new Map<string, number>();
  let checking: Promise<void> | undefined;
  const work = () => void (checking ??= Promise.resolve().then(() => github.countAs("webhook", checkDeliveries)));

  async function queueRun(repository: string, runId: number): Promise<void> {
    if (pendingRuns.size >= 100 || pendingRuns.has(runId) || !((await store.openRun(repository, runId)) ?? (await store.openDeployment(repository, runId)))) return;
    pendingRuns.set(runId, repository);
    work();
  }

  /** Detach older reads and persist the marks that survive a restart. */
  async function markChanged(repository: string, changes: Change[]) {
    const kinds = SAVED_KINDS.filter((kind) => changes.some((c) => c.resource === kind));
    for (const kind of kinds) detach(kind, repository);
    await store.markSaved(source, kinds, repository, now());
  }

  /** Start the local reread only when the durable marks have committed. */
  function scheduleReread(repository: string, changes: Change[]): (seen: string) => void {
    const key = repository.toLowerCase();
    const entry: Settling = settling.get(key) ?? { repository, changes: new Map(), since: performance.now() };
    settling.set(key, entry);
    for (const change of changes) entry.changes.set(JSON.stringify(change), change);
    entry.seen = undefined;
    const mark = (entry.mark = {});
    clearTimeout(entry.timer);
    entry.timer = setTimeout(() => settled(key), Math.max(0, Math.min(SETTLE_MS, entry.since + SETTLE_LIMIT_MS - performance.now())));
    // Another change that came before then is not in what this one's revision shows.
    return (seen) => void (entry.mark === mark && (entry.seen = seen));
  }

  /** Anything may have changed in a repository. */
  async function markEverything(repository: string): Promise<void> {
    const changes = SAVED_KINDS.map((resource) => ({ resource, repository }));
    await markChanged(repository, changes);
    scheduleReread(repository, changes);
  }

  /** A repository went quiet, or was heard of for long enough. */
  function settled(key: string): void {
    const { timer, repository, changes, seen } = settling.get(key)!;
    clearTimeout(timer);
    settling.delete(key);
    due.set(key, { repository, changes: new Map([...(due.get(key)?.changes ?? []), ...changes]), seen });
    work();
  }

  /** Queue what is still marked: by a process that stopped, or after a re-read that failed. */
  async function rereadMarked(): Promise<void> {
    for (const { repository } of await store.markedAnswers(source)) {
      const key = repository.toLowerCase();
      if (settling.has(key) || due.has(key) || now() < (failing.get(key) ?? 0) || github.limited(repository)) continue;
      due.set(key, { repository, changes: new Map() });
    }
    if (due.size) work();
  }

  async function checkDeliveries(): Promise<void> {
    try {
      while (pendingRuns.size || due.size) {
        await checkPendingRuns();
        const [key, next] = due.entries().next().value ?? [];
        if (!key || !next) continue;
        due.delete(key);
        await reread(key, next);
      }
    } catch (err) {
      log.error("Acting on deliveries failed", { error: err });
    } finally {
      pendingRuns.clear();
      due.clear();
      checking = undefined;
    }
  }

  async function checkPendingRuns(): Promise<void> {
    for (const [id, repository] of pendingRuns) {
      pendingRuns.delete(id);
      const attempt = await store.openRun(repository, id);
      const deployment = attempt ? null : await store.openDeployment(repository, id);
      if (!attempt && !deployment) continue;
      await (attempt ? scheduler.checkRun(attempt) : scheduler.checkDeployment(deployment!));
      await publish();
    }
  }

  /**
   * Read a repository's marked answers again, then tell open pages there is something new to read. Another caller may
   * have read some of them since; pages are told all the same. One that fails stays marked, for a later tick to read and tell of.
   */
  async function reread(key: string, { repository, changes, seen }: Reread): Promise<void> {
    const leads = await store.leads();
    if (leads && github.limited(repository)) return;
    // One the App has left can't be read, and its mark would have it tried for good.
    if (leads && (await github.canonicalRepository(repository).catch(() => repository)) === null) return store.unmark(repository);
    const marked = leads ? (await store.markedAnswers(source)).filter((m) => m.repository.toLowerCase() === key) : [];
    const results = await Promise.allSettled(marked.map((m) => answerAbout(m.kind, m.repository)));
    const failed = marked.filter((_, i) => results[i]!.status === "rejected").map((m): string => m.kind);
    if (failed.length) failing.set(key, failing.has(key) ? now() + MINUTE : now());
    else failing.delete(key);
    const told = [...changes.values()];
    // One marked by an earlier change, which could not be read then, is news too.
    for (const { kind } of marked) if (!told.some((c) => c.resource === kind)) told.push({ resource: kind, repository });
    const readable = told.filter((c) => !failed.includes(c.resource));
    if (readable.length) await publish(readable.map((c) => ({ ...c, ...(seen && { seen }) })));
  }

  const webhook = async () => webhookView(await store.getWebhook());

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
        const project = !fixed ? tickets?.[app.repository.toLowerCase()] :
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
        const { [app.repository.toLowerCase()]: _, ...tickets } = saved.tickets ?? {};
        return { ...saved, tickets: project ? { ...tickets, [app.repository.toLowerCase()]: project } : tickets };
      };
    }
    await connect(change);
    await publish();
  }

  async function connect(change: (saved: Connections) => Connections) {
    await store.locked(async () => store.setConnections(seal(change(await readConnections() ?? {}), config.operatorToken)));
    await applyConnections();
  }
  /** Whether deliveries can be relied on to tell of every change, so GitHub need not be asked as often. */
  const webhooksWork = async () => webhookWorks(await store.getWebhook());

  /** The events the App sends, as GitHub says now. */
  async function readEvents() {
    const view = webhookEventsView(await github.appEvents());
    await store.recordEveryEvent(view.events.every((e) => e.late === null));
    return view;
  }

  let catching: Promise<void> | undefined;

  /**
   * GitHub sends a delivery once, so one that failed, as each does while Pipeline restarts, is found in GitHub's list
   * of them: when a copy takes on the background work, and then every `DELIVERIES_EVERY_MS` while the webhook is on.
   */
  async function catchUp(): Promise<void> {
    const hook = await store.getWebhook();
    const due = hook && (!hook.caughtUp || !hook.catchUp || Math.abs(now() - hook.catchUp.at) >= DELIVERIES_EVERY_MS);
    // What it finds can be about any repository, so it waits while any is limited.
    if (!due || catching || github.limited()) return;
    try {
      await (catching = github.countAs("webhook", () => findMissed(hook)));
    } catch (err) {
      log.error("Catching up on webhook deliveries failed", { error: err });
    } finally {
      catching = undefined;
      await publish();
    }
  }

  /**
   * Have what the deliveries failed since the last look were about read again. When they can't all be known, that is
   * every repository, once: a list that still can't be read a look later says nothing new.
   */
  async function findMissed({ secret, catchUp: last }: WebhookRow): Promise<void> {
    const found: CatchUp = { at: now(), copy: store.copy, error: null, failed: 0, everything: null, seen: last?.seen ?? null, reachedAt: last?.reachedAt ?? null };
    let missed: string[] | null = null;
    try {
      const { deliveries, newest, reached } = await github.deliveriesSince(found.seen, found.reachedAt === null ? 1 : DELIVERY_PAGES);
      await readEvents();
      const failed = deliveries.filter((d) => !d.received);
      // Read to its end, the list holds all there was since a look no older than what GitHub keeps.
      const gap = reached === "limit" || (reached === "end" && found.at - (found.reachedAt ?? 0) >= DELIVERIES_KEPT_MS);
      if (gap || failed.some((d) => madeStale(d.event, null, null, null).length)) {
        await installedChanged();
        await publish();
      }
      const about = await Promise.all([...new Set(failed.flatMap((d) => d.repositoryId ?? []))].map((id) => github.repositoryById(id)));
      const known = about.filter((r) => r !== null);
      found.failed = failed.length;
      found.everything = found.reachedAt === null ? "first" : gap ? "gap" : known.length < about.length ? "unknown" : null;
      if (!found.everything) missed = known;
      Object.assign(found, { seen: newest, reachedAt: found.at });
    } catch (err) {
      found.error = (err as Error).message;
      log.warn("Catching up on webhook deliveries failed", { error: err });
      if (last?.error) missed = [];
    }
    // Turned off or given a new secret meanwhile, it is a webhook this says nothing of. After a pause another copy may have looked.
    if ((await store.getWebhook())?.secret !== secret || !(await store.leads())) return;
    for (const repository of missed ?? (await store.knownRepositories(source))) await markEverything(repository);
    await store.recordCatchUp(secret, found);
    if (found.failed) log.info("Found failed webhook deliveries", { failed: found.failed, repositories: missed });
  }

  /** Check the exact bytes before decoding any field, including on a replay. */
  async function signedBody(req: Request, secrets: string[], apple: boolean, expectedId?: string) {
    const limit = webhookLimit(apple);
    if (Number(req.headers.get("content-length")) > limit) throw new HttpError(413, { error: "Payload too large" });
    const body = Buffer.from(await req.arrayBuffer());
    if (body.length > limit) throw new HttpError(413, { error: "Payload too large" });
    const given = Buffer.from(req.headers.get(apple ? "x-apple-signature" : "x-hub-signature-256") ?? "");
    const valid = secrets.some(secret => {
      const mac = createHmac("sha256", secret).update(body).digest("hex");
      const expected = Buffer.from((apple ? "hmacsha256=" : "sha256=") + mac);
      return given.length === expected.length && timingSafeEqual(given, expected);
    });
    if (!valid) {
      log.warn("Webhook delivery rejected", { reason: "signature" });
      throw new HttpError(401, { error: "Invalid signature" });
    }
    const digest = createHash("sha256").update(body).digest("hex");
    const identity = apple ? digest : req.headers.get("x-github-delivery");
    const id = identity && createHash("sha256").update(new URL(req.url).pathname + "\0" + identity).digest("hex");
    if (expectedId !== undefined && id !== expectedId) throw new HttpError(400, { error: "Wrong delivery identity" });
    let payload;
    try {
      payload = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));
    } catch {
      throw new HttpError(400, { error: apple ? "Invalid Apple event" : "Payload is not JSON; set the webhook's content type to application/json" });
    }
    return { payload, digest, id };
  }

  /** Both transports use the same receipt. Never commit it separately from the work it covers. */
  async function acceptDelivery({ id, digest }: { id: string | null; digest: string }, apply: () => Promise<void>) {
    return store.locked(async () => {
      // Legacy direct callers without a GitHub delivery ID can still send distinct, identical events.
      if (id) {
        const state = await store.receiveWebhook(id, digest);
        if (state === "conflict") throw new HttpError(409, { error: "Delivery body changed" });
        if (state === "duplicate") return false;
      }
      await apply();
      return true;
    });
  }

  async function appleDelivery(req: Request, appId: string, expectedId?: string) {
    // A signing change may have committed before this copy heard its notification.
    const fixed = given.apple.find(a => a.appId === appId);
    if (!fixed && !trustedApps.some(a => a.appId === appId && !serverApp(a))) return json({ error: "Unknown app" }, 404);
    const saved = fixed ? null : await store.getConnections();
    const app = fixed ?? (saved && connectedApps(unseal(saved, config.operatorToken) ?? {}, trustedApps)
      .find(a => a.appId === appId));
    if (!app || !app.webhookSecrets.length) return json({ error: "Unknown app" }, 404);
    const signed = await signedBody(req, app.webhookSecrets, true, expectedId);
    const wake = madeStale({ apple: signed.payload?.data }, app.repository).length > 0;
    const fresh = await acceptDelivery(signed, async () => {
      if (!fixed && await store.getConnections() !== saved) throw new HttpError(409, { error: "Connections changed, retry" });
      if (wake) await store.wakeApple(app, signed.digest);
    });
    if (fresh && wake) await publish();
    return new Response(null, { status: wake ? 202 : 204 });
  }

  async function delivery(req: Request, expectedId?: string): Promise<Response> {
    const hook = await store.getWebhook();
    if (!hook) return json({ error: "The webhook is not set up" }, 404);
    const signed = await signedBody(req, [hook.secret], false, expectedId);
    const payload: Delivery = signed.payload;
    const name = payload?.repository?.full_name;
    const repository = typeof name === "string" ? name : null;
    const event = req.headers.get("x-github-event") ?? "unknown";
    let changes: Change[] = [];
    const fresh = await acceptDelivery(signed, async () => {
      if ((await store.getWebhook())?.secret !== hook.secret) throw new HttpError(401, { error: "Invalid signature" });
      changes = madeStale(event, repository, payload, repository ? ((await store.savedRelease(source, repository)) as SavedRelease | null) : null);
      if (repository) {
        github.invalidateReads(repository);
        if (changes.length) await markChanged(repository, changes);
      }
      await store.recordDelivery(event, repository, now());
      if (changes.some(c => c.resource === "installed")) await installedChanged();
    });
    if (fresh) {
      const seen = repository && changes.length ? scheduleReread(repository, changes) : undefined;
      const run = changes.find(c => c.id)?.id;
      if (repository && run) await queueRun(repository, run);
      await publish();
      seen?.(revision());
    }
    return new Response(null, { status: 204 });
  }

  function receive(req: Request, path: string, expectedId?: string) {
    return path === WEBHOOK_PATH ? github.countAs("webhook", () => delivery(req, expectedId))
      : appleDelivery(req, path.slice(APPLE_PATH.length), expectedId);
  }

  async function occurrenceResponse(occurrenceId: number, status = 200): Promise<Response> {
    const o = await store.getOccurrence(occurrenceId);
    if (!o) throw new HttpError(404, { error: "Occurrence not found" });
    return json({ occurrence: (await occurrenceViews(store, [o]))[0] }, status);
  }

  const authenticateWorkflow = workflowAuth(config.builds, send, now);
  const buildApp = (repository: string) => config.builds?.apps.find(a => a.repository.toLowerCase() === repository.toLowerCase());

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

  async function releaseBuild(repository: string, state: Pick<ReleaseState, "head" | "workflow" | "defaultBranch"> & { buildIntent?: boolean }, sha: string, variant: BuildRun["variant"] = "distribution") {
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

  type ReleaseBuild = NonNullable<Awaited<ReturnType<typeof releaseBuild>>>;

  /** Only the latest numbered distribution product can establish a difference. A reservation alone proves nothing. */
  async function changedProduct(build: ReleaseBuild, tag: string, successfulRun?: number) {
    if (!build.appId || !build.platform || build.blocked.length) return false;
    const archive = await store.lastBuild(build.appId, build.platform, tag.slice(1), true);
    return Boolean(archive?.receipt && (!successfulRun || archive.snapshot.runId === String(successfulRun)) &&
      matches(archive.snapshot, { repository: build.repository, sha: build.sha, bundleId: build.bundleId }) &&
      !Bun.deepEquals(archive.receipt.included, build.included));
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

  async function ownerActor(req: Request, principal: Principal) {
    const identity = principal.kind === "operator" && principal.via === "session" ? await auth.identity(req) : null;
    return principal.kind === "token" ? `token:${principal.token.id}` :
      identity?.method === "oidc" ? `oidc:${identity.subject}` : `operator:${principal.via}`;
  }

  async function checkOwner(principal: Principal, repository: string) {
    if (principal.kind === "token") {
      const token = await store.getToken(principal.token.id);
      if (!token?.permissions.flagOwner || !inRepositories(token, repository)) throw new HttpError(403, { error: "Owner grant revoked" });
    }
  }

  function observer(repository: string): AppleObserver | undefined {
    return config.apple.find(a => a.repository.toLowerCase() === repository.toLowerCase()) ??
      (demoObserver?.repository === repository ? demoObserver : undefined);
  }

  async function releaseNotes(req: Request, principal: Principal, url: URL, history: boolean) {
    const editing = req.method === "POST";
    const body = editing ? await readJson(req) : null;
    const target = new URL(url);
    if (body) target.searchParams.set("repository", typeof body.repository === "string" ? body.repository : "");
    const repository = await repositoryFor(principal, editing ? "flagOwner" : ["release", "flagOwner"], target);
    return editions(repository, body, url.searchParams.get("runId"), history, editing ? await ownerActor(req, principal) : "", () => checkOwner(principal, repository));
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
    const actor = await ownerActor(req, principal);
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

  async function api(req: Request, path: string, url: URL, principal: Principal): Promise<Response> {
    const method = req.method;
    const parts = path.split("/").slice(2); // ["schedules", "1", "pause"]
    const [resource, rawId, action] = parts;

    // A second part is an ID, as in schedules/:id, or a word of the route itself, as in releases/public.
    const route = (id: boolean) => `${method} ${parts.map((p, i) => (id && i === 1 ? ":id" : p)).join("/")}`;
    if (principal.kind === "token" && !TOKEN_ROUTES.has(route(true)) && !TOKEN_ROUTES.has(route(false))) {
      throw new HttpError(403, { error: "API tokens cannot use this route" });
    }

    if (resource === "relay" && ((method === "GET" && parts.length === 1) ||
        (method === "POST" && rawId === "replay" && parts.length === 2))) {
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
      const request = await store.beginReplay(deliveryId, generation, await ownerActor(req, principal), now());
      const result = await replay(queryRelay, scope, deliveryId, generation);
      await store.finishReplay(request, result);
      if (result === "queued") return json({ result }, 202);
      if (result === "stale") throw new HttpError(409, { error: "This failure is no longer available" });
      throw new HttpError(503, { error: result === "offline" ? "Relay is offline" : "Replay unconfirmed. Refresh delivery status." });
    }

    if (resource === "meta" && parts.length === 1 && method === "GET") {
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
        catchUpMinutes: CATCH_UP_MS / 60_000,
        session: principal.kind === "token" ? { method: "apiToken", label: `Token ${principal.token.name}` } : sessionView((await auth.identity(req)) ?? { method: "token" }),
        version: config.version,
      });
    }

    if (resource === "events" && parts.length === 1 && method === "GET") {
      authorize(principal, "read");
      return events(req, principal);
    }

    if (resource === "cron-preview" && parts.length === 1 && method === "GET") {
      const { parsed, timezone, errors } = validateTiming(url.searchParams.get("cron"), url.searchParams.get("timezone"));
      if (!parsed || Object.keys(errors).length) return json({ error: "Invalid schedule", fields: errors }, 400);
      const next: string[] = [];
      for (const t of occurrences(parsed, timezone, now(), Number.POSITIVE_INFINITY)) {
        next.push(new Date(t).toISOString());
        if (next.length === 3) break;
      }
      return json({ next });
    }

    if ((resource === "workflows" || resource === "refs") && parts.length === 1 && method === "GET") {
      const installed = await repositoryFor(principal, ["create", "edit"], url);
      if (resource === "refs") return json(await fromGitHub("branches and tags", () => github.listRefs(installed)));
      const { workflows, filtered } = await fromGitHub("workflows", () => github.listWorkflows(installed));
      return json({ workflows: workflows.map((w) => ({ ...w, value: workflowReference(w.file, w.id) })), filtered });
    }

    if (resource === "runs" && parts.length === 1 && method === "GET" && !url.searchParams.get("repository")?.trim()) {
      authorize(principal, "runs");
      return json(await allRuns(principal, limitParam(url, ALL_RUNS_LIMIT, 100), asksFresh(url)));
    }

    if (resource === "runs" && parts.length === 1 && method === "GET") {
      // Only the plain list is saved, since that is what the page opens on.
      if (!["workflow", "branch", "event", "limit"].some((k) => url.searchParams.has(k))) return json(await answerFor(principal, "runs", "runs", url));
      const repository = await repositoryFor(principal, "runs", url);
      const filter = Object.fromEntries(["workflow", "branch", "event"].map((k) => [k, url.searchParams.get(k)?.trim() || undefined]));
      const limit = limitParam(url, RUNS_LIMIT, 100);
      const checkedAt = new Date(now()).toISOString();
      const runs = await fromGitHub("workflow runs", () => github.listRuns(repository, { ...filter, limit }));
      return json({ repository, checkedAt, runs: runs.map((r) => runView(r, repository)) });
    }

    if (resource === "runs" && parts.length === 2 && method === "GET") {
      const repository = await repositoryFor(principal, "runs", url);
      const runId = id(rawId);
      const [run, jobs] = await fromGitHub("the run", () => Promise.all([github.getRun(repository, runId), github.listJobs(repository, runId)]), "Run not found");
      return json({ repository, run: runView(run, repository), jobs: jobs.map(jobView) });
    }

    if (resource === "jobs" && parts.length === 3 && action === "log" && method === "GET") {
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
        return json({ repositories: await store.listReleaseRepositories() });
      }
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

    if (resource === "releases" && method === "GET" && rawId === "builds" && parts.length === 2) {
      const repository = await repositoryFor(principal, "release", url);
      const history = await buildHistoryFor(repository, url.searchParams.get("build"));
      return history.detail === null ? json({ error: "Unknown build for this repository" }, 404) : json(history);
    }

    const rebuild = rawId === "rebuild" && parts.length === 2 && method === "POST";
    if (resource === "releases" && (rebuild || (parts.length === 1 && (method === "GET" || method === "POST")))) {
      // `progress` once asked for part of the view. Pages opened before that ended still send it, and get all of it.
      if (method === "GET") return json(await releaseAnswer(principal, url));
      const { value, body } = await validateForRepository(req, principal, validateRelease, { action: "release", error: "Invalid release" });
      return cutRelease(principal, value, rebuild, body.expectedRevision);
    }

    if (resource === "releases" && rawId === "public" && parts.length === 2 && method === "POST") {
      const { value } = await validateForRepository(req, principal, validatePromotion, {
        action: "release",
        error: "Invalid release",
        // A tag that is no version, like one that names no release, is 422; a repository out of reach is 400 as for a cut.
        status: (errors) => (errors.repository ? 400 : 422),
      });
      return makePublic(principal, value);
    }

    if (resource === "releases" && (rawId === "staging" || rawId === "promote") && parts.length === 2 && method === "POST") {
      const { value } = await validateForRepository(req, principal, validateDeployment, { action: "release", error: "Invalid deployment" });
      return deploy(principal, rawId === "staging" ? "staging" : "production", value);
    }

    if (resource === "schedules" && parts.length === 1) {
      if (method === "GET") {
        authorize(principal, "read");
        return json({ schedules: await schedulesView(await readableSchedules(principal)) });
      }
      if (method === "POST") {
        const fields = await validateBody(req, principal, "create");
        if (principal.kind === "token") return createForToken(principal.token, fields);
        return json({ schedule: await scheduleView(store, await scheduleOr404(await scheduler.create(fields, null))) }, 201);
      }
    }

    if (resource === "schedules" && parts.length === 2) {
      const scheduleId = id(rawId);
      if (method === "GET") {
        const s = await scheduleFor(principal, "read", scheduleId);
        const occurrences = await historyView([scheduleId], 50);
        return json({ schedule: await scheduleView(store, s), occurrences });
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
        return json({ schedule: await scheduleView(store, await scheduleOr404(scheduleId)) });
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
        return json({ schedule: await scheduleView(store, await scheduleOr404(scheduleId)) });
      }
      if (action === "trigger") {
        await scheduleFor(principal, "trigger", scheduleId);
        const cooldown = principal.kind === "token" ? (principal.token.limits.triggerCooldownMinutes ?? 0) : 0;
        const result = await scheduler.trigger(scheduleId, cooldown * MINUTE);
        if (result === "not_found") throw new HttpError(404, { error: "Schedule not found" });
        if (result === "conflict") throw new HttpError(409, { error: "A manual trigger for this schedule is already in progress" });
        if ("retryAfterMs" in result) {
          return json({ error: `This token may trigger a schedule once every ${count(cooldown, "minute")}` }, 429, { "Retry-After": String(Math.ceil(result.retryAfterMs / 1000)) });
        }
        return occurrenceResponse(result.occurrenceId, 201);
      }
    }

    if (resource === "occurrences" && parts.length === 1 && method === "GET") {
      const scheduleParam = url.searchParams.get("scheduleId");
      const limit = limitParam(url, HISTORY_LIMIT, 500);
      authorize(principal, "read");
      const requested = scheduleParam ? [id(scheduleParam)] : undefined;
      const { scheduleId: _, ...filter } = await historyFilter(url.searchParams, "scheduleId");
      if (principal.kind === "operator") return json({ occurrences: await historyView(requested, limit, filter) });
      const readable = (await readableSchedules(principal)).map((s) => s.id);
      return json({ occurrences: await historyView(requested?.filter((i) => readable.includes(i)) ?? readable, limit, filter) });
    }

    if (resource === "attempts" && parts.length === 3 && method === "POST") {
      const attempt = await attemptFor(principal, id(rawId));
      if (action === "reconcile") {
        if (attempt.runId !== null || !["unknown", "accepted"].includes(attempt.state)) {
          throw new HttpError(409, { error: "Only unknown or unlinked accepted attempts can be reconciled" });
        }
        await scheduler.reconcile(attempt);
        return occurrenceResponse(attempt.occurrenceId);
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
            if ((await store.linkedRunIds()).has(run.id)) throw new HttpError(409, { error: `Run ${run.id} is already linked to another attempt` });
            if (!(await store.resolveAttempt(attempt.id, now(), { runId: run.id, runUrl: run.url, htmlUrl: run.htmlUrl }))) throw changed;
          });
        } else {
          throw new HttpError(400, { error: 'Send {"outcome":"not_dispatched"} or {"outcome":"dispatched","runId":<id>}' });
        }
        return occurrenceResponse(attempt.occurrenceId);
      }
    }

    if (resource === "webhook" && parts.length === 1 && ["GET", "POST", "DELETE"].includes(method)) {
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

    if (resource === "connections" && action === undefined) {
      operatorOnly(principal);
      const change = method === "PUT" ? ["apple", "apple-webhook", "kanvil", "tickets"].includes(rawId!) : method === "DELETE" && ["apple", "kanvil"].includes(rawId!);
      const projects = method === "GET" && rawId === "projects";
      if (change || projects || (method === "GET" && rawId === undefined)) {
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
    }

    if (resource === "webhook" && rawId === "events" && parts.length === 2 && method === "GET") {
      operatorOnly(principal);
      const events = await fromGitHub("the App's events", readEvents);
      // Someone back from the App's settings may have turned on the last one missing, or turned one off.
      await publish();
      return json(events);
    }

    if (resource === "github-usage" && parts.length === 1 && method === "GET") {
      operatorOnly(principal);
      const hours = limitParam(url, 24, USAGE_HOURS, "hours");
      return json({
        usage: (await store.usageSince(now() - hours * HOUR)).map((row) => ({ ...row, hour: new Date(row.hour).toISOString() })),
        installations: [...github.remaining].map(([installation, { remaining, resetAt }]) => ({ installation, remaining, resetAt: new Date(resetAt).toISOString() })),
      });
    }

    if (resource === "tokens") operatorOnly(principal);

    if (resource === "tokens" && parts.length === 1) {
      if (method === "GET") return json({ tokens: (await store.listTokens()).map(tokenView) });
      if (method === "POST") {
        const v = await validateTokenBody(req);
        if (!v.ok) return json({ error: "Invalid token", fields: v.errors }, 400);
        const { secret, hash } = mintTokenSecret();
        return json({ token: tokenView(await store.insertToken(v.value, hash, now())), secret }, 201);
      }
    }

    if (resource === "tokens" && parts.length === 2) {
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

    if (resource === "tokens" && parts.length === 3 && action === "regenerate" && method === "POST") {
      const tokenId = id(rawId);
      await tokenOr404(tokenId);
      const { secret, hash } = mintTokenSecret();
      await store.setTokenHash(tokenId, hash);
      return json({ token: tokenView(await tokenOr404(tokenId)), secret });
    }

    throw new HttpError(404, { error: "Not found" });
  }

  async function beginOidc(options: Parameters<Oidc["begin"]>[0] = {}): Promise<Response> {
    try {
      const { location, cookie } = await oidc!.begin(options);
      return new Response(null, { status: 302, headers: { Location: location, "Set-Cookie": cookie, "Cache-Control": "no-store" } });
    } catch (err) {
      if (err instanceof DatabaseUnavailable) throw err;
      const code = (err as { code?: unknown }).code;
      log.warn("OIDC provider unavailable", { error: typeof code === "string" ? code : (err as Error).name });
      const res = await page("login", 502, "Pocket ID is unavailable. Sign in with the operator token.");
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
      const repository = app.repository.toLowerCase();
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

  type PeerServer = Pick<Bun.Server<unknown>, "requestIP">;
  async function route(req: Request, server?: PeerServer): Promise<Response> {
    const url = new URL(req.url);
    const path = url.pathname;
    const method = req.method;

    if (path.startsWith("/changelog/")) {
      const stream = path.endsWith("/events");
      const app = config.apple.find(a => a.changelog && path === "/changelog/v1/" + a.changelog + (stream ? "/events" : ""));
      if (!app || method !== "GET") return json({ error: "Not found" }, 404, { "Cache-Control": "no-store" });
      try {
        if (stream) return await events(req, { kind: "changelog", repository: app.repository, peer: server?.requestIP(req)?.address || "unknown" });
        const { bytes, etag } = await changelog(app);
        return conditional(req, bytes, new Headers({ "Content-Type": "application/json", "Cache-Control": "public, no-cache", ETag: etag }));
      } catch {
        return json({ error: "Unavailable" }, 503, { "Cache-Control": "no-store" });
      }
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
    const [, version, file = path] = path.match(VERSIONED) ?? [];
    const asset = method === "GET" ? STATIC.get(file) : undefined;
    if (asset) {
      // A release never changes, so its versioned files are kept; anything else is checked with the server each time.
      // While an update rolls out, a page of the other version may ask here, and must not keep this one's file as its own.
      const keep = version === undefined ? "no-cache" : version !== ownVersion ? "no-store" : RELEASE.test(config.version) ? "public, max-age=31536000, immutable" : "no-cache";
      const gzip = asset.gzip && acceptsGzip(req.headers.get("accept-encoding")) ? asset.gzip : null;
      const { bytes, etag } = gzip ?? asset.plain;
      const headers = new Headers({ "Content-Type": asset.type, "Cache-Control": keep, ETag: etag });
      if (asset.gzip) headers.set("Vary", "Accept-Encoding");
      if (gzip) headers.set("Content-Encoding", "gzip");
      return conditional(req, bytes, headers);
    }
    // The manual-login URL: both ways to sign in, without starting single sign-on.
    if (method === "GET" && path === "/login") return page("login");
    if (method === "POST" && path === "/login") {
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
      return page("login", 401, "Invalid token");
    }
    if (method === "GET" && path === "/auth/oidc/login" && oidc) {
      const challenge = url.searchParams.get("native_challenge");
      if (challenge !== null && !PKCE_TOKEN_PATTERN.test(challenge)) return json({ error: "Invalid sign-in challenge" }, 400);
      return beginOidc({ nativeChallenge: challenge ?? undefined });
    }
    if (method === "POST" && path === "/auth/native/exchange" && oidc) {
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
        if (result.interactive !== undefined) return beginOidc({ returnTo: result.interactive });
        const res = await page("login", result.status, result.message);
        res.headers.append("Set-Cookie", oidc.clearLoginCookie());
        res.headers.append("Set-Cookie", auth.ssoCookie(false));
        return res;
      }
      if (result.nativeChallenge) {
        return new Response(null, { status: 302, headers: {
          Location: (await oidc.handoff(result, result.nativeChallenge)).href,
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
      const headers = await auth.endSession(req);
      if (oidc) headers.append("Set-Cookie", oidc.clearLoginCookie());
      headers.set("Location", "/");
      return new Response(null, { status: 303, headers });
    }
    if (method === "POST" && (path === WEBHOOK_PATH || path.startsWith(APPLE_PATH))) return receive(req, path);
    const signedInPage = method === "GET" ? PAGES[path] : undefined;
    if (signedInPage) {
      // An API token can't load a page, only the operator can.
      if ((await auth.authenticate(req))?.kind !== "operator") {
        // Single sign-on starts by itself unless this browser chose manual login; the phone app signs in natively.
        if (oidc && auth.signInChoice(req) !== "manual" && !req.headers.get("user-agent")?.includes(DUO_USER_AGENT_PREFIX)) return beginOidc({ silent: true, returnTo: url.pathname + url.search });
        return page("login");
      }
      const identity = (await auth.identity(req)) ?? { method: "token" };
      const firstView = { session: sessionView(identity), version: config.version, revision: revision(), page: signedInPage.name, ...(await signedInPage.data(url)) };
      const res = await page(signedInPage.name, 200, undefined, firstView, await header(path, firstView.session));
      // Existing OIDC sessions acquire the recovery hint without another sign-in after an upgrade.
      if (identity.method === "oidc" && auth.signInChoice(req) !== "sso") res.headers.append("Set-Cookie", auth.ssoCookie(true));
      return res;
    }
    if (path === "/mcp") {
      const principal = await auth.authenticate(req);
      if (!principal || (principal.kind === "operator" && principal.via === "session")) return json({ error: "Authentication required" }, 401, { "WWW-Authenticate": "Bearer" });
      // The only callers in scope are command-line agents, which send no Origin; browsers have no reason to reach this.
      if (req.headers.has("origin")) return json({ error: "Requests with an Origin header are not allowed" }, 403);
      return mcp(req);
    }
    if (path.startsWith("/api/builds/v1/")) {
      return github.countAs("api", () => buildApi(req, path.slice("/api/builds/v1/".length), url));
    }
    if (path.startsWith("/api/")) {
      // What another copy heard of before this request holds for its answer, however late the news of it is.
      if (method === "GET" && !store.alone) await publish();
      const principal = await auth.authenticate(req);
      if (!principal) return json({ error: "Authentication required" }, 401, { "WWW-Authenticate": "Bearer" });
      // Browsers cannot send a cross-site JSON request without a CORS preflight, which this server never grants.
      if (principal.kind === "operator" && principal.via === "session" && method !== "GET" && !req.headers.get("content-type")?.startsWith("application/json")) {
        return json({ error: "Content-Type must be application/json" }, 415);
      }
      return github.countAs(principal.kind === "operator" && principal.via === "session" ? "page" : "api", () => api(req, path, url, principal));
    }
    return json({ error: "Not found" }, 404);
  }

  /**
   * Render a page: its fragment from `public/pages` inside the one layout. `error` must be fixed server text, never
   * request data. `data` is embedded as inert JSON, and `top` is the sidebar of a signed-in page.
   */
  async function page(name: string, status = 200, error?: string, data?: unknown, top = ""): Promise<Response> {
    const [layout, fragment, icons] = await Promise.all([template("layout.html"), template(`pages/${name}.html`), template("icons.svg")]);
    const [path, signedIn] = Object.entries(PAGES).find(([, p]) => p.name === name) ?? [];
    const parts: Record<string, string> = {
      assets: versioned,
      title: signedIn ? (signedIn.name === "schedules" ? TITLE : `${signedIn.label} · ${TITLE}`) : `Sign in · ${TITLE}`,
      script: signedIn ? `<script type="module" src="${versioned}/${name}.js"></script>` : "",
      body: signedIn ? "" : ' class="login-page"',
      sprite: icons,
      header: top,
      subnav: signedIn?.settings && path ? subnav(path) : "",
      brand: BRAND_ICON,
      // "<" is escaped so no stored text (a schedule name) can close the script element.
      data: data ? `<script id="first-view" type="application/json">${JSON.stringify(data).replace(/</g, "\\u003c")}</script>` : "",
      error: error ? `<p class="error" role="alert">${error}</p>` : "",
      oidc: oidc ? OIDC_SIGN_IN : "",
    };
    // One pass, with a function, so text put in (a name with "$&" in it) is never read as a pattern, and nothing put in is itself filled in.
    const fill = (html: string) => html.replace(/<!--([a-z]+)-->/g, (marker, key: string) => parts[key] ?? marker);
    parts.page = fill(fragment);
    const html = fill(layout);
    return new Response(html, { status, headers: { "Content-Type": "text/html; charset=utf-8", "X-Scheduler-Page": name } });
  }

  /**
   * `route` with its errors turned into responses, then open pages told of any write. MCP tools come through
   * here but not `fetch`, so they log no request line of their own. They need the `publish` here: a legacy
   * MCP client's response is a stream that `fetch` gets back before the tool has run.
   */
  async function respond(req: Request, server?: PeerServer): Promise<Response> {
    let res: Response;
    try {
      res = await route(req, server);
    } catch (err) {
      const signedInPage = req.method === "GET" && PAGES[new URL(req.url).pathname];
      if (err instanceof ProviderUnavailable) err = new HttpError(503, { error: err.message });
      if (err instanceof HttpError && err.status === 503 && signedInPage) {
        res = await page("login", 503, "Pocket ID verification is temporarily unavailable. Try again or sign in with the operator token.");
      } else if (err instanceof HttpError) res = json(err.body, err.status);
      else if (err instanceof DatabaseUnavailable) {
        log.error("Request failed", { method: req.method, path: new URL(req.url).pathname, error: err, reason: err.reason });
        res = signedInPage ? await page("login", 503, `${err.message}. Try again in a moment.`) : json({ error: err.message }, 503);
      } else {
        log.error("Request failed", { method: req.method, path: new URL(req.url).pathname, error: err });
        res = json({ error: "Internal error" }, 500);
      }
    }
    // What was done stands, and the log keeps what pages are to be told until they can be.
    if (req.method !== "GET") await publish().catch((err) => log.error("Telling open pages failed", { error: err }));
    return res;
  }
  const mcp = createMcp(respond, config.version, log, TOKEN_ROUTES);
  await store.listen((revision) => void publish([], revision).catch((err) => log.error("Reading the change log failed", { error: err })));
  await publish();

  const relay = config.relay && connectRelay(config.relay, receive, respond, syncChangelog, log);

  async function fetch(req: Request, server?: PeerServer): Promise<Response> {
    const started = performance.now();
    const path = new URL(req.url).pathname;
    const arrivedAt = revision();
    const res = await respond(req, server);
    // Anything a signed-in browser asks for keeps its session going: a page, or the requests an open page makes.
    // Not when this response already sets the session (signing in or out), which must stand.
    if (!path.startsWith("/changelog/") && !STATIC.has(path.match(VERSIONED)?.[2] ?? path) && !res.headers.getSetCookie().some((c) => c.startsWith(`${SESSION_COOKIE}=`))) {
      const renewed = await auth.renewSession(req).catch((err) => {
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
      relay?.leave();
    },
    drain,
    store,
    /** What saved answers are kept under: the GitHub they came from. */
    source,
    /** Ends open event streams, whose clients reconnect. `stopping` ends those let in later too, which would keep the server from stopping. */
    endStreams: (stopping = false) => {
      ended = stopping;
      for (const s of [...streams]) s.end();
    },
    async close() {
      relay?.leave();
      await relay?.drained;
      for (const { timer } of settling.values()) clearTimeout(timer);
      return store.close();
    },
  };
}

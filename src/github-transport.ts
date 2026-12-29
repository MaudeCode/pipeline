import { AsyncLocalStorage } from "node:async_hooks";
import { createPrivateKey, type KeyObject } from "node:crypto";
import type { Logger } from "./log";
import { signedJwt, type TagSigner } from "./signing";
import { HOUR_MS, MINUTE_MS, type UsageRow } from "./store";
import { repositoryKey } from "./validation";

const API_VERSION = "2026-03-10";
const TOKEN_REFRESH_MARGIN_MS = 5 * MINUTE_MS;
export const DEFAULT_RETRY_MS = MINUTE_MS;
/** How long the list of installed repositories is reused. GitHub reports each change to it, which ends that early. */
const INSTALLED_TTL_MS = HOUR_MS;
/** Leave headroom below GitHub's shared secondary limit when a page fans out across installations. */
const MAX_CONCURRENT_REQUESTS = 8;
/** How long a repository's workflow and ref lists are reused before GitHub is asked again. */
export const LISTING_TTL_MS = MINUTE_MS;
/** The answers kept to revalidate: at most this many, of this many bytes together, and none larger than the last. */
const KEPT_ANSWERS = 512;
const KEPT_BYTES = 32 * 1024 * 1024;
const KEPT_ANSWER_BYTES = 256 * 1024;

type Permissions = Record<string, "read" | "write">;
export const DISPATCH: Permissions = { actions: "write" };
const ACTIONS_READ: Permissions = { actions: "read" };
const METADATA: Permissions = { metadata: "read" };
/** Reads workflow files, branches and tags. Optional: without it those lists fall back. */
export const CONTENTS: Permissions = { contents: "read" };
/** Creates release tags. Only cutting a release asks for it. */
export const CONTENTS_WRITE: Permissions = { contents: "write" };

/** A repository the App is installed on, as GitHub spells it, and its installation. */
export type Installed = { id: number; fullName: string; installation: number };
/** Those repositories by lower-case full name. `unlisted` is the rate limit that kept an installation's from being listed, so only those known before are here. */
type InstalledList = { repositories: Map<string, Installed>; loadedAt: number; unlisted?: GitHubError };

/** Stands for an installation where requests are made as the App itself, which GitHub limits apart. */
const APP = 0;

/** A definite failure of a read call (no side effects at GitHub). */
export class GitHubError extends Error {
  constructor(
    message: string,
    readonly status: number | null,
    readonly retryAt?: number,
  ) {
    super(message);
  }
}

/** Return `fallback` when `promise` rejects with a GitHub 404; rethrow every other error. */
export async function orNotFound<T>(promise: Promise<T>, fallback: T): Promise<T> {
  try {
    return await promise;
  } catch (err) {
    if (err instanceof GitHubError && err.status === 404) return fallback;
    throw err;
  }
}

export type GitHubOptions = {
  apiUrl: string;
  appId: string;
  privateKey: string;
  /** Signs release tags; null leaves them unsigned. */
  tagSigner: TagSigner | null;
  /** Hears of each write to a repository once GitHub answered it or failed to: a tag, a dispatch. */
  onWrite(repository: string): Promise<void>;
  /** Hears that GitHub refuses an installation's requests, or with 0 those of the App itself, until `endsAt`. */
  onLimit(installation: number, endsAt: number): Promise<void>;
  /** Hears the complete list of installed repositories whenever it is refreshed. */
  onInstalled?(repositories: string[]): Promise<void>;
  timeoutMs: number;
  deadline?: (ms: number) => AbortSignal;
  now: () => number;
  log: Logger;
};

/** What a request to GitHub was made for: an open page, an API or MCP caller, a webhook delivery, the scheduler loop, or an automatic patch check. */
export type Cause = "page" | "api" | "webhook" | "scheduler" | "patch";
/** How GitHub answered one. `unchanged` is a 304, which costs no rate limit; `failed` is any other refusal or error, or no answer. */
export type Answer = "ok" | "unchanged" | "limited" | "failed";

/** `scope` is what it may read: its installation, permissions and repositories, which outlive each token. */
export type Token = { value: string; expiresAt: number; installation: number; scope: string };
/** What GitHub answered a read, with the ETag that asks whether it still holds. Kept only when it has one. */
type KeptAnswer = { etag: string | null; bytes: number; body: unknown; next: string | null };

function encodePath(...parts: string[]): string {
  return parts.map(encodeURIComponent).join("/");
}

export function repoPath(target: Installed): string {
  return `/repos/${encodePath(...(target.fullName.split("/") as [string, string]))}`;
}

/** `rel="next"` from a GitHub Link header, accepted only on the API's own origin. */
function nextPage(link: string | null, apiUrl: string): string | null {
  const next = link?.match(/<([^>]+)>;\s*rel="next"/)?.[1];
  if (!next) return null;
  return new URL(next).origin === new URL(apiUrl).origin ? next : null;
}

function isLoopbackHost(host: string): boolean {
  return host === "localhost" || host === "[::1]" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
}

function isPrivateIp4(a: number, b: number): boolean {
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168)
  );
}

function isPrivateOrLoopbackHost(host: string): boolean {
  if (isLoopbackHost(host) || host.endsWith(".localhost")) return true;
  if (/^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)) {
    const [a, b] = host.split(".").map(Number) as [number, number];
    return isPrivateIp4(a, b);
  }
  if (host.startsWith("[") && host.endsWith("]")) {
    const ip6 = host.slice(1, -1);
    if (ip6 === "::" || ip6 === "::1" || /^fe[89ab][0-9a-f]:/.test(ip6) || /^f[cd][0-9a-f]{2}:/.test(ip6)) return true;
    if (ip6.startsWith("::ffff:")) {
      const mapped = ip6.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
      if (!mapped) return true;
      const hi = Number.parseInt(mapped[1]!, 16);
      return isPrivateIp4(hi >> 8, hi & 0xff);
    }
    if (/^::[0-9a-f]{1,4}:[0-9a-f]{1,4}$/.test(ip6)) return true;
  }
  return false;
}

/** Validate a job-log redirect target before fetching it without authentication. */
function validatedLogRedirect(location: string, apiUrl: string): URL {
  let target: URL;
  let api: URL;
  try {
    api = new URL(apiUrl);
    target = new URL(location, api);
  } catch {
    throw new GitHubError("Refused invalid job log redirect URL", null);
  }
  const apiHost = api.hostname.toLowerCase().replace(/\.+$/, "");
  const host = target.hostname.toLowerCase().replace(/\.+$/, "");
  if (isLoopbackHost(apiHost)) {
    if (target.protocol === "https:" || (target.protocol === "http:" && isLoopbackHost(host))) return target;
    throw new GitHubError("Refused job log redirect URL", null);
  }
  if (target.protocol !== "https:" || isPrivateOrLoopbackHost(host)) {
    throw new GitHubError("Refused job log redirect URL", null);
  }
  if (
    api.origin === "https://api.github.com" &&
    host !== "api.github.com" &&
    !host.endsWith(".blob.core.windows.net") &&
    !host.endsWith(".githubusercontent.com")
  ) {
    throw new GitHubError("Refused job log redirect URL", null);
  }
  return target;
}

export async function errorMessage(res: Response): Promise<string> {
  const text = await res.text().catch(() => "");
  try {
    const body = JSON.parse(text) as { message?: string };
    if (body.message) return body.message;
  } catch {}
  return text.slice(0, 300) || res.statusText;
}

/**
 * Low-level GitHub App transport: RS256 App JWT & installation token caching, concurrency and
 * dispatch-priority queues, per-installation rate-limit blocking, hourly usage accounting,
 * LRU ETag revalidation, Link pagination, and installation discovery.
 */
export class GitHubTransport {
  private key: KeyObject;
  private readonly apiPath: string;
  private tokens = new Map<string, Token>();
  private tokenRequests = new Map<string, Promise<Token>>();
  private activeRequests = 0;
  private requestWaiters: Array<() => void> = [];
  private dispatchWaiters: Array<() => void> = [];
  private dispatchContext = new AsyncLocalStorage<boolean>();
  private cause = new AsyncLocalStorage<Cause>();
  /** Requests made and not yet saved, by hour, cause and answer. */
  private usage = new Map<string, UsageRow>();
  /** What each installation's newest answer said is left of its rate limit, and when (epoch ms) that starts over. */
  readonly remaining = new Map<number, { remaining: number; resetAt: number }>();
  private priorityStreak = 0;
  private installed?: InstalledList;
  private loading?: Promise<InstalledList>;
  /** Workflow and ref lists per repository, shared by concurrent callers. Failed loads are dropped. */
  private listings = new Map<string, { value: Promise<unknown>; loadedAt: number; expiresAt: number }>();
  /** While GitHub reports a rate limit for an installation, its calls are refused locally until this instant. */
  private blockedUntil = new Map<number, number>();
  /** Only parsed JSON is shared. Each reader walks its own pagination links. */
  private pendingReads = new Map<string, Promise<{ body: unknown; next: string | null }>>();
  /** The newest answer to each repository read, least recently used first. Never one by itself: GitHub is asked whether it holds. */
  private kept = new Map<string, KeptAnswer>();
  private keptBytes = 0;

  constructor(private opts: GitHubOptions) {
    this.key = createPrivateKey(opts.privateKey);
    this.apiPath = new URL(opts.apiUrl).pathname.replace(/\/$/, "");
  }

  now(): number {
    return this.opts.now();
  }

  get tagSigner(): TagSigner | null {
    return this.opts.tagSigner;
  }

  private deadline(): AbortSignal {
    return (this.opts.deadline ?? AbortSignal.timeout)(this.opts.timeoutMs);
  }

  appJwt(): string {
    const now = Math.floor(this.opts.now() / 1000);
    const jwt = signedJwt(this.key, { iat: now - 60, exp: now + 540, iss: this.opts.appId });
    this.opts.log.addSecret(jwt, (now + 600) * 1000);
    return jwt;
  }

  /** Run `work` with dispatch queue priority over ordinary reads. */
  withDispatchPriority<T>(work: () => T): T {
    return this.dispatchContext.run(true, work);
  }

  /** Fetch an unauthenticated external URL (such as a short-lived job log redirect) under the transport deadline. */
  fetchExternal(location: string): Promise<Response> {
    const url = validatedLogRedirect(location, this.opts.apiUrl);
    return fetch(url.href, { signal: this.deadline(), redirect: "manual" });
  }

  /** Count every request `work` starts, and those it leads to, as made for `cause`. A shared read stays with who started it. */
  countAs<T>(cause: Cause, work: () => T): T {
    return this.cause.run(cause, work);
  }

  private countOne(answer: Answer): void {
    const now = this.opts.now();
    // What nobody asked for is the scheduler loop's own work.
    this.count({ hour: now - (now % HOUR_MS), cause: this.cause.getStore() ?? "scheduler", answer, n: 1 });
  }

  /** Add to the requests not yet saved: one just made, or those `takeUsage` gave to someone who could not save them. */
  count(...rows: UsageRow[]): void {
    for (const { n, ...of } of rows) {
      const key = `${of.hour} ${of.cause} ${of.answer}`;
      const row = this.usage.get(key);
      if (row) row.n += n;
      else this.usage.set(key, { ...of, n });
    }
  }

  /** The requests not yet saved, for whoever saves them. Those made from now on are counted anew. */
  takeUsage(): UsageRow[] {
    const rows = [...this.usage.values()];
    this.usage.clear();
    return rows;
  }

  /** `path` is relative to the API URL, or an absolute pagination URL on the same origin. */
  async request(method: string, path: string, auth: string | Token, body?: unknown, etag?: string): Promise<Response> {
    const limitedAs = typeof auth === "string" ? APP : auth.installation;
    this.checkBlocked(limitedAs);
    if (this.activeRequests < MAX_CONCURRENT_REQUESTS) this.activeRequests++;
    else {
      const queue = this.dispatchContext.getStore() ? this.dispatchWaiters : this.requestWaiters;
      await new Promise<void>((resume) => queue.push(resume));
    }
    let answer: Answer | undefined;
    let rateLimited: { retryAt: number; error: GitHubError } | undefined;
    let writeRepository: string | null = null;
    let res: Response | undefined;
    let failure: unknown;
    let failed = false;
    try {
      // A request ahead of this one can have hit the limit while this one was queued.
      this.checkBlocked(limitedAs);
      answer = "failed"; // until GitHub says otherwise
      const url = path.startsWith("http") ? path : `${this.opts.apiUrl}${path}`;
      const repoWrite = method === "POST" ? path.split("?")[0]!.match(/^\/repos\/([^/]+)\/([^/]+)\/(.+)$/) : null;
      const candidateWrite = repoWrite && repoWrite[3] !== "git/tags"
        ? `${decodeURIComponent(repoWrite[1]!)}/${decodeURIComponent(repoWrite[2]!)}`
        : null;
      const serializedBody = body === undefined ? undefined : JSON.stringify(body);
      try {
        res = await fetch(url, {
          method,
          headers: {
            Accept: "application/vnd.github+json",
            ...(etag && { "If-None-Match": etag }),
            Authorization: `Bearer ${typeof auth === "string" ? auth : auth.value}`,
            "X-GitHub-Api-Version": API_VERSION,
            "User-Agent": "pipeline",
            ...(serializedBody === undefined ? {} : { "Content-Type": "application/json" }),
          },
          body: serializedBody,
          signal: this.deadline(),
          redirect: "manual",
        });
      } catch (err) {
        if (candidateWrite) writeRepository = candidateWrite;
        throw err;
      }
      if (res.status < 400) answer = res.status === 304 ? "unchanged" : "ok";
      if (candidateWrite && (res.ok || res.status >= 500)) writeRepository = candidateWrite;
      const installation = typeof auth !== "string" && this.tokens.get(auth.scope) === auth ? auth.installation : undefined;
      const remaining = Number(res.headers.get("x-ratelimit-remaining") ?? NaN);
      // Through a Date, so a reset that is no time at all is dropped here, not met by whoever formats it.
      const resetAt = new Date(Number(res.headers.get("x-ratelimit-reset") ?? NaN) * 1000).getTime();
      if (installation !== undefined && Number.isFinite(remaining) && Number.isFinite(resetAt)) this.remaining.set(installation, { remaining, resetAt });
      if (res.status === 403 || res.status === 429) {
        const message = await errorMessage(res.clone());
        const retryAt = this.rateLimit(res, message);
        if (retryAt !== null) {
          answer = "limited";
          this.block(limitedAs, retryAt);
          this.opts.log.warn("GitHub rate limit received", {
            method, path: new URL(url).pathname, status: res.status,
            requestId: res.headers.get("x-github-request-id"), remaining: res.headers.get("x-ratelimit-remaining"),
            retryAt: new Date(retryAt).toISOString(), activeRequests: this.activeRequests, queuedRequests: this.requestWaiters.length + this.dispatchWaiters.length,
          });
          rateLimited = { retryAt, error: new GitHubError(`Rate limited by GitHub: ${message}`, res.status, retryAt) };
        }
      }
      if (!rateLimited && res.status === 401 && installation !== undefined) {
        // Reinstalls and revocations can invalidate every scope together. A late 401 from an
        // already discarded token must not evict its replacement or another installation's tokens.
        for (const [key, token] of this.tokens) if (token.installation === installation) this.tokens.delete(key);
      }
    } catch (err) {
      failure = err;
      failed = true;
    } finally {
      if (answer) this.countOne(answer);
      if (writeRepository) this.invalidateReads(writeRepository);
      // Release the concurrency slot before awaiting DB callbacks (onWrite / onLimit).
      // Give a waiting read a turn after three priority handoffs, even under sustained dispatch load.
      const priority = this.dispatchWaiters.length > 0 && (!this.requestWaiters.length || this.priorityStreak < 3);
      this.priorityStreak = priority && this.requestWaiters.length ? this.priorityStreak + 1 : 0;
      const next = (priority ? this.dispatchWaiters : this.requestWaiters).shift();
      if (next) next();
      else this.activeRequests--;
    }
    if (rateLimited) {
      await this.opts.onLimit(limitedAs, rateLimited.retryAt);
      throw rateLimited.error;
    }
    if (writeRepository) {
      // Reading again what a dispatch changed does not have the dispatch's priority.
      await this.dispatchContext.run(false, () => this.opts.onWrite(writeRepository));
    }
    if (failed) throw failure;
    return res!;
  }

  /** Refuse an installation's requests until `endsAt`, as another copy may have learned it must. The latest such time stands. */
  block(installation: number, endsAt: number): void {
    this.blockedUntil.set(installation, Math.max(this.blockedUntil.get(installation) ?? 0, endsAt));
  }

  /** Rate-limit instant for a response, or null when it is not a rate limit. */
  private rateLimit(res: Response, message: string): number | null {
    const remaining = res.headers.get("x-ratelimit-remaining");
    const retryAfter = res.headers.get("retry-after");
    const limited = res.status === 429 || remaining === "0" || retryAfter !== null || /rate limit/i.test(message);
    if (!limited) return null;
    const reset = res.headers.get("x-ratelimit-reset");
    const now = this.opts.now();
    // Retry-After may also be a date, and a header can be malformed: an unreadable one falls back to the default wait.
    const trimmed = retryAfter?.trim();
    const seconds = trimmed ? Number(trimmed) : NaN;
    const stated = trimmed
      ? (Number.isFinite(seconds) ? now + seconds * 1000 : Date.parse(trimmed))
      : reset && remaining === "0" ? Number(reset) * 1000 : NaN;
    return Number.isFinite(new Date(stated).getTime()) ? Math.ceil(stated) : now + DEFAULT_RETRY_MS;
  }

  async fail(res: Response, what: string): Promise<GitHubError> {
    const message = await errorMessage(res);
    return new GitHubError(`${what}: HTTP ${res.status} ${message}`.trim(), res.status);
  }

  private isBlocked = (installation: number) => this.opts.now() < (this.blockedUntil.get(installation) ?? 0);

  /** Whether a rate limit has requests about this repository, or without one any at all, refused here for now. */
  limited(repository?: string): boolean {
    if (repository === undefined) return [...this.blockedUntil.keys()].some(this.isBlocked);
    const installation = this.installed?.repositories.get(repositoryKey(repository))?.installation;
    return this.isBlocked(APP) || (installation !== undefined && this.isBlocked(installation));
  }

  checkBlocked(installation: number): void {
    if (!this.isBlocked(installation)) return;
    const endsAt = this.blockedUntil.get(installation)!;
    throw new GitHubError(`GitHub rate limit in effect until ${new Date(endsAt).toISOString()}`, null, endsAt);
  }

  private async accessToken(installation: number, body: unknown): Promise<{ token: string; expires_at: string }> {
    // The App asks for it, but it would only serve requests that are refused.
    this.checkBlocked(installation);
    const res = await this.request("POST", `/app/installations/${installation}/access_tokens`, this.appJwt(), body);
    if (!res.ok) {
      const error = await this.fail(res, "Installation token request failed");
      // A missing installation means the App was reinstalled or removed, and a missing repository that it left the
      // installation. A 422 about permissions names no repository.
      if (res.status === 404 || (res.status === 422 && /repository/i.test(error.message))) this.invalidateInstalled();
      throw error;
    }
    const token = (await res.json()) as { token: string; expires_at: string };
    const expiresAt = Date.parse(token.expires_at);
    this.opts.log.addSecret(token.token, Number.isFinite(expiresAt) ? expiresAt + MINUTE_MS : Infinity);
    return token;
  }

  private sweepTokens(): void {
    const now = this.opts.now();
    for (const [key, token] of this.tokens) {
      if (token.expiresAt <= now) this.tokens.delete(key);
    }
  }

  /** Share both a valid token and its in-flight refresh with callers of the same scope. */
  private async installationToken(installation: number, permissions: Permissions, repository?: string): Promise<Token> {
    const scope = { permissions, ...(repository === undefined ? {} : { repositories: [repository] }) };
    const key = `${installation} ${JSON.stringify(scope)}`;
    const cached = this.tokens.get(key);
    if (cached && cached.expiresAt - TOKEN_REFRESH_MARGIN_MS > this.opts.now()) return cached;
    const pending = this.tokenRequests.get(key);
    if (pending) return pending;
    const request = this.accessToken(installation, scope).then(({ token, expires_at }) => {
      const minted = { value: token, expiresAt: Date.parse(expires_at), installation, scope: key };
      this.sweepTokens();
      this.tokens.set(key, minted);
      return minted;
    }).finally(() => this.tokenRequests.delete(key));
    this.tokenRequests.set(key, request);
    return request;
  }

  /** Actions reads share an installation token. Writes and Contents reads retain their repository scope. */
  repositoryToken(target: Installed, permissions = ACTIONS_READ): Promise<Token> {
    const repository = permissions === ACTIONS_READ ? undefined : target.fullName.split("/")[1]!;
    return this.installationToken(target.installation, permissions, repository);
  }

  /** Put `answer` in place of what is kept for `key`, dropping the least recently used past the limits. */
  // ponytail: counts the JSON as received; parsed, it takes a few times that in memory.
  private keep(key: string, answer: KeptAnswer): void {
    const drop = (old: string) => {
      this.keptBytes -= this.kept.get(old)?.bytes ?? 0;
      this.kept.delete(old);
    };
    drop(key);
    if (!answer.etag || answer.bytes > KEPT_ANSWER_BYTES) return;
    this.kept.set(key, answer);
    this.keptBytes += answer.bytes;
    while (this.kept.size > KEPT_ANSWERS || this.keptBytes > KEPT_BYTES) drop(this.kept.keys().next().value!);
  }

  /** Detach the reads in flight and cached listings about a repository, or all of them, whose answers can predate a change, so the next caller asks GitHub again. */
  invalidateReads(repository?: string): void {
    const prefix = repository === undefined ? "" : repositoryKey(repository) + "\n";
    for (const key of this.pendingReads.keys()) if (key.startsWith(prefix)) this.pendingReads.delete(key);
    const suffix = repository === undefined ? null : `:${repositoryKey(repository)}`;
    for (const key of this.listings.keys()) {
      if (!key.startsWith("workflow-blob:") && (suffix === null || key.endsWith(suffix))) this.listings.delete(key);
    }
  }

  private async received(res: Response, what: string): Promise<KeptAnswer> {
    if (!res.ok) throw await this.fail(res, what);
    const bytes = await res.bytes();
    return { etag: res.headers.get("etag"), bytes: bytes.byteLength, body: JSON.parse(new TextDecoder().decode(bytes)), next: nextPage(res.headers.get("link"), this.opts.apiUrl) };
  }

  /** One page of JSON. Repository, App, and installation reads are shared while in flight and revalidated when their last answer is kept. */
  readPage(path: string, auth: string | Token, what: string): Promise<{ body: unknown; next: string | null }> {
    const url = path.startsWith("http") ? path : this.opts.apiUrl + path;
    const pathname = new URL(url).pathname;
    const relPath = this.apiPath && pathname.startsWith(`${this.apiPath}/`) ? pathname.slice(this.apiPath.length) : pathname;
    const repository = relPath.match(/^\/repos\/([^/]+\/[^/]+)/)?.[1];
    const key = repository && typeof auth !== "string"
      ? `${repositoryKey(repository)}\n${url}\n${auth.scope}`
      : typeof auth === "string" && (relPath === "/app" || relPath.startsWith("/app/"))
        ? `app\n${url}`
        : typeof auth !== "string" && relPath.startsWith("/installation/")
          ? `inst\n${url}\n${auth.scope}`
          : null;
    const load = async () => {
      const kept = key === null ? undefined : this.kept.get(key);
      const res = await this.request("GET", path, auth, undefined, kept?.etag ?? undefined);
      const answer = kept && res.status === 304 ? kept : await this.received(res, what);
      // A detached read can hold an older answer than the one kept since.
      if (key !== null && this.pendingReads.get(key) === value) this.keep(key, answer);
      return answer;
    };
    if (key === null) return load();
    const pending = this.pendingReads.get(key);
    if (pending) return pending;
    const value = load().finally(() => {
      if (this.pendingReads.get(key) === value) this.pendingReads.delete(key);
    });
    this.pendingReads.set(key, value);
    return value;
  }

  /** Follows Link pagination, stopping after `maxPages` or a page with an item that is the `last` wanted; `truncated` reports a stop with pages left. */
  async paginate<T>(path: string, auth: string | Token, pick: (body: unknown) => T[], what: string, maxPages = Infinity, last: (item: T) => boolean = () => false) {
    const items: T[] = [];
    let url: string | null = path;
    for (let pages = 0; url && pages < maxPages; pages++) {
      const page = await this.readPage(url, auth, what);
      const picked = pick(page.body);
      items.push(...picked);
      url = page.next;
      if (picked.some(last)) break;
    }
    return { items, truncated: url !== null };
  }

  /** Every repository of every installation. */
  private async loadInstalled(): Promise<InstalledList> {
    const repositories = new Map<string, Installed>();
    let unlisted: GitHubError | undefined;
    const what = "Listing installed repositories failed";
    const { items: installations } = await this.paginate("/app/installations?per_page=100", this.appJwt(), (b) => b as { id: number; suspended_at?: string | null }[], what);
    // A suspended installation refuses tokens; its repositories are not schedulable until it is unsuspended.
    for (const { id } of installations.filter((i) => !i.suspended_at)) {
      try {
        // Listing needs only metadata: this token cannot touch Actions.
        const token = await this.installationToken(id, METADATA);
        const { items: repos } = await this.paginate("/installation/repositories?per_page=100", token, (b) => (b as { repositories: { id: number; full_name: string }[] }).repositories, what);
        for (const r of repos) repositories.set(repositoryKey(r.full_name), { id: r.id, fullName: r.full_name, installation: id });
      } catch (err) {
        // One installation's rate limit does not keep the others from being listed.
        if (!(err instanceof GitHubError) || err.retryAt === undefined) throw err;
        this.opts.log.warn(`${what}; using what was last known of one`, { installation: id, error: err });
        unlisted = err;
        for (const [name, r] of this.installed?.repositories ?? []) if (r.installation === id) repositories.set(name, r);
      }
    }
    const now = this.opts.now();
    // A list that lacks some is read again once the limit is over.
    return { repositories, loadedAt: unlisted ? Math.min(now, unlisted.retryAt! - INSTALLED_TTL_MS) : now, unlisted };
  }

  /** The list of installed repositories changed: the next caller reads it again, and a read in flight, which can predate that, is not kept. */
  invalidateInstalled(): void {
    if (this.installed) this.installed.loadedAt = -Infinity;
    this.loading = undefined;
    for (const key of this.pendingReads.keys()) {
      if (key.startsWith("app\n") || key.startsWith("inst\n")) this.pendingReads.delete(key);
    }
  }

  /** Read the list, shared by callers at the same moment, and keep it unless it was invalidated meanwhile. */
  private refreshInstalled(): Promise<InstalledList> {
    if (this.loading) return this.loading;
    const loading = this.loadInstalled()
      .then(async (list) => {
        if (this.loading === loading) {
          if (!list.unlisted) await this.opts.onInstalled?.([...list.repositories.values()].map((r) => r.fullName));
          if (this.loading === loading) this.installed = list;
        }
        return list;
      })
      .finally(() => {
        if (this.loading === loading) this.loading = undefined;
      });
    return (this.loading = loading);
  }

  /**
   * Installed repositories, cached for an hour or until GitHub reports a change. A failed refresh keeps the last good
   * list; with no list ever loaded, the error propagates.
   */
  private async installedList(refresh = false): Promise<InstalledList> {
    if (this.installed && !refresh && this.opts.now() - this.installed.loadedAt < INSTALLED_TTL_MS) return this.installed;
    try {
      return await this.refreshInstalled();
    } catch (err) {
      if (!this.installed) throw err;
      this.opts.log.warn("Refreshing installed repositories failed; using the last list", { error: err });
      return this.installed;
    }
  }

  /** The installed repository by name (case-insensitive), refreshing once on a miss. Null when not installed, and the rate limit when that is why it can't be told. */
  async resolve(repository: string): Promise<Installed | null> {
    for (const refresh of [false, true]) {
      const { repositories, unlisted } = await this.installedList(refresh);
      const found = repositories.get(repositoryKey(repository));
      if (found) return found;
      if (unlisted && this.opts.now() < unlisted.retryAt!) throw unlisted;
    }
    return null;
  }

  /** Repositories the App is installed on, as GitHub spells them. */
  async installedRepositories(): Promise<string[]> {
    const { repositories, unlisted } = await this.installedList();
    if (unlisted && !repositories.size) throw unlisted;
    return [...repositories.values()].map((r) => r.fullName).sort((a, b) => a.localeCompare(b));
  }

  /** The installed repository GitHub knows by this ID, or null. */
  async repositoryById(id: number): Promise<string | null> {
    return [...(await this.installedList()).repositories.values()].find((r) => r.id === id)?.fullName ?? null;
  }

  /** GitHub's spelling of an installed repository, or null when the App is not installed on it. */
  async canonicalRepository(repository: string): Promise<string | null> {
    return (await this.resolve(repository))?.fullName ?? null;
  }

  async installedOrThrow(repository: string): Promise<Installed> {
    const target = await this.resolve(repository);
    if (!target) throw new GitHubError(`GitHub App is not installed on ${repository}`, null);
    return target;
  }

  async get<T>(repository: string | Installed, path: string, what: string, permissions = ACTIONS_READ): Promise<T> {
    const target = typeof repository === "string" ? await this.installedOrThrow(repository) : repository;
    const token = await this.repositoryToken(target, permissions);
    return (await this.readPage(`${repoPath(target)}${path}`, token, what)).body as T;
  }

  /**
   * Runs a read that needs Contents: read. Null when the installation was not granted it:
   * GitHub refuses the token (422) or the read (403 that is not a rate limit).
   */
  async withContents<T>(read: () => Promise<T>): Promise<T | null> {
    try {
      return await read();
    } catch (err) {
      if (err instanceof GitHubError && err.retryAt === undefined && (err.status === 422 || err.status === 403)) return null;
      throw err;
    }
  }

  // The listing lifetime avoids a network trip. On expiry the pages revalidate through readPage.
  listing<T>(kind: string, repository: string, load: () => Promise<T>, ttl = LISTING_TTL_MS, loadedAt = this.opts.now()): Promise<T> {
    const now = this.opts.now();
    const key = `${kind}:${repositoryKey(repository)}`;
    const hit = this.listings.get(key);
    if (hit && now < hit.expiresAt && now - hit.loadedAt < ttl) return hit.value as Promise<T>;
    for (const [existingKey, entry] of this.listings) {
      if (now >= entry.expiresAt) this.listings.delete(existingKey);
    }
    const value = load();
    this.listings.set(key, { value, loadedAt, expiresAt: loadedAt + ttl });
    value.catch(() => this.listings.get(key)?.value === value && this.listings.delete(key));
    return value;
  }

  listingLoadedAt(kind: string, repository: string): number | undefined {
    return this.listings.get(`${kind}:${repositoryKey(repository)}`)?.loadedAt;
  }
}

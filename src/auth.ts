import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { DatabaseUnavailable } from "./database";
import { DAY_MS, HOUR_MS, MINUTE_MS, type Store, type TokenRow } from "./store";

export const SESSION_COOKIE = "gs_session";
// Legacy sessions without a provider refresh token retain their original expiry.
const SSO_SESSION_MS = 12 * HOUR_MS;
/** A session is renewed at most this often, so a request is rarely a database write; a short session renews by its half-life. */
const RENEW_EVERY_MS = DAY_MS;
const SSO_COOKIE = "gs_sso";
// This remembers a sign-in method, never an authorization or provider-session lifetime.
const SSO_HINT_SECONDS = 365 * 24 * 60 * 60;

const TOKEN_TOUCH_MS = MINUTE_MS;

/** How long before the provider's tokens expire they are renewed, and how long its last word on an account stands. */
const RENEW_BEFORE_MS = 30_000;
export const CHECKED_MS = MINUTE_MS;
/** How long one process alone may renew a session's tokens. The provider takes each refresh token once. */
const RENEWAL_CLAIM_MS = 30_000;
/** How long a request waits for the tokens another process is getting, and how often it looks. */
const RENEWAL_WAIT_MS = 5_000;
const RENEWAL_POLL_MS = 100;

const digest = (v: string) => createHash("sha256").update(v).digest();
export const digestHex = (v: string) => digest(v).toString("hex");

/** A new API token secret and the hash to store; the secret is never kept. */
export function mintTokenSecret(): { secret: string; hash: string } {
  const secret = `gsch_${randomBytes(32).toString("base64url")}`;
  return { secret, hash: digestHex(secret) };
}

/** How a UI session was created: the operator token, or an OIDC sign-in. */
export type Identity = { method: "token" } | { method: "oidc"; subject: string; name: string; email?: string; picture?: string };

/** Who is calling: the operator, by bearer token or UI session, or an API token. */
/** `scheduler` is the scheduler loop acting on the operator's settings, such as an automatic patch release. */
export type Principal = { kind: "operator"; via: "bearer" | "session" | "scheduler" } | { kind: "token"; token: TokenRow };

export function readCookie(req: Request, name: string): string | null {
  const cookie = req.headers.get("cookie") ?? "";
  const match = cookie.match(new RegExp(`(?:^|;\\s*)${name}=([A-Za-z0-9_-]+)`));
  return match?.[1] ?? null;
}

export function cookieHeader(
  name: string,
  value: string,
  opts: { maxAgeSeconds: number; secure: boolean; sameSite: "Strict" | "Lax"; path?: string },
): string {
  return `${name}=${value}; Path=${opts.path ?? "/"}; HttpOnly; SameSite=${opts.sameSite}; Max-Age=${opts.maxAgeSeconds}${opts.secure ? "; Secure" : ""}`;
}

export type ProviderSession = { issuer: string; clientId: string; accessToken: string; refreshToken: string; tokenExpires: number; checked: number };
type Session = Identity & { provider?: ProviderSession };
/** Result of asking the provider about a session: allowed, permanently refused, or an access token rejected early before local expiry. */
export type RecheckResult = "allowed" | "refused" | "expired";
/** Ask the provider whether an account may still sign in, after getting new tokens when `renew`. `save` says whether the session still stands. */
type Recheck = (session: ProviderSession, subject: string, renew: boolean, save: (updated: ProviderSession, renewed: boolean) => Promise<boolean>) => Promise<RecheckResult>;

/** A session the provider is to be asked about: as stored, and whether its tokens are to be renewed first. */
type Due = { stored: string; session: Extract<Identity, { method: "oidc" }>; provider: ProviderSession; recheck: Recheck; renew: boolean };

/** The provider can't be asked now, so whether the session still stands is not known. */
export class ProviderUnavailable extends Error {
  constructor() {
    super("Pocket ID verification is temporarily unavailable");
  }
}

const MAX_RATE_LIMIT_KEYS = 4096;

/** Bounded per-key sliding-window rate limiter using the injected clock. */
export class RateLimiter {
  private readonly entries = new Map<string, number[]>();

  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
    private readonly now: () => number,
  ) {}

  /** Record an attempt for `key` if under the limit; returns `null` when allowed or `Retry-After` seconds when limited. */
  take(key: string): number | null {
    const t = this.now();
    const hits = this.prune(key, t) ?? [];
    if (hits.length >= this.limit) {
      this.touch(key, hits);
      return Math.max(1, Math.ceil((hits[0]! + this.windowMs - t) / 1000));
    }
    if (hits.length === 0 && !this.entries.has(key) && this.entries.size >= MAX_RATE_LIMIT_KEYS) {
      this.evict(t);
    }
    hits.push(t);
    this.touch(key, hits);
    return null;
  }

  private touch(key: string, hits: number[]): void {
    this.entries.delete(key);
    this.entries.set(key, hits);
  }

  private prune(key: string, t: number): number[] | undefined {
    const hits = this.entries.get(key);
    if (!hits) return undefined;
    const cutoff = t - this.windowMs;
    let firstValid = 0;
    while (firstValid < hits.length && hits[firstValid]! <= cutoff) firstValid++;
    if (firstValid > 0) hits.splice(0, firstValid);
    if (hits.length === 0) {
      this.entries.delete(key);
      return undefined;
    }
    return hits;
  }

  private evict(t: number): void {
    const cutoff = t - this.windowMs;
    for (const [k, hits] of this.entries) {
      if (hits.length === 0 || hits[hits.length - 1]! <= cutoff) this.entries.delete(k);
    }
    while (this.entries.size >= MAX_RATE_LIMIT_KEYS) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }
}

export class Auth {
  private expected: Buffer;
  private checking = new Map<string, Promise<boolean>>();

  constructor(
    operatorToken: string,
    private cookieSecure: boolean,
    private now: () => number,
    private store: Store,
    private sessionMs: number,
    private recheck?: Recheck,
    private onSessionEnded?: (hash: string) => void,
  ) {
    this.expected = digest(operatorToken);
  }

  checkToken(candidate: string): boolean {
    return timingSafeEqual(digest(candidate), this.expected);
  }

  sessionHash(req: Request): string | null {
    const id = readCookie(req, SESSION_COOKIE);
    return id ? digestHex(id) : null;
  }

  async identity(req: Request): Promise<Identity | null> {
    const hash = this.sessionHash(req);
    const stored = hash && (await this.store.getSession(hash, this.now()));
    if (!stored) return null;
    const { provider: _provider, ...identity } = JSON.parse(stored) as Session;
    return identity;
  }

  async verifySession(hash: string): Promise<boolean> {
    const running = this.checking.get(hash);
    if (running) return running;
    const read = await this.read(hash);
    if (typeof read === "boolean") return read;
    // It reads the session again: a check that ended since may have replaced the tokens in this one.
    const check = this.checking.get(hash) ?? this.check(hash).finally(() => this.checking.delete(hash));
    this.checking.set(hash, check);
    return check;
  }

  private async verifiedSession(req: Request): Promise<boolean> {
    const hash = this.sessionHash(req);
    return hash ? this.verifySession(hash) : false;
  }

  /** Whether a session stands, or what to ask the provider with first. */
  private async read(hash: string): Promise<boolean | Due> {
    const stored = await this.store.getSession(hash, this.now());
    if (!stored) return false;
    const session = JSON.parse(stored) as Session;
    if (session.method !== "oidc") return true;
    if (!this.recheck) return false;
    if (!session.provider) return true;
    const renew = session.provider.tokenExpires <= this.now() + RENEW_BEFORE_MS;
    if (!renew && session.provider.checked + CHECKED_MS > this.now()) return true;
    return { stored, session, provider: session.provider, recheck: this.recheck, renew };
  }

  /**
   * Ask the provider whether a session still stands. Other processes may be asking about the same one, so only one at
   * a time renews its tokens, and what another has changed meanwhile is read again rather than overwritten or ended.
   */
  private async check(hash: string): Promise<boolean> {
    let expired: string | null = null;
    for (let waited = 0; waited <= RENEWAL_WAIT_MS; waited += RENEWAL_POLL_MS) {
      const read = await this.read(hash);
      if (typeof read === "boolean") return read;
      const renew = read.renew || read.stored === expired;
      const until = this.now() + RENEWAL_CLAIM_MS;
      if (!renew || (await this.store.claimRenewal(hash, read.stored, this.now(), until))) {
        const { outcome, stored } = await this.ask(hash, { ...read, renew }, until);
        if (outcome === "allowed") return true;
        if (outcome === "expired" && !renew) {
          expired = stored;
          continue;
        }
        // Refused with tokens another process has replaced says nothing about the session, which is then read again.
        if (await this.store.endRefusedSession(hash, stored, this.now())) {
          this.onSessionEnded?.(hash);
          return false;
        }
      }
      await Bun.sleep(RENEWAL_POLL_MS);
    }
    throw new ProviderUnavailable();
  }

  /** The provider's word on a session, and the session as this left it. `until` is when the claim to renew it ends. */
  private async ask(hash: string, { stored, session, provider, recheck, renew }: Due, until: number): Promise<{ outcome: RecheckResult; stored: string }> {
    const save = async (updated: ProviderSession, renewed: boolean) => {
      const identity = JSON.stringify({ ...session, provider: updated });
      // New tokens always go in: the ones they replace are used up. A check alone must not put back tokens another replaced.
      const saved = await this.store.updateSessionIdentity(hash, identity, this.now(), renewed ? null : stored);
      if (saved) stored = identity;
      return saved || (await this.store.getSession(hash, this.now())) !== null;
    };
    try {
      const outcome = await recheck(provider, session.subject, renew, save);
      return { outcome, stored };
    } catch (err) {
      throw err instanceof DatabaseUnavailable ? err : new ProviderUnavailable();
    } finally {
      // With the database away the claim lapses by itself.
      if (renew) await this.store.releaseRenewal(hash, until).catch(() => {});
    }
  }

  /** Who the request authenticated as, or null. A bearer is the operator token first, then an unrevoked API token. */
  async authenticate(req: Request): Promise<Principal | null> {
    const header = req.headers.get("authorization");
    if (header?.startsWith("Bearer ")) {
      const bearer = header.slice(7);
      if (this.checkToken(bearer)) return { kind: "operator", via: "bearer" };
      const token = await this.store.tokenByHash(digestHex(bearer));
      if (!token) return null;
      await this.store.touchToken(token, this.now(), TOKEN_TOUCH_MS);
      return { kind: "token", token };
    }
    return await this.verifiedSession(req) ? { kind: "operator", via: "session" } : null;
  }

  private cookie(value: string, maxAgeSeconds: number): string {
    return cookieHeader(SESSION_COOKIE, value, { maxAgeSeconds, secure: this.cookieSecure, sameSite: "Lax" });
  }

  /** How this browser signs in when it has no session: "sso" after an SSO sign-in, "manual" after sign-out, token sign-in or a failed SSO attempt, "fresh" before either. */
  signInChoice(req: Request): "sso" | "manual" | "fresh" {
    const value = readCookie(req, SSO_COOKIE);
    return value === "1" ? "sso" : value === "0" ? "manual" : "fresh";
  }

  ssoCookie(remember: boolean): string {
    return cookieHeader(SSO_COOKIE, remember ? "1" : "0", { maxAgeSeconds: SSO_HINT_SECONDS, secure: this.cookieSecure, sameSite: "Lax" });
  }

  private sessionHeaders(cookie: string, rememberSso: boolean): Headers {
    const headers = new Headers();
    headers.append("Set-Cookie", cookie);
    headers.append("Set-Cookie", this.ssoCookie(rememberSso));
    return headers;
  }

  async startSession(identity: Identity, provider?: ProviderSession): Promise<Headers> {
    const id = randomBytes(32).toString("base64url");
    const lasts = identity.method === "oidc" ? (provider ? 30 * RENEW_EVERY_MS : SSO_SESSION_MS) : this.sessionMs;
    await this.store.insertSession(digestHex(id), JSON.stringify({ ...identity, provider }), this.now() + lasts, this.now());
    return this.sessionHeaders(this.cookie(id, lasts / 1000), identity.method === "oidc");
  }

  /**
   * A request keeps an operator-token session going: its full length starts again from now. The cookie to send
   * back, or null when there is no such live session or it was renewed lately. Single sign-on sessions have a fixed expiry.
   */
  async renewSession(req: Request): Promise<string | null> {
    const id = readCookie(req, SESSION_COOKIE);
    if ((await this.identity(req))?.method !== "token") return null;
    const now = this.now();
    const every = Math.min(RENEW_EVERY_MS, this.sessionMs / 2);
    if (!id || !(await this.store.renewSession(digestHex(id), now, now + this.sessionMs, now + this.sessionMs - every))) return null;
    return this.cookie(id, this.sessionMs / 1000);
  }

  async endSession(req: Request): Promise<Headers> {
    const hash = this.sessionHash(req);
    if (hash) {
      await this.store.deleteSession(hash);
      this.onSessionEnded?.(hash);
    }
    return this.sessionHeaders(this.cookie("", 0), false);
  }
}

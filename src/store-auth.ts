import type { Raw } from "./database";
import type { Change, StoreCore } from "./store-core";

/** What a permission reaches: nothing, the schedules this token created, or every schedule in its repositories. */
type Scope = "none" | "own" | "all";
export type Permissions = { read: Scope; create: boolean; edit: Scope; pause: Scope; trigger: Scope; delete: Scope; attempts: Scope; runs: boolean; manageRuns: boolean; release: boolean; flagOwner: boolean; relay: boolean };
export const NO_PERMISSIONS: Permissions = { read: "none", create: false, edit: "none", pause: "none", trigger: "none", delete: "none", attempts: "none", runs: false, manageRuns: false, release: false, flagOwner: false, relay: false };

export const LIMIT_KEYS = ["minIntervalMinutes", "maxSchedules", "triggerCooldownMinutes"] as const;
/** What the operator set for one token. An absent key means unlimited. */
export type TokenLimits = Partial<Record<(typeof LIMIT_KEYS)[number], number>>;

export type TokenFields = {
  name: string;
  permissions: Permissions;
  /** Null means every repository the GitHub App is installed on. */
  repositories: string[] | null;
  limits: TokenLimits;
};

/** An unrevoked API token. Its hash stays in the database and never enters a row. */
export type TokenRow = TokenFields & { id: number; createdAt: number; lastUsedAt: number | null };

/** What a sign-in waits for: the provider's answer, or the app to redeem its hand-off. */
export type SignInKind = "login" | "handoff";

/** A live session row's stored identity JSON and expiry timestamp. */
export type SessionRecord = { identity: string; expiresAt: number };

const TOKEN_COLUMNS = `id, name, permissions, repositories, limits, created_at AS "createdAt", last_used_at AS "lastUsedAt"`;

/** What a page shows of a token: itself, and its name on the schedules it created. With its ID, the token's open streams end. */
const tokenAndCreator = (id: number): Change[] => [{ resource: "tokens", id }, { resource: "schedules" }];

function token(raw: Raw): TokenRow {
  return {
    ...(raw as TokenRow),
    permissions: { ...NO_PERMISSIONS, ...JSON.parse(raw.permissions as string) },
    repositories: raw.repositories === null ? null : JSON.parse(raw.repositories as string),
    limits: JSON.parse(raw.limits as string),
  };
}

export class AuthStore {
  constructor(private readonly core: StoreCore) {}

  // Sign-ins and sessions

  /** Drop the sessions and sign-ins that have expired. */
  async dropExpired(now: number): Promise<void> {
    await this.core.run("DELETE FROM relay_replays WHERE at < ?", now - 30 * 86400_000);
    await this.core.run("DELETE FROM sessions WHERE expires_at <= ?", now);
    await this.core.run("DELETE FROM sign_ins WHERE expires_at <= ?", now);
  }

  /** Keep a sign-in until it is taken or expires, refusing new entries once `most` unexpired ones of its kind already wait. */
  async saveSignIn(kind: SignInKind, keyHash: string, contents: string, expiresAt: number, now: number, most: number): Promise<boolean> {
    return this.core.locked(async () => {
      await this.dropExpired(now);
      const { n } = await this.core.get("SELECT COUNT(*) AS n FROM sign_ins WHERE kind = ?", kind) as { n: number };
      if (n >= most) return false;
      await this.core.run("INSERT INTO sign_ins (key_hash, kind, contents, expires_at) VALUES (?, ?, ?, ?)", keyHash, kind, contents, expiresAt);
      return true;
    });
  }

  /** The contents of a sign-in, which nobody gets again; null when there is none, or it expired. */
  async takeSignIn(kind: SignInKind, keyHash: string, now: number): Promise<string | null> {
    const row = await this.core.get(`DELETE FROM sign_ins WHERE key_hash = ? AND kind = ? RETURNING contents, expires_at AS "expiresAt"`, keyHash, kind) as { contents: string; expiresAt: number } | null;
    return row && row.expiresAt > now ? row.contents : null;
  }

  /** Stores a session and drops expired ones. */
  async insertSession(idHash: string, identity: string, expiresAt: number, now: number): Promise<void> {
    await this.dropExpired(now);
    await this.core.run("INSERT INTO sessions (id_hash, identity, expires_at) VALUES (?, ?, ?)", idHash, identity, expiresAt);
  }

  /** The session's identity JSON and expiry, or null when it is unknown or expired. */
  async getSession(idHash: string, now: number): Promise<SessionRecord | null> {
    return (await this.core.get(`SELECT identity, expires_at AS "expiresAt" FROM sessions WHERE id_hash = ? AND expires_at > ?`, idHash, now)) as SessionRecord | null;
  }

  /** Replace a live session's identity JSON, only while it is still `was` when that is given. True when it did. */
  async updateSessionIdentity(idHash: string, identity: string, now: number, was: string | null = null): Promise<boolean> {
    return (await this.core.run("UPDATE sessions SET identity = ?1 WHERE id_hash = ?2 AND expires_at > ?3 AND identity = COALESCE(?4, identity)", identity, idHash, now, was)) === 1;
  }

  /** Be the one to renew a session's provider tokens until `until`. False when another is, or the session is no longer `was`. */
  async claimRenewal(idHash: string, was: string, now: number, until: number): Promise<boolean> {
    return (await this.core.run("UPDATE sessions SET renewing_until = ? WHERE id_hash = ? AND identity = ? AND expires_at > ? AND renewing_until <= ?", until, idHash, was, now, now)) === 1;
  }

  /** Give up the claim made `until` then, so the next request need not wait for it. */
  async releaseRenewal(idHash: string, until: number): Promise<void> {
    await this.core.run("UPDATE sessions SET renewing_until = 0 WHERE id_hash = ? AND renewing_until = ?", idHash, until);
  }

  /** End a session the provider refused, unless it is no longer `was` or is being renewed. True when it ended. */
  async endRefusedSession(idHash: string, was: string, now: number): Promise<boolean> {
    return (await this.core.write(
      [{ resource: "sessions", key: idHash, by: this.core.copy }],
      "DELETE FROM sessions WHERE id_hash = ? AND identity = ? AND renewing_until <= ?",
      idHash, was, now,
    )) === 1;
  }

  /** Move a live session's expiry out to `expiresAt`, unless it already runs past `unless`. True when it moved. */
  async renewSession(idHash: string, now: number, expiresAt: number, unless: number): Promise<boolean> {
    return (await this.core.run("UPDATE sessions SET expires_at = ? WHERE id_hash = ? AND expires_at > ? AND expires_at <= ?", expiresAt, idHash, now, unless)) === 1;
  }

  async deleteSession(idHash: string): Promise<void> {
    await this.core.write([{ resource: "sessions", key: idHash, by: this.core.copy }], "DELETE FROM sessions WHERE id_hash = ?", idHash);
  }

  // API tokens: every read and write below sees only unrevoked tokens.

  async listTokens(): Promise<TokenRow[]> {
    return (await this.core.all(`SELECT ${TOKEN_COLUMNS} FROM api_tokens WHERE revoked_at IS NULL ORDER BY name, id`)).map((r) => token(r));
  }

  async getToken(id: number): Promise<TokenRow | null> {
    const raw = await this.core.get(`SELECT ${TOKEN_COLUMNS} FROM api_tokens WHERE id = ? AND revoked_at IS NULL`, id);
    return raw ? token(raw) : null;
  }

  async tokenByHash(hash: string): Promise<TokenRow | null> {
    const raw = await this.core.get(`SELECT ${TOKEN_COLUMNS} FROM api_tokens WHERE token_hash = ? AND revoked_at IS NULL`, hash);
    return raw ? token(raw) : null;
  }

  async insertToken(f: TokenFields, hash: string, now: number): Promise<TokenRow> {
    return this.core.locked(async () => {
      const raw = await this.core.get(
        `INSERT INTO api_tokens (name, token_hash, permissions, repositories, limits, created_at) VALUES (?, ?, ?, ?, ?, ?) RETURNING ${TOKEN_COLUMNS}`,
        f.name, hash, JSON.stringify(f.permissions), f.repositories && JSON.stringify(f.repositories), JSON.stringify(f.limits), now,
      );
      this.core.changed({ resource: "tokens" });
      return token(raw!);
    });
  }

  async updateToken(id: number, f: TokenFields): Promise<void> {
    await this.core.write(tokenAndCreator(id),
      "UPDATE api_tokens SET name = ?, permissions = ?, repositories = ?, limits = ? WHERE id = ? AND revoked_at IS NULL",
      f.name, JSON.stringify(f.permissions), f.repositories && JSON.stringify(f.repositories), JSON.stringify(f.limits), id,
    );
  }

  async setTokenHash(id: number, hash: string): Promise<void> {
    await this.core.write([{ resource: "tokens", id }], "UPDATE api_tokens SET token_hash = ? WHERE id = ? AND revoked_at IS NULL", hash, id);
  }

  async revokeToken(id: number, now: number): Promise<boolean> {
    return (await this.core.write(tokenAndCreator(id), "UPDATE api_tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL", now, id)) === 1;
  }

  /** Record a use, unless one was recorded within the interval. Most uses were, and then nothing waits for the write lock. */
  async touchToken({ id, lastUsedAt }: Pick<TokenRow, "id" | "lastUsedAt">, now: number, minIntervalMs: number): Promise<void> {
    if (lastUsedAt !== null && lastUsedAt > now - minIntervalMs) return;
    await this.core.write([{ resource: "tokens" }], "UPDATE api_tokens SET last_used_at = ? WHERE id = ? AND (last_used_at IS NULL OR last_used_at <= ?)", now, id, now - minIntervalMs);
  }

  // Operator connections

  async getConnections(): Promise<string | null> {
    return ((await this.core.get("SELECT contents FROM connections")) as Raw | null)?.contents as string ?? null;
  }

  async setConnections(contents: string): Promise<void> {
    await this.core.write([{ resource: "connections" }, { resource: "connections", by: this.core.copy }],
      "INSERT INTO connections (id, contents) VALUES (1, ?) ON CONFLICT (id) DO UPDATE SET contents = excluded.contents", contents);
  }
}

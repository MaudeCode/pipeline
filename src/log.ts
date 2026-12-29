type Level = "debug" | "info" | "warn" | "error";
type Sink = (line: string) => void;

const SENSITIVE_KEY = /token|authorization|secret|password|private.?key|jwt|cookie/i;
const REDACTED = "[redacted]";
/** The app keeps only hashes of API tokens, so it can't register their secrets; it recognizes them instead. */
const API_TOKEN_SECRET = /gsch_[A-Za-z0-9_-]{43}/g;
/** Pattern fallback so expired ephemeral GitHub installation tokens and JWTs are still scrubbed if logged later. */
const GITHUB_TOKEN_SECRET = /\bghs_[A-Za-z0-9_]{20,}\b/g;
const JWT_SECRET = /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{20,}(?![A-Za-z0-9_-])/g;
/** Scrub credentials embedded in Postgres URLs even when normalized or lacking registered query parameters. */
const POSTGRES_URL_SECRET = /(postgres(?:ql)?:\/\/[^:/@?#\s]*:)([^/?#\s]+)@/gi;

/**
 * JSON-lines logger. Every record passes through `redact`, the single chokepoint
 * that strips registered secret values, token patterns and sensitive-looking keys.
 */
export class Logger {
  private secrets = new Map<string, number>();
  private nextExpiry = Infinity;

  constructor(
    private sink: Sink = (line) => process.stdout.write(`${line}\n`),
    private now: () => number = Date.now,
  ) {}

  private prune(at = this.now()): void {
    if (at < this.nextExpiry) return;
    let soonest = Infinity;
    for (const [secret, expiresAt] of this.secrets) {
      if (expiresAt <= at) this.secrets.delete(secret);
      else if (expiresAt < soonest) soonest = expiresAt;
    }
    this.nextExpiry = soonest;
  }

  /** Register a secret value; it is scrubbed from every later log record until `expiresAt` (permanent by default). */
  addSecret(value: string | undefined, expiresAt = Infinity): void {
    if (!value || value.length < 8) return;
    const at = this.now();
    if (this.nextExpiry !== Infinity) this.prune(at);
    const limit = Number.isNaN(expiresAt) ? Infinity : expiresAt;
    const existing = this.secrets.get(value);
    const next = existing === undefined ? limit : Math.max(existing, limit);
    if (next <= at) return;
    this.secrets.set(value, next);
    if (next < this.nextExpiry) this.nextExpiry = next;
  }

  redact(value: unknown): unknown {
    if (this.nextExpiry !== Infinity) this.prune();
    return this.redactValue(value);
  }

  private redactValue(value: unknown): unknown {
    if (typeof value === "string") {
      let out = value
        .replace(API_TOKEN_SECRET, REDACTED)
        .replace(GITHUB_TOKEN_SECRET, REDACTED)
        .replace(JWT_SECRET, REDACTED)
        .replace(POSTGRES_URL_SECRET, `$1${REDACTED}@`);
      for (const secret of this.secrets.keys()) {
        if (out.includes(secret)) out = out.replaceAll(secret, REDACTED);
      }
      return out;
    }
    if (value instanceof Error) return this.redactValue(value.message);
    if (Array.isArray(value)) return value.map((v) => this.redactValue(v));
    if (value && typeof value === "object") {
      return Object.fromEntries(
        Object.entries(value).map(([k, v]) => [k, SENSITIVE_KEY.test(k) ? REDACTED : this.redactValue(v)]),
      );
    }
    return value;
  }

  log(level: Level, msg: string, fields: Record<string, unknown> = {}): void {
    const record = this.redact({ ...fields, ts: new Date(this.now()).toISOString(), level, msg });
    this.sink(JSON.stringify(record));
  }

  info(msg: string, fields?: Record<string, unknown>) {
    this.log("info", msg, fields);
  }
  warn(msg: string, fields?: Record<string, unknown>) {
    this.log("warn", msg, fields);
  }
  error(msg: string, fields?: Record<string, unknown>) {
    this.log("error", msg, fields);
  }
}

/**
 * Register a database URL plus its raw and URL-decoded password components as permanent secrets.
 * `Logger.addSecret` enforces the 8-character minimum for standalone values; embedded URL credentials
 * are still scrubbed by `POSTGRES_URL_SECRET`.
 */
export function registerDatabaseSecret(log: Logger, databaseUrl: string | null | undefined): void {
  if (!databaseUrl) return;
  log.addSecret(databaseUrl);
  let password: string;
  try {
    password = new URL(databaseUrl).password;
  } catch {
    return;
  }
  if (!password) return;
  log.addSecret(password);
  try {
    const decoded = decodeURIComponent(password);
    if (decoded !== password) log.addSecret(decoded);
  } catch {
    // Malformed percent-encoding; the raw password component is already registered.
  }
}

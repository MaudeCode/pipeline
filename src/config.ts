import { X509Certificate, createPrivateKey, type KeyObject } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseSshKey, type TagSigner } from "./signing";
import { DAY_MS } from "./store-core";
import { repositoryKey, sameRepository } from "./validation";

export type Config = {
  /** Release version baked into the image; 0.0.0-dev outside a release build. */
  version: string;
  host: string;
  port: number;
  dataDir: string;
  /** The SQLite database, used when `databaseUrl` is null. */
  dbPath: string;
  /** The Postgres database. Its password is in it, so it goes in no log or error. */
  databaseUrl: string | null;
  operatorToken: string;
  cookieSecure: boolean;
  tickSeconds: number;
  /** How long a copy told to stop goes on serving while `/readyz` says it is leaving, so a load balancer sends it nothing more. */
  stopDelayMs: number;
  /** How long a UI session lasts without a visit. Each visit starts the count again. */
  sessionMs: number;
  dispatchTimeoutMs: number;
  fakeGitHub: boolean;
  /** How long the fake GitHub takes to answer, so loading states show as they do against the real one. */
  fakeGitHubLatencyMs: number;
  /** Where failed, missed and unclear runs are reported; null when Cowtail is not set up. */
  cowtail: CowtailConfig | null;
  cleanupToken?: string;
  kanvil: { url: string; token: string } | null;
  /** External base URL from PUBLIC_URL when valid, without a trailing slash; null when unset. */
  publicUrl: string | null;
  /** Apple Developer Team ID for serving /.well-known/apple-app-site-association; null when unset. */
  iosAppleTeamId: string | null;
  /** Pocket ID (or any OIDC provider) sign-in; null when OIDC_ISSUER_URL is unset. */
  oidc: OidcConfig | null;
  relay: { host: string; publicUrl?: string; token: string; ca: string; ports: [number, number] } | null;
  apple: AppleApp[];
  builds: { audience: string; apps: BuildApp[] } | null;
  github: {
    apiUrl: string;
    appId: string;
    privateKey: string;
    /** Signs the release tags it cuts; null when TAG_SIGNING_KEY is unset. */
    tagSigner: TagSigner | null;
  };
};

export type OidcConfig = {
  issuer: URL;
  clientId: string;
  clientSecret: string;
  /** External base URL; the redirect URI is PUBLIC_URL + /auth/oidc/callback. */
  publicUrl: string;
  allowedGroups: string[];
};

export type CowtailConfig = {
  /** Cowtail's base URL, without a trailing slash. */
  url: string;
  /** The Pipeline source's token. */
  token: string;
  /** PUBLIC_URL, for links back to the schedule; null when unset. */
  publicUrl: string | null;
};

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** HTTPS, or plain HTTP to a loopback host (local runs and tests). */
export function isSecureOrLoopback(url: URL): boolean {
  return url.protocol === "https:" || (url.protocol === "http:" && LOOPBACK.has(url.hostname));
}

export function parseUrl(value: string | undefined): URL | null {
  try {
    return value ? new URL(value) : null;
  } catch {
    return null;
  }
}

/** Parse an HTTPS-or-loopback URL. Records an error when `errors` is given. */
function requireBaseUrl(
  raw: string | undefined,
  name?: string,
  errors?: string[],
  allow?: (url: URL) => boolean,
): URL | null {
  const url = parseUrl(raw?.trim());
  if (!url || (!isSecureOrLoopback(url) && !allow?.(url))) {
    if (errors && name) errors.push(`${name} must be an https URL`);
    return null;
  }
  return url;
}

/** Parse an HTTPS-or-loopback base URL and strip trailing slashes. Records an error when `errors` is given. */
export function normalizeBaseUrl(
  raw: string | undefined,
  name?: string,
  errors?: string[],
  allow?: (url: URL) => boolean,
): string | null {
  const url = requireBaseUrl(raw, name, errors, allow);
  return url ? url.origin + url.pathname.replace(/\/+$/, "") : null;
}

function loadOidc(env: Env, errors: string[]): OidcConfig | null {
  const names = ["OIDC_ISSUER_URL", "OIDC_CLIENT_ID", "OIDC_CLIENT_SECRET", "PUBLIC_URL", "OIDC_ALLOWED_GROUPS"];
  const before = errors.length;
  const clientSecret = secret(env, "OIDC_CLIENT_SECRET", errors);
  if (errors.length > before) return null;
  const values: Record<string, string | undefined> = {
    OIDC_ISSUER_URL: env.OIDC_ISSUER_URL?.trim() || undefined,
    OIDC_CLIENT_ID: env.OIDC_CLIENT_ID?.trim() || undefined,
    OIDC_CLIENT_SECRET: clientSecret,
    PUBLIC_URL: env.PUBLIC_URL?.trim() || undefined,
    OIDC_ALLOWED_GROUPS: env.OIDC_ALLOWED_GROUPS?.trim() || undefined,
  };
  const oidcSet = names.filter((n) => n !== "PUBLIC_URL" && values[n] !== undefined);
  if (oidcSet.length === 0) return null;
  const missing = names.filter((n) => values[n] === undefined);
  if (missing.length) {
    errors.push(`OIDC sign-in is partially configured; also set ${missing.map((n) => (n === "OIDC_CLIENT_SECRET" ? "OIDC_CLIENT_SECRET (or OIDC_CLIENT_SECRET_FILE)" : n)).join(", ")}`);
    return null;
  }
  const issuer = requireBaseUrl(values.OIDC_ISSUER_URL, "OIDC_ISSUER_URL", errors);
  const publicUrl = normalizeBaseUrl(values.PUBLIC_URL, "PUBLIC_URL", errors);
  const allowedGroups = values.OIDC_ALLOWED_GROUPS!.split(",").map((g) => g.trim()).filter(Boolean);
  if (allowedGroups.length === 0) errors.push("OIDC_ALLOWED_GROUPS must list at least one group");
  if (!issuer || !publicUrl) return null;
  return {
    issuer,
    clientId: values.OIDC_CLIENT_ID!,
    clientSecret: clientSecret!,
    publicUrl,
    allowedGroups,
  };
}

type Env = Record<string, string | undefined>;

/** DATABASE_URL, or null for SQLite. One that is set and empty is a mistake, not a choice of SQLite. */
export function loadDatabaseUrl(env: Env, errors: string[]): string | null {
  const before = errors.length;
  const url = secret(env, "DATABASE_URL", errors);
  if (errors.length > before) return null;
  if (url === undefined) {
    if (env.DATABASE_URL === undefined && env.DATABASE_URL_FILE === undefined) return null;
    errors.push("DATABASE_URL (or DATABASE_URL_FILE) must be a postgres:// URL");
    return null;
  }
  if (!["postgres:", "postgresql:"].includes(parseUrl(url)?.protocol ?? "")) errors.push("DATABASE_URL (or DATABASE_URL_FILE) must be a postgres:// URL");
  return url;
}

/** Optional bearer services use the same transport and secret-file rules. */
function service(env: Env, errors: string[], name: "COWTAIL" | "KANVIL") {
  const raw = env[`${name}_URL`]?.trim();
  const before = errors.length;
  const token = secret(env, `${name}_TOKEN`, errors);
  if (errors.length > before) return null;
  if (!raw && !token) return null;
  if (!raw || !token) {
    const missing = raw ? `${name}_TOKEN (or ${name}_TOKEN_FILE)` : `${name}_URL`;
    errors.push(`${name === "COWTAIL" ? "Cowtail notifications are" : "Kanvil is"} partially configured; also set ${missing}`);
    return null;
  }
  const url = normalizeBaseUrl(raw, `${name}_URL`, errors);
  if (!url) return null;
  return { url, token };
}

function loadPublicUrl(env: Env): string | null {
  return normalizeBaseUrl(env.PUBLIC_URL);
}

function loadIosAppleTeamId(env: Env, errors: string[]): string | null {
  const raw = env.IOS_APPLE_TEAM_ID?.trim();
  if (!raw) return null;
  if (!/^[A-Z0-9]{10}$/.test(raw)) {
    errors.push("IOS_APPLE_TEAM_ID must be a 10-character uppercase alphanumeric Apple Team ID");
    return null;
  }
  return raw;
}

function loadCowtail(env: Env, errors: string[]): CowtailConfig | null {
  const cowtail = service(env, errors, "COWTAIL");
  if (!cowtail) return null;
  return { ...cowtail, publicUrl: loadPublicUrl(env) };
}

/** `NAME` or the contents of the file named by `NAME_FILE`. */
function secret(env: Env, name: string, errors: string[]): string | undefined {
  const file = env[`${name}_FILE`];
  if (file) {
    try {
      return readFileSync(file, "utf8").trim();
    } catch (err) {
      const { code, message } = err as { code?: unknown; message?: string };
      errors.push(`${name}_FILE could not be read: ${typeof code === "string" && code ? code : message ?? String(err)}`);
      return undefined;
    }
  }
  return env[name]?.trim() || undefined;
}

function positive(env: Env, name: string, fallback: number, errors: string[], orZero = false): number {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0 || (n === 0 && !orZero)) errors.push(`${name} must be a positive number${orZero ? " or 0" : ""}`);
  return n;
}

/** The key and identity release tags are signed with: all three settings, or none. */
function loadTagSigner(env: Env, errors: string[]): TagSigner | null {
  const before = errors.length;
  const key = secret(env, "TAG_SIGNING_KEY", errors);
  if (errors.length > before) return null;
  const name = env.TAG_SIGNER_NAME?.trim();
  const email = env.TAG_SIGNER_EMAIL?.trim();
  if (!key && !name && !email) return null;
  if (!key || !name || !email) {
    errors.push("Tag signing is partially configured; set TAG_SIGNING_KEY (or TAG_SIGNING_KEY_FILE), TAG_SIGNER_NAME and TAG_SIGNER_EMAIL");
    return null;
  }
  // These go into the tag's "tagger" line as written.
  if (/[<>\n]/.test(name)) errors.push("TAG_SIGNER_NAME must not contain <, > or a line break");
  if (!/^[^<>\s@]+@[^<>\s@]+$/.test(email)) errors.push("TAG_SIGNER_EMAIL must be an email address");
  const parsed = parseSshKey(key);
  if (!parsed) errors.push("TAG_SIGNING_KEY (or TAG_SIGNING_KEY_FILE) must be an OpenSSH ed25519 private key without a passphrase");
  return parsed && { name, email, ...parsed };
}

/** One private Caddy host, with a listener per gateway and a token per Pipeline copy. */
function loadRelay(env: Env, errors: string[]): Config["relay"] {
  const host = env.RELAY_HOST?.trim();
  const before = errors.length;
  const token = secret(env, "RELAY_TOKEN", errors);
  const ca = secret(env, "RELAY_CA", errors);
  if (errors.length > before) return null;
  const raw = env.RELAY_PUBLIC_URL?.trim();
  if (host === undefined && token === undefined && ca === undefined && raw === undefined) return null;
  const url = parseUrl(raw);
  if (raw !== undefined && (!url || !isSecureOrLoopback(url) || url.href !== url.origin + "/")) {
    errors.push("RELAY_PUBLIC_URL must be an HTTPS origin without a path or credentials");
  }
  try {
    if (!host || host.length > 253 || !host.split(".").every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label)) ||
        !token || !/^[!-~]{32,256}$/.test(token) || !ca || !new X509Certificate(ca).ca) throw new Error();
    return { host, publicUrl: url?.origin, token, ca, ports: [11443, 12443] };
  } catch {
    errors.push("Relay requires RELAY_HOST (DNS name only), RELAY_TOKEN and RELAY_CA (private root certificate)");
    return null;
  }
}

export class ConfigError extends Error {}

export function loadConfig(env: Env = process.env): Config {
  const errors: string[] = [];
  const fakeGitHub = env.FAKE_GITHUB === "1";
  const beforeOperator = errors.length;
  const operatorToken = secret(env, "OPERATOR_TOKEN", errors) ?? "";
  if (errors.length === beforeOperator && operatorToken.length < 16) errors.push("OPERATOR_TOKEN (or OPERATOR_TOKEN_FILE) must be at least 16 characters");

  // Fail closed: silently ignoring an old allowlist would widen what an upgraded deployment can dispatch to.
  if (env.GITHUB_REPOSITORIES !== undefined) {
    errors.push(
      "GITHUB_REPOSITORIES is no longer supported. Schedulable repositories are the ones the GitHub App is installed on; restrict them in the App's installation settings and remove this variable",
    );
  }

  const appId = env.GITHUB_APP_ID?.trim() ?? "";
  const beforeKey = errors.length;
  const privateKey = secret(env, "GITHUB_APP_PRIVATE_KEY", errors) ?? "";
  if (!fakeGitHub) {
    if (!/^\d+$/.test(appId)) errors.push("GITHUB_APP_ID must be the numeric GitHub App ID");
    if (errors.length === beforeKey && !privateKey.includes("PRIVATE KEY")) errors.push("GITHUB_APP_PRIVATE_KEY (or GITHUB_APP_PRIVATE_KEY_FILE) must be a PEM private key");
  }

  const dataDir = env.DATA_DIR ?? "./data";
  const databaseUrl = loadDatabaseUrl(env, errors);
  const cookieSecure = env.COOKIE_SECURE !== "false";
  const apiUrl = normalizeBaseUrl(
    env.GITHUB_API_URL === undefined ? "https://api.github.com" : env.GITHUB_API_URL,
    "GITHUB_API_URL",
    errors,
    (u) => !cookieSecure && u.protocol === "http:" && u.hostname === "host.docker.internal",
  );
  const config: Config = {
    version: env.PIPELINE_VERSION || "0.0.0-dev",
    host: env.HOST ?? "0.0.0.0",
    port: env.PORT === "0" ? 0 : positive(env, "PORT", 8080, errors),
    dataDir,
    dbPath: join(dataDir, "scheduler.sqlite"),
    databaseUrl,
    operatorToken,
    cookieSecure,
    tickSeconds: positive(env, "TICK_SECONDS", 15, errors),
    // On SQLite there is no other copy to send anyone to.
    stopDelayMs: positive(env, "STOP_DELAY_SECONDS", databaseUrl === null ? 0 : 5, errors, true) * 1000,
    sessionMs: positive(env, "SESSION_DAYS", 30, errors) * DAY_MS,
    dispatchTimeoutMs: positive(env, "DISPATCH_TIMEOUT_SECONDS", 15, errors) * 1000,
    fakeGitHub,
    fakeGitHubLatencyMs: Math.max(Number(env.FAKE_GITHUB_LATENCY_MS) || 0, 0),
    relay: loadRelay(env, errors),
    cowtail: loadCowtail(env, errors),
    builds: loadBuilds(env, errors),
    apple: fakeGitHub ? [] : loadApple(env, errors),
    cleanupToken: secret(env, "KANVIL_CLEANUP_TOKEN", errors),
    kanvil: service(env, errors, "KANVIL"),
    publicUrl: loadPublicUrl(env),
    iosAppleTeamId: loadIosAppleTeamId(env, errors),
    oidc: loadOidc(env, errors),
    github: {
      apiUrl: apiUrl ?? "",
      appId,
      privateKey,
      tagSigner: loadTagSigner(env, errors),
    },
  };
  for (const app of config.apple) {
    const build = config.builds?.apps.find(b => sameRepository(b.repository, app.repository) || b.appId === app.appId);
    if (app.cleanup && (!build || !config.kanvil || (app.cleanup.mode === "live" && !config.cleanupToken))) {
      errors.push("Apple cleanup requires matching BUILD_WORKFLOWS, Kanvil access and a KANVIL_CLEANUP_TOKEN for live delivery");
    }
    if (build && (!sameRepository(build.repository, app.repository) || build.appId !== app.appId ||
        build.bundleId !== app.bundleId || build.platform !== app.platform)) errors.push("BUILD_WORKFLOWS must agree with APPLE_APPS");
  }
  if (errors.length) throw new ConfigError(`Invalid configuration:\n- ${errors.join("\n- ")}`);
  return config;
}

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export type AppleApp = {
  cleanup?: { projectId: string; mode: "shadow" | "live"; scope: string };
  repository: string; appId: string; bundleId: string; platform: "IOS"; storefront: string;
  /** Both empty: every external group with a public link counts. */
  groupId: string; publicLink: string; webhookSecrets: string[]; changelog?: string;
  issuerId: string; keyId: string; key: KeyObject;
  /** Persisted observations of another app, group or country must never answer this configuration. */
  scope: string;
};

/** Persisted distribution and release notes need the app identity, never the credentials for polling Apple. */
export type AppleObserver = Pick<AppleApp, "repository" | "scope" | "appId" | "bundleId" | "platform" | "storefront" | "groupId" | "changelog" | "cleanup">;

/** An App Store Connect team key, or null for anything else. */
export function appleKey(pem: string): KeyObject | null {
  try {
    const key = createPrivateKey(pem);
    return key.asymmetricKeyType === "ec" && key.asymmetricKeyDetails?.namedCurve === "prime256v1" ? key : null;
  } catch {
    return null;
  }
}

function loadApple(env: Env, errors: string[]): AppleApp[] {
  const raw = secret(env, "APPLE_APPS", errors);
  if (raw === undefined) return [];
  try {
    const apps = JSON.parse(raw);
    const before = errors.length;
    const accountsRaw = secret(env, "APPLE_ACCOUNTS", errors);
    if (errors.length > before) return [];
    const accounts = JSON.parse(accountsRaw ?? "");
    const unique = new Set<string>();
    if (!Array.isArray(apps)) throw new Error();
    return apps.map(({ repository, appId, bundleId, platform, storefront, account, groupId, publicLink, webhookSecret, changelog, cleanup }) => {
      if (cleanup !== undefined && (!cleanup || typeof cleanup.projectId !== "string" || !UUID.test(cleanup.projectId) ||
          (cleanup.mode !== "shadow" && cleanup.mode !== "live") || typeof cleanup.scope !== "string" ||
          !/^[a-z][a-z0-9_-]{0,39}$/.test(cleanup.scope))) throw new Error();
      const { issuerId, keyId, privateKey } = accounts[account];
      if (![repository, appId, bundleId, storefront, account, groupId, publicLink, webhookSecret, issuerId, keyId, privateKey]
        .every(value => typeof value === "string" && value.trim() && !value.includes("\0")) ||
        !/^[\w.-]+\/[\w.-]+$/.test(repository) || !/^\d+$/.test(appId) || platform !== "IOS" ||
        !/^[a-z]{2}$/.test(storefront) || !/^[\w-]+$/.test(groupId) || !/^https:\/\/testflight\.apple\.com\/join\/[\w-]+$/.test(publicLink) ||
        webhookSecret.length < 16 || ((bundleId === "dev.kil.xenon" || sameRepository(repository, "xenonbrowser/browser")) && storefront !== "us")) throw new Error();
      if (changelog !== undefined) {
        if (typeof changelog !== "string" || !/^[a-z][a-z0-9-]{0,62}$/.test(changelog) || unique.has("feed:" + changelog)) throw new Error();
        unique.add("feed:" + changelog);
      }
      for (const id of [repositoryKey(repository), appId, webhookSecret]) {
        if (unique.has(id)) throw new Error();
        unique.add(id);
      }
      const key = appleKey(privateKey);
      if (!key) throw new Error();
      const scope = JSON.stringify([repositoryKey(repository), appId, bundleId, platform, storefront, groupId, publicLink]);
      return { repository, appId, bundleId, platform, storefront, groupId, publicLink, webhookSecrets: [webhookSecret], issuerId, keyId, key, scope, changelog, cleanup };
    });
  } catch {
    errors.push("Invalid APPLE_APPS or APPLE_ACCOUNTS. Check app identities, unique repositories, changelog names and secrets, storefronts, groups and P-256 account keys");
    return [];
  }
}

export type BuildApp = Pick<AppleApp, "repository" | "appId" | "bundleId"> & {
  repositoryId: string; platform: string; branch: string;
  workflows: Record<string, "dev" | "internalOnly" | "distribution">;
};

/** Build trust is independent of Apple credentials and of operator sign-in. */
function loadBuilds(env: Env, errors: string[]): Config["builds"] {
  const raw = secret(env, "BUILD_WORKFLOWS", errors);
  if (raw === undefined) return null;
  try {
    const { audience, apps } = JSON.parse(raw);
    if (typeof audience !== "string" || !audience.trim() || !Array.isArray(apps) || !apps.length) throw new Error();
    const unique = new Set<string>();
    for (const { repository, repositoryId, branch, appId, bundleId, platform, workflows } of apps) {
      if (![repository, repositoryId, branch, appId, bundleId, platform].every(s => typeof s === "string" && s.trim() && !s.includes("\0")) ||
          !/^[\w.-]+\/[\w.-]+$/.test(repository) || !/^[1-9]\d*$/.test(repositoryId) ||
          !Object.keys(workflows).length || !Object.entries(workflows).every(([file, variant]) =>
            /^[\w.-]+\.ya?ml$/.test(file) && (variant === "dev" || variant === "internalOnly" || variant === "distribution"))) throw new Error();
      for (const key of [repositoryKey(repository), "id:" + repositoryId, JSON.stringify([appId, platform])]) {
        if (unique.has(key)) throw new Error();
        unique.add(key);
      }
    }
    return { audience, apps };
  } catch {
    errors.push("Invalid BUILD_WORKFLOWS. Check audience, unique repositories, apps and workflow variants");
    return null;
  }
}

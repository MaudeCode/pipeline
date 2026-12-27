import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import { appleKey, isSecureOrLoopback, parseUrl, type AppleApp, type BuildApp } from "./config";

/** What the operator connected on the Connections page. One sealed row holds it all. */
export type Connections = {
  apple?: { issuerId: string; keyId: string; privateKey: string };
  kanvil?: { url: string; token: string };
  /** The project each app's cleanup tickets go to, by lower-case repository. */
  tickets?: Record<string, Project>;
};
export type Project = { id: string; name: string };
type Fields = Record<string, string>;

/** Thrown with the field to correct, or without one when the service is away. */
export class ConnectionError extends Error {
  constructor(message: string, readonly field?: string) { super(message); }
}

// The database and its backups hold only this. A new operator token makes it unreadable, and both are connected again.
const sealingKey = (operatorToken: string) => new Uint8Array(hkdfSync("sha256", operatorToken, "", "pipeline connections", 32));

export function seal(connections: Connections, operatorToken: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", sealingKey(operatorToken), iv);
  const sealed = Buffer.concat([cipher.update(JSON.stringify(connections), "utf8"), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), sealed]).toString("base64");
}

/** Null when it was sealed with another operator token. */
export function unseal(contents: string, operatorToken: string): Connections | null {
  try {
    const bytes = Buffer.from(contents, "base64");
    const decipher = createDecipheriv("aes-256-gcm", sealingKey(operatorToken), bytes.subarray(0, 12));
    decipher.setAuthTag(bytes.subarray(12, 28));
    return JSON.parse(Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString("utf8"));
  } catch {
    return null;
  }
}

/** Each trusted iOS app as the observer reads it: whatever public TestFlight links it has, and the US store. */
// ponytail: one storefront and one team key; add a field to the page when an app is sold elsewhere or has another team.
export function connectedApps({ apple, tickets }: Connections, trusted: BuildApp[]): AppleApp[] {
  const key = apple && appleKey(apple.privateKey);
  if (!key) return [];
  const { issuerId, keyId } = apple;
  return trusted.filter(a => a.platform === "IOS").map(({ repository, appId, bundleId }) => {
    const identity = { repository, appId, bundleId, platform: "IOS" as const, storefront: "us", groupId: "", publicLink: "" };
    const project = tickets?.[repository.toLowerCase()];
    return {
      ...identity, issuerId, keyId, key, webhookSecret: randomBytes(32).toString("base64url"),
      scope: JSON.stringify([repository.toLowerCase(), appId, bundleId, "IOS", "us", "", ""]),
      ...(project && { cleanup: { projectId: project.id, mode: "live" as const, scope: "app" } }),
    };
  });
}

/** The named fields of a request, trimmed. One left empty is named in the refusal. */
export function filled(body: Record<string, unknown>, labels: Fields): Fields {
  return Object.fromEntries(Object.entries(labels).map(([name, label]) => {
    const value = body[name];
    if (typeof value !== "string" || !value.trim()) throw new ConnectionError(`Enter the ${label}`, name);
    return [name, value.trim()];
  }));
}

/** The projects a Kanvil token can add tickets to. */
export async function kanvilProjects({ url, token }: { url: string; token: string }, send: typeof fetch, signal: AbortSignal): Promise<Project[]> {
  const response = await send(url + "/api/v1/projects", { headers: { authorization: "Bearer " + token }, signal, redirect: "error", cache: "no-store" })
    .catch(() => { throw new ConnectionError("Kanvil did not answer at this address", "url"); });
  if (response.status === 401 || response.status === 403) throw new ConnectionError("Kanvil refused this token", "token");
  const rows = response.ok ? await response.json().catch(() => null) as { id: string; key: string; name: string; capabilities?: string[] }[] | null : null;
  if (!Array.isArray(rows)) throw new ConnectionError("Kanvil did not answer at this address", "url");
  return rows.filter(p => p.capabilities?.includes("ticket.write") ?? true).map(p => ({ id: p.id, name: p.name }));
}

export function kanvilAddress(raw: string): string {
  const url = parseUrl(raw);
  if (!url || !isSecureOrLoopback(url)) throw new ConnectionError("Enter an https address", "url");
  return url.origin + url.pathname.replace(/\/$/, "");
}

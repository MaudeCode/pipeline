import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from "node:crypto";
import { appleKey, type AppleApp, type BuildApp } from "./config";
import { repositoryKey, sameRepository } from "./validation";

/** What the operator connected on the Connections page. One sealed row holds it all. */
export type Connections = {
  apple?: { issuerId: string; keyId: string; privateKey: string; webhooks?: Record<string, string[]> };
  kanvil?: { url: string; token: string };
  /** The project each app's cleanup tickets go to, by lower-case repository. */
  tickets?: Record<string, Project>;
};
export type Project = { id: string; name: string };

/** Thrown with the field to correct, or without one when the service is away. */
export class ConnectionError extends Error {
  constructor(message: string, readonly field?: string) { super(message); }
}

// The database and its backups hold only this. A new operator token makes it unreadable, and both are connected again.
// Its key is slow to make, since an operator token may be short enough to guess. The last one is kept, as every read needs it.
let last: { operatorToken: string; salt: Buffer; key: Uint8Array } | undefined;
function sealingKey(operatorToken: string, salt: Buffer) {
  if (last?.operatorToken !== operatorToken || !last.salt.equals(salt)) {
    last = { operatorToken, salt, key: new Uint8Array(scryptSync(operatorToken, salt, 32, { N: 2 ** 15, r: 8, p: 3, maxmem: 64 * 1024 * 1024 })) };
  }
  return last.key;
}

export function seal(connections: Connections, operatorToken: string): string {
  // The key in hand serves again, as each seal has an iv of its own. One made for contents cut short has too little salt.
  const salt = last?.operatorToken === operatorToken && last.salt.length === 16 ? last.salt : randomBytes(16);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", sealingKey(operatorToken, salt), iv);
  const sealed = Buffer.concat([cipher.update(JSON.stringify(connections), "utf8"), cipher.final()]);
  return Buffer.concat([salt, iv, cipher.getAuthTag(), sealed]).toString("base64");
}

/** Null when it was sealed with another operator token. */
export function unseal(contents: string, operatorToken: string): Connections | null {
  try {
    const bytes = Buffer.from(contents, "base64");
    const decipher = createDecipheriv("aes-256-gcm", sealingKey(operatorToken, bytes.subarray(0, 16)), bytes.subarray(16, 28));
    decipher.setAuthTag(bytes.subarray(28, 44));
    return JSON.parse(Buffer.concat([decipher.update(bytes.subarray(44)), decipher.final()]).toString("utf8"));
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
    const project = tickets?.[repositoryKey(repository)];
    return {
      ...(sameRepository(repository, "xenonbrowser/browser") && { changelog: "xenon" }),
      ...identity, issuerId, keyId, key, webhookSecrets: apple.webhooks?.[appId] ?? [],
      scope: JSON.stringify([repositoryKey(repository), appId, bundleId, "IOS", "us", "", ""]),
      ...(project && { cleanup: { projectId: project.id, mode: "live" as const, scope: "app" } }),
    };
  });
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

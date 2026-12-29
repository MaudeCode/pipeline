import { createHash, randomUUID } from "node:crypto";
import { captureShipments } from "./cleanup";
import type { AppleApp, Config } from "./config";
import { ConnectionError } from "./connections";
import { signedJwt } from "./signing";
import { MINUTE_MS, type Store } from "./store";
import type { BuildMapping } from "./validation";

const ASC = "https://api.appstoreconnect.apple.com";
const INTERVAL = 15 * MINUTE_MS;
type Resource = {
  type: string; id: string;
  attributes: Record<string, unknown>;
  relationships?: Record<string, { data?: { id: string; type: string } | null }>;
};
type Page = { data: Resource[]; included?: Resource[]; links?: { next?: string | null } };
type Identity = Pick<BuildMapping, "id" | "version" | "number">;
type Build = Identity & {
  processing: string; expired: boolean; expiresAt: number | null; internal: string | null; external: string | null;
  inGroup: boolean; internalActive: boolean; publicActive: boolean; storeActive: boolean; storeState: string | null;
};
type Selection = { version: string; state: string; id: string | null; number: string | null; live: boolean; uncertainty: "selection" | "storefront" | null };
type Milestone = Identity & { valid: boolean; internalAt?: number; publicAt?: number; storeAt?: number; mapping?: BuildMapping };
export type Observation = {
  verifiedAt: number; builds: Build[]; selections: Selection[]; groupEnabled: boolean;
  history: Milestone[];
};

class RateLimited extends Error {
  constructor(readonly until: number) { super(); }
}

function required(value: unknown): string {
  if (typeof value !== "string" || !value) throw new Error("Incomplete Apple response");
  return value;
}

function related(page: Page, row: Resource, name: string, type: string) {
  const ref = row.relationships?.[name]?.data;
  if (!ref) return null;
  const match = page.included?.find(item => item.type === type && item.id === ref.id);
  if (!match || ref.type !== type) throw new Error("Incomplete Apple relationship");
  return match;
}

const bearer = ({ issuerId, keyId, key }: Pick<AppleApp, "issuerId" | "keyId" | "key">, at: number) => {
  const iat = Math.floor(at / 1000);
  return "Bearer " + signedJwt(key, { iss: issuerId, aud: "appstoreconnect-v1", iat, exp: iat + 600 }, keyId);
};

/** Whether a key can read these apps, asked before it is saved. */
export async function checkAppleKey(account: Pick<AppleApp, "issuerId" | "keyId" | "key">, apps: Pick<AppleApp, "appId" | "bundleId">[],
                                    send: typeof fetch, now: () => number, signal: AbortSignal): Promise<void> {
  for (const app of apps.length ? apps : [null]) {
    const response = await send(new URL(app ? "/v1/apps/" + app.appId : "/v1/apps?limit=1", ASC),
      { signal, headers: { authorization: bearer(account, now()) }, redirect: "error", cache: "no-store" })
      .catch(() => { throw new ConnectionError("App Store Connect is unavailable. Try again in a moment."); });
    if (response.status === 401) throw new ConnectionError("Apple refused this key. Check it and both IDs.", "privateKey");
    if (response.status === 403 || response.status === 404) throw new ConnectionError(app ? `This key cannot read ${app.bundleId}` : "This key cannot read apps", "privateKey");
    const { data } = response.ok ? await response.json() as { data: Resource } : {};
    if (!data) throw new ConnectionError("App Store Connect is unavailable. Try again in a moment.");
    if (app && data.attributes.bundleId !== app.bundleId) throw new ConnectionError(`App ${app.appId} is not ${app.bundleId}`, "privateKey");
  }
}

/** Read a complete snapshot or discard the entire attempt. Only App Store Connect receives a bearer token. */
async function snapshot(app: AppleApp, send: typeof fetch, now: () => number, deadline: (ms: number) => AbortSignal) {
  const started = now();
  const authorization = bearer(app, started);
  const signal = deadline(90_000);
  async function read(url: URL) {
    const headers = url.origin === ASC ? { authorization } : undefined;
    const response = await send(url, { signal, headers, redirect: "error", cache: "no-store" });
    if (!response.ok) await response.body?.cancel();
    if (response.status === 429) {
      const after = response.headers.get("retry-after");
      const until = after && /^\d+$/.test(after) ? now() + Number(after) * 1000 : Date.parse(after ?? "");
      throw new RateLimited(Number.isSafeInteger(until) && until > now() ? until : now() + MINUTE_MS);
    }
    if (!response.ok) throw new Error("Apple unavailable");
    return response.json();
  }
  async function* list(path: string, query: Record<string, string> = {}) {
    let url = new URL(path, ASC);
    url.search = new URLSearchParams({ ...query, limit: "200" }).toString();
    const seen = new Set<string>();
    for (;;) {
      if (url.origin !== ASC || url.pathname !== path || seen.has(url.href)) throw new Error("Invalid Apple page");
      seen.add(url.href);
      if (query["filter[app]"] && url.searchParams.get("filter[app]") !== app.appId) throw new Error("Wrong app page");
      const page = await read(url) as Page;
      if (!Array.isArray(page.data)) throw new Error("Invalid Apple page");
      for (const row of page.data) yield { page, row };
      if (!page.links?.next) return;
      url = new URL(page.links.next, url);
    }
  }

  const root = "/v1/apps/" + app.appId;
  const { data } = await read(new URL(root, ASC)) as { data: Resource };
  if (data.id !== app.appId || data.attributes.bundleId !== app.bundleId) throw new Error("Wrong app");
  const filter = { "filter[app]": app.appId };
  const groups: string[] = [];
  for await (const { row } of list("/v1/betaGroups", filter)) {
    const { isInternalGroup, publicLinkEnabled, publicLink } = row.attributes;
    if (isInternalGroup !== false || publicLinkEnabled !== true || !publicLink) continue;
    if (!app.groupId || (row.id === app.groupId && publicLink === app.publicLink)) groups.push(required(row.id));
  }
  const groupEnabled = groups.length > 0;
  const members = new Set<string>();
  for (const group of groups) {
    for await (const { row } of list("/v1/betaGroups/" + group + "/relationships/builds")) members.add(required(row.id));
  }

  const builds = new Map<string, Build>();
  for await (const { page, row } of list("/v1/builds", { ...filter, "filter[preReleaseVersion.platform]": app.platform, include: "preReleaseVersion,buildBetaDetail" })) {
    const train = related(page, row, "preReleaseVersion", "preReleaseVersions");
    if (train?.attributes.platform !== app.platform) throw new Error("Missing build train");
    const beta = related(page, row, "buildBetaDetail", "buildBetaDetails")?.attributes;
    const id = required(row.id);
    const processing = required(row.attributes.processingState);
    const expiresAt = row.attributes.expirationDate == null ? null : Date.parse(required(row.attributes.expirationDate));
    if ((expiresAt !== null && !Number.isFinite(expiresAt)) || builds.has(id)) throw new Error("Ambiguous build");
    const expired = row.attributes.expired === true || (expiresAt !== null && expiresAt <= started);
    const testable = processing === "VALID" && row.attributes.expired === false && !expired;
    const internal = beta?.internalBuildState == null ? null : required(beta.internalBuildState);
    const external = beta?.externalBuildState == null ? null : required(beta.externalBuildState);
    builds.set(id, {
      id, version: required(train.attributes.version), number: required(row.attributes.version), processing, expired, expiresAt,
      internal, external, inGroup: members.has(id), internalActive: testable && internal === "IN_BETA_TESTING",
      publicActive: testable && members.has(id) && external === "IN_BETA_TESTING", storeState: null, storeActive: false,
    });
  }

  const selections: Selection[] = [];
  let liveDate: number | undefined;
  for await (const { page, row } of list(root + "/appStoreVersions", { "filter[platform]": app.platform, include: "build" })) {
    if (row.attributes.platform !== app.platform) continue;
    const state = required(row.attributes.appVersionState ?? row.attributes.appStoreState);
    const version = required(row.attributes.versionString);
    const chosen = related(page, row, "build", "builds");
    const number = chosen ? required(chosen.attributes.version) : null;
    const ready = state === "READY_FOR_DISTRIBUTION" || state === "READY_FOR_SALE";
    const selection: Selection = { version, state, id: chosen?.id ?? null, number, live: false, uncertainty: ready || chosen ? "selection" : null };
    selections.push(selection);
    const build = chosen && builds.get(chosen.id);
    if (!build || build.number !== number || build.version !== version || build.processing !== "VALID" || chosen?.attributes.processingState !== "VALID") continue;
    build.storeState = state;
    selection.uncertainty = ready ? "storefront" : null;
    if (!ready) continue;
    const url = new URL("https://itunes.apple.com/lookup");
    url.search = new URLSearchParams({ id: app.appId, country: app.storefront }).toString();
    const { results } = await read(url) as { results: Record<string, unknown>[] };
    const match = results.find(r => String(r.trackId) === app.appId && r.bundleId === app.bundleId && r.version === version);
    const date = typeof match?.currentVersionReleaseDate === "string" ? Date.parse(match.currentVersionReleaseDate) : NaN;
    if (date <= started) {
      if (liveDate !== undefined) throw new Error("Ambiguous Store selection");
      liveDate = date;
      selection.live = build.storeActive = true;
      selection.uncertainty = null;
    }
  }
  return { verifiedAt: started, builds: [...builds.values()], selections, groupEnabled, liveDate };
}

function sameBuild(a: Identity, b: Identity) {
  return a.version === b.version && a.number === b.number && a.id === b.id;
}

/** First confirmations survive group removals, expiry and replacement. Missing rows cease to be current. */
function reconcile(previous: Observation | null, result: Awaited<ReturnType<typeof snapshot>>): Observation {
  const { liveDate, ...current } = result;
  const history = new Map(previous?.history.map(item => [item.id, item]));
  for (const build of current.builds) {
    const { id, version, number } = build;
    const item: Milestone = history.get(id) ?? { id, version, number, valid: false };
    if (!sameBuild(item, build)) throw new Error("Build identity changed");
    item.valid = build.processing === "VALID";
    if (build.internalActive) item.internalAt ??= current.verifiedAt;
    if (build.publicActive) item.publicAt ??= current.verifiedAt;
    if (build.storeActive) item.storeAt ??= liveDate;
    history.set(id, item);
  }
  return { ...current, history: [...history.values()] };
}

/** No network or publication. Return the same proposed changes for comparison and import. */
export function compareHistory(observation: Observation | null, records: BuildMapping[]) {
  const additions: string[] = [];
  const conflicts: { id: string; reason: string }[] = [];
  const history = new Map(observation?.history.map(item => [item.id, item]));
  for (const record of records) {
    const { id, version } = record;
    const item = history.get(id);
    if (!item?.valid || !sameBuild(item, record)) {
      conflicts.push({ id, reason: "No matching verified build" });
    } else if (record.storeAt && ((item.storeAt !== undefined && item.storeAt !== Date.parse(record.storeAt)) ||
      observation?.selections.some(s => s.version === version && (s.id !== id || s.number !== record.number)) ||
      [...history.values()].some(other => other.version === version && other.id !== id && (other.storeAt || other.mapping?.storeAt)))) {
      conflicts.push({ id, reason: "Conflicting Store selection" });
    } else if (item.mapping) {
      if (JSON.stringify(item.mapping) !== JSON.stringify(record)) conflicts.push({ id, reason: "Different historical evidence" });
    } else {
      item.mapping = record;
      additions.push(id);
    }
  }
  return { additions, conflicts };
}

/** One attempt per scope across ticks and leaders. No network access while holding a database lock. */
export async function observeApple(store: Store, config: Config, send: typeof fetch, now: () => number, deadline = AbortSignal.timeout) {
  for (const app of config.apple) {
    if (!await store.leads()) return;
    const ticket = randomUUID();
    if (!await store.beginApple(app, createHash("sha256").update(app.issuerId).digest("hex"), ticket, now())) continue;
    try {
      const result = await snapshot(app, send, now, deadline);
      await store.locked(async () => {
        const current = await store.finishApple(app, ticket, result.verifiedAt + INTERVAL, previous => reconcile(previous, result));
        if (current && app.cleanup) await captureShipments(store, config, app, current);
      });
    } catch (error) {
      const limited = error instanceof RateLimited;
      await store.failApple(app, ticket, limited ? error.until : now() + MINUTE_MS, limited ? "rate_limited" : "unavailable");
    }
  }
}

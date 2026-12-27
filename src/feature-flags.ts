import type { Config } from "./config";
import { gate } from "./database";
import type { GitHubClient } from "./github";
import { declarations, FULL_SHA, TICKET_KEY, type Declaration, type FlagWrite } from "./validation";

type Decision = { availability: "dev" | "internal" | "distribution"; hold: string | null; shipped: boolean; retired: boolean };
export type Flag = Declaration & Decision;
export type Catalog = { sha: string; blob: string; flags: Flag[] };
export type FlagAudit = FlagWrite & {
  actor: string;
  authority: "operator" | "flagOwner";
  at: string;
  before: Decision | string | null;
  after: Decision | string;
};
type Manifest = Awaited<ReturnType<GitHubClient["flagManifest"]>>;

export function manifestStatus(catalog: Catalog, manifest: Manifest) {
  if (manifest.contents === null) return "missing";
  return manifest.blob === catalog.blob ? "current" : "inconsistent";
}

const initial: Decision = { availability: "dev", hold: null, shipped: false, retired: false };

/** A removed declaration becomes a permanent tombstone. Git may neither replace its identity nor clear a hold. */
export function importFlags(previous: Catalog | null, manifest: Manifest) {
  if (manifest.contents === null) return { error: "No .github/feature-flags.json on the default branch", status: 422 };
  const rows = declarations(manifest.contents);
  if (!rows || !manifest.blob || !FULL_SHA.test(manifest.blob)) return { error: "Missing or invalid feature declaration", status: 422 };
  const remaining = new Map(previous?.flags.map(f => [f.id, f]));
  const flags: Flag[] = [];
  for (const row of rows) {
    const old = remaining.get(row.id);
    if (old && (old.retired || old.activationTicket !== row.activationTicket)) return { error: `Cannot reuse feature ID ${row.id}`, status: 409 };
    flags.push({ ...(old ?? initial), ...row });
    remaining.delete(row.id);
  }
  for (const old of remaining.values()) {
    if (old.hold) return { error: `Release the hold on ${old.id} before retirement`, status: 409 };
    flags.push({ ...old, retired: true });
  }
  return { catalog: { sha: manifest.sha, blob: manifest.blob, flags } };
}

/** What an operator reviews before an import. A declaration that stays as it was is left out. */
export function importChanges(previous: Catalog | null, next: Catalog) {
  const before = new Map(previous?.flags.map(f => [f.id, f]));
  return next.flags.flatMap(flag => {
    const old = before.get(flag.id);
    const change = !old ? "added" : flag.retired && !old.retired ? "retired" : Bun.deepEquals(old, flag) ? null : "changed";
    return change ? [{ id: flag.id, name: flag.name, change }] : [];
  });
}

type Ticket = { key: string; status: string; archived: boolean; holdReason?: string | null };
type Edge = { type: string; sourceKey: string; targetKey: string; restricted: boolean };

// Bound the load across simultaneous catalog requests, not just within one feature.
const trackerRequest = gate(8, () => new Error("Kanvil read queue full"));

/** One fresh read per resource per request, including shared prerequisites. Never infer completion from a missing answer. */
export function flagReadiness(service: Config["kanvil"], request = fetch) {
  const reads = new Map<string, Promise<unknown>>();
  const signal = AbortSignal.timeout(8000);
  async function load(path: string) {
    if (!service || signal.aborted) return null;
    const response = await request(service.url + path, { headers: { authorization: `Bearer ${service.token}` }, redirect: "error", signal });
    if (response.ok) return response.json();
    await response.body?.cancel();
    return null;
  }
  function read(key: string, suffix = "") {
    const path = `/api/v1/projects/${key.split("-")[0]}/tickets/${key}${suffix}`;
    if (!reads.has(path)) reads.set(path, trackerRequest(() => load(path)).catch(() => null));
    return reads.get(path)!;
  }
  async function ticket(key: string) {
    const result = await read(key) as { ticket?: Ticket } | null;
    const t = result?.ticket;
    return t?.key === key && t.archived === false && ["backlog", "todo", "in_progress", "in_review", "done"].includes(t.status) ? t : null;
  }
  return async ({ activationTicket: key, prerequisites }: Declaration): Promise<Readiness> => {
    const [activation, relations] = await Promise.all([ticket(key), read(key, "/relations")]);
    const valid = Array.isArray(relations) && relations.every((e: Edge) => e && typeof e.type === "string" &&
      typeof e.sourceKey === "string" && typeof e.targetKey === "string" && (e.sourceKey === key || e.targetKey === key) &&
      TICKET_KEY.test(e.sourceKey) && TICKET_KEY.test(e.targetKey));
    const incoming: Edge[] = valid ? relations.filter((e: Edge) => e.targetKey === key && e.type === "blocks") : [];
    const live = new Set(incoming.map(e => e.sourceKey));
    const added = [...live].filter(k => !prerequisites.includes(k));
    const missing = valid ? prerequisites.filter(k => !live.has(k)) : [];
    const all = [...prerequisites, ...added];
    const unknown = !activation || !valid ? [key] : [];
    const outstanding: string[] = [];
    const restricted = new Set(incoming.filter(e => e.restricted).map(e => e.sourceKey));
    const statuses = await Promise.all(all.map(k => restricted.has(k) ? null : ticket(k)));
    for (const [i, k] of all.entries()) {
      const t = statuses[i];
      if (!t) unknown.push(k);
      else if (t.status !== "done" || t.holdReason) outstanding.push(k);
    }
    // The activation ticket may itself be waiting for the decision. Without prerequisites it must report completion.
    if (activation && (activation.holdReason || (!all.length && activation.status !== "done"))) outstanding.push(key);
    return { ready: !unknown.length && !outstanding.length, added, missing, unknown, outstanding };
  };
}

export type Readiness = { ready: boolean; added: string[]; missing: string[]; unknown: string[]; outstanding: string[] };

export function promotes(flag: Flag, action: FlagWrite["action"]) {
  return (action === "distribution" && flag.availability !== "distribution") || (action === "internal" && flag.availability === "dev");
}

export function decideFlag(flag: Flag, write: Exclude<FlagWrite, { action: "import" }>, readiness?: Readiness) {
  const { action, reason } = write;
  const { availability, hold, shipped, retired } = flag;
  const before = { availability, hold, shipped, retired };
  if (retired) return { error: "Retired features cannot be changed" };
  if (hold && action !== "release_hold") return { error: "Release the owner hold first" };
  if (!hold && action === "release_hold") return { error: "No hold to release" };
  if (action === "shipped" && availability !== "distribution") return { error: "Only Distribution features can be marked shipped" };
  const after = { ...before };
  if (action === "shipped") after.shipped = true;
  else if (action === "hold" || action === "release_hold") {
    after.hold = action === "hold" ? reason : null;
    after.availability = "dev";
  } else {
    if (promotes(flag, action) && !readiness?.ready) {
      return { error: "Resolve unknown or outstanding prerequisites before promotion" };
    }
    after.availability = action;
  }
  return { before, after };
}

export function enabledForDistribution(flag: Flag) {
  return !flag.retired && !flag.hold && flag.availability === "distribution";
}

/** Only a verified internal-only target can add internal flags to a promotable build. */
export function buildFlags(flags: Flag[], target: "dev" | "internalOnly" | "distribution") {
  return flags.filter(f => enabledForDistribution(f) || (!f.retired &&
    (target === "dev" || (target === "internalOnly" && !f.hold && f.availability === "internal")))).map(f => f.id);
}

import type { GitHubClient } from "./github";
import { declarations, FULL_SHA, type Declaration, type FlagWrite } from "./validation";

type Decision = { availability: "dev" | "internal" | "distribution"; hold: string | null; shipped: boolean; retired: boolean };
export type Flag = Declaration & Decision;
export type Catalog = { sha: string; blob: string; flags: Flag[] };
export type FlagAudit = FlagWrite & {
  actor: string;
  authority: "operator" | "flagOwner" | "pipeline";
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

export function promotes(flag: Flag, action: FlagWrite["action"]) {
  return (action === "distribution" && flag.availability !== "distribution") || (action === "internal" && flag.availability === "dev");
}

export function decideFlag(flag: Flag, write: Exclude<FlagWrite, { action: "import" }>, authority: FlagAudit["authority"]) {
  const { action, reason } = write;
  const { availability, hold, shipped, retired } = flag;
  const before = { availability, hold, shipped, retired };
  if (retired) return { error: "Retired features cannot be changed" };
  // A hold guards against a delegated token. The operator chooses builds without lifting it first.
  if (hold && action !== "release_hold" && (authority !== "operator" || action === "hold" || action === "shipped")) return { error: "Release the owner hold first" };
  if (!hold && action === "release_hold") return { error: "No hold to release" };
  if (action === "shipped" && availability !== "distribution") return { error: "Only Distribution features can be marked shipped" };
  const after = { ...before };
  if (action === "shipped") after.shipped = true;
  else if (action === "hold" || action === "release_hold") {
    after.hold = action === "hold" ? reason : null;
    after.availability = "dev";
  } else Object.assign(after, { availability: action, hold: null });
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

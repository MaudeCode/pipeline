import type { Cron } from "croner";
import { appleKey, normalizeBaseUrl } from "./config";
import { isTimeZone, nextOccurrence, parseCron } from "./cron";
import { pluralize } from "./projection";
import { LIMIT_KEYS, NO_PERMISSIONS, type Permissions, type ScheduleFields, type TokenFields, type TokenLimits } from "./store";

/** Case-insensitive key for comparing or indexing GitHub `owner/repo` names. */
export function repositoryKey(name: string): string {
  return name.toLowerCase();
}

/** Whether two GitHub repository names refer to the same repository (case-insensitive). */
export function sameRepository(a: string, b: string): boolean {
  return repositoryKey(a) === repositoryKey(b);
}

export type FieldErrors<T = ScheduleFields> = Partial<Record<keyof T, string>>;
export type Validation<T = ScheduleFields> = { ok: true; value: T } | { ok: false; errors: FieldErrors<T> };

const WORKFLOW = /^(\d+|[A-Za-z0-9._-]+\.ya?ml)$/;
/** Git's ref-name rules (git check-ref-format), minus a leading "-" or "/". Non-ASCII names are allowed. */
const REF = /^(?![\/-])(?!.*(?:\.\.|\/\/|@\{|\.lock$|\/$|\.$|(?:^|\/)\.))[^\x00-\x20\x7f~^:?*[\\]{1,255}$/;

/** Whether `value` is a numeric workflow ID or a `.yml`/`.yaml` file name with no path segments. */
export function isValidWorkflow(value: string): boolean {
  return WORKFLOW.test(value);
}

/** The value a schedule should store for a workflow: its file name when that validates, otherwise its numeric ID. */
export function workflowReference(file: string, id: number): string {
  return isValidWorkflow(file) ? file : String(id);
}
const INPUT_KEY = /^[A-Za-z_][A-Za-z0-9_-]{0,99}$/;
const MAX_INPUTS = 25; // GitHub's documented limit for workflow_dispatch inputs.

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/** The cron and time zone checks, shared by schedule writes and the next-run preview. */
export function validateTiming(rawCron: unknown, rawTimezone: unknown) {
  const errors: FieldErrors = {};
  const timezone = text(rawTimezone);
  if (!isTimeZone(timezone)) errors.timezone = "Enter an IANA time zone such as Europe/Berlin";
  const cron = text(rawCron).replace(/\s+/g, " ");
  let parsed: Cron | undefined;
  try {
    parsed = parseCron(cron);
    if (nextOccurrence(parsed, errors.timezone ? "UTC" : timezone, Date.now()) === null) {
      errors.cron = "This expression never matches a date";
    }
  } catch (err) {
    errors.cron = `Invalid five-field cron expression: ${(err as Error).message.replace(/^CronPattern: /, "")}`;
  }
  return { cron, timezone, parsed, errors };
}

/**
 * The single validator for schedule writes (API and UI share it through the API).
 * `canonicalRepository` returns GitHub's spelling of a repository the App is installed on, or null.
 */
export function validateSchedule(body: unknown, canonicalRepository: (r: string) => string | null): Validation {
  const input = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  const errors: FieldErrors = {};

  const name = text(input.name);
  if (!name || name.length > 100) errors.name = "Enter a name of 1–100 characters";

  const repository = canonicalRepository(text(input.repository));
  if (!repository) errors.repository = "Choose a repository the GitHub App is installed on";

  const workflow = text(input.workflow);
  if (!isValidWorkflow(workflow)) errors.workflow = "Enter a workflow ID or file name ending in .yml or .yaml";

  const ref = text(input.ref);
  if (!REF.test(ref)) errors.ref = "Enter a branch or tag name";

  const timing = validateTiming(input.cron, input.timezone);
  const { cron, timezone } = timing;
  Object.assign(errors, timing.errors);

  const inputs: Record<string, string | number | boolean> = {};
  const rawInputs = input.inputs ?? {};
  if (typeof rawInputs !== "object" || rawInputs === null || Array.isArray(rawInputs)) {
    errors.inputs = "Inputs must be a JSON object";
  } else {
    const entries = Object.entries(rawInputs);
    if (entries.length > MAX_INPUTS) errors.inputs = `GitHub accepts at most ${MAX_INPUTS} inputs`;
    for (const [key, value] of entries) {
      if (!INPUT_KEY.test(key)) errors.inputs ??= `Input name "${key.slice(0, 40)}" is not valid`;
      else if (!["string", "number", "boolean"].includes(typeof value)) errors.inputs ??= `Input "${key}" must be a string, number, or boolean`;
      else inputs[key] = value as string | number | boolean;
    }
  }

  if (Object.keys(errors).length) return { ok: false, errors };
  return { ok: true, value: { name, repository: repository!, workflow, ref, inputs, cron, timezone } };
}

/**
 * The single validator for API token writes. A permission left out means none. `repositories` must be
 * sent, so leaving it out of an edit can't widen a token to every repository. For the same reason,
 * leaving `limits` out keeps `currentLimits`.
 */
export function validateToken(
  body: unknown,
  nameTaken: (name: string) => boolean,
  canonicalRepository: (r: string) => string | null,
  currentLimits: TokenLimits = {},
): Validation<TokenFields> {
  const input = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  const errors: FieldErrors<TokenFields> = {};

  const name = text(input.name);
  if (!name || name.length > 100) errors.name = "Enter a name of 1–100 characters";
  else if (nameTaken(name)) errors.name = "Another active token has this name";

  const permissions: Permissions = { ...NO_PERMISSIONS };
  const rawPermissions = input.permissions ?? {};
  if (typeof rawPermissions !== "object" || Array.isArray(rawPermissions)) {
    errors.permissions = "Permissions must be a JSON object";
  } else {
    for (const [key, value] of Object.entries(rawPermissions)) {
      const known = Object.hasOwn(NO_PERMISSIONS, key);
      // Booleans are the permissions no schedule scopes (create, runs); the rest are none, own or all.
      const valid = typeof NO_PERMISSIONS[key as keyof Permissions] === "boolean" ? typeof value === "boolean" : value === "none" || value === "own" || value === "all";
      if (known && valid) Object.assign(permissions, { [key]: value });
      else errors.permissions ??= `"${key.slice(0, 40)}" is not a permission or has an unknown value`;
    }
  }

  let repositories: string[] | null = null;
  if (input.repositories !== null) {
    if (!Array.isArray(input.repositories)) {
      errors.repositories = "Send null for every repository the GitHub App is installed on, or a non-empty list";
    } else if (input.repositories.length === 0) {
      errors.repositories = "Choose at least one repository";
    } else {
      const canonical = input.repositories.map((r) => canonicalRepository(text(r)));
      if (canonical.includes(null)) errors.repositories = "Choose repositories the GitHub App is installed on";
      repositories = [...new Set(canonical as string[])];
    }
  }

  const limits = input.limits ?? currentLimits;
  if (input.limits === null || typeof limits !== "object" || Array.isArray(limits)) {
    errors.limits = "Limits must be a JSON object";
  } else {
    for (const [key, value] of Object.entries(limits)) {
      if (!(LIMIT_KEYS as readonly string[]).includes(key)) errors.limits ??= `"${key.slice(0, 40)}" is not a limit`;
      else if (!Number.isSafeInteger(value) || value <= 0) errors.limits ??= "Each limit must be a positive whole number";
    }
  }

  if (Object.keys(errors).length) return { ok: false, errors };
  return { ok: true, value: { name, permissions, repositories, limits: limits as TokenLimits } };
}

/** A release tag: `v`, a semantic version with an optional prerelease, and no build metadata. */
const RELEASE_TAG = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?$/;
/** A commit as a deployment's run title and the deployment routes name it. */
export const FULL_SHA = /^[0-9a-f]{40}$/;
const COMMIT = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

type Version = { core: [number, number, number]; pre: string[] };

/** The version a release tag names, or null when the tag is not one. */
export function parseVersion(tag: string): Version | null {
  const m = tag.match(RELEASE_TAG);
  return m ? { core: [Number(m[1]), Number(m[2]), Number(m[3])], pre: m[4]?.split(".") ?? [] } : null;
}

/** Semantic Versioning 2.0 precedence: negative when `a` comes first. */
export function compareVersions(a: Version, b: Version): number {
  for (let i = 0; i < 3; i++) if (a.core[i] !== b.core[i]) return a.core[i]! - b.core[i]!;
  // A release follows its prereleases.
  if (!a.pre.length || !b.pre.length) return b.pre.length - a.pre.length;
  for (let i = 0; i < Math.min(a.pre.length, b.pre.length); i++) {
    const [x, y] = [a.pre[i]!, b.pre[i]!];
    if (x === y) continue;
    const [nx, ny] = [/^\d+$/.test(x), /^\d+$/.test(y)];
    if (nx && ny) return Number(x) - Number(y);
    if (nx !== ny) return nx ? -1 : 1;
    return x < y ? -1 : 1;
  }
  return a.pre.length - b.pre.length;
}

/** The highest release tag among `tags`, or null. */
export function latestRelease(tags: string[], stableOnly = false): string | null {
  let best: { tag: string; v: Version } | null = null;
  for (const tag of tags) {
    const v = parseVersion(tag);
    if (v && (!stableOnly || !v.pre.length) && (!best || compareVersions(v, best.v) > 0)) best = { tag, v };
  }
  return best?.tag ?? null;
}

/** The next patch, minor and major tags after `latest`. A prerelease's patch is its own release. */
export function nextReleases(latest: string | null) {
  const v = latest ? parseVersion(latest) : null;
  if (!v) return { patch: "v0.0.1", minor: "v0.1.0", major: "v1.0.0" };
  const [major, minor, patch] = v.core;
  return { patch: `v${major}.${minor}.${v.pre.length ? patch : patch + 1}`, minor: `v${major}.${minor + 1}.0`, major: `v${major + 1}.0.0` };
}

type Bump = "patch" | "minor" | "major";

/** What a commit message says it is, by Conventional Commits: breaking (`type!:` or a BREAKING CHANGE footer), a feature (`feat:`), or neither. */
function commitChange(message: string): "breaking" | "feature" | null {
  const m = message.match(/^(\w+)(?:\([^)\n]*\))?(!)?:\s/);
  if (m?.[2] || /^BREAKING[ -]CHANGE:\s/m.test(message)) return "breaking";
  return m && /^feat(ure)?$/i.test(m[1]!) ? "feature" : null;
}

/**
 * The bump the commits since `latest` call for, and why: major for a breaking change, minor for a feature, patch
 * otherwise. Before 1.0.0 a breaking change is a minor: going to 1.0.0 is a decision, not a guess. A prerelease's
 * patch is its own release. `total` is how many commits there are when `messages` could not list them all; then no
 * bump is suggested.
 */
export function suggestRelease(latest: string | null, messages: string[], total = messages.length): { bump: Bump | null; reason: string } {
  const v = latest ? parseVersion(latest) : null;
  if (!v) return { bump: "minor", reason: "First release" };
  if (v.pre.length) return { bump: "patch", reason: `Finishes ${latest}` };
  // More commits than were listed: what they hold is not known, so nothing is suggested, and the reason says why.
  if (total > messages.length) return { bump: null, reason: `${total} commits since ${latest}, too many to read` };
  if (!messages.length) return { bump: "patch", reason: `Nothing new since ${latest}` };
  const changes = messages.map(commitChange);
  const counted = (kind: "breaking" | "feature", noun: string) => {
    const n = changes.filter((c) => c === kind).length;
    return n ? `${pluralize(n, noun)} since ${latest}` : null;
  };
  const breaking = counted("breaking", "breaking change");
  if (breaking) return { bump: v.core[0] === 0 ? "minor" : "major", reason: breaking };
  const features = counted("feature", "feature");
  if (features) return { bump: "minor", reason: features };
  return { bump: "patch", reason: `No features since ${latest}` };
}

export type ReleaseFields = { repository: string; tag: string; sha: string };

/** The longest an automatic patch release may wait, in days. */
export const PATCH_AFTER_MAX_DAYS = 3650;

/** How many days a repository may go without a release before a patch is cut: a whole number, or null for never. */
export function validatePatchAfterDays(body: unknown): Validation<{ patchAfterDays: number | null }> {
  const days = (body && typeof body === "object" ? (body as Record<string, unknown>) : {}).patchAfterDays;
  if (days === null) return { ok: true, value: { patchAfterDays: null } };
  if (typeof days === "number" && Number.isInteger(days) && days >= 1 && days <= PATCH_AFTER_MAX_DAYS) return { ok: true, value: { patchAfterDays: days } };
  return { ok: false, errors: { patchAfterDays: `Enter a whole number of days from 1 to ${PATCH_AFTER_MAX_DAYS}, or turn it off` } };
}

/** The repository a release or deployment request names, and what is wrong with it. */
function repositoryTarget(body: unknown, canonicalRepository: (r: string) => string | null, errors: { repository?: string }) {
  const input = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  const repository = canonicalRepository(text(input.repository));
  if (!repository) errors.repository = "Choose a repository the GitHub App is installed on";
  return { input, repository: repository! };
}

/** The repository and version tag a release request names, and what is wrong with them. */
function releaseTarget(body: unknown, canonicalRepository: (r: string) => string | null, errors: FieldErrors<ReleaseFields>) {
  const { input, repository } = repositoryTarget(body, canonicalRepository, errors);
  const tag = text(input.tag);
  if (!parseVersion(tag)) errors.tag = "Enter a version tag such as v1.2.3 or v1.2.3-rc.1";
  return { input, repository, tag };
}

/** The shape of a release request; whether it is the head and a later version is checked against GitHub. */
export function validateRelease(body: unknown, canonicalRepository: (r: string) => string | null): Validation<ReleaseFields> {
  const errors: FieldErrors<ReleaseFields> = {};
  const { input, repository, tag } = releaseTarget(body, canonicalRepository, errors);
  const sha = text(input.sha).toLowerCase();
  if (!COMMIT.test(sha)) errors.sha = "Send the full commit SHA of the default branch head";
  if (Object.keys(errors).length) return { ok: false, errors };
  return { ok: true, value: { repository, tag, sha } };
}

/** The shape of a request to make a release public; whether the tag exists is checked against GitHub. */
export function validatePromotion(body: unknown, canonicalRepository: (r: string) => string | null): Validation<Omit<ReleaseFields, "sha">> {
  const errors: FieldErrors<ReleaseFields> = {};
  const { repository, tag } = releaseTarget(body, canonicalRepository, errors);
  if (Object.keys(errors).length) return { ok: false, errors };
  return { ok: true, value: { repository, tag } };
}

export type DeploymentFields = { repository: string; /** Null when the request leaves the commit to the route. */ sha: string | null };

/** The shape of a staging or promotion request; whether the commit can be deployed is checked against GitHub. */
export function validateDeployment(body: unknown, canonicalRepository: (r: string) => string | null): Validation<DeploymentFields> {
  const errors: FieldErrors<DeploymentFields> = {};
  const { input, repository } = repositoryTarget(body, canonicalRepository, errors);
  const sha = input.sha === undefined || input.sha === null ? null : text(input.sha).toLowerCase();
  if (sha !== null && !FULL_SHA.test(sha)) errors.sha = "Send the full 40-character commit SHA, or leave it out";
  if (Object.keys(errors).length) return { ok: false, errors };
  return { ok: true, value: { repository, sha } };
}

/** The text fields a request names, trimmed, and which are missing. */
function textFields<K extends string>(body: Record<string, unknown>, labels: Record<K, string>) {
  const errors: Partial<Record<K, string>> = {};
  const value = {} as Record<K, string>;
  for (const [name, label] of Object.entries(labels) as [K, string][]) if (!(value[name] = text(body[name]))) errors[name] = `Enter the ${label}`;
  return { value, errors };
}

/** The App Store Connect key someone entered. Whether Apple accepts it is Apple's to say. */
export function validateAppleKey(body: Record<string, unknown>): Validation<{ issuerId: string; keyId: string; privateKey: string }> {
  const { value, errors } = textFields(body, { issuerId: "issuer ID", keyId: "key ID", privateKey: "private key" });
  if (!errors.privateKey && !appleKey(value.privateKey)) errors.privateKey = "Paste the whole .p8 file from App Store Connect";
  return Object.keys(errors).length ? { ok: false, errors } : { ok: true, value };
}

/** Replace the whole signing set. A second secret allows overlap while Apple and Relay switch. */
export function validateAppleWebhook(body: Record<string, unknown>): Validation<{ appId: string; secrets: string[] }> {
  const { appId, secrets } = body;
  if (typeof appId !== "string" || !/^[0-9]+$/.test(appId)) return { ok: false, errors: { appId: "Enter the numeric App Store ID" } };
  if (!Array.isArray(secrets) || secrets.length > 2 || new Set(secrets).size !== secrets.length ||
      secrets.some(s => typeof s !== "string" || !/^[!-~]{16,256}$/.test(s))) {
    return { ok: false, errors: { secrets: "Send up to two distinct secrets of 16 to 256 printable ASCII characters without spaces" } };
  }
  return { ok: true, value: { appId, secrets } };
}

/** The Kanvil address and token someone entered, the address as requests to it start. */
export function validateKanvil(body: Record<string, unknown>): Validation<{ url: string; token: string }> {
  const { value, errors } = textFields(body, { url: "address", token: "token" });
  const url = errors.url ? null : normalizeBaseUrl(value.url);
  if (!errors.url && !url) errors.url = "Enter an https address";
  if (!url || Object.keys(errors).length) return { ok: false, errors };
  return { ok: true, value: { url, token: value.token } };
}

/** Where an app's cleanup tickets go, or null for nowhere. */
export function validateTicketProject(body: Record<string, unknown>): Validation<{ repository: string; projectId: string | null }> {
  const { value, errors } = textFields(body, { repository: "repository", projectId: "project" });
  if (body.projectId === null) delete errors.projectId;
  return Object.keys(errors).length ? { ok: false, errors } : { ok: true, value: { ...value, projectId: value.projectId || null } };
}

export type BuildMapping = {
  id: string; version: string; number: string; sha: string; source: string;
  tag?: string; publicAt?: string; storeAt?: string;
};

/** An operator's historical evidence never sets live state or asserts feature contents. */
export function validateHistory(body: Record<string, unknown>, app: { appId: string; platform: string }, now: number): BuildMapping[] | null {
  if (body.appId !== app.appId || body.platform !== app.platform || !Array.isArray(body.records) || !body.records.length || body.records.length > 500) return null;
  const records: BuildMapping[] = [];
  for (const row of body.records) {
    if (!row || typeof row !== "object") return null;
    const { id, version, number, sha, source, tag, publicAt, storeAt } = row;
    if (![id, version, number, sha, source].every(s => text(s) && s.length <= 256 && !s.includes("\0")) || !FULL_SHA.test(sha)) return null;
    if (tag !== undefined && (!parseVersion(text(tag)) || tag !== text(tag) || tag.slice(1).split("-")[0] !== version)) return null;
    for (const date of [publicAt, storeAt]) {
      if (date !== undefined && (typeof date !== "string" || !/^\d{4}-\d\d-\d\dT/.test(date) || !(Date.parse(date) <= now))) return null;
    }
    records.push({ id, version, number, sha, source, tag, publicAt, storeAt });
  }
  return records;
}

export type Declaration = { id: string; name: string; rationale: string; owner: string; activationTicket: string; prerequisites: string[] };
export const FLAG_ACTIONS = ["dev", "internal", "distribution", "hold", "release_hold", "shipped"] as const;
export type FlagWrite = { expectedRevision: number; requestId: string; reason: string } & (
  | { action: "import"; sha: string }
  | { action: typeof FLAG_ACTIONS[number]; featureId: string }
);

const FLAG_ID = /^[a-z][a-z0-9_.-]{0,99}$/;
export const TICKET_KEY = /^[A-Z][A-Z0-9]{1,9}-[1-9]\d{0,14}$/;

/** Accept only declarations. A Git change can't carry a decision or release a hold. */
export function declarations(contents: string): Declaration[] | null {
  if (contents.length > 256_000) return null;
  let manifest;
  try {
    manifest = JSON.parse(contents);
  } catch {
    return null;
  }
  if (manifest?.version !== 1 || !Array.isArray(manifest.features) || manifest.features.length > 100 || Object.keys(manifest).length !== 2) return null;
  const flags: Declaration[] = [];
  for (const row of manifest.features) {
    if (!row || typeof row !== "object" || Object.keys(row).length !== 6) return null;
    const { id, name, rationale, owner, activationTicket, prerequisites } = row;
    if (![id, name, rationale, owner, activationTicket].every(v => typeof v === "string" && v.trim() && v.length <= 2000)) return null;
    if (!FLAG_ID.test(id) || flags.some(f => f.id === id) || !TICKET_KEY.test(activationTicket)) return null;
    if (!Array.isArray(prerequisites) || prerequisites.length > 50 || new Set(prerequisites).size !== prerequisites.length ||
        prerequisites.some(k => typeof k !== "string" || !TICKET_KEY.test(k) || k === activationTicket)) return null;
    flags.push({ id, name, rationale, owner, activationTicket, prerequisites });
  }
  return flags;
}

function editorialChange(body: Record<string, unknown>, optional = false) {
  const { expectedRevision, requestId } = body;
  const reason = text(body.reason);
  if (typeof expectedRevision !== "number" || !Number.isSafeInteger(expectedRevision) || expectedRevision < 0 ||
      typeof requestId !== "string" || !/^[a-zA-Z0-9_-]{1,100}$/.test(requestId) ||
      (reason ? reason.length > 2000 : !optional || body.reason !== undefined)) return null;
  return { expectedRevision, requestId, reason };
}

export function flagWrite(body: Record<string, unknown>, importing: boolean): FlagWrite | null {
  const { sha, featureId, action } = body;
  // A hold is its reason. Every other change may go without one.
  const common = editorialChange(body, action !== "hold");
  if (!common) return null;
  const fields = Object.keys({ ...body, reason: "" }).length;
  if (importing) return typeof sha === "string" && FULL_SHA.test(sha) && fields === 5 ? { ...common, action: "import", sha } : null;
  // The page and `state` say public. Distribution is the same audience under the name builds use.
  const choice = action === "public" ? "distribution" : FLAG_ACTIONS.find(a => a === action);
  return choice && typeof featureId === "string" && FLAG_ID.test(featureId) && fields === 6 ? { ...common, action: choice, featureId } : null;
}

function flagSet(value: unknown): string[] | null {
  return Array.isArray(value) && value.length <= 100 && value.every(id => typeof id === "string" && FLAG_ID.test(id)) &&
    new Set(value).size === value.length ? value.sort() : null;
}

function productIdentity(body: Record<string, unknown>) {
  const { appId, bundleId, platform, sha, version, number, variant } = body;
  const included = flagSet(body.included);
  if (typeof appId !== "string" || typeof bundleId !== "string" || typeof platform !== "string" ||
      typeof sha !== "string" || !FULL_SHA.test(sha) || typeof version !== "string" || version.length > 100 || !parseVersion("v" + version) ||
      typeof number !== "string" || !/^[1-9]\d{0,14}$/.test(number) || !included ||
      (variant !== "dev" && variant !== "internalOnly" && variant !== "distribution")) return null;
  return { appId, bundleId, platform, sha, version, number, variant, included } as const;
}

export function buildInput(body: Record<string, unknown>) {
  const { repository, dispatchSha, revision, approvedNotes } = body;
  const identity = productIdentity(body);
  const declared = flagSet(body.declared);
  if (!identity || Object.keys(body).length !== 13 || typeof repository !== "string" ||
      typeof dispatchSha !== "string" || !FULL_SHA.test(dispatchSha) || !declared ||
      typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 1 ||
      !(approvedNotes === null || (typeof approvedNotes === "string" && approvedNotes.length <= 32000))) return null;
  return { ...identity, repository, dispatchSha, declared, revision, approvedNotes };
}
export type BuildInput = NonNullable<ReturnType<typeof buildInput>>;

export function productReceipt(body: Record<string, unknown>) {
  const { snapshotId, archiveSha256, exportMethod } = body;
  const identity = productIdentity(body);
  if (!identity || Object.keys(body).length !== 11 || typeof snapshotId !== "string" ||
      typeof archiveSha256 !== "string" || !/^[a-f0-9]{64}$/.test(archiveSha256) || typeof exportMethod !== "string") return null;
  return { ...identity, snapshotId, archiveSha256, exportMethod };
}
export type Product = NonNullable<ReturnType<typeof productReceipt>>;

export type NoteEntry = {
  sourceId: string; featureId?: string; testing?: string; summary?: string; approved: boolean; highlights: string[];
};

export function noteWrite(body: Record<string, unknown>) {
  const change = editorialChange(body);
  const { runId, snapshotId } = body;
  if (!change || Object.keys(body).length !== 7 || typeof runId !== "string" || !/^[1-9]\d{0,15}$/.test(runId) ||
      typeof snapshotId !== "string" || !/^[a-f0-9-]{36}$/.test(snapshotId) || !Array.isArray(body.entries) ||
      body.entries.length > 200 || JSON.stringify(body).length > 128_000) return null;
  const entries: NoteEntry[] = [];
  const sources = new Set<string>();
  const launches = new Set<string>();
  for (const row of body.entries) {
    if (!row || typeof row !== "object" || Object.keys(row).some(k => !["sourceId", "featureId", "testing", "summary", "approved", "highlights"].includes(k))) return null;
    const { sourceId, featureId, testing, summary, approved, highlights = [] } = row;
    if (typeof sourceId !== "string" || !/^[\w.:-]{1,160}$/.test(sourceId) || sources.has(sourceId) ||
        (featureId !== undefined && (typeof featureId !== "string" || !FLAG_ID.test(featureId))) ||
        [testing, summary].some(s => s !== undefined && (typeof s !== "string" || !s.trim() || s.length > 4000)) ||
        (!testing && !summary) || typeof approved !== "boolean" || (approved && !summary) ||
        !Array.isArray(highlights) || highlights.length > 20 || new Set(highlights).size !== highlights.length ||
        highlights.some(id => typeof id !== "string" || !/^[a-zA-Z0-9_-]{1,100}$/.test(id)) ||
        (!approved && highlights.length)) return null;
    if (featureId && summary) {
      if (launches.has(featureId)) return null;
      launches.add(featureId);
    }
    sources.add(sourceId);
    entries.push({ sourceId, featureId, testing, summary, approved, highlights });
  }
  return { ...change, runId, snapshotId, entries };
}
export type NoteWrite = NonNullable<ReturnType<typeof noteWrite>>;

export function relayId(id: unknown): id is string {
  return typeof id === "string" && /^[a-f0-9]{64}$/.test(id);
}

export function relayReplay({ deliveryId, generation }: Record<string, unknown>) {
  return relayId(deliveryId) && typeof generation === "number" && Number.isSafeInteger(generation) && generation >= 0
    ? { deliveryId, generation } : null;
}

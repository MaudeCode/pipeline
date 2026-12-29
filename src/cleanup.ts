import { archiveProblem, type Archive } from "./builds";
import type { Observation } from "./apple";
import { UUID, type AppleApp, type Config } from "./config";
import { enabledForDistribution, type Flag } from "./feature-flags";
import { MINUTE_MS, type Store } from "./store";
import { sameRepository, TICKET_KEY } from "./validation";

type Evidence = Pick<AppleApp, "repository" | "appId" | "bundleId" | "platform" | "storefront"> &
  Pick<Archive["snapshot"], "repositoryId" | "version" | "number" | "revision" | "sha" | "runId"> & {
  featureId: string; appleBuildId: string; snapshotId: string; archiveSha256: string | null;
  /** Where people could first install it, and since when. */
  channel: "testflight" | "store"; availableAt: string; observedAt: string;
};

export type Cleanup = {
  shipment: NonNullable<AppleApp["cleanup"]> & {
    evidence: Evidence; url: string; marker: string; body: ReturnType<typeof removalTicket>;
  };
  quarantine: string | null;
  ticket: { key: string; url: string } | null;
  problem: string | null;
  /** A delivery began and never said how it ended. */
  interrupted: boolean;
};

function removalTicket(e: Evidence, flag: Flag, marker: string, scope: string) {
  return {
    requestId: crypto.randomUUID(), title: `Retire the ${e.featureId} build flag in ${e.repository}`,
    kind: "chore", difficulty: "med", labels: ["chore", "med", scope], scopes: [scope], status: "todo",
    automationReady: false, holdReason: "Owner review required. Recheck Distribution and the current revision before removal and merge.",
    description: [
      marker, `Owner: ${flag.owner} (${flag.activationTicket})`,
      `${e.channel === "store" ? `App Store ${e.storefront}` : "Public TestFlight"}: ${e.bundleId} ${e.version} (${e.number}), Apple build ${e.appleBuildId}, available ${e.availableAt}, verified ${e.observedAt}.`,
      `Source: ${e.repository}@${e.sha}, run ${e.runId}, revision ${e.revision}, snapshot ${e.snapshotId}, archive SHA-256 ${e.archiveSha256}.`,
      "Keep the enabled implementation, resources and dependencies. Remove only this temporary guard, obsolete fallback and declaration in a reviewed PR.",
    ].join("\n"),
    acceptanceCriteria: [
      "Read get_feature_flag before editing and again before merge. Stop on rollback, hold, changed revision or missing shipment proof.",
      "Test equivalent behavior and unaffected flags. Preserve old builds, approvals, history and the permanent ID.",
      "After merge import the default branch in Pipeline and verify archival. Never auto-merge or dispatch work.",
    ].join("\n"),
  };
}

function trustedBuild(config: Config, { appId, platform, repositoryId }: Pick<Evidence, "appId" | "platform" | "repositoryId">) {
  return config.builds?.apps.some(a => a.appId === appId && a.platform === platform && a.repositoryId === repositoryId);
}

/**
 * Every build people can install now, from the public TestFlight link or the App Store. Called inside the transaction
 * that accepted the Apple read. Imports and notifications never call this.
 */
export async function captureShipments(store: Store, config: Config, app: AppleApp, current: Observation) {
  const { cleanup, repository, appId, bundleId, platform, storefront } = app;
  if (!cleanup || !config.kanvil) return;
  for (const live of current.builds) {
    const { version, number } = live;
    if (!(live.publicActive || live.storeActive) || !/^[1-9]\d{0,14}$/.test(number)) continue;
    const archive = await store.numberedBuild(appId, platform, version, number);
    if (!archive || archive.snapshot.variant !== "distribution") continue;
    const { snapshot, receipt } = archive;
    const { repositoryId, revision, sha, runId } = snapshot;
    if (!sameRepository(snapshot.repository, repository) || snapshot.bundleId !== bundleId ||
        !trustedBuild(config, { appId, platform, repositoryId })) continue;
    const item = current.history.find(b => b.id === live.id);
    if (!item || (item.publicAt ?? item.storeAt) === undefined) continue;
    const { publicAt = Infinity, storeAt = Infinity } = item;
    const availableAt = Math.min(publicAt, storeAt);
    const identities = current.history.filter(b => b.version === version && b.number === number).length;
    const ambiguous = (live.storeActive && current.selections.some(s => s.version === version && s.id !== live.id)) ||
      Date.parse(snapshot.reservedAt) > availableAt;
    const quarantine = ambiguous ? "Ambiguous Apple build" : archiveProblem(archive, item.mapping, identities);
    const frozen = await store.flagRevision(repository, revision);
    for (const featureId of snapshot.included) {
      const flag = frozen?.catalog.flags.find(f => f.id === featureId);
      if (!flag || !enabledForDistribution(flag) || (receipt && !receipt.included.includes(featureId))) continue;
      const evidence: Evidence = {
        repository, repositoryId, appId, bundleId, platform, storefront, featureId, version, number, appleBuildId: live.id,
        channel: storeAt < publicAt ? "store" : "testflight",
        availableAt: new Date(availableAt).toISOString(), observedAt: new Date(current.verifiedAt).toISOString(),
        revision, sha, runId, snapshotId: snapshot.id, archiveSha256: receipt?.archiveSha256 ?? null,
      };
      const marker = `Pipeline cleanup ${platform}/${appId}/${featureId}`;
      const { projectId, scope, mode } = cleanup;
      await store.recordCleanup({ projectId, scope, mode, evidence, url: config.kanvil.url, marker, body: removalTicket(evidence, flag, marker, scope) }, quarantine);
    }
  }
}

/** Nothing was asked of Kanvil, or it refused, so no ticket was opened. */
const UNREACHABLE = "Kanvil unavailable";
/** It was asked for a ticket and may have opened it. */
const UNCONFIRMED = "Kanvil did not confirm the ticket";
const REFUSED = [400, 401, 403, 404, 422, 429];

type Ticket = { id: string; projectId: string; key: string; description: string };

/** Search even archived tickets before writing. A partial or ambiguous answer must not cause a create. */
async function deliver({ url, projectId, marker, body }: Cleanup["shipment"], reader: string, writer: string,
                       send: typeof fetch, signal: AbortSignal, stillEnabled: () => Promise<boolean>) {
  const path = url + "/api/v1/projects/" + projectId + "/tickets";
  async function request(token: string, query: string, data?: object) {
    let refused = !data;
    try {
      const response = await send(path + query, {
        method: data ? "POST" : "GET", headers: { authorization: "Bearer " + token, "content-type": "application/json" },
        body: data && JSON.stringify(data), signal, redirect: "error", cache: "no-store",
      });
      if (response.ok) return await response.json();
      refused ||= REFUSED.includes(response.status);
      await response.body?.cancel();
    } catch {}
    throw new Error(refused ? UNREACHABLE : UNCONFIRMED);
  }
  const query = new URLSearchParams({ q: marker, archived: "include", view: "full" });
  const { items, total } = await request(reader, "?" + query) as { items: Ticket[]; total: number };
  if (!Array.isArray(items) || total !== items.length || items.some(t => typeof t.description !== "string")) {
    throw new Error(UNREACHABLE);
  }
  const matches = items.filter(t => t.description.split("\n").includes(marker));
  if (matches.length > 1) return null;
  if (!matches.length && !await stillEnabled()) return undefined;
  const ticket = matches[0] ?? await request(writer, "", body) as Ticket;
  if (!UUID.test(ticket.id) || ticket.projectId !== projectId || !TICKET_KEY.test(ticket.key) ||
      !ticket.description.split("\n").includes(marker)) throw new Error(UNCONFIRMED);
  return { key: ticket.key, url: url + "/projects/" + projectId + "/tickets/" + ticket.id };
}

/** Attempt leases guard local concurrency. Kanvil's request receipt covers a lost reply or a crashed worker. */
export async function deliverCleanups(store: Store, config: Config, send: typeof fetch, now: () => number, deadline = AbortSignal.timeout) {
  const { kanvil, cleanupToken } = config;
  if (!kanvil || !cleanupToken) return;
  for (const { cleanup, repository, appId, platform, bundleId } of config.apple) {
    if (cleanup?.mode !== "live") continue;
    const { url } = kanvil;
    const { projectId } = cleanup;
    for (const { shipment: saved, problem: last, interrupted } of await store.cleanups(repository, now())) {
      // One that has not opened goes where the app's tickets go now. A request belongs to the project it was made in,
      // so one that may have opened there is settled there first. Another Kanvil can't be asked about it.
      const sent = saved.url === url && (interrupted || (last !== null && last !== UNREACHABLE));
      const shipment = sent || (saved.url === url && saved.projectId === projectId) ? saved :
        { ...saved, url, projectId, body: { ...saved.body, requestId: crypto.randomUUID() } };
      const e = shipment.evidence;
      if (e.appId !== appId || e.platform !== platform || e.bundleId !== bundleId || shipment.mode !== "live" ||
          !trustedBuild(config, e)) continue;
      // Asked again just before a ticket is created: the operator may have turned tickets off while Kanvil searched.
      const stillEnabled = async () => {
        if (config.kanvil !== kanvil || !config.apple.some(a => a.appId === appId && a.cleanup?.mode === "live" && a.cleanup.projectId === projectId)) return false;
        const flag = (await store.flagRevision(repository))?.catalog.flags.find(f => f.id === e.featureId);
        return !!flag && enabledForDistribution(flag) && await store.leads();
      };
      const attempt = await store.locked(async () => await stillEnabled() ? store.beginCleanup(shipment, now()) : null);
      if (!attempt) continue;
      let ticket = null;
      let problem = sent ? last ?? UNCONFIRMED : null;
      try {
        const result = await deliver(shipment, kanvil.token, cleanupToken, send, deadline(8000), stillEnabled);
        if (result === null) problem = "Multiple matching cleanup tickets";
        ticket = result ?? null;
        if (ticket) problem = null;
      } catch (error) {
        if (!sent) problem = (error as Error).message;
      }
      await store.finishCleanup(repository, attempt, ticket, problem, now() + MINUTE_MS);
    }
  }
}

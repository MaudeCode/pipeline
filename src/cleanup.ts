import type { Archive } from "./builds";
import type { Observation } from "./apple";
import { UUID, type AppleApp, type Config } from "./config";
import { enabledForDistribution, type Flag } from "./feature-flags";
import type { Store } from "./store";
import { TICKET_KEY } from "./validation";

type Evidence = Pick<AppleApp, "repository" | "appId" | "bundleId" | "platform" | "storefront"> &
  Pick<Archive["snapshot"], "repositoryId" | "version" | "number" | "revision" | "sha" | "runId"> & {
  featureId: string; appleBuildId: string; storeAt: string; observedAt: string; snapshotId: string; archiveSha256: string | null;
};

export type Cleanup = {
  shipment: NonNullable<AppleApp["cleanup"]> & {
    evidence: Evidence; url: string; marker: string; body: ReturnType<typeof removalTicket>;
  };
  quarantine: string | null;
  ticket: { key: string; url: string } | null;
  problem: string | null;
};

function removalTicket(e: Evidence, flag: Flag, marker: string, scope: string) {
  return {
    requestId: crypto.randomUUID(), title: `Retire the ${e.featureId} build flag in ${e.repository}`,
    kind: "chore", difficulty: "med", labels: ["chore", "med", scope], scopes: [scope], status: "todo",
    automationReady: false, holdReason: "Owner review required. Recheck Distribution and the current revision before removal and merge.",
    description: [
      marker, `Owner: ${flag.owner} (${flag.activationTicket})`,
      `App Store ${e.storefront}: ${e.bundleId} ${e.version} (${e.number}), Apple build ${e.appleBuildId}, available ${e.storeAt}, verified ${e.observedAt}.`,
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

/** Called inside the transaction that accepted the Apple read. Imports and notifications never call this. */
export async function captureShipment(store: Store, config: Config, app: AppleApp, current: Observation) {
  const live = current.builds.find(b => b.storeActive);
  const { cleanup, repository, appId, bundleId, platform, storefront } = app;
  if (!live || !cleanup || !config.kanvil || !/^[1-9]\d{0,14}$/.test(live.number)) return;
  const { version, number } = live;
  const archive = await store.numberedBuild(appId, platform, version, number);
  if (!archive || archive.snapshot.variant !== "distribution") return;
  const { snapshot, receipt } = archive;
  const { repositoryId, revision, sha, runId } = snapshot;
  if (snapshot.repository.toLowerCase() !== repository.toLowerCase() || snapshot.bundleId !== bundleId ||
      !trustedBuild(config, { appId, platform, repositoryId })) return;
  const item = current.history.find(b => b.id === live.id);
  if (item?.storeAt === undefined) return;
  const ambiguous = current.history.some(b => b.id !== live.id && b.version === version && b.number === number) ||
    current.selections.some(s => s.version === version && s.id !== live.id) ||
    (item.mapping && item.mapping.sha !== sha) || Date.parse(snapshot.reservedAt) > item.storeAt;
  const quarantine = ambiguous ? "Ambiguous Apple build" : !receipt ? "Missing product receipt" : null;
  const frozen = await store.flagRevision(repository, revision);
  for (const featureId of snapshot.included) {
    const flag = frozen?.catalog.flags.find(f => f.id === featureId);
    if (!flag || !enabledForDistribution(flag) || (receipt && !receipt.included.includes(featureId))) continue;
    const evidence = {
      repository, repositoryId, appId, bundleId, platform, storefront, featureId, version, number, appleBuildId: live.id,
      storeAt: new Date(item.storeAt).toISOString(), observedAt: new Date(current.verifiedAt).toISOString(),
      revision, sha, runId, snapshotId: snapshot.id, archiveSha256: receipt?.archiveSha256 ?? null,
    };
    const marker = `Pipeline cleanup ${platform}/${appId}/${featureId}`;
    const { projectId, scope, mode } = cleanup;
    await store.recordCleanup({ projectId, scope, mode, evidence, url: config.kanvil.url, marker, body: removalTicket(evidence, flag, marker, scope) }, quarantine);
  }
}

type Ticket = { id: string; projectId: string; key: string; description: string };

/** Search even archived tickets before writing. A partial or ambiguous answer must not cause a create. */
async function deliver({ url, projectId, marker, body }: Cleanup["shipment"], reader: string, writer: string,
                       send: typeof fetch, signal: AbortSignal, stillEnabled: () => Promise<boolean>) {
  const path = url + "/api/v1/projects/" + projectId + "/tickets";
  async function request(token: string, query: string, data?: object) {
    const response = await send(path + query, {
      method: data ? "POST" : "GET", headers: { authorization: "Bearer " + token, "content-type": "application/json" },
      body: data && JSON.stringify(data), signal, redirect: "error", cache: "no-store",
    });
    if (response.ok) return response.json();
    await response.body?.cancel();
    throw new Error("Kanvil unavailable");
  }
  const query = new URLSearchParams({ q: marker, archived: "include", view: "full" });
  const { items, total } = await request(reader, "?" + query) as { items: Ticket[]; total: number };
  if (!Array.isArray(items) || total !== items.length || items.some(t => typeof t.description !== "string")) {
    throw new Error("Incomplete search");
  }
  const matches = items.filter(t => t.description.split("\n").includes(marker));
  if (matches.length > 1) return null;
  if (!matches.length && !await stillEnabled()) return undefined;
  const ticket = matches[0] ?? await request(writer, "", body) as Ticket;
  if (!UUID.test(ticket.id) || ticket.projectId !== projectId || !TICKET_KEY.test(ticket.key) ||
      !ticket.description.split("\n").includes(marker)) throw new Error("Unconfirmed ticket");
  return { key: ticket.key, url: url + "/projects/" + projectId + "/tickets/" + ticket.id };
}

/** Attempt leases guard local concurrency. Kanvil's request receipt covers a lost reply or a crashed worker. */
export async function deliverCleanups(store: Store, config: Config, send: typeof fetch, now: () => number, deadline = AbortSignal.timeout) {
  const { kanvil, cleanupToken } = config;
  if (!kanvil || !cleanupToken) return;
  for (const { cleanup, repository, appId, platform, bundleId } of config.apple) {
    if (cleanup?.mode !== "live") continue;
    for (const { shipment } of await store.cleanups(repository, now())) {
      const e = shipment.evidence;
      if (e.appId !== appId || e.platform !== platform || e.bundleId !== bundleId || shipment.mode !== "live" ||
          !trustedBuild(config, e) ||
          shipment.url !== kanvil.url || shipment.projectId !== cleanup.projectId) continue;
      const stillEnabled = async () => {
        const flag = (await store.flagRevision(repository))?.catalog.flags.find(f => f.id === e.featureId);
        return !!flag && enabledForDistribution(flag) && await store.leads();
      };
      const attempt = await store.locked(async () => await stillEnabled() ? store.beginCleanup(e, now()) : null);
      if (!attempt) continue;
      let ticket = null;
      let problem = null;
      try {
        const result = await deliver(shipment, kanvil.token, cleanupToken, send, deadline(8000), stillEnabled);
        if (result === null) problem = "Multiple matching cleanup tickets";
        ticket = result ?? null;
      } catch {
        problem = "Kanvil unavailable";
      }
      await store.finishCleanup(repository, attempt, ticket, problem, now() + 60_000);
    }
  }
}

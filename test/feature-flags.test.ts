import { afterEach, expect, test } from "bun:test";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { relayPair } from "./relay-peer";
import fixture from "../docs/build-v1.json";
import { REBUILD_RELEASE } from "../src/fake-github";
import { app, appleEvent, applePeer } from "./apple-peer";
import { harness, MINUTE, REPOS, within, type Harness } from "./harness";

let h: Harness;
afterEach(() => h?.cleanup());
const [api, web] = REPOS;
const feature = { id: "reader", name: "Reader", rationale: "Read offline", owner: "Books", activationTicket: "APP-1", prerequisites: ["APP-2"] };
const path = "/api/feature-flags";
const read = async (repository = api, query = "") => (await h.call("GET", `${path}?repository=${repository}${query}`)).body;
const change = (action: string, expectedRevision: number, featureId = feature.id) =>
  ({ repository: api, featureId, action, expectedRevision, reason: "Owner decision", requestId: crypto.randomUUID() });
const decide = (action: string, revision: number, id?: string) => h.call("POST", path + "/decision", change(action, revision, id));

async function enroll(repository = api, features = [feature], expectedRevision = 0) {
  const sha = h.fake.commit(repository, "Declare flags");
  h.fake.flagManifests.set(sha, JSON.stringify({ version: 1, features }));
  return h.call("POST", path + "/import", { repository, sha, expectedRevision, requestId: crypto.randomUUID(), reason: "Review declarations" });
}

const keys = generateKeyPair("RS256");
const issuer = "https://token.actions.githubusercontent.com";
async function setup(extra?: { env: Record<string, string>; fetch: (req: Request) => Promise<Response> }) {
  const peer: typeof fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init);
    if (req.url === issuer + "/.well-known/jwks") return Response.json({ keys: [{ ...await exportJWK((await keys).publicKey), kid: "test" }] });
    return extra ? extra.fetch(req) : new Response(null, { status: 404 });
  }, { preconnect: fetch.preconnect });
  h = await harness({ env: { BUILD_WORKFLOWS: JSON.stringify(fixture.trust), ...extra?.env }, fetch: peer });
  return peer;
}

test("the operator can discover flags outside Releases and trace a retired feature to its own import", async () => {
  h = await harness();
  await enroll(api, []);
  const first = new Date(h.clock.t + 1000).toISOString();
  h.clock.advance(1000);
  await enroll(api, [feature], 1);
  h.clock.advance(1000);
  await enroll(api, [], 2);
  expect((await h.call("GET", path + "/repositories")).body).toEqual({ repositories: [api] });
  const retired = await read(api, "&featureId=reader");
  expect(retired.activity.map((a: any) => a.at)).toEqual([new Date(h.clock.t).toISOString(), first]);
  const { headers } = await h.issueToken({ name: "release", permissions: { release: true }, repositories: [web] });
  expect((await h.call("GET", path + "/repositories", undefined, headers)).body).toEqual({ repositories: [] });
});

test("the catalog distinguishes unenrolled, missing and inconsistent Git declarations and preserves retired identities", async () => {
  h = await harness();
  expect(await read()).toMatchObject({ status: "unregistered", revision: 0 });
  const imported = await enroll();
  expect(imported.status).toBe(200);
  expect(await read()).toMatchObject({ status: "current", flags: [{ ...feature, availability: "dev" }] });
  const sha = h.fake.commit(api, "Remove the manifest");
  h.fake.flagManifests.delete(sha);
  expect(await read()).toMatchObject({ status: "missing", builds: null });
  expect((await enroll(api, [feature, feature], 1)).status).toBe(422);
  expect(await read()).toMatchObject({ status: "inconsistent", builds: null });
  expect((await enroll(api, [{ ...feature, activationTicket: "APP-4" }], 1)).status).toBe(409);
  expect((await enroll(api, [], 1)).status).toBe(200);
  expect(await read()).toMatchObject({ flags: [{ id: feature.id, state: "retired" }], builds: { dev: [] } });
  expect((await enroll(api, [feature], 2)).status).toBe(409);
  expect(await read(api, "&revision=1")).toMatchObject({ revision: 1, flags: [{ ...feature, retired: false }] });
});

test("an import preview names what the import will do, refuses what it refuses and writes nothing", async () => {
  h = await harness();
  const preview = async () => h.call("GET", `${path}/import?repository=${api}`);
  expect(await preview()).toMatchObject({ status: 422, body: { error: "No .github/feature-flags.json on the default branch" } });
  const second = { ...feature, id: "notes", name: "Notes" };
  const declare = (features: object[]) => {
    const sha = h.fake.commit(api, "Declare flags");
    h.fake.flagManifests.set(sha, JSON.stringify({ version: 1, features }));
    return sha;
  };
  const sha = declare([feature, second]);
  expect((await preview()).body).toEqual({ repository: api, revision: 0, sha, status: "unregistered", changes: [
    { id: "reader", name: "Reader", change: "added" }, { id: "notes", name: "Notes", change: "added" },
  ] });
  expect(await read()).toMatchObject({ status: "unregistered", revision: 0 });
  expect((await enroll(api, [feature, second])).status).toBe(200);
  expect((await preview()).body).toMatchObject({ revision: 1, status: "current", changes: [] });
  declare([{ ...feature, owner: "Library" }]);
  expect((await preview()).body).toMatchObject({ status: "inconsistent", changes: [
    { id: "reader", change: "changed" }, { id: "notes", change: "retired" },
  ] });
  await decide("hold", 1, "notes");
  expect(await preview()).toMatchObject({ status: 409, body: { error: expect.stringContaining("notes") } });
});

test("a repository decision changes only future build audiences and never changes another app", async () => {
  await setup();
  const second = { ...feature, id: "notes" };
  expect((await enroll(api, [feature, second])).status).toBe(200);
  expect((await enroll(web)).status).toBe(200);
  expect((await decide("internal", 1)).status).toBe(200);
  expect((await decide("distribution", 2, second.id)).status).toBe(200);
  expect(await read()).toMatchObject({ flags: [{ state: "internal" }, { state: "public" }],
    builds: { dev: ["reader", "notes"], internalOnly: ["reader", "notes"], distribution: ["notes"] } });
  expect((await decide("shipped", 3, second.id)).status).toBe(200);
  expect((await read()).flags[1]).toMatchObject({ state: "public", shipped: true });
  expect((await read(web)).builds).toEqual({ dev: ["reader"], internalOnly: [], distribution: [] });
});

test("a hold stops a delegated token until it is lifted, and the operator chooses builds directly without a reason", async () => {
  await setup();
  await enroll();
  const { headers: delegated } = await h.issueToken({ name: "owner", permissions: { flagOwner: true } });
  const send = (action: string, revision: number, headers?: Record<string, string>) => {
    const { reason: _, ...write } = change(action, revision);
    return h.call("POST", path + "/decision", write, headers);
  };
  expect((await send("hold", 1)).status).toBe(400);
  await decide("hold", 1);
  expect((await send("internal", 2, delegated)).status).toBe(409);
  expect((await send("internal", 2)).status).toBe(200);
  expect(await read()).toMatchObject({ flags: [{ state: "internal", hold: null }], builds: { internalOnly: ["reader"], distribution: [] } });
  expect((await send("distribution", 3, delegated)).status).toBe(200);
});

test("one of two copies wins a revision and a lost response replays only for the identical write", async () => {
  h = await harness();
  expect((await enroll()).status).toBe(200);
  const other = h.at(await h.start());
  const writes = [change("hold", 1), { ...change("hold", 1), reason: "Wait for review" }];
  const send = (body: object) => h.call("POST", path + "/decision", body);
  const responses = await Promise.all([send(writes[0]!), other.call("POST", path + "/decision", writes[1])]);
  expect(responses.map(r => r.status).sort()).toEqual([200, 409]);
  const winner = responses.findIndex(r => r.status === 200);
  const write = writes[winner]!;
  expect((await send(write)).body).toEqual(responses[winner]!.body);
  expect((await send({ ...write, reason: "changed" })).status).toBe(409);
  const result = await other.call("GET", `${path}?repository=${api}&featureId=reader`);
  expect(result.body).toMatchObject({ revision: 2, flag: { hold: write.reason }, history: [
    { expectedRevision: 1, actor: "operator:bearer", reason: write.reason, at: new Date(h.clock.t).toISOString(), before: { hold: null }, after: { hold: write.reason } },
  ] });
});

async function candidate() {
  await setup();
  h.fake.setWorkflows(api, [{ ...REBUILD_RELEASE, content: REBUILD_RELEASE.content + "      build_intent: { type: string }\n" }]);
  expect((await enroll()).status).toBe(200);
  const sha = h.fake.head(api).sha;
  return { sha, input: { ...fixture.reserve, sha, dispatchSha: sha } };
}

async function workflow(run: number, file = "nightly.yml", claims = {}, repository = api) {
  const sha = h.fake.head(repository).sha;
  const token = await new SignJWT({
    repository, repository_id: "12345", run_id: String(run), sha, ref: "refs/heads/main",
    event_name: file === "nightly.yml" ? "schedule" : "workflow_dispatch",
    workflow_ref: `${repository}/.github/workflows/${file}@refs/heads/main`, workflow_sha: sha, ...claims,
  }).setProtectedHeader({ alg: "RS256", kid: "test" }).setIssuer(issuer).setAudience(fixture.trust.audience)
    .setIssuedAt(h.clock.t / 1000).setExpirationTime(h.clock.t / 1000 + 300).sign((await keys).privateKey);
  return { authorization: "Bearer " + token };
}

const builds = "/api/builds/v1/";
const reserve = (body: object, headers: Record<string, string>, caller = h.call) => caller("POST", builds + "reserve", body, headers);
const release = (sha: string) => ({ repository: api, tag: "v1.0.0", sha });

test("trusted apps discover a first flag without an operator import", async () => {
  await setup();
  const sha = h.fake.commit(api, "First declaration");
  h.fake.flagManifests.set(sha, JSON.stringify({ version: 1, features: [feature] }));
  expect((await h.call("GET", path + "/repositories")).body.repositories).toContain(api);
  expect(await read()).toMatchObject({ revision: 1, builds: { dev: ["reader"], distribution: [], internalOnly: [] } });
});

test("a new declaration defaults to Dev without changing the enabled flag or requiring import", async () => {
  await candidate();
  await decide("distribution", 1);
  const sha = h.fake.commit(api, "Add a feature and rename the first");
  h.fake.flagManifests.set(sha, JSON.stringify({ version: 1, features: [
    { ...feature, name: "Offline reader" }, { ...feature, id: "notes", name: "Notes", activationTicket: "APP-3" },
  ] }));
  const preview = (await h.call("GET", "/api/releases?repository=" + api)).body.build;
  expect(preview).toMatchObject({ blocked: [], included: ["reader"], declared: ["notes", "reader"] });
  expect(await read()).toMatchObject({ revision: 3, status: "current", flags: [
    { name: "Offline reader", state: "public" }, { id: "notes", state: "dev" },
  ] });
});

test("build preflight blocks stale declarations but leaves unreleased and held features out", async () => {
  const { sha } = await candidate();
  const preview = async () => (await h.call("GET", "/api/releases?repository=" + api)).body.build;
  expect(await preview()).toMatchObject({ blocked: [], included: [], flags: [{ state: "dev" }] });
  expect((await decide("hold", 1)).status).toBe(200);
  expect(await preview()).toMatchObject({ blocked: [], included: [], flags: [{ state: "dev", decision: "Held" }] });
  const changed = h.fake.commit(api, "Change declarations");
  h.fake.flagManifests.set(changed, JSON.stringify({ version: 1, features: [] }));
  expect((await h.call("POST", "/api/releases", release(sha))).body.error).toContain("declaration");
  expect(h.fake.dispatchRequests).toHaveLength(0);
});

test("build preflight pins the selected source and revision across a newer compatible head and automatic patches", async () => {
  const { sha } = await candidate();
  const head = h.fake.commit(api, "Unrelated");
  h.fake.setRefs(api, { defaultBranch: "main", branches: ["main"], tags: ["v0.9.0"] });
  await h.call("POST", "/api/release-repositories", { repository: api, patchAfterDays: 1 });
  h.clock.advance(2 * 86400000);
  expect((await decide("distribution", 1)).status).toBe(200);
  await h.tick();
  const inputs = h.fake.dispatchRequests[0]?.inputs;
  expect(inputs).toMatchObject({ tag: "v0.9.1", sha: head });
  expect(JSON.parse(String(inputs?.build_intent))).toMatchObject({ revision: 2, dispatchSha: head, sha: head, included: ["reader"] });
  expect((await h.call("POST", "/api/releases", { ...release(sha), expectedRevision: 1 })).status).toBe(409);
});

test("build reservation binds the original scheduled run even after decisions and notes change", async () => {
  const { input } = await candidate();
  await decide("internal", 1);
  const headers = await workflow(37);
  const preview = await h.call("GET", builds + "preview", undefined, headers);
  expect(preview.body.build).toMatchObject({ revision: 2, included: ["reader"], variant: "internalOnly", blocked: [] });
  const first = await reserve(input, headers);
  expect(first.status).toBe(200);
  expect(first.body).toMatchObject({ snapshot: { ...input, runId: "37" }, receipt: null });
  await decide("hold", 2);
  expect((await reserve(input, headers)).body).toEqual(first.body);
  expect((await h.call("GET", builds + "snapshot", undefined, headers)).body).toEqual(first.body);
  expect((await reserve({ ...input, approvedNotes: "replacement" }, headers)).status).toBe(409);
  const product = { ...fixture.receipt, sha: input.sha, snapshotId: first.body.snapshot.id };
  const report = (change = {}) => h.call("POST", builds + "receipt", { ...product, ...change }, headers);
  for (const change of [{ included: [] }, { number: "42" }, { appId: "456" }, { exportMethod: "app-store-connect" }, { sha: "0".repeat(40) }]) {
    expect((await report(change)).status).toBe(409);
  }
  expect((await report()).body.receipt).toMatchObject(product);
  expect((await report()).body.receipt).toMatchObject(product);
  expect((await report({ archiveSha256: "0".repeat(64) })).status).toBe(409);
});

test("Relay preserves workflow identity and frozen writes across a lost build response", async () => {
  const observer = app(api, fixture.reserve.appId, "us");
  observer.config.bundleId = fixture.reserve.bundleId;
  const { env, fetchApple } = applePeer([observer], () => h.clock.now());
  const peer = await setup({ env, fetch: req => fetchApple(req.url, { headers: req.headers }) });
  await enroll();
  await decide("internal", 1);
  const sha = h.fake.head(api).sha;
  const dispatchSha = h.fake.commit(api, "Compatible dispatch source");
  const own = await workflow(41, "release.yml");
  const input = { ...fixture.reserve, sha, dispatchSha, variant: "distribution", included: [] };
  const { a, b, close } = await relayPair(h, peer);
  try {
    const [first, second, standby, failover] = await Promise.all([a.open(0), a.open(1), b.open(0), b.open(1)]);
    const request = (op: string, data?: object, headers: object = own, selected?: string) => ({
      ...(selected && { sha: selected }),
      v: 1, type: "request", id: crypto.randomUUID(), op, headers: { ...headers, "content-type": "application/json" },
      body: data ? Buffer.from(JSON.stringify(data)).toString("base64") : "",
    });
    async function exchange(socket: typeof first, message: ReturnType<typeof request>, status = 200) {
      socket.send(JSON.stringify(message));
      const gateway = socket === first || socket === second ? a : b;
      const reply = await gateway.read(socket === first || socket === standby ? 0 : 1);
      expect(reply.socket).toBe(socket);
      expect(reply.command).toMatchObject({ v: 1, type: "response", id: message.id, status,
        headers: { "content-type": "application/json;charset=utf-8", "cache-control": "no-store" } });
      return JSON.parse(Buffer.from(reply.command.body, "base64").toString());
    }
    expect(await exchange(second, request("snapshot", undefined, {}), 401)).toEqual({ error: "A trusted GitHub Actions workflow is required" });
    await exchange(standby, request("preview", undefined, await workflow(41, "unknown.yml")), 403);
    const preview = await exchange(first, request("preview", undefined, own, sha));
    expect(preview.build).toMatchObject({ sha, dispatchSha, variant: "distribution", included: [], declared: ["reader"] });
    // Drop the gateway connection after commit without returning the response to the runner.
    const original = await exchange(first, request("reserve", input));
    first.terminate();
    await decide("distribution", 2);
    expect(await exchange(failover, request("reserve", input))).toEqual(original);
    expect(await exchange(second, request("snapshot"))).toEqual(original);
    await exchange(failover, request("reserve", { ...input, sha: dispatchSha }), 409);
    await exchange(failover, request("reserve", { ...input, included: ["reader"] }), 409);
    await exchange(standby, request("snapshot", undefined, await workflow(42, "release.yml")), 404);
    const snapshotId = original.snapshot.id;
    const product = { ...fixture.receipt, snapshotId, sha, variant: "distribution", exportMethod: "app-store-connect" };
    await exchange(second, request("receipt", product), 409);
    const receipt = { ...product, included: [] };
    const saved = await exchange(second, request("receipt", receipt));
    expect(await exchange(standby, request("receipt", receipt))).toEqual(saved);
    const notes = { snapshotId, entries: [{ sourceId: "fix", summary: "Search", approved: true }],
      expectedRevision: 0, requestId: "run-41", reason: "Reviewed" };
    const audit = await exchange(failover, request("writeNotes", notes));
    expect(await exchange(standby, request("writeNotes", notes))).toEqual(audit);
    expect((await exchange(second, request("notes"))).edit).toEqual(audit.audit);
    expect((await exchange(failover, request("notes/history"))).edits).toEqual([audit.audit]);
    expect(h.logs.join("")).not.toContain(own.authorization);
  } finally {
    await close();
  }
});

test("build workflow authority and product evidence cannot cross repositories or audiences", async () => {
  const { input } = await candidate();
  await decide("internal", 1);
  const headers = await workflow(8, "release.yml");
  const body = { ...input, variant: "distribution", included: [] };
  expect((await reserve(body, headers)).status).toBe(200);
  for (const change of [{ repository: web }, { repository_id: "7" }, { event_name: "pull_request" }, { ref: "refs/heads/dev" }]) {
    expect((await reserve(body, await workflow(8, "release.yml", change))).status).toBe(403);
  }
  expect((await h.call("POST", builds + "reserve", body)).status).toBe(401);
  expect((await reserve(body, { authorization: headers.authorization.slice(0, -8) + "AAAAAAAA" })).status).toBe(401);
  expect((await reserve({ ...body, repository: web }, headers)).status).toBe(403);
  expect((await reserve({ ...body, appId: "1234" }, headers)).status).toBe(403);
  const other = await workflow(9, "release.yml");
  expect((await h.call("GET", builds + "snapshot", undefined, other)).status).toBe(404);
  for (const change of [{ included: ["reader"] }, { declared: [] }, { revision: 1 }, { sha: "f".repeat(40) }]) {
    expect((await reserve({ ...body, number: "42", ...change }, other)).status).toBe(409);
  }
  const { snapshot } = (await reserve(body, headers)).body;
  const receipt = { ...fixture.receipt, snapshotId: snapshot.id, sha: input.sha, variant: "distribution", exportMethod: "app-store-connect" };
  expect((await h.call("POST", builds + "receipt", receipt, headers)).status).toBe(409);
  expect((await h.call("POST", builds + "receipt", { ...receipt, included: [] }, headers)).status).toBe(200);
});

test("build numbers have a single winner across workers and variants", async () => {
  const { input } = await candidate();
  await decide("internal", 1);
  const other = h.at(await h.start());
  const runs = [await workflow(10), await workflow(11, "release.yml")];
  const results = await Promise.all([reserve(input, runs[0]!), reserve({ ...input, included: [], variant: "distribution" }, runs[1]!, other.call)]);
  expect(results.map(r => r.status).sort()).toEqual([200, 409]);
  expect(results.find(r => r.status === 409)?.body.error).toContain("number");
});

test("build evidence permits one same-source rebuild only for changed distribution contents", async () => {
  const { sha, input } = await candidate();
  await decide("distribution", 1);
  const headers = await workflow(28, "release.yml");
  h.fake.setRefs(api, { defaultBranch: "main", branches: ["main"], tags: ["v1.0.0"] });
  const rebuild = () => h.call("POST", "/api/releases/rebuild", release(sha));
  const first = await reserve({ ...input, variant: "distribution" }, headers);
  expect(first.status).toBe(200);
  await decide("hold", 2);
  expect((await rebuild()).body.error).toContain("verified");
  const product = { ...fixture.receipt, sha, snapshotId: first.body.snapshot.id, variant: "distribution", exportMethod: "app-store-connect" };
  expect((await h.call("POST", builds + "receipt", product, headers)).status).toBe(200);
  expect((await h.call("GET", "/api/releases?repository=" + api)).body.rebuild.available).toBe(true);
  const started = await rebuild();
  expect(started.status).toBe(202);
  expect((await rebuild()).body.release.run).toEqual(started.body.release.run);
  const next = await workflow(started.body.release.run.id, "release.yml");
  const replacement = { ...input, variant: "distribution", revision: 3, included: [] };
  expect((await reserve(replacement, next)).status).toBe(409);
  const second = await reserve({ ...replacement, number: "42" }, next);
  expect(second.body.snapshot.included).toEqual([]);
  expect((await h.call("POST", builds + "receipt", { ...product, number: "42", included: [], snapshotId: second.body.snapshot.id }, next)).status).toBe(200);
  h.fake.completeRun(started.body.release.run.id);
  expect((await rebuild()).status).toBe(200);
  expect(h.fake.dispatchRequests).toHaveLength(1);
  expect(h.fake.taggedCommit(api, "v1.0.0")).toBe(sha);
});

test.each(["accepted", "lost response", "lost response then retry"])("a dispatched build cannot substitute another compatible source or version (%s)", async mode => {
  const { sha, input } = await candidate();
  await decide("distribution", 1);
  const head = h.fake.commit(api, "Compatible newer change");
  const cut = () => h.call("POST", "/api/releases", { ...release(sha), expectedRevision: 2 });
  if (mode !== "accepted") h.fake.faults.dispatch.push({ kind: "create-then-status", status: 502 });
  expect((await cut()).status).toBe(mode === "accepted" ? 202 : 502);
  const id = h.fake.runs.at(-1)!.id;
  if (mode === "lost response then retry") expect((await cut()).body.release.run.id).toBe(id);
  const headers = await workflow(id, "release.yml");
  const body = { ...input, dispatchSha: head, variant: "distribution" };
  for (const change of [{ sha: head }, { version: "1.0.1" }]) {
    expect(await reserve({ ...body, ...change }, headers)).toMatchObject({ status: 409, body: { error: expect.stringContaining("dispatch") } });
  }
  const intent = JSON.parse(String(h.fake.dispatchRequests[0]?.inputs.build_intent));
  const result = await reserve({ ...intent, number: input.number, approvedNotes: null }, headers);
  expect(result.body.snapshot).toMatchObject({ sha, dispatchSha: head, included: ["reader"] });
});

test("release history distinguishes reservations from observed flags after a later hold", async () => {
  const { input } = await candidate();
  await decide("internal", 1);
  const headers = await workflow(39);
  const first = await reserve(input, headers);
  const path = "/api/releases/builds?repository=" + api;
  const rows = (await h.call("GET", path)).body.builds;
  expect(rows).toMatchObject([{ number: input.number, variant: "internalOnly", verified: false }]);
  await decide("hold", 2);
  const product = { ...fixture.receipt, sha: input.sha, snapshotId: first.body.snapshot.id };
  expect((await h.call("POST", builds + "receipt", product, headers)).status).toBe(200);
  const view = (await h.call("GET", "/api/releases?repository=" + api + "&variant=internalOnly")).body;
  expect(view.build).toMatchObject({ variant: "internalOnly", flags: [{ decision: "Held", reason: "Owner decision" }] });
  expect(view.history.builds[0].verified).toBe(true);
  const detail = await h.call("GET", path + "&build=" + rows[0].key);
  expect(detail.body.detail.archive).toMatchObject({ snapshot: { ...input, workflow: "nightly.yml" }, receipt: product });
  expect((await h.call("GET", path + "&build=missing")).status).toBe(404);
});

const projectId = "01234567-89ab-4cde-8012-0123456789ab";
const otherProject = "11234567-89ab-4cde-8012-0123456789ab";
const cleanupDetail = async () => (await read(api, "&featureId=reader")).cleanup;

async function mapSources(peer: ReturnType<typeof app>, sha: string) {
  const { repository, appId, platform } = peer.config;
  const records = peer.builds.map(({ id, number }) => ({
    id: appId + "-" + id, version: peer.version, number, sha, source: "release ledger",
  }));
  expect((await h.call("POST", "/api/distribution/import?repository=" + repository, { appId, platform, records })).status).toBe(200);
}

async function shipment({ mode = "live", second = false, ambiguous = false, page = false } = {}) {
  const apple = app(api, fixture.reserve.appId, "us");
  Object.assign(apple.config, { bundleId: fixture.reserve.bundleId, cleanup: { mode, projectId, scope: "ios" } });
  apple.live = apple.version = fixture.reserve.version;
  apple.builds[0]!.number = "41";
  apple.builds[1]!.number = ambiguous ? "41" : "42";
  const other = app(web, "456", "gb");
  Object.assign(other.config, { cleanup: { mode, projectId, scope: "ios" } });
  other.live = other.version = apple.version;
  other.builds[0]!.number = "41";
  const trust = structuredClone(fixture.trust);
  const webApp = { ...trust.apps[0]!, repository: web, repositoryId: "67890", appId: other.config.appId, bundleId: other.config.bundleId };
  if (second) trust.apps.push(webApp);
  const apps = second ? [apple, other] : [apple];
  const { env, fetchApple } = applePeer(apps, () => h.clock.now());
  const created = new Map<string, Record<string, unknown>>();
  const tracker = { beforeSearch: async () => {}, unavailable: false, loseReply: false, writes: 0, searches: 0, hide: false };
  const url = "https://tracker.example";
  const server = { ...env, KANVIL_URL: url, KANVIL_TOKEN: "synthetic", KANVIL_CLEANUP_TOKEN: "writer" };
  await setup({ env: { ...(!page && server), BUILD_WORKFLOWS: JSON.stringify(trust) }, async fetch(req) {
    const url = new URL(req.url);
    if (url.origin !== "https://tracker.example") return fetchApple(url, { headers: req.headers, method: req.method });
    if (url.pathname === "/api/v1/projects") return Response.json([{ id: projectId, name: "Reader" }, { id: otherProject, name: "Books" }]);
    const project = [projectId, otherProject].find(id => url.pathname === "/api/v1/projects/" + id + "/tickets");
    if (!project) return new Response(null, { status: 404 });
    if (req.method === "GET" && req.headers.get("authorization") === "Bearer synthetic") {
      tracker.searches++;
      await tracker.beforeSearch();
      if (tracker.unavailable) return new Response(null, { status: 503 });
      const items = tracker.hide ? [] : [...created.values()].filter(t => String(t.description).includes(url.searchParams.get("q")!));
      return Response.json({ items, total: items.length });
    }
    if (req.method !== "POST" || req.headers.get("authorization") !== (page ? "Bearer synthetic" : "Bearer writer")) return new Response(null, { status: 403 });
    tracker.writes++;
    const body = await req.json() as Record<string, string>;
    const id = body.requestId!;
    if (!id || id.length !== 36) return new Response(null, { status: 400 });
    const saved = created.get(id);
    const ticket = { ...body, id: saved?.id ?? crypto.randomUUID(), projectId: project, key: saved?.key ?? "APP-" + (51 + created.size) };
    if (created.has(id) && !Bun.deepEquals(created.get(id), ticket)) return new Response(null, { status: 409 });
    created.set(id, ticket);
    if (tracker.loseReply) throw new Error("lost response");
    return Response.json(ticket);
  } });
  if (page) {
    for (const [what, body] of [["apple", apple.key], ["kanvil", { url, token: "synthetic" }], ["tickets", { repository: api, projectId }]] as const) {
      expect((await h.call("PUT", "/api/connections/" + what, body)).status).toBe(200);
    }
  }
  expect((await enroll()).status).toBe(200);
  expect((await decide("distribution", 1)).status).toBe(200);
  const sha = h.fake.head(api).sha;
  async function archive(number: string, revision: number, included: string[], target = trust.apps[0]!) {
    const { repository, repositoryId, appId, bundleId } = target;
    const credentials = () => workflow(Number(number), "release.yml", { repository_id: repositoryId }, repository);
    const fields = { number, appId, bundleId, sha: h.fake.head(repository).sha, variant: "distribution", included };
    const saved = await reserve({ ...fixture.reserve, ...fields, repository, dispatchSha: fields.sha, revision }, await credentials());
    expect(saved.status).toBe(200);
    const product = { ...fixture.receipt, ...fields, snapshotId: saved.body.snapshot.id, exportMethod: "app-store-connect" };
    return async () => h.call("POST", builds + "receipt", product, await credentials());
  }
  if (second) {
    expect((await enroll(web)).status).toBe(200);
    expect((await h.call("POST", path + "/decision", { ...change("distribution", 1), repository: web })).status).toBe(200);
    const publish = await archive("41", 2, ["reader"], webApp);
    expect((await publish()).status).toBe(200);
  }
  const report = await archive("41", 2, ["reader"]);
  // On the App Store alone, until a test adds public testers.
  for (const peer of apps) Object.assign(peer, { live: "", group: [] });
  await h.tick();
  for (const peer of apps) peer.live = peer.version;
  h.clock.advance(16 * MINUTE);
  return { apple, created, tracker, archive, report, sha };
}

test("Store cleanup uses only the included numbered product and survives a lost Kanvil reply", async () => {
  const { apple, tracker, created, archive, report, sha } = await shipment();
  expect((await report()).status).toBe(200);
  expect((await decide("hold", 2)).status).toBe(200);
  const excluded = await archive("42", 3, []);
  expect((await excluded()).status).toBe(200);
  expect((await decide("release_hold", 3)).status).toBe(200);
  expect((await decide("distribution", 4)).status).toBe(200);
  apple.selected = "new";
  await h.tick();
  expect((await h.call("GET", "/api/distribution?repository=" + api)).body.selections[0]).toMatchObject({ live: true, number: "42" });
  expect(tracker.searches).toBe(0);
  apple.selected = "old";
  apple.state = "PENDING_DEVELOPER_RELEASE";
  h.clock.advance(16 * MINUTE);
  await h.tick();
  expect(tracker.searches).toBe(0);
  // Public testers get it too, but the App Store had it a minute earlier.
  Object.assign(apple, { state: "READY_FOR_DISTRIBUTION", group: ["old"] });
  tracker.loseReply = true;
  h.clock.advance(16 * MINUTE);
  await h.tick();
  expect(created.size).toBe(1);
  expect(await cleanupDetail()).toMatchObject({ state: "failed", evidence: { channel: "store", availableAt: new Date(h.clock.now() - MINUTE).toISOString(), number: "41", sha, appleBuildId: "123-old" } });
  expect(structuredClone([...created.values()][0])).toMatchObject({ kind: "chore", difficulty: "med", scopes: ["ios"],
    labels: ["chore", "med", "ios"], automationReady: false, description: expect.stringContaining(sha),
    acceptanceCriteria: expect.stringContaining("rollback") });
  tracker.loseReply = false;
  tracker.hide = true; // A list read may lag a committed write. The request receipt still owns the result.
  await h.restart();
  h.clock.advance(2 * MINUTE);
  await h.tick();
  expect(tracker.writes).toBe(2);
  expect(created.size).toBe(1);
  expect(await cleanupDetail()).toMatchObject({ state: "outstanding", ticket: { key: "APP-51", url: expect.stringContaining(projectId) } });
  h.clock.advance(16 * MINUTE);
  await h.tick();
  expect(tracker.writes).toBe(2);
});

test("a release notes edition is bounded by request size across all entries", async () => {
  await shipment();
  const own = await workflow(41, "release.yml");
  const url = builds + "notes";
  const { snapshotId } = (await h.call("GET", url, undefined, own)).body;
  const notes = { snapshotId, expectedRevision: 0, requestId: "large-edition", reason: "Reviewed notes" };
  const entries = Array.from({ length: 238 }, (_, i) => ({
    sourceId: "change-" + i, summary: "Change " + i, approved: true,
  }));
  // Each summary is valid on its own. Rejection must leave the revision available.
  const large = entries.map(entry => ({ ...entry, summary: entry.summary.padEnd(600, ".") }));
  expect((await h.call("POST", url, { ...notes, entries: large }, own)).status).toBe(400);
  expect((await h.call("POST", url, { ...notes, entries }, own)).status).toBe(200);
  expect((await h.call("GET", url, undefined, own)).body.beta.delta).toEqual(
    entries.map(({ sourceId, summary }) => ({ sourceId, text: summary, highlights: [] })),
  );
});

test("a trusted run saves the notes of its own reservation and of no other build", async () => {
  const { report } = await shipment();
  const send = (body: object, headers: Record<string, string>) => h.call("POST", builds + "notes", body, headers);
  const own = await workflow(41, "release.yml");
  const before = await h.call("GET", builds + "notes", undefined, own);
  expect(before.body).toMatchObject({ revision: 0, edit: null, beta: null });
  const entries = [{ sourceId: "reader-intro", featureId: "reader", summary: "Read offline", approved: true }];
  const notes = { snapshotId: before.body.snapshotId, entries, expectedRevision: 0, requestId: "run-41", reason: "Reviewed notes" };
  // The run is the one GitHub signed for, whatever the body names.
  const other = await workflow(42, "release.yml");
  expect((await send({ ...notes, runId: "41" }, other)).status).toBe(404);
  expect((await send(notes, await workflow(41, "nightly.yml"))).status).toBe(409);
  expect((await send(notes, {})).status).toBe(401);
  const saved = await send(notes, own);
  expect(saved.body).toMatchObject({ revision: 1, audit: { actor: "workflow:41", runId: "41" } });
  expect((await send(notes, own)).body).toEqual(saved.body);
  expect((await h.call("GET", builds + "notes", undefined, own)).body.beta.delta).toMatchObject([{ text: "Read offline" }]);
  // Once people have the build, its notes stand.
  await report();
  await h.tick();
  expect((await h.call("GET", builds + "notes/history", undefined, own)).body.publications).toContainEqual(expect.objectContaining({ channel: "store", number: "41" }));
  expect((await send({ ...notes, expectedRevision: 1, requestId: "late" }, own)).status).toBe(409);
});

test("a rollback suspends outstanding cleanup and rejects retirement from the default branch", async () => {
  const { tracker, report } = await shipment();
  await report();
  tracker.unavailable = true;
  await h.tick();
  expect(await cleanupDetail()).toMatchObject({ state: "failed", problem: "Kanvil unavailable" });
  expect(tracker.writes).toBe(0);
  tracker.unavailable = false;
  h.clock.advance(2 * MINUTE);
  await h.tick();
  expect((await decide("dev", 2)).status).toBe(200);
  expect(await cleanupDetail()).toMatchObject({ state: "suspended", ticket: { key: "APP-51" } });
  expect((await enroll(api, [], 3)).status).toBe(409);
  expect((await enroll(api, [feature], 3)).status).toBe(200);
  expect((await decide("distribution", 4)).status).toBe(200);
  expect((await enroll(api, [], 5)).status).toBe(200);
  expect(await cleanupDetail()).toMatchObject({ state: "archived", evidence: { revision: 2 }, ticket: { key: "APP-51" } });
  expect((await read(api, "&revision=3")).flags[0]).toMatchObject({ availability: "dev", retired: false });
  expect((await enroll(api, [feature], 6)).status).toBe(409);
});

test("a feature nobody outside the team ever had retires without a cleanup ticket", async () => {
  await shipment();
  expect((await decide("dev", 2)).status).toBe(200);
  expect((await enroll(api, [], 3)).status).toBe(200);
});

test("a feature in a public product waits for its ticket even before Apple is read", async () => {
  const { report } = await shipment();
  expect((await report()).status).toBe(200);
  expect(await cleanupDetail()).toBeNull();
  expect((await enroll(api, [], 2)).status).toBe(409);
});

test("shadow shipments leave no tracker work for a later live worker", async () => {
  const { tracker, report, archive, apple } = await shipment({ mode: "shadow" });
  await report();
  await h.tick();
  expect(await cleanupDetail()).toMatchObject({ state: "shadow" });
  const second = await archive("42", 2, ["reader"]);
  expect((await second()).status).toBe(200);
  apple.selected = "new";
  h.clock.advance(16 * MINUTE);
  await h.tick();
  expect((await h.call("GET", "/api/distribution?repository=" + api)).body.selections[0]).toMatchObject({ live: true, number: "42" });
  await h.restart({ APPLE_APPS: (h.env as Record<string, string>).APPLE_APPS!.replace('"shadow"', '"live"') });
  for (const selected of ["new", "old"]) {
    apple.selected = selected;
    h.clock.advance(16 * MINUTE);
    await h.tick();
    expect(tracker.searches).toBe(0);
    expect(tracker.writes).toBe(0);
  }
  const later = await archive("43", 2, ["reader"]);
  expect((await later()).status).toBe(200);
  Object.assign(apple.builds[1]!, { id: "later", number: "43" });
  h.clock.advance(16 * MINUTE);
  await h.tick();
  apple.selected = "later";
  h.clock.advance(16 * MINUTE);
  await h.tick();
  expect(await cleanupDetail()).toMatchObject({ state: "outstanding", evidence: { number: "43" } });
  expect(tracker.writes).toBe(1);
});

test("ambiguous Apple identities quarantine an otherwise matching receipt", async () => {
  const { tracker, report } = await shipment({ ambiguous: true });
  await report();
  await h.tick();
  expect(await cleanupDetail()).toMatchObject({ state: "quarantined", problem: "Ambiguous Apple build" });
  expect(tracker.searches).toBe(0);
  expect((await enroll(api, [], 2)).status).toBe(409);
});

test("missing archive proof waits for a fresh Apple observation and adopts an existing cleanup", async () => {
  const { report, created, tracker } = await shipment();
  await h.tick();
  expect(await cleanupDetail()).toMatchObject({ state: "quarantined", problem: "Missing product receipt" });
  expect(tracker.searches).toBe(0);
  created.set("existing", { projectId, id: "a6781eb2-c8de-40da-940a-e028a7751ff8", key: "APP-77", description: "Pipeline cleanup IOS/123/reader" });
  expect((await report()).status).toBe(200);
  await h.tick();
  expect(tracker.searches).toBe(0);
  h.clock.advance(16 * MINUTE);
  await h.tick();
  expect(await cleanupDetail()).toMatchObject({ state: "outstanding", ticket: { key: "APP-77" } });
  expect(tracker.writes).toBe(0);
});

test("a rollback on a second worker during Kanvil search stops ticket creation", async () => {
  const { report, tracker } = await shipment();
  expect((await report()).status).toBe(200);
  const searching = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  tracker.beforeSearch = () => {
    searching.resolve();
    return within(release.promise, "release the tracker search");
  };
  const delivery = h.tick();
  try {
    await within(searching.promise, "Kanvil cleanup search");
    const other = h.at(await h.start());
    expect((await other.call("POST", path + "/decision", change("dev", 2))).status).toBe(200);
    await other.app.tick();
  } finally {
    release.resolve();
    await delivery;
  }
  expect(tracker.writes).toBe(0);
  expect(await cleanupDetail()).toMatchObject({ state: "suspended", ticket: null });
});

test("identical feature and build numbers in two apps keep separate tickets across duplicate callbacks", async () => {
  const { apple, tracker, report, created } = await shipment({ second: true });
  expect((await report()).status).toBe(200);
  await h.tick();
  for (const delivery of ["same", "same", "another"]) {
    expect((await appleEvent(h.call, apple, delivery)).status).toBe(202);
    await h.tick();
  }
  expect(tracker.writes).toBe(2);
  expect(created.size).toBe(2);
  const first = await cleanupDetail();
  const second = (await read(web)).flags[0].cleanup;
  expect(first.evidence.appId).toBe("123");
  expect(second.evidence.appId).toBe("456");
  expect(first.ticket.url).not.toBe(second.ticket.url);
});

test("connected from the page alone, public TestFlight opens the one cleanup before any App Store release", async () => {
  const { tracker, report, apple } = await shipment({ page: true });
  expect((await report()).status).toBe(200);
  // Internal testers have the build, and the group holds only one that Apple approved and nobody can install.
  Object.assign(apple, { state: "PREPARE_FOR_SUBMISSION", group: ["new"] });
  await h.tick();
  expect(await cleanupDetail()).toBeNull();
  apple.group = ["old"];
  h.clock.advance(16 * MINUTE);
  tracker.unavailable = true;
  await h.tick();
  expect(await cleanupDetail()).toMatchObject({ state: "failed", problem: "Kanvil unavailable" });
  const availableAt = new Date(h.clock.now()).toISOString();
  // Its ticket has yet to open, so it opens in the project chosen since.
  expect((await h.call("PUT", "/api/connections/tickets", { repository: api, projectId: otherProject })).status).toBe(200);
  tracker.unavailable = false;
  h.clock.advance(2 * MINUTE);
  await h.tick();
  const opened = { state: "outstanding", ticket: { key: "APP-51", url: expect.stringContaining(otherProject) }, evidence: { channel: "testflight", number: "41", availableAt } };
  expect(await cleanupDetail()).toMatchObject(opened);
  expect((await read()).badge).toEqual({ label: "1 for cleanup", tone: "ok" });
  apple.state = "READY_FOR_DISTRIBUTION";
  h.clock.advance(16 * MINUTE);
  await h.tick();
  expect(await cleanupDetail()).toMatchObject(opened);
  expect(tracker.writes).toBe(1);
});

test("a ticket Kanvil may have opened is settled where it was asked for, whatever project is chosen since", async () => {
  const { tracker, report, apple, created } = await shipment({ page: true });
  await report();
  apple.group = ["old"];
  tracker.loseReply = true;
  await h.tick();
  expect((await h.call("PUT", "/api/connections/tickets", { repository: api, projectId: otherProject })).status).toBe(200);
  // Neither an outage nor a search that lags says it was not opened.
  tracker.unavailable = true;
  h.clock.advance(2 * MINUTE);
  await h.tick();
  Object.assign(tracker, { unavailable: false, loseReply: false, hide: true });
  h.clock.advance(2 * MINUTE);
  await h.tick();
  expect(await cleanupDetail()).toMatchObject({ state: "outstanding", ticket: { url: expect.stringContaining(projectId) }, problem: null });
  expect(created.size).toBe(1);
});

test("turning tickets off while Kanvil searches stops the ticket", async () => {
  const { tracker, report, apple } = await shipment({ page: true });
  await report();
  apple.group = ["old"];
  tracker.beforeSearch = async () => {
    expect((await h.call("PUT", "/api/connections/tickets", { repository: api, projectId: null })).status).toBe(200);
  };
  await h.tick();
  expect(tracker.searches).toBe(1);
  expect(tracker.writes).toBe(0);
});

test("a source mapping with another commit stops the cleanup its receipt allows", async () => {
  const { tracker, report, apple } = await shipment();
  expect((await report()).status).toBe(200);
  await mapSources(apple, "f".repeat(40));
  await h.tick();
  expect(await cleanupDetail()).toMatchObject({ state: "quarantined", problem: "Ambiguous Apple build" });
  expect(tracker.searches).toBe(0);
});

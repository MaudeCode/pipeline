import { afterEach, expect, test } from "bun:test";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import fixture from "../docs/build-v1.json";
import { REBUILD_RELEASE } from "../src/fake-github";
import { harness, REPOS, type Harness } from "./harness";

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
/** The HTTP ticket and relation resources change independently of the Git manifest. */
async function setup() {
  const done = new Set(["APP-1", "APP-2"]);
  const blockers = new Set(["APP-2"]);
  const tickets = new Set(["APP-1", "APP-2", "APP-3"]);
  const peer: typeof fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init);
    if (req.url === issuer + "/.well-known/jwks") return Response.json({ keys: [{ ...await exportJWK((await keys).publicKey), kid: "test" }] });
    const match = new URL(req.url).pathname.match(/^\/api\/v1\/projects\/APP\/tickets\/(APP-\d+)(\/relations)?$/);
    const key = match?.[1];
    if (req.headers.get("authorization") !== "Bearer synthetic" || !key || !tickets.has(key)) return new Response(null, { status: 404 });
    if (match[2]) return Response.json([...blockers].map((sourceKey) => ({ sourceKey, targetKey: key, type: "blocks", restricted: false })));
    return Response.json({ ticket: { key, status: done.has(key) ? "done" : "todo", archived: false } });
  }, { preconnect: fetch.preconnect });
  h = await harness({ env: { BUILD_WORKFLOWS: JSON.stringify(fixture.trust), KANVIL_URL: "https://tracker.example", KANVIL_TOKEN: "synthetic" }, fetch: peer });
  return { done, blockers, tickets };
}

test("the catalog distinguishes unenrolled, missing and inconsistent Git declarations and preserves retired identities", async () => {
  h = await harness();
  expect(await read()).toMatchObject({ status: "unregistered", revision: 0 });
  const imported = await enroll();
  expect(imported.status).toBe(200);
  expect(await read()).toMatchObject({ status: "current", flags: [{ ...feature, availability: "dev", readiness: { unknown: ["APP-1", "APP-2"] } }] });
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

test("a repository decision changes only future build audiences and never changes another app", async () => {
  await setup();
  const second = { ...feature, id: "notes" };
  expect((await enroll(api, [feature, second])).status).toBe(200);
  expect((await enroll(web)).status).toBe(200);
  expect((await decide("internal", 1)).status).toBe(200);
  expect((await decide("distribution", 2, second.id)).status).toBe(200);
  expect(await read()).toMatchObject({ flags: [{ state: "enabled" }, { state: "enabled" }],
    builds: { dev: ["reader", "notes"], internalOnly: ["reader", "notes"], distribution: ["notes"] } });
  expect((await decide("shipped", 3, second.id)).status).toBe(200);
  expect((await read()).flags[1].state).toBe("shipped");
  expect((await read(web)).builds).toEqual({ dev: ["reader"], internalOnly: [], distribution: [] });
});

test("live blockers, unknowns and completion cannot lift a hold or approve a build", async () => {
  const { done, blockers, tickets } = await setup();
  done.delete("APP-2");
  expect((await enroll()).status).toBe(200);
  expect((await read()).flags[0]).toMatchObject({ state: "development", readiness: { outstanding: ["APP-2"] } });
  expect((await decide("distribution", 1)).status).toBe(409);
  expect((await decide("hold", 1)).status).toBe(200);
  done.add("APP-2");
  h.clock.advance(400 * 86400000);
  expect((await read()).flags[0]).toMatchObject({ state: "held", hold: "Owner decision", decisionRequired: false });
  expect((await decide("internal", 2)).status).toBe(409);
  expect((await decide("release_hold", 2)).status).toBe(200);
  expect((await read()).flags[0]).toMatchObject({ state: "ready", availability: "dev", decisionRequired: true });
  blockers.add("APP-3");
  blockers.delete("APP-2");
  expect((await read()).flags[0]).toMatchObject({ state: "development", readiness: { added: ["APP-3"], missing: ["APP-2"], outstanding: ["APP-3"] } });
  tickets.delete("APP-3");
  expect((await read()).flags[0].readiness.unknown).toEqual(["APP-3"]);
  expect((await decide("distribution", 3)).status).toBe(409);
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
  const tracker = await setup();
  h.fake.setWorkflows(api, [{ ...REBUILD_RELEASE, content: REBUILD_RELEASE.content + "      build_intent: { type: string }\n" }]);
  expect((await enroll()).status).toBe(200);
  const sha = h.fake.head(api).sha;
  return { ...tracker, sha, input: { ...fixture.reserve, sha, dispatchSha: sha } };
}

async function workflow(run: number, file = "nightly.yml", claims = {}) {
  const sha = h.fake.head(api).sha;
  const token = await new SignJWT({
    repository: api, repository_id: "12345", run_id: String(run), sha, ref: "refs/heads/main",
    event_name: file === "nightly.yml" ? "schedule" : "workflow_dispatch",
    workflow_ref: `${api}/.github/workflows/${file}@refs/heads/main`, workflow_sha: sha, ...claims,
  }).setProtectedHeader({ alg: "RS256", kid: "test" }).setIssuer(issuer).setAudience(fixture.trust.audience)
    .setIssuedAt(h.clock.t / 1000).setExpirationTime(h.clock.t / 1000 + 300).sign((await keys).privateKey);
  return { authorization: "Bearer " + token };
}

const builds = "/api/builds/v1/";
const reserve = (body: object, headers: Record<string, string>, caller = h.call) => caller("POST", builds + "reserve", body, headers);
const release = (sha: string) => ({ repository: api, tag: "v1.0.0", sha });

test("build preflight blocks completed work and stale declarations but excludes unfinished and held flags", async () => {
  const { done, tickets, sha } = await candidate();
  const cut = () => h.call("POST", "/api/releases", release(sha));
  expect(await cut()).toMatchObject({ status: 409, body: { error: expect.stringContaining("reader") } });
  done.delete("APP-2");
  const preview = async () => (await h.call("GET", "/api/releases?repository=" + api)).body.build;
  expect(await preview()).toMatchObject({ blocked: [], included: [], flags: [{ state: "development" }] });
  tickets.delete("APP-2");
  expect((await cut()).body.error).toContain("unknown");
  expect((await decide("hold", 1)).status).toBe(200);
  expect(await preview()).toMatchObject({ blocked: [], included: [], flags: [{ state: "held" }] });
  const changed = h.fake.commit(api, "Change declarations");
  h.fake.flagManifests.set(changed, JSON.stringify({ version: 1, features: [] }));
  expect((await cut()).body.error).toContain("declaration");
  expect(h.fake.dispatchRequests).toHaveLength(0);
});

test("build preflight pins the selected source and revision across a newer compatible head and automatic patches", async () => {
  const { sha } = await candidate();
  const head = h.fake.commit(api, "Unrelated");
  h.fake.setRefs(api, { defaultBranch: "main", branches: ["main"], tags: ["v0.9.0"] });
  await h.call("POST", "/api/release-repositories", { repository: api, patchAfterDays: 1 });
  h.clock.advance(2 * 86400000);
  await h.tick();
  expect(h.fake.dispatchRequests).toHaveLength(0);
  expect((await decide("distribution", 1)).status).toBe(200);
  h.clock.advance(2 * 86400000);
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

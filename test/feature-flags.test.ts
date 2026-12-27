import { afterEach, expect, test } from "bun:test";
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

/** The HTTP ticket and relation resources change independently of the Git manifest. */
async function setup() {
  const done = new Set(["APP-1", "APP-2"]);
  const blockers = new Set(["APP-2"]);
  const tickets = new Set(["APP-1", "APP-2", "APP-3"]);
  const peer: typeof fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init);
    const match = new URL(req.url).pathname.match(/^\/api\/v1\/projects\/APP\/tickets\/(APP-\d+)(\/relations)?$/);
    const key = match?.[1];
    if (req.headers.get("authorization") !== "Bearer synthetic" || !key || !tickets.has(key)) return new Response(null, { status: 404 });
    if (match[2]) return Response.json([...blockers].map((sourceKey) => ({ sourceKey, targetKey: key, type: "blocks", restricted: false })));
    return Response.json({ ticket: { key, status: done.has(key) ? "done" : "todo", archived: false } });
  }, { preconnect: fetch.preconnect });
  h = await harness({ env: { KANVIL_URL: "https://tracker.example", KANVIL_TOKEN: "synthetic" }, fetch: peer });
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

import { relayPair } from "./relay-peer";
import { afterEach, expect, jest, spyOn, test } from "bun:test";
import { app, applePeer, appleEvent, type App } from "./apple-peer";
import type { Archive } from "../src/builds";
import { loadConfig } from "../src/config";
import { harness, MINUTE, OPERATOR_TOKEN, POSTGRES, REPOS, TEST_ORIGIN, tickCopies, within, type Harness } from "./harness";

let h: Harness;
afterEach(() => h?.cleanup());

/** Two Apple accounts. Each accepts only its own token, app, group and storefront. */
async function observe(notes = false) {
  const a = app(REPOS[0], "100", "us");
  const b = app(REPOS[1], "200", "gb");
  b.selected = "new";
  b.group = [];
  const apps = [a, b];
  if (notes) for (const peer of apps) {
    Object.assign(peer.config, { changelog: "books" + peer.config.appId });
    peer.version = "1.0.0";
    peer.live = "";
    peer.group = [];
  }
  const { env, fetchApple } = applePeer(apps, () => h.clock.now());
  h = await harness({ env, fetch: fetchApple as typeof fetch });
  await h.tick();
  return { a, b };
}

const path = (p: App, suffix = "") => "/api/distribution" + suffix + "?repository=" + p.config.repository;
const view = async (p: App) => (await h.call("GET", path(p))).body;
const event = (p: App, id: string, secret = p.config.webhookSecret, call = h.call) => appleEvent(call, p, id, secret);

test("Apple selects the exact Store build independently of the latest upload and public beta", async () => {
  const { a, b } = await observe();
  expect(await view(a)).toMatchObject({ appId: "100", fresh: true, builds: expect.arrayContaining([
    expect.objectContaining({ id: "100-old", version: "1.0", number: "1", publicActive: true, storeActive: true, mapping: null }),
    expect.objectContaining({ id: "100-new", internalActive: true, external: "BETA_APPROVED", publicActive: false, storeActive: false }),
  ]) });
  expect((await view(b)).builds.filter((r: any) => r.storeActive).map((r: any) => r.id)).toEqual(["200-new"]);
  expect((await view(b)).builds.some((r: any) => r.publicActive)).toBe(false);
  a.selectionNumber = "2";
  await event(a, "conflict");
  await h.tick();
  expect((await view(a)).selections[0]).toMatchObject({ uncertainty: "selection", live: false });
  expect((await view(a)).builds.some((r: any) => r.storeActive)).toBe(false);
});

test("only a signed delivery wakes the observer across copies and replay cannot roll back manual promotion", async () => {
  const { a, b } = await observe();
  // Postgres can receive a delivery on another server. SQLite has exactly one live owner.
  const copies = POSTGRES ? [h.app, await h.start()] : [h.app];
  const tick = () => tickCopies(...copies);
  a.group = ["new"];
  a.builds[1]!.external = "IN_BETA_TESTING";
  expect((await event(a, "late", b.config.webhookSecret)).status).toBe(401);
  await tick();
  expect(a.reads).toBe(1);
  expect((await event(a, "late", a.config.webhookSecret, h.at(copies.at(-1)!).call)).status).toBe(202);
  await tick();
  await event(a, "late");
  await tick();
  expect([a.reads, b.reads]).toEqual([2, 1]);
  await event(a, "earlier");
  await tick();
  expect(a.reads).toBe(3);
  expect((await view(a)).builds).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: "100-old", publicActive: false, publicAt: expect.any(String) }),
    expect.objectContaining({ id: "100-new", publicActive: true }),
  ]));
});

test("periodic reads recover missed expiry and distinguish approval and storefront lag from availability", async () => {
  const { a, b } = await observe();
  a.builds[0]!.expired = true;
  a.live = "0.9";
  b.state = "PENDING_DEVELOPER_RELEASE";
  h.clock.advance(16 * MINUTE);
  await h.tick();
  expect((await view(a)).builds ?? []).toContainEqual(expect.objectContaining({
    id: "100-old", expired: true, publicActive: false, storeActive: false, storeAt: expect.any(String), storeState: "READY_FOR_DISTRIBUTION",
  }));
  expect((await view(b)).builds).toContainEqual(expect.objectContaining({ id: "200-new", storeActive: false, storeState: b.state }));
  expect((await view(a)).selections[0].uncertainty).toBe("storefront");
  a.live = "1.0";
  h.clock.advance(16 * MINUTE);
  await h.tick();
  expect((await view(a)).builds).toContainEqual(expect.objectContaining({ id: "100-old", expired: true, storeActive: true }));
});

test("rate limits survive new events and leave the last verified observation readable until recovery", async () => {
  const { a } = await observe();
  a.status = 429;
  await event(a, "1");
  await h.tick();
  expect(await view(a)).toMatchObject({ fresh: false, problem: "rate_limited", verifiedAt: expect.any(String) });
  expect((await view(a)).selections).toContainEqual(expect.objectContaining({ id: "100-old", live: false, lastVerifiedLive: true }));
  a.status = 200;
  await event(a, "2");
  h.clock.advance(MINUTE);
  await h.tick();
  expect(a.reads).toBe(2);
  h.clock.advance(MINUTE);
  await h.tick();
  expect(await view(a)).toMatchObject({ fresh: true, problem: null });
  expect((await view(a)).selections[0].live).toBe(true);
});

test("history comparison is read-only and importing exact evidence is atomic, attributed and idempotent", async () => {
  const { a } = await observe();
  const record = { id: "100-old", version: "1.0", number: "1", sha: "a".repeat(40), source: "ledger/17", publicAt: new Date(h.clock.now() - MINUTE).toISOString() };
  const send = (mode: string, ...records: object[]) => h.call("POST", path(a, "/" + mode), { appId: "100", platform: "IOS", records });
  expect((await send("compare", record)).body).toMatchObject({ additions: ["100-old"], conflicts: [] });
  const mapping = async () => (await view(a)).builds.find((b: any) => b.id === record.id).mapping;
  expect(await mapping()).toBeNull();
  expect((await send("import", record, { ...record, id: "100-new" })).status).toBe(409);
  expect(await mapping()).toBeNull();
  expect((await send("import", { ...record, storeAt: new Date(h.clock.now() - 2 * MINUTE).toISOString() })).status).toBe(409);
  expect((await send("import", record)).status).toBe(200);
  expect((await send("import", record)).body.additions).toEqual([]);
  expect((await send("import", { ...record, sha: "b".repeat(40) })).status).toBe(409);
  await event(a, "reread");
  await h.tick();
  expect(await mapping()).toMatchObject(record);
});

test("release tokens see only their repositories and cannot import or read Apple credentials", async () => {
  const { a, b } = await observe();
  const issued = await h.call("POST", "/api/tokens", { name: "reader", permissions: { release: true }, repositories: [a.config.repository] });
  const headers = { authorization: "Bearer " + issued.body.secret };
  const read = await h.call("GET", path(a), undefined, headers);
  expect(read.status).toBe(200);
  for (const secret of [a.config.webhookSecret, a.key.issuerId, "PRIVATE KEY"]) expect(read.text + h.logs.join("")).not.toContain(secret);
  expect((await h.call("GET", path(b), undefined, headers)).status).toBe(404);
  expect((await h.call("POST", path(a, "/import"), {}, headers)).status).toBe(403);
});

test("Xenon uses the US storefront even alongside other accounts and the demo stays offline", () => {
  const { config, key } = app("xenonbrowser/browser", "123", "us");
  const env = {
    OPERATOR_TOKEN: "synthetic-operator", GITHUB_APP_ID: "1", GITHUB_APP_PRIVATE_KEY: "PRIVATE KEY",
    APPLE_ACCOUNTS: JSON.stringify({ [config.account]: key }),
  };
  const load = (storefront: string, fake = "0") => loadConfig({ ...env, APPLE_APPS: JSON.stringify([{ ...config, storefront }]), FAKE_GITHUB: fake });
  expect(load("us").apple?.[0]?.storefront).toBe("us");
  expect(() => load("gb")).toThrow("APPLE_APPS");
  expect(load("us", "1").apple).toEqual([]);
});

const notesPath = "/api/release-notes";
const launch = { sourceId: "private-source", featureId: "reader", testing: "Private reader fix", summary: "Read offline", approved: true, highlights: ["offline"] };
const fix = { sourceId: "fix", summary: "Faster search", approved: true };
const feed = (p: App, etag = "") => h.call("GET", "/changelog/v1/books" + p.config.appId, undefined, { authorization: "", "if-none-match": etag });
const history = async (p: App) => (await h.call("GET", notesPath + "/history?repository=" + p.config.repository)).body;
const preview = async (p: App, runId: string) => (await h.call("GET", notesPath + "?repository=" + p.config.repository + "&runId=" + runId)).body;
async function refresh(p: App) {
  h.clock.advance(MINUTE);
  await event(p, String(h.clock.now()));
  await h.tick();
}

/** Seed at the verified archive boundary. The Apple peer independently controls availability. */
async function edition(p: App, number: string, expectedRevision: number, entries: object[],
  { variant = "distribution", included = ["reader"], verified = true, version = p.version }:
  { variant?: "distribution" | "internalOnly"; included?: string[]; verified?: boolean; version?: string } = {}) {
  const { repository, appId, bundleId, platform } = p.config;
  const runId = appId + number;
  const sha = "a".repeat(40);
  const at = new Date(h.clock.now()).toISOString();
  const product = { appId, bundleId, platform, version, number, variant, included, sha };
  const snapshot: Archive["snapshot"] = {
    ...product, id: crypto.randomUUID(), repository, runId, revision: 1, repositoryId: appId, reservedAt: at,
    approvedNotes: "private raw fragment", declared: ["reader"], flags: [], dispatchSha: sha, workflow: "release.yml",
  };
  await h.app.store.reserveBuild(snapshot);
  if (verified) await h.app.store.recordProduct(repository, runId, {
    ...product, snapshotId: snapshot.id, archiveSha256: "b".repeat(64), verifiedAt: at,
    exportMethod: variant === "distribution" ? "app-store-connect" : "app-store-connect-internal",
  });
  const write = { repository, runId, snapshotId: snapshot.id, entries, expectedRevision, requestId: crypto.randomUUID(), reason: "Private draft" };
  const result = await h.call("POST", notesPath, write);
  expect(result.status).toBe(200);
  return write;
}

test("a private build's launch reaches beta once and the same Store build keeps its public anchor", async () => {
  const { a, b } = await observe(true);
  await edition(a, "1", 0, [launch], { variant: "internalOnly" });
  const empty = await feed(a);
  expect(empty.body).toEqual({ schema: 1, versions: [] });
  expect((await history(a)).publications[0].delta[0].text).toBe(launch.testing);
  const next = await edition(a, "2", 1, [fix, { sourceId: "pending", summary: "Private draft", approved: false }]);
  expect((await preview(a, next.runId)).beta.delta.map((n: any) => n.text).sort()).toEqual(["Faster search", "Read offline"]);
  expect((await feed(a, empty.headers.get("etag")!)).status).toBe(304);
  a.group = ["old", "new"];
  for (const build of a.builds) build.external = "IN_BETA_TESTING";
  await refresh(a);
  const beta = await feed(a, empty.headers.get("etag")!);
  expect(beta.status).toBe(200);
  const selected = beta.body.versions[0];
  expect(selected).toMatchObject({ version: a.version, number: "2", channel: "beta", releasedAt: new Date(h.clock.now()).toISOString() });
  expect(selected.history).toHaveLength(1);
  expect(selected.notes).toContainEqual({ anchor: expect.stringMatching(/^[a-f0-9]{32}$/), text: launch.summary, highlights: ["offline"] });
  expect(selected.notes).toHaveLength(2);
  expect((await feed(b)).body.versions).toEqual([]);
  a.selected = "new";
  a.live = a.version;
  await refresh(a);
  const store = await feed(a, beta.headers.get("etag")!);
  expect(store.status).toBe(200);
  expect(store.body.versions[0]).toMatchObject({ channel: "store", number: "2", notes: selected.notes, history: [selected.history[0], expect.objectContaining({ channel: "store" })] });
  expect(store.text).not.toMatch(/private|reader|snapshot|sourceId|repository|group|token|reason|appleBuildId|100-new/i);
  await refresh(a);
  expect((await feed(a, store.headers.get("etag")!)).status).toBe(304);
  const published = (await history(a)).publications.filter((r: any) => r.channel !== "internal");
  expect(published.map((r: any) => [r.channel, r.delta.length])).toEqual([["beta", 2], ["store", 0]]);
});

test("a filtered beta keeps ordinary fixes, later private builds never replace it and Store notes span skipped versions", async () => {
  const { a } = await observe(true);
  a.group = ["old"];
  await refresh(a);
  await edition(a, "1", 0, [launch, fix], { included: [] });
  const old = await feed(a);
  expect(old.body.versions[0].notes.map((n: any) => n.text)).toEqual([fix.summary]);
  await edition(a, "2", 1, [], { verified: false });
  a.group = ["new"];
  a.builds[1]!.external = "IN_BETA_TESTING";
  await refresh(a);
  const expired = await feed(a, old.headers.get("etag")!);
  expect(expired.body.versions).toEqual([{ ...old.body.versions[0], active: false }]);
  a.version = "3.0.0";
  a.builds = a.builds.map((b, i) => ({ ...b, id: "later" + i, number: String(i + 3) }));
  a.selected = "later0";
  a.live = a.version;
  a.group = [];
  await refresh(a);
  await edition(a, "3", 2, []);
  const published = (await history(a)).publications.find((r: any) => r.channel === "store");
  expect(published.delta.map((n: any) => n.text)).toEqual([launch.summary]);
  expect(published.storeNotes.map((n: any) => n.text)).toEqual([fix.summary, launch.summary]);
  const versions = (await feed(a)).body.versions;
  expect(versions.map((v: any) => v.version)).toEqual(["3.0.0", "1.0.0"]);
  expect(versions[0].notes.map((n: any) => n.text)).toEqual([fix.summary, launch.summary]);
});

test("note edits bind the snapshot, actor, revision and retry to one app", async () => {
  const { a, b } = await observe(true);
  const write = await edition(a, "1", 0, [launch], { verified: false });
  const grant = async (name: string, permissions: object) => {
    const issued = await h.call("POST", "/api/tokens", { name, permissions, repositories: [a.config.repository] });
    return { authorization: "Bearer " + issued.body.secret };
  };
  const owner = await grant("editor", { flagOwner: true });
  const release = await grant("publisher", { release: true });
  const edit = (change = {}, headers = owner) => h.call("POST", notesPath, { ...write, ...change }, headers);
  expect((await edit({}, release)).status).toBe(403);
  expect((await edit({ repository: b.config.repository })).status).toBe(404);
  expect((await edit()).status).toBe(409);
  const change = { expectedRevision: 1, requestId: crypto.randomUUID(), entries: [{ ...launch, summary: "New copy" }] };
  expect((await edit({ ...change, snapshotId: crypto.randomUUID() })).status).toBe(409);
  const result = await edit(change);
  expect(result.body).toMatchObject({ revision: 2, audit: { actor: expect.stringMatching(/^token:/), snapshotId: write.snapshotId } });
  expect((await edit(change)).body).toEqual(result.body);
  expect((await edit({ ...change, requestId: crypto.randomUUID() })).status).toBe(409);
  expect((await history(a)).edits).toHaveLength(2);
  expect((await history(b)).edits).toEqual([]);
  expect((await feed(a)).body.versions).toEqual([]);
  const unknown = await h.call("GET", "/changelog/v1/private-marker", undefined, { authorization: "" });
  expect([unknown.status, unknown.body]).toEqual([404, { error: "Not found" }]);
});

function publicStream(peer?: string, name = "books100", init?: RequestInit, server = h.app) {
  const req = new Request(TEST_ORIGIN + "/changelog/v1/" + name + "/events", init);
  return server.fetch(req, { requestIP: () => peer ? { address: peer, port: 1234, family: "IPv4" } : null });
}

function streamClock(copy?: Harness["app"]) {
  jest.useFakeTimers();
  return {
    [Symbol.dispose]() {
      copy?.endStreams();
      h.app.endStreams();
      jest.useRealTimers();
    },
  };
}

test("public streams share a peer limit across names and release each slot once", async () => {
  await observe(true);
  const abort = new AbortController();
  const peer = "192.0.2.1";
  using _clock = streamClock();
  const first = await publicStream(peer, "books100", { signal: abort.signal });
  const others = await Promise.all(Array.from({ length: 3 }, () => publicStream(peer)));
  expect([first, ...others].map(r => r.status)).toEqual([200, 200, 200, 200]);
  const timers = jest.getTimerCount();
  const refused = await publicStream(peer, "books200", { headers: { forwarded: "for=192.0.2.2", "x-forwarded-for": "192.0.2.2" } });
  expect(refused.status).toBe(429);
  expect(refused.headers.get("cache-control")).toBe("no-store");
  expect(refused.headers.get("retry-after")).toBe("30");
  expect(await refused.json()).toEqual({ error: "Too many connections" });
  expect(jest.getTimerCount()).toBe(timers);
  await first.body!.cancel();
  expect((await publicStream(peer)).status).toBe(200);
  abort.abort();
  expect((await publicStream(peer)).status).toBe(429);
  const active = new AbortController();
  await others[0]!.body!.cancel();
  const replacement = await publicStream(peer, "books200", { signal: active.signal });
  expect(replacement.status).toBe(200);
  active.abort();
  expect((await publicStream(peer)).status).toBe(200);
  expect((await publicStream(peer)).status).toBe(429);
});

test("public stream setup failure and shutdown leave capacity for unknown peers", async () => {
  await observe(true);
  using _clock = streamClock();
  const req = new Request(TEST_ORIGIN + "/changelog/v1/books100/events");
  const failure = spyOn(req.signal, "addEventListener").mockImplementationOnce(() => { throw new Error("setup failed"); });
  try {
    expect((await h.app.fetch(req)).status).toBe(503);
  } finally {
    failure.mockRestore();
  }
  expect(jest.getTimerCount()).toBe(0);
  for (let i = 0; i < 4; i++) expect((await publicStream()).status).toBe(200);
  expect((await publicStream(undefined, "books200", { headers: { "x-forwarded-for": "192.0.2.3" } })).status).toBe(429);
  h.app.endStreams();
  expect(jest.getTimerCount()).toBe(0);
  expect((await publicStream()).status).toBe(200);
});

test("public stream expiry stops heartbeats and reconnects with a conditional refresh", async () => {
  const { a } = await observe(true);
  const etag = (await feed(a)).headers.get("etag")!;
  using _clock = streamClock();
  const response = await publicStream();
  jest.advanceTimersByTime(5 * MINUTE - 1);
  expect(jest.getTimerCount()).toBeGreaterThan(0);
  jest.advanceTimersByTime(1);
  expect(jest.getTimerCount()).toBe(0);
  expect(await within(response.text(), "public stream expiry")).toContain(": ping");
  const reconnect = await publicStream();
  h.app.endStreams();
  expect(await reconnect.text()).toBe("retry: 3000\n\nevent: refresh\ndata: {}\n\n");
  expect((await feed(a, etag)).status).toBe(304);
});

test("public stream capacity is local to one app and never interrupts authenticated events", async () => {
  await observe(true);
  const copy = await h.start();
  const token = await h.call("POST", "/api/tokens", { name: "reader", permissions: { read: "own" }, repositories: null });
  using _clock = streamClock(copy);
  const full = await Promise.all(Array.from({ length: 32 }, (_, i) => publicStream("192.0.2." + (i + 1))));
  expect(full.every(r => r.status === 200)).toBe(true);
  const peer = "192.0.2.33";
  expect((await publicStream(peer, "books200")).status).toBe(429);
  expect((await publicStream(peer, "books200", {}, copy)).status).toBe(200);
  const privateStreams = await Promise.all([OPERATOR_TOKEN, token.body.secret].map(secret =>
    h.app.fetch(new Request(TEST_ORIGIN + "/api/events", { headers: { authorization: "Bearer " + secret } }))));
  jest.advanceTimersByTime(5 * MINUTE - 1);
  expect((await publicStream(peer)).status).toBe(429);
  jest.advanceTimersByTime(1);
  expect((await publicStream(peer)).status).toBe(200);
  await h.createSchedule();
  h.app.endStreams();
  for (const response of privateStreams) expect(await response.text()).toContain("event: change");
});

test("changelog refresh signals carry no private event data and a later beta cannot replace the Store selection", async () => {
  const { a } = await observe(true);
  a.live = a.version;
  await refresh(a);
  await edition(a, "1", 0, [fix]);
  const response = await publicStream();
  const reader = response.body!.getReader();
  const next = async () => new TextDecoder().decode((await within(reader.read(), "public refresh")).value);
  try {
    expect(response.headers.get("content-type")).toBe("text/event-stream");
    expect(await next()).toBe("retry: 3000\n\nevent: refresh\ndata: {}\n\n");
    await edition(a, "2", 1, [launch]);
    a.group = ["new"];
    a.builds[1]!.external = "IN_BETA_TESTING";
    await refresh(a);
    expect(await next()).toBe("event: refresh\ndata: {}\n\n");
    const latest = await feed(a);
    expect(latest.body.versions[0]).toMatchObject({ number: "1", channel: "store", notes: [{ text: fix.summary }],
      history: [expect.objectContaining({ number: "1" }), expect.objectContaining({ number: "2", channel: "beta" })] });
    a.status = 503;
    await refresh(a);
    expect((await feed(a, latest.headers.get("etag")!)).status).toBe(304);
  } finally {
    await reader.cancel();
  }
});

test("rebuilds keep installed notes and introduce a newly included flag once per audience", async () => {
  const { a } = await observe(true);
  a.group = ["old", "new"];
  a.builds[1]!.external = "IN_BETA_TESTING";
  await refresh(a);
  await edition(a, "1", 0, [fix, launch], { included: [] });
  const second = await edition(a, "2", 1, []);
  const result = await preview(a, second.runId);
  expect(result.internal.delta.map((n: any) => n.text)).toEqual([launch.summary]);
  expect(result.beta.delta.map((n: any) => n.text)).toEqual([launch.summary]);
  expect(result.beta.versionNotes.map((n: any) => n.text)).toEqual([fix.summary, launch.summary]);
  expect((await feed(a)).body.versions[0].history.map((r: any) => r.delta.length)).toEqual([1, 1]);
  const changed = await h.call("POST", notesPath, { ...second, requestId: crypto.randomUUID(), expectedRevision: 2, entries: [fix] });
  expect(changed.status).toBe(409);
  expect((await h.call("POST", notesPath, second)).body.revision).toBe(2);
});

test("release channels keep manual Apple builds distinct and withdraw availability on a stale read", async () => {
  const { a } = await observe();
  const query = "?repository=" + a.config.repository;
  const release = async () => (await h.call("GET", "/api/releases" + query)).body.history;
  const history = await release();
  expect(history?.channels).toMatchObject([
    { label: "Internal", build: { number: "2" }, available: true },
    { label: "Public beta", build: { number: "1" }, available: true },
    { label: "App Store", build: { number: "1" }, available: true },
  ]);
  const detail = await h.call("GET", "/api/releases/builds" + query + "&build=" + history.channels[1].build.key);
  expect(detail.body.detail).toMatchObject({ apple: { id: "100-old", publicAt: expect.any(String) }, archive: null, sha: null });
  await event(a, "changed");
  expect((await release()).channels[1]).toMatchObject({ available: false, badge: { label: "Unverified" } });
  a.group = [];
  await h.tick();
  expect((await release()).channels[1]).toMatchObject({ available: false, badge: { label: "Unavailable" } });
});

const distribution = { repository: "xenonbrowser/browser", workflow: "distribution.yml", ref: "main", inputs: { dry_run: false } };

async function xenon() {
  const p = app(distribution.repository, "100", "us");
  Object.assign(p.config, { changelog: "xenon" });
  p.version = "1.0.0";
  p.live = "";
  p.group = [];
  const { env, fetchApple } = applePeer([p], () => h.clock.now());
  h = await harness({ env, repositories: [distribution.repository], fetch: fetchApple as typeof fetch });
  h.fake.setWorkflows(distribution.repository, [{ name: "Distribution", path: ".github/workflows/distribution.yml", content: "on: workflow_dispatch" }]);
  const schedule = await h.createSchedule(distribution);
  await h.tick();
  await edition(p, "1", 0, [launch], { variant: "internalOnly" });
  const archive = () => edition(p, "2", 1, [fix]);
  let cache = '"stale"';
  const reads: string[] = [];
  const send = Object.assign(async (url: RequestInfo | URL, init?: RequestInit) => {
    if (String(url) !== "https://gateway.example/changelog/v1/xenon") return fetchApple(url, init);
    const headers = new Headers(init?.headers);
    if (headers.has("authorization") || init?.redirect !== "error") return new Response(null, { status: 403 });
    reads.push(cache);
    return new Response(null, { status: headers.get("if-none-match") === cache ? 304 : 200, headers: { etag: cache } });
  }, { preconnect: fetch.preconnect });
  return { p, schedule, archive, connect: () => relayPair(h, send), reads, serve: (etag: string) => { cache = etag; } };
}

async function connected(peer: Awaited<ReturnType<typeof relayPair>>["a"], replica: number, revision = 0, etag: string | null = null) {
  const socket = await peer.open(replica, revision, etag);
  // A correlated reply proves Pipeline has processed ready before the next tick.
  const id = crypto.randomUUID();
  socket.send(JSON.stringify({ v: 1, type: "request", id, op: "snapshot", body: "", headers: {} }));
  expect((await peer.read(replica)).command).toMatchObject({ type: "response", id, status: 401 });
}

async function publication(gateway: Awaited<ReturnType<typeof relayPair>>["a"], replica: number, revision: number) {
  const { command, socket } = await gateway.read(replica);
  const direct = await h.call("GET", "/changelog/v1/xenon", undefined, { authorization: "" });
  const etag = direct.headers.get("etag")!;
  expect(command).toEqual({ v: 1, type: "publish", app: "xenon", revision, etag, body: Buffer.from(direct.text).toString("base64") });
  const receipt = { revision, etag };
  const reply = (type = "published", cursor = receipt) => socket.send(JSON.stringify({ v: 1, type, ...cursor }));
  return { ...receipt, reply, socket, selected: direct.body.versions[0] };
}

test("Relay publishes one ordered public history across copies and verifies the public cache before readiness", async () => {
  const { p, archive, connect, reads, serve } = await xenon();
  await archive();
  const { a, b, copies, close } = await connect();
  const state = async () => (await h.sql("SELECT revision, verified FROM relay_changelogs WHERE app = 'xenon'"))[0];
  try {
    if (!POSTGRES) await h.restart(); // SQLite assigns the observer lease to the last opener.
    await connected(a, 0);
    await copies[0]!.tick();
    expect(await state()).toBeUndefined();
    p.group = ["new"];
    p.builds[1]!.external = "IN_BETA_TESTING";
    await refresh(p);
    const publishing = copies[0]!.tick();
    const first = await publication(a, 0, 1);
    await b.open(1);
    const concurrent = await publication(b, 1, 1);
    expect(first.selected).toMatchObject({ active: true, channel: "beta" });
    expect(first.selected.notes.map((n: any) => n.text)).toEqual([fix.summary, launch.summary]);
    first.reply();
    await publishing;
    expect(reads).toContain('"stale"');
    expect(await state()).toEqual({ revision: 1, verified: 0 });
    expect(h.fake.dispatchRequests).toEqual([]);
    serve(first.etag);
    await copies[0]!.tick();
    expect(await state()).toEqual({ revision: 1, verified: 1 });
    expect(h.fake.dispatchRequests).toEqual([distribution]);
    await refresh(p);
    await copies[0]!.tick();
    expect(h.fake.dispatchRequests).toHaveLength(1);

    // No webhook for expiry. The periodic Apple read must still refresh the site.
    p.builds[1]!.expired = true;
    h.clock.advance(16 * MINUTE);
    await h.tick();
    const expiring = copies[0]!.tick();
    const expired = await publication(a, 0, 2);
    expect(expired.selected).toEqual({ ...first.selected, active: false });
    serve(expired.etag);
    expired.reply();
    concurrent.reply("stale", { revision: 2, etag: expired.etag });
    await expiring;
    expect(await state()).toEqual({ revision: 2, verified: 1 });

    p.selected = "new";
    p.live = p.version;
    await refresh(p);
    const promoting = copies[0]!.tick();
    const store = await publication(a, 0, 3);
    expect(store.selected).toMatchObject({ channel: "store", notes: first.selected.notes,
      history: [first.selected.history[0], expect.objectContaining({ channel: "store" })] });
    store.socket.terminate();
    await promoting;
    expect(await state()).toEqual({ revision: 3, verified: 0 });
    expect(h.fake.dispatchRequests).toEqual([distribution, distribution]);
    await a.open(0, 2, expired.etag);
    const retry = await publication(a, 0, 3);
    serve(retry.etag);
    retry.reply();
    await copies[0]!.tick();
    expect(await state()).toEqual({ revision: 3, verified: 1 });
    expect(h.fake.dispatchRequests).toEqual([distribution, distribution, distribution]);

    // A restored gateway can report the correct cursor before its public hostname serves that response.
    serve(expired.etag);
    retry.socket.terminate();
    await connected(a, 0, 3, retry.etag);
    await copies[0]!.tick();
    expect(await state()).toEqual({ revision: 3, verified: 0 });
  } finally {
    await close();
  }
});

test("Xenon refresh retries against the verified schedule after restart and reconciles a lost dispatch reply", async () => {
  const { p, schedule, archive, connect, serve } = await xenon();
  p.group = ["new"];
  p.builds[1]!.external = "IN_BETA_TESTING";
  await refresh(p);
  await archive(); // The release was public before the archive receipt and notes arrived.
  const first = await connect();
  let etag: string;
  try {
    h.fake.faults.dispatch.push({ kind: "status", status: 429, headers: { "retry-after": "60" } });
    await first.a.open(0);
    const beta = await publication(first.a, 0, 1);
    etag = beta.etag;
    serve(etag);
    beta.reply();
    await first.copies[0]!.tick();
    expect((await h.history(schedule.id))[0]?.latestAttempt.dispatch.state).toBe("rate_limited");
  } finally {
    await first.close();
  }

  const edit = async (ref: string) => {
    const { name, cron, timezone } = schedule;
    expect((await h.call("PUT", "/api/schedules/" + schedule.id, { name, cron, timezone, ...distribution, ref })).status).toBe(200);
  };
  await edit("other");
  h.clock.advance(2 * MINUTE);
  const second = await connect();
  try {
    await Promise.all([connected(second.a, 0, 1, etag), connected(second.b, 1, 1, etag)]);
    await tickCopies(...second.copies);
    expect(h.fake.dispatchRequests).toEqual([distribution]);
    h.fake.runListLagMs = MINUTE; // Even a concurrent maintenance pass cannot discover it yet.
    h.fake.faults.dispatch.push({ kind: "create-then-status", status: 502 });
    await edit("main");
    await Promise.all(second.copies.map(copy => copy.tick()));
    expect((await h.history(schedule.id))[0].latestAttempt.dispatch.state).toBe("unknown");
    h.clock.advance(2 * MINUTE);
    await tickCopies(h.app, ...second.copies);
    expect(h.fake.dispatchRequests).toEqual([distribution, distribution]);
    expect(await h.history(schedule.id)).toMatchObject([{ attempts: [
      { dispatch: { state: "rate_limited" } }, { dispatch: { state: "accepted" }, run: { id: h.fake.runs[0]!.id } },
    ] }]);
  } finally {
    await second.close();
  }
});

test("Xenon refresh coalesces an Apple change during Relay publication into the latest public feed", async () => {
  const { p, archive, connect, serve } = await xenon();
  await archive();
  p.group = ["new"];
  p.builds[1]!.external = "IN_BETA_TESTING";
  await refresh(p);
  const { a, copies, close } = await connect();
  try {
    if (!POSTGRES) await h.restart();
    await a.open(0);
    const beta = await publication(a, 0, 1);
    p.selected = "new";
    p.live = p.version;
    await refresh(p);
    serve(beta.etag);
    beta.reply();
    const updating = copies[0]!.tick();
    const store = await publication(a, 0, 2);
    expect(store.selected.channel).toBe("store");
    expect(h.fake.dispatchRequests).toEqual([]);
    serve(store.etag);
    store.reply();
    await updating;
    expect(h.fake.dispatchRequests).toEqual([distribution]);
  } finally {
    await close();
  }
});

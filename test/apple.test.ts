import { afterEach, expect, test } from "bun:test";
import { createHmac, generateKeyPairSync } from "node:crypto";
import { jwtVerify } from "jose";
import type { Archive } from "../src/builds";
import { loadConfig } from "../src/config";
import { harness, MINUTE, POSTGRES, REPOS, TEST_ORIGIN, tickCopies, within, type Harness } from "./harness";

let h: Harness;
afterEach(() => h?.cleanup());

function app(repository: string, appId: string, storefront: string) {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const config = {
    repository, appId, bundleId: "example." + appId, platform: "IOS", storefront, account: "team" + appId,
    groupId: "group" + appId, publicLink: "https://testflight.apple.com/join/test" + appId, webhookSecret: "synthetic-secret-" + appId,
  };
  return {
    config, version: "1.0", publicKey, key: { issuerId: "issuer" + appId, keyId: "key" + appId, privateKey: privateKey.export({ format: "pem", type: "pkcs8" }) },
    group: ["old"], enabled: true, selected: "old", state: "READY_FOR_DISTRIBUTION", live: "1.0", status: 200, reads: 0, selectionNumber: "",
    builds: [
      { id: "old", number: "1", external: "IN_BETA_TESTING", expired: false },
      { id: "new", number: "2", external: "BETA_APPROVED", expired: false },
    ],
  };
}
const resource = (type: string, id: string, attributes = {}) => ({ type, id, attributes });
const link = (type: string, id: string) => ({ data: { type, id } });
type App = ReturnType<typeof app>;

/** Two Apple accounts. Each accepts only its own token, app, group and storefront. */
async function observe(notes = false) {
  const a = app(REPOS[0], "100", "us");
  const b = app(REPOS[1], "200", "gb");
  b.selected = "new";
  b.group = [];
  const apps = [a, b];
  if (notes) for (const peer of apps) {
    peer.version = "1.0.0";
    peer.live = "";
    peer.group = [];
  }
  const fetchApple = async (input: URL | RequestInfo, init?: RequestInit) => {
    if (init?.method && init.method !== "GET") return new Response(null, { status: 405 });
    const url = new URL(String(input));
    const path = url.pathname;
    const param = (key: string) => url.searchParams.get(key);
    const auth = new Headers(init?.headers).get("authorization");
    const date = new Date(h.clock.now() - MINUTE).toISOString();
    const denied = () => new Response(null, { status: 403 });
    if (url.origin === "https://itunes.apple.com" && path === "/lookup" && !auth) {
      const target = apps.find(({ config: c }) => c.appId === param("id") && c.storefront === param("country"));
      return target ? Response.json({ results: [{ trackId: Number(target.config.appId), bundleId: target.config.bundleId, version: target.live, currentVersionReleaseDate: date }] }) : denied();
    }
    if (!auth || url.origin !== "https://api.appstoreconnect.apple.com") return denied();
    for (const peer of apps) {
      const { config: c, key, builds } = peer;
      const token = await jwtVerify(auth.slice(7), peer.publicKey, { issuer: key.issuerId, audience: "appstoreconnect-v1", currentDate: new Date(h.clock.now()) }).catch(() => null);
      if (token?.protectedHeader.kid !== key.keyId) continue;
      if (path === "/v1/apps/" + c.appId) {
        peer.reads++;
        if (peer.status !== 200) return new Response(null, { status: peer.status, headers: { "retry-after": "120" } });
        return Response.json({ data: resource("apps", c.appId, { bundleId: c.bundleId }) });
      }
      if (path === "/v1/betaGroups" && param("filter[app]") === c.appId) return Response.json({
        data: [resource("betaGroups", c.groupId, { isInternalGroup: false, publicLinkEnabled: peer.enabled, publicLink: c.publicLink })],
      });
      const id = (suffix: string) => c.appId + "-" + suffix;
      if (path === "/v1/betaGroups/" + c.groupId + "/relationships/builds") return Response.json({ data: peer.group.map(b => resource("builds", id(b))) });
      const build = (b: App["builds"][number]) => resource("builds", id(b.id), { version: b.number, expired: b.expired, processingState: "VALID" });
      if (path === "/v1/builds" && param("filter[app]") === c.appId && param("filter[preReleaseVersion.platform]") === "IOS" &&
        param("include")?.includes("preReleaseVersion") && param("include")?.includes("buildBetaDetail")) {
        const b = builds[param("cursor") ? 0 : 1]!;
        return Response.json({
          data: [{ ...build(b), relationships: { preReleaseVersion: link("preReleaseVersions", "v"), buildBetaDetail: link("buildBetaDetails", id(b.id)) } }],
          included: [resource("preReleaseVersions", "v", { version: peer.version, platform: "IOS" }),
            resource("buildBetaDetails", id(b.id), { internalBuildState: "IN_BETA_TESTING", externalBuildState: b.external })],
          links: { next: param("cursor") ? null : url.href + "&cursor=second" },
        });
      }
      if (path === "/v1/apps/" + c.appId + "/appStoreVersions" && param("include") === "build") {
        const chosen = build(builds.find(b => b.id === peer.selected)!);
        if (peer.selectionNumber) Object.assign(chosen.attributes, { version: peer.selectionNumber });
        return Response.json({
          data: [{ ...resource("appStoreVersions", "s", { platform: "IOS", versionString: peer.version, appVersionState: peer.state }), relationships: { build: link("builds", chosen.id) } }],
          included: [chosen],
        });
      }
    }
    return denied();
  };
  h = await harness({ env: {
    APPLE_APPS: JSON.stringify(apps.map(p => notes ? { ...p.config, changelog: "books" + p.config.appId } : p.config)),
    APPLE_ACCOUNTS: JSON.stringify(Object.fromEntries(apps.map(p => [p.config.account, p.key]))),
  }, fetch: fetchApple as typeof fetch });
  await h.tick();
  return { a, b };
}

const path = (p: App, suffix = "") => "/api/distribution" + suffix + "?repository=" + p.config.repository;
const view = async (p: App) => (await h.call("GET", path(p))).body;
const event = (p: App, id: string, secret = p.config.webhookSecret, call = h.call) => {
  const body = { data: { id, type: "buildBetaDetailExternalBuildStateUpdated", relationships: { instance: link("buildBetaDetails", "old") } } };
  const signature = createHmac("sha256", secret).update(JSON.stringify(body)).digest("hex");
  return call("POST", "/webhooks/apple/" + p.config.appId, body, { authorization: "", "x-apple-signature": "hmacsha256=" + signature });
};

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
  expect((await feed(a, old.headers.get("etag")!)).status).toBe(304);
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
  expect((await feed(a)).body.versions.map((v: any) => v.version)).toEqual(["3.0.0", "1.0.0"]);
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

test("changelog refresh signals carry no private event data and a later beta cannot replace the Store selection", async () => {
  const { a } = await observe(true);
  a.live = a.version;
  await refresh(a);
  await edition(a, "1", 0, [fix]);
  const response = await h.app.fetch(new Request(TEST_ORIGIN + "/changelog/v1/books100/events"));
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

import { afterEach, expect, test } from "bun:test";
import { app, appleEvent, applePeer } from "./apple-peer";
import { harness, REPOS, type Harness } from "./harness";

let h: Harness;
afterEach(async () => h.cleanup());

const url = "https://tracker.example";
const token = "synthetic-kanvil-token";
const projectId = "01234567-89ab-4cde-8012-0123456789ab";

/** Pipeline trusting one app's builds, with Apple and Kanvil as they answer that app's key and token. */
async function setup(env: Record<string, string> = {}, apple = app(REPOS[0]!, "123", "us")) {
  const { repository } = apple.config;
  const { fetchApple } = applePeer([apple], () => h.clock.now());
  const trust = { audience: "builds", apps: (repository === REPOS[0] ? [apple] : [app(REPOS[0]!, "123", "us"), apple]).map(({ config: c }, i) => (
    { repository: c.repository, repositoryId: String(i + 1), branch: "main", appId: c.appId, bundleId: c.bundleId, platform: "IOS", workflows: { "ci.yml": "distribution" } })) };
  h = await harness({ env: { BUILD_WORKFLOWS: JSON.stringify(trust), ...env }, fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
    const to = new URL(input instanceof Request ? input.url : input);
    if (to.origin !== url) return fetchApple(to, init);
    if (new Headers(init?.headers).get("authorization") !== "Bearer " + token) return new Response(null, { status: 401 });
    return Response.json([{ id: projectId, name: "Reader", capabilities: ["ticket.write"] }, { id: "other", name: "Read only", capabilities: [] }]);
  }) as typeof fetch });
  return { apple, repository, change: (what: string, body: object) => h.call("PUT", "/api/connections/" + what, body) };
}

test("connecting Xenon publishes only its confirmed changelog, even before the first public build", async () => {
  const { apple, change } = await setup(applePeer([app(REPOS[0]!, "123", "us")], () => 0).env, app("xenonbrowser/browser", "234", "us"));
  const feed = (slug: string) => h.call("GET", "/changelog/v1/" + slug, undefined, { authorization: "" });
  expect((await change("apple", apple.key)).status).toBe(200);
  expect((await feed("xenon")).body).toEqual({ schema: 1, versions: [] });
  expect((await feed("api")).status).toBe(404);
});

test("the operator's connections work on every copy, stay secret and end when disconnected", async () => {
  const { apple, repository, change } = await setup();
  const other = h.at(await h.start());
  expect((await change("apple", apple.key)).status).toBe(200);
  expect((await change("kanvil", { url: url + "/", token })).status).toBe(200);
  expect((await h.call("GET", "/api/connections/projects")).body.projects).toEqual([{ id: projectId, name: "Reader" }]);
  expect((await change("tickets", { repository, projectId })).body.apps).toMatchObject([{ repository, badge: { label: "Checking" }, project: { name: "Reader" } }]);

  // The other copy hears of it, then a new process reads what was saved.
  await other.app.tick();
  expect((await other.call("GET", "/api/connections/projects")).body.projects).toHaveLength(1);
  await h.tick();
  await h.restart();
  const view = await h.call("GET", "/api/connections");
  expect(view.body).toMatchObject({ apple: { keyId: apple.key.keyId }, kanvil: { url }, apps: [{ badge: { label: "Tracking" } }] });

  const stored = JSON.stringify(await h.sql("SELECT contents FROM connections"));
  for (const secret of [token, apple.key.privateKey.split("\n")[1]!]) {
    expect(view.text + stored + h.logs.join("")).not.toContain(secret);
  }
  const issued = await h.call("POST", "/api/tokens", { name: "agent", permissions: { release: true, flagOwner: true }, repositories: [repository] });
  expect(issued.status).toBe(201);
  expect((await h.call("GET", "/api/connections", undefined, { authorization: "Bearer " + issued.body.secret })).status).toBe(403);

  expect((await h.call("DELETE", "/api/connections/kanvil")).body).toMatchObject({ kanvil: null, apps: [{ project: null }] });
  expect((await h.call("DELETE", "/api/connections/apple")).body).toMatchObject({ apple: null, apps: [] });
  const reads = apple.reads;
  h.clock.advance(60 * 60_000);
  await h.tick();
  expect(apple.reads).toBe(reads);
});

test("a key or token its service refuses is named on its field and not saved", async () => {
  const { apple, change } = await setup();
  const { key } = app("another/team", "123", "us");
  for (const [what, body, field] of [
    ["apple", { ...apple.key, issuerId: " " }, "issuerId"],
    ["apple", { ...apple.key, privateKey: "not a key" }, "privateKey"],
    ["apple", key, "privateKey"],
    ["kanvil", { url: "http://tracker.example", token }, "url"],
    ["kanvil", { url, token: "wrong" }, "token"],
  ] as const) {
    const refused = await change(what, body);
    expect(refused.status).toBe(422);
    expect(refused.body.fields[field]).toBeString();
  }
  expect((await h.call("GET", "/api/connections")).body).toMatchObject({ apple: null, kanvil: null });
});

test("a server whose own Kanvil settings cannot open tickets says so instead of turning them on", async () => {
  const { apple, repository, change } = await setup({ KANVIL_URL: url, KANVIL_TOKEN: token });
  expect((await change("apple", apple.key)).status).toBe(200);
  for (const refused of [await h.call("GET", "/api/connections/projects"), await change("tickets", { repository, projectId })]) {
    expect(refused.status).toBe(422);
    expect(refused.body.error).toContain("KANVIL_CLEANUP_TOKEN");
  }
  expect((await h.call("GET", "/api/connections")).body.apps).toMatchObject([{ project: null }]);
});

test("the page connects only the apps the server's own settings do not track", async () => {
  const managed = app(REPOS[0]!, "123", "us");
  const { env } = applePeer([managed], () => 0);
  const { apple, repository, change } = await setup(env, app(REPOS[1]!, "456", "us"));
  const fixed = { repository: REPOS[0], fixed: true, project: null };
  expect((await h.call("GET", "/api/connections")).body).toMatchObject({ apple: null, apps: [fixed] });
  // This team's key can't read the app the server tracks, and need not.
  expect((await change("apple", apple.key)).body).toMatchObject({ apple: { fixed: false }, apps: [fixed, { repository, fixed: false }] });
  expect((await change("kanvil", { url, token })).status).toBe(200);
  expect((await change("tickets", { repository: REPOS[0], projectId })).status).toBe(409);
  const secrets = [managed.config.webhookSecret];
  expect((await change("apple-webhook", { appId: managed.config.appId, secrets })).status).toBe(409);
  expect((await change("apple-webhook", { appId: apple.config.appId, secrets })).status).toBe(422);
  expect((await appleEvent(h.call, managed, "fixed")).status).toBe(202);
  expect((await change("tickets", { repository, projectId })).status).toBe(200);
  await h.cleanup();
  const all = await setup(env);
  expect((await h.call("GET", "/api/connections")).body).toMatchObject({ apple: { fixed: true }, apps: [fixed] });
  expect((await all.change("apple", all.apple.key)).status).toBe(409);
});

test("connections sealed with an earlier operator token are asked for again", async () => {
  const { apple, change } = await setup();
  expect((await change("apple", apple.key)).status).toBe(200);
  await h.sql("UPDATE connections SET contents = 'AAAA'");
  await h.restart();
  expect((await h.call("GET", "/api/connections")).body).toMatchObject({ unreadable: true, apple: null });
  expect((await change("apple", apple.key)).body).toMatchObject({ unreadable: false, apple: { keyId: apple.key.keyId } });
});

test("connected Apple webhooks survive restart and rotate across copies without exposing either secret", async () => {
  const { apple, change } = await setup();
  const { appId, webhookSecret: first } = apple.config;
  const second = "replacement-signing-secret";
  const set = (secrets: string[]) => change("apple-webhook", { appId, secrets });
  expect((await change("apple", apple.key)).status).toBe(200);
  const saved = await set([first]);
  expect(saved.status).toBe(200);
  await h.restart();
  expect((await appleEvent(h.call, apple, "first")).status).toBe(202);
  const other = h.at(await h.start());
  expect((await set([first, second])).status).toBe(200);
  for (const secret of [first, second]) {
    expect((await appleEvent(other.call, apple, "rotation", secret)).status).toBe(202);
  }
  expect((await set(["short"])).status).toBe(422);
  const rotated = await set([second]);
  expect(rotated.status).toBe(200);
  expect((await appleEvent(other.call, apple, "rotation", first)).status).toBe(401);
  expect((await appleEvent(other.call, apple, "rotation", second)).status).toBe(202);
  const stored = JSON.stringify(await h.sql("SELECT contents FROM connections"));
  for (const secret of [first, second]) expect(saved.text + rotated.text + stored + h.logs.join("")).not.toContain(secret);
  expect((await set([])).status).toBe(200);
  expect((await appleEvent(other.call, apple, "off", second)).status).toBe(404);
});

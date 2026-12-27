import { afterEach, expect, test } from "bun:test";
import { app, applePeer } from "./apple-peer";
import { harness, REPOS, type Harness } from "./harness";

let h: Harness;
afterEach(async () => h.cleanup());

const url = "https://tracker.example";
const token = "synthetic-kanvil-token";
const projectId = "01234567-89ab-4cde-8012-0123456789ab";

/** Pipeline trusting one app's builds, with Apple and Kanvil as they answer that app's key and token. */
async function setup(env: Record<string, string> = {}) {
  const repository = REPOS[0]!;
  const apple = app(repository, "123", "us");
  const { fetchApple } = applePeer([apple], () => h.clock.now());
  const trust = { audience: "builds", apps: [{ repository, repositoryId: "1", branch: "main", appId: "123", bundleId: apple.config.bundleId, platform: "IOS", workflows: { "ci.yml": "distribution" } }] };
  h = await harness({ env: { BUILD_WORKFLOWS: JSON.stringify(trust), ...env }, fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
    const to = new URL(input instanceof Request ? input.url : input);
    if (to.origin !== url) return fetchApple(to, init);
    if (new Headers(init?.headers).get("authorization") !== "Bearer " + token) return new Response(null, { status: 401 });
    return Response.json([{ id: projectId, name: "Reader", capabilities: ["ticket.write"] }, { id: "other", name: "Read only", capabilities: [] }]);
  }) as typeof fetch });
  return { apple, repository, change: (what: string, body: object) => h.call("PUT", "/api/connections/" + what, body) };
}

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

test("an app the server's own settings track is shown as fixed, next to what the page has connected", async () => {
  const { env } = applePeer([app(REPOS[0]!, "123", "us")], () => 0);
  const { apple, repository, change } = await setup(env);
  const fixed = { apple: { fixed: true }, apps: [{ repository, fixed: true, project: null }] };
  expect((await h.call("GET", "/api/connections")).body).toMatchObject(fixed);
  expect((await change("apple", apple.key)).body).toMatchObject(fixed);
  expect((await change("kanvil", { url, token })).status).toBe(200);
  expect((await change("tickets", { repository, projectId })).status).toBe(409);
});

test("connections sealed with an earlier operator token are asked for again", async () => {
  const { apple, change } = await setup();
  expect((await change("apple", apple.key)).status).toBe(200);
  await h.sql("UPDATE connections SET contents = 'AAAA'");
  await h.restart();
  expect((await h.call("GET", "/api/connections")).body).toMatchObject({ unreadable: true, apple: null });
  expect((await change("apple", apple.key)).body).toMatchObject({ unreadable: false, apple: { keyId: apple.key.keyId } });
});

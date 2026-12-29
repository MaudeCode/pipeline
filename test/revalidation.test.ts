import { afterEach, expect, test } from "bun:test";
import { FakeGitHub, TAG_LAST_RELEASE } from "../src/fake-github";
import { GitHubClient } from "../src/github";
import { Logger } from "../src/log";
import { Clock, MINUTE, REPOS, deliver, harness, within, type Harness } from "./harness";

let h: Harness | undefined;
let fake: FakeGitHub | undefined;
afterEach(async () => {
  await h?.cleanup();
  fake?.stop();
  h = fake = undefined;
});

const repository = REPOS[0];

/** A tag-last repository with a release, a run and a commit since, read once. */
async function released() {
  const app = (h = await harness());
  app.fake.setWorkflows(repository, [TAG_LAST_RELEASE]);
  app.fake.setRefs(repository, { defaultBranch: "main", branches: ["main"], tags: ["v1.0.0"] });
  app.fake.addRun({ repository, workflow: "release.yml", ref: "main", inputs: { tag: "v1.0.0" }, status: "completed", conclusion: "success", createdAt: app.clock.now() });
  app.fake.commit(repository, "fix: land something");
  const { secret } = (await app.call("POST", "/api/webhook")).body;
  /** What GitHub said, without when it was asked. */
  const read = async () => {
    const { checkedAt: _, ...release } = (await app.call("GET", `/api/releases?repository=${repository}`)).body;
    return release;
  };
  const push = async () => expect((await deliver(app, secret, "push", { repository: { full_name: repository } })).status).toBe(204);
  /** The App was removed and installed again, as GitHub reports it. */
  const reinstall = async () => {
    app.fake.reinstall("example-org");
    await deliver(app, secret, "installation", { action: "created" });
  };
  return { app, first: await read(), read, push, reinstall };
}

test.each(["at once", "after a delivery", "after the access tokens rotate"])("an unchanged release read again %s is answered 304 throughout", async (when) => {
  const { app, first, read, push } = await released();
  const tokens = app.fake.issuedTokens.length;
  if (when === "after a delivery") await push();
  if (when === "after the access tokens rotate") app.clock.advance(61 * MINUTE);
  app.fake.requests.length = app.fake.transfers.length = 0;
  expect(await read()).toEqual(first);
  if (when === "after the access tokens rotate") expect(app.fake.issuedTokens.length).toBeGreaterThan(tokens);

  const asked = app.fake.requests.filter((r) => r.startsWith("GET ")).map((r) => `304 ${r.slice(4)}`);
  expect(asked.length).toBeGreaterThanOrEqual(5); // the repository, its head, tags, comparison and release runs
  expect(app.fake.transfers.map((t) => `${t.status} ${t.path}`).sort()).toEqual(asked.sort());
  await app.app.drain(); // saves the counts
  const { usage } = (await app.call("GET", "/api/github-usage")).body as { usage: { answer: string; n: number }[] };
  expect(usage.filter((r) => r.answer === "unchanged").reduce((n, r) => n + r.n, 0)).toBe(asked.length);
});

test("a commit delivered while an older read is still out is shown by the next read, and stays shown after the older one lands", async () => {
  const { app, first, read, push } = await released();
  const hold = app.fake.holdNext(`/repos/${repository}/commits/main`);
  const older = read();
  let sha: string;
  try {
    await hold.captured;
    sha = app.fake.commit(repository, "feat: land something else");
    await push();
    expect((await read()).head.sha).toBe(sha);
  } finally {
    hold.release();
  }
  expect((await older).head.sha).toBe(first.head.sha);
  expect((await read()).head.sha).toBe(sha);
});

test("a repository under a new installation is read in full", async () => {
  const { app, first, read, reinstall } = await released();
  await reinstall();
  app.clock.advance(MINUTE); // past the saved answer
  app.fake.transfers.length = 0;
  expect((await read()).head).toEqual(first.head);
  expect(new Set(app.fake.transfers.map((t) => t.status))).toEqual(new Set([200]));
});

/** A client on its own, for what no route shows: which reads its cache still holds. */
function client() {
  const { now, deadline } = new Clock("2026-11-02T12:00:00Z");
  const server = (fake = FakeGitHub.start([repository], now));
  const github = new GitHubClient({ apiUrl: server.url, appId: server.appId, privateKey: server.privateKeyPem, tagSigner: null, async onWrite() {}, async onLimit() {}, timeoutMs: 5000, deadline, now, log: new Logger(() => {}, now) });
  /** Read a run and return how GitHub answered each request that took. */
  const run = async (id: number) => {
    server.transfers.length = 0;
    await github.getRun(repository, id);
    return server.transfers.filter((t) => t.path.startsWith("/repos/")).map((t) => t.status);
  };
  const add = (ref = "main") => server.addRun({ repository, workflow: "ci.yml", ref, status: "completed", conclusion: "success", createdAt: 0 }).id;
  return { server, github, run, add };
}

test("a run read under a new installation scope cannot reuse the old validator", async () => {
  const { server, github, add, run } = client();
  const id = add();
  expect(await run(id)).toEqual([200]);
  expect(await run(id)).toEqual([304]);
  // Refresh installation discovery alone, without a webhook clearing the read cache.
  server.reinstall("example-org");
  github.invalidateInstalled();
  expect(await run(id)).toEqual([200]);
  expect(await run(id)).toEqual([304]);
});

test("past 512 reads the one used longest ago goes, and is read in full once", async () => {
  const { run, add } = client();
  const ids = Array.from({ length: 513 }, () => add());
  for (const id of ids.slice(0, 512)) await run(id);
  expect(await run(ids[0]!)).toEqual([304]);
  await run(ids[512]!);
  expect(await run(ids[0]!)).toEqual([304]); // used since the second was
  expect(await run(ids[1]!)).toEqual([200]);
  expect(await run(ids[1]!)).toEqual([304]);
});

test("reads past 32 MB together push the oldest out, and one over 256 KB is never kept", async () => {
  const { run, add } = client();
  // A run's answer holds its branch twice, so each of these is just over 240,000 bytes: 139 fit, 140 do not.
  const ids = Array.from({ length: 140 }, () => add("b".repeat(120_000)));
  for (const id of ids.slice(0, 139)) await run(id);
  expect(await run(ids[0]!)).toEqual([304]);
  await run(ids[139]!);
  expect(await run(ids[1]!)).toEqual([200]);
  expect(await run(ids[139]!)).toEqual([304]);

  const large = add("b".repeat(140_000));
  await run(large);
  expect(await run(large)).toEqual([200]);
});

test("App and installation endpoints revalidate with If-None-Match, coalesce in flight, and isolate installation scopes", async () => {
  const { server, github } = client();

  // /app revalidates with 304 when unchanged.
  server.transfers.length = 0;
  const firstApp = await github.appEvents();
  const secondApp = await github.appEvents();
  expect(secondApp).toEqual(firstApp);
  expect(server.transfers.filter((t) => t.path === "/app")).toEqual([
    expect.objectContaining({ path: "/app", status: 200 }),
    { path: "/app", status: 304, bytes: 0 },
  ]);

  // /app/hook/deliveries revalidates with 304 when unchanged.
  server.transfers.length = 0;
  const firstDeliveries = await github.deliveriesSince(null, 1);
  const secondDeliveries = await github.deliveriesSince(null, 1);
  expect(secondDeliveries).toEqual(firstDeliveries);
  expect(server.transfers.filter((t) => t.path === "/app/hook/deliveries")).toEqual([
    expect.objectContaining({ path: "/app/hook/deliveries", status: 200 }),
    { path: "/app/hook/deliveries", status: 304, bytes: 0 },
  ]);

  // /app/installations and /installation/repositories revalidate with 304 after invalidation when unchanged.
  server.transfers.length = 0;
  const firstRepos = await github.installedRepositories();
  github.invalidateInstalled();
  const secondRepos = await github.installedRepositories();
  expect(secondRepos).toEqual(firstRepos);
  expect(server.transfers.filter((t) => t.path === "/app/installations")).toEqual([
    expect.objectContaining({ path: "/app/installations", status: 200 }),
    { path: "/app/installations", status: 304, bytes: 0 },
  ]);
  expect(server.transfers.filter((t) => t.path === "/installation/repositories")).toEqual([
    expect.objectContaining({ path: "/installation/repositories", status: 200 }),
    { path: "/installation/repositories", status: 304, bytes: 0 },
  ]);

  // Reinstalling under a new installation ID must not reuse the old installation's cached ETag/body.
  server.reinstall("example-org");
  github.invalidateInstalled();
  server.transfers.length = 0;
  await github.installedRepositories();
  expect(server.transfers.filter((t) => t.path === "/installation/repositories").map((t) => t.status)).toEqual([200]);

  // Concurrent /app reads coalesce into a single in-flight request.
  server.requests.length = 0;
  const hold = server.holdNext("/app");
  const a = github.appEvents();
  const b = github.appEvents();
  try {
    await within(hold.captured, "/app request to start");
  } finally {
    hold.release();
  }
  await Promise.all([a, b]);
  expect(server.requests.filter((r) => r === "GET /app")).toHaveLength(1);
});

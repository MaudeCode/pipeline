import { afterEach, expect, spyOn, test } from "bun:test";
import { ConfigError, loadConfig, normalizeBaseUrl } from "../src/config";
import { FakeGitHub, deferredGate } from "../src/fake-github";
import { GitHubClient, orNotFound } from "../src/github";
import { GitHubError, GitHubTransport } from "../src/github-transport";
import { Logger } from "../src/log";
import { Clock, MINUTE, REPOS, deliver, harness, requestsDuring, tickAndDrain, within, type Harness } from "./harness";

let h: Harness;
let fake: FakeGitHub | undefined;
afterEach(async () => {
  await h?.cleanup();
  fake?.stop();
  fake = undefined;
});

const dispatchTokens = () => h.fake.tokenRequests.filter((t) => t.permissions?.actions === "write");
const listingTokens = () => h.fake.tokenRequests.filter((t) => t.permissions.metadata === "read");

test("installation tokens are scoped to one repository with actions:write and refreshed before expiry", async () => {
  h = await harness();
  const s = await h.createSchedule();
  const trigger = () => h.call("POST", `/api/schedules/${s.id}/trigger`);

  await trigger();
  h.clock.advance(30 * MINUTE);
  await trigger();
  expect(dispatchTokens()).toEqual([{ installation: 1000, repositories: ["api"], permissions: { actions: "write" } }]);
  expect(listingTokens()).toEqual([{ installation: 1000, permissions: { metadata: "read" } }]);

  h.clock.advance(26 * MINUTE); // inside the 5-minute refresh margin of the 60-minute token
  await trigger();
  expect(dispatchTokens()).toHaveLength(2);
  expect(h.fake.dispatchRequests).toHaveLength(3);
});

test("a revoked installation token is replaced and the dispatch retried", async () => {
  h = await harness();
  const s = await h.createSchedule();
  await h.call("POST", `/api/schedules/${s.id}/trigger`);
  h.fake.revokeTokens({ actions: "write" });
  h.clock.advance(MINUTE);
  const second = await h.call("POST", `/api/schedules/${s.id}/trigger`);
  expect(second.body.occurrence.latestAttempt.dispatch).toMatchObject({ state: "not_sent", httpStatus: 401 });
  h.clock.advance(MINUTE);
  await h.tick();
  const [o] = await h.history(s.id);
  expect(o.attempts.map((a: any) => a.dispatch.state)).toEqual(["not_sent", "accepted"]);
  expect(dispatchTokens()).toHaveLength(2);
});

test("schedulable repositories are the App's installations, across owners and pages", async () => {
  h = await harness({ repositories: [...REPOS, "other-org/tools"] });
  h.fake.pageSize = 1;
  const meta = (await h.call("GET", "/api/meta")).body;
  expect(meta.repositories).toEqual(["example-org/api", "example-org/web", "other-org/tools"]);
  expect(meta.repositoriesError).toBeUndefined();
  expect(new Set(listingTokens().map((t) => t.installation))).toEqual(new Set([1000, 1001]));

  const notInstalled = await h.call("POST", "/api/schedules", { name: "X", repository: "example-org/cli", workflow: "a.yml", ref: "main", cron: "0 3 * * *", timezone: "UTC" });
  expect(notInstalled.status).toBe(400);
  expect(Object.keys(notInstalled.body.fields)).toEqual(["repository"]);

  // Installing the App on a repository makes it schedulable at once, without a restart.
  h.fake.install("example-org/cli");
  expect((await h.createSchedule({ repository: "EXAMPLE-ORG/CLI" })).repository).toBe("example-org/cli");
});

test("a suspended installation is skipped without hiding healthy installations", async () => {
  h = await harness({ repositories: [...REPOS, "other-org/tools"] });
  h.fake.suspend("other-org");
  const meta = (await h.call("GET", "/api/meta")).body;
  expect(meta).toMatchObject({ repositories: REPOS });
  expect(meta.repositoriesError).toBeUndefined();
  const s = await h.createSchedule({ repository: REPOS[0] });
  expect((await h.call("POST", `/api/schedules/${s.id}/trigger`)).body.occurrence.latestAttempt.dispatch.state).toBe("accepted");
});

test.each([true, false])("an uninstalled repository's dispatch is rejected and not retried, once Pipeline knows (told by a delivery: %p)", async (told) => {
  h = await harness();
  const { secret } = (await h.call("POST", "/api/webhook")).body;
  const s = await h.createSchedule({ repository: REPOS[1], cron: "*/10 * * * *" });
  // The first look for missed deliveries has the list of installed repositories read again; Pipeline knows the one from before.
  await tickAndDrain(h);
  await h.call("GET", "/api/meta");
  h.fake.uninstall(REPOS[1]);
  if (told) await deliver(h, secret, "installation_repositories", { action: "removed" });
  h.clock.advance(10 * MINUTE + 5000);
  await h.tick();
  h.clock.advance(2 * MINUTE);
  await h.tick();
  const [o] = await h.history(s.id);
  // Without a delivery, GitHub's refusal of a token for it is what tells.
  expect(o.attempts.map((a: any) => a.dispatch)).toEqual([
    ...(told ? [] : [expect.objectContaining({ state: "not_sent", httpStatus: 422 })]),
    expect.objectContaining({ state: "rejected", error: `GitHub App is not installed on ${REPOS[1]}` }),
  ]);
  expect(dispatchTokens()).toHaveLength(told ? 0 : 1);
  expect(h.fake.dispatchRequests).toHaveLength(0);
});

test("an unreachable GitHub keeps the last repository list, and with none, refuses new schedules", async () => {
  h = await harness();
  await h.createSchedule();
  h.fake.stop();
  h.clock.advance(61 * MINUTE); // past the cache lifetime: the refresh fails
  expect((await h.call("GET", "/api/meta")).body.repositories).toEqual(REPOS);
  expect((await h.call("POST", "/api/schedules", { name: "B", repository: REPOS[1], workflow: "b.yml", ref: "main", cron: "0 3 * * *", timezone: "UTC" })).status).toBe(201);

  await h.restart(); // a fresh process has never listed repositories
  const meta = (await h.call("GET", "/api/meta")).body;
  expect(meta).toMatchObject({ repositories: [], repositoriesError: "Could not load repositories from GitHub" });
  const res = await h.call("POST", "/api/schedules", { name: "C", repository: REPOS[0], workflow: "c.yml", ref: "main", cron: "0 3 * * *", timezone: "UTC" });
  expect(res).toMatchObject({ status: 503, body: { error: "Could not load repositories from GitHub" } });
});

test("a leftover GITHUB_REPOSITORIES setting stops startup instead of silently widening access", () => {
  expect(() => loadConfig({ OPERATOR_TOKEN: "op-token-0123456789abcdef", FAKE_GITHUB: "1", GITHUB_REPOSITORIES: "example-org/api" })).toThrow(ConfigError);
  expect(() => loadConfig({ OPERATOR_TOKEN: "op-token-0123456789abcdef", FAKE_GITHUB: "1", GITHUB_REPOSITORIES: "example-org/api" })).toThrow(
    /GITHUB_REPOSITORIES is no longer supported/,
  );
});

test("a rate limit hit while refreshing the repository list holds back dispatches", async () => {
  h = await harness();
  const { secret } = (await h.call("POST", "/api/webhook")).body;
  const s = await h.createSchedule();
  await h.call("POST", `/api/schedules/${s.id}/trigger`);
  h.clock.advance(MINUTE);
  await deliver(h, secret, "installation_repositories", { action: "added" }); // ends the cached list; the dispatch token is still valid
  h.fake.faults.repositories.push({ kind: "status", status: 429, headers: { "retry-after": "120" }, body: { message: "API rate limit exceeded" } });
  const res = await h.call("POST", `/api/schedules/${s.id}/trigger`);
  expect(res.body.occurrence.latestAttempt.dispatch.state).toBe("rate_limited");
  expect(h.fake.dispatchRequests).toHaveLength(1);
});

test("a rate limit holds after a restart, for its own installation alone", async () => {
  const other = "other-org/tools";
  h = await harness({ repositories: [REPOS[0], other] });
  const s = await h.createSchedule();
  h.fake.faults.dispatch.push({ kind: "status", status: 429, headers: { "retry-after": "120" }, body: { message: "API rate limit exceeded" } });
  await h.call("POST", `/api/schedules/${s.id}/trigger`);
  await h.restart(); // which knows of no repository yet, and can't ask about this installation's
  const status = async (repository: string) => (await h.call("GET", `/api/refs?repository=${repository}`)).status;
  expect([await status(REPOS[0]), await status(other)]).toEqual([503, 200]);
  h.clock.advance(1_000); // two at one instant are one
  const { latestAttempt } = (await h.call("POST", `/api/schedules/${s.id}/trigger`)).body.occurrence;
  expect(latestAttempt.dispatch.state).toBe("rate_limited"); // not "rejected", as for a repository the App is not on
  h.clock.advance(2 * MINUTE);
  expect(await status(REPOS[0])).toBe(200);
});

test("an unreadable Retry-After waits the default minute, and the rate-limit block still holds", async () => {
  h = await harness();
  const list = () => h.call("GET", `/api/workflows?repository=${REPOS[0]}`);
  expect((await list()).status).toBe(200);
  h.clock.advance(61 * MINUTE); // past every cache and token
  h.fake.faults.token.push({ kind: "status", status: 429, headers: { "retry-after": "soon" }, body: { message: "API rate limit exceeded" } });
  expect((await list()).status).not.toBe(200);
  expect(await requestsDuring(h.fake, async () => expect((await list()).status).not.toBe(200))).toEqual([]); // refused here, without asking GitHub again
  h.clock.advance(MINUTE);
  expect((await list()).status).toBe(200);
});

test("an HTTP-date Retry-After blocks requests until the stated timestamp instead of the default minute", async () => {
  h = await harness();
  const list = () => h.call("GET", `/api/workflows?repository=${REPOS[0]}`);
  expect((await list()).status).toBe(200);
  h.clock.advance(61 * MINUTE); // past every cache and token
  const retryAt = h.clock.now() + 3 * MINUTE;
  h.fake.faults.token.push({ kind: "status", status: 429, headers: { "retry-after": new Date(retryAt).toUTCString() }, body: { message: "API rate limit exceeded" } });
  expect((await list()).status).not.toBe(200);
  // Past the 60s default wait, the HTTP-date block must still hold without asking GitHub.
  h.clock.advance(2 * MINUTE);
  expect(await requestsDuring(h.fake, async () => expect((await list()).status).not.toBe(200))).toEqual([]);
  h.clock.advance(MINUTE - 1);
  expect(await requestsDuring(h.fake, async () => expect((await list()).status).not.toBe(200))).toEqual([]);
  h.clock.advance(1);
  expect((await list()).status).toBe(200);
});

test.each(["actions/runs", "actions/workflows/nightly.yml/runs"])("%s links to the remaining filtered runs in order", async (path) => {
  h = await harness();
  const repository = REPOS[0];
  const schedule = await h.createSchedule();
  const trigger = () => h.call("POST", `/api/schedules/${schedule.id}/trigger`);
  const first = (await trigger()).body.occurrence.latestAttempt.run.id;
  h.clock.advance(MINUTE);
  const last = (await trigger()).body.occurrence.latestAttempt.run.id;
  h.fake.addRun({ repository, workflow: "nightly.yml", ref: "other", status: "queued", conclusion: null, createdAt: h.clock.now() });
  const headers = { authorization: `Bearer ${h.fake.issuedTokens.at(-1)}` };
  const url = `${h.fake.url}/repos/${repository}/${path}?branch=main&per_page=1`;
  const page = await fetch(url, { headers });
  expect(page.status).toBe(200);
  expect(page.headers.get("link")).toBe(`<${url}&page=2>; rel="next"`);
  expect(await page.json()).toMatchObject({ total_count: 2, workflow_runs: [{ id: last }] });
  const next = await fetch(`${url}&page=2`, { headers });
  expect(next.status).toBe(200);
  expect(next.headers.has("link")).toBe(false);
  expect(await next.json()).toMatchObject({ total_count: 2, workflow_runs: [{ id: first }] });
});

function standaloneClient(repositories: string[] = REPOS) {
  const clock = new Clock("2026-11-02T12:00:00Z");
  const server = (fake = FakeGitHub.start(repositories, clock.now));
  const registered: Array<{ value: string | undefined; expiresAt: number | undefined }> = [];
  const log = new Logger(() => {}, clock.now);
  const addSecret = log.addSecret.bind(log) as (value: string | undefined, expiresAt?: number) => void;
  (log as { addSecret: (value: string | undefined, expiresAt?: number) => void }).addSecret = (value, expiresAt) => {
    registered.push({ value, expiresAt });
    addSecret(value, expiresAt);
  };
  const opts = {
    apiUrl: server.url,
    appId: server.appId,
    privateKey: server.privateKeyPem,
    tagSigner: null,
    async onWrite() {},
    async onLimit() {},
    timeoutMs: 10_000,
    now: clock.now,
    log,
  };
  return { clock, server, registered, opts, github: new GitHubClient(opts) };
}

test("appJwt and accessToken register ephemeral secrets with bounded expiry", async () => {
  const { clock, server, registered, github } = standaloneClient([REPOS[0]]);
  await github.listWorkflows(REPOS[0]);

  const expectedJwtExpiry = (Math.floor(clock.now() / 1000) + 600) * 1000;
  const expectedTokenExpiry = clock.now() + server.tokenTtlMs + 60_000;

  const jwtCalls = registered.filter((r) => r.value?.startsWith("eyJ"));
  const tokenCalls = registered.filter((r) => r.value?.startsWith("ghs_"));
  expect(jwtCalls.length).toBeGreaterThan(0);
  expect(tokenCalls.length).toBeGreaterThan(0);
  for (const call of jwtCalls) expect(call.expiresAt).toBe(expectedJwtExpiry);
  for (const call of tokenCalls) expect(call.expiresAt).toBe(expectedTokenExpiry);
});

test("workflow-blob cache evicts least-recently-used entries past 1,024", async () => {
  const { clock, server, github } = standaloneClient([REPOS[0]]);
  const workflow = (i: number) => ({
    name: `Workflow ${i}`,
    path: `.github/workflows/w-${i}.yml`,
    content: `name: W${i}\non: workflow_dispatch\njobs: {}\n`,
  });

  server.setWorkflows(REPOS[0], Array.from({ length: 1_024 }, (_, i) => workflow(i)));
  await github.listWorkflows(REPOS[0]);
  expect(server.blobRequests).toHaveLength(1_024);

  // Touch workflow 0 so it becomes most recently used and workflow 1 becomes least recently used.
  clock.advance(MINUTE);
  server.requests.length = 0;
  server.setWorkflows(REPOS[0], [workflow(0)]);
  await github.listWorkflows(REPOS[0]);
  expect(server.blobRequests).toHaveLength(0);

  // Adding a 1,025th distinct blob evicts workflow 1 (LRU), keeping workflow 0.
  clock.advance(MINUTE);
  server.requests.length = 0;
  server.setWorkflows(REPOS[0], [workflow(1_024)]);
  await github.listWorkflows(REPOS[0]);
  expect(server.blobRequests).toHaveLength(1);

  // Requesting workflow 0 and workflow 1 again fetches only evicted workflow 1.
  clock.advance(MINUTE);
  server.requests.length = 0;
  server.setWorkflows(REPOS[0], [workflow(0), workflow(1)]);
  await github.listWorkflows(REPOS[0]);
  expect(server.blobRequests).toHaveLength(1);
});

test("expired tokens are swept on mint", async () => {
  const { clock, server, github } = standaloneClient(REPOS);
  const wf = { name: "CI", path: ".github/workflows/ci.yml", content: "name: CI\non: workflow_dispatch\njobs: {}\n" };
  server.setWorkflows(REPOS[0], [wf]);
  server.setWorkflows(REPOS[1], [wf]);

  // Mint a contents:read token for REPOS[0] (repo-scoped) and hold its next 401 response in flight.
  await github.listWorkflows(REPOS[0]);
  server.revokeTokens({ contents: "read" });
  const hold = server.holdNext(`/repos/${REPOS[0]}/contents/.github/workflows`);
  clock.advance(MINUTE);
  const stale = github.listWorkflows(REPOS[0]).catch((err) => err);
  await hold.captured;

  // Advance past REPOS[0]'s 60-minute token expiry; minting REPOS[1]'s token must sweep the expired REPOS[0] token.
  clock.advance(60 * MINUTE);
  await github.listWorkflows(REPOS[1]);
  const repoBContentsTokens = () =>
    server.tokenRequests.filter((t) => t.permissions?.contents === "read" && t.repositories?.[0] === "web").length;
  expect(repoBContentsTokens()).toBe(1);

  // When the expired REPOS[0] token's late 401 lands, it must no longer be in this.tokens and must not evict REPOS[1]'s fresh token.
  hold.release();
  expect(await stale).toMatchObject({ status: 401 });

  clock.advance(MINUTE);
  await github.listWorkflows(REPOS[1]);
  expect(repoBContentsTokens()).toBe(1);
});

test("expired listings are swept on insert", async () => {
  const { clock, opts } = standaloneClient(REPOS);
  const transport = new GitHubTransport(opts);
  const t0 = clock.now();
  await transport.listing("workflow-directory", REPOS[0], async () => []);
  expect(transport.listingLoadedAt("workflow-directory", REPOS[0])).toBe(t0);

  clock.advance(30_000);
  const t1 = clock.now();
  await transport.listing("workflow-directory", REPOS[1], async () => []);

  // At t0 + 60_000, REPOS[0] is expired while REPOS[1] is still valid; inserting a new listing sweeps REPOS[0].
  clock.advance(30_000);
  await transport.listing("refs", "example-org/fresh", async () => []);
  expect(transport.listingLoadedAt("workflow-directory", REPOS[0])).toBeUndefined();
  expect(transport.listingLoadedAt("workflow-directory", REPOS[1])).toBe(t1);
});

test("invalidateReads evicts repository listings while retaining immutable workflow blobs", async () => {
  const { server, github } = standaloneClient(REPOS);
  const wf = { name: "CI", path: ".github/workflows/ci.yml", content: "name: CI\non: workflow_dispatch\njobs: {}\n" };
  server.setWorkflows(REPOS[0], [wf]);
  server.setWorkflows(REPOS[1], [wf]);

  await github.listWorkflows(REPOS[0]);
  await github.listWorkflows(REPOS[1]);
  expect(server.blobRequests).toHaveLength(1); // same immutable blob SHA reused across both repositories

  // Scoped invalidation evicts only REPOS[0]'s listings and keeps REPOS[1] and cached workflow blobs.
  server.requests.length = 0;
  github.invalidateReads(REPOS[0].toUpperCase());
  await github.listWorkflows(REPOS[0]);
  expect(server.requests).toContain(`GET /repos/${REPOS[0]}/contents/.github/workflows`);
  expect(server.blobRequests).toHaveLength(0);

  server.requests.length = 0;
  await github.listWorkflows(REPOS[1]);
  expect(server.requests).toEqual([]);

  // Unscoped invalidation evicts remaining repository listings while still retaining immutable workflow blobs.
  github.invalidateReads();
  await github.listWorkflows(REPOS[1]);
  expect(server.requests).toContain(`GET /repos/${REPOS[1]}/contents/.github/workflows`);
  expect(server.blobRequests).toHaveLength(0);
});

test("a late 401 from an already-replaced token does not evict its replacement", async () => {
  const { clock, server, github } = standaloneClient([REPOS[0]]);
  const run1 = server.addRun({ repository: REPOS[0], workflow: "ci.yml", ref: "main", status: "completed", conclusion: "success", createdAt: 0 }).id;
  const run2 = server.addRun({ repository: REPOS[0], workflow: "ci.yml", ref: "main", status: "completed", conclusion: "success", createdAt: 0 }).id;

  const actionsReadTokens = () => server.tokenRequests.filter((t) => t.permissions?.actions === "read").length;
  await github.getRun(REPOS[0], run1);
  expect(actionsReadTokens()).toBe(1);

  // Revoke token 1 on the server and hold the resulting 401 in flight.
  server.revokeTokens({ actions: "read" });
  const hold = server.holdNext(`/repos/${REPOS[0]}/actions/runs/${run1}`);
  const stale = github.getRun(REPOS[0], run1).catch((err) => err);
  await hold.captured;

  // Enter the 5-minute refresh margin (still before expiry) so run2 mints and stores replacement token 2.
  clock.advance(56 * MINUTE);
  await github.getRun(REPOS[0], run2);
  expect(actionsReadTokens()).toBe(2);

  // Delivering the late 401 from token 1 must not evict token 2.
  hold.release();
  expect(await stale).toMatchObject({ status: 401 });

  await github.getRun(REPOS[0], run2);
  expect(actionsReadTokens()).toBe(2);
});

test("loadConfig validates GITHUB_API_URL scheme, host, and host.docker.internal exception", () => {
  const base = { OPERATOR_TOKEN: "op-token-0123456789abcdef", FAKE_GITHUB: "1" };
  expect(loadConfig(base).github.apiUrl).toBe("https://api.github.com");
  expect(loadConfig({ ...base, GITHUB_API_URL: "https://ghes.example.com/api/v3/" }).github.apiUrl).toBe("https://ghes.example.com/api/v3");
  for (const url of ["http://127.0.0.1:8080", "http://localhost:8080/", "http://[::1]:8080"]) {
    expect(loadConfig({ ...base, GITHUB_API_URL: url }).github.apiUrl).toBe(url.replace(/\/$/, ""));
  }
  expect(loadConfig({ ...base, COOKIE_SECURE: "false", GITHUB_API_URL: "http://host.docker.internal:8080" }).github.apiUrl).toBe("http://host.docker.internal:8080");

  for (const [env, label] of [
    [{ GITHUB_API_URL: "http://api.github.com" }, "cleartext remote"],
    [{ GITHUB_API_URL: "http://host.docker.internal:8080" }, "host.docker.internal with secure cookies"],
    [{ COOKIE_SECURE: "true", GITHUB_API_URL: "http://host.docker.internal:8080" }, "host.docker.internal with COOKIE_SECURE=true"],
    [{ COOKIE_SECURE: "false", GITHUB_API_URL: "http://10.0.0.1:8080" }, "cleartext private IP with COOKIE_SECURE=false"],
    [{ GITHUB_API_URL: "ftp://api.github.com" }, "non-HTTP scheme"],
    [{ GITHUB_API_URL: "not-a-url" }, "malformed URL"],
    [{ GITHUB_API_URL: "" }, "empty URL"],
  ] as const) {
    expect(() => loadConfig({ ...base, ...env }), label).toThrow(ConfigError);
  }
});

test("jobLog validates redirect targets against scheme, private networks, and github.com allowlist", async () => {
  const { opts } = standaloneClient([REPOS[0]]);
  const realFetch = globalThis.fetch;

  async function runRedirectCheck(apiUrl: string, location: string) {
    const externalCalls: Array<{ url: string; redirect: RequestRedirect | undefined }> = [];
    const client = new GitHubClient({ ...opts, apiUrl });
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.startsWith(apiUrl)) {
        const path = url.slice(apiUrl.length);
        if (path === "/app/installations?per_page=100") return Response.json([{ id: 1000 }]);
        if (path === "/app/installations/1000/access_tokens") return Response.json({ token: "ghs_test", expires_at: new Date(opts.now() + 3600_000).toISOString() }, { status: 201 });
        if (path === "/installation/repositories?per_page=100") return Response.json({ repositories: [{ id: 1, full_name: REPOS[0] }] });
        if (path === `/repos/${REPOS[0]}/actions/jobs/101/logs`) return new Response(null, { status: 302, headers: { Location: location } });
        if (path === "/logs/1") {
          externalCalls.push({ url, redirect: init?.redirect });
          return new Response("ok\n", { status: 200 });
        }
      }
      externalCalls.push({ url, redirect: init?.redirect });
      return new Response("ok\n", { status: 200 });
    }) as typeof fetch);
    try {
      const result = await client.jobLog(REPOS[0], 101);
      return { ok: true as const, result, externalCalls };
    } catch (err) {
      return { ok: false as const, err, externalCalls };
    } finally {
      fetchSpy.mockRestore();
      expect(globalThis.fetch).toBe(realFetch);
    }
  }

  for (const allowed of [
    "https://pipelines.actions.githubusercontent.com/logs/1",
    "https://productionresultssa0.blob.core.windows.net/logs/1",
    "https://api.github.com/logs/1",
  ]) {
    const out = await runRedirectCheck("https://api.github.com", allowed);
    expect(out.ok, allowed).toBe(true);
    expect(out.externalCalls).toEqual([{ url: allowed, redirect: "manual" }]);
  }

  for (const blocked of [
    "http://pipelines.actions.githubusercontent.com/logs/1",
    "https://evil.example/logs/1",
    "https://evil-githubusercontent.com/logs/1",
    "https://evil-blob.core.windows.net/logs/1",
    "https://127.0.0.1/logs/1",
    "https://169.254.169.254/latest/meta-data",
    "https://[::1]/logs/1",
    "https://[::ffff:127.0.0.1]/logs/1",
    "https://[::ffff:169.254.169.254]/latest/meta-data",
    "file:///etc/passwd",
  ]) {
    const out = await runRedirectCheck("https://api.github.com", blocked);
    expect(out.ok, blocked).toBe(false);
    if (!out.ok) expect(out.err).toBeInstanceOf(GitHubError);
    expect(out.externalCalls, blocked).toEqual([]);
  }

  const ghes = "https://ghes.example.com/api/v3";
  for (const allowed of [
    "https://storage.ghes.example.com/logs/1",
    "https://172.15.0.1/logs/1",
    "https://172.32.0.1/logs/1",
  ]) {
    const out = await runRedirectCheck(ghes, allowed);
    expect(out.ok, allowed).toBe(true);
    expect(out.externalCalls).toEqual([{ url: allowed, redirect: "manual" }]);
  }

  for (const blocked of [
    "http://storage.ghes.example.com/logs/1",
    "https://localhost/secret",
    "https://localhost./secret",
    "https://sub.localhost/secret",
    "https://127.0.0.1/secret",
    "https://127.1.2.3/secret",
    "https://10.0.0.1/secret",
    "https://169.254.169.254/latest/meta-data",
    "https://172.16.0.1/secret",
    "https://172.31.255.255/secret",
    "https://192.168.1.1/secret",
    "https://0.0.0.0/secret",
    "https://[::1]/secret",
    "https://[fe80::1]/secret",
    "https://[fc00::1]/secret",
    "https://[fd12:3456::1]/secret",
    "https://[::ffff:10.0.0.1]/secret",
    "https://[::ffff:192.168.1.1]/secret",
    "https://[::]/secret",
  ]) {
    const out = await runRedirectCheck(ghes, blocked);
    expect(out.ok, blocked).toBe(false);
    if (!out.ok) expect(out.err).toBeInstanceOf(GitHubError);
    expect(out.externalCalls, blocked).toEqual([]);
  }
});

test("orNotFound returns the fallback on a 404 GitHubError and rethrows every other error", async () => {
  expect(await orNotFound(Promise.resolve("ok"), "fallback")).toBe("ok");
  expect(await orNotFound(Promise.reject(new GitHubError("missing", 404)), "fallback")).toBe("fallback");
  await expect(orNotFound(Promise.reject(new GitHubError("server error", 500)), "fallback")).rejects.toMatchObject({ status: 500 });
  await expect(orNotFound(Promise.reject(new GitHubError("forbidden", 403)), "fallback")).rejects.toMatchObject({ status: 403 });
  await expect(orNotFound(Promise.reject(new Error("network down")), "fallback")).rejects.toThrow("network down");
});

test("normalizeBaseUrl validates HTTPS or loopback URLs, strips trailing slashes, and records named errors", () => {
  expect(normalizeBaseUrl("https://example.com/")).toBe("https://example.com");
  expect(normalizeBaseUrl("https://example.com/sub///")).toBe("https://example.com/sub");
  expect(normalizeBaseUrl("http://localhost:8080/")).toBe("http://localhost:8080");
  expect(normalizeBaseUrl("http://127.0.0.1:8080/base/")).toBe("http://127.0.0.1:8080/base");

  const errors: string[] = [];
  expect(normalizeBaseUrl("http://example.com", "PUBLIC_URL", errors)).toBeNull();
  expect(normalizeBaseUrl("not-a-url", "OIDC_ISSUER_URL", errors)).toBeNull();
  expect(normalizeBaseUrl(undefined, "COWTAIL_URL", errors)).toBeNull();
  expect(errors).toEqual([
    "PUBLIC_URL must be an https URL",
    "OIDC_ISSUER_URL must be an https URL",
    "COWTAIL_URL must be an https URL",
  ]);

  // OIDC issuer identifiers keep their configured trailing slash while PUBLIC_URL strips it.
  const oidcConfig = loadConfig({
    FAKE_GITHUB: "1",
    OPERATOR_TOKEN: "x".repeat(16),
    OIDC_ISSUER_URL: "https://sso.example.com/realm/",
    OIDC_CLIENT_ID: "pipeline",
    OIDC_CLIENT_SECRET: "secret",
    PUBLIC_URL: "https://pipeline.example.com/app/",
    OIDC_ALLOWED_GROUPS: "ops",
  });
  expect(oidcConfig.oidc?.issuer.href).toBe("https://sso.example.com/realm/");
  expect(oidcConfig.oidc?.publicUrl).toBe("https://pipeline.example.com/app");
});

test("slow onWrite and onLimit callbacks release the GitHub concurrency slot before awaiting", async () => {
  const other = "other-org/tools";
  const clock = new Clock("2026-11-02T12:00:00Z");
  const server = (fake = FakeGitHub.start([REPOS[0], other], clock.now));
  let writeGate: ReturnType<typeof deferredGate> | undefined;
  let limitGate: ReturnType<typeof deferredGate> | undefined;
  const github = new GitHubClient({
    apiUrl: server.url,
    appId: server.appId,
    privateKey: server.privateKeyPem,
    tagSigner: null,
    async onWrite() {
      if (!writeGate) return;
      writeGate.enter();
      await writeGate.resume;
    },
    async onLimit() {
      if (!limitGate) return;
      limitGate.enter();
      await limitGate.resume;
    },
    timeoutMs: 10_000,
    deadline: clock.deadline,
    now: clock.now,
    log: new Logger(() => {}, clock.now),
  });

  const heldRuns = Array.from({ length: 7 }, () =>
    server.addRun({ repository: other, workflow: "ci.yml", ref: "main", status: "completed", conclusion: "success", createdAt: 0 }).id,
  );
  const probeRun = server.addRun({ repository: other, workflow: "ci.yml", ref: "main", status: "completed", conclusion: "success", createdAt: 0 }).id;

  // Prime installation discovery and read tokens before saturating the 8-slot pool.
  await github.getRun(other, probeRun);

  async function withSevenSlotsHeld(run: () => Promise<void>) {
    const holds = heldRuns.map((id) => server.holdNext(`/repos/${other}/actions/runs/${id}`));
    const pending = heldRuns.map((id) => github.getRun(other, id));
    try {
      await within(Promise.all(holds.map((h) => h.captured)), "7 GET slots to fill");
      await run();
    } finally {
      for (const h of holds) h.release();
      await Promise.all(pending);
    }
  }

  // Case 1: slow onWrite must not hold a concurrency slot.
  await withSevenSlotsHeld(async () => {
    writeGate = deferredGate();
    const tagging = github.createTag(REPOS[0], "v1.0.0", server.head(REPOS[0]).sha, "release");
    let probe: Promise<unknown> | undefined;
    try {
      await within(writeGate.captured, "onWrite to enter");
      probe = github.getRun(other, probeRun);
      await within(probe, "probe GET to bypass held onWrite slot", 1_000);
    } finally {
      writeGate.release();
      writeGate = undefined;
      await Promise.allSettled([tagging, probe]);
    }
    expect(await tagging).toBe("created");
  });

  // Case 2: slow onLimit must not hold a concurrency slot.
  await withSevenSlotsHeld(async () => {
    limitGate = deferredGate();
    server.faults.dispatch.push({ kind: "status", status: 429, headers: { "retry-after": "60" }, body: { message: "API rate limit exceeded" } });
    const limited = github.dispatch({ repository: REPOS[0], workflow: "nightly.yml", ref: "main", inputs: {} });
    let probe: Promise<unknown> | undefined;
    try {
      await within(limitGate.captured, "onLimit to enter");
      probe = github.getRun(other, probeRun);
      await within(probe, "probe GET to bypass held onLimit slot", 1_000);
    } finally {
      limitGate.release();
      limitGate = undefined;
      await Promise.allSettled([limited, probe]);
    }
    expect((await limited).state).toBe("rate_limited");
  });
});

test("onWrite fires only on succeeded or ambiguous repository POSTs, never on 4xx refusals, rate limits, or POST /git/tags", async () => {
  const clock = new Clock("2026-11-02T12:00:00Z");
  const server = (fake = FakeGitHub.start([REPOS[0]], clock.now));
  const writes: string[] = [];
  const github = new GitHubClient({
    apiUrl: server.url,
    appId: server.appId,
    privateKey: server.privateKeyPem,
    tagSigner: null,
    async onWrite(repository) {
      writes.push(repository);
    },
    async onLimit() {},
    timeoutMs: 2_000,
    deadline: clock.deadline,
    now: clock.now,
    log: new Logger(() => {}, clock.now),
  });

  // createTag POSTs /git/tags then /git/refs; only /git/refs publishes a ref and triggers onWrite once.
  expect(await github.createTag(REPOS[0], "v1.0.0", server.head(REPOS[0]).sha, "release")).toBe("created");
  expect(writes).toEqual([REPOS[0]]);

  // Definite 4xx refusals and rate limits do not trigger onWrite.
  writes.length = 0;
  server.faults.dispatch.push({ kind: "status", status: 422, body: { message: "Workflow does not have workflow_dispatch" } });
  expect((await github.dispatch({ repository: REPOS[0], workflow: "nightly.yml", ref: "main", inputs: {} })).state).toBe("rejected");
  expect((await github.dispatch({ repository: REPOS[0], workflow: "missing.yml", ref: "main", inputs: {} })).state).toBe("rejected");
  server.faults.dispatch.push({ kind: "status", status: 429, headers: { "retry-after": "60" }, body: { message: "API rate limit exceeded" } });
  expect((await github.dispatch({ repository: REPOS[0], workflow: "nightly.yml", ref: "main", inputs: {} })).state).toBe("rate_limited");
  expect(writes).toEqual([]);

  // Succeeded POST triggers onWrite.
  clock.advance(61_000);
  expect((await github.dispatch({ repository: REPOS[0], workflow: "nightly.yml", ref: "main", inputs: {} })).state).toBe("accepted");
  expect(writes).toEqual([REPOS[0]]);

  // Ambiguous 5xx triggers onWrite.
  writes.length = 0;
  server.faults.dispatch.push({ kind: "create-then-status", status: 502 });
  expect((await github.dispatch({ repository: REPOS[0], workflow: "nightly.yml", ref: "main", inputs: {} })).state).toBe("unknown");
  expect(writes).toEqual([REPOS[0]]);

  // Ambiguous network/timeout failure triggers onWrite.
  writes.length = 0;
  server.faults.dispatch.push({ kind: "hang" });
  const hanging = github.dispatch({ repository: REPOS[0], workflow: "nightly.yml", ref: "main", inputs: {} });
  await server.waitForHang();
  clock.advance(2_000);
  expect((await hanging).state).toBe("unknown");
  expect(writes).toEqual([REPOS[0]]);
});

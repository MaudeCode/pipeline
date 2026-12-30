import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { Logger } from "../src/log";
import { createMcp } from "../src/mcp";
import { MINUTE, OPERATOR_TOKEN, REPOS, harness, TEST_ORIGIN, type Harness } from "./harness";
import { DEPLOY_STAGING, PROMOTE_PRODUCTION, REBUILD_RELEASE, TESTFLIGHT_PUBLIC } from "../src/fake-github";

let h: Harness;
const clients: Client[] = [];
afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.close()));
  await h?.cleanup();
});

const MCP = `${TEST_ORIGIN}/mcp`;
const FIELDS = { name: "Nightly", repository: REPOS[0], workflow: "nightly.yml", ref: "main", cron: "0 3 * * *", timezone: "UTC" };
const bearer = (secret: string) => ({ authorization: `Bearer ${secret}` });

/** Every tool and the hint it must carry. */
const TOOLS: Record<string, "read" | "destructive" | undefined> = {
  get_relay_health: "read",
  replay_webhook: undefined,
  list_repositories: "read",
  list_workflows: "read",
  list_refs: "read",
  preview_cron: "read",
  list_schedules: "read",
  get_schedule: "read",
  create_schedule: undefined,
  update_schedule: undefined,
  pause_schedule: undefined,
  resume_schedule: undefined,
  trigger_schedule: undefined,
  delete_schedule: "destructive",
  list_occurrences: "read",
  reconcile_attempt: undefined,
  resolve_attempt: undefined,
  list_runs: "read",
  get_run: "read",
  rerun_run: undefined,
  cancel_run: "destructive",
  get_job_log: "read",
  preview_release_notes: "read",
  edit_release_notes: undefined,
  release_note_history: "read",
  list_flag_repositories: "read",
  list_feature_flags: "read",
  get_feature_flag: "read",
  decide_feature_flag: undefined,
  preview_flag_import: "read",
  import_feature_flags: "destructive",
  get_release: "read",
  get_build_history: "read",
  cut_release: undefined,
  rebuild_release: undefined,
  make_release_public: undefined,
  deploy_staging: undefined,
  promote_release: undefined,
  list_release_repositories: "read",
  add_release_repository: undefined,
};

const issue = (permissions: object = {}, repositories: string[] | null = null, name = "agent") =>
  h.issueToken({ name, permissions, repositories });

/** An SDK client on the current protocol, which has no `initialize` handshake. */
async function connect(secret: string) {
  const client = new Client({ name: "test", version: "1" }, { versionNegotiation: { mode: { pin: "2026-07-28" } } });
  clients.push(client);
  await client.connect(new StreamableHTTPClientTransport(new URL(MCP), { fetch: (url, init) => h.app.fetch(new Request(url, init)), requestInit: { headers: bearer(secret) } }));
  expect(client.getNegotiatedProtocolVersion()).toBe("2026-07-28");
  return client;
}

async function tool(client: Client, name: string, args: Record<string, unknown> = {}) {
  const result = await client.callTool({ name, arguments: args });
  const [content] = result.content as { type: "text"; text: string }[];
  return { isError: result.isError === true, text: content!.text, json: () => JSON.parse(content!.text) };
}

const post = (headers: Record<string, string>, body: unknown = { jsonrpc: "2.0", id: 1, method: "tools/list" }) =>
  h.app.fetch(new Request(MCP, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers }, body: JSON.stringify(body) }));

/** One message of the legacy flow, read from the event stream that flow answers on. */
async function legacy(secret: string, message: object) {
  const res = await post(bearer(secret), { jsonrpc: "2.0", ...message });
  const text = await res.text();
  const data = text.match(/^data: (.*)$/m)?.[1];
  return { status: res.status, message: data ? JSON.parse(data) : null };
}

const INITIALIZE = { method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1" } } };

test("startup refuses a tool outside the token routes", () => {
  const log = new Logger(() => {});
  expect(() => createMcp(async () => new Response(), "test", log, new Set())).toThrow(/MCP tool .+ uses .+, which API tokens cannot reach/);
});

describe("the current protocol", () => {
  test("a tool rejects undeclared arguments instead of silently ignoring them", async () => {
    h = await harness();
    const client = await connect(OPERATOR_TOKEN);
    const result = await tool(client, "list_schedules", { typo: true });
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/additional propert|typo/i);
  });

  test("repository discovery reports a GitHub failure alongside the empty list", async () => {
    h = await harness();
    h.fake.faults.token.push({ kind: "status", status: 500 });
    const result = await tool(await connect(OPERATOR_TOKEN), "list_repositories");
    expect(result.isError).toBe(false);
    expect(result.json()).toEqual({ repositories: [], repositoriesError: "Could not load repositories from GitHub" });
  });

  test("get_job_log reports an unfinished job as a tool error", async () => {
    h = await harness();
    const repository = REPOS[0];
    const run = h.fake.addRun({ repository, workflow: "ci.yml", ref: "main", status: "in_progress", conclusion: null, createdAt: h.clock.now() });
    const result = await tool(await connect(OPERATOR_TOKEN), "get_job_log", { repository, id: run.id * 10 + 1 });
    expect(result.isError).toBe(true);
    expect(result.json().error).toBe("The log is available once the job completes");
  });

  test("get_job_log reports busy downloads as a retryable tool error", async () => {
    h = await harness({ env: { DISPATCH_TIMEOUT_SECONDS: "10" } });
    const repository = REPOS[0];
    const client = await connect(OPERATOR_TOKEN);
    const { id } = h.fake.addRun({ repository, workflow: "ci.yml", ref: "main", status: "completed", conclusion: "success", createdAt: h.clock.now() });
    const job = id * 10 + 1;
    const holds = [];
    const downloads = [];
    try {
      for (let i = 0; i < 4; i++) {
        const hold = h.fake.holdNext(`/_logs/${job}`);
        holds.push(hold);
        downloads.push(h.call("GET", `/api/jobs/${job}/log?repository=${repository}`));
        await hold.captured;
      }
      const result = await tool(client, "get_job_log", { repository, id: job });
      expect(result.isError).toBe(true);
      expect(result.json().error).toBe("Other logs are loading. Try again in a moment.");
    } finally {
      for (const hold of holds) hold.release();
      await Promise.all(downloads);
    }
  });

  test("a token with create lists the tools, finds what it needs, and creates a schedule it then owns", async () => {
    h = await harness();
    h.fake.setWorkflows(REPOS[0], [{ name: "Nightly", path: ".github/workflows/nightly.yml", content: "name: Nightly\non: workflow_dispatch\njobs: {}\n" }]);
    const { secret } = await issue({ create: true });
    const client = await connect(secret);

    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(Object.keys(TOOLS).sort());
    for (const t of tools) {
      expect(t.annotations?.readOnlyHint === true).toBe(TOOLS[t.name] === "read");
      expect(t.annotations?.destructiveHint === true).toBe(TOOLS[t.name] === "destructive");
    }
    expect(client.getInstructions()).toContain("list_repositories");

    expect((await tool(client, "list_repositories")).json()).toEqual({ repositories: REPOS });
    expect((await tool(client, "list_workflows", { repository: REPOS[0] })).json().workflows.map((w: { value: string }) => w.value)).toContain("nightly.yml");
    expect((await tool(client, "list_refs", { repository: REPOS[0] })).json().branches).toContain("main");
    expect((await tool(client, "preview_cron", { cron: FIELDS.cron, timezone: "UTC" })).json().next).toHaveLength(3);

    const created = await tool(client, "create_schedule", { ...FIELDS, inputs: { suite: "full" } });
    expect(created.isError).toBe(false);
    const [schedule] = (await h.call("GET", "/api/schedules")).body.schedules;
    expect(schedule).toMatchObject({ name: "Nightly", inputs: { suite: "full" }, createdByToken: { name: "agent", revoked: false } });
    expect(created.json().schedule.id).toBe(schedule.id);
  });

  test("the tools reach their routes: a token with everything edits, pauses, resumes, triggers, reads and deletes a schedule", async () => {
    h = await harness();
    const { secret } = await issue({ read: "all", create: true, edit: "all", pause: "all", trigger: "all", delete: "all" });
    const client = await connect(secret);
    const { id } = (await tool(client, "create_schedule", FIELDS)).json().schedule;

    expect((await tool(client, "update_schedule", { id, ...FIELDS, name: "Edited" })).json().schedule.name).toBe("Edited");
    expect((await tool(client, "pause_schedule", { id })).json().schedule.enabled).toBe(false);
    expect((await tool(client, "resume_schedule", { id })).json().schedule.enabled).toBe(true);
    expect((await tool(client, "trigger_schedule", { id })).json().occurrence.latestAttempt.dispatch.state).toBe("accepted");
    expect((await tool(client, "list_schedules")).json().schedules.map((s: { id: number }) => s.id)).toEqual([id]);
    expect((await tool(client, "get_schedule", { id })).json().occurrences).toHaveLength(1);
    expect((await tool(client, "list_occurrences", { scheduleId: id, limit: 1 })).json().occurrences).toHaveLength(1);
    expect((await tool(client, "list_occurrences", { scheduleId: id + 1 })).json().occurrences).toEqual([]);
    expect((await tool(client, "delete_schedule", { id })).isError).toBe(false);
    expect((await h.call("GET", `/api/schedules/${id}`)).status).toBe(404);
  });

  test("the run tools follow a run from the list to its job's log", async () => {
    h = await harness();
    const run = h.fake.addRun({ repository: REPOS[0], workflow: "release.yml", event: "push", ref: "v1.0.0", status: "completed", conclusion: "success", createdAt: h.clock.t });
    h.fake.jobLogs.set(run.id * 10 + 1, "released\n");
    const client = await connect((await issue({ runs: true })).secret);
    expect((await tool(client, "list_runs", { repository: REPOS[0], branch: "v1.0.0", event: "push" })).json().runs.map((r: { id: number }) => r.id)).toEqual([run.id]);
    const [job] = (await tool(client, "get_run", { id: run.id, repository: REPOS[0] })).json().jobs;
    expect((await tool(client, "get_job_log", { id: job.id, repository: REPOS[0] })).text).toBe("released\n");
  });

  test("rerun_run and cancel_run enforce manageRuns, document warnings, and act on runs in scope", async () => {
    h = await harness();
    const failed = h.fake.addRun({ repository: REPOS[0], workflow: "ci.yml", event: "push", ref: "main", status: "completed", conclusion: "failure", createdAt: h.clock.t });
    const outside = h.fake.addRun({ repository: REPOS[1], workflow: "ci.yml", event: "push", ref: "main", status: "in_progress", conclusion: null, createdAt: h.clock.t });

    const reader = await connect((await issue({ runs: true, release: true }, [REPOS[0]], "reader")).secret);
    const manager = await connect((await issue({ manageRuns: true }, [REPOS[0]], "manager")).secret);

    const listed = await manager.listTools();
    const rerunTool = listed.tools.find((t) => t.name === "rerun_run")!;
    const cancelTool = listed.tools.find((t) => t.name === "cancel_run")!;
    expect(rerunTool.description).toContain("original commit");
    expect(rerunTool.description).toContain("deployment");
    expect(rerunTool.description).toContain("manageRuns");
    expect(rerunTool.description).toContain("get_run");
    expect(cancelTool.description).toContain("not undone");
    expect(cancelTool.description).toContain("manageRuns");
    expect(cancelTool.description).toContain("get_run");
    expect(manager.getInstructions()).toContain("rerun_run");
    expect(manager.getInstructions()).toContain("cancel_run");

    // Token with runs + release (no manageRuns) is refused with manageRuns named.
    const deniedRerun = await tool(reader, "rerun_run", { id: failed.id, repository: REPOS[0], failedOnly: true });
    expect([deniedRerun.isError, deniedRerun.json().error]).toEqual([true, "This token needs the manageRuns permission"]);
    const deniedCancel = await tool(reader, "cancel_run", { id: failed.id, repository: REPOS[0] });
    expect([deniedCancel.isError, deniedCancel.json().error]).toEqual([true, "This token needs the manageRuns permission"]);

    // Token with manageRuns cannot touch repositories outside its list.
    const outsideCancel = await tool(manager, "cancel_run", { id: outside.id, repository: REPOS[1] });
    expect(outsideCancel.isError).toBe(true);
    expect(outsideCancel.json().error).toContain("not installed");

    // Token with manageRuns re-runs failed jobs, then cancels the newly queued run.
    const rerun = await tool(manager, "rerun_run", { id: failed.id, repository: REPOS[0], failedOnly: true });
    expect([rerun.isError, rerun.json()]).toEqual([false, { repository: REPOS[0], runId: failed.id, failedOnly: true }]);
    expect((await tool(reader, "get_run", { id: failed.id, repository: REPOS[0] })).json().run).toMatchObject({
      status: "queued",
      attempt: 2,
      can: { rerun: false, rerunFailed: false, cancel: true },
    });
    const cancelled = await tool(manager, "cancel_run", { id: failed.id, repository: REPOS[0] });
    expect([cancelled.isError, cancelled.json()]).toEqual([false, { repository: REPOS[0], runId: failed.id }]);
    expect((await tool(reader, "get_run", { id: failed.id, repository: REPOS[0] })).json().run).toMatchObject({
      status: "completed",
      conclusion: "cancelled",
      can: { rerun: true, rerunFailed: true, cancel: false },
    });
  });

  test("feature flag tools enforce the operator's repository grant and reject self-approved release writes", async () => {
    h = await harness({ demo: true });
    const repository = "example-org/mobile";
    const release = await connect((await issue({ release: true }, [repository])).secret);
    const input = { repository, featureId: "offline" };
    const write = { ...input, expectedRevision: 1, action: "hold", reason: "Keep private", requestId: crypto.randomUUID() };
    expect((await tool(release, "list_feature_flags", { repository })).json().revision).toBe(1);
    expect((await tool(release, "decide_feature_flag", write)).json().error).toContain("flagOwner");
    const granted = await h.call("POST", "/api/tokens", { name: "owner", permissions: { flagOwner: true }, repositories: [repository] });
    const owner = await connect(granted.body.secret);
    expect((await tool(owner, "decide_feature_flag", { ...write, repository: REPOS[0] })).json().error).toContain("not installed");
    expect((await tool(owner, "decide_feature_flag", write)).json().revision).toBe(2);
    expect((await tool(release, "get_feature_flag", input)).json().flag.hold).toBe(write.reason);
    const lift = { ...write, action: "release_hold", expectedRevision: 2, requestId: crypto.randomUUID() };
    expect((await tool(release, "decide_feature_flag", lift)).json().error).toContain("flagOwner");
    expect((await tool(release, "decide_feature_flag", { ...lift, action: "public" })).json().error).toContain("flagOwner");
  });

  test("an agent imports a repository's flags and ships one without reading revisions, within its grant", async () => {
    h = await harness({ demo: true });
    const repository = "example-org/web";
    const grant = async (permissions: object) =>
      connect((await issue(permissions, [repository], crypto.randomUUID())).secret);
    const owner = await grant({ flagOwner: true });
    const reader = await grant({ release: true });
    expect((await tool(owner, "list_flag_repositories")).json()).toEqual({ repositories: [] });
    expect((await tool(reader, "preview_flag_import", { repository })).json().error).toContain("flagOwner");
    const { sha, changes } = (await tool(owner, "preview_flag_import", { repository })).json();
    expect(changes).toEqual([{ id: "checkout", name: "One-page checkout", change: "added" }]);
    expect((await tool(reader, "import_feature_flags", { repository, sha })).json().error).toContain("flagOwner");
    expect((await tool(owner, "import_feature_flags", { repository, sha })).json().revision).toBe(1);
    const ship = { repository, featureId: "checkout", action: "public", requestId: "ship" };
    expect((await tool(owner, "decide_feature_flag", ship)).json().revision).toBe(2);
    expect((await tool(owner, "decide_feature_flag", ship)).json().revision).toBe(2); // Its answer was lost, so it asks again.
    expect((await tool(reader, "list_feature_flags", { repository })).json()).toMatchObject({ flags: [{ state: "public" }], builds: { distribution: ["checkout"] } });
    expect((await tool(reader, "list_flag_repositories")).json()).toEqual({ repositories: [repository] });
  });

  test("build preflight reaches scoped MCP callers and prevents an unverified cut", async () => {
    h = await harness({ demo: true });
    const repository = "example-org/mobile";
    const client = await connect((await issue({ release: true }, [repository])).secret);
    const { head, build } = (await tool(client, "get_release", { repository })).json();
    expect(build).toMatchObject({ revision: 1, blocked: expect.arrayContaining([expect.stringContaining("trusted distribution workflow")]) });
    const result = await tool(client, "cut_release", { repository, sha: head.sha, tag: "v0.9.0" });
    expect(result.isError).toBe(true);
    expect(result.json().build).toEqual(build);
    expect((await tool(client, "get_release", { repository: REPOS[0] })).isError).toBe(true);
  });

  test("scoped MCP build links open the exact archive without exposing another repository", async () => {
    h = await harness({ demo: true });
    const repository = "example-org/mobile";
    const client = await connect((await issue({ release: true }, [repository])).secret);
    const { history } = (await tool(client, "get_release", { repository })).json();
    expect(history?.channels[0].build).toMatchObject({ version: "0.8.1", number: "43" });
    const build = history.channels[0].build.key;
    const detail = (await tool(client, "get_build_history", { repository, build })).json().detail;
    expect(detail).toMatchObject({ apple: { internalActive: true, publicActive: false },
      archive: { snapshot: { number: "43", approvedNotes: "Offline reading improvements" }, receipt: { included: ["offline"] } } });
    expect((await tool(client, "get_build_history", { repository: REPOS[0], build })).isError).toBe(true);
  });

  test("the release tools cut a release from the head get_release returns, then follow its runs", async () => {
    h = await harness();
    h.fake.setRefs(REPOS[0], { defaultBranch: "main", branches: ["main"], tags: ["v1.0.0"] });
    h.fake.commit(REPOS[0], "Change");
    const client = await connect((await issue({ release: true })).secret);
    const { head, next } = (await tool(client, "get_release", { repository: REPOS[0] })).json();
    expect((await tool(client, "cut_release", { repository: REPOS[0], tag: next.minor, sha: head.sha })).json().release.tag).toBe("v1.1.0");
    expect((await tool(client, "get_release", { repository: REPOS[0] })).json().runs.map((r: { branch: string }) => r.branch)).toEqual(["v1.1.0"]);
  });

  test("rebuild_release uses the advertised stable version even after a newer candidate", async () => {
    h = await harness();
    const repository = REPOS[0];
    h.fake.setRefs(repository, { defaultBranch: "main", branches: ["main"], tags: ["v1.0.0", "v1.1.0-rc.1"] });
    h.fake.setWorkflows(repository, [REBUILD_RELEASE]);
    const sha = h.fake.commit(repository, "Fix startup");
    const client = await connect((await issue({ release: true })).secret);
    expect(client.getInstructions()).toContain("rebuild_release");
    const { rebuild } = (await tool(client, "get_release", { repository })).json();
    expect(rebuild).toMatchObject({ tag: "v1.0.0", available: true });
    const result = await tool(client, "rebuild_release", { repository, tag: rebuild.tag, sha });
    expect(result.json().release.sha).toBe(sha);
  });

  test("make_release_public starts the TestFlight Public workflow for a version get_release shows, and get_release follows it", async () => {
    h = await harness();
    h.fake.setRefs(REPOS[0], { defaultBranch: "main", branches: ["main"], tags: ["v1.0.0"] });
    h.fake.setWorkflows(REPOS[0], [TESTFLIGHT_PUBLIC]);
    const client = await connect((await issue({ release: true })).secret);
    await tool(client, "add_release_repository", { repository: REPOS[0] });
    const { latest, public: promotion } = (await tool(client, "get_release", { repository: REPOS[0] })).json();
    expect(promotion).toEqual({ workflow: "testflight-public.yml", runs: [] });
    expect((await tool(client, "make_release_public", { repository: REPOS[0], tag: latest.tag })).json().promotion.tag).toBe("v1.0.0");
    expect((await tool(client, "get_release", { repository: REPOS[0] })).json().public.runs).toMatchObject([{ tag: "v1.0.0", state: "queued" }]);
  });

  test("deploy_staging and promote_release take the head to staging and what staging runs to production, as get_release shows", async () => {
    h = await harness();
    h.fake.setWorkflows(REPOS[0], [DEPLOY_STAGING, PROMOTE_PRODUCTION]);
    const client = await connect((await issue({ release: true })).secret);
    const deployment = async () => (await tool(client, "get_release", { repository: REPOS[0] })).json().deployment;
    expect(await deployment()).toMatchObject({ staging: { deployedSha: null }, canPromote: false });
    const { sha, run } = (await tool(client, "deploy_staging", { repository: REPOS[0] })).json().deployment;
    h.fake.completeRun(run.id);
    h.fake.ranCi(REPOS[0], sha);
    expect(await deployment()).toMatchObject({ staging: { deployedSha: sha }, canPromote: true });
    expect((await tool(client, "promote_release", { repository: REPOS[0] })).json().deployment).toMatchObject({ environment: "production", sha });
    expect(await deployment()).toMatchObject({ production: { latestRun: { title: `Promote Production ${sha}`, active: true } }, canPromote: false });
  });

  test("the release list tools put a repository on the Releases page with its automatic patch days", async () => {
    h = await harness();
    h.fake.setRefs(REPOS[0], { defaultBranch: "main", branches: ["main"], tags: ["v1.0.0"] });
    const client = await connect((await issue({ release: true })).secret);
    expect((await tool(client, "add_release_repository", { repository: REPOS[0], patchAfterDays: 80 })).json().repositories).toEqual([REPOS[0]]);
    expect((await tool(client, "list_release_repositories")).json().repositories).toEqual([REPOS[0]]);
    expect((await tool(client, "get_release", { repository: REPOS[0] })).json().patch.afterDays).toBe(80);
  });

  test("the operator token works through the same path", async () => {
    h = await harness();
    const client = await connect(OPERATOR_TOKEN);
    expect((await tool(client, "create_schedule", FIELDS)).isError).toBe(false);
    expect((await h.call("GET", "/api/schedules")).body.schedules[0].createdByToken).toBeNull();
  });
});

describe("the legacy protocol", () => {
  test("initialize, initialized, tools/list and tools/call work with no session", async () => {
    h = await harness();
    const { secret } = await issue({ read: "all" });
    const schedule = await h.createSchedule();

    const init = await post(bearer(secret), { jsonrpc: "2.0", id: 1, ...INITIALIZE });
    expect(init.headers.get("mcp-session-id")).toBeNull();
    const initialized = (await init.text()).match(/^data: (.*)$/m)![1]!;
    expect(JSON.parse(initialized).result.serverInfo.name).toBe("pipeline");

    const notified = await post(bearer(secret), { jsonrpc: "2.0", method: "notifications/initialized" });
    expect(notified.status).toBe(202);

    const listed = await legacy(secret, { id: 2, method: "tools/list" });
    expect(listed.message.result.tools.map((t: { name: string }) => t.name).sort()).toEqual(Object.keys(TOOLS).sort());

    const called = await legacy(secret, { id: 3, method: "tools/call", params: { name: "list_schedules", arguments: {} } });
    expect(called.message.result.isError).toBeUndefined();
    expect(JSON.parse(called.message.result.content[0].text).schedules[0].id).toBe(schedule.id);
  });
});

describe("the endpoint", () => {
  test("no credential, a wrong or revoked token, or only a session cookie gets 401 with a Bearer challenge", async () => {
    h = await harness();
    const revoked = await issue();
    expect((await h.call("DELETE", `/api/tokens/${revoked.id}`)).status).toBe(204);
    const { cookie } = await h.signIn();

    const refused: Record<string, string>[] = [{}, bearer(`gsch_${"x".repeat(43)}`), bearer(revoked.secret), { cookie }];
    for (const headers of refused) {
      const res = await post(headers);
      expect(res.status).toBe(401);
      expect(res.headers.get("www-authenticate")).toBe("Bearer");
    }
  });

  test("a request with an Origin header gets 403, and GET and DELETE get 405", async () => {
    h = await harness();
    const { secret } = await issue();
    expect((await post({ ...bearer(secret), origin: "https://example.com" })).status).toBe(403);
    for (const method of ["GET", "DELETE"]) {
      expect((await h.app.fetch(new Request(MCP, { method, headers: bearer(secret) }))).status).toBe(405);
    }
  });

  test("one log line per POST /mcp, whatever the tool calls, and no token in the logs", async () => {
    h = await harness();
    const { secret } = await issue({ create: true, read: "all" });
    const client = await connect(secret);
    h.logs.length = 0;

    await tool(client, "create_schedule", FIELDS);
    await tool(client, "list_schedules");
    await legacy(secret, { id: 1, method: "tools/list" });

    const lines = h.logs.map((l) => JSON.parse(l));
    expect(lines.map((l) => [l.msg, l.method, l.path, l.status])).toEqual(Array(3).fill(["request", "POST", "/mcp", 200]));
    expect(h.logs.join("\n")).not.toContain(secret);
  });
});

describe("permissions", () => {
  test("a refusal reaches the agent as a tool error carrying the API's message", async () => {
    h = await harness();
    const { secret } = await issue({ read: "own", create: true }, [REPOS[1]]);
    const client = await connect(secret);
    const schedule = await h.createSchedule();

    const denied = await tool(client, "delete_schedule", { id: schedule.id });
    expect(denied.isError).toBe(true);
    expect(denied.json().error).toBe("This token needs the delete permission");
    expect((await h.call("GET", `/api/schedules/${schedule.id}`)).status).toBe(200);

    const hidden = await tool(client, "get_schedule", { id: schedule.id });
    expect(hidden.isError).toBe(true);
    expect(hidden.json().error).toBe("Schedule not found");

    const outside = await tool(client, "create_schedule", FIELDS);
    expect(outside.isError).toBe(true);
    expect(outside.json().fields.repository).toBe("Choose a repository the GitHub App is installed on");

    const cron = await tool(client, "create_schedule", { ...FIELDS, repository: REPOS[1], cron: "not a cron" });
    expect(cron.isError).toBe(true);
    expect(cron.json().fields.cron).toStartWith("Invalid five-field cron expression");
  });

  test("changing a token's permissions changes its next call, with no reconnect", async () => {
    h = await harness();
    const { id, secret } = await issue();
    const client = await connect(secret);
    expect((await tool(client, "list_schedules")).isError).toBe(true);

    const res = await h.call("PUT", `/api/tokens/${id}`, { name: "agent", permissions: { read: "all" }, repositories: null });
    expect(res.status).toBe(200);
    expect((await tool(client, "list_schedules")).isError).toBe(false);
  });

  test("a token with attempts reconciles and resolves an unknown attempt as the API does", async () => {
    h = await harness();
    const { secret } = await issue({ read: "all", attempts: "all" });
    const client = await connect(secret);
    const schedule = await h.createSchedule();
    h.fake.faults.dispatch.push({ kind: "status", status: 500 });
    const triggered = await h.call("POST", `/api/schedules/${schedule.id}/trigger`);
    const attemptId = triggered.body.occurrence.latestAttempt.id;
    h.clock.advance(MINUTE);

    const reconciled = await tool(client, "reconcile_attempt", { id: attemptId });
    expect(reconciled.json().occurrence.latestAttempt.dispatch.state).toBe("unknown");

    const incomplete = await tool(client, "resolve_attempt", { id: attemptId, outcome: "dispatched" });
    expect(incomplete.isError).toBe(true);
    expect(incomplete.json().error).toStartWith("Send ");

    const resolved = await tool(client, "resolve_attempt", { id: attemptId, outcome: "not_dispatched" });
    expect(resolved.json().occurrence.latestAttempt.dispatch.state).toBe("abandoned");

    const again = await tool(client, "resolve_attempt", { id: attemptId, outcome: "not_dispatched" });
    expect(again.isError).toBe(true);
    expect(again.json().error).toBe("Only unknown attempts can be resolved");
  });
});

describe("live updates", () => {
  // The legacy flow answers on a stream that starts before its tool runs, so the two eras reach the change differently.
  const eras: [string, (secret: string, args: object) => Promise<unknown>][] = [
    ["current", async (secret, args) => tool(await connect(secret), "create_schedule", { ...args })],
    ["legacy", (secret, args) => legacy(secret, { id: 1, method: "tools/call", params: { name: "create_schedule", arguments: args } })],
  ];

  for (const [era, create] of eras) {
    test(`an open event stream hears about a schedule created by a ${era} client`, async () => {
      h = await harness();
      const { secret } = await issue({ read: "all", create: true });
      // A token's first use writes lastUsedAt, which is a change of its own. Get that out of the way.
      await h.call("GET", "/api/meta", undefined, bearer(secret));
      await h.tick();
      const events = await h.openEvents({ scoped: false, token: secret });

      await create(secret, FIELDS);

      expect((await events.next("a change event from MCP"))?.event).toBe("change");
    });
  }
});

test("Relay health and replay share repository authorization and only queue the observed failure once", async () => {
  h = await harness({ demo: true });
  const repository = "example-org/web";
  const health = "/api/relay?repository=" + repository;
  const initial = await h.call("GET", health);
  expect(initial.status).toBe(200);
  expect(initial.body).toMatchObject({ state: "degraded", queue: { failed: 1 } });
  const { deliveryId, generation } = initial.body.queue.failures[0];
  const write = { repository, deliveryId, generation };
  const denied = await issue({ runs: true, release: true });
  expect((await h.call("POST", "/api/relay/replay", write, bearer(denied.secret))).status).toBe(403);
  const granted = await issue({ relay: true }, [repository], "responder");
  const client = await connect(granted.secret);
  const other = "example-org/api";
  expect((await tool(client, "get_relay_health", { repository: other })).isError).toBe(true);
  expect((await tool(client, "replay_webhook", { ...write, repository: other })).isError).toBe(true);
  const read = await tool(client, "get_relay_health", { repository });
  expect(read.json().queue.failures).toEqual(initial.body.queue.failures);
  expect(read.text).not.toContain((await h.app.store.getWebhook())!.secret);
  expect((await tool(client, "replay_webhook", write)).json()).toEqual({ result: "queued" });
  await h.restart();
  expect((await h.call("POST", "/api/relay/replay", write)).status).toBe(409);
  expect(await h.sql("SELECT actor, result FROM relay_replays ORDER BY result")).toEqual([
    { actor: "token:" + granted.id, result: "queued" }, { actor: "operator:bearer", result: "stale" },
  ]);
  expect((await h.call("GET", health)).body.queue.failed).toBe(0);
});

test("MCP tool calls authenticate the token once while enforcing permissions and limits", async () => {
  h = await harness();
  const { secret } = await h.issueToken({
    name: "scoped",
    permissions: { read: "own", create: true },
    repositories: [REPOS[0]],
    limits: { maxSchedules: 1 },
  });
  const client = await connect(secret);
  const lookups = spyOn(h.app.store, "tokenByHash");

  const created = await tool(client, "create_schedule", FIELDS);
  expect(created.isError).toBe(false);
  expect(lookups).toHaveBeenCalledTimes(1);

  lookups.mockClear();
  const overLimit = await tool(client, "create_schedule", { ...FIELDS, name: "Second" });
  expect(overLimit.isError).toBe(true);
  expect(overLimit.json().error).toMatch(/at most 1 schedule/i);
  expect(lookups).toHaveBeenCalledTimes(1);

  lookups.mockClear();
  const denied = await tool(client, "delete_schedule", { id: created.json().schedule.id });
  expect(denied.isError).toBe(true);
  expect(denied.json().error).toMatch(/delete permission/i);
  expect(lookups).toHaveBeenCalledTimes(1);

  lookups.mockClear();
  const listed = await tool(client, "list_schedules");
  expect(listed.isError).toBe(false);
  expect(listed.json().schedules).toHaveLength(1);
  expect(lookups).toHaveBeenCalledTimes(1);
});

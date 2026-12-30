import { afterEach, expect, test } from "bun:test";
import { seedDemo } from "../src/demo";
import { MINUTE, REPOS, deliver, harness, requestsDuring, type Harness } from "./harness";

let h: Harness;
afterEach(() => h?.cleanup());

const runs = (query = "", headers?: Record<string, string>) => h.call("GET", `/api/runs?repository=${REPOS[0]}${query}`, undefined, headers);

test("the demo run can recover after an outage but an upstream refusal forbids reuse", async () => {
  h = await harness({ demo: true });
  const run = h.fake.runs.find(r => r.ref === "retry-demo")!;
  const read = () => h.call("GET", `/api/runs/${run.id}?repository=${run.repository}`);
  expect((await read()).status).toBe(200);
  const failed = await read();
  expect(failed.status).toBe(502);
  expect(failed.body.error).toContain("Run temporarily unavailable");
  expect((await read()).status).toBe(200);
  run.reads = [{ kind: "status", status: 403, body: { message: "Access denied" } }];
  expect((await read()).body.retryable).toBe(false);
});

test("a cold runs list and detail share one read-only token per installation", async () => {
  h = await harness({ repositories: [...REPOS, "other-org/tools"] });
  const run = h.fake.addRun({ repository: REPOS[0], workflow: "ci.yml", event: "push", ref: "main", status: "in_progress", conclusion: null, createdAt: h.clock.t });
  const [list, detail] = await Promise.all([
    h.call("GET", "/api/runs"),
    h.call("GET", `/api/runs/${run.id}?repository=${REPOS[0]}`),
  ]);
  expect([list.status, list.body.unavailable, detail.status]).toEqual([200, [], 200]);
  expect(h.fake.tokenRequests.filter((t) => t.permissions.actions).sort((a, b) => a.installation - b.installation)).toEqual([
    { installation: 1000, permissions: { actions: "read" } },
    { installation: 1001, permissions: { actions: "read" } },
  ]);
});

test("concurrent run readers share each upstream page and a later reader sees new data", async () => {
  h = await harness();
  h.fake.pageSize = 1;
  const repository = REPOS[0];
  const run = h.fake.addRun({ repository, workflow: "ci.yml", event: "push", ref: "main", status: "in_progress", conclusion: null, createdAt: h.clock.t });
  const detail = () => h.call("GET", `/api/runs/${run.id}?repository=${repository}`);
  const [a, b, c, d, empty] = await Promise.all([runs(), runs(), detail(), detail(), runs("&branch=other")]);
  expect(a.body.runs).toHaveLength(1);
  expect(b.body).toEqual(a.body);
  expect(empty.body.runs).toEqual([]);
  expect(c.body.jobs).toHaveLength(2);
  expect(d.body).toEqual(c.body);
  const calls = (suffix: string) => h.fake.requests.filter((r) => r === `GET /repos/${repository}/actions/runs${suffix}`).length;
  expect([calls(""), calls(`/${run.id}`), calls(`/${run.id}/jobs`)]).toEqual([2, 1, 2]);
  h.fake.completeRun(run.id, "success");
  expect((await detail()).body.run.active).toBe(false);
});

test("a broad runs refresh stays within GitHub's concurrent request limit", async () => {
  const repositories = Array.from({ length: 16 }, (_, i) => `example-org/repo-${i}`);
  h = await harness({ repositories });
  h.fake.concurrencyLimit = 8;
  h.fake.latencyMs = 15;
  for (const repository of repositories) {
    h.fake.addRun({ repository, workflow: "ci.yml", event: "push", ref: "main", status: "completed", conclusion: "success", createdAt: h.clock.t });
  }
  const list = await h.call("GET", "/api/runs");
  expect([list.status, list.body.unavailable, list.body.runs?.length]).toEqual([200, [], repositories.length]);
});

test("runs of every workflow and event are listed newest first, and filter by workflow, branch and event", async () => {
  h = await harness();
  h.fake.setWorkflows(REPOS[0], [{ name: "CI", path: ".github/workflows/ci.yml", content: "on: [push, workflow_dispatch]" }, { name: "Release", path: ".github/workflows/release.yml" }]);
  const ci = h.fake.addRun({ repository: REPOS[0], workflow: "ci.yml", event: "push", ref: "main", status: "completed", conclusion: "failure", createdAt: h.clock.t });
  h.clock.advance(MINUTE);
  const release = h.fake.addRun({ repository: REPOS[0], workflow: "release.yml", event: "push", ref: "v1.2.0", status: "in_progress", conclusion: null, createdAt: h.clock.t });
  h.fake.addRun({ repository: REPOS[1], workflow: "ci.yml", event: "push", ref: "main", status: "queued", conclusion: null, createdAt: h.clock.t });
  const s = await h.createSchedule({ workflow: "ci.yml" });
  h.clock.advance(MINUTE);
  await h.call("POST", `/api/schedules/${s.id}/trigger`);

  const all = await runs();
  expect(all.status).toBe(200);
  expect(all.body.runs.map((r: { id: number }) => r.id)).toEqual([h.fake.runs.at(-1)!.id, release.id, ci.id]);
  expect(all.body.runs[1]).toMatchObject({ workflow: "Release", event: "push", branch: "v1.2.0", active: true, badge: { label: "In progress", tone: "pending" } });
  expect(all.body.runs[2]).toMatchObject({ active: false, badge: { label: "Failure", tone: "error" } });

  const ids = async (query: string) => (await runs(query)).body.runs.map((r: { id: number }) => r.id);
  expect(await ids("&branch=v1.2.0&event=push")).toEqual([release.id]);
  expect(await ids("&workflow=ci.yml&event=push")).toEqual([ci.id]);
  expect(await ids("&limit=1")).toHaveLength(1);

  // Invalid workflow filters (including path traversal segments) are rejected before reaching GitHub.
  expect(await requestsDuring(h.fake, async () => {
    for (const bad of ["..", ".", "../runs", "ci.yml/other", "not-a-workflow"]) {
      const rejected = await runs(`&workflow=${encodeURIComponent(bad)}`);
      expect([bad, rejected.status]).toEqual([bad, 400]);
      expect(rejected.body.fields?.workflow).toBeTruthy();
    }
  })).toEqual([]);
  // Numeric workflow IDs remain valid.
  expect((await runs("&workflow=12345")).status).toBe(200);
});

test("a run shows its jobs and steps, and a finished job's log is read through GitHub's redirect without the token", async () => {
  h = await harness();
  const run = h.fake.addRun({ repository: REPOS[0], workflow: "ci.yml", event: "push", ref: "main", status: "in_progress", conclusion: null, createdAt: h.clock.t });
  const jobId = run.id * 10 + 1;

  const live = await h.call("GET", `/api/runs/${run.id}?repository=${REPOS[0]}`);
  expect(live.status).toBe(200);
  expect(live.body.run).toMatchObject({ id: run.id, active: true });
  const [job, lint] = live.body.jobs;
  expect(job).toMatchObject({ id: jobId, name: "build", badge: { tone: "pending" }, active: true, running: true });
  expect(lint).toMatchObject({ name: "lint", active: false, running: false });
  expect(job.steps.map((s: { name: string; badge: { label: string }; active: boolean; running: boolean }) => [s.name, s.badge.label, s.active, s.running])).toEqual([
    ["Set up job", "Success", false, false],
    ["Run", "In progress", true, true],
    ["Complete job", "Queued", true, false],
  ]);
  const queuedRun = h.fake.addRun({ repository: REPOS[0], workflow: "ci.yml", event: "push", ref: "main", status: "queued", conclusion: null, createdAt: h.clock.t });
  const queued = await h.call("GET", `/api/runs/${queuedRun.id}?repository=${REPOS[0]}`);
  expect(queued.body.jobs[0]).toMatchObject({ active: true, running: false });
  // GitHub has no log for a job still running.
  const early = await h.call("GET", `/api/jobs/${jobId}/log?repository=${REPOS[0]}`);
  expect([early.status, early.body.error]).toEqual([409, "The log is available once the job completes"]);

  h.fake.completeRun(run.id, "failure");
  h.fake.jobLogs.set(jobId, "step output\nboom\n");
  const done = await h.call("GET", `/api/runs/${run.id}?repository=${REPOS[0]}`);
  expect(done.body.jobs[0]).toMatchObject({ active: false, running: false });
  expect(done.body.jobs[0].steps[1]).toMatchObject({ badge: { label: "Failure", tone: "error" }, active: false, running: false });
  // The fake's log storage refuses a request carrying Authorization, as the token must not leave for another host.
  const log = await h.call("GET", `/api/jobs/${jobId}/log?repository=${REPOS[0]}`);
  expect([log.status, log.headers.get("content-type"), log.text]).toEqual([200, "text/plain; charset=utf-8", "step output\nboom\n"]);

  // A long log keeps its end, where a failure is, and says so.
  h.fake.jobLogs.set(jobId, `${"x".repeat(600 * 1024)}the failure\n`);
  const long = await h.call("GET", `/api/jobs/${jobId}/log?repository=${REPOS[0]}`);
  expect(long.text.startsWith("[The last 512 KB of the log]\n")).toBe(true);
  expect(long.text.endsWith("the failure\n")).toBe(true);
  expect(long.text.length).toBe("[The last 512 KB of the log]\n".length + 512 * 1024);

  expect((await h.call("GET", `/api/runs/424242?repository=${REPOS[0]}`)).status).toBe(404);
  expect((await h.call("GET", `/api/jobs/424241/log?repository=${REPOS[0]}`)).status).toBe(404);
});

test("job log download refuses non-loopback HTTP redirects and never follows downstream redirects", async () => {
  h = await harness();
  const run = h.fake.addRun({ repository: REPOS[0], workflow: "ci.yml", event: "push", ref: "main", status: "completed", conclusion: "success", createdAt: h.clock.t });
  const jobId = run.id * 10 + 1;

  // A downstream 302 from log storage is not followed (redirect: "manual").
  h.fake.jobLogLocations.set(jobId, `${h.fake.url}/_logs-hop/${jobId}`);
  const hop = await h.call("GET", `/api/jobs/${jobId}/log?repository=${REPOS[0]}`);
  expect(hop.status).toBe(502);
  expect(h.fake.requests).not.toContain(`GET /_logs/${jobId}`);

  // Non-loopback plain HTTP redirect is refused even when apiUrl is loopback.
  h.fake.jobLogLocations.set(jobId, "http://169.254.169.254/latest/meta-data");
  const blocked = await h.call("GET", `/api/jobs/${jobId}/log?repository=${REPOS[0]}`);
  expect(blocked.status).toBe(502);
});

test("API tokens need the runs permission and stay inside their repositories", async () => {
  h = await harness();
  const run = h.fake.addRun({ repository: REPOS[1], workflow: "ci.yml", event: "push", ref: "main", status: "completed", conclusion: "success", createdAt: h.clock.t });
  const issue = async (name: string, permissions: object) =>
    (await h.issueToken({ name, permissions, repositories: [REPOS[0]] })).headers;
  const none = await issue("none", { read: "all" });
  const reader = await issue("reader", { runs: true });
  for (const path of [`/api/runs?repository=${REPOS[0]}`, `/api/runs/${run.id}?repository=${REPOS[0]}`, `/api/jobs/${run.id * 10 + 1}/log?repository=${REPOS[0]}`]) {
    const denied = await h.call("GET", path, undefined, none);
    expect([path, denied.status, denied.body.error]).toEqual([path, 403, "This token needs the runs permission"]);
  }
  expect((await runs("", reader)).status).toBe(200);
  for (const path of [`/api/runs?repository=${REPOS[1]}`, `/api/runs/${run.id}?repository=${REPOS[1]}`, `/api/jobs/${run.id * 10 + 1}/log?repository=${REPOS[1]}`]) {
    expect([path, (await h.call("GET", path, undefined, reader)).status]).toEqual([path, 404]);
  }
  expect((await h.call("GET", `/api/runs/${run.id}?repository=${REPOS[1]}`)).status).toBe(200);
});

test("at most four job logs download at once; the next request is told to retry", async () => {
  h = await harness();
  const run = h.fake.addRun({ repository: REPOS[0], workflow: "ci.yml", event: "push", ref: "main", status: "completed", conclusion: "success", createdAt: h.clock.t });
  const log = () => h.call("GET", `/api/jobs/${run.id * 10 + 1}/log?repository=${REPOS[0]}`);
  h.fake.holdLogs = true;
  const held = Array.from({ length: 4 }, log);
  await h.fake.waitForHang(held.length);
  const refused = await log();
  expect([refused.status, refused.headers.get("retry-after")]).toEqual([503, "5"]);
  // The held downloads time out and free their places.
  h.clock.advance(MINUTE);
  for (const response of await Promise.all(held)) {
    expect(response).toMatchObject({ status: 502, body: { error: expect.stringContaining("timed out") } });
  }
  h.fake.holdLogs = false;
  expect((await log()).status).toBe(200);
});

test("with no repository, the newest runs of every reachable repository are listed, reusing each repository's answer for a minute", async () => {
  h = await harness();
  const older = h.fake.addRun({ repository: REPOS[0], workflow: "ci.yml", event: "push", ref: "main", status: "completed", conclusion: "success", createdAt: h.clock.t });
  h.clock.advance(MINUTE);
  const newer = h.fake.addRun({ repository: REPOS[1], workflow: "ci.yml", event: "push", ref: "main", status: "completed", conclusion: "failure", createdAt: h.clock.t });
  const all = await h.call("GET", "/api/runs");
  expect(all.body.runs.map((r: { id: number; repository: string }) => [r.id, r.repository])).toEqual([[newer.id, REPOS[1]], [older.id, REPOS[0]]]);
  expect(all.body.unavailable).toEqual([]);

  // Nothing is running, so within the minute GitHub is not asked again; after it, a new run shows.
  expect(await requestsDuring(h.fake, () => h.call("GET", "/api/runs"))).toEqual([]);
  const latest = h.fake.addRun({ repository: REPOS[0], workflow: "ci.yml", event: "push", ref: "main", status: "in_progress", conclusion: null, createdAt: h.clock.t });
  h.clock.advance(MINUTE);
  expect((await h.call("GET", "/api/runs")).body.runs[0].id).toBe(latest.id);
  // A repository with a run in progress is read again within seconds, so the run can be followed.
  h.clock.advance(10_000);
  h.fake.completeRun(latest.id);
  expect((await h.call("GET", "/api/runs")).body.runs[0].active).toBe(false);

  // A token sees only its repositories.
  const { headers } = await h.issueToken({ name: "one", permissions: { runs: true }, repositories: [REPOS[1]] });
  const scoped = await h.call("GET", "/api/runs", undefined, headers);
  expect(scoped.body.runs.map((r: { repository: string }) => r.repository)).toEqual([REPOS[1]]);
});

test("the demo's history still opens its runs after a restart, when the fake GitHub has forgotten what it ran", async () => {
  h = await harness({ demo: true });
  const linked = async () => (await h.app.store.attemptsWithRuns()).map((a) => [a.request.repository, a.runId!] as const);
  const before = await linked();
  expect(before.length).toBeGreaterThan(5);
  // A new process: the same database, and a fake GitHub that holds only what it is seeded with.
  h.fake.runs.length = 0;
  await seedDemo(h.app, h.fake, h.clock.t);
  for (const [repository, runId] of before) {
    expect([runId, (await h.call("GET", `/api/runs/${runId}?repository=${repository}`)).status]).toEqual([runId, 200]);
  }
  // A run started after the restart does not take one of their numbers.
  const [schedule] = (await h.call("GET", "/api/schedules")).body.schedules;
  const triggered = await h.call("POST", `/api/schedules/${schedule.id}/trigger`);
  expect(before.map(([, id]) => id)).not.toContain(triggered.body.occurrence.latestAttempt.run.id);
});

test("uninstalling a repository returns 404 immediately instead of serving cached snapshots and prunes them", async () => {
  h = await harness();
  const { secret } = (await h.call("POST", "/api/webhook")).body;
  for (const repository of REPOS) {
    expect((await h.call("POST", "/api/release-repositories", { repository })).status).toBe(201);
    h.fake.addRun({ repository, workflow: "ci.yml", event: "push", ref: "main", status: "completed", conclusion: "success", createdAt: h.clock.t });
  }
  const issue = async (name: string, repositories: string[] | null) =>
    (await h.issueToken({ name, permissions: { runs: true, release: true }, repositories })).headers;
  const wildcard = await issue("all-repos", null);
  const explicit = await issue("listed-repos", [REPOS[0], REPOS[1]]);

  // Populate cached runs and release snapshots for both repositories.
  for (const repository of REPOS) {
    expect((await h.call("GET", `/api/runs?repository=${repository}`)).status).toBe(200);
    expect((await h.call("GET", `/api/releases?repository=${repository}`)).status).toBe(200);
  }
  const snapshots = async () =>
    (await h.sql("SELECT kind, repository FROM page_snapshots WHERE repository <> '' ORDER BY repository, kind")) as { kind: string; repository: string }[];
  expect(await snapshots()).toEqual([
    { kind: "release", repository: REPOS[0] },
    { kind: "runs", repository: REPOS[0] },
    { kind: "release", repository: REPOS[1] },
    { kind: "runs", repository: REPOS[1] },
  ]);

  h.fake.uninstall(REPOS[0]);
  expect((await deliver(h, secret, "installation_repositories", { action: "removed" })).status).toBe(204);

  // Immediately within the snapshot TTL, operator and both token scopes receive 404 for the removed repository.
  for (const [label, headers] of [["operator", undefined], ["wildcard", wildcard], ["explicit", explicit]] as const) {
    for (const path of [`/api/runs?repository=${REPOS[0]}`, `/api/releases?repository=${REPOS[0]}`]) {
      const res = await h.call("GET", path, undefined, headers);
      expect([label, path, res.status]).toEqual([label, path, 404]);
    }
  }
  // Stale snapshots for the removed repository are pruned while installed repositories remain cached and readable.
  expect(await snapshots()).toEqual([
    { kind: "release", repository: REPOS[1] },
    { kind: "runs", repository: REPOS[1] },
  ]);
  expect((await h.call("GET", `/api/runs?repository=${REPOS[1]}`, undefined, wildcard)).status).toBe(200);
  expect((await h.call("GET", `/api/releases?repository=${REPOS[1]}`, undefined, explicit)).status).toBe(200);
});

test("run views report refType only when the server knows whether head_branch is a branch or a tag", async () => {
  h = await harness({ demo: true });
  const apiRuns = (await h.call("GET", "/api/runs?repository=example-org/api")).body.runs as { workflow: string; event: string; branch: string | null; refType?: string | null }[];
  const apiTagPush = apiRuns.find((r) => r.workflow === "Release" && r.branch === "v1.4.0")!;
  const apiBranchPush = apiRuns.find((r) => r.workflow === "CI" && r.branch === "main")!;
  const apiSchedule = apiRuns.find((r) => r.workflow === "Nightly" && r.event === "schedule")!;
  expect(apiTagPush.refType).toBeNull();
  expect(apiBranchPush.refType).toBeNull();
  expect(apiSchedule.refType).toBe("branch");

  const siteRuns = (await h.call("GET", "/api/runs?repository=acme-labs/site")).body.runs as { event: string; branch: string | null; refType?: string | null }[];
  const prRun = siteRuns.find((r) => r.event === "pull_request")!;
  expect(prRun.refType).toBe("branch");

  // Tag-mode release view knows its release runs belong to the verified latest tag.
  const apiRelease = (await h.call("GET", "/api/releases?repository=example-org/api")).body;
  expect(apiRelease.runs[0].refType).toBe("tag");

  // Deployment runs are queried on the default branch.
  const webRelease = (await h.call("GET", "/api/releases?repository=example-org/web")).body;
  expect(webRelease.deployment.staging.latestRun.refType).toBe("branch");
  expect(webRelease.deployment.production.latestRun.refType).toBe("branch");

  // Tag-last dispatch release runs do not falsely claim their branch is a tag.
  const cliRelease = (await h.call("GET", "/api/releases?repository=acme-labs/cli")).body;
  expect(cliRelease.attempt.run.refType).toBeNull();
});

test("run views expose workflowPath from GitHub's path without any @ref suffix", async () => {
  h = await harness();
  h.fake.setWorkflows(REPOS[0], [
    { name: "CI", path: ".github/workflows/ci.yml", content: "on: push" },
    { name: "Tagged Path", path: ".github/workflows/nightly.yml@refs/heads/main", content: "on: workflow_dispatch" },
    { name: "Deploy Prod", path: ".github/workflows/deploy@prod.yml", content: "on: workflow_dispatch" },
    { name: "Pages", path: "dynamic/pages/pages-build-deployment" },
  ]);
  const ci = h.fake.addRun({ repository: REPOS[0], workflow: "ci.yml", event: "push", ref: "main", status: "completed", conclusion: "success", createdAt: h.clock.t });
  const withRef = h.fake.addRun({ repository: REPOS[0], workflow: "nightly.yml@refs/heads/main", event: "workflow_dispatch", ref: "main", status: "completed", conclusion: "success", createdAt: h.clock.t + 1000 });
  const atInName = h.fake.addRun({ repository: REPOS[0], workflow: "deploy@prod.yml", event: "push", ref: "main", status: "completed", conclusion: "success", createdAt: h.clock.t + 1500 });
  const atInNameWithRef = h.fake.addRun({ repository: REPOS[0], workflow: "deploy@prod.yml", path: ".github/workflows/deploy@prod.yml@refs/heads/feat@1", event: "push", ref: "feat@1", status: "completed", conclusion: "success", createdAt: h.clock.t + 1750 });
  const dynamic = h.fake.addRun({ repository: REPOS[0], workflow: "pages-build-deployment", event: "dynamic", ref: "main", status: "completed", conclusion: "success", createdAt: h.clock.t + 2000 });

  const list = (await h.call("GET", `/api/runs?repository=${REPOS[0]}`)).body.runs as { id: number; workflowPath?: string | null }[];
  const byId = new Map(list.map((r) => [r.id, r.workflowPath]));
  expect(byId.get(ci.id)).toBe(".github/workflows/ci.yml");
  expect(byId.get(withRef.id)).toBe(".github/workflows/nightly.yml");
  expect(byId.get(atInName.id)).toBe(".github/workflows/deploy@prod.yml");
  expect(byId.get(atInNameWithRef.id)).toBe(".github/workflows/deploy@prod.yml");
  expect(byId.get(dynamic.id)).toBe("dynamic/pages/pages-build-deployment");

  const single = (await h.call("GET", `/api/runs/${withRef.id}?repository=${REPOS[0]}`)).body.run as { workflowPath?: string | null };
  expect(single.workflowPath).toBe(".github/workflows/nightly.yml");
});

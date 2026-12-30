import { createHmac } from "node:crypto";
import { afterEach, expect, spyOn, test } from "bun:test";
import { DEPLOY_STAGING, PROMOTE_PRODUCTION, TAG_LAST_RELEASE, TESTFLIGHT_PUBLIC, type FakeRun, type FakeWorkflow } from "../src/fake-github";
import { deliver as sendDelivery, deliverBody, MINUTE, REPOS, harness, requestsDuring, TEST_ORIGIN, tickAndDrain, within, type EventStream, type Harness } from "./harness";

let h: Harness;
let stream: EventStream | undefined;
afterEach(async () => {
  stream = undefined;
  await h?.cleanup();
});

const deliver = (secret: string, event: string, payload: unknown) => sendDelivery(h, secret, event, payload);

const repository = REPOS[0];
/** How often GitHub was asked for a repository's release view, which starts with its default branch's head, and for its run list. */
const reads = () => ({
  release: h.fake.requests.filter((r) => r === `GET /repos/${repository}/commits/main`).length,
  runs: h.fake.requests.filter((r) => r === `GET /repos/${repository}/actions/runs`).length,
});

/** v1.0.0 on the Releases page, its view and the run list read and saved. Returns what a delivery about a run has read again. */
async function saved(workflows: FakeWorkflow[]) {
  h = await harness();
  h.fake.setRefs(repository, { defaultBranch: "main", branches: ["main"], tags: ["v1.0.0"] });
  h.fake.setWorkflows(repository, workflows);
  await h.call("POST", "/api/release-repositories", { repository });
  const { secret } = (await h.call("POST", "/api/webhook")).body;
  for (const path of ["/api/releases", "/api/runs"]) await h.call("GET", `${path}?repository=${repository}`);
  const send = (event: "workflow_run" | "workflow_job", run: Partial<FakeRun>, fields: object = {}) => {
    const payload: any = h.fake.webhookPayload(event, { id: 42, repository, workflow: "ci.yml", event: "pull_request", ref: "topic", inputs: {}, status: "in_progress", conclusion: null, createdAt: h.clock.now(), ...run });
    Object.assign(payload[event], fields);
    return deliver(secret, event, payload);
  };
  return { secret, send, async reread(work: () => Promise<unknown>) {
    const before = reads();
    await work();
    await h.app.drain();
    const after = reads();
    return { release: after.release - before.release, runs: after.runs - before.runs };
  } };
}

test("a delivery registers the stored webhook secret with the logger even before a change event arrives", async () => {
  h = await harness();
  const rotated = "rotated-webhook-secret-unnotified-1234";
  // Simulate another copy having rotated the secret in storage before this copy processes the change log.
  await h.sql("DELETE FROM webhook");
  await h.sql("INSERT INTO webhook (id, secret, created_at) VALUES (1, ?, ?)", rotated, h.clock.now());

  expect((await deliver(rotated, "ping", {})).status).toBe(204);
  await h.app.fetch(new Request(`${TEST_ORIGIN}/probe/${rotated}`));

  expect(h.logs.join("\n")).not.toContain(rotated);
  expect(h.logs.some((line) => line.includes("/probe/[redacted]"))).toBe(true);
});

test("deliveries about CI do not read the release again, and those about its jobs read nothing", async () => {
  const { send, reread } = await saved([TAG_LAST_RELEASE]);
  const thirty = (event: "workflow_run" | "workflow_job") => reread(async () => {
    for (let id = 1; id <= 30; id++) expect((await send(event, { id })).status).toBe(204);
  });
  expect(await thirty("workflow_job")).toEqual({ release: 0, runs: 0 });
  expect(await thirty("workflow_run")).toEqual({ release: 0, runs: 1 });
});

test.each([
  ["by tag", []],
  ["tag last", [TAG_LAST_RELEASE]],
  ["by tag with deployments", [DEPLOY_STAGING, PROMOTE_PRODUCTION, TESTFLIGHT_PUBLIC]],
  ["tag last with deployments", [TAG_LAST_RELEASE, DEPLOY_STAGING, PROMOTE_PRODUCTION, TESTFLIGHT_PUBLIC]],
])("a repository releasing %s has its release read again for each run that can change it, and no other", async (_, workflows) => {
  const { send, reread } = await saved(workflows);
  const tagLast = workflows.includes(TAG_LAST_RELEASE);
  const deploys = workflows.includes(DEPLOY_STAGING);
  const dispatched = (workflow: string) => ({ workflow, event: "workflow_dispatch", ref: "main" });
  const push = { event: "push", ref: "main", sha: h.fake.head(repository).sha };
  const cases: [string, boolean, Partial<FakeRun>, object?][] = [
    ["release workflow", tagLast, dispatched("release.yml")],
    ["make-public workflow", deploys, dispatched("testflight-public.yml")],
    ["staging workflow", deploys, dispatched("deploy-staging.yml")],
    ["promotion workflow", deploys, dispatched("promote-production.yml")],
    ["path with a ref", deploys, {}, { path: ".github/workflows/deploy-staging.yml@refs/heads/main" }],
    ["file whose name only starts the same", false, {}, { path: ".github/workflows/deploy-staging.yml.yml" }],
    ["CI of a version's tag", !tagLast, { event: "push", ref: "v1.1.0" }],
    ["CI of another tag or branch", false, { event: "push", ref: "topic" }],
    ["CI of the saved head", false, push],
    ["CI of a new head", true, { ...push, sha: "f".repeat(40) }],
    ["pull request from a branch called main", false, { ref: "main" }],
    ["no path", true, {}, { path: undefined }],
    ["no event", true, {}, { event: undefined }],
    ["push of no branch", true, { event: "push" }, { head_branch: undefined }],
    ["push of no commit", true, push, { head_sha: undefined }],
  ];
  for (const [what, relevant, run, fields] of cases) expect([what, (await reread(() => send("workflow_run", run, fields))).release]).toEqual([what, relevant ? 1 : 0]);
});

test("the end of the CI run that keeps staging's commit from production has the release read again", async () => {
  const { send, reread } = await saved([DEPLOY_STAGING, PROMOTE_PRODUCTION]);
  const { sha } = h.fake.head(repository);
  h.fake.addRun({ repository, workflow: "deploy-staging.yml", event: "repository_dispatch", ref: "main", inputs: { sha }, status: "completed", conclusion: "success", createdAt: h.clock.now() });
  await send("workflow_run", { workflow: "deploy-staging.yml" });
  await h.app.drain();
  h.fake.ranCi(repository, sha);
  const ci = { event: "push", ref: "main", sha };
  expect((await reread(() => send("workflow_run", ci))).release).toBe(1);
  // It is promotable now, so CI has nothing more to say about it.
  expect((await reread(() => send("workflow_run", ci))).release).toBe(0);
});

test("only a push to the default branch, or a version's tag pushed, created or deleted, has the release read again", async () => {
  const { secret, reread } = await saved([TAG_LAST_RELEASE]);
  type Ref = Parameters<typeof h.fake.refPayload>;
  const cases: [Ref[0], Ref[2], string, number][] = [
    ["push", "branch", "main", 1],
    ["push", "branch", "topic", 0],
    ["push", "branch", "v1.1.0", 0],
    ["push", "tag", "v1.1.0", 1],
    ["push", "tag", "nightly", 0],
    ["push", "tag", "main", 0],
    ["create", "tag", "v1.1.0-rc.1", 1],
    ["create", "tag", "vnext", 0],
    ["create", "branch", "v1.1.0", 0],
    ["delete", "tag", "v1.0.0", 1],
    ["delete", "tag", "nightly", 0],
    ["delete", "branch", "topic", 0],
  ];
  for (const [event, type, name, release] of cases) {
    expect([event, type, name, await reread(() => deliver(secret, event, h.fake.refPayload(event, repository, type, name)))]).toEqual([event, type, name, { release, runs: 0 }]);
  }
  expect(await reread(() => deliver(secret, "push", { repository: { full_name: repository } }))).toEqual({ release: 1, runs: 0 });
  for (const [event, payload] of [
    ["create", { repository: { full_name: repository }, ref: "v1.1.0" }],
    ["delete", { repository: { full_name: repository }, ref: "v1.1.0" }],
    ["create", { repository: { full_name: repository }, ref: "main", ref_type: 123 }],
    ["delete", { repository: { full_name: repository }, ref: "main", ref_type: null }],
  ] as const) {
    expect([event, payload.ref_type, await reread(() => deliver(secret, event, payload))]).toEqual([event, payload.ref_type, { release: 1, runs: 0 }]);
  }
});

test("a push, a new tag and a deleted one are in the saved release with no page open", async () => {
  const { secret } = await saved([TAG_LAST_RELEASE]);
  const after = async (...[event, type, name]: ["push" | "create" | "delete", "branch" | "tag", string]) => {
    await deliver(secret, event, h.fake.refPayload(event, repository, type, name));
    await h.app.drain();
    let latest: { tag: string } = { tag: "" };
    let commits: { message: string }[] = [];
    expect(await requestsDuring(h.fake, async () => {
      ({ latest, commits } = (await h.call("GET", `/api/releases?repository=${repository}`)).body);
    })).toEqual([]);
    return [latest.tag, commits.map((c) => c.message)];
  };
  h.fake.commit(repository, "fix: a pushed commit");
  expect(await after("push", "branch", "main")).toEqual(["v1.0.0", ["fix: a pushed commit"]]);
  const tagged = (tags: string[]) => h.fake.setRefs(repository, { defaultBranch: "main", branches: ["main"], tags });
  tagged(["v1.0.0", "v1.1.0"]);
  expect(await after("create", "tag", "v1.1.0")).toEqual(["v1.1.0", []]);
  tagged(["v1.0.0"]);
  expect(await after("delete", "tag", "v1.1.0")).toEqual(["v1.0.0", []]);
});

test("any delivery has a listed repository's release read when none is saved yet", async () => {
  const { send, reread } = await saved([TAG_LAST_RELEASE]);
  await h.call("DELETE", `/api/release-repositories?repository=${repository}`);
  await h.call("POST", "/api/release-repositories", { repository });
  expect(await reread(() => send("workflow_job", {}))).toEqual({ release: 1, runs: 0 });
  expect(await reread(() => send("workflow_job", {}))).toEqual({ release: 0, runs: 0 });
});

/** Follow the changes an operator's page is told of. */
async function listen() {
  stream = await h.openEvents();
  await stream.next();
}
const heard = async () => (await stream!.nextJson()).changes.map(({ seen: _, ...change }: { seen?: string }) => change);

test("open pages are told of a release read again after a restart, though no delivery follows", async () => {
  const { send } = await saved([TAG_LAST_RELEASE]);
  await send("workflow_run", { workflow: "release.yml" });
  await h.call("DELETE", "/api/webhook"); // so what that delivery marked is all there is to read, with no catch-up
  await h.app.close();
  await h.restart();
  await listen();
  await tickAndDrain(h);
  expect((await heard()).toSorted((a: { resource: string }, b: { resource: string }) => a.resource.localeCompare(b.resource))).toEqual([{ resource: "release", repository }, { resource: "runs", repository }]);
});

test("open pages are told of the run a job is in, of the run list for a run, and of the release for its own", async () => {
  const { send } = await saved([TAG_LAST_RELEASE]);
  await listen();
  const told = async (event: "workflow_run" | "workflow_job", run: Partial<FakeRun>) => {
    await send(event, run);
    await h.app.drain();
    await heard(); // the delivery itself; the rest follows once it can be read
    return heard();
  };
  expect(await told("workflow_job", {})).toEqual([{ resource: "run", repository, id: 42 }]);
  expect(await told("workflow_run", {})).toEqual([{ resource: "runs", repository, id: 42 }]);
  expect(await told("workflow_run", { workflow: "release.yml" })).toEqual([{ resource: "runs", repository, id: 42 }, { resource: "release", repository }]);
});

test("an answer read before a delivery's marks is not taken to show what it told of, though pages hear of something else meanwhile", async () => {
  const { send } = await saved([TAG_LAST_RELEASE]);
  await listen();
  const { store } = h.app;
  const mark = store.markSaved.bind(store);
  let early = 0;
  const count = (revision: string) => Number(revision.split(":")[1]);
  spyOn(store, "markSaved").mockImplementationOnce(async (...args) => {
    await h.createSchedule(); // tells pages of all that is logged by now
    early = count((await h.call("GET", `/api/runs?repository=${repository}`)).headers.get("x-scheduler-revision")!);
    await mark(...args);
  });
  await send("workflow_run", {});
  await h.app.drain();
  let seen: string | undefined;
  while (!seen) seen = (await stream!.nextJson()).changes.find((c: { resource: string }) => c.resource === "runs")?.seen;
  expect(early).toBeGreaterThan(0);
  expect(count(seen)).toBeGreaterThan(early);
});

const job = { action: "in_progress", repository: { full_name: REPOS[0] }, workflow_job: { id: 1, status: "in_progress" } };
const started = { action: "in_progress", repository: job.repository, workflow_run: { id: 1, status: "in_progress" } };

test("a signed delivery is recorded, refreshes the all-repositories run list at once, and tells open pages", async () => {
  h = await harness();
  const { secret } = (await h.call("POST", "/api/webhook")).body;
  stream = await h.openEvents({ scoped: false });
  await stream.nextFrame(); // the retry line

  // The list across repositories reuses each one's runs for a minute; a delivery about one makes it read that one again.
  expect((await h.call("GET", "/api/runs")).body.runs).toHaveLength(0);
  h.fake.addRun({ repository: REPOS[0], workflow: "ci.yml", event: "push", ref: "main", status: "in_progress", conclusion: null, createdAt: h.clock.now() });
  expect((await h.call("GET", "/api/runs")).body.runs).toHaveLength(0);

  expect((await deliver(secret, "workflow_run", started)).status).toBe(204);
  expect((await h.call("GET", "/api/runs")).body.runs).toHaveLength(1);
  expect((await stream.next())?.event).toBe("change");
  expect((await h.call("GET", "/api/webhook")).body).toMatchObject({ badge: { label: "Catching up" }, delivery: { at: new Date(h.clock.now()).toISOString(), event: "workflow_run", repository: REPOS[0] } });
});

test("a webhook supersedes any run list captured before its delivery", async () => {
  h = await harness();
  const { secret } = (await h.call("POST", "/api/webhook")).body;
  const hold = h.fake.holdNext(`/repos/${REPOS[0]}/actions/runs`);
  const old = h.call("GET", "/api/runs");
  try {
    await hold.captured;
    h.fake.addRun({ repository: REPOS[0], workflow: "ci.yml", event: "push", ref: "main", status: "in_progress", conclusion: null, createdAt: h.clock.now() });
    expect((await deliver(secret, "workflow_run", started)).status).toBe(204);
    expect((await h.call("GET", "/api/runs")).body.runs).toHaveLength(1);
  } finally {
    hold.release();
    await old;
  }
  expect((await h.call("GET", "/api/runs")).body.runs).toHaveLength(1);
});

test("a delivery updates the linked workflow in History and Schedules before its next poll", async () => {
  h = await harness();
  const { secret } = (await h.call("POST", "/api/webhook")).body;
  const schedule = await h.createSchedule();
  const result = await h.call("POST", `/api/schedules/${schedule.id}/trigger`);
  const id = result.body.occurrence.latestAttempt.run.id;
  const change = { ...job, action: "completed", workflow_job: { run_id: id, status: "completed" } };
  await deliver(secret, "workflow_job", { ...change, repository: { full_name: REPOS[1] } });
  await h.app.drain();
  expect((await h.history())[0].latestAttempt.workflow.status).toBeNull();
  await deliver(secret, "workflow_job", change);
  await h.app.drain();
  expect((await h.history())[0].latestAttempt.workflow.status).toBe("queued");

  h.fake.completeRun(id, "failure");
  const done = { repository: job.repository, workflow_run: { id } };
  await deliver(secret, "workflow_run", done);
  await h.app.drain();
  const latest = (await h.call("GET", "/api/schedules")).body.schedules[0].lastOccurrence;
  expect(latest.latestAttempt.workflow).toMatchObject({ status: "completed", conclusion: "failure" });
  expect((await h.history())[0].outcome).toBe("attention");
  const before = h.fake.requests.length;
  await deliver(secret, "workflow_job", change);
  await h.app.drain();
  expect(h.fake.requests).toHaveLength(before);
  expect(h.fake.dispatchRequests).toHaveLength(1);
});

test("a signed burst is acknowledged before GitHub replies and drains one final status read", async () => {
  h = await harness();
  const { secret } = (await h.call("POST", "/api/webhook")).body;
  const s = await h.createSchedule();
  const id = (await h.call("POST", `/api/schedules/${s.id}/trigger`)).body.occurrence.latestAttempt.run.id;
  const path = `/repos/${REPOS[0]}/actions/runs/${id}`;
  const hold = h.fake.holdNext(path);
  const send = () => deliver(secret, "workflow_run", { repository: job.repository, workflow_run: { id } });
  try {
    expect((await send()).status).toBe(204);
    await hold.captured;
    h.fake.completeRun(id, "success");
    await Promise.all(Array.from({ length: 6 }, send));
  } finally {
    hold.release();
    await h.app.drain();
  }
  expect(h.fake.requests.filter((r) => r === "GET " + path)).toHaveLength(2);
  expect((await h.history())[0].latestAttempt.workflow.conclusion).toBe("success");
});

test.each([
  { name: "malformed JSON", body: "{", status: 400 },
  { name: "exactly one MiB", body: "{}".padEnd(1024 * 1024), status: 204 },
  { name: "one byte too large", body: "{}".padEnd(1024 * 1024 + 1), status: 413 },
])("a signed delivery with $name returns $status", async ({ body, status }) => {
  h = await harness();
  const { secret } = (await h.call("POST", "/api/webhook")).body;
  expect((await deliverBody(h, secret, "ping", body)).status).toBe(status);
});

test("webhook verifies raw bytes for size and HMAC regardless of Content-Length and never logs unbounded delivery headers", async () => {
  h = await harness();
  const { secret } = (await h.call("POST", "/api/webhook")).body;

  // Oversized body without Content-Length (and with understated Content-Length) returns 413.
  const oversize = new Uint8Array(1024 * 1024 + 1).fill(0x20);
  const oversizeSig = `sha256=${createHmac("sha256", secret).update(oversize).digest("hex")}`;
  for (const extra of [{}, { "content-length": "10" }] as Record<string, string>[]) {
    const res = await h.app.fetch(new Request(`${TEST_ORIGIN}/webhooks/github`, {
      method: "POST",
      body: oversize,
      headers: { "content-type": "application/json", "x-github-event": "ping", "x-hub-signature-256": oversizeSig, ...extra },
    }));
    expect(res.status).toBe(413);
  }

  // Raw non-UTF-8 bytes signed with valid HMAC pass signature check and fail UTF-8/JSON decoding with 400 (not 401).
  const rawBytes = new Uint8Array([0x7b, 0xff, 0x7d]);
  const rawSig = `sha256=${createHmac("sha256", secret).update(rawBytes).digest("hex")}`;
  const rawRes = await h.app.fetch(new Request(`${TEST_ORIGIN}/webhooks/github`, {
    method: "POST",
    body: rawBytes,
    headers: { "content-type": "application/json", "x-github-event": "ping", "x-hub-signature-256": rawSig },
  }));
  expect(rawRes.status).toBe(400);

  // Oversized x-github-delivery on 401 is not logged unboundedly.
  const hugeDelivery = "d".repeat(500);
  const beforeLogs = h.logs.length;
  const badRes = await h.app.fetch(new Request(`${TEST_ORIGIN}/webhooks/github`, {
    method: "POST",
    body: "{}",
    headers: { "content-type": "application/json", "x-github-event": "ping", "x-github-delivery": hugeDelivery, "x-hub-signature-256": "sha256=bad" },
  }));
  expect(badRes.status).toBe(401);
  for (const line of h.logs.slice(beforeLogs)) expect(line).not.toContain("d".repeat(101));
});

test("POST /webhooks/github rate-limits invalid signatures per client key without logging past the limit or throttling valid deliveries", async () => {
  h = await harness();
  const { secret } = (await h.call("POST", "/api/webhook")).body;
  const body = JSON.stringify({ repository: { full_name: repository } });
  const validSig = `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
  const send = (ip: string, signature: string, extra: Record<string, string> = {}, id = crypto.randomUUID()) =>
    h.app.fetch(new Request(`${TEST_ORIGIN}/webhooks/github`, {
      method: "POST",
      body,
      headers: {
        "content-type": "application/json",
        "x-github-event": "ping",
        "x-github-delivery": id,
        "x-hub-signature-256": signature,
        ...extra,
      },
    }), { requestIP: () => ({ address: ip, family: "IPv4" as const, port: 12345 }) });

  for (let i = 0; i < 30; i++) expect((await send("192.0.2.20", "sha256=bad")).status).toBe(401);
  const logsBefore = h.logs.length;
  // Spoofed X-Forwarded-For cannot bypass the peer bucket.
  const limited = await send("192.0.2.20", "sha256=bad", { "x-forwarded-for": "192.0.2.99" });
  expect(limited.status).toBe(429);
  expect(limited.headers.get("retry-after")).toBe("60");
  expect(h.logs.slice(logsBefore).some((l) => l.includes("Webhook delivery rejected"))).toBe(false);

  // Valid signed deliveries from the same client key are never throttled.
  expect((await send("192.0.2.20", validSig)).status).toBe(204);

  // Bursts of valid deliveries do not increment the invalid-signature bucket.
  for (let i = 0; i < 35; i++) expect((await send("192.0.2.21", validSig)).status).toBe(204);
  expect((await send("192.0.2.21", "sha256=bad")).status).toBe(401);

  // Another client key has its own bucket.
  expect((await send("192.0.2.22", "sha256=bad")).status).toBe(401);

  // Advancing past the 60s window resets the bucket.
  h.clock.advance(MINUTE);
  expect((await send("192.0.2.20", "sha256=bad")).status).toBe(401);
});

test("a delivery is refused with no secret, a wrong signature, or the secret a new one replaced", async () => {
  h = await harness();
  expect((await deliver("anything", "workflow_job", job)).status).toBe(404);

  const first = (await h.call("POST", "/api/webhook")).body.secret;
  for (const signature of [null, "sha256=bad"]) {
    const headers = new Headers({ "content-type": "application/json" });
    if (signature) headers.set("x-hub-signature-256", signature);
    const response = await h.app.fetch(new Request(`${TEST_ORIGIN}/webhooks/github`, { method: "POST", body: "{}", headers }));
    expect(response.status).toBe(401);
  }
  expect((await deliver("not-the-secret", "workflow_job", job)).status).toBe(401);
  const second = (await h.call("POST", "/api/webhook")).body.secret;
  expect(second).not.toBe(first);
  expect((await deliver(first, "workflow_job", job)).status).toBe(401);
  expect((await h.call("GET", "/api/webhook")).body).toMatchObject({ badge: { label: "No delivery yet" }, delivery: null });
});

test("each event the App should send is on or missing, as GitHub says, and one it cannot be asked about is neither", async () => {
  h = await harness();
  const events = () => h.call("GET", "/api/webhook/events");
  const labels = (body: any) => body.events.map((e: any) => [e.name, e.badge.label, e.late !== null]);
  expect(labels((await events()).body)).toEqual([["Workflow runs", "On", false], ["Workflow jobs", "On", false], ["Pushes", "On", false], ["Branch or tag creation", "On", false], ["Branch or tag deletion", "On", false]]);
  h.fake.appEvents = ["workflow_run", "push", "issues"];
  const { body } = await events();
  expect(labels(body)).toEqual([["Workflow runs", "On", false], ["Workflow jobs", "Missing", true], ["Pushes", "On", false], ["Branch or tag creation", "Missing", true], ["Branch or tag deletion", "Missing", true]]);
  expect(body.settingsUrl).toBe(`${h.fake.url}/organizations/example-org/settings/apps/example-pipeline/permissions`);
  h.fake.faults.app.push({ kind: "status", status: 503, body: { message: "Unavailable" } });
  expect(await events()).toMatchObject({ status: 502, body: { error: expect.stringContaining("Unavailable") } });
});

test("the webhook's secret is the operator's alone", async () => {
  h = await harness();
  const { headers } = await h.issueToken({ permissions: { read: "all", runs: true, release: true } });
  for (const [method, path] of [["GET", "/api/webhook"], ["POST", "/api/webhook"], ["GET", "/api/webhook/events"]] as const) expect((await h.call(method, path, undefined, headers)).status).toBe(403);
});

test("GitHub retries roll back failed marks and commit one delivery across copies and restart", async () => {
  h = await harness();
  const { secret } = (await h.call("POST", "/api/webhook")).body;
  const other = h.at(await h.start());
  const id = crypto.randomUUID();
  const send = (to = h.at(h.app), body = JSON.stringify({ repository: { full_name: repository } })) =>
    deliverBody(to, secret, "push", body, id);
  const before = await h.app.store.revision();
  const failure = spyOn(h.app.store, "recordDelivery").mockRejectedValueOnce(new Error("write failed"));
  try {
    expect((await send()).status).toBe(500);
    expect(failure).toHaveBeenCalledTimes(1);
  } finally {
    failure.mockRestore();
  }
  expect(await h.app.store.revision()).toBe(before);
  const results = await Promise.all([send(), send(other)]);
  expect(results.map(r => r.status)).toEqual([204, 204]);
  const through = await h.app.store.revision();
  const changes = await h.app.store.changesBetween(before, through);
  expect(changes?.filter(c => c.resource === "webhook")).toHaveLength(1);
  expect(changes?.filter(c => c.resource === "release")).toHaveLength(1);
  await h.restart();
  expect((await send()).status).toBe(204);
  expect((await send(other, "{}")).status).toBe(409);
  expect(await h.app.store.revision()).toBe(through);
});

async function changesUntilSentinel() {
  await h.createSchedule({ name: "sentinel" });
  const collected: Array<{ resource: string; repository?: string; id?: number }> = [];
  while (true) {
    const frame = await stream!.nextJson();
    expect(frame).not.toBeNull();
    for (const change of frame.changes ?? []) {
      const { seen: _, ...rest } = change;
      collected.push(rest);
    }
    if ((frame.changes ?? []).some((c: { resource: string }) => c.resource === "schedules")) return collected;
  }
}

test("a transient failure in checkPendingRuns logs and preserves remaining queued runs and due notifications", async () => {
  h = await harness();
  const { secret } = (await h.call("POST", "/api/webhook")).body;
  const s1 = await h.createSchedule({ name: "one", repository: REPOS[0] });
  const s2 = await h.createSchedule({ name: "two", repository: REPOS[1] });
  const a1 = (await h.call("POST", `/api/schedules/${s1.id}/trigger`)).body.occurrence.latestAttempt;
  const a2 = (await h.call("POST", `/api/schedules/${s2.id}/trigger`)).body.occurrence.latestAttempt;
  h.fake.completeRun(a1.run.id, "success");
  h.fake.completeRun(a2.run.id, "success");
  await listen();

  const hold = h.fake.holdNext(`/repos/${REPOS[0]}/actions/runs/${a1.run.id}`);
  const originalRecord = h.app.store.recordWorkflowStatus.bind(h.app.store);
  let faulted = 0;
  const recordSpy = spyOn(h.app.store, "recordWorkflowStatus").mockImplementation(async (attemptId, ...rest) => {
    if (attemptId === a1.id && faulted === 0) {
      faulted++;
      throw new Error("transient run-check failure");
    }
    return originalRecord(attemptId, ...rest);
  });
  try {
    expect((await deliver(secret, "workflow_run", { repository: { full_name: REPOS[0] }, workflow_run: { id: a1.run.id } })).status).toBe(204);
    await hold.captured;
    expect((await deliver(secret, "workflow_run", { repository: { full_name: REPOS[1] }, workflow_run: { id: a2.run.id } })).status).toBe(204);
    expect((await deliver(secret, "workflow_job", { repository: { full_name: REPOS[1] }, workflow_job: { run_id: 999 } })).status).toBe(204);
    const draining = h.app.drain();
    hold.release();
    await draining;
  } finally {
    hold.release();
    recordSpy.mockRestore();
  }

  expect(faulted).toBe(1);
  expect(h.logs.some((line) => line.includes("transient run-check failure"))).toBe(true);
  const bySchedule = new Map((await h.history()).map((occ: any) => [occ.scheduleId, occ.latestAttempt.workflow.conclusion]));
  expect(bySchedule.get(s1.id)).toBeNull();
  expect(bySchedule.get(s2.id)).toBe("success");
  expect(await changesUntilSentinel()).toContainEqual({ resource: "run", repository: REPOS[1], id: 999 });
});

test("a transient failure in reread logs and preserves remaining due repository notifications", async () => {
  h = await harness();
  const { secret } = (await h.call("POST", "/api/webhook")).body;
  await listen();

  const entered = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<never>();
  gate.promise.catch(() => {});
  const originalMarked = h.app.store.markedAnswersFor.bind(h.app.store);
  let faulted = 0;
  const markedSpy = spyOn(h.app.store, "markedAnswersFor").mockImplementation(async (source, repository) => {
    if (repository === REPOS[0] && faulted === 0) {
      faulted++;
      entered.resolve();
      return await gate.promise;
    }
    return originalMarked(source, repository);
  });
  let released = false;
  const failGate = () => {
    if (released) return;
    released = true;
    gate.reject(new Error("transient reread failure"));
  };
  try {
    expect((await deliver(secret, "workflow_run", { repository: { full_name: REPOS[0] }, workflow_run: { id: 10 } })).status).toBe(204);
    expect((await deliver(secret, "workflow_job", { repository: { full_name: REPOS[1] }, workflow_job: { run_id: 20 } })).status).toBe(204);
    const draining = h.app.drain();
    await within(entered.promise, "first reread to enter markedAnswers");
    failGate();
    await draining;
  } finally {
    failGate();
    markedSpy.mockRestore();
  }

  expect(faulted).toBe(1);
  expect(h.logs.some((line) => line.includes("transient reread failure"))).toBe(true);
  expect(await changesUntilSentinel()).toContainEqual({ resource: "run", repository: REPOS[1], id: 20 });
});

test("shutdown drain cancels settling timers without starting new GitHub reads and preserves durable marks", async () => {
  const { send } = await saved([TAG_LAST_RELEASE]);
  expect((await send("workflow_run", { id: 77 })).status).toBe(204);

  const requests = await requestsDuring(h.fake, async () => {
    h.app.leave();
    await h.app.drain();
  });
  expect(requests).toEqual([]);
  expect(await h.app.store.markedAnswers(h.app.source)).toEqual([{ kind: "runs", repository }]);
});

test("checkDeliveries processes due rereads with concurrency 4 and checkPendingRuns publishes once per batch", async () => {
  const repos = Array.from({ length: 5 }, (_, i) => `example-org/pool-${i}`);
  h = await harness({ repositories: repos });
  const { secret } = (await h.call("POST", "/api/webhook")).body;
  for (const repo of repos) await h.call("GET", `/api/runs?repository=${repo}`);

  const holds = repos.map((repo) => h.fake.holdNext(`/repos/${repo}/actions/runs`));
  for (const repo of repos) {
    expect((await deliver(secret, "workflow_run", { repository: { full_name: repo }, workflow_run: { id: 1 } })).status).toBe(204);
  }
  const draining = h.app.drain();
  try {
    await within(Promise.all(holds.slice(0, 4).map((x) => x.captured)), "four concurrent repository rereads", 1_000);
    expect(Bun.peek.status(holds[4]!.captured)).toBe("pending");
    holds[0]!.release();
    await within(holds[4]!.captured, "fifth repository reread after one slot frees", 1_000);
  } finally {
    for (const hold of holds) hold.release();
    await draining;
  }

  // Batching in checkPendingRuns: two runs queued together publish in one change frame.
  const schedules = await Promise.all(repos.slice(0, 3).map((repo, i) => h.createSchedule({ name: `Batch ${i}`, repository: repo })));
  const runIds: number[] = [];
  for (const s of schedules) {
    const res = await h.call("POST", `/api/schedules/${s.id}/trigger`);
    runIds.push(res.body.occurrence.latestAttempt.run.id);
    h.fake.completeRun(runIds.at(-1)!, "success");
  }
  await h.app.drain();
  await listen();

  const holdFirst = h.fake.holdNext(`/repos/${repos[0]}/actions/runs/${runIds[0]}`);
  try {
    expect((await deliver(secret, "workflow_run", { repository: { full_name: repos[0] }, workflow_run: { id: runIds[0] } })).status).toBe(204);
    await holdFirst.captured;
    expect((await deliver(secret, "workflow_run", { repository: { full_name: repos[1] }, workflow_run: { id: runIds[1] } })).status).toBe(204);
    expect((await deliver(secret, "workflow_run", { repository: { full_name: repos[2] }, workflow_run: { id: runIds[2] } })).status).toBe(204);
  } finally {
    holdFirst.release();
    await h.app.drain();
  }

  await h.createSchedule({ name: "batch-sentinel", repository: repos[0] });
  const attemptFrames: Array<Array<{ resource: string; id?: number }>> = [];
  while (true) {
    const frame = await stream!.nextJson();
    const attempts = (frame.changes ?? []).filter((c: { resource: string }) => c.resource === "attempts");
    if (attempts.length) attemptFrames.push(attempts);
    if ((frame.changes ?? []).some((c: { resource: string }) => c.resource === "schedules")) break;
  }
  expect(attemptFrames.some((changes) =>
    changes.some((c) => c.id === schedules[1]!.id) && changes.some((c) => c.id === schedules[2]!.id),
  )).toBe(true);
});

import { afterEach, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadConfig } from "../src/config";
import { DEPLOY_STAGING, PROMOTE_PRODUCTION } from "../src/fake-github";
import { MINUTE, OPERATOR_TOKEN, REPOS, deliver, harness, requestsDuring, type Harness } from "./harness";

const COWTAIL = { COWTAIL_URL: "https://cowtail.example.com/", COWTAIL_TOKEN: "cts_source-token-0123456789", PUBLIC_URL: "https://scheduler.example.com" };

let h: Harness;
afterEach(() => h?.cleanup());

/** A harness whose Cowtail requests are recorded; `reply` answers each one. */
async function withCowtail(reply: () => Promise<Response> = async () => Response.json({ ok: true }, { status: 201 })) {
  const posts: { url: string; auth: string | null; body: any }[] = [];
  h = await harness({
    env: COWTAIL,
    fetch: (async (url: string, init: RequestInit) => {
      posts.push({ url, auth: new Headers(init.headers).get("authorization"), body: JSON.parse(init.body as string) });
      return reply();
    }) as typeof fetch,
  });
  return posts;
}

async function trigger() {
  const s = await h.createSchedule();
  await h.call("POST", `/api/schedules/${s.id}/trigger`);
  return s;
}

describe("Cowtail notifications", () => {
  test("a rejected dispatch posts one failure", async () => {
    const posts = await withCowtail();
    h.fake.faults.dispatch.push({ kind: "status", status: 422, body: { message: "Workflow does not have 'workflow_dispatch' trigger" } });
    const s = await trigger();
    await h.tick();
    expect(posts).toHaveLength(1);
    expect(posts[0]!).toEqual({
      url: "https://cowtail.example.com/api/items",
      auth: `Bearer ${COWTAIL.COWTAIL_TOKEN}`,
      body: {
        kind: "failure",
        urgency: "today",
        title: "Nightly did not start",
        body: expect.stringContaining("workflow_dispatch"),
        links: [{ label: "Schedule", url: `https://scheduler.example.com/?schedule=${s.id}` }],
        dedupeKey: expect.stringMatching(/^pipeline:dispatch_failed:\d+$/),
        context: { repository: "example-org/api", workflow: "nightly.yml", schedule: "Nightly" },
      },
    });
  });

  test("a rate-limited dispatch posts nothing, and its occurrence missing the window posts one fyi", async () => {
    const posts = await withCowtail();
    h.fake.faults.dispatch.push({ kind: "status", status: 429, headers: { "retry-after": "3600" } });
    const s = await trigger();
    await h.tick();
    expect(posts).toHaveLength(0);
    h.clock.advance(61 * MINUTE);
    await h.tick();
    await h.tick();
    expect(posts.map((p) => p.body)).toEqual([
      expect.objectContaining({ kind: "fyi", urgency: "whenever", title: "Nightly missed a run", dedupeKey: expect.stringMatching(/^pipeline:missed:\d+$/), links: [{ label: "Schedule", url: `https://scheduler.example.com/?schedule=${s.id}` }] }),
    ]);
  });

  test("a restart past the catch-up window posts one fyi counting the runs it missed", async () => {
    const posts = await withCowtail();
    const s = await h.createSchedule({ cron: "*/10 * * * *" });
    h.clock.set("2026-11-02T13:31:00Z");
    await h.restart();
    await h.tick();
    expect(h.fake.dispatchRequests).toHaveLength(1);
    expect(posts.map((p) => p.body)).toEqual([
      expect.objectContaining({ kind: "fyi", title: "Nightly missed 8 runs", links: [{ label: "Schedule", url: `https://scheduler.example.com/?schedule=${s.id}` }] }),
    ]);
  });

  test("a paused schedule resumed later posts nothing for the runs it skipped", async () => {
    const posts = await withCowtail();
    const s = await h.createSchedule({ cron: "*/10 * * * *" });
    await h.call("POST", `/api/schedules/${s.id}/pause`);
    h.clock.set("2026-11-02T13:31:00Z");
    await h.tick();
    await h.call("POST", `/api/schedules/${s.id}/resume`);
    await h.tick();
    h.clock.set("2026-11-02T13:40:05Z");
    await h.tick();
    expect(h.fake.dispatchRequests).toHaveLength(1);
    expect(posts).toHaveLength(0);
  });

  test("a restart with a pending attempt posts one needs_review", async () => {
    const posts = await withCowtail();
    const s = await h.createSchedule();
    const occurrence = await h.app.store.insertOccurrence(s.id, "manual", h.clock.t, "claimed", h.clock.t);
    const claim = await h.app.store.beginAttempt(occurrence!, h.clock.t);
    await h.restart();
    await h.restart();
    expect(posts.map((p) => p.body)).toEqual([
      expect.objectContaining({
        kind: "question",
        urgency: "today",
        title: "Nightly needs review",
        dedupeKey: `pipeline:needs_review:${claim!.attemptId}`,
        links: [{ label: "History", url: `https://scheduler.example.com/history?schedule=${s.id}` }],
      }),
    ]);
  });

  test("a run that fails posts one failure with its link, once", async () => {
    const posts = await withCowtail();
    await trigger();
    await h.tick();
    const run = h.fake.runs[0]!;
    run.status = "in_progress";
    await h.tick();
    run.status = "completed";
    run.conclusion = "failure";
    h.clock.advance(2 * MINUTE);
    await h.tick();
    h.clock.advance(2 * MINUTE);
    await h.tick();
    await h.app.store.recordWorkflowStatus((await h.history())[0].latestAttempt.id, "completed", "failure", h.clock.t);
    expect(posts.map((p) => p.body)).toEqual([
      expect.objectContaining({
        kind: "failure",
        urgency: "today",
        title: "Nightly failure",
        links: [expect.objectContaining({ label: "Run on GitHub", url: expect.stringContaining(`/runs/${run.id}`) }), expect.objectContaining({ label: "Schedule" })],
      }),
    ]);
  });

  test("a successful run posts nothing", async () => {
    const posts = await withCowtail();
    await trigger();
    const run = h.fake.runs[0]!;
    run.status = "completed";
    run.conclusion = "success";
    await h.tick();
    expect((await h.history())[0].latestAttempt.run).toMatchObject({ id: run.id });
    expect(posts).toHaveLength(0);
  });

  test("a completed run or deployment with a null conclusion still posts a failure", async () => {
    const posts = await withCowtail();
    await trigger();
    const run = h.fake.runs[0]!;
    run.status = "completed";
    run.conclusion = null;
    await h.tick();

    h.fake.setWorkflows(REPOS[0], [DEPLOY_STAGING]);
    const deployed = (await h.call("POST", "/api/releases/staging", { repository: REPOS[0] })).body.deployment;
    const deployRun = h.fake.runs.find((r) => r.id === deployed.run.id)!;
    deployRun.status = "completed";
    deployRun.conclusion = null;
    await h.tick();

    expect(posts.map((p) => p.body.title)).toEqual([
      "Nightly failed",
      `api: Deploy Staging ${deployed.sha.slice(0, 7)} failed`,
    ]);
  });

  test("a deployment Pipeline started that fails posts one failure naming its commit, found by polling after a restart or by its delivery", async () => {
    const posts = await withCowtail();
    h.fake.setWorkflows(REPOS[0], [DEPLOY_STAGING, PROMOTE_PRODUCTION]);
    const start = async (route: string) => (await h.call("POST", `/api/releases/${route}`, { repository: REPOS[0] })).body.deployment;
    const deployed = await start("staging");
    h.fake.completeRun(deployed.run.id);
    h.fake.ranCi(REPOS[0], deployed.sha);
    await h.tick();
    expect(posts).toHaveLength(0);

    const { sha, run } = await start("promote");
    await h.restart();
    h.fake.completeRun(run.id, "failure");
    await h.tick();
    h.clock.advance(2 * MINUTE);
    await h.tick();
    expect(posts.map((p) => p.body)).toEqual([
      {
        kind: "failure",
        urgency: "today",
        title: `api: Promote Production ${sha.slice(0, 7)} failure`,
        links: [{ label: "Run on GitHub", url: expect.stringContaining(`/runs/${run.id}`) }, { label: "Releases", url: "https://scheduler.example.com/releases?repository=example-org%2Fapi" }],
        dedupeKey: `pipeline:deployment_failed:${run.id}`,
        context: { repository: "example-org/api", workflow: "promote-production.yml" },
      },
    ]);

    const { secret } = (await h.call("POST", "/api/webhook")).body;
    const second = await start("promote");
    h.fake.completeRun(second.run.id, "failure");
    await deliver(h, secret, "workflow_run", { repository: { full_name: REPOS[0] }, workflow_run: { id: second.run.id, status: "completed", event: "workflow_dispatch" } });
    await h.app.drain();
    expect(posts.map((p) => p.body.dedupeKey)).toEqual([run.id, second.run.id].map((id) => `pipeline:deployment_failed:${id}`));
  });

  test("a promotion whose start got no answer from GitHub is found by its title, and its failure is posted", async () => {
    const posts = await withCowtail();
    h.fake.setWorkflows(REPOS[0], [DEPLOY_STAGING, PROMOTE_PRODUCTION]);
    const start = (route: string) => h.call("POST", `/api/releases/${route}`, { repository: REPOS[0] });
    const deployed = (await start("staging")).body.deployment;
    h.fake.completeRun(deployed.run.id);
    h.fake.ranCi(REPOS[0], deployed.sha);
    // An earlier promotion of the same commit has the same title.
    const earlier = (await start("promote")).body.deployment.run.id;
    h.fake.completeRun(earlier);
    await h.tick();

    h.fake.faults.dispatch.push({ kind: "create-then-status", status: 502 });
    expect((await start("promote")).status).toBe(502);
    const lost = h.fake.runs.at(-1)!;
    expect(lost.id).not.toBe(earlier);
    await h.restart();
    await h.tick();
    h.fake.completeRun(lost.id, "failure");
    h.clock.advance(2 * MINUTE);
    await h.tick();
    expect(posts.map((p) => p.body.dedupeKey)).toEqual([`pipeline:deployment_failed:${lost.id}`]);

    // A start that never reached a run is given up.
    h.fake.faults.dispatch.push({ kind: "status", status: 502 });
    expect((await start("promote")).status).toBe(502);
    for (let i = 0; i < 12; i++) {
      h.clock.advance(2 * MINUTE);
      await h.tick();
    }
    h.clock.advance(2 * MINUTE);
    const requests = await requestsDuring(h.fake, () => h.tick());
    expect(requests.filter((r) => r.includes("promote-production.yml"))).toEqual([]);
    expect(posts).toHaveLength(1);
  });

  test("a failing Cowtail is logged without its token, and the tick completes", async () => {
    const posts = await withCowtail(() => Promise.reject(new Error(`connect failed for ${COWTAIL.COWTAIL_TOKEN}`)));
    h.fake.faults.dispatch.push({ kind: "status", status: 422 });
    await trigger();
    await h.tick();
    expect((await h.history())[0].latestAttempt.dispatch.state).toBe("rejected");
    expect(posts).toHaveLength(1);
    expect(h.logs.filter((l) => l.includes("Cowtail notification failed"))).toHaveLength(1);
    expect(h.logs.join("\n")).not.toContain(COWTAIL.COWTAIL_TOKEN);
  });

  test("a throwing listener does not fail the write", async () => {
    h = await harness();
    h.app.store.onOutcome = () => {
      throw new Error("listener broke");
    };
    h.fake.faults.dispatch.push({ kind: "status", status: 422 });
    await trigger();
    expect((await h.history())[0].latestAttempt.dispatch.state).toBe("rejected");
  });
});

describe("Cowtail configuration", () => {
  const base = { OPERATOR_TOKEN, FAKE_GITHUB: "1" };

  test("both settings, neither, or one", () => {
    expect(loadConfig(base).cowtail).toBeNull();
    expect(loadConfig({ ...base, ...COWTAIL }).cowtail).toEqual({ url: "https://cowtail.example.com", token: COWTAIL.COWTAIL_TOKEN, publicUrl: "https://scheduler.example.com" });
    expect(() => loadConfig({ ...base, COWTAIL_URL: COWTAIL.COWTAIL_URL })).toThrow("also set COWTAIL_TOKEN (or COWTAIL_TOKEN_FILE)");
    expect(() => loadConfig({ ...base, COWTAIL_TOKEN: COWTAIL.COWTAIL_TOKEN })).toThrow("also set COWTAIL_URL");
    expect(() => loadConfig({ ...base, COWTAIL_URL: "http://cowtail.example.com", COWTAIL_TOKEN: "x" })).toThrow("COWTAIL_URL must be an https URL");
  });

  test("COWTAIL_TOKEN_FILE", async () => {
    h = await harness();
    const file = join(h.dir, "cowtail-token");
    writeFileSync(file, `${COWTAIL.COWTAIL_TOKEN}\n`);
    expect(loadConfig({ ...base, COWTAIL_URL: COWTAIL.COWTAIL_URL, COWTAIL_TOKEN_FILE: file }).cowtail?.token).toBe(COWTAIL.COWTAIL_TOKEN);
  });
});

/** The demo world, with only its Relay notifications recorded. */
async function withRelay() {
  const posts: any[] = [];
  h = await harness({ demo: true, env: COWTAIL, fetch: (async (_url, init) => {
    const item = JSON.parse(String(init?.body));
    if (item.dedupeKey?.startsWith("pipeline:relay:")) posts.push(item);
    return Response.json({});
  }) as typeof fetch });
  return posts;
}

test("Relay connections alert on the second failed check in a row", async () => {
  const posts = await withRelay();
  for (const state of ["offline", "healthy", "offline"] as const) {
    h.fake.relay.state = state;
    await h.tick();
  }
  expect(posts).toEqual([]);
  await h.tick();
  expect(posts.map(p => p.title)).toEqual(["Relay connections interrupted"]);
});

test("Relay incidents persist across repeated checks and recover only from a fresh snapshot", async () => {
  const posts = await withRelay();
  await h.tick();
  await h.tick();
  expect(posts.map(p => p.kind)).toEqual(["failure", "failure", "failure", "failure"]);
  h.fake.relay.state = "offline";
  await h.tick();
  await h.restart();
  await h.tick();
  await h.tick();
  expect(posts).toHaveLength(4);
  h.fake.relay.state = "healthy";
  await h.tick();
  await h.tick();
  expect(posts.slice(4).map(p => p.kind)).toEqual(["fyi", "fyi", "fyi", "fyi"]);
  expect(new Set(posts.map(p => p.dedupeKey)).size).toBe(8);
});

test("CowtailNotifier cancels response bodies on every response and caps concurrent POSTs at 4", async () => {
  let cancelled = 0;
  let waitForCancel: { target: number; done: ReturnType<typeof Promise.withResolvers<void>> } | null = null;
  const untilCancelled = (target: number) => {
    if (cancelled >= target) return Promise.resolve();
    const done = Promise.withResolvers<void>();
    waitForCancel = { target, done };
    return done.promise;
  };
  const gates: ReturnType<typeof Promise.withResolvers<Response>>[] = [];
  const makeResponse = (status: number) =>
    new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array([123, 125]));
        },
        cancel() {
          cancelled++;
          if (waitForCancel && cancelled >= waitForCancel.target) {
            const { done } = waitForCancel;
            waitForCancel = null;
            done.resolve();
          }
        },
      }),
      { status },
    );

  h = await harness({
    env: COWTAIL,
    fetch: (async (_url: string, _init?: RequestInit) => {
      const gate = Promise.withResolvers<Response>();
      gates.push(gate);
      return gate.promise;
    }) as typeof fetch,
  });

  const emit = (id: number) =>
    h.app.store.onOutcome?.({
      type: "dispatch_failed",
      scheduleId: id,
      schedule: `S${id}`,
      repository: REPOS[0],
      workflow: "nightly.yml",
      occurrenceId: id,
      attemptId: id,
      state: "rejected",
      error: "boom",
    });

  for (let i = 1; i <= 6; i++) emit(i);
  expect(gates).toHaveLength(4);
  expect(h.logs.filter((l) => l.includes("too many in flight"))).toHaveLength(2);

  const fourCancelled = untilCancelled(4);
  gates[0]!.resolve(makeResponse(201));
  gates[1]!.resolve(makeResponse(500));
  gates[2]!.resolve(makeResponse(201));
  gates[3]!.resolve(makeResponse(201));
  await fourCancelled;
  expect(cancelled).toBe(4);

  // Once slots free up, a new notification is sent and its body is cancelled too.
  emit(7);
  expect(gates).toHaveLength(5);
  const fiveCancelled = untilCancelled(5);
  gates[4]!.resolve(makeResponse(201));
  await fiveCancelled;
  expect(cancelled).toBe(5);
});

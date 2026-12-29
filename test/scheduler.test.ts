import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { DEPLOY_STAGING } from "../src/fake-github";
import { GitHubClient } from "../src/github";
import { MINUTE, REPOS, harness, within, type Harness } from "./harness";

let h: Harness;
afterEach(() => h?.cleanup());

describe("dispatch", () => {
  test("scheduled and manual triggers share one dispatch path and expose run and workflow status separately", async () => {
    h = await harness({ start: "2026-11-02T02:55:00Z" });
    const api = await h.createSchedule({ name: "API nightly", repository: REPOS[0], inputs: { suite: "full", shards: 4 } });
    h.fake.setWorkflows(REPOS[1], [{ name: "Build", path: ".github/workflows/build.yaml", content: "on: workflow_dispatch" }]);
    const web = await h.createSchedule({ name: "Web build", repository: REPOS[1], workflow: "build.yaml", ref: "release/1.2", cron: "0 0 1 1 *" });

    h.clock.set("2026-11-02T03:00:05Z");
    await h.tick();
    const manual = await h.call("POST", `/api/schedules/${web.id}/trigger`);
    expect(manual.status).toBe(201);

    expect(h.fake.dispatchRequests).toEqual([
      { repository: REPOS[0], workflow: "nightly.yml", ref: "main", inputs: { suite: "full", shards: 4 } },
      { repository: REPOS[1], workflow: "build.yaml", ref: "release/1.2", inputs: {} },
    ]);
    const [scheduled] = await h.history(api.id);
    const [run1, run2] = h.fake.runs;
    expect(scheduled).toMatchObject({
      trigger: "scheduled",
      scheduledAt: "2026-11-02T03:00:00.000Z",
      summary: { label: "Accepted" },
      latestAttempt: { dispatch: { state: "accepted" }, run: { id: run1!.id, url: `${h.fake.url}/${REPOS[0]}/actions/runs/${run1!.id}` } },
    });
    expect(manual.body.occurrence).toMatchObject({ trigger: "manual", latestAttempt: { dispatch: { state: "accepted" }, run: { id: run2!.id } } });

    h.fake.completeRun(run1!.id, "failure");
    h.clock.advance(MINUTE + 1000);
    await h.tick();
    const [after] = await h.history(api.id);
    expect(after.latestAttempt.dispatch.state).toBe("accepted");
    expect(after.latestAttempt.workflow).toMatchObject({ status: "completed", conclusion: "failure", label: "Failure" });
  });
});

test("an idle tick excludes future schedules and claims a run at its exact boundary", async () => {
  h = await harness({ start: "2026-11-02T02:59:59Z" });
  const due = await h.createSchedule();
  for (let i = 0; i < 20; i++) await h.createSchedule({ name: `Later ${i}`, cron: "0 4 * * *" });
  const store = h.app.store;
  await h.tick(); // saves the counts of the GitHub requests made so far
  const before = await h.writes();
  expect(await store.enabledScheduleIds(h.clock.t)).toEqual([]);
  await h.tick();
  expect(await h.writes()).toBe(before);

  h.clock.advance(1_000);
  expect(await store.enabledScheduleIds(h.clock.t)).toEqual([due.id]);
  await h.tick();
  expect(h.fake.dispatchRequests).toHaveLength(1);
  expect(await store.enabledScheduleIds(h.clock.t)).toEqual([]);

  // Repair a missing due time without replaying the occurrence.
  await store.advanceCursor(due.id, h.clock.t, null);
  h.clock.advance(1_000);
  expect(await store.enabledScheduleIds(h.clock.t)).toEqual([due.id]);
  await h.tick();
  expect((await store.getSchedule(due.id))?.nextRunAt).toBe(Date.parse("2026-11-03T03:00:00Z"));
  expect(h.fake.dispatchRequests).toHaveLength(1);
});

test("a held workflow poll cannot delay or duplicate the next scheduled dispatch", async () => {
  h = await harness({ start: "2026-11-02T02:59:55Z" });
  const schedule = await h.createSchedule();
  const manual = await h.call("POST", `/api/schedules/${schedule.id}/trigger`);
  const runId = manual.body.occurrence.latestAttempt.run.id;
  const path = `/repos/${REPOS[0]}/actions/runs/${runId}`;
  const hold = h.fake.holdNext(path);
  const polling = h.tick();
  try {
    await hold.captured;
    h.clock.advance(5_000);
    await h.tick();
    await h.tick();
    expect(h.fake.dispatchRequests).toHaveLength(2);
    expect(h.fake.requests.filter((r) => r === "GET " + path)).toHaveLength(1);
    expect((await h.history(schedule.id)).map((o) => o.trigger)).toEqual(["scheduled", "manual"]);
  } finally {
    hold.release();
    await polling;
  }
  expect((await h.history(schedule.id))[1].latestAttempt.workflow.status).toBe("queued");
});

test("a due dispatch takes the next free GitHub slot ahead of queued list reads", async () => {
  const repositories = Array.from({ length: 10 }, (_, i) => `example-org/repo-${i}`);
  h = await harness({ repositories, start: "2026-11-02T02:59:55Z" });
  const schedule = await h.createSchedule({ repository: repositories[0] });
  await h.call("POST", `/api/schedules/${schedule.id}/trigger`); // warm dispatch credentials
  h.fake.concurrencyLimit = 8;
  const holds = repositories.slice(0, 8).map((repo) => h.fake.holdNext(`/repos/${repo}/actions/runs`));
  const listing = h.call("GET", "/api/runs");
  try {
    await Promise.all(holds.map((hold) => hold.captured));
    h.clock.advance(5_000);
    const offset = h.fake.requests.length;
    const dispatch = spyOn(GitHubClient.prototype, "dispatch");
    const due = h.tick();
    const queued = Promise.withResolvers<void>();
    // Observe dispatch after its warm credential promises have run, before freeing a slot.
    const check = setInterval(() => {
      if (dispatch.mock.calls.length) queued.resolve();
    }, 10);
    try {
      await within(queued.promise, "the due dispatch to queue");
    } finally {
      clearInterval(check);
      dispatch.mockRestore();
    }
    holds[0]!.release();
    await due;
    expect(h.fake.requests[offset]).toBe(`POST /repos/${repositories[0]}/actions/workflows/nightly.yml/dispatches`);
  } finally {
    for (const hold of holds) hold.release();
    expect((await listing).body.unavailable).toEqual([]);
  }
});

describe("occurrence ownership", () => {
  test("duplicate and overlapping ticks across processes dispatch an occurrence once", async () => {
    h = await harness({ start: "2026-11-02T02:55:00Z" });
    await h.createSchedule();
    const other = await h.start();
    h.clock.set("2026-11-02T03:00:05Z");
    await Promise.all([h.tick(), other.tick(), h.tick()]);
    await h.tick();
    expect(h.fake.dispatchRequests).toHaveLength(1);
    expect(await h.history()).toHaveLength(1);
  });

  test("a repeated autumn wall-clock slot dispatches once across ticks", async () => {
    h = await harness({ start: "2026-11-01T04:00:00Z" });
    await h.createSchedule({ cron: "30 1 * * *", timezone: "America/New_York" });
    for (const t of ["2026-11-01T05:30:05Z", "2026-11-01T06:00:05Z", "2026-11-01T06:30:05Z"]) {
      h.clock.set(t);
      await h.tick();
    }
    expect((await h.history()).map((o) => o.scheduledAt)).toEqual(["2026-11-01T05:30:00.000Z"]);
  });
});

describe("restart recovery", () => {
  test.each([
    {
      name: "dispatches the latest missed occurrence within 30 minutes and skips older ones",
      cron: "*/10 * * * *",
      restartAt: "2026-11-02T12:25:00Z",
      expected: [
        { scheduledAt: "2026-11-02T12:20:00.000Z", status: "attempted" },
        { scheduledAt: "2026-11-02T12:10:00.000Z", status: "skipped" },
      ],
      dispatches: 1,
    },
    {
      name: "skips an occurrence more than 30 minutes late",
      cron: "0 * * * *",
      restartAt: "2026-11-02T13:31:00Z",
      expected: [{ scheduledAt: "2026-11-02T13:00:00.000Z", status: "skipped" }],
      dispatches: 0,
    },
  ])("$name", async ({ cron, restartAt, expected, dispatches }) => {
    h = await harness({ start: "2026-11-02T12:00:00Z" });
    const s = await h.createSchedule({ cron });
    await h.app.close();
    h.clock.set(restartAt);
    await h.restart();
    await h.tick();
    expect((await h.history()).map((o) => ({ scheduledAt: o.scheduledAt, status: o.status }))).toEqual([...expected]);
    expect(h.fake.dispatchRequests).toHaveLength(dispatches);
    const { schedule } = (await h.call("GET", `/api/schedules/${s.id}`)).body;
    expect(Date.parse(schedule.nextRunAt)).toBeGreaterThan(h.clock.t);
  });

  test("advances cursor and recomputes nextRunAt after downtime longer than 7 days without re-scanning", async () => {
    h = await harness({ start: "2026-11-01T02:00:00Z" });
    const s = await h.createSchedule({ cron: "0 3 1 * *" });
    expect(s.nextRunAt).toBe("2026-11-01T03:00:00.000Z");
    await h.app.close();
    h.clock.set("2026-11-09T04:00:00Z");
    await h.restart();
    await h.tick();

    expect(h.fake.dispatchRequests).toHaveLength(0);
    expect(await h.history(s.id)).toEqual([]);
    const stored = await h.app.store.getSchedule(s.id);
    expect(stored).toMatchObject({
      cursorAt: Date.parse("2026-11-09T04:00:00Z"),
      nextRunAt: Date.parse("2026-12-01T03:00:00Z"),
    });
    const { schedule } = (await h.call("GET", `/api/schedules/${s.id}`)).body;
    expect(schedule.nextRunAt).toBe("2026-12-01T03:00:00.000Z");
    expect(h.logs.map((line) => JSON.parse(line))).toContainEqual(
      expect.objectContaining({
        level: "warn",
        msg: "Skipped missed occurrences beyond lookback window",
        scheduleId: s.id,
        nextRunAt: "2026-11-01T03:00:00.000Z",
      }),
    );

    const before = await h.writes();
    h.clock.advance(MINUTE);
    expect(await h.app.store.enabledScheduleIds(h.clock.t)).toEqual([]);
    await h.tick();
    expect(await h.writes()).toBe(before);
  });
});

describe("schedule changes", () => {
  test("pause stops dispatches and resume starts at the next future occurrence", async () => {
    h = await harness({ start: "2026-11-02T12:00:00Z" });
    const s = await h.createSchedule({ cron: "*/10 * * * *" });
    expect((await h.call("POST", `/api/schedules/${s.id}/pause`)).body.schedule).toMatchObject({ enabled: false, nextRunAt: null, state: { label: "Paused" } });
    h.clock.set("2026-11-02T12:15:00Z");
    await h.tick();
    const resumed = (await h.call("POST", `/api/schedules/${s.id}/resume`)).body.schedule;
    expect(resumed).toMatchObject({ enabled: true, nextRunAt: "2026-11-02T12:20:00.000Z" });
    await h.tick();
    expect(h.fake.dispatchRequests).toHaveLength(0);
    h.clock.set("2026-11-02T12:20:05Z");
    await h.tick();
    expect((await h.history()).map((o) => o.scheduledAt)).toEqual(["2026-11-02T12:20:00.000Z"]);
  });

  test("a paused schedule does not retry a rate-limited occurrence, and resuming drops it", async () => {
    h = await harness({ start: "2026-11-02T12:00:00Z" });
    const s = await h.createSchedule({ cron: "*/10 * * * *" });
    h.fake.faults.dispatch.push({ kind: "status", status: 429, headers: { "retry-after": "60" } });
    h.clock.set("2026-11-02T12:10:05Z");
    await h.tick();
    await h.call("POST", `/api/schedules/${s.id}/pause`);
    h.clock.set("2026-11-02T12:12:00Z");
    await h.tick();
    await h.call("POST", `/api/schedules/${s.id}/resume`);
    await h.tick();
    expect(h.fake.dispatchRequests).toHaveLength(1);
    expect((await h.history()).map((o) => o.status)).toEqual(["skipped"]);
  });

  test("editing timing restarts from now; other edits apply to the next dispatch", async () => {
    h = await harness({ start: "2026-11-02T12:00:00Z" });
    const s = await h.createSchedule({ cron: "0 13 * * *" });
    const fields = { name: s.name, repository: s.repository, workflow: s.workflow, ref: s.ref, cron: s.cron, timezone: s.timezone };

    const retimed = await h.call("PUT", `/api/schedules/${s.id}`, { ...fields, cron: "30 14 * * *", timezone: "Europe/Berlin" });
    expect(retimed.body.schedule).toMatchObject({ nextRunAt: "2026-11-02T13:30:00.000Z", nextRunLocal: "2026-11-02 14:30 Europe/Berlin" });

    await h.call("PUT", `/api/schedules/${s.id}`, { ...fields, cron: "30 14 * * *", timezone: "Europe/Berlin", ref: "release", inputs: { dry_run: true } });
    h.clock.set("2026-11-02T13:30:05Z");
    await h.tick();
    expect(h.fake.dispatchRequests).toEqual([{ repository: s.repository, workflow: s.workflow, ref: "release", inputs: { dry_run: true } }]);
  });
});

test.each([0, 31])("recovery keeps the newest 50 skips when the last run is %i minutes late", async (late) => {
  h = await harness();
  const schedule = await h.createSchedule({ cron: "0 * * * *" });
  h.clock.advance((52 * 60 + late) * MINUTE);
  await h.tick();
  const skipped = (await h.history(schedule.id)).filter((o) => o.status === "skipped");
  expect(skipped).toHaveLength(50);
  const newest = h.clock.now() - (late || 60) * MINUTE;
  expect(skipped[0].scheduledAt).toBe(new Date(newest).toISOString());
  expect(skipped.at(-1).scheduledAt).toBe(new Date(newest - 49 * 60 * MINUTE).toISOString());
  expect(h.fake.runs).toHaveLength(late ? 0 : 1);
  expect(h.logs.map((line) => JSON.parse(line))).toContainEqual(expect.objectContaining({ msg: "Skipped missed occurrences", count: late ? 52 : 51, recorded: 50 }));
});

test("a repeated manual trigger at the same instant conflicts without another dispatch", async () => {
  h = await harness();
  const schedule = await h.createSchedule();
  const trigger = () => h.call("POST", `/api/schedules/${schedule.id}/trigger`);
  expect((await trigger()).status).toBe(201);
  expect((await trigger()).status).toBe(409);
  expect(h.fake.dispatchRequests).toHaveLength(1);
});

test("an unknown attempt stops automatic reconciliation after ten checks", async () => {
  h = await harness();
  const schedule = await h.createSchedule();
  h.fake.faults.dispatch.push({ kind: "status", status: 500 });
  const trigger = await h.call("POST", `/api/schedules/${schedule.id}/trigger`);
  expect(trigger.body.occurrence.latestAttempt.dispatch.state).toBe("unknown");
  const checks = () => h.fake.requests.filter((r) => r.endsWith("/actions/workflows/nightly.yml/runs")).length;
  for (let i = 1; i <= 11; i++) {
    h.clock.advance(MINUTE);
    await h.tick();
    expect(checks()).toBe(Math.min(i, 10));
  }
  expect(h.fake.dispatchRequests).toHaveLength(1);
});

test("maintenance prunes deployments past 48h or unlinked lookup limits while keeping active ones", async () => {
  h = await harness({ start: "2026-11-02T00:00:00Z" });
  h.fake.setWorkflows(REPOS[0], [DEPLOY_STAGING]);
  const [shaAged, shaUnlinked, shaFresh] = [
    h.fake.commit(REPOS[0], "Aged deployment"),
    h.fake.commit(REPOS[0], "Unlinked deployment"),
    h.fake.commit(REPOS[0], "Fresh deployment"),
  ];
  const rows = () => h.sql(`SELECT title, run_id AS "runId", checks FROM deployments ORDER BY id`);

  const aged = await h.call("POST", "/api/releases/staging", { repository: REPOS[0], sha: shaAged });
  expect(aged.status).toBe(202);
  h.fake.faults.dispatch.push({ kind: "status", status: 502 });
  expect((await h.call("POST", "/api/releases/staging", { repository: REPOS[0], sha: shaUnlinked })).status).toBe(502);

  // First 9 polling passes keep both the linked deployment and the unlinked deployment within bounds.
  for (let i = 0; i < 9; i++) {
    h.clock.advance(2 * MINUTE);
    await h.tick();
  }
  expect(await rows()).toEqual([
    { title: `Deploy Staging ${shaAged}`, runId: aged.body.deployment.run.id, checks: 9 },
    { title: `Deploy Staging ${shaUnlinked}`, runId: null, checks: 9 },
  ]);

  // The 10th pass exhausts unlinked lookups and prunes the unlinked row, while the linked row stays tracked.
  h.clock.advance(2 * MINUTE);
  await h.tick();
  expect(await rows()).toEqual([
    { title: `Deploy Staging ${shaAged}`, runId: aged.body.deployment.run.id, checks: 10 },
  ]);

  const fresh = await h.call("POST", "/api/releases/staging", { repository: REPOS[0], sha: shaFresh });
  expect(fresh.status).toBe(202);

  // At the exact 48h boundary, the older linked deployment is still within bounds.
  h.clock.set("2026-11-04T00:00:00Z");
  await h.tick();
  expect((await rows()).map((r) => r.title)).toEqual([
    `Deploy Staging ${shaAged}`,
    `Deploy Staging ${shaFresh}`,
  ]);

  // Past 48h, the aged deployment is pruned while the newer active deployment remains.
  h.clock.advance(2 * MINUTE);
  await h.tick();
  expect(await rows()).toEqual([
    { title: `Deploy Staging ${shaFresh}`, runId: fresh.body.deployment.run.id, checks: 2 },
  ]);
});

test("advance computes due occurrences outside the write lock and re-checks concurrent pause or timing edits inside the transaction", async () => {
  h = await harness({ start: "2026-11-02T12:00:00Z" });
  const paused = await h.createSchedule({ name: "PausedRace", cron: "*/10 * * * *" });
  const retimed = await h.createSchedule({ name: "RetimedRace", cron: "*/10 * * * *" });
  h.clock.set("2026-11-02T12:15:00Z");

  const { store } = h.app;
  const origLocked = store.locked.bind(store);
  const origGet = store.getSchedule.bind(store);
  let lockDepth = 0;
  let unlockedReads = 0;
  let mutatedPaused = false;
  let mutatedRetimed = false;
  const lockSpy = spyOn(store, "locked").mockImplementation(async (fn) => {
    lockDepth++;
    try {
      return await origLocked(fn);
    } finally {
      lockDepth--;
    }
  });
  const getSpy = spyOn(store, "getSchedule").mockImplementation(async (id) => {
    const row = await origGet(id);
    if (lockDepth === 0 && row) {
      unlockedReads++;
      if (id === paused.id && !mutatedPaused) {
        mutatedPaused = true;
        await h.sql("UPDATE schedules SET enabled = 0, next_run_at = NULL WHERE id = ?", paused.id);
      }
      if (id === retimed.id && !mutatedRetimed) {
        mutatedRetimed = true;
        // Move cron to */5 (due at 12:15 instead of 12:10) while keeping cursorAt at 12:00.
        await h.sql("UPDATE schedules SET cron = '*/5 * * * *' WHERE id = ?", retimed.id);
      }
    }
    return row;
  });
  try {
    await h.tick();
  } finally {
    getSpy.mockRestore();
    lockSpy.mockRestore();
  }

  expect(unlockedReads).toBe(2);
  expect(await h.history(paused.id)).toEqual([]);
  const retimedHistory = await h.history(retimed.id);
  expect(retimedHistory.map((o) => ({ scheduledAt: o.scheduledAt, status: o.status }))).toEqual([
    { scheduledAt: "2026-11-02T12:15:00.000Z", status: "attempted" },
    { scheduledAt: "2026-11-02T12:10:00.000Z", status: "skipped" },
    { scheduledAt: "2026-11-02T12:05:00.000Z", status: "skipped" },
  ]);
});

test("pollRuns bounds concurrency to 4 workers and stops starting new iterations after app.leave()", async () => {
  h = await harness({ start: "2026-11-02T00:00:00Z" });
  const runIds: number[] = [];
  for (let i = 0; i < 6; i++) {
    const s = await h.createSchedule({ name: `Poll ${i}`, cron: "0 0 1 1 *" });
    const res = await h.call("POST", `/api/schedules/${s.id}/trigger`);
    runIds.push(res.body.occurrence.latestAttempt.run.id);
  }
  const holds = runIds.map((id) => h.fake.holdNext(`/repos/${REPOS[0]}/actions/runs/${id}`));
  const polling = h.tick();
  try {
    await within(Promise.all(holds.slice(0, 4).map((x) => x.captured)), "four concurrent run polls", 1_000);
    expect(Bun.peek.status(holds[4]!.captured)).toBe("pending");
    expect(Bun.peek.status(holds[5]!.captured)).toBe("pending");

    // Releasing one frees a slot for the 5th while the 6th waits; calling leave() prevents the 6th from starting.
    holds[0]!.release();
    await within(holds[4]!.captured, "fifth run poll after first finishes", 1_000);
    expect(Bun.peek.status(holds[5]!.captured)).toBe("pending");

    h.app.leave();
    for (const hold of holds.slice(1, 5)) hold.release();
    await polling;
    expect(Bun.peek.status(holds[5]!.captured)).toBe("pending");
  } finally {
    for (const hold of holds) hold.release();
    await polling;
  }
});

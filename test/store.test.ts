import { afterEach, expect, spyOn, test } from "bun:test";
import { stripNul } from "../src/database";
import { scheduleViews } from "../src/projection";
import { CHANGES_KEPT, DAY_MS } from "../src/store";
import { StoreCore } from "../src/store-core";
import { MINUTE, POSTGRES, REPOS, deliver, firstView, harness, tickAndDrain, type Harness } from "./harness";

let h: Harness;
afterEach(() => h?.cleanup());

test("a write made during a transaction that rolls back is kept, and only it is logged", async () => {
  h = await harness();
  const { store } = h.app;
  const now = h.clock.now();
  await store.insertSession("kept", "old", now + MINUTE, now);
  const before = await store.revision();
  const wrote = Promise.withResolvers<void>();
  const fail = Promise.withResolvers<never>();
  const undone = store.locked(async () => {
    await store.addReleaseRepository(REPOS[0], h.clock.now());
    wrote.resolve();
    await fail.promise;
  });
  await wrote.promise;
  // Queue the write itself before rollback. Inserting a session would first await expired-session cleanup.
  const kept = Promise.all([store.updateSessionIdentity("kept", "new", now), store.addReleaseRepository(REPOS[1], now)]);
  fail.reject(new Error("rolled back"));
  await expect(undone).rejects.toThrow("rolled back");
  await kept;
  expect(await store.getSession("kept", now)).toEqual({ identity: "new", expiresAt: now + MINUTE });
  expect(await store.listReleaseRepositories()).toEqual([REPOS[1]]);
  expect(await store.changesBetween(before, await store.revision())).toEqual([{ resource: "releases", repository: REPOS[1] }]);
});

test("the change log keeps its newest entries and no more", async () => {
  h = await harness();
  const { store } = h.app;
  await store.record(Array.from({ length: CHANGES_KEPT }, (_, id) => ({ resource: "runs", id })));
  await store.record([{ resource: "tokens" }, { resource: "schedules" }]);
  const newest = await store.revision();
  expect(await h.sql("SELECT COUNT(*) AS n, MIN(revision) AS oldest, MAX(revision) AS newest FROM changes")).toEqual([{ n: CHANGES_KEPT, oldest: newest - CHANGES_KEPT + 1, newest }]);
});

test("a database from the release before the change log opens with every row", async () => {
  h = await harness({ demo: true, sqlite: true });
  const tables = (await h.sql("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT IN ('changes', 'change_counter', 'copies') ORDER BY name")).map((t) => t.name as string);
  const rows = async () => Object.fromEntries(await Promise.all(tables.map(async (table) => [table, await h.sql(`SELECT * FROM "${table}"`)])));
  await h.sql("DROP TABLE changes; DROP TABLE change_counter; DROP TABLE copies;");
  await h.rewindSqlite(17);
  const before = await rows();
  expect(before.schedules!.length).toBeGreaterThan(0);
  await h.restart();
  expect(await rows()).toMatchObject(before);
  expect(await h.app.store.revision()).toBe(0);
});

test("a database a later release has been at opens, works and keeps its number", async () => {
  h = await harness();
  await h.sql(POSTGRES ? "INSERT INTO migrations (version) VALUES (999)" : "PRAGMA user_version = 999");
  await h.restart();
  const s = await h.createSchedule();
  expect((await h.call("GET", `/api/schedules/${s.id}`)).status).toBe(200);
  expect(await h.sql(POSTGRES ? "SELECT MAX(version) AS user_version FROM migrations" : "PRAGMA user_version")).toEqual([{ user_version: 999 }]);
});

test("a sign-in past the limit is refused instead of evicting pending sign-ins, and expired entries are dropped first", async () => {
  h = await harness();
  const { store } = h.app;
  const now = h.clock.now();
  await store.saveSignIn("handoff", "other", "{}", now + 1, now, 2);
  await store.saveSignIn("login", "expired", "expired", now - 1, now, 2);
  const saved = [
    await store.saveSignIn("login", "first", "first", now + 10, now, 2),
    await store.saveSignIn("login", "second", "second", now + 11, now, 2),
    await store.saveSignIn("login", "third", "third", now + 12, now, 2),
  ];
  expect(await h.sql("SELECT key_hash FROM sign_ins ORDER BY expires_at")).toEqual([{ key_hash: "other" }, { key_hash: "first" }, { key_hash: "second" }]);
  expect(saved).toEqual([true, true, false]);
  expect(await store.saveSignIn("login", "third", "third", now + 20, now + 10, 2)).toBe(true);
  expect(await h.sql("SELECT key_hash FROM sign_ins ORDER BY expires_at")).toEqual([{ key_hash: "second" }, { key_hash: "third" }]);
});

test("stripNul replaces NUL bytes with U+FFFD and leaves clean text intact", () => {
  expect(stripNul("a\0b\0c")).toBe("a\ufffdb\ufffdc");
  expect(stripNul("\0")).toBe("\ufffd");
  expect(stripNul("plain text")).toBe("plain text");
  expect(stripNul("")).toBe("");
});

test("listOccurrences, attemptsFor, and scheduleViews handle more than 500 IDs through entries()", async () => {
  h = await harness();
  const { store } = h.app;
  const now = h.clock.now();
  const total = 550;
  await h.sql(
    `INSERT INTO schedules (name, repository, workflow, ref, inputs, cron, timezone, enabled, cursor_at, next_run_at, created_at, updated_at)
     WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${total})
     SELECT 'bulk-' || i, '${REPOS[0]}', 'nightly.yml', 'main', '{}', '0 3 * * *', 'UTC', 1, ${now}, ${now}, ${now}, ${now} FROM n`,
  );
  await h.sql(
    `INSERT INTO occurrences (schedule_id, kind, scheduled_at, status, created_at)
     SELECT id, 'scheduled', ${now}, 'attempted', ${now} FROM schedules`,
  );
  const request = JSON.stringify({ repository: REPOS[0], workflow: "nightly.yml", ref: "main", inputs: {} });
  await h.sql(
    `INSERT INTO attempts (occurrence_id, state, request, created_at)
     SELECT id, 'accepted', '${request}', ${now} FROM occurrences`,
  );

  const schedules = await store.listSchedules();
  expect(schedules).toHaveLength(total);
  const scheduleIds = schedules.map((s) => s.id);
  const occurrences = await store.listOccurrences({ scheduleIds, limit: total + 10 });
  expect(occurrences).toHaveLength(total);

  const occurrenceIds = occurrences.map((o) => o.id);
  const attempts = await store.attemptsFor(occurrenceIds);
  expect(attempts).toHaveLength(total);

  const views = await scheduleViews(store, schedules);
  expect(views).toHaveLength(total);
  expect(views.every((v) => v.lastOccurrence?.latestAttempt?.dispatch.state === "accepted")).toBe(true);
});

test("readStart advances strictly past saved checkedAt and remember ignores equal or earlier checkedAt", async () => {
  h = await harness();
  const { store, source } = h.app;
  const now = h.clock.now();
  const firstStart = await store.readStart("runs", REPOS[0], now);
  expect(firstStart).toBe(now);

  // Two concurrent reads starting at the same millisecond: once one saves, an equal-ms or older write must not overwrite it.
  await store.remember(source, "runs", REPOS[0], { checkedAt: new Date(firstStart).toISOString(), tag: "newer" } as any, { active: false, outdated: false });
  await store.remember(source, "runs", REPOS[0], { checkedAt: new Date(firstStart).toISOString(), tag: "stale-equal" } as any, { active: false, outdated: false });
  await store.remember(source, "runs", REPOS[0], { checkedAt: new Date(firstStart - 1).toISOString(), tag: "stale-older" } as any, { active: false, outdated: false });
  expect(await store.currentAnswer(source, "runs", REPOS[0], now, MINUTE)).toMatchObject({ tag: "newer" });

  // A subsequent read starting at the same wall-clock ms gets checked_at + 1, so its answer replaces the saved one.
  const nextStart = await store.readStart("runs", REPOS[0], now);
  expect(nextStart).toBe(firstStart + 1);
  await store.remember(source, "runs", REPOS[0], { checkedAt: new Date(nextStart).toISOString(), tag: "fresh" } as any, { active: false, outdated: false });
  expect(await store.currentAnswer(source, "runs", REPOS[0], now, MINUTE)).toMatchObject({ tag: "fresh" });
});

test("migration creates secondary indexes for polling, starts, manual cooldowns, and expiry", async () => {
  h = await harness();
  const expected = [
    "attempts_open_runs",
    "deployments_poll",
    "deployments_run",
    "occurrences_manual",
    "sessions_expires",
    "sign_ins_kind_expires",
    "starts_expiry",
    "starts_lookup",
  ];
  const rows = POSTGRES
    ? ((await h.sql("SELECT indexname AS name FROM pg_indexes WHERE schemaname = current_schema()")) as { name: string }[])
    : ((await h.sql("SELECT name FROM sqlite_master WHERE type = 'index'")) as { name: string }[]);
  const names = new Set(rows.map((r) => r.name));
  expect(expected.filter((name) => names.has(name))).toEqual(expected);
});

test("reconcile and attempt resolution check only candidate or target run IDs without scanning all linked attempts", async () => {
  h = await harness();
  const { store } = h.app;
  const s = await h.createSchedule();
  const now = h.clock.now();

  // Seed one unrelated linked attempt and two unknown attempts spaced past RECONCILE_WINDOW_MS.
  const unrelatedRun = h.fake.addRun({
    repository: REPOS[0], workflow: "nightly.yml", event: "workflow_dispatch", ref: "main",
    status: "completed", conclusion: "success", createdAt: now - 20 * MINUTE,
  });
  const unrelatedOcc = (await store.insertOccurrence(s.id, "manual", now - 20 * MINUTE, "claimed", now - 20 * MINUTE))!;
  const unrelatedClaim = (await store.beginAttempt(unrelatedOcc, now - 20 * MINUTE))!;
  await store.finishAttempt(unrelatedClaim.attemptId, {
    state: "accepted",
    httpStatus: 204,
    runId: unrelatedRun.id,
    runUrl: `https://api.github.com/repos/example-org/api/actions/runs/${unrelatedRun.id}`,
    htmlUrl: `https://github.com/example-org/api/actions/runs/${unrelatedRun.id}`,
  }, now - 20 * MINUTE);

  const reconcileOcc = (await store.insertOccurrence(s.id, "manual", now - 10 * MINUTE, "claimed", now - 10 * MINUTE))!;
  const reconcileClaim = (await store.beginAttempt(reconcileOcc, now - 10 * MINUTE))!;
  await store.finishAttempt(reconcileClaim.attemptId, { state: "unknown", error: "lost response" }, now - 10 * MINUTE);
  const reconcileRun = h.fake.addRun({
    repository: REPOS[0], workflow: "nightly.yml", event: "workflow_dispatch", ref: "main",
    status: "queued", conclusion: null, createdAt: now - 10 * MINUTE + 1_000,
  });

  const resolveOcc = (await store.insertOccurrence(s.id, "manual", now, "claimed", now))!;
  const resolveClaim = (await store.beginAttempt(resolveOcc, now))!;
  await store.finishAttempt(resolveClaim.attemptId, { state: "unknown", error: "lost response" }, now);
  const resolveRun = h.fake.addRun({
    repository: REPOS[0], workflow: "nightly.yml", event: "workflow_dispatch", ref: "main",
    status: "queued", conclusion: null, createdAt: now + 1_000,
  });

  const spy = spyOn(StoreCore.prototype, "query");
  try {
    expect((await h.call("POST", `/api/attempts/${reconcileClaim.attemptId}/reconcile`)).status).toBe(200);
    expect((await h.call("POST", `/api/attempts/${resolveClaim.attemptId}/resolve`, { outcome: "dispatched", runId: unrelatedRun.id })).status).toBe(409);
    expect((await h.call("POST", `/api/attempts/${resolveClaim.attemptId}/resolve`, { outcome: "dispatched", runId: resolveRun.id })).status).toBe(200);
    const fullTableScans = spy.mock.calls.filter(([text]) => /SELECT\s+run_id\s+FROM\s+attempts\s+WHERE\s+run_id\s+IS\s+NOT\s+NULL/i.test(text));
    expect(fullTableScans).toEqual([]);

    const callsBeforeEmpty = spy.mock.calls.length;
    expect(await store.linkedRunIds([])).toEqual(new Set());
    expect(spy.mock.calls.length).toBe(callsBeforeEmpty);
  } finally {
    spy.mockRestore();
  }
  expect((await store.getAttempt(reconcileClaim.attemptId))?.runId).toBe(reconcileRun.id);
  expect((await store.getAttempt(resolveClaim.attemptId))?.runId).toBe(resolveRun.id);
  expect(await store.linkedRunIds([reconcileRun.id, 999_999])).toEqual(new Set([reconcileRun.id]));
  expect(await store.isRunLinked(unrelatedRun.id)).toBe(true);
  expect(await store.isRunLinked(999_999)).toBe(false);
});

test("GET /releases computes patch schedules from one release_repositories query regardless of repository count", async () => {
  const repos = ["example-org/alpha", "example-org/beta", "example-org/gamma"];
  h = await harness({ repositories: repos });
  const { store, source } = h.app;
  const now = h.clock.now();
  const releasedAt = new Date(now - 2 * DAY_MS).toISOString();

  await store.addReleaseRepository(repos[0]!, now);
  await store.setPatchAfterDays(repos[0]!, 7);
  await store.remember(source, "release", repos[0]!, {
    repository: repos[0], checkedAt: new Date(now).toISOString(), latest: { tag: "v1.0.0", releasedAt },
  } as any, { active: false, outdated: false });

  // Warm once so Postgres change-log catch-up is settled before measuring.
  await h.call("GET", "/releases");
  const countReleaseQueries = async () => {
    const spy = spyOn(StoreCore.prototype, "query");
    try {
      const res = await h.call("GET", "/releases");
      expect(res.status).toBe(200);
      return {
        view: firstView(res.text),
        total: spy.mock.calls.length,
        releaseRepoQueries: spy.mock.calls.filter(([text]) => /FROM\s+release_repositories/i.test(text)).length,
      };
    } finally {
      spy.mockRestore();
    }
  };

  const withOne = await countReleaseQueries();
  expect(withOne.releaseRepoQueries).toBe(1);

  await store.addReleaseRepository(repos[1]!, now);
  await store.setPatchAfterDays(repos[1]!, 14);
  await store.remember(source, "release", repos[1]!, {
    repository: repos[1], checkedAt: new Date(now).toISOString(), latest: null,
  } as any, { active: false, outdated: false });

  await store.addReleaseRepository(repos[2]!, now);
  await store.remember(source, "release", repos[2]!, {
    repository: repos[2], checkedAt: new Date(now).toISOString(), latest: { tag: "v2.0.0", releasedAt },
  } as any, { active: false, outdated: false });

  await h.call("GET", "/releases");
  const withThree = await countReleaseQueries();
  expect(withThree.releaseRepoQueries).toBe(1);
  expect(withThree.total).toBe(withOne.total);
  expect(withThree.view.known[repos[0]!].patch).toEqual({
    afterDays: 7,
    dueAt: new Date(Date.parse(releasedAt) + 7 * DAY_MS).toISOString(),
  });
  expect(withThree.view.known[repos[1]!].patch).toEqual({ afterDays: 14, dueAt: null });
  expect(withThree.view.known[repos[2]!].patch).toBeNull();
});

test("webhook reread queries marked page snapshots only for the due repository", async () => {
  h = await harness();
  const { store, source } = h.app;
  const now = h.clock.now();
  const { secret } = (await h.call("POST", "/api/webhook")).body;
  for (const repo of REPOS) {
    await store.addReleaseRepository(repo, now);
    await store.remember(source, "runs", repo, { checkedAt: new Date(now).toISOString(), runs: [] } as any, { active: false, outdated: false });
  }
  await store.markSaved(source, ["runs"], REPOS[1], now + 1);
  expect((await deliver(h, secret, "workflow_run", { repository: { full_name: REPOS[0] }, workflow_run: { id: 10 } })).status).toBe(204);

  const spy = spyOn(StoreCore.prototype, "query");
  try {
    await h.app.drain();
    const markedScans = spy.mock.calls.filter(([text]) => /FROM\s+page_snapshots\s+WHERE\s+source\s*=\s*\?\s+AND\s+marked_at\s*>\s*0/i.test(text));
    expect(markedScans).toEqual([]);
  } finally {
    spy.mockRestore();
  }
  // Unrelated repository remains marked while the delivered repository was reread and cleared.
  expect(await store.markedAnswersFor(source, REPOS[0])).toEqual([]);
  expect(await store.markedAnswersFor(source, REPOS[1].toUpperCase())).toEqual([{ kind: "runs", repository: REPOS[1] }]);
  expect(await store.markedAnswers(source)).toEqual([{ kind: "runs", repository: REPOS[1] }]);
});

test("record() batches change-log inserts across chunk boundaries while preserving exact revision order", async () => {
  h = await harness();
  const { store } = h.app;
  const beforeRev = await store.revision();
  const changes = Array.from({ length: 300 }, (_, id) => ({ resource: "runs", id }));
  const spy = spyOn(StoreCore.prototype, "query");
  try {
    await store.record(changes);
    const inserts = spy.mock.calls.filter(([text]) => /INSERT\s+INTO\s+changes/i.test(text));
    expect(inserts).toHaveLength(2);
  } finally {
    spy.mockRestore();
  }
  const afterRev = await store.revision();
  expect(afterRev - beforeRev).toBe(300);
  expect(await store.changesBetween(beforeRev, afterRev)).toEqual(changes);
});

test("addUsage batches multi-row upserts, aggregates duplicate keys, and prunes expired hours", async () => {
  h = await harness();
  const { store } = h.app;
  const hour = Math.floor(h.clock.now() / 3_600_000) * 3_600_000;
  await store.addUsage([
    { hour: hour - 2 * 3_600_000, cause: "page", answer: "ok", n: 4 },
    { hour, cause: "page", answer: "ok", n: 1 },
  ], hour - 3 * 3_600_000);
  const usageRows = [
    ...Array.from({ length: 8 }, (_, i) => ({ hour: hour + i * 3_600_000, cause: "page" as const, answer: "ok" as const, n: i + 1 })),
    { hour, cause: "page" as const, answer: "ok" as const, n: 5 }, // duplicate key within the same batch
  ];
  const spy = spyOn(StoreCore.prototype, "query");
  try {
    await store.addUsage(usageRows, hour);
    const inserts = spy.mock.calls.filter(([text]) => /INSERT\s+INTO\s+github_usage/i.test(text));
    expect(inserts).toHaveLength(1);
  } finally {
    spy.mockRestore();
  }
  const storedUsage = await store.usageSince(hour - 3 * 3_600_000);
  expect(storedUsage).toHaveLength(8);
  expect(storedUsage[0]).toEqual({ hour, cause: "page", answer: "ok", n: 7 }); // 1 existing + 1 + 5 duplicate
});

test("skipOccurrences batches inserts with duplicate-ignore semantics, one change-log entry, and newest outcome", async () => {
  h = await harness();
  const { store } = h.app;
  const now = h.clock.now();
  const schedule = await h.createSchedule();
  const existingTime = now + 2 * MINUTE;
  await store.insertOccurrence(schedule.id, "scheduled", existingTime, "skipped", now);
  const outcomes: { type: string; occurrenceId?: number; count?: number }[] = [];
  store.onOutcome = (o) => outcomes.push(o as { type: string; occurrenceId?: number; count?: number });
  const revBefore = await store.revision();
  const skipTimes = [
    now + MINUTE,
    existingTime, // pre-existing duplicate in DB
    now + 3 * MINUTE,
    now + 3 * MINUTE, // duplicate within input
    now + 4 * MINUTE,
    now + 5 * MINUTE,
    now + 6 * MINUTE,
    now + 7 * MINUTE,
  ];
  const spy = spyOn(StoreCore.prototype, "query");
  try {
    await store.skipOccurrences(schedule.id, skipTimes, 99, now);
    const inserts = spy.mock.calls.filter(([text]) => /INSERT\s+INTO\s+occurrences/i.test(text));
    expect(inserts).toHaveLength(1);
  } finally {
    spy.mockRestore();
  }
  const occurrences = await store.listOccurrences({ scheduleIds: [schedule.id], limit: 20 });
  expect(occurrences).toHaveLength(7); // 1 existing + 6 newly inserted unique timestamps
  expect(outcomes).toHaveLength(1);
  expect(outcomes[0]).toMatchObject({ type: "missed", occurrenceId: occurrences[0]!.id, count: 99 });
  expect(await store.changesBetween(revBefore, await store.revision())).toEqual([{ resource: "attempts", id: schedule.id }]);
});

test("catch-up marks all known repositories in one batched SQL update and preserves change-log order", async () => {
  const repos = ["example-org/alpha", "example-org/beta", "example-org/gamma"];
  h = await harness({ repositories: repos });
  const { store, source } = h.app;
  for (const repo of repos) {
    h.fake.setRefs(repo, { defaultBranch: "main", branches: ["main"], tags: ["v1.0.0"] });
    await h.call("POST", "/api/release-repositories", { repository: repo });
  }
  const { secret } = (await h.call("POST", "/api/webhook")).body;
  h.fake.addDelivery("ping", null);
  await deliver(h, secret, "ping", {});
  const revBefore = await store.revision();
  const spy = spyOn(StoreCore.prototype, "query");
  try {
    await tickAndDrain(h);
    const markUpdates = spy.mock.calls.filter(([text]) => /UPDATE\s+page_snapshots\s+SET\s+marked_at\s*=/i.test(text));
    expect(markUpdates).toHaveLength(1);
  } finally {
    spy.mockRestore();
  }
  const logged = await store.changesBetween(revBefore, await store.revision());
  const markChanges = logged?.filter((c) => c.by === store.copy && (c.resource === "runs" || c.resource === "release")) ?? [];
  expect(markChanges).toHaveLength(repos.length * 2);
  expect(new Set(markChanges.map((c) => `${c.resource}:${c.repository}`))).toEqual(
    new Set(repos.flatMap((repository) => [`runs:${repository}`, `release:${repository}`])),
  );
  expect(await store.markedAnswers(source)).toEqual([]);

  // Direct markSavedMany preserves exact input order in the change log and matches repositories case-insensitively in one update.
  const ordered = [repos[2]!, repos[0]!.toUpperCase(), repos[1]!];
  const directRevBefore = await store.revision();
  const directSpy = spyOn(StoreCore.prototype, "query");
  try {
    await store.markSavedMany(source, ["runs", "release"], ordered, h.clock.now() + MINUTE);
    const markUpdates = directSpy.mock.calls.filter(([text]) => /UPDATE\s+page_snapshots\s+SET\s+marked_at\s*=/i.test(text));
    expect(markUpdates).toHaveLength(1);
  } finally {
    directSpy.mockRestore();
  }
  expect(await store.changesBetween(directRevBefore, await store.revision())).toEqual(
    ordered.flatMap((repository) => [
      { resource: "runs", repository, by: store.copy },
      { resource: "release", repository, by: store.copy },
    ]),
  );
  expect(new Set((await store.markedAnswers(source)).map((m) => `${m.kind}:${m.repository.toLowerCase()}`))).toEqual(
    new Set(repos.flatMap((repository) => [`release:${repository}`])),
  );
});

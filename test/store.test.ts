import { afterEach, expect, test } from "bun:test";
import { stripNul } from "../src/database";
import { scheduleViews } from "../src/projection";
import { CHANGES_KEPT } from "../src/store";
import { MINUTE, POSTGRES, REPOS, harness, type Harness } from "./harness";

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

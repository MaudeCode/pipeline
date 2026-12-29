import { pages } from "./assets";
import { afterEach, describe, expect, jest, spyOn, test } from "bun:test";
import { CHANGES_KEPT } from "../src/store";
import { MINUTE, OPERATOR_TOKEN, POSTGRES, REPOS, deliver, firstView, harness, requestsDuring, TEST_ORIGIN, type Harness } from "./harness";

let h: Harness;
afterEach(async () => {
  jest.useRealTimers();
  await h?.cleanup();
});

const names = (list: { name: string }[]) => list.map((x) => x.name);

test("first paint after an upgrade retains releases through a failed refresh and replaces them on success", async () => {
  h = await harness({ demo: true, sqlite: true });
  const repository = REPOS[0];
  const path = `/api/releases?repository=${repository}`;
  const latest = async () => firstView((await h.call("GET", "/releases")).text).known[repository]?.latest.tag;
  expect((await h.call("GET", path)).body.latest.tag).toBe("v1.4.0");

  // The version before snapshots carried the time of their read.
  await h.sql("ALTER TABLE page_snapshots DROP COLUMN checked_at; ALTER TABLE page_snapshots DROP COLUMN marked_at; ALTER TABLE page_snapshots DROP COLUMN active; ALTER TABLE webhook DROP COLUMN catch_up;");
  await h.rewindSqlite(13);
  await h.restart({ PIPELINE_VERSION: "2.0.0" });
  expect(await requestsDuring(h.fake, async () => expect(await latest()).toBe("v1.4.0"))).toEqual([]);
  h.fake.contentsGranted = false;
  expect((await h.call("GET", path)).status).toBeGreaterThanOrEqual(400);
  expect(await latest()).toBe("v1.4.0");
  h.fake.contentsGranted = true;
  h.fake.setRefs(repository, { defaultBranch: "main", branches: ["main"], tags: ["v1.5.0"] });
  expect((await h.call("GET", path)).body.latest.tag).toBe("v1.5.0");
  expect(await latest()).toBe("v1.5.0");
  await h.call("DELETE", `/api/release-repositories?repository=${repository}`);
  await h.call("POST", "/api/release-repositories", { repository });
  expect(await latest()).toBeUndefined();
});

test("first paint after restart keeps global and repository run lists separate", async () => {
  h = await harness({ demo: true });
  const path = `/runs?repository=${REPOS[0]}`;
  const global = (await h.call("GET", "/api/runs")).body;
  const scoped = (await h.call("GET", `/api${path}`)).body;
  expect(global.runs.length).toBeGreaterThan(scoped.runs.length);
  expect(scoped.runs.length).toBeGreaterThan(0);
  await h.call("GET", "/api/runs?limit=1");
  await h.restart();
  expect(firstView((await h.call("GET", "/runs")).text).known?.runs).toEqual(global.runs);
  expect(firstView((await h.call("GET", path)).text).known?.runs).toEqual(scoped.runs);
});

test("a page embeds the answer whose read started last, whatever a webhook or a slower read does meanwhile", async () => {
  h = await harness();
  const repository = REPOS[0];
  const { secret } = (await h.call("POST", "/api/webhook")).body;
  await h.call("POST", "/api/release-repositories", { repository });
  const push = () => deliver(h, secret, "push", { repository: { full_name: repository } });
  const run = () => h.fake.addRun({ repository, workflow: "ci.yml", event: "push", ref: "main", status: "completed", conclusion: "success", createdAt: h.clock.now() });
  const kinds = [
    {
      // The held answer is the one that says which version is the latest.
      path: "/api/releases", held: `/repos/${repository}/git/matching-refs/tags/v`,
      change: (n: number) => h.fake.setRefs(repository, { defaultBranch: "main", branches: ["main"], tags: Array.from({ length: n }, (_, i) => `v1.${i}.0`) }),
      told: (answer: any) => answer.latest.tag,
      embedded: async () => firstView((await h.call("GET", "/releases")).text).known[repository],
    },
    {
      path: "/api/runs", held: `/repos/${repository}/actions/runs`,
      change: run,
      told: (answer: any) => answer.runs.length,
      embedded: async () => firstView((await h.call("GET", `/runs?repository=${repository}`)).text).known,
    },
  ];
  for (const { path, held, change, told, embedded } of kinds) {
    const read = async () => (await h.call("GET", `${path}?repository=${repository}&fresh=1`)).body;
    change(1);
    await read();

    // Overtaken by a webhook, the read is still newer than what was saved.
    h.clock.advance(1_000);
    change(2);
    const overtaken = h.fake.holdNext(held);
    const answer = read();
    await overtaken.captured;
    await push();
    overtaken.release();
    const newer = await answer;
    expect([path, told(await embedded())]).toEqual([path, told(newer)]);

    // Of two reads at once, the first to start finishes last and replaces nothing.
    h.clock.advance(1_000);
    const slow = h.fake.holdNext(held);
    const first = read();
    await slow.captured;
    await push();
    h.clock.advance(1_000);
    change(3);
    const last = await read();
    slow.release();
    expect(told(await first)).toEqual(told(newer));
    expect([path, await embedded()]).toEqual([path, last]);
  }
});

test("/history arrives with schedules and runs embedded, with stored text unable to break out of the script element", async () => {
  h = await harness();
  const s = await h.createSchedule({ name: "</script><img src=x onerror=alert(1)>$`" });
  await h.call("POST", `/api/schedules/${s.id}/trigger`);

  const page = await h.call("GET", "/history");
  expect(page.status).toBe(200);
  const first = firstView(page.text);
  expect(names(first.schedules)).toEqual([s.name]);
  expect(first.occurrences).toHaveLength(1);
  expect(first.session.label).toBe("Signed in with the operator token");
});

test("/ arrives with schedules embedded and has no history", async () => {
  h = await harness();
  const s = await h.createSchedule();
  await h.call("POST", `/api/schedules/${s.id}/trigger`);

  const page = await h.call("GET", "/");
  const first = firstView(page.text);
  expect(names(first.schedules)).toEqual([s.name]);
  expect(first.occurrences).toBeUndefined();
  expect(page.text).not.toContain('id="history"');
});

test("global and single-schedule history read newest first without sorting the full history", async () => {
  h = await harness();
  const a = await h.createSchedule({ name: "A" });
  const b = await h.createSchedule({ name: "B" });
  const at = h.clock.t;
  await h.sql(`WITH RECURSIVE times(t) AS (VALUES (1) UNION ALL SELECT t+1 FROM times WHERE t < 1000)
    INSERT INTO occurrences(schedule_id, kind, scheduled_at, status, created_at)
    SELECT s.id, 'scheduled', ${at} - t * 60000, 'skipped', ${at} FROM times CROSS JOIN schedules s`);
  const first = await h.app.store.insertOccurrence(a.id, "manual", at, "claimed", at);
  const second = await h.app.store.insertOccurrence(b.id, "manual", at, "claimed", at);

  if (first === null || second === null) throw new Error("Expected two distinct occurrences");

  // Explain the actual statements sent by the store, including the history limit and tie-breaker.
  for (const schedule of [null, a.id]) {
    const query = spyOn(h.app.store.db, "unsafe");
    const rows = await h.app.store.listOccurrences({ scheduleIds: schedule ? [schedule] : undefined, limit: 500 });
    const sql = query.mock.calls[0]![0];
    query.mockRestore();
    expect(rows).toHaveLength(500);
    expect(rows.slice(0, schedule ? 1 : 2).map((row) => row.id)).toEqual(schedule ? [first] : [second, first]);
    const plan = await h.app.store.locked(async () => {
      // Postgres would rather sort a history this short, so it is asked not to where an index will do.
      if (POSTGRES) await h.sql("SET LOCAL enable_sort = off");
      return h.sql((POSTGRES ? "EXPLAIN " : "EXPLAIN QUERY PLAN ") + sql, ...(schedule ? [schedule, 500] : [500]));
    });
    expect(JSON.stringify(plan)).not.toMatch(/TEMP B-TREE|Sort/);
  }
});

test("one and 100 populated schedules take the same number of reads for the API and first paint", async () => {
  h = await harness();
  const store = h.app.store;
  const at = h.clock.t;
  const seed = await h.createSchedule({ name: "A" });
  const populate = async (id: number) => {
    await store.insertOccurrence(id, "scheduled", at, "skipped", at);
    const current = (await store.insertOccurrence(id, "manual", at, "claimed", at))!;
    await store.beginAttempt(current, at);
  };
  await populate(seed.id);
  const read = async (path: string) => {
    const query = spyOn(store.db, "unsafe");
    try {
      const response = await h.call("GET", path);
      expect(response.status).toBe(200);
      const schedules = (response.body ?? firstView(response.text)).schedules;
      return { schedules, reads: query.mock.calls.length };
    } finally {
      query.mockRestore();
    }
  };
  const paths = ["/api/schedules", "/", "/history"];
  await h.call("GET", paths[0]!); // on Postgres, the first since something changed also hears of that
  const baseline = [];
  for (const path of paths) baseline.push((await read(path)).reads);
  // Seed the larger list in one transaction. Only the reads after it commits are measured.
  await store.locked(async () => {
    for (let i = 1; i < 100; i++) await populate(await store.insertSchedule({ ...seed, name: `B${i}` }, at, null, at, null));
  });
  const detail = (await h.call("GET", `/api/schedules/${seed.id}`)).body.schedule;
  expect(detail.lastOccurrence).toMatchObject({ trigger: "manual", latestAttempt: { dispatch: { state: "pending" } } });
  const actual = [];
  for (const path of paths) {
    const { schedules, reads } = await read(path);
    expect(schedules).toHaveLength(100);
    if (path === "/history") {
      expect(schedules[0]).toEqual({ id: detail.id, name: detail.name, repository: detail.repository });
    } else {
      expect(schedules[0]).toEqual(detail);
      expect(new Set(schedules.map((s: any) => s.lastOccurrence.latestAttempt.id)).size).toBe(100);
    }
    actual.push(reads);
  }
  expect(actual).toEqual(baseline);
});

describe("the /history filter", () => {
  async function twoSchedules() {
    h = await harness();
    const a = await h.createSchedule({ name: "A" });
    const b = await h.createSchedule({ name: "B" });
    for (const s of [a, b]) await h.call("POST", `/api/schedules/${s.id}/trigger`);
    return { a, b };
  }

  test("a schedule ID in the URL selects it, and its history is the first paint", async () => {
    const { a } = await twoSchedules();
    const first = firstView((await h.call("GET", `/history?schedule=${a.id}`)).text);
    expect(first.occurrences.map((o: { scheduleName: string }) => o.scheduleName)).toEqual(["A"]);
    expect(names(first.schedules)).toEqual(["A", "B"]);
  });

  test.each(["", "?schedule=", "?schedule=999", "?schedule=abc", "?schedule=-1"])("%p shows all history", async (query) => {
    await twoSchedules();
    expect(firstView((await h.call("GET", `/history${query}`)).text).occurrences).toHaveLength(2);
  });

  test("history narrows by repository and by how the dispatch turned out, in the first paint and in the API alike", async () => {
    h = await harness();
    const api = await h.createSchedule({ name: "Api" });
    const web = await h.createSchedule({ name: "Web", repository: REPOS[1] });
    h.fake.faults.dispatch.push({ kind: "status", status: 422, body: { message: "No ref found" } });
    for (const s of [api, web]) await h.call("POST", `/api/schedules/${s.id}/trigger`); // Api is rejected, Web accepted
    const shown = async (query: string) => {
      const page = firstView((await h.call("GET", `/history?${query}`)).text).occurrences.map((o: { scheduleName: string }) => o.scheduleName);
      const listed = (await h.call("GET", `/api/occurrences?${query}`)).body.occurrences.map((o: { scheduleName: string }) => o.scheduleName);
      expect([query, listed]).toEqual([query, page]);
      return page;
    };
    expect(await shown(`repository=${REPOS[1].toUpperCase()}`)).toEqual(["Web"]);
    expect(await shown("outcome=attention")).toEqual(["Api"]);
    expect(await shown(`outcome=attention&repository=${REPOS[1]}`)).toEqual([]);
    expect(await shown("outcome=sideways")).toEqual(["Web", "Api"]);
    const [rejected] = (await h.call("GET", "/api/occurrences?outcome=attention")).body.occurrences;
    expect(rejected).toMatchObject({ repository: REPOS[0], outcome: "attention" });
  });

  test("GET /api/occurrences?scheduleId= filters without looking up the schedule", async () => {
    const { a } = await twoSchedules();
    const lookup = spyOn(h.app.store, "getSchedule");
    try {
      const matched = await h.call("GET", `/api/occurrences?scheduleId=${a.id}`);
      expect(matched.status).toBe(200);
      expect(matched.body.occurrences.map((o: { scheduleName: string }) => o.scheduleName)).toEqual(["A"]);
      const missing = await h.call("GET", "/api/occurrences?scheduleId=999");
      expect(missing.status).toBe(200);
      expect(missing.body.occurrences).toEqual([]);
      expect(lookup).not.toHaveBeenCalled();
    } finally {
      lookup.mockRestore();
    }
  });

  test("GET /history and GET /api/schedules?fields=summary return lightweight schedule choices without querying occurrences", async () => {
    const { a, b } = await twoSchedules();
    const token = await h.issueToken({ name: "Scoped", permissions: { read: "all" }, repositories: [REPOS[0]] });
    const latestSpy = spyOn(h.app.store, "latestOccurrences");
    const attemptsSpy = spyOn(h.app.store, "attemptsFor");
    try {
      const summary = await h.call("GET", "/api/schedules?fields=summary", undefined, token.headers);
      expect(summary.status).toBe(200);
      expect(summary.body.schedules).toEqual([
        { id: a.id, name: "A", repository: REPOS[0] },
        { id: b.id, name: "B", repository: REPOS[0] },
      ]);
      expect(latestSpy).not.toHaveBeenCalled();
      expect(attemptsSpy).not.toHaveBeenCalled();

      const first = firstView((await h.call("GET", `/history?schedule=${a.id}`)).text);
      expect(first.schedules).toEqual([
        { id: a.id, name: "A", repository: REPOS[0] },
        { id: b.id, name: "B", repository: REPOS[0] },
      ]);
      expect(latestSpy).not.toHaveBeenCalled();
    } finally {
      latestSpy.mockRestore();
      attemptsSpy.mockRestore();
    }
  });
});

test("/tokens arrives with tokens embedded, without secrets or hashes, and stored text can't break out; signed out it is the login page", async () => {
  h = await harness();
  const created = await h.issueToken({ name: "</script><img src=x onerror=alert(1)>$`", permissions: { read: "own" } });
  const [{ token_hash: hash }] = await h.sql("SELECT token_hash FROM api_tokens") as [{ token_hash: string }];

  const page = await h.call("GET", "/tokens");
  expect(page.status).toBe(200);
  expect(firstView(page.text).tokens).toEqual([created.token]);
  expect(page.text).not.toContain(created.secret);
  expect(page.text).not.toContain(hash);

  const signedOut = await h.app.fetch(new Request(`${TEST_ORIGIN}/tokens`));
  const login = await signedOut.text();
  expect(login).toContain('action="/login"');
  expect(login).not.toContain('id="first-view"');
});

test("every entry page advertises the same installable app, whose launch URL and icons work without a session", async () => {
  h = await harness();
  const signedOut = await h.app.fetch(new Request(`${TEST_ORIGIN}/`));
  const entries = [await signedOut.text()];
  for (const path of pages) entries.push((await h.call("GET", path)).text);
  for (const html of entries) {
    expect(html).toContain('content="width=device-width, initial-scale=1, viewport-fit=contain"');
    expect(html).toContain('name="apple-mobile-web-app-capable" content="yes"');
    expect(html).toContain('rel="manifest" href="/manifest.webmanifest"');
  }
  const response = await h.app.fetch(new Request(`${TEST_ORIGIN}/manifest.webmanifest`));
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toBe("application/manifest+json");
  const manifest = await response.json();
  expect(manifest.display).toBe("standalone");
  expect(manifest.scope).toBe("/");
  expect(manifest.id).toBe("/");
  const launch = await h.app.fetch(new Request(new URL(manifest.start_url, TEST_ORIGIN)));
  expect(await launch.text()).toContain('action="/login"');
  for (const size of [192, 512]) {
    const icon = manifest.icons.find((icon: { sizes: string }) => icon.sizes === `${size}x${size}`);
    expect(icon).toBeDefined();
    const asset = await h.app.fetch(new Request(new URL(icon.src, TEST_ORIGIN)));
    expect(asset.status).toBe(200);
    expect(asset.headers.get("content-type")).toBe("image/png");
    const png = new DataView(await asset.arrayBuffer());
    expect(png.getUint32(16)).toBe(size);
    expect(png.getUint32(20)).toBe(size);
  }
});

test("every page has the same sidebar, marking itself or its section as the current page", async () => {
  h = await harness();
  const sidebar = async (path: string) => (await h.call("GET", path)).text.match(/<aside.*?<\/aside>/s)?.[0] ?? "";
  // Keep title for the Duo rail and hover; omit aria-label so .nav-count remains part of the link's accessible name.
  const link = (path: string, label: string, current = false) =>
    new RegExp(`<a href="${path}" title="${label}" data-symbol="[^"]+"(?: data-settings-root="[^"]+")?${current ? ' aria-current="page"' : ""}><svg aria-hidden="true"><use href="#i-`);
  const schedules = await sidebar("/");
  expect(schedules).toContain('<a class="brand" href="/" title="Pipeline">');
  expect(schedules).not.toContain('aria-label="History"');
  expect(schedules).toMatch(link("/", "Schedules", true));
  expect(schedules).toMatch(link("/history", "History"));
  // Tokens, webhook, and connections are one entry, Settings, current on all of them.
  expect(schedules).toMatch(link("/tokens", "Settings"));
  expect(schedules).not.toContain('href="/webhook"');
  expect(schedules).toContain('action="/logout"');
  for (const [path, current, label] of [["/history", "/history", "History"], ["/runs", "/runs", "Runs"], ["/releases", "/releases", "Releases"], ["/feature-flags", "/feature-flags", "Feature Flags"], ["/tokens", "/tokens", "Settings"], ["/webhook", "/tokens", "Settings"], ["/connections", "/tokens", "Settings"]]) {
    const page = await sidebar(path!);
    expect(page).toMatch(link(current!, label!, true));
    expect(page.replace(' aria-current="page"', "")).toBe(schedules.replace(' aria-current="page"', ""));
  }
  // Each settings page has tabs for all of them, marking itself, and after them the way to sign out, which a tab bar has no room for.
  const tabs = (await h.call("GET", "/webhook")).text.match(/<nav class="subnav"[^]*?<\/nav>/)?.[0] ?? "";
  expect(tabs).toStartWith('<nav class="subnav" aria-label="Settings"><a href="/tokens">Tokens</a><a href="/webhook" aria-current="page">Webhook</a>');
  expect(tabs).toContain('action="/logout"');
  expect((await h.call("GET", "/")).text).not.toContain('class="subnav"');
});

test.each(pages)("the icons %s uses are in the page itself, so they need no request", async (path) => {
  h = await harness();
  const { text } = await h.call("GET", path);
  const icons = [...text.matchAll(/<use href="([^"]+)"/g)].map((m) => m[1]!);
  expect(icons.length).toBeGreaterThan(0);
  for (const icon of icons) expect([icon, text.includes(`<symbol id="${icon.replace(/^#/, "")}"`)]).toEqual([icon, true]);
});

test.each(pages)("the scripts %s loads are served, including what they import", async (path) => {
  h = await harness();
  const page = await h.call("GET", path);
  expect(page.status).toBe(200);
  const entries = [...page.text.matchAll(/<script type="module" src="([^"]+)"/g)].map((match) => match[1]!);
  expect(entries.length, path).toBeGreaterThan(0);
  const parser = new Bun.Transpiler({ loader: "js" });
  const scripts = new Set(entries);
  for (const script of scripts) {
    const response = await h.call("GET", script);
    expect(response.status, script).toBe(200);
    expect(response.headers.get("content-type"), script).toBe("text/javascript");
    for (const dependency of parser.scanImports(response.text)) {
      if (dependency.kind !== "import-statement") continue;
      const url = new URL(dependency.path, `${TEST_ORIGIN}${script}`);
      expect(url.origin).toBe(TEST_ORIGIN);
      scripts.add(url.pathname + url.search);
    }
  }
  expect(scripts.size).toBeGreaterThan(entries.length);
});

test("operator streams carry scoped changes, token streams stay opaque", async () => {
  h = await harness();
  const created = await h.issueToken({ permissions: { read: "own" }, repositories: [REPOS[1]] });
  const initial = firstView((await h.call("GET", "/")).text);
  const events = await h.openEvents();
  const greeting = await events.next();
  expect(greeting?.event).toBe("sync");
  expect(JSON.parse(greeting!.data!).revision).toBe(initial.revision);
  const restricted = await h.openEvents({ token: created.secret });
  expect((await restricted.nextFrame())?.raw).toBe("retry: 3000\n\n");
  await h.tick();
  expect((await events.nextJson()).changes).toEqual([{ resource: "tokens" }]);
  const s = await h.createSchedule();
  const event = await events.nextJson();
  expect(event.previous).not.toBe(initial.revision);
  expect(event.changes).toContainEqual({ resource: "schedules", id: s.id });
  expect((await restricted.next())?.raw).toMatch(/^event: change\ndata: [0-9]+\n\n$/);
  await h.call("POST", `/api/schedules/${s.id}/trigger`);
  const triggered = await events.nextJson();
  expect(triggered.previous).toBe(event.revision);
  expect(triggered.changes).toContainEqual({ resource: "attempts", id: s.id });
  expect(triggered.changes).toContainEqual({ resource: "runs", repository: REPOS[0] });
});

test("revisions go on after a restart, and a page that reconnects is told exactly what it missed", async () => {
  h = await harness();
  const revision = async () => firstView((await h.call("GET", "/")).text).revision as string;
  /** What a page that last heard `since` is told on connecting; undefined says to read everything. */
  const missed = async (since: string, headers: Record<string, string> = {}) => {
    const stream = await h.openEvents({ since, headers });
    const greeting = await stream.nextJson();
    await stream.close();
    return greeting.changes;
  };
  const first = await revision();
  const { id } = await h.createSchedule();
  const last = await revision();
  await h.restart();
  expect(await revision()).toBe(last);
  expect(await missed(last)).toEqual([]);
  await h.call("POST", `/api/schedules/${id}/pause`);
  expect(await missed(last)).toEqual([{ resource: "schedules", id }]);
  // A browser that reconnects by itself asks with its first address, and names the last event it got.
  expect(await missed(first, { "last-event-id": await revision() })).toEqual([]);
  // A log with other numbers is another database's, and one that no longer reaches back cannot say.
  expect(await missed(last.replace(/^[^:]+/, "another"))).toBeUndefined();
  await h.app.store.record(Array.from({ length: CHANGES_KEPT }, (_, n) => ({ resource: "runs", id: n })));
  await h.call("DELETE", `/api/schedules/${id}`);
  expect(await missed(last)).toBeUndefined();
  expect(await missed(await revision())).toEqual([]);
});

test("an API answer carries the revision its request arrived at, even when something changes before GitHub answers", async () => {
  h = await harness();
  const { revision } = firstView((await h.call("GET", "/")).text);
  const hold = h.fake.holdNext(`/repos/${REPOS[0]}/actions/runs`);
  const pending = h.call("GET", `/api/runs?repository=${REPOS[0]}`);
  await hold.captured;
  await h.createSchedule();
  hold.release();
  const changed = firstView((await h.call("GET", "/")).text).revision;
  expect(changed).not.toBe(revision);
  expect((await pending).headers.get("x-scheduler-revision")).toBe(revision);
  expect((await h.call("GET", "/api/schedules")).headers.get("x-scheduler-revision")).toBe(changed);
});

test("review totals follow unknown attempts and return to zero without reloading the page", async () => {
  h = await harness();
  const a = await h.createSchedule();
  const b = await h.createSchedule({ repository: REPOS[1] });
  const events = await h.openEvents();
  const count = async () => (await events.nextJson()).reviewCount;
  expect(await count()).toBe(0);
  const ids = [];
  for (const schedule of [a, b]) {
    h.fake.faults.dispatch.push({ kind: "status", status: 500 });
    const result = await h.call("POST", `/api/schedules/${schedule.id}/trigger`);
    ids.push(result.body.occurrence.latestAttempt.id);
    expect(await count()).toBe(ids.length);
  }
  for (const [index, id] of ids.entries()) {
    await h.call("POST", `/api/attempts/${id}/resolve`, { outcome: "not_dispatched" });
    expect(await count()).toBe(1 - index);
  }
});

test("an open event stream is told about API writes and scheduler ticks that change something, and nothing else", async () => {
  h = await harness({ start: "2026-11-02T12:00:30Z" });
  const events = await h.openEvents({ scoped: false });
  expect(events.response.headers.get("content-type")).toBe("text/event-stream");
  expect((await events.nextFrame())?.raw).toBe("retry: 3000\n\n");

  await h.createSchedule({ cron: "* * * * *" });
  expect((await events.next())?.event).toBe("change");

  const change = events.next();
  await h.tick(); // nothing is due yet
  h.clock.advance(10_000);
  await h.tick(); // nor ten seconds on: a tick with nothing to do writes nothing
  await h.call("GET", "/api/schedules");
  expect(Bun.peek.status(change)).toBe("pending");

  h.clock.advance(MINUTE);
  await h.tick(); // the minute's occurrence is dispatched
  expect((await change)?.event).toBe("change");
});

test("an open event stream learns of a token's new last-used time at the next tick", async () => {
  h = await harness();
  const created = await h.issueToken();
  const events = await h.openEvents({ scoped: false });
  await events.nextFrame(); // the retry line
  const change = events.next();

  await h.tick();
  expect(Bun.peek.status(change)).toBe("pending");

  await h.call("GET", "/api/meta", undefined, created.headers);
  await h.tick();
  expect((await change)?.event).toBe("change");
});

test("the event stream requires the operator credential", async () => {
  h = await harness();
  expect((await h.app.fetch(new Request(`${TEST_ORIGIN}/api/events`))).status).toBe(401);
});

test("an operator session event stream ends on logout without affecting other sessions, and ends on session expiry", async () => {
  h = await harness();
  const openSession = async (cookie: string) => {
    const stream = await h.openEvents({ cookie });
    expect((await stream.next("initial session stream sync"))?.event).toBe("sync");
    return stream;
  };

  const { cookie: firstCookie } = await h.signIn();
  const { cookie: secondCookie } = await h.signIn();
  const first = await openSession(firstCookie);
  const second = await openSession(secondCookie);

  // Confirm both streams are alive and receiving scoped events before logout.
  await h.createSchedule({ name: "BeforeLogout" });
  expect((await first.next("first stream event"))?.event).toBe("change");
  expect((await second.next("second stream event"))?.event).toBe("change");

  // Logging out the first session closes its stream immediately with no further change events.
  const out = await h.app.fetch(new Request(`${TEST_ORIGIN}/logout`, { method: "POST", headers: { cookie: firstCookie } }));
  expect(out.status).toBe(303);
  await h.createSchedule({ name: "AfterLogout" });
  expect(await first.next("logged-out stream to close")).toBeNull();
  // The other operator session's stream stays open and receives the new change.
  let secondEvent = await second.next("second stream event after first logout");
  while (secondEvent && !secondEvent.data?.includes("schedules")) {
    secondEvent = await second.next("second stream event after first logout");
  }
  expect(secondEvent?.event).toBe("change");

  // A session that expires while its SSE stream is open closes on the periodic 60s liveness check.
  jest.useFakeTimers();
  const { cookie: expiringCookie } = await h.signIn();
  const expiring = await openSession(expiringCookie);
  await h.createSchedule({ name: "BeforeExpiry" });
  expect((await expiring.next("expiring stream alive"))?.event).toBe("change");
  h.clock.advance(31 * 24 * 60 * MINUTE);
  jest.advanceTimersByTime(MINUTE);
  expect(await expiring.next("expired session stream to close")).toBeNull();
});

test("publish skips reviewBadge and webhooksWork when zero streams are connected", async () => {
  h = await harness();
  const reviewSpy = spyOn(h.app.store, "countAttemptsNeedingReview");
  const webhookSpy = spyOn(h.app.store, "getWebhook");
  try {
    const before = firstView((await h.call("GET", "/")).text).revision;
    reviewSpy.mockClear();
    webhookSpy.mockClear();

    await h.createSchedule({ name: "IdlePublish" });
    expect(reviewSpy).toHaveBeenCalledTimes(0);
    expect(webhookSpy).toHaveBeenCalledTimes(0);
    const after = (await h.call("GET", "/api/schedules")).headers.get("x-scheduler-revision");
    expect(after).not.toBe(before);

    const stream = await h.openEvents();
    expect((await stream.next("sync"))?.event).toBe("sync");
    reviewSpy.mockClear();
    webhookSpy.mockClear();
    await h.createSchedule({ name: "ActivePublish" });
    expect((await stream.next("change"))?.event).toBe("change");
    expect(reviewSpy).toHaveBeenCalledTimes(1);
    expect(webhookSpy).toHaveBeenCalledTimes(1);

    // A transient DB failure in webhooksWork must not advance published before broadcasting.
    webhookSpy.mockRejectedValueOnce(new Error("transient webhook read failure"));
    await h.createSchedule({ name: "RetryAfterPublishFailure" });
    await h.tick();
    const retried = await stream.nextJson("retried change after transient webhooksWork failure");
    expect(retried.changes).toContainEqual(expect.objectContaining({ resource: "schedules" }));
  } finally {
    reviewSpy.mockRestore();
    webhookSpy.mockRestore();
  }
});

test("SSE streams share one heartbeat timer that stops when the last stream closes, and backpressured streams close", async () => {
  h = await harness();
  jest.useFakeTimers();
  expect(jest.getTimerCount()).toBe(0);
  const openRaw = (scoped = true) =>
    h.app.fetch(new Request(`${TEST_ORIGIN}/api/events${scoped ? "?scoped=1" : ""}`, { headers: { authorization: `Bearer ${OPERATOR_TOKEN}` } }));

  const [res1, res2, res3] = await Promise.all([openRaw(true), openRaw(true), openRaw(false)]);
  const [r1, r2, r3] = [res1.body!.getReader(), res2.body!.getReader(), res3.body!.getReader()];
  expect(jest.getTimerCount()).toBe(1);

  await r1.cancel();
  await r2.cancel();
  expect(jest.getTimerCount()).toBe(1);

  const decoder = new TextDecoder();
  expect(decoder.decode((await r3.read()).value)).toBe("retry: 3000\n\n");
  jest.advanceTimersByTime(5_000);
  expect(decoder.decode((await r3.read()).value)).toBe(": ping\n\n");

  await r3.cancel();
  expect(jest.getTimerCount()).toBe(0);

  // A stalled stream that never reads is closed once backpressure fills its buffer.
  const stalled = await openRaw(true);
  expect(jest.getTimerCount()).toBe(1);
  const payload = "x".repeat(4000);
  for (let i = 0; i < 32 && jest.getTimerCount() > 0; i++) {
    await h.app.store.record([{ resource: "runs", repository: `${REPOS[0]}/${payload}-${i}` }]);
    await h.tick();
  }
  expect(jest.getTimerCount()).toBe(0);
  await stalled.body!.cancel();
});

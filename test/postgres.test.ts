import { afterEach, describe, expect, jest, test } from "bun:test";
import { SQL, type Socket } from "bun";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigError, loadConfig } from "../src/config";
import { postgres } from "../src/database";
import { TAG_LAST_RELEASE } from "../src/fake-github";
import { MINUTE, OPERATOR_TOKEN, POSTGRES, REPOS, deliver, emptyDatabase, harness, postgresErrorServer, requestsDuring, TEST_ORIGIN, within, type Harness } from "./harness";

let h: Harness | undefined;
const after: (() => unknown)[] = [];
afterEach(async () => {
  jest.useRealTimers();
  await h?.cleanup();
  h = undefined;
  for (const undo of after.splice(0).reverse()) await undo();
});

test("with Postgres unreachable the process exits and says why, without the password", async () => {
  const closed = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const { port } = closed;
  closed.stop(true);
  const started = Bun.spawn([process.execPath, join(import.meta.dir, "../src/main.ts")], {
    env: { OPERATOR_TOKEN, DATABASE_URL: `postgres://pipeline:hunter2-hunter2@127.0.0.1:${port}/pipeline`, FAKE_GITHUB: "1", PORT: "0" }, stdout: "pipe", stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([new Response(started.stdout).text(), new Response(started.stderr).text(), started.exited]);
  expect(err).toBe("Could not open the Postgres database that DATABASE_URL names: Failed to connect\n");
  expect(code).toBe(1);
  expect(out).not.toContain("hunter2");
});

test("startup Postgres failure redacts raw password, decoded password, and normalized URL", async () => {
  const rawPassword = "my%21secret%20pass";
  const decodedPassword = "my!secret pass";
  const server = postgresErrorServer(
    `auth failed for postgres://pipeline:${rawPassword}@127.0.0.1/pipeline (raw=${rawPassword} decoded=${decodedPassword})`,
  );
  after.push(server.stop);
  const started = Bun.spawn([process.execPath, join(import.meta.dir, "../src/main.ts")], {
    env: { OPERATOR_TOKEN, DATABASE_URL: `postgres://pipeline:${rawPassword}@127.0.0.1:${server.port}/pipeline?sslmode=disable`, FAKE_GITHUB: "1", PORT: "0" },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([new Response(started.stdout).text(), new Response(started.stderr).text(), started.exited]);
  expect(code).toBe(1);
  expect(out).not.toContain(rawPassword);
  expect(out).not.toContain(decodedPassword);
  expect(err).not.toContain(rawPassword);
  expect(err).not.toContain(decodedPassword);
  expect(err).toContain("postgres://pipeline:[redacted]@127.0.0.1/pipeline (raw=[redacted] decoded=[redacted])");
});

test.each(["mysql://pipeline:hunter2-hunter2@db/pipeline", "hunter2-hunter2", ""])("a DATABASE_URL_FILE that holds no Postgres URL stops the start instead of choosing SQLite: %p", async (content) => {
  const dir = mkdtempSync(join(tmpdir(), "database-url-"));
  after.push(() => rmSync(dir, { recursive: true }));
  await Bun.write(join(dir, "url"), content);
  const load = () => loadConfig({ OPERATOR_TOKEN, FAKE_GITHUB: "1", DATABASE_URL_FILE: join(dir, "url") });
  expect(load).toThrow(new ConfigError("Invalid configuration:\n- DATABASE_URL (or DATABASE_URL_FILE) must be a postgres:// URL"));
});

test.each([
  { DATABASE_URL: "" },
  { DATABASE_URL: "   " },
  { DATABASE_URL_FILE: "" },
])("an explicitly set empty DATABASE_URL or DATABASE_URL_FILE stops the start instead of choosing SQLite: %p", (env) => {
  expect(loadConfig({ OPERATOR_TOKEN, FAKE_GITHUB: "1" }).databaseUrl).toBeNull();
  expect(() => loadConfig({ OPERATOR_TOKEN, FAKE_GITHUB: "1", ...env })).toThrow(
    new ConfigError("Invalid configuration:\n- DATABASE_URL (or DATABASE_URL_FILE) must be a postgres:// URL"),
  );
});

test("an unreadable *_FILE becomes a ConfigError and exits cleanly without a stack trace", async () => {
  const dir = mkdtempSync(join(tmpdir(), "missing-secret-"));
  after.push(() => rmSync(dir, { recursive: true }));
  const missing = join(dir, "does-not-exist");

  expect(() => loadConfig({ OPERATOR_TOKEN, FAKE_GITHUB: "1", DATABASE_URL_FILE: missing })).toThrow(
    new ConfigError("Invalid configuration:\n- DATABASE_URL_FILE could not be read: ENOENT"),
  );
  expect(() => loadConfig({ OPERATOR_TOKEN, FAKE_GITHUB: "1", COWTAIL_URL: "https://cowtail.example.com", COWTAIL_TOKEN_FILE: missing })).toThrow(
    new ConfigError("Invalid configuration:\n- COWTAIL_TOKEN_FILE could not be read: ENOENT"),
  );

  const started = Bun.spawn([process.execPath, join(import.meta.dir, "../src/main.ts")], {
    env: { OPERATOR_TOKEN, FAKE_GITHUB: "1", DATABASE_URL_FILE: missing, PORT: "0" },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [err, code] = await Promise.all([new Response(started.stderr).text(), started.exited]);
  expect(code).toBe(1);
  expect(err).toBe("Invalid configuration:\n- DATABASE_URL_FILE could not be read: ENOENT\n");
});

/** What stands between an app and the server, and can take it away: refusing connections, or leaving them unanswered. */
async function between(url: string) {
  const target = new URL(url);
  type Link = {
    up?: Socket;
    early: Buffer[];
    held?: Buffer[];
    notifications: string[];
    closed: ReturnType<typeof Promise.withResolvers<void>>;
    upClosed: ReturnType<typeof Promise.withResolvers<void>>;
  };
  const links = new Set<Socket<Link>>();
  let silent = false;
  let deaf = false;
  let holdRule: {
    pattern: RegExp;
    captured: ReturnType<typeof Promise.withResolvers<{ match: RegExpMatchArray; release(): void; linkClosed: Promise<void>; upClosed: Promise<void> }>>;
  } | undefined;
  const watchers: { pattern: RegExp; resolve: (match: RegExpMatchArray) => void }[] = [];
  const kept = Promise.withResolvers<void>();
  const unanswered = Promise.withResolvers<void>();
  /** A NotificationResponse. One sent to an idle connection comes by itself. */
  const unasked = (bytes: Buffer) => deaf && bytes[0] === "A".charCodeAt(0);
  const recordNotification = (link: Link, bytes: Buffer) => {
    for (let offset = 0; offset + 5 <= bytes.length; ) {
      const type = bytes[offset];
      const len = bytes.readInt32BE(offset + 1);
      if (len < 4 || offset + 1 + len > bytes.length) break;
      if (type === "A".charCodeAt(0) && len >= 9) {
        const end = bytes.indexOf(0, offset + 9);
        if (end > offset + 9 && end < offset + 1 + len) link.notifications.push(bytes.subarray(offset + 9, end).toString("utf8"));
      }
      offset += 1 + len;
    }
  };
  const listen = (port: number) => Bun.listen<Link>({
    hostname: "127.0.0.1", port, data: { early: [], notifications: [], closed: Promise.withResolvers<void>(), upClosed: Promise.withResolvers<void>() },
    socket: {
      async open(down) {
        down.data = { early: [], notifications: [], closed: Promise.withResolvers<void>(), upClosed: Promise.withResolvers<void>() };
        links.add(down);
        const up = await Bun.connect({
          hostname: target.hostname, port: Number(target.port || 5432),
          socket: {
            data: (_, bytes) => {
              const buf = Buffer.from(bytes);
              if (unasked(buf)) return kept.resolve();
              recordNotification(down.data, buf);
              if (!silent) down.write(buf);
            },
            close: () => {
              down.data.upClosed.resolve();
              down.end();
            },
          },
        });
        for (const bytes of down.data.early) up.write(bytes);
        down.data.up = up;
      },
      data(down, bytes) {
        if (silent) return unanswered.resolve();
        const buf = Buffer.from(bytes);
        const text = buf.toString("latin1");
        for (let i = watchers.length - 1; i >= 0; i--) {
          const match = text.match(watchers[i]!.pattern);
          if (match) watchers.splice(i, 1)[0]!.resolve(match);
        }
        if (down.data.held) {
          down.data.held.push(buf);
          return;
        }
        if (holdRule) {
          const match = text.match(holdRule.pattern);
          if (match) {
            const rule = holdRule;
            holdRule = undefined;
            const held = [buf];
            down.data.held = held;
            rule.captured.resolve({
              match,
              linkClosed: down.data.closed.promise,
              upClosed: down.data.upClosed.promise,
              release() {
                const queued = down.data.held ?? [];
                down.data.held = undefined;
                for (const chunk of queued) {
                  if (down.data.up) down.data.up.write(chunk);
                  else down.data.early.push(chunk);
                }
              },
            });
            return;
          }
        }
        if (down.data.up) down.data.up.write(buf);
        else down.data.early.push(buf);
      },
      close(down) {
        links.delete(down);
        down.data.closed.resolve();
        down.data.up?.end();
      },
    },
  });
  let listener = listen(0);
  const { port } = listener;
  after.push(() => listener.stop(true));
  return {
    url: Object.assign(new URL(url), { hostname: "127.0.0.1", port: String(port) }).href,
    clearNotifications() {
      for (const link of links) link.data.notifications.length = 0;
    },
    notificationsOn(channel: string) {
      for (const link of links) {
        if (link.data.notifications.includes(channel)) return [...link.data.notifications];
      }
      return [];
    },
    stop() {
      listener.stop(true);
      for (const link of links) link.terminate();
    },
    start: () => void (listener = listen(port)),
    silence: (on: boolean) => {
      silent = on;
      return unanswered.promise;
    },
    /** Keep from the app what the server sends unasked, as a pooler in transaction mode does. Resolves once something was. */
    deafen() {
      deaf = true;
      return kept.promise;
    },
    undeafen() {
      deaf = false;
    },
    holdQuery(pattern: RegExp) {
      const captured = Promise.withResolvers<{ match: RegExpMatchArray; release(): void; linkClosed: Promise<void>; upClosed: Promise<void> }>();
      holdRule = { pattern, captured };
      return captured.promise;
    },
    watchQuery(pattern: RegExp) {
      const seen = Promise.withResolvers<RegExpMatchArray>();
      watchers.push({ pattern, resolve: seen.resolve });
      return seen.promise;
    },
  };
}

describe.if(Boolean(POSTGRES))("on Postgres", () => {
  test("two copies started at once on an empty database migrate it once, and both serve", async () => {
    h = await harness();
    const { url, drop } = await emptyDatabase();
    after.push(drop);
    const copies = await Promise.all([h.start({ DATABASE_URL: url }), h.start({ DATABASE_URL: url })]);
    after.push(() => Promise.all(copies.map((copy) => copy.close())));
    expect([...(await copies[0]!.store.query("SELECT MIN(version) AS first, MAX(version) - MIN(version) + 1 - COUNT(*) AS missing FROM migrations", []))]).toEqual([{ first: 18, missing: 0 }]);
    await copies[0]!.store.addReleaseRepository(REPOS[0], 1);
    expect(await copies[1]!.store.listReleaseRepositories()).toEqual([REPOS[0]]);
    expect(copies[0]!.store.database).toBe(copies[1]!.store.database);
  });

  test("while the server is away requests get 503, and once it is back what GitHub did meanwhile is recorded", async () => {
    h = await harness({ start: "2026-11-02T02:59:55Z" });
    const server = await between(h.env.DATABASE_URL!);
    await h.restart({ DATABASE_URL: server.url });
    const schedule = await h.createSchedule();
    const status = async (path: string) => (await h!.call("GET", path)).status;

    // It goes away between a dispatch and its outcome.
    const hold = h.fake.holdNext(`/repos/${REPOS[0]}/actions/workflows/nightly.yml/dispatches`);
    h.clock.advance(5_000);
    const tick = h.tick();
    await hold.captured;
    server.stop();
    hold.release();
    await tick;
    expect([await status("/readyz"), await status("/api/schedules"), await status("/"), await status("/healthz")]).toEqual([503, 503, 503, 200]);
    expect((await h.call("POST", "/api/webhook")).body).toEqual({ error: "The database is unavailable" });

    server.start();
    h.clock.advance(MINUTE);
    await h.tick();
    expect([await status("/readyz"), await status("/api/schedules")]).toEqual([200, 200]);
    expect((await h.history(schedule.id)).map((o) => o.latestAttempt.dispatch.state)).toEqual(["accepted"]);
    expect(h.fake.dispatchRequests).toHaveLength(1);
    expect(h.logs.join("\n")).not.toContain(new URL(POSTGRES!).password);
  });

  test("a release dispatched as the server goes away is found once it is back, and holds nothing up", async () => {
    h = await harness();
    const server = await between(h.env.DATABASE_URL!);
    await h.restart({ DATABASE_URL: server.url });
    h.fake.setWorkflows(REPOS[0], [TAG_LAST_RELEASE]);
    const sha = h.fake.commit(REPOS[0], "Fix a bug");
    const cut = async () => h!.call("POST", "/api/releases", { repository: REPOS[0], tag: "v1.1.0", sha });
    const hold = h.fake.holdNext(`/repos/${REPOS[0]}/actions/workflows/release.yml/dispatches`);
    const cutting = cut();
    await hold.captured;
    server.stop();
    hold.release();
    expect((await cutting).status).toBe(503);
    server.start();
    await h.tick();
    expect(await cut()).toMatchObject({ status: 200, body: { release: { run: { id: h.fake.runs.at(-1)!.id } } } });
    expect(h.fake.dispatchRequests).toHaveLength(1);
  });

  test("a query that finds every connection taken gets 503, and there are never more than four", async () => {
    h = await harness();
    const { store } = h.app;
    const application = new URL(POSTGRES!).searchParams.get("application_name");
    if (application) expect(await h.sql("SHOW application_name")).toEqual([{ application_name: application }]);
    // Hold the pool's queries behind a separate session's lock until the readiness check times out.
    const blocker = new SQL(h.env.DATABASE_URL!, { adapter: "postgres", max: 1 });
    await blocker.unsafe("SELECT pg_advisory_lock(1)");
    const taken = Array.from({ length: 3 }, () => store.query("SELECT pg_advisory_xact_lock_shared(1)", []));
    try {
      jest.useFakeTimers();
      const refused = h.call("GET", "/readyz");
      expect(jest.getTimerCount()).toBe(1); // waiting for a free connection
      jest.advanceTimersByTime(5_000);
      expect((await refused).status).toBe(503);
    } finally {
      jest.useRealTimers();
      await blocker.close();
      await Promise.all(taken);
    }
    await Promise.all(Array.from({ length: 20 }, () => store.leads()));
    expect([...(await store.query("SELECT COUNT(*) AS n FROM pg_stat_activity WHERE datname = current_database()", []))]).toEqual([{ n: 4 }]);
  });

  test("a server that stops answering is given up on, and a new connection finds it once it answers", async () => {
    h = await harness();
    const server = await between(h.env.DATABASE_URL!);
    await h.restart({ DATABASE_URL: server.url });
    const received = server.silence(true);
    jest.useFakeTimers();
    const unanswered = h.call("GET", "/api/schedules");
    await within(received, "the proxy to receive the unanswered query");
    jest.advanceTimersByTime(15_000);
    expect((await unanswered).status).toBe(503);
    jest.useRealTimers();
    server.silence(false);
    expect((await h.call("GET", "/api/schedules")).status).toBe(200);
  });

  test("a connection that delivers no notifications, as through a transaction-mode pooler, is refused at start", async () => {
    h = await harness();
    const pooler = await between(h.env.DATABASE_URL!);
    const kept = pooler.deafen();
    jest.useFakeTimers();
    const started = h.start({ DATABASE_URL: pooler.url });
    await Promise.race([kept, started]);
    jest.advanceTimersByTime(5_000);
    await expect(started).rejects.toThrow("LISTEN gets no notifications over this connection, as through a pooler in transaction mode. Use a pooler in session mode, or connect to Postgres directly");
  });

  test("hears() cleans up its listener when LISTEN settles after timing out", async () => {
    h = await harness();
    const server = await between(h.env.DATABASE_URL!);
    const listenHeld = server.holdQuery(/LISTEN "([^"]+)"/);
    const unlistenSeen = server.watchQuery(/UNLISTEN/);
    const notifySeen = server.watchQuery(/pg_notify/);
    const pg = postgres(server.url);
    after.push(() => pg.close());

    jest.useFakeTimers();
    const opening = pg.open();
    const { match, release, linkClosed, upClosed } = await within(listenHeld, "LISTEN query to reach proxy");
    const channel = match[1]!;
    jest.advanceTimersByTime(5_000);
    await expect(opening).rejects.toThrow("LISTEN gets no notifications");
    jest.useRealTimers();

    release();
    const outcome = await within(
      Promise.race([
        linkClosed.then(() => "closed" as const),
        unlistenSeen.then(() => "unlistened" as const),
        notifySeen.then(() => "leaked-notify" as const),
      ]),
      "post-timeout LISTEN cleanup",
    );
    expect(["closed", "unlistened"]).toContain(outcome);
    if (outcome === "closed") await within(upClosed, "Postgres backend to close listener connection");

    const sentinel = Promise.withResolvers<void>();
    await pg.listen((msg) => {
      if (msg === "sentinel") sentinel.resolve();
    });
    server.clearNotifications();
    await pg.statement("SELECT pg_notify(?, 'leak'), pg_notify('pipeline_changes', 'sentinel')", [channel]);
    await within(sentinel.promise, "sentinel notification on pipeline_changes");
    expect(server.notificationsOn("pipeline_changes")).toEqual(["pipeline_changes"]);
  });

  test("hears() cleans up its listener when a notification times out after LISTEN already settled", async () => {
    h = await harness();
    const server = await between(h.env.DATABASE_URL!);
    const listenSeen = server.watchQuery(/LISTEN "([^"]+)"/);
    const kept = server.deafen();
    const pg = postgres(server.url);
    after.push(() => pg.close());

    jest.useFakeTimers();
    const opening = pg.open();
    const match = await within(listenSeen, "LISTEN query to reach proxy");
    const channel = match[1]!;
    await within(kept, "dropped notification at proxy");
    jest.advanceTimersByTime(5_000);
    await expect(opening).rejects.toThrow("LISTEN gets no notifications");
    jest.useRealTimers();

    server.undeafen();
    const sentinel = Promise.withResolvers<void>();
    await pg.listen((msg) => {
      if (msg === "sentinel") sentinel.resolve();
    });
    server.clearNotifications();
    await pg.statement("SELECT pg_notify(?, 'leak'), pg_notify('pipeline_changes', 'sentinel')", [channel]);
    await within(sentinel.promise, "sentinel notification on pipeline_changes");
    expect(server.notificationsOn("pipeline_changes")).toEqual(["pipeline_changes"]);
  });
});

describe.if(Boolean(POSTGRES))("two copies on one Postgres database", () => {
  const repository = REPOS[0];
  const RUNS = `/api/runs?repository=${repository}`;
  const addRun = () => h!.fake.addRun({ repository, workflow: "ci.yml", event: "push", ref: "main", status: "completed", conclusion: "success", createdAt: h!.clock.now() });

  async function copies(options: Parameters<typeof harness>[0] = {}) {
    h = await harness(options);
    return [h.at(h.app), h.at(await h.start())] as const;
  }
  /** Two of them, and what stands between the second and the server. */
  async function copiesWithBetween() {
    h = await harness();
    const server = await between(h.env.DATABASE_URL!);
    return [h.at(h.app), h.at(await h.start({ DATABASE_URL: server.url })), server] as const;
  }
  type Copy = Awaited<ReturnType<typeof copies>>[number];

  /** An open page: what it is told on connecting, and then as it comes. */
  async function open(copy: Copy, since = "", token = OPERATOR_TOKEN) {
    const stream = await copy.openEvents({ since, token });
    const next = () => stream.nextJson("a change on the other copy's event stream");
    /** Collect through the named change, or through closure for a revoked token. */
    async function collect(resource?: string) {
      const events = [];
      for (;;) {
        const event = await next();
        if (!event) {
          if (resource) throw new Error(`Stream closed before ${resource} changed`);
          return events;
        }
        events.push(event);
        if (resource && event.changes.some((c: { resource: string }) => c.resource === resource)) return events;
      }
    }
    return {
      next,
      upTo: (resource: string) => within(collect(resource), `the ${resource} change`),
      closed: () => within(collect(), "the revoked token's stream to close"),
    };
  }
  const told = (events: any[], resource: string) => events.flatMap((e) => e.changes).filter((c) => c.resource === resource);
  /** A change through a copy that nothing else in a test makes. */
  const last = (copy: Copy) => copy.issueToken({ name: "last" });

  test("a delivery to one has a page on the other told once", async () => {
    const [a, b] = await copies();
    const { secret } = (await a.call("POST", "/api/webhook")).body;
    const page = await open(b);
    await page.next();
    const run = addRun();
    expect((await deliver(a, secret, "workflow_run", { repository: { full_name: repository }, workflow_run: { id: run.id } })).status).toBe(204);
    await a.app.drain();
    await last(a);
    expect(told(await page.upTo("tokens"), "runs")).toEqual([{ resource: "runs", repository, id: run.id, seen: expect.any(String) }]);
    expect((await b.call("GET", RUNS)).body.runs).toHaveLength(1);
  });

  test("after a delivery to one no read on the other answers with what was before it, though no notification came", async () => {
    const [a, b, server] = await copiesWithBetween();
    const { secret } = (await a.call("POST", "/api/webhook")).body;
    server.deafen();
    const hold = h!.fake.holdNext(`/repos/${repository}/actions/runs`);
    const old = b.call("GET", RUNS);
    await hold.captured;
    addRun();
    await deliver(a, secret, "workflow_run", { repository: { full_name: repository }, workflow_run: {} });
    expect((await b.call("GET", RUNS)).body.runs).toHaveLength(1);
    hold.release();
    await old;
    expect((await b.call("GET", RUNS)).body.runs).toHaveLength(1);
  });

  test("a read under way on one when the other hears of a change is not saved as current, even by a clock that is ahead", async () => {
    const [a, b] = await copies();
    const { secret } = (await a.call("POST", "/api/webhook")).body;
    const hold = h!.fake.holdNext(`/repos/${repository}/actions/runs`);
    h!.clock.advance(MINUTE);
    const old = b.call("GET", RUNS);
    await hold.captured;
    h!.clock.advance(-MINUTE);
    addRun();
    await deliver(a, secret, "workflow_run", { repository: { full_name: repository }, workflow_run: {} });
    hold.release();
    await old;
    h!.clock.advance(MINUTE);
    expect((await b.call("GET", RUNS)).body.runs).toHaveLength(1);
  });

  test("a repository the App was added to is known to both once one hears of it", async () => {
    const [a, b] = await copies();
    const { secret } = (await a.call("POST", "/api/webhook")).body;
    const known = async () => (await b.call("GET", "/api/meta")).body.repositories;
    expect(await known()).toEqual(REPOS);
    h!.fake.install("example-org/added");
    await deliver(a, secret, "installation_repositories", { action: "added" });
    expect(await known()).toContain("example-org/added");
  });

  test("a run started through one that GitHub does not list yet has the other ask again soon", async () => {
    const [a, b] = await copies();
    const { id } = await h!.createSchedule();
    h!.fake.runListLagMs = 5_000;
    await a.call("POST", `/api/schedules/${id}/trigger`);
    expect((await b.call("GET", RUNS)).body.runs).toHaveLength(0);
    h!.clock.advance(15_000);
    expect((await b.call("GET", RUNS)).body.runs).toHaveLength(1);
  });

  test("changes made through one reach a page on the other once, in the order they were made", async () => {
    const [a, b] = await copies();
    const page = await open(a);
    let { revision } = await page.next();
    const ids = [];
    for (const name of ["One", "Two", "Three"]) ids.push((await b.call("POST", "/api/schedules", { name, repository, workflow: "nightly.yml", ref: "main", cron: "0 3 * * *", timezone: "UTC" })).body.schedule.id);
    await last(b);
    const events = await page.upTo("tokens");
    expect(told(events, "schedules").map((c) => c.id)).toEqual(ids);
    for (const event of events) {
      expect(event.previous).toBe(revision);
      ({ revision } = event);
    }
  });

  test("a copy that could not listen for a while tells its pages, once and in order, what was changed meanwhile", async () => {
    const [a, b, server] = await copiesWithBetween();
    const page = await open(b);
    await page.next();
    server.stop();
    const ids = [];
    for (const name of ["One", "Two", "Three"]) ids.push((await h!.createSchedule({ name })).id);
    server.start();
    const events = await page.upTo("schedules");
    await last(a);
    expect(told([...events, ...(await page.upTo("tokens"))], "schedules").map((c) => c.id)).toEqual(ids);
  });

  test("a tick finds what no notification told of", async () => {
    const [a, b] = await copies();
    const page = await open(b);
    await page.next();
    await a.app.store.query(`WITH next AS (UPDATE change_counter SET revision = revision + 1 RETURNING revision) INSERT INTO changes SELECT revision, '{"resource":"webhook"}' FROM next`, []);
    await b.app.tick();
    expect((await page.next()).changes).toEqual([{ resource: "webhook" }]);
  });

  test("a page that moves from one to the other is told what it missed, and nothing when it missed nothing", async () => {
    const [a, b] = await copies();
    const { id } = await h!.createSchedule();
    const { revision } = await (await open(a)).next();
    expect((await (await open(b, revision)).next()).changes).toEqual([]);
    await a.call("POST", `/api/schedules/${id}/pause`);
    expect((await (await open(b, revision)).next()).changes).toEqual([{ resource: "schedules", id }]);
  });

  test("a transaction that is rolled back is heard of nowhere", async () => {
    const [a, b] = await copies();
    const page = await open(b);
    const { revision } = await page.next();
    const { store } = a.app;
    await expect(store.locked(async () => {
      await store.addReleaseRepository(repository, 1);
      throw new Error("rolled back");
    })).rejects.toThrow("rolled back");
    await last(a);
    expect(await page.next()).toMatchObject({ previous: revision, changes: [{ resource: "tokens" }] });
  });

  test("a token revoked through one loses its open stream on the other", async () => {
    const [a, b] = await copies();
    const { id, secret } = await a.issueToken({ permissions: { read: "all" } });
    const stream = await open(b, "", secret);
    await a.call("DELETE", `/api/tokens/${id}`);
    await stream.closed();
  });

  test("an operator session signed out on one copy loses its open stream on the other without receiving later changes", async () => {
    const [a, b] = await copies();
    const { cookie } = await a.signIn();

    const stream = await b.openEvents({ cookie });
    expect((await stream.next("initial sync"))?.event).toBe("sync");

    await h!.createSchedule({ name: "BeforeCrossCopyLogout" });
    expect((await stream.next("change before logout"))?.event).toBe("change");

    expect((await a.app.fetch(new Request(`${TEST_ORIGIN}/logout`, { method: "POST", headers: { cookie } }))).status).toBe(303);
    await h!.createSchedule({ name: "AfterCrossCopyLogout" });
    expect(await stream.next("cross-copy logged-out stream to close")).toBeNull();
  });

  test("a rate limit one meets stops the other's requests for that installation until it ends, and no others", async () => {
    const other = "other-org/tools";
    const [a, b] = await copies({ repositories: [repository, other] });
    const refs = async (name: string) => (await b.call("GET", `/api/refs?repository=${name}`)).status;
    await b.call("GET", "/api/meta");
    const { id } = await h!.createSchedule();
    h!.fake.faults.dispatch.push({ kind: "status", status: 429, headers: { "retry-after": "120" }, body: { message: "API rate limit exceeded" } });
    await a.call("POST", `/api/schedules/${id}/trigger`);
    expect(await requestsDuring(h!.fake, async () => expect(await refs(repository)).toBe(502))).toEqual([]);
    expect(await refs(other)).toBe(200);
    h!.clock.advance(2 * MINUTE);
    expect(await refs(repository)).toBe(200);
  });

  test("a GET on a copy whose LISTEN notification has not landed yet stamps X-Scheduler-Revision with the post-publish revision", async () => {
    const [a, b, server] = await copiesWithBetween();
    const before = (await b.call("GET", "/api/schedules")).headers.get("x-scheduler-revision")!;
    const dropped = server.deafen();
    const { id } = await h!.createSchedule({ name: "CrossCopyRevision" });
    await within(dropped, "the LISTEN notification to be withheld from copy B");
    const after = (await a.call("GET", "/api/schedules")).headers.get("x-scheduler-revision")!;
    expect(after).not.toBe(before);

    const res = await b.call("GET", "/api/schedules");
    expect(res.status).toBe(200);
    expect(res.body.schedules.map((s: { id: number }) => s.id)).toContain(id);
    expect(res.headers.get("x-scheduler-revision")).toBe(after);

    const unauth = await b.app.fetch(new Request(`${TEST_ORIGIN}/api/schedules`));
    expect(unauth.status).toBe(401);
    expect(unauth.headers.get("x-scheduler-revision")).toBeNull();
  });
});

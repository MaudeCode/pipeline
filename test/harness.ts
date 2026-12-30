import { SQL } from "bun";
import { createHmac, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp, type App } from "../src/app";
import { loadConfig } from "../src/config";
import { demoObserver, demoPeer, seedDemo } from "../src/demo";
import { postgres } from "../src/database";
import { NO_PERMISSIONS, Store, type Permissions, type TokenLimits } from "../src/store";
import { FakeGitHub } from "../src/fake-github";
import { Logger } from "../src/log";

export { NO_PERMISSIONS };

export const TEST_ORIGIN = "http://pipeline.test";
export const OPERATOR_TOKEN = "op-token-0123456789abcdef";
export const REPOS: [string, string] = ["example-org/api", "example-org/web"];
export const MINUTE = 60_000;

/** The Postgres server every harness gets a database of its own on, as a user who may create them; unset, each has an SQLite file. */
export const POSTGRES = process.env.TEST_DATABASE_URL;

/** Run one statement on that server, or on one database of it. */
export async function onServer(statement: string, url = POSTGRES!): Promise<void> {
  const server = new SQL(url, { adapter: "postgres", max: 1 });
  try {
    await server.unsafe(statement);
  } finally {
    await server.close();
  }
}

// The disposable container owns this schema-only template until teardown.
// External servers and explicit emptyDatabase() callers still start from scratch.
let template: Promise<string> | undefined;
async function migrateTemplate(): Promise<string> {
  const blank = await emptyDatabase();
  const store = await Store.open(postgres(blank.url));
  await store.close();
  return blank.name;
}

/** Give each test its own database, including its own change-log identity. */
export async function emptyDatabase({ migrated = false } = {}) {
  const name = `pipeline_test_${randomBytes(6).toString("hex")}`;
  const url = Object.assign(new URL(POSTGRES!), { pathname: `/${name}` }).href;
  const drop = () => onServer(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
  if (migrated && process.env.POSTGRES_CONTAINER) {
    const schema = await (template ??= migrateTemplate());
    await onServer(`CREATE DATABASE ${name} TEMPLATE ${schema}`);
    try {
      await onServer("UPDATE change_counter SET database = gen_random_uuid()::text", url);
    } catch (error) {
      await drop();
      throw error;
    }
  } else {
    await onServer(`CREATE DATABASE ${name}`);
  }
  return { name, url, drop };
}

/** Fail a missing signal at its source, even if the test has stopped the application's timers. */
export async function within<T>(signal: Promise<T>, waitingFor: string, ms = 4_000): Promise<T> {
  const deadline = AbortSignal.timeout(ms);
  const expired = Promise.withResolvers<never>();
  const fail = () => expired.reject(new Error(`Timed out waiting for ${waitingFor}`));
  deadline.addEventListener("abort", fail);
  try {
    return await Promise.race([signal, expired.promise]);
  } finally {
    deadline.removeEventListener("abort", fail);
  }
}

/** Deterministic clock shared by the app and the fake GitHub API. */
export class Clock {
  t: number;
  constructor(iso: string) {
    this.t = Date.parse(iso);
  }
  now = () => this.t;
  private deadlines = new Map<AbortController, number>();
  deadline = (ms: number) => {
    const controller = new AbortController();
    this.deadlines.set(controller, this.t + ms);
    return controller.signal;
  };
  set(iso: string) {
    this.advance(Date.parse(iso) - this.t);
  }
  advance(ms: number) {
    this.t += ms;
    for (const [controller, at] of this.deadlines) {
      if (this.t < at) continue;
      this.deadlines.delete(controller);
      controller.abort(new DOMException("The operation timed out.", "TimeoutError"));
    }
  }
}

export type Harness = Awaited<ReturnType<typeof harness>>;

/** One turn of one copy's loop, and what it finds to do. */
export async function tickAndDrain(target: Pick<Harness, "app"> | App): Promise<void> {
  const app = "app" in target ? target.app : target;
  await app.tick();
  await app.drain();
}

/** One turn of each copy's loop, and what it finds to do. */
export async function tickCopies(...copies: App[]) {
  for (const copy of copies) await tickAndDrain(copy);
}

/** Record every GitHub request received by `fake` while `fn` runs. */
export async function requestsDuring(fake: Pick<FakeGitHub, "requests">, fn: () => unknown): Promise<string[]> {
  const before = fake.requests.length;
  await fn();
  return fake.requests.slice(before);
}

/** Temporarily override properties on `globalThis` (including non-writable ones) and restore their descriptors on exit. */
export function withGlobals<T>(overrides: Record<string, unknown>, fn: () => T): T {
  const saved = new Map<string, PropertyDescriptor | undefined>();
  const restore = () => {
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  };
  try {
    for (const [key, value] of Object.entries(overrides)) {
      saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
      Object.defineProperty(globalThis, key, { configurable: true, value });
    }
    const result = fn();
    if (result instanceof Promise) return result.finally(restore) as T;
    restore();
    return result;
  } catch (error) {
    restore();
    throw error;
  }
}

/** Extract and parse the embedded `<script id="first-view">` JSON payload from a page's HTML. */
export function firstView<T = any>(html: string): T {
  const embedded = html.match(/<script id="first-view" type="application\/json">(.*?)<\/script>/s)?.[1];
  if (embedded === undefined) throw new Error('Missing <script id="first-view" type="application/json">');
  if (embedded.includes("<")) throw new Error('Embedded first-view JSON contains unescaped "<"');
  return JSON.parse(embedded) as T;
}

export type SseFrame = {
  event?: string;
  data?: string;
  id?: string;
  retry?: number;
  raw: string;
};

function parseSseFrame(part: string): SseFrame {
  const frame: SseFrame = { raw: `${part}\n\n` };
  const data: string[] = [];
  for (const rawLine of part.split("\n")) {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (!line || line.startsWith(":")) continue;
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    const value = colon === -1 ? "" : line[colon + 1] === " " ? line.slice(colon + 2) : line.slice(colon + 1);
    if (field === "event") frame.event = value;
    else if (field === "data") data.push(value);
    else if (field === "id") frame.id = value;
    else if (field === "retry") {
      const n = Number(value);
      if (Number.isFinite(n)) frame.retry = n;
    }
  }
  if (data.length) frame.data = data.join("\n");
  return frame;
}

export type OpenEventsOptions = {
  app?: App;
  url?: string;
  path?: string;
  scoped?: boolean;
  since?: string;
  token?: string | null;
  cookie?: string;
  headers?: Record<string, string>;
  signal?: AbortSignal;
  allowError?: boolean;
};

export type EventStream = {
  response: Response;
  /** Read the next raw SSE frame (including `retry:` and comments), or `null` when the stream closes. */
  nextFrame(waitingFor?: string, ms?: number): Promise<SseFrame | null>;
  /** Read the next SSE event frame (skipping `retry:` and comment frames), or `null` when the stream closes. */
  next(waitingFor?: string, ms?: number): Promise<SseFrame | null>;
  /** Read the next SSE event frame and parse its `data` as JSON, or `null` when the stream closes. */
  nextJson<T = any>(waitingFor?: string, ms?: number): Promise<T | null>;
  /** Cancel the underlying stream reader. */
  close(): Promise<void>;
  /** Iterate raw SSE frames until EOF or abort, without a per-frame timeout. */
  [Symbol.asyncIterator](): AsyncIterator<SseFrame>;
};

/** Open a buffered SSE stream parser for `/api/events` (in-process `app` or external `url`). */
export async function openEvents(opts: OpenEventsOptions): Promise<EventStream> {
  if (!opts.url && !opts.app) throw new Error("openEvents requires either `app` or `url`");
  const headers: Record<string, string> = {};
  if (opts.cookie) {
    headers.cookie = opts.cookie;
  } else if (opts.token !== null) {
    const token = opts.token ?? (opts.url ? undefined : OPERATOR_TOKEN);
    if (token) headers.authorization = `Bearer ${token}`;
  }
  Object.assign(headers, opts.headers);

  let target: string;
  if (opts.url) {
    target = opts.url;
  } else {
    const params = new URLSearchParams();
    if (opts.scoped ?? true) params.set("scoped", "1");
    if (opts.since !== undefined && opts.since !== "") params.set("since", opts.since);
    const base = opts.path ?? "/api/events";
    const query = params.toString();
    target = `${TEST_ORIGIN}${base}${query ? (base.includes("?") ? "&" : "?") + query : ""}`;
  }

  const response = opts.url
    ? await fetch(target, { headers, signal: opts.signal })
    : await opts.app!.fetch(new Request(target, { headers, signal: opts.signal }));

  if (!response.ok && !opts.allowError) {
    throw new Error(`GET ${target} answered ${response.status}: ${await response.text()}`);
  }

  const queue: SseFrame[] = [];
  let buffer = "";
  let closed = !response.ok || !response.body;
  const decoder = new TextDecoder();
  const reader = response.ok ? response.body?.getReader() : undefined;

  async function readRaw(): Promise<SseFrame | null> {
    while (!queue.length) {
      if (!reader || closed) return null;
      const { done, value } = await reader.read();
      if (done) {
        buffer += decoder.decode();
        if (buffer.trim()) {
          queue.push(parseSseFrame(buffer));
          buffer = "";
        }
        closed = true;
        return queue.shift() ?? null;
      }
      buffer = (buffer + decoder.decode(value, { stream: true })).replaceAll("\r\n", "\n");
      const parts = buffer.split("\n\n");
      buffer = parts.pop()!;
      for (const part of parts) {
        if (part.length) queue.push(parseSseFrame(part));
      }
    }
    return queue.shift() ?? null;
  }

  async function readEvent(): Promise<SseFrame | null> {
    for (;;) {
      const frame = await readRaw();
      if (frame === null) return null;
      if (frame.event !== undefined || frame.data !== undefined) return frame;
    }
  }

  return {
    response,
    nextFrame: (waitingFor = "the next event stream frame", ms = 4_000) => within(readRaw(), waitingFor, ms),
    next: (waitingFor = "the next event stream event", ms = 4_000) => within(readEvent(), waitingFor, ms),
    async nextJson<T = any>(waitingFor = "the next JSON event stream frame", ms = 4_000): Promise<T | null> {
      const frame = await within(readEvent(), waitingFor, ms);
      return frame === null ? null : (JSON.parse(frame.data!) as T);
    },
    async close() {
      if (closed) return;
      closed = true;
      await reader?.cancel().catch(() => {});
    },
    async *[Symbol.asyncIterator]() {
      for (;;) {
        const frame = await readRaw();
        if (frame === null) return;
        yield frame;
      }
    },
  };
}

export type IssueTokenOptions = {
  name?: string;
  permissions?: Partial<Permissions> | Record<string, unknown>;
  repositories?: string[] | null;
  limits?: TokenLimits;
  headers?: Record<string, string>;
};

type CallFn = (method: string, path: string, body?: unknown, headers?: Record<string, string>) => Promise<{
  status: number;
  headers: Headers;
  text: string;
  body: any;
}>;

/** Issue an API token through `POST /api/tokens` and return its metadata, bearer headers, and bound `send()` helper. */
export async function issueToken(target: { call: CallFn }, opts: IssueTokenOptions = {}) {
  const { name = "agent", permissions = {}, repositories = null, limits, headers } = opts;
  const payload = limits === undefined ? { name, permissions, repositories } : { name, permissions, repositories, limits };
  const res = await target.call("POST", "/api/tokens", payload, headers);
  if (res.status !== 201) throw new Error(`issueToken failed (${res.status}): ${res.text}`);
  const secret = res.body.secret as string;
  const token = res.body.token as { id: number; name: string; permissions: Permissions; repositories: string[] | null; limits: TokenLimits };
  const authHeaders = { authorization: `Bearer ${secret}` };
  return {
    id: token.id,
    secret,
    token,
    headers: authHeaders,
    send: (method: string, path: string, body?: unknown, extra?: Record<string, string>) =>
      target.call(method, path, body, { ...authHeaders, ...extra }),
  };
}

export type SignInOptions = {
  app?: App;
  url?: string;
  token?: string;
  headers?: Record<string, string>;
};

/** Sign in through `POST /login` and return the session cookie, headers for `h.call()`, and raw response. */
export async function signIn(opts: SignInOptions = {}) {
  if (!opts.url && !opts.app) throw new Error("signIn requires either `app` or `url`");
  const token = opts.token ?? OPERATOR_TOKEN;
  const body = new URLSearchParams({ token });
  const res = opts.url
    ? await fetch(new URL("/login", opts.url), { method: "POST", body, headers: opts.headers, redirect: "manual" })
    : await opts.app!.fetch(new Request(`${TEST_ORIGIN}/login`, { method: "POST", body, headers: opts.headers }));
  if (res.status !== 303) throw new Error(`signIn failed (${res.status})`);
  const raw = res.headers.getSetCookie().find((c) => c.startsWith("gs_session=")) ?? res.headers.get("set-cookie");
  if (!raw) throw new Error("signIn returned no session cookie");
  const cookie = raw.split(";")[0]!;
  return {
    res,
    cookie,
    headers: { authorization: "", cookie },
  };
}

/** A disposable database, a fake GitHub API, and a running app wired to both. */
export async function harness(opts: { start?: string; realTime?: boolean; repositories?: string[]; env?: Record<string, string>; /** Use the demo world (`FakeGitHub.demo`) and its Releases list. */ demo?: boolean; /** Reaches Cowtail and Apple. */ fetch?: typeof fetch; /** Always SQLite, for what is about a database of an earlier release. */ sqlite?: boolean } = {}) {
  const clock = new Clock(opts.start ?? "2026-11-02T12:00:00Z");
  const now = opts.realTime ? Date.now : clock.now;
  const repositories = opts.repositories ?? REPOS;
  const fake = opts.demo ? FakeGitHub.demo(now) : FakeGitHub.start(repositories, now);
  const dir = mkdtempSync(join(tmpdir(), "pipeline-test-"));
  const postgres = POSTGRES && !opts.sqlite ? await emptyDatabase({ migrated: true }) : null;
  const logs: string[] = [];
  const env = {
    OPERATOR_TOKEN,
    GITHUB_APP_ID: fake.appId,
    GITHUB_APP_PRIVATE_KEY: fake.privateKeyPem,
    GITHUB_API_URL: fake.url,
    DATA_DIR: dir,
    ...(postgres && { DATABASE_URL: postgres.url }),
    COOKIE_SECURE: "false",
    ...opts.env,
  };
  const apps: App[] = [];
  const streams: EventStream[] = [];
  const start = async (overrides: Record<string, string> = {}) => {
    const app = await createApp({ demoRelay: opts.demo ? fake.relayQuery : undefined, demoObserver: opts.demo ? demoObserver : undefined, config: loadConfig({ ...env, ...overrides }), now, deadline: opts.realTime ? undefined : clock.deadline, log: new Logger((l) => logs.push(l), now), fetch: opts.fetch ?? (opts.demo ? demoPeer(fake) : undefined) });
    apps.push(app);
    return app;
  };
  let app = await start();
  if (opts.demo) await seedDemo(app, fake, now());

  const caller = (to: () => App) => async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const res = await to().fetch(
      new Request(`${TEST_ORIGIN}${path}`, {
        method,
        headers: { authorization: `Bearer ${OPERATOR_TOKEN}`, "content-type": "application/json", ...headers },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
    );
    const text = await res.text();
    return { status: res.status, headers: res.headers, text, body: text && res.headers.get("content-type")?.includes("json") ? JSON.parse(text) : null };
  };
  const call = caller(() => app);
  const openFor = (to: () => App) => async (opts: Omit<OpenEventsOptions, "app" | "url"> = {}) => {
    const stream = await openEvents({ ...opts, app: to() });
    streams.push(stream);
    return stream;
  };
  const signInFor = (to: () => App) => (opts: Omit<SignInOptions, "app" | "url"> = {}) =>
    signIn({ ...opts, app: to() });
  const issueFor = (to: () => App) => (opts: IssueTokenOptions = {}) =>
    issueToken({ call: caller(to) }, opts);

  return {
    clock,
    /** What the app and the fake GitHub take the time to be: `clock`'s, or the system's with `realTime`. */
    now,
    fake,
    dir,
    env,
    logs,
    get app() {
      return app;
    },
    /** Open a second app on the same database, as a restarted or overlapping process would. */
    start,
    /** A new process in place of the app. On SQLite nothing tells it that the old one is gone, as after a crash; on Postgres the old one says so, or it would be waited for. */
    async restart(overrides?: Record<string, string>) {
      if (postgres) await app.close().catch(() => {});
      app = await start(overrides);
      return app;
    },
    call,
    openEvents: openFor(() => app),
    signIn: signInFor(() => app),
    issueToken: issueFor(() => app),
    /** One of several apps on the database, to call and deliver to. */
    at: (copy: App) => ({
      app: copy,
      call: caller(() => copy),
      openEvents: openFor(() => copy),
      signIn: signInFor(() => copy),
      issueToken: issueFor(() => copy),
    }),
    /** Run SQL on the app's database as it stands, while the app has nothing of its own running. */
    sql: async (text: string, ...values: unknown[]): Promise<any[]> => [...(await app.store.query(text, values))],
    /** Undo later column additions once for all SQLite fixtures that replay old migrations. */
    async rewindSqlite(version: 2 | 3 | 13 | 17) {
      if (postgres) throw new Error("Only an SQLite fixture can replay SQLite migrations");
      await app.store.query(`
        ALTER TABLE starts DROP COLUMN run_attempt;
        ALTER TABLE deployments DROP COLUMN min_attempt;
        ALTER TABLE attempts DROP COLUMN min_run_attempt;
        ALTER TABLE attempts DROP COLUMN workflow_attempt;
        ALTER TABLE attempts DROP COLUMN workflow_followed_at;
        ALTER TABLE starts DROP COLUMN build_intent;
        ALTER TABLE sessions DROP COLUMN renewing_until;
        ALTER TABLE attempts DROP COLUMN copy_id;
        ${version >= 13 ? "ALTER TABLE webhook DROP COLUMN every_event;" : ""}
        PRAGMA user_version = ${version};
      `, []);
    },
    /** Differs once anything has been written to the database, but for a copy saying that it is there. */
    async writes(): Promise<unknown> {
      if (!postgres) return (await app.store.query("SELECT total_changes() AS n", []))[0]!.n;
      const tables = await app.store.query("SELECT tablename AS name FROM pg_tables WHERE schemaname = 'public' AND tablename <> 'copies'", []);
      // The transaction that wrote each row, which an update to the same values changes too.
      return app.store.query(tables.map(({ name }) => `SELECT '${name}' AS name, COUNT(*) AS n, MAX(xmin::text::bigint) AS last FROM ${name}`).join(" UNION ALL ") + " ORDER BY name", []).then((rows) => JSON.stringify([...rows]));
    },
    tick: () => app.tick(),
    async createSchedule(fields: Record<string, unknown> = {}) {
      const res = await call("POST", "/api/schedules", {
        name: "Nightly",
        repository: REPOS[0],
        workflow: "nightly.yml",
        ref: "main",
        cron: "0 3 * * *",
        timezone: "UTC",
        inputs: {},
        ...fields,
      });
      if (res.status !== 201) throw new Error(`create failed: ${res.text}`);
      return res.body.schedule;
    },
    async history(scheduleId?: number) {
      return (await call("GET", `/api/occurrences${scheduleId ? `?scheduleId=${scheduleId}` : ""}`)).body.occurrences as any[];
    },
    async cleanup() {
      // Cancel open event streams before draining/closing apps so nothing hangs on an open reader.
      await Promise.allSettled(streams.splice(0).map((s) => s.close()));
      // Free any requests a timed-out test left hanging before waiting for its ticks.
      fake.stop();
      for (const a of apps) a.leave();
      await Promise.allSettled(apps.map((a) => a.drain()));
      for (const a of apps) await a.close().catch(() => {});
      await postgres?.drop();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** A delivery as GitHub sends one: the JSON body, signed with `secret`. */
export function deliver(h: Pick<Harness, "app">, secret: string, event: string, payload: unknown) {
  return deliverBody(h, secret, event, JSON.stringify(payload));
}

export function deliverBody(h: Pick<Harness, "app">, secret: string, event: string, body: string, id = crypto.randomUUID()) {
  const signature = `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
  return h.app.fetch(
    new Request(`${TEST_ORIGIN}/webhooks/github`, { method: "POST", body, headers: { "content-type": "application/json", "content-length": String(Buffer.byteLength(body)), "x-github-delivery": id, "x-github-event": event, "x-hub-signature-256": signature } }),
  );
}

/** A Postgres listener that declines SSL and answers startup with a fatal 28P01 ErrorResponse carrying `message`. */
export function postgresErrorServer(message: string) {
  const fields = Buffer.from(`SFATAL\0C28P01\0M${message}\0\0`);
  const packet = Buffer.alloc(5 + fields.length);
  packet[0] = 0x45; // ErrorResponse 'E'
  packet.writeInt32BE(4 + fields.length, 1);
  fields.copy(packet, 5);
  const listener = Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      data(socket, bytes) {
        if (bytes.length === 8 && Buffer.from(bytes).readInt32BE(4) === 80877103) socket.write("N");
        else {
          socket.write(packet);
          socket.end();
        }
      },
    },
  });
  return { port: listener.port, stop: () => listener.stop(true) };
}

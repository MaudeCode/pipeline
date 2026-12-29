import { setTimeout as delay } from "node:timers/promises";
import { FULL_SHA, relayId, repositoryKey } from "./validation";
import { UUID, type Config } from "./config";
import type { Logger } from "./log";
import { APPLE_PATH, WEBHOOK_PATH, webhookLimit } from "./webhook";

type Relay = NonNullable<Config["relay"]>;
type Receive = (req: Request, path: string, id: string) => Promise<Response>;
// The DOM declaration used by the browser files hides Bun's TLS options and ping/pong.
const Client = WebSocket as unknown as new (url: string, options: Bun.WebSocketOptions) => Bun.WebSocket;

function fields(obj: unknown, names: string[]): obj is Record<string, unknown> {
  return !!obj && typeof obj === "object" && Object.keys(obj).length === names.length &&
    names.every(name => Object.hasOwn(obj, name));
}

/** Reconstruct only a provider POST. Neither a URL nor any credentials come from the gateway. */
function request(item: Record<string, unknown>) {
  const { route, provider, headers, body } = item;
  const apple = provider === "apple";
  if (typeof route !== "string" || (apple ? !route.startsWith(APPLE_PATH) || !/^[0-9]+$/.test(route.slice(APPLE_PATH.length)) :
      provider !== "github" || route !== WEBHOOK_PATH)) throw new Error();
  const required = apple ? ["x-apple-signature"] : ["x-hub-signature-256", "x-github-event", "x-github-delivery"];
  if (!fields(headers, required) || typeof body !== "string") throw new Error();
  const supplied = new Headers({ "content-type": "application/json" });
  for (const name of required) {
    const value = headers[name];
    if (typeof value !== "string" || !/^[A-Za-z0-9_=-]{1,128}$/.test(value)) throw new Error();
    supplied.set(name, value);
  }
  return new Request("https://pipeline.invalid" + route, { method: "POST", headers: supplied, body: decode(body, webhookLimit(apple)) });
}

function decode(body: unknown, limit: number) {
  if (typeof body !== "string") throw new Error();
  const bytes = Buffer.from(body, "base64");
  if (bytes.length > limit || bytes.toString("base64") !== body) throw new Error();
  return bytes;
}

const operations = new Map([
  ["preview", "GET"], ["snapshot", "GET"], ["notes", "GET"], ["notes/history", "GET"],
  ["reserve", "POST"], ["receipt", "POST"], ["writeNotes", "POST"],
]);
export const RELAY_BODY_LIMIT = 1024 * 1024;
type Respond = (request: Request) => Promise<Response>;

/** Only the fixed operation selects a method and route. The original workflow still has to authenticate. */
async function build(item: Record<string, unknown>, respond: Respond) {
  const { id, op, headers, sha } = item;
  const names = ["v", "type", "id", "op", "headers", "body"];
  if (sha !== undefined) {
    if (op !== "preview" || typeof sha !== "string" || !FULL_SHA.test(sha)) throw new Error();
    names.push("sha");
  }
  if (!fields(item, names) || typeof id !== "string" || !UUID.test(id) || typeof op !== "string" ||
      !headers || typeof headers !== "object" || Array.isArray(headers) || Buffer.byteLength(JSON.stringify(headers)) > 16384) throw new Error();
  const method = operations.get(op);
  if (!method) throw new Error();
  const supplied = new Headers();
  for (const [key, value] of Object.entries(headers)) {
    if ((key !== "authorization" && key !== "content-type") || typeof value !== "string" || /[\r\n\0]/.test(value)) throw new Error();
    supplied.set(key, value);
  }
  const bytes = decode(item.body, method === "GET" ? 0 : RELAY_BODY_LIMIT);
  const path = (op === "writeNotes" ? "notes" : op) + (sha ? "?sha=" + sha : "");
  const response = await respond(new Request("https://pipeline.invalid/api/builds/v1/" + path, {
    method, headers: supplied, body: method === "POST" ? bytes : undefined,
  }));
  const body = Buffer.from(await response.arrayBuffer());
  if (body.length > RELAY_BODY_LIMIT) throw new Error();
  return { type: "response", id, status: response.status, body: body.toString("base64"),
    headers: { "content-type": response.headers.get("content-type"), "cache-control": "no-store" } };
}

export const relayApp = "xenon";
function cursor(message: Record<string, unknown>, ready = false) {
  const { revision, etag } = message;
  const keys = ["v", "type", "revision", "etag"];
  if (ready) keys.push("app");
  if (!fields(message, keys) || typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 0 ||
      (ready ? message.type !== "ready" || message.app !== relayApp : message.type !== "published" && message.type !== "stale")) throw new Error();
  if (ready && revision === 0 && etag === null) return { revision, etag };
  if (revision === 0 || typeof etag !== "string" || !/^"[0-9a-f]{32}"$/.test(etag)) throw new Error();
  return { revision, etag };
}

export type CachePeer = {
  current: ReturnType<typeof cursor>;
  confirmed?: number;
  publish(revision: number, etag: string, bytes: Uint8Array): Promise<boolean>;
};
type Live = { respond: Respond; peers: Set<CachePeer>; refresh: () => Promise<void> };

const jitter = (ms: number) => Math.round(ms * (0.5 + Math.random() / 2));

function openRelay(config: Relay, port: number) {
  return new Client(`wss://${config.host}:${port}/v1/pipeline`, {
    headers: { Authorization: "Bearer " + config.token },
    tls: { ca: config.ca, serverName: config.host, rejectUnauthorized: true },
    perMessageDeflate: false,
  });
}

/** An exchange has one reply and a deadline independent of the heartbeat. Never reuse a disconnected lease. */
async function session(config: Relay, port: number, receive: Receive, stop: AbortSignal, healthy: () => void, live?: Live) {
  const socket = openRelay(config, port);
  const opened = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<void>();
  const requests = new Map<string, Promise<void>>();
  let peer: CachePeer | undefined;
  let reply: PromiseWithResolvers<Record<string, unknown>> | undefined;
  let processing = false;
  let alive = true;
  const disconnect = () => {
    closed.resolve();
    opened.reject(new Error());
    reply?.reject(new Error());
    if (socket.readyState !== WebSocket.CLOSED) socket.terminate();
  };
  const leave = () => { if (!processing) disconnect(); };
  stop.addEventListener("abort", leave);
  socket.addEventListener("open", () => opened.resolve());
  socket.addEventListener("close", disconnect);
  socket.addEventListener("error", disconnect);
  socket.addEventListener("pong", () => { alive = true; });
  function send(command: object) {
    if (socket.readyState !== WebSocket.OPEN) throw new Error();
    socket.send(JSON.stringify({ v: 1, ...command }));
  }
  socket.addEventListener("message", ({ data }) => {
    try {
      if (typeof data !== "string" || Buffer.byteLength(data) > 2 * RELAY_BODY_LIMIT) return disconnect();
      const item = JSON.parse(data);
      if (item?.v !== 1) return disconnect();
      if (live && peer && item.type === "request") {
        if (stop.aborted || requests.size >= 8 || requests.has(item.id)) return disconnect();
        const work = build(item, live.respond).then(send).catch(disconnect).finally(() => requests.delete(item.id));
        requests.set(item.id, work);
        return;
      }
      if (!reply || (item.type !== "delivery" && Buffer.byteLength(data) > 1024)) return disconnect();
      reply.resolve(item);
      reply = undefined;
    } catch {
      disconnect();
    }
  });
  const heartbeat = setInterval(() => {
    if (!alive || socket.readyState !== WebSocket.OPEN) return disconnect();
    alive = false;
    socket.ping();
  }, 15_000);
  let timer = setTimeout(disconnect, 10_000);
  async function exchange(command: object) {
    send(command);
    timer = setTimeout(disconnect, 10_000);
    reply = Promise.withResolvers<Record<string, unknown>>();
    try {
      return await reply.promise;
    } finally {
      clearTimeout(timer);
    }
  }
  try {
    await opened.promise;
    clearTimeout(timer);
    if (live) {
      peer = {
        current: cursor(await exchange({ type: "live" }), true),
        async publish(revision, etag, bytes) {
          const result = await exchange({ type: "publish", app: relayApp, revision, etag, body: Buffer.from(bytes).toString("base64") });
          if (result.type === "invalid") return false;
          const next = cursor(result);
          if (result.type === "published" && (next.revision !== revision || next.etag !== etag)) throw new Error();
          if (next.revision < revision) throw new Error();
          this.current = next;
          return result.type === "published";
        },
      };
      healthy();
      live.peers.add(peer);
      void live.refresh();
      await closed.promise;
      throw new Error();
    }
    let idle = 250;
    while (!stop.aborted) {
      const item = await exchange({ type: "next" });
      if (item.type === "empty" && fields(item, ["v", "type"])) {
        healthy();
        await delay(jitter(idle), undefined, { signal: stop });
        idle = Math.min(idle * 2, 5000);
        continue;
      }
      if (!fields(item, ["v", "type", "id", "lease", "provider", "route", "headers", "body"]) || item.type !== "delivery" ||
          !relayId(item.id) ||
          typeof item.lease !== "string" || !UUID.test(item.lease)) throw new Error();
      const { id, lease } = item;
      processing = true;
      let accepted = false;
      try {
        const req = request(item);
        accepted = (await receive(req, new URL(req.url).pathname, id)).ok;
      } catch {
        // No payloads, headers, provider errors or handshake material in logs.
      }
      const done = await exchange({ type: accepted ? "ack" : "retry", id, lease });
      if (!fields(done, ["v", "type", "id"]) || done.id !== id || (done.type !== "ok" && done.type !== "stale")) throw new Error();
      processing = false;
      healthy();
      idle = 250;
    }
  } finally {
    clearTimeout(timer);
    clearInterval(heartbeat);
    stop.removeEventListener("abort", leave);
    if (peer) live?.peers.delete(peer);
    socket.terminate();
    await Promise.all(requests.values());
  }
}

/** Both listeners run on every copy, independently of the scheduler lease. */
export function connectRelay(config: Relay, receive: Receive, respond: Respond, sync: (peer: CachePeer) => Promise<void>, log: Logger) {
  const controller = new AbortController();
  const { signal } = controller;
  const peers = new Set<CachePeer>();
  // Both listeners share one cache. Coalesce ticks and reconnects without losing a change during a write.
  let pending: Promise<void> | undefined;
  let again = false;
  function refresh(): Promise<void> {
    again = true;
    return pending ??= (async () => {
      while (again && !signal.aborted) {
        again = false;
        const peer = [...peers].sort((a, b) => b.current.revision - a.current.revision)[0];
        if (peer) await sync(peer).catch(() => log.warn("Relay changelog sync failed"));
      }
    })().finally(() => { pending = undefined; });
  }
  const live = { respond, peers, refresh };
  async function listen(port: number, mode?: Live) {
    let backoff = 500;
    while (!signal.aborted) {
      try {
        await session(config, port, receive, signal, () => { backoff = 500; }, mode);
      } catch {
        if (signal.aborted) break;
        log.warn("Relay disconnected, retrying", { port });
        await delay(jitter(backoff), undefined, { signal }).catch(() => {});
        backoff = Math.min(30_000, backoff * 2);
      }
    }
  }
  const drained = Promise.all(config.ports.flatMap(port => [listen(port), listen(port, live)])).then(() => pending);
  return { refresh, leave: () => controller.abort(), drained };
}

export type RelayScope = { repository: string; appId: string | null } | null;
export type RelayCommand = { scope: RelayScope } & (
  { type: "health"; after: string | null } | { type: "replay"; id: string; generation: number }
);
export type RelayQuery = (copy: number, command: RelayCommand) => Promise<unknown>;

/** A separate, bounded exchange. A stuck delivery must never silence monitoring. */
export function diagnostics(config: Relay): RelayQuery {
  return (copy, command) => new Promise((resolve) => {
    const socket = openRelay(config, config.ports[copy]!);
    let opened = false;
    let finished = false;
    const finish = (answer?: unknown) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      resolve(answer ?? (opened ? "stale" : "offline"));
      socket.terminate();
    };
    const timer = setTimeout(() => finish(), 4000);
    socket.addEventListener("open", () => {
      opened = true;
      socket.send(JSON.stringify({ v: 1, ...command }));
    });
    socket.addEventListener("message", ({ data }) => {
      try {
        if (typeof data === "string" && Buffer.byteLength(data) <= 32 * 1024) {
          const answer = JSON.parse(data);
          if (answer && typeof answer === "object") return finish(answer);
        }
      } catch { /* Never report the raw reply. */ }
      finish();
    });
    socket.addEventListener("error", () => finish());
    socket.addEventListener("close", () => finish());
  });
}

const natural = (n: unknown): n is number => Number.isSafeInteger(n) && Number(n) >= 0;
const timestamp = (n: unknown): n is number | null => n === null || (natural(n) && n < 8.64e15);
const peerNames = ["peer-a", "peer-b"] as const;

/** Explicitly allowlist every field before presenting even an authenticated peer's response. */
function snapshot(answer: unknown, scope: RelayScope) {
  if (!fields(answer, ["v", "type", "peers", "depth", "oldest", "retrying", "failed", "lastSuccess", "pressure", "failures", "more"]) ||
      answer.v !== 1 || answer.type !== "health") return null;
  const { peers, depth, oldest, retrying, failed, lastSuccess, pressure, failures, more } = answer;
  if (!Array.isArray(peers) || peers.length !== new Set(peers).size || !peers.every(p => peerNames.includes(p)) ||
      !natural(depth) || !natural(retrying) || !natural(failed) || failed + retrying > depth ||
      !timestamp(oldest) || !timestamp(lastSuccess) || typeof pressure !== "boolean" || typeof more !== "boolean" ||
      !Array.isArray(failures) || failures.length > 50 || failures.length > failed) return null;
  const rows = [];
  for (const row of failures) {
    if (!fields(row, ["id", "generation", "source", "reason"])) return null;
    const { id, generation, source, reason } = row;
    if (!relayId(id) || !natural(generation) ||
        (reason !== "expired" && reason !== "refused") ||
        (source !== null && (typeof source !== "string" || !/^(apple:[0-9]{1,32}|[a-z0-9_.-]{1,100}\/[a-z0-9_.-]{1,100})$/.test(source))) ||
        (scope && source !== repositoryKey(scope.repository) && (!scope.appId || source !== "apple:" + scope.appId))) return null;
    rows.push({ deliveryId: id, generation, source, reason });
  }
  return { peers, queue: { depth, oldest, retrying, failed, lastSuccess,
    pressure: !scope && pressure, failures: rows, more } };
}

export async function relayHealth(query: RelayQuery, scope: RelayScope, after: string | null = null) {
  const reads = await Promise.all([0, 1].map(async copy => {
    const answer = await query(copy, { type: "health", scope, after }).catch(() => "offline");
    const data = snapshot(answer, scope);
    return { data, state: data ? "online" : answer === "offline" ? "offline" : "stale" };
  }));
  // Both listeners see one database. Never add their counts or splice two pages together.
  const queue = reads.find(read => read.data)?.data?.queue ?? null;
  const copies = reads.map(({ data, state }, i) => ({
    name: i === 0 ? "Relay A" : "Relay B", state,
    peers: peerNames.map(name => ({ name, connected: data ? data.peers.includes(name) : null })),
  }));
  const connected = copies.flatMap(c => c.peers).filter(p => p.connected).length;
  const state = !queue ? copies.some(c => c.state === "stale") ? "stale" : "offline" :
    connected === 4 ? "healthy" : connected ? "degraded" : "disconnected";
  return { state, copies, queue } as const;
}

export async function replay(query: RelayQuery, scope: RelayScope, id: string, generation: number) {
  for (const copy of [0, 1]) {
    const answer = await query(copy, { type: "replay", scope, id, generation }).catch(() => "unknown");
    if (answer === "offline") continue; // No upgrade, so nothing was sent.
    if (fields(answer, ["v", "type", "id"]) && answer.v === 1 && answer.id === id &&
        (answer.type === "queued" || answer.type === "stale")) return answer.type;
    return "unknown";
  }
  return "offline";
}

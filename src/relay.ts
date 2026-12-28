import { setTimeout as delay } from "node:timers/promises";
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
  const bytes = Buffer.from(body, "base64");
  if (bytes.length > webhookLimit(apple) || bytes.toString("base64") !== body) throw new Error();
  return new Request("https://pipeline.invalid" + route, { method: "POST", headers: supplied, body: bytes });
}

const jitter = (ms: number) => Math.round(ms * (0.5 + Math.random() / 2));

/** An exchange has one reply and a deadline independent of the heartbeat. Never reuse a disconnected lease. */
async function session(config: Relay, port: number, receive: Receive, stop: AbortSignal, healthy: () => void) {
  const socket = new Client(`wss://${config.host}:${port}/v1/pipeline`, {
    headers: { Authorization: "Bearer " + config.token },
    tls: { ca: config.ca, serverName: config.host, rejectUnauthorized: true },
    perMessageDeflate: false,
  });
  const opened = Promise.withResolvers<void>();
  let reply: PromiseWithResolvers<string> | undefined;
  let processing = false;
  let alive = true;
  const disconnect = () => {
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
  socket.addEventListener("message", ({ data }) => {
    if (!reply || typeof data !== "string" || Buffer.byteLength(data) > 2 * 1024 * 1024) return disconnect();
    reply.resolve(data);
    reply = undefined;
  });
  const heartbeat = setInterval(() => {
    if (!alive || socket.readyState !== WebSocket.OPEN) return disconnect();
    alive = false;
    socket.ping();
  }, 15_000);
  let timer = setTimeout(disconnect, 10_000);
  async function exchange(command: object) {
    if (socket.readyState !== WebSocket.OPEN) throw new Error();
    timer = setTimeout(disconnect, 10_000);
    socket.send(JSON.stringify({ v: 1, ...command }));
    reply = Promise.withResolvers<string>();
    const raw = await reply.promise;
    clearTimeout(timer);
    const message = JSON.parse(raw);
    if (message?.v !== 1 || (message.type !== "delivery" && Buffer.byteLength(raw) > 1024)) throw new Error();
    return message;
  }
  try {
    await opened.promise;
    clearTimeout(timer);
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
          typeof item.id !== "string" || !/^[0-9a-f]{64}$/.test(item.id) ||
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
    socket.terminate();
  }
}

/** Both listeners run on every copy, independently of the scheduler lease. */
export function connectRelay(config: Relay, receive: Receive, log: Logger) {
  const controller = new AbortController();
  const { signal } = controller;
  const drained = Promise.all(config.ports.map(async port => {
    let backoff = 500;
    while (!signal.aborted) {
      try {
        await session(config, port, receive, signal, () => { backoff = 500; });
      } catch {
        if (signal.aborted) break;
        log.warn("Relay disconnected, retrying", { port });
        await delay(jitter(backoff), undefined, { signal }).catch(() => {});
        backoff = Math.min(30_000, backoff * 2);
      }
    }
  }));
  return { leave: () => controller.abort(), drained };
}

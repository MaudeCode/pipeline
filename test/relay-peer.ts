import { expect } from "bun:test";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createApp, type App } from "../src/app";
import { Logger } from "../src/log";
import { loadConfig } from "../src/config";
import { within, type Harness } from "./harness";

export const tokens = ["a".repeat(64), "b".repeat(64)];
export type Socket = Bun.ServerWebSocket<string>;
function peer(tls: { key: string; cert: string }) {
  function channel() {
    const stream = new TransformStream<{ socket: Socket; command: Record<string, any> }>();
    const writer = stream.writable.getWriter();
    const reader = stream.readable.getReader();
    return {
      send: (socket: Socket, command: object) => writer.write({ socket, command }),
      async read() {
        const { value } = await within(reader.read(), "Relay command on " + server.port);
        return value!;
      },
    };
  }
  const deliveries = tokens.map(channel);
  const live = tokens.map(channel);
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0, tls,
    fetch(req, server) {
      const token = req.headers.get("authorization")?.match(/^Bearer (.+)$/)?.[1];
      if (token && tokens.includes(token) && req.url.endsWith("/v1/pipeline") && !req.headers.has("sec-websocket-extensions") &&
          server.upgrade(req, { data: token })) return;
      return new Response(null, { status: 403 });
    },
    websocket: {
      data: "" as string,
      message(socket, message) {
        const command = JSON.parse(message.toString());
        const channels = ["live", "response", "publish"].includes(command.type) ? live : deliveries;
        void channels[tokens.indexOf(socket.data)]!.send(socket, command);
      },
    },
  });
  async function receive(replica: number, expected: object) {
    const { command, socket } = await deliveries[replica]!.read();
    expect(command).toEqual({ v: 1, ...expected });
    return socket;
  }
  async function finish(replica: number, type: "ack" | "retry", claim: { id: string; lease: string }, status = "ok") {
    const socket = await receive(replica, { type, ...claim });
    socket.send(JSON.stringify({ v: 1, type: status, id: claim.id }));
    return socket;
  }
  const read = (replica: number) => live[replica]!.read();
  async function open(replica: number, revision = 0, etag: string | null = null) {
    const { command, socket } = await read(replica);
    expect(command).toEqual({ v: 1, type: "live" });
    socket.send(JSON.stringify({ v: 1, type: "ready", app: "xenon", revision, etag }));
    return socket;
  }
  return { open, read, port: server.port!, stop: () => server.stop(true), finish, next: (replica: number) => receive(replica, { type: "next" }) };
}

export async function relayPair(h: Harness, send?: typeof fetch) {
  const copies: App[] = [];
  const peers: ReturnType<typeof peer>[] = [];

  async function close() {
    for (const copy of copies) copy.leave();
    await Promise.all(peers.map(p => p.stop()));
    await Promise.all(copies.map(c => c.close()));
  }
  try {
    const path = join(h.dir, "relay.key");
    const cert = execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256",
      "-nodes", "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost", "-keyout", path], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    const tls = { key: readFileSync(path, "utf8"), cert };
    const log = new Logger(line => h.logs.push(line), h.clock.now);
    const a = peer(tls);
    peers.push(a);
    const b = peer(tls);
    peers.push(b);

    for (const token of tokens) {
      const env = { ...h.env, RELAY_HOST: "localhost", RELAY_TOKEN: token, RELAY_CA: cert, RELAY_PUBLIC_URL: "https://gateway.example" };
      const config = loadConfig(env);
      expect(config.relay?.ports).toEqual([11443, 12443]);
      expect(() => loadConfig({ ...env, RELAY_HOST: "localhost:443/other" })).toThrow("RELAY");
      expect(() => loadConfig({ ...env, RELAY_PUBLIC_URL: "https://user@gateway.example/path" })).toThrow("RELAY");
      config.relay!.ports = [a.port, b.port];
      copies.push(await createApp({ config, log, now: h.clock.now, fetch: send }));
    }
    return { a, b, copies, close };
  } catch (error) {
    await close();
    throw error;
  }
}

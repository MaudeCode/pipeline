import { expect, spyOn, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createApp, type App } from "../src/app";
import { Logger } from "../src/log";
import { loadConfig } from "../src/config";
import { app, applePeer } from "./apple-peer";
import { harness, OPERATOR_TOKEN, REPOS, TEST_ORIGIN, within } from "./harness";
import fixtures from "./relay-v1.json";

const tokens = ["a".repeat(64), "b".repeat(64)];
const base = { OPERATOR_TOKEN, FAKE_GITHUB: "1" };
test("Relay requires the complete private trust configuration and a hostname alone", () => {
  for (const env of [{ RELAY_HOST: "relay.example" }, { RELAY_TOKEN: tokens[0] },
    { RELAY_HOST: "user@relay.example:443/path", RELAY_TOKEN: tokens[0], RELAY_CA: "invalid" }]) {
    expect(() => loadConfig({ ...base, ...env })).toThrow("RELAY");
  }
});

type Socket = Bun.ServerWebSocket<string>;
function peer(tls: { key: string; cert: string }) {
  const requests = new Map(tokens.map(token => [token, new TransformStream<{ socket: Socket; command: unknown }>()]));
  const writers = new Map([...requests].map(([key, stream]) => [key, stream.writable.getWriter()]));
  const readers = [...requests.values()].map(stream => stream.readable.getReader());
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0, tls,
    fetch(req, server) {
      const token = req.headers.get("authorization")?.match(/^Bearer (.+)$/)?.[1];
      if (token && requests.has(token) && req.url.endsWith("/v1/pipeline") && !req.headers.has("sec-websocket-extensions") &&
          server.upgrade(req, { data: token })) return;
      return new Response(null, { status: 403 });
    },
    websocket: {
      data: "" as string,
      message(socket, message) {
        void writers.get(socket.data)!.write({ socket, command: JSON.parse(message.toString()) });
      },
    },
  });
  async function receive(replica: number, expected: object) {
    const { value } = await within(readers[replica]!.read(), "Relay command on " + server.port);
    expect(value?.command).toEqual({ v: 1, ...expected });
    return value!.socket;
  }
  async function finish(replica: number, type: "ack" | "retry", claim: { id: string; lease: string }, status = "ok") {
    const socket = await receive(replica, { type, ...claim });
    socket.send(JSON.stringify({ v: 1, type: status, id: claim.id }));
    return socket;
  }
  return { port: server.port!, stop: () => server.stop(true), finish, next: (replica: number) => receive(replica, { type: "next" }) };
}

test("both replicas pull from both authenticated Relay peers and recover a lost acknowledgement", async () => {
  const [github, apple] = [fixtures[0]!, fixtures[1]!];
  const observer = app(REPOS[0], "42", "us");
  observer.config.webhookSecret = apple.secret;
  const h = await harness({ env: applePeer([observer], Date.now).env });
  const copies: App[] = [];
  const peers: ReturnType<typeof peer>[] = [];
  const release = Promise.withResolvers<void>();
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
    await h.app.store.setWebhookSecret(github.secret, h.clock.now());
    for (const token of tokens) {
      const env = { ...h.env, RELAY_HOST: "localhost", RELAY_TOKEN: token, RELAY_CA: cert };
      const config = loadConfig(env);
      expect(config.relay?.ports).toEqual([11443, 12443]);
      expect(() => loadConfig({ ...env, RELAY_HOST: "localhost:443/other" })).toThrow("RELAY");
      config.relay!.ports = [a.port, b.port];
      copies.push(await createApp({ config, log, now: h.clock.now }));
    }
    const [first, second, standby, failover] = await Promise.all([a.next(0), a.next(1), b.next(0), b.next(1)]);
    const offer = (socket: Socket, item: Omit<typeof github.delivery, "headers"> & { headers: Record<string, string | undefined> }) => {
      const lease = crypto.randomUUID();
      socket.send(JSON.stringify({ ...item, lease }));
      return { id: item.id, lease };
    };
    const started = Promise.withResolvers<void>();
    const store = copies[0]!.store;
    const original = store.recordDelivery.bind(store);
    const hold = spyOn(store, "recordDelivery").mockImplementationOnce(async (...args) => {
      started.resolve();
      await within(release.promise, "release held delivery");
      await original(...args);
    });
    const before = await store.revision();
    offer(first, github.delivery);
    await within(started.promise, "delivery in progress");
    first.terminate();
    release.resolve();
    const retry = offer(failover, github.delivery);
    expect(await b.finish(1, "ack", retry, "stale")).toBe(failover);
    hold.mockRestore();
    expect(await b.next(1)).toBe(failover);
    expect(await a.next(0)).not.toBe(first);
    const { route, body, headers } = github.delivery;
    const direct = await copies[1]!.fetch(new Request(TEST_ORIGIN + route, {
      method: "POST", body: Buffer.from(body, "base64"), headers: new Headers(Object.entries(headers)),
    }));
    expect(direct.status).toBe(204);
    const changes = await store.changesBetween(before, await store.revision());
    expect(changes?.filter(c => c.resource === "webhook")).toHaveLength(1);
    for (const invalid of [
      { headers: { ...headers, "x-hub-signature-256": "sha256=" + "0".repeat(64) } },
      { headers: { ...headers, authorization: "unexpected" } },
      { id: "0".repeat(64) },
      { route: "/api/connections" },
    ]) {
      const refused = offer(second, { ...github.delivery, ...invalid });
      await a.finish(1, "retry", refused);
      expect(await a.next(1)).toBe(second);
    }
    standby.send(JSON.stringify({ v: 1, type: "empty" }));
    expect(await b.next(0)).toBe(standby);
    const accepted = offer(standby, apple.delivery);
    await b.finish(0, "ack", accepted);
    for (const value of [...tokens, github.secret, apple.secret, body, github.delivery.id]) expect(h.logs.join("")).not.toContain(value);
    expect(await h.sql("SELECT id FROM webhook_receipts ORDER BY id")).toEqual([apple, github].map(f => ({ id: f.delivery.id })));
  } finally {
    release.resolve();
    for (const copy of copies) copy.leave();
    await Promise.all(peers.map(p => p.stop()));
    await Promise.all(copies.map(c => c.close()));
    await h.cleanup();
  }
});

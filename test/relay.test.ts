import { expect, spyOn, test } from "bun:test";
import { relayPair, tokens, type Socket } from "./relay-peer";
import { loadConfig } from "../src/config";
import { app, applePeer } from "./apple-peer";
import { harness, OPERATOR_TOKEN, REPOS, TEST_ORIGIN, within } from "./harness";
import fixtures from "./relay-v1.json";

const base = { OPERATOR_TOKEN, FAKE_GITHUB: "1" };
test("Relay requires the complete private trust configuration and a hostname alone", () => {
  for (const env of [{ RELAY_PUBLIC_URL: "https://gateway.example" }, { RELAY_HOST: "relay.example" }, { RELAY_TOKEN: tokens[0] },
    { RELAY_HOST: "user@relay.example:443/path", RELAY_TOKEN: tokens[0], RELAY_CA: "invalid" }]) {
    expect(() => loadConfig({ ...base, ...env })).toThrow("RELAY");
  }
});

test("both replicas pull from both authenticated Relay peers and recover a lost acknowledgement", async () => {
  const [github, apple] = [fixtures[0]!, fixtures[1]!];
  const observer = app(REPOS[0], "42", "us");
  observer.config.webhookSecret = apple.secret;
  const h = await harness({ env: applePeer([observer], Date.now).env });
  const release = Promise.withResolvers<void>();
  const { a, b, copies, close } = await relayPair(h);
  try {
    await h.app.store.setWebhookSecret(github.secret, h.clock.now());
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
    await close();
    await h.cleanup();
  }
});

test("Relay closes a live connection on an unrecognized operation, header, query or body", async () => {
  const h = await harness();
  const { a, b, close } = await relayPair(h);
  try {
    const sockets = await Promise.all([a.open(0), a.open(1), b.open(0), b.open(1)]);
    for (const [i, invalid] of [{ op: "../connections" }, { headers: { cookie: "session" } }, { sha: "a".repeat(40) }, { body: "e30=" }].entries()) {
      sockets[i]!.send(JSON.stringify({ v: 1, type: "request", id: crypto.randomUUID(), op: "snapshot", headers: {}, body: "", ...invalid }));
    }
    const replacements = await Promise.all([a.open(0), a.open(1), b.open(0), b.open(1)]);
    replacements.forEach((socket, i) => expect(socket).not.toBe(sockets[i]!));
  } finally {
    await close();
    await h.cleanup();
  }
});

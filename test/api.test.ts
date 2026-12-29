import { clientAssets, pages } from "./assets";
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { RateLimiter } from "../src/auth";
import { Logger } from "../src/log";
import { MINUTE, OPERATOR_TOKEN, REPOS, harness, TEST_ORIGIN, type Harness } from "./harness";

let h: Harness;
afterEach(() => h?.cleanup());

const VALID = { name: "Nightly", repository: REPOS[0], workflow: "nightly.yml", ref: "main", cron: "0 3 * * *", timezone: "UTC", inputs: {} };

describe("authentication", () => {
  test("API and UI require the operator credential; health endpoints do not", async () => {
    h = await harness();
    expect((await h.call("GET", "/healthz", undefined, { authorization: "" })).status).toBe(200);
    expect((await h.call("GET", "/api/meta")).body.version).toBe("0.0.0-dev");
    expect((await h.call("GET", "/readyz", undefined, { authorization: "" })).status).toBe(200);
    expect((await h.call("GET", "/api/schedules", undefined, { authorization: "" })).status).toBe(401);
    expect((await h.call("GET", "/api/schedules", undefined, { authorization: "Bearer wrong-token-0123456789" })).status).toBe(401);
    for (const path of ["/", "/history"]) {
      const ui = await h.call("GET", path, undefined, { authorization: "" });
      expect(ui.text).toContain('action="/login"');
      expect(ui.text).toContain('href="/v/0.0.0-dev/favicon.png"');
      expect(ui.text).not.toContain("/schedules.js");
      expect(ui.text).not.toContain('id="first-view"');
    }
    const icon = await h.app.fetch(new Request(`${TEST_ORIGIN}/favicon.png`));
    expect(icon.status).toBe(200);
    expect(icon.headers.get("content-type")).toBe("image/png");

    const form = (token: string) =>
      h.app.fetch(new Request(`${TEST_ORIGIN}/login`, { method: "POST", body: new URLSearchParams({ token }) }));
    expect((await form("wrong-token-0123456789")).status).toBe(401);
    const signedIn = await form(OPERATOR_TOKEN);
    expect(signedIn.status).toBe(303);
    const cookie = signedIn.headers.get("set-cookie")!.split(";")[0]!;
    // Lax sends the valid session when returning through an external top-level link.
    expect(signedIn.headers.get("set-cookie")).toContain("HttpOnly; SameSite=Lax; Max-Age=2592000");

    const session = { authorization: "", cookie };
    expect((await h.call("GET", "/", undefined, session)).text).toContain("/schedules.js");
    expect((await h.call("POST", "/api/schedules", VALID, { ...session, "content-type": "text/plain" })).status).toBe(415);
    expect((await h.call("POST", "/api/schedules", VALID, session)).status).toBe(201);
    await h.restart(); // an image update keeps the session
    expect((await h.call("GET", "/api/schedules", undefined, session)).status).toBe(200);

    await h.app.fetch(new Request(`${TEST_ORIGIN}/logout`, { method: "POST", headers: { cookie } }));
    expect((await h.call("GET", "/api/schedules", undefined, session)).status).toBe(401);

    const fresh = { authorization: "", cookie: (await form(OPERATOR_TOKEN)).headers.get("set-cookie")!.split(";")[0]! };
    h.clock.advance(30 * 24 * 60 * MINUTE);
    expect((await h.call("GET", "/api/schedules", undefined, fresh)).status).toBe(401);
  });

  test("POST /login and POST /logout enforce same-origin headers and PUBLIC_URL without trusting forwarded headers", async () => {
    h = await harness();
    const login = (headers: Record<string, string> = {}) =>
      h.app.fetch(new Request(`${TEST_ORIGIN}/login`, { method: "POST", headers, body: new URLSearchParams({ token: OPERATOR_TOKEN }) }));
    const logout = (cookie: string, headers: Record<string, string> = {}) =>
      h.app.fetch(new Request(`${TEST_ORIGIN}/logout`, { method: "POST", headers: { cookie, ...headers } }));

    // Login and app pages use same-origin Referrer-Policy so browsers send a real Origin on form POSTs.
    expect((await h.app.fetch(new Request(`${TEST_ORIGIN}/login`))).headers.get("referrer-policy")).toBe("same-origin");

    // Same-origin and non-browser requests establish a session.
    const signedIn = await login({ origin: TEST_ORIGIN, "sec-fetch-site": "same-origin" });
    expect(signedIn.status).toBe(303);
    const cookie = signedIn.headers.get("set-cookie")!.split(";")[0]!;
    const session = { authorization: "", cookie };
    expect((await h.call("GET", "/api/schedules", undefined, session)).status).toBe(200);

    // Cross-origin, same-site, opaque, and forged forwarded-header requests are rejected without side effects.
    const rejectedHeaders: Record<string, string>[] = [
      { origin: "http://sibling.pipeline.test" },
      { origin: "https://evil.example" },
      { origin: "null" },
      { "sec-fetch-site": "cross-site" },
      { "sec-fetch-site": "same-site" },
      { origin: TEST_ORIGIN, "sec-fetch-site": "same-site" },
      { origin: "https://evil.example", "sec-fetch-site": "same-origin" },
      { origin: "https://pipeline.test", "x-forwarded-proto": "https", "x-forwarded-host": "pipeline.test" },
    ];
    for (const headers of rejectedHeaders) {
      const badLogin = await login(headers);
      expect([headers, badLogin.status, badLogin.headers.get("set-cookie")]).toEqual([headers, 403, null]);
      const badLogout = await logout(cookie, headers);
      expect([headers, badLogout.status, badLogout.headers.get("set-cookie")]).toEqual([headers, 403, null]);
    }
    expect((await h.call("GET", "/api/schedules", undefined, session)).status).toBe(200);

    // Sec-Fetch-Site: none with matching Origin is allowed and revokes the session.
    const signedOut = await logout(cookie, { origin: TEST_ORIGIN, "sec-fetch-site": "none" });
    expect(signedOut.status).toBe(303);
    expect((await h.call("GET", "/api/schedules", undefined, session)).status).toBe(401);

    // PUBLIC_URL widens the accepted Origin to the configured public origin (even without OIDC or Cowtail).
    await h.restart({ PUBLIC_URL: "https://pipeline.example.com/sub" });
    const proxyLogin = await login({ origin: "https://pipeline.example.com", "sec-fetch-site": "same-origin" });
    expect(proxyLogin.status).toBe(303);
    const proxyCookie = proxyLogin.headers.get("set-cookie")!.split(";")[0]!;
    expect((await logout(proxyCookie, { origin: "https://other.example.com" })).status).toBe(403);
    expect((await h.call("GET", "/api/schedules", undefined, { authorization: "", cookie: proxyCookie })).status).toBe(200);
    expect((await logout(proxyCookie, { origin: "https://pipeline.example.com", "sec-fetch-site": "same-origin" })).status).toBe(303);
    expect((await h.call("GET", "/api/schedules", undefined, { authorization: "", cookie: proxyCookie })).status).toBe(401);
  });

  test("POST /login rate-limits per client key with a 429 login page and Retry-After and resets after the window", async () => {
    h = await harness();
    const peer = (address?: string) => (address ? { requestIP: () => ({ address, family: "IPv4" as const, port: 12345 }) } : undefined);
    const postLogin = (token: string, address?: string, headers: Record<string, string> = {}) =>
      h.app.fetch(new Request(`${TEST_ORIGIN}/login`, { method: "POST", headers, body: new URLSearchParams({ token }) }), peer(address));

    for (let i = 0; i < 10; i++) {
      expect((await postLogin("wrong-token-0123456789", "198.51.100.5")).status).toBe(401);
    }
    // Caller-controlled forwarding headers cannot bypass the peer bucket.
    const limited = await postLogin(OPERATOR_TOKEN, "198.51.100.5", { "x-forwarded-for": "198.51.100.99", forwarded: "for=198.51.100.99" });
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBe("60");
    expect(limited.headers.get("content-type")).toContain("text/html");
    expect(await limited.text()).toContain('action="/login"');

    // A different peer IP and unknown-peer ("direct") callers have independent buckets.
    expect((await postLogin(OPERATOR_TOKEN, "198.51.100.6")).status).toBe(303);
    expect((await postLogin(OPERATOR_TOKEN)).status).toBe(303);

    // Retry-After tracks remaining window and resets once the 60s window elapses.
    h.clock.advance(20_000);
    const stillLimited = await postLogin(OPERATOR_TOKEN, "198.51.100.5");
    expect(stillLimited.status).toBe(429);
    expect(stillLimited.headers.get("retry-after")).toBe("40");

    h.clock.advance(40_000);
    expect((await postLogin(OPERATOR_TOKEN, "198.51.100.5")).status).toBe(303);
  });

  test("RateLimiter caps tracked keys at 4,096 via expiry sweep and LRU eviction", () => {
    let now = 1_000_000;
    const limiter = new RateLimiter(1, MINUTE, () => now);
    expect(limiter.take("cold")).toBeNull();
    expect(limiter.take("hot")).toBeNull();
    // Touch "hot" so "cold" is the least recently used active key.
    expect(limiter.take("hot")).toBe(60);
    // Fill remaining 4,094 slots, then one more triggers LRU eviction of "cold" while keeping "hot".
    for (let i = 0; i < 4095; i++) expect(limiter.take(`k-${i}`)).toBeNull();
    expect(limiter.take("hot")).toBe(60);
    expect(limiter.take("cold")).toBeNull();

    // After the window elapses, inserting a new key sweeps expired entries before LRU eviction.
    now += MINUTE;
    expect(limiter.take("fresh-1")).toBeNull();
    expect(limiter.take("fresh-1")).toBe(60);
    for (let i = 0; i < 4095; i++) expect(limiter.take(`next-${i}`)).toBeNull();
    expect(limiter.take("fresh-1")).toBe(60);
  });
});

test("release pages share immutable first-paint assets and inline just the sprite markup", async () => {
  h = await harness({ env: { PIPELINE_VERSION: "2.0.0" } });
  for (const path of ["/login", "/"]) {
    const { text } = await h.call("GET", path);
    expect(text).toContain('<script src="/v/2.0.0/reveal.js">');
    expect(text).toContain('rel="icon" type="image/png" href="/v/2.0.0/favicon.png"');
    expect(text).toContain('class="brand-icon" src="/v/2.0.0/favicon.png"');
    const sprite = text.match(/<svg class="sprite"[^>]*>([\s\S]*?)<\/svg>/)?.[1];
    expect(sprite).toContain('<symbol id="i-');
    expect(sprite).not.toContain("<!--");
  }
});

test("static assets revalidate the selected representation without sending its bytes again", async () => {
  h = await harness();
  const get = (headers: HeadersInit = {}) => h.app.fetch(new Request(`${TEST_ORIGIN}/reveal.js`, { headers }));
  const plain = await get();
  const tag = plain.headers.get("etag")!;
  expect(tag).toMatch(/^"[a-f0-9]+"$/);
  const unchanged = await get({ "If-None-Match": tag });
  expect(unchanged.status).toBe(304);
  expect(unchanged.headers.get("etag")).toBe(tag);
  expect(unchanged.headers.get("cache-control")).toBe("no-cache");
  expect(unchanged.body).toBeNull();
  const gzip = await get({ "Accept-Encoding": "gzip", "If-None-Match": tag });
  expect(gzip.status).toBe(200);
  expect(gzip.headers.get("etag")).not.toBe(tag);
  const hit = await get({ "Accept-Encoding": "gzip", "If-None-Match": `"old", W/${gzip.headers.get("etag")}` });
  expect(hit.status).toBe(304);
  expect(hit.headers.get("vary")).toBe("Accept-Encoding");
});

test("text assets negotiate gzip and preserve the original bytes", async () => {
  h = await harness();
  for (const path of ["/v/0.0.0-dev/reveal.js", "/style.css", "/icons.svg", "/manifest.webmanifest"]) {
    const get = (encoding: string) => h.app.fetch(new Request(`${TEST_ORIGIN}${path}`, { headers: { "Accept-Encoding": encoding } }));
    const compressed = await get("br, gzip");
    expect(compressed.headers.get("content-encoding")).toBe("gzip");
    expect(compressed.headers.get("vary")).toBe("Accept-Encoding");
    const plain = await get("gzip;q=0, *;q=1");
    expect(plain.headers.has("content-encoding")).toBe(false);
    expect(plain.headers.get("vary")).toBe("Accept-Encoding");
    expect(Bun.gunzipSync(await compressed.bytes())).toEqual(await plain.bytes());
  }
});

test("a release's file is kept for good at its own version's address, and not at all at another's", async () => {
  h = await harness({ env: { PIPELINE_VERSION: "2.0.0" } });
  const kept = async (path: string) => {
    const { status, headers } = await h.call("GET", path);
    return [status, headers.get("cache-control")];
  };
  // While an update rolls out, either release's copy may be asked for the other's.
  expect(await kept("/v/2.0.0/lib/api.js")).toEqual([200, "public, max-age=31536000, immutable"]);
  for (const other of ["2.0.1", "1.9.0", "2.0.0-rc.1"]) expect(await kept(`/v/${other}/lib/api.js`)).toEqual([200, "no-store"]);
  expect(await kept("/lib/api.js")).toEqual([200, "no-cache"]);
});

test("dynamic responses send Cache-Control: no-store and POST /logout sends Clear-Site-Data", async () => {
  h = await harness({ env: { PIPELINE_VERSION: "2.0.0" } });
  const { res: loginRes, cookie, headers: session } = await h.signIn();
  expect(loginRes.headers.get("cache-control")).toBe("no-store");

  const createdWebhook = await h.call("POST", "/api/webhook", undefined, session);
  expect(createdWebhook.status).toBe(201);
  expect(createdWebhook.headers.get("cache-control")).toBe("no-store");

  const createdToken = await h.call("POST", "/api/tokens", { name: "ci", permissions: { read: "own" }, repositories: null }, session);
  expect(createdToken.status).toBe(201);
  expect(createdToken.headers.get("cache-control")).toBe("no-store");

  const regeneratedToken = await h.call("POST", `/api/tokens/${createdToken.body.token.id}/regenerate`, undefined, session);
  expect(regeneratedToken.status).toBe(200);
  expect(regeneratedToken.headers.get("cache-control")).toBe("no-store");

  for (const [path, headers] of [
    ["/login", { authorization: "" }],
    ["/", session],
    ["/webhook", session],
    ["/tokens", session],
    ["/api/webhook", session],
    ["/api/tokens", session],
    ["/api/schedules", { authorization: "" }],
    ["/mcp", { authorization: "" }],
    ["/healthz", { authorization: "" }],
  ] as const) {
    const res = await h.call("GET", path, undefined, headers);
    expect([path, res.headers.get("cache-control")]).toEqual([path, "no-store"]);
  }

  // Versioned and unversioned static assets preserve their explicit caching policy.
  expect((await h.call("GET", "/v/2.0.0/lib/api.js")).headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
  expect((await h.call("GET", "/v/2.0.1/lib/api.js")).headers.get("cache-control")).toBe("no-store");
  expect((await h.call("GET", "/lib/api.js")).headers.get("cache-control")).toBe("no-cache");

  const logoutRes = await h.app.fetch(new Request(`${TEST_ORIGIN}/logout`, { method: "POST", headers: { cookie } }));
  expect(logoutRes.status).toBe(303);
  expect(logoutRes.headers.get("cache-control")).toBe("no-store");
  expect(logoutRes.headers.get("clear-site-data")).toBe('"cache"');
});

describe("schedule validation", () => {
  test.each([
    { field: "cron", patch: { cron: "61 * * * *" } },
    { field: "cron", patch: { cron: "0 0 3 * * *" } },
    { field: "cron", patch: { cron: "0 0 31 2 *" } },
    { field: "timezone", patch: { timezone: "Mars/Olympus" } },
    { field: "repository", patch: { repository: "example-org/unconfigured" } },
    { field: "workflow", patch: { workflow: "../secrets" } },
    { field: "ref", patch: { ref: "main..evil" } },
    { field: "inputs", patch: { inputs: ["a"] } },
    { field: "inputs", patch: { inputs: { nested: { a: 1 } } } },
    { field: "inputs", patch: { inputs: Object.fromEntries(Array.from({ length: 26 }, (_, i) => [`k${i}`, "v"])) } },
    { field: "name", patch: { name: "" } },
  ])("rejects invalid $field: $patch", async ({ field, patch }) => {
    h = await harness();
    const res = await h.call("POST", "/api/schedules", { ...VALID, ...patch });
    expect(res.status).toBe(400);
    expect(Object.keys(res.body.fields)).toEqual([field]);
  });
});

describe("schedule management", () => {
  test("create, edit, pause, resume and delete schedules across two repositories", async () => {
    h = await harness({ start: "2026-11-02T12:00:00Z" });
    const a = await h.createSchedule({ name: "API", repository: REPOS[0] });
    const b = await h.createSchedule({ name: "Web", repository: "EXAMPLE-ORG/WEB", timezone: "Asia/Tokyo" });
    expect(b).toMatchObject({ repository: REPOS[1], nextRunAt: "2026-11-02T18:00:00.000Z", nextRunLocal: "2026-11-03 03:00 Asia/Tokyo" });

    const edited = await h.call("PUT", `/api/schedules/${a.id}`, { ...VALID, name: "API nightly", workflow: "123456" });
    expect(edited.body.schedule).toMatchObject({ name: "API nightly", workflow: "123456" });
    expect((await h.call("POST", `/api/schedules/${a.id}/pause`)).body.schedule.enabled).toBe(false);
    expect((await h.call("POST", `/api/schedules/${a.id}/resume`)).body.schedule.enabled).toBe(true);

    const list = (await h.call("GET", "/api/schedules")).body.schedules;
    expect(list.map((s: any) => [s.name, s.repository])).toEqual([["API nightly", REPOS[0]], ["Web", REPOS[1]]]);

    expect((await h.call("DELETE", `/api/schedules/${b.id}`)).status).toBe(204);
    expect((await h.call("GET", `/api/schedules/${b.id}`)).status).toBe(404);
    expect((await h.call("POST", `/api/schedules/${b.id}/trigger`)).status).toBe(404);
  });
});

describe("secret handling", () => {
  test("configured and minted secrets never appear in API responses, logs or client assets", async () => {
    h = await harness();
    const webhook = (await h.call("POST", "/api/webhook")).body.secret;
    const { secret: token } = await h.issueToken({ permissions: { read: "own" } });
    expect(webhook).toBeTruthy();
    expect(token).toBeTruthy();
    const bodies = await clientAssets(h);
    const s = await h.createSchedule();
    for (const [method, path] of [
      ["POST", `/api/schedules/${s.id}/trigger`],
      ["GET", "/api/schedules"],
      ["GET", `/api/schedules/${s.id}`],
      ["GET", "/api/occurrences"],
      ["GET", "/api/meta"],
      // The operator can copy the current secret from Webhook settings.
      ...pages.filter((path) => path !== "/webhook").map((path) => ["GET", path] as const),
    ] as const) {
      const response = await h.call(method, path);
      expect(response.status, path).toBe(method === "POST" ? 201 : 200);
      bodies.push(response.text);
    }
    h.clock.advance(MINUTE);
    h.fake.faults.dispatch.push({ kind: "status", status: 422, body: { message: "rejected" } });
    const rejected = await h.call("POST", `/api/schedules/${s.id}/trigger`);
    expect(rejected.body.occurrence.latestAttempt.dispatch.state).toBe("rejected");
    const history = await h.call("GET", "/api/occurrences");
    expect(history.status).toBe(200);
    bodies.push(rejected.text, history.text);

    const secrets = [OPERATOR_TOKEN, webhook, token, h.fake.privateKeyPem.split("\n")[1]!, ...h.fake.issuedTokens];
    expect(h.fake.issuedTokens.length).toBeGreaterThan(0);
    const exposed = [...bodies, ...h.logs].join("\n");
    for (const secret of secrets) expect(exposed).not.toContain(secret);
  });

  test("the logger redacts registered secrets and credential-named fields", () => {
    const lines: string[] = [];
    const log = new Logger((l) => lines.push(l));
    log.addSecret("ghs_secretvalue123");
    log.error("failed", { error: new Error("token ghs_secretvalue123 rejected"), authorization: "Bearer abc", nested: { privateKey: "pem" }, detail: `sent gsch_${"A-z_9".repeat(8)}abc twice` });
    expect(JSON.parse(lines[0]!)).toMatchObject({ error: "token [redacted] rejected", authorization: "[redacted]", nested: { privateKey: "[redacted]" }, detail: "sent [redacted] twice" });
  });
});

test("a session lasts while it is used: each visit starts its 30 days again, and one left unused ends", async () => {
  h = await harness();
  const DAY = 24 * 60 * 60_000;
  const { headers: session } = await h.signIn();
  const visit = () => h.call("GET", "/", undefined, session);

  // Within a day of signing in there is nothing to renew, so the visit writes nothing and sends no cookie.
  expect((await visit()).headers.get("set-cookie")).toBeNull();

  // Twenty days on, a visit moves the expiry out and sends the cookie again at its full length.
  h.clock.advance(20 * DAY);
  expect((await visit()).headers.get("set-cookie")).toContain(`${session.cookie}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000`);

  // So twenty days after that, past the first expiry, the session still stands. A page left open loads nothing
  // new, so the requests it makes renew the session as well.
  h.clock.advance(20 * DAY);
  const background = await h.call("GET", "/api/schedules", undefined, session);
  expect([background.status, background.headers.get("set-cookie")]).toEqual([200, expect.stringContaining("Max-Age=2592000")]);
  h.clock.advance(20 * DAY);
  expect((await visit()).text).toContain("/schedules.js");

  // Left alone for longer than the window, it is over.
  h.clock.advance(31 * DAY);
  expect((await visit()).text).toContain('action="/login"');
  expect((await h.call("GET", "/api/schedules", undefined, session)).status).toBe(401);
});

test("SESSION_DAYS sets how long an unused session lasts, and a session of a day or less still renews with use", async () => {
  h = await harness({ env: { SESSION_DAYS: "1" } });
  const HOUR = 60 * 60_000;
  const { res: signedIn, headers: session } = await h.signIn();
  expect(signedIn.headers.get("set-cookie")).toContain("Max-Age=86400");
  // Used at hour 13, it runs to hour 37, so it is still good at hour 30, past its first expiry.
  h.clock.advance(13 * HOUR);
  expect((await h.call("GET", "/api/schedules", undefined, session)).headers.get("set-cookie")).toContain("Max-Age=86400");
  h.clock.advance(17 * HOUR);
  expect((await h.call("GET", "/api/schedules", undefined, session)).status).toBe(200);
});

test("authenticated browser requests read sessions once and skip no-op renewal writes", async () => {
  h = await harness();
  const DAY = 24 * 60 * 60_000;
  const { headers: session } = await h.signIn();
  const reads = spyOn(h.app.store, "getSession");
  const renewals = spyOn(h.app.store, "renewSession");

  for (const path of ["/api/schedules", "/api/meta", "/"]) {
    reads.mockClear();
    renewals.mockClear();
    const res = await h.call("GET", path, undefined, session);
    expect(res.status).toBe(200);
    expect(res.headers.get("set-cookie")).toBeNull();
    expect(reads).toHaveBeenCalledTimes(1);
    expect(renewals).toHaveBeenCalledTimes(0);
  }

  // Past the renewal interval, one read and one write renew the session; the next request writes nothing again.
  h.clock.advance(2 * DAY);
  reads.mockClear();
  renewals.mockClear();
  const renewed = await h.call("GET", "/api/schedules", undefined, session);
  expect(renewed.status).toBe(200);
  expect(renewed.headers.get("set-cookie")).toContain("Max-Age=2592000");
  expect(reads).toHaveBeenCalledTimes(1);
  expect(renewals).toHaveBeenCalledTimes(1);

  reads.mockClear();
  renewals.mockClear();
  const after = await h.call("GET", "/api/schedules", undefined, session);
  expect(after.status).toBe(200);
  expect(after.headers.get("set-cookie")).toBeNull();
  expect(reads).toHaveBeenCalledTimes(1);
  expect(renewals).toHaveBeenCalledTimes(0);
});

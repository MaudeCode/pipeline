// Serve Pipeline and the test Pocket ID provider on loopback for the native sign-in test.
import { FakeOidc } from "../test/fake-oidc";
import { harness } from "../test/harness";

const idp = await FakeOidc.start();
idp.autoApproveAs = { sub: "simulator", name: "Duo operator", groups: ["operators"] };
const testing = Bun.argv.includes("--test");
let unavailable = false;
// As in src/main.ts. Bun's default closes a connection idle for 10 s, and a POST sent on it as it closes is lost.
const server = Bun.serve({ hostname: "127.0.0.1", port: Number(process.env.PORT ?? 0), idleTimeout: 120, async fetch(req) {
  const path = new URL(req.url).pathname;
  if (testing && req.method === "POST" && path.startsWith("/fixture/")) {
    // Each XCTest starts with its own schedules and sign-in session, regardless of execution order.
    if (path === "/fixture/retry" || path === "/fixture/background") {
      const asked = performance.now();
      site = site.then(async previous => {
        const began = performance.now();
        await previous.cleanup();
        const cleaned = performance.now();
        const next = await makeSite();
        console.log(`Fixture reset: waited ${Math.round(began - asked)} ms, cleanup ${Math.round(cleaned - began)} ms, new site ${Math.round(performance.now() - cleaned)} ms`);
        return next;
      });
      unavailable = path === "/fixture/retry";
      await site;
    } else if (path === "/fixture/recover") {
      // Activation can retry the page before the test sees the connection screen.
      unavailable = false;
    } else if (path === "/fixture/signed-in") {
      return new Response(null, { status: (await site).servedSchedules ? 204 : 202 });
    } else {
      // iOS reports the app in the background seconds before WebKit hides the page on a busy Mac. A page that never
      // hid keeps its event stream and has nothing to read again, so the rename waits for that stream to close.
      if (path === "/fixture/resume" && (await site).streams !== 0) return new Response(null, { status: 202 });
      // The next read must see the new name on the same schedule.
      const change = path === "/fixture/pull" ? ["Site link check", "Updated link check"]
        : path === "/fixture/resume" ? ["API nightly", "Resumed nightly"] : null;
      const store = (await site).app.store;
      const row = change && (await store.listSchedules()).find(s => s.name === change[0]);
      if (!change || !row) return new Response("Missing fixture", { status: 404 });
      await store.updateSchedule(row.id, { ...row, name: change[1]! }, row.cursorAt, row.nextRunAt, Date.now());
    }
    return new Response(null, { status: 204 });
  }
  if (unavailable && path === "/") return new Response("Unavailable", { status: 503 });
  const current = await site;
  const response = await current.app.fetch(req);
  if (testing && path === "/api/events" && response.status === 200) {
    current.streams = (current.streams ?? 0) + 1;
    req.signal.addEventListener("abort", () => current.streams!--);
  }
  // Keep the signal with this fixture, even if a previous launch finishes a request after reset.
  if (testing && req.method === "GET" && path === "/" && response.status === 200 &&
      response.headers.get("X-Scheduler-Page") === "schedules" && !current.servedSchedules) {
    current.servedSchedules = true;
    console.log("Fixture sign-in: served the signed-in page");
  }
  return response;
} });
const origin = `http://localhost:${server.port}`;
async function makeSite() {
  const world = await harness({ demo: true, realTime: true, env: {
    OIDC_ISSUER_URL: idp.issuer, OIDC_CLIENT_ID: idp.clientId, OIDC_CLIENT_SECRET: idp.clientSecret,
    PUBLIC_URL: origin, OIDC_ALLOWED_GROUPS: "operators",
  } });
  world.fake.latencyMs = 250;
  // Event streams the page holds open, undefined until it opens the first.
  return { ...world, servedSchedules: false, streams: undefined as number | undefined };
}
// Requests arriving during startup or a fixture reset wait for the new database.
let site = makeSite();
await site;
console.log(origin);
// An interrupt can also end xcodebuild and run its finally block.
let closing: Promise<void> | undefined;
async function close() {
  closing ??= server.stop(true).then(async () => {
    const current = await site;
    await current.cleanup();
    idp.stop();
  });
  await closing;
}
process.once("SIGINT", async () => { await close(); process.exit(); });
if (testing) {
  try {
    const device = process.env.SCHEDULER_TEST_DEVICE;
    if (!device) throw new Error("Set SCHEDULER_TEST_DEVICE to a fresh Duo simulator ID");
    const deviceSet = process.env.SIMLOCK_IOS_DEVICE_SET;
    const selected = Bun.argv.slice(Bun.argv.indexOf("--test") + 1);
    const result = Bun.spawn(["xcodebuild", "test", "-project", "ios/Scheduler.xcodeproj", "-scheme", "Scheduler",
      ...(deviceSet ? [`-DVTSimulatorSetLocation=${deviceSet}`] : []),
      "-destination", `platform=iOS Simulator,id=${device}`, "-parallel-testing-enabled", "NO", "CODE_SIGNING_ALLOWED=NO",
      ...selected.map(test => `-only-testing:${test}`),
      `SCHEDULER_HOST=localhost:${server.port}`], {
      env: { ...process.env, TEST_RUNNER_SCHEDULER_FIXTURE: origin },
      stdout: "inherit", stderr: "inherit",
    });
    process.exitCode = await result.exited;
  } finally { await close(); }
}

// Run with Bun so the disposable API harness can be imported. Browser binaries belong to Playwright.
import "./check-browser-rules.mjs";
import { checkAnswerAge } from "../test/answer-age.mjs";
import { atRest, required, retainedAfterRefresh, signInDemoPage, trackPageDiagnostics } from "../test/browser-helpers.mjs";
import { checkConnections } from "../test/connections-page.mjs";
import { checkContextMenu } from "../test/context-menu.mjs";
import { checkDialogPopover } from "../test/dialog-popover.mjs";
import { checkDispatchMenu } from "../test/dispatch-menu.mjs";
import { checkFlagHistory, checkFlagImport, checkFlags } from "../test/flag-page.mjs";
import { checkInteractiveControls } from "../test/interactive-controls.mjs";
import { checkLiveEvents, checkLiveRefreshes } from "../test/live-events.mjs";
import { checkOidcFlows } from "../test/oidc-flows.mjs";
import { checkRelay, checkRelayPages } from "../test/relay-page.mjs";
import { checkReleaseFlows } from "../test/release-flows.mjs";
import { checkReleaseMenu } from "../test/release-menu.mjs";
import { checkReturnReads } from "../test/return-reads.mjs";
import { checkRunActions } from "../test/run-actions.mjs";
import { checkRunJobMenu } from "../test/run-job-menu.mjs";
import { checkRunsWebhook } from "../test/runs-webhook.mjs";
import { checkScheduleMenu } from "../test/schedule-menu.mjs";
import { checkSchedulePrefill } from "../test/schedule-prefill.mjs";
import { checkSettingsMenu } from "../test/settings-menu.mjs";
import { checkSlowGithub } from "../test/slow-github.mjs";
import { checkStateRaces } from "../test/state-races.mjs";
import { checkTouchMenu } from "../test/touch-menu.mjs";
import { checkViewportMatrix } from "../test/viewport-matrix.mjs";
import { checkWebhooksWorking } from "../test/webhooks-working.mjs";
import { checkDuo } from "./check-duo.mjs";
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync } from "node:fs";
import { availableParallelism } from "node:os";
import { pathToFileURL } from "node:url";
import { FakeOidc } from "../test/fake-oidc";
import { harness } from "../test/harness";

// The project's own playwright-core; PLAYWRIGHT_CORE points at another install, for a machine whose browsers match that one.
/** @type {typeof import("playwright-core")} */
const { chromium, webkit } = await import(process.env.PLAYWRIGHT_CORE ? pathToFileURL(`${process.env.PLAYWRIGHT_CORE}/index.mjs`).href : "playwright-core");
const out = process.argv[2] ?? "data/browser-checks";
console.log(`Screenshots in ${out}`);
mkdirSync(out, { recursive: true });
/** @type {[number, number][]} */
const sizes = [[382, 580], [594, 368], [385, 571], [669, 867], [951, 585], [1440, 900]];

/** @param {import("playwright-core").Page} page @param {string} engine @param {string} prefix @param {boolean} settle */
const shotSizes = (page, engine, prefix, settle) => async (/** @type {string} */ state) => {
  for (const [width, height] of sizes) {
    await page.setViewportSize({ width, height });
    if (settle) await atRest(page);
    await page.screenshot({ path: `${out}/${engine}-${width}-${prefix}-${state}.png` });
  }
};

/** Each case owns its server, fake GitHub, database, cookies and clock.
 * @param {string} engine @param {import("playwright-core").Browser} browser
 * @param {string} group @param {(demo: import("../test/browser-helpers.mjs").Demo) => Promise<void>} run */
async function check(engine, browser, group, run) {
  /** @type {import("../test/harness").Harness | undefined} */
  let active;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: req => required(active).app.fetch(req) });
  const origin = `http://localhost:${server.port}`;
  /** @type {FakeOidc | undefined} */
  let provider;
  try {
    const idp = await FakeOidc.start();
    provider = idp;
    const h = await harness({ realTime: group !== "releases" && group !== "release-menu", start: new Date().toISOString(), demo: true, env: {
      DISPATCH_TIMEOUT_SECONDS: "10", PIPELINE_VERSION: "2.8.0",
      OIDC_ISSUER_URL: idp.issuer, OIDC_CLIENT_ID: idp.clientId, OIDC_CLIENT_SECRET: idp.clientSecret,
      PUBLIC_URL: origin, OIDC_ALLOWED_GROUPS: "admins",
    } });
    active = h;
    const webhookSecret = async () => required(await h.app.store.getWebhook()).secret;
    h.fake.allEventsAt = Infinity; // however long this takes, the App goes on missing events
    const schedule = await h.createSchedule({ name: "Talaria Nightly" });
    // The seeded dispatch must already lead Runs. Otherwise a wide pane can
    // auto-select CI and clicking it creates no history entry for Back.
    const lag = h.fake.runListLagMs;
    h.fake.runListLagMs = 0;
    const nightly = await h.call("POST", `/api/schedules/${schedule.id}/trigger`);
    h.fake.runListLagMs = lag;
    // Finish the dispatch's deferred invalidation before a case opens a stream.
    await h.app.drain();
    const context = await browser.newContext({ isMobile: true, hasTouch: true, colorScheme: "dark" });
    /** @type {ReturnType<typeof trackPageDiagnostics> | undefined} */
    let diagnostics;
    try {
      const page = await context.newPage();
      diagnostics = trackPageDiagnostics(page);
      await signInDemoPage(page, origin);
      await run({
        engine, origin, out, browser, context, page, h, idp, webhookSecret,
        atRest: () => atRest(page),
        retainedAfterRefresh: selector => retainedAfterRefresh(page, selector),
        schedule, nightlyId: nightly.body.occurrence.latestAttempt.run.id,
      });
      diagnostics.assertClean();
    } catch (error) {
      if (diagnostics && error instanceof Error) await diagnostics.annotateFailure(error, engine, group, out);
      throw error;
    } finally {
      await context.close();
    }
  } finally {
    server.stop(true);
    provider?.stop();
    await active?.cleanup();
  }
}

// Start the long journeys first. The remaining workers take one viewport at a
// time, so adding a size never increases the number of browsers or active cases.
/** @type {Map<string, (demo: import("../test/browser-helpers.mjs").Demo) => Promise<void>>} */
const cases = new Map([
  ["recovery", checkSlowGithub],
  ["returns", ({ context, origin, h, schedule }) => checkReturnReads(context, origin, h, schedule)],
  ["live", checkLiveEvents],
  ["runs", checkRunsWebhook],
]);
for (const size of sizes) {
  const name = String(size[0]);
  assert(!cases.has(name), `Duplicate viewport or case ${name}`);
  cases.set(name, demo => checkViewportMatrix(demo, size));
}
// Keep short cases at the end to fill gaps as workers finish the viewport tour.
cases.set("oidc", checkOidcFlows);
cases.set("dialogs", checkDialogPopover);
cases.set("context-menu", checkContextMenu);
cases.set("touch-menu", checkTouchMenu);
cases.set("dispatch-menu", checkDispatchMenu);
cases.set("schedule-menu", checkScheduleMenu);
cases.set("schedule-prefill", checkSchedulePrefill);
cases.set("run-job-menu", checkRunJobMenu);
cases.set("settings-menu", checkSettingsMenu);
cases.set("run-actions", checkRunActions);
cases.set("controls", checkInteractiveControls);
cases.set("relay", checkRelay);
cases.set("relay-pages", checkRelayPages);
cases.set("releases", checkReleaseFlows);
cases.set("release-menu", checkReleaseMenu);
cases.set("flag-import", ({ page, origin, engine }) => checkFlagImport(page, origin, shotSizes(page, engine, "flag", false)));
cases.set("connections", ({ page, origin, h, engine }) => checkConnections(page, origin, h, shotSizes(page, engine, "connections", true)));
cases.set("flag-history", ({ page, origin }) => checkFlagHistory(page, origin));
cases.set("flags", ({ page, origin }) => checkFlags(page, origin));
cases.set("duo", ({ browser, context, origin, engine, h }) => checkDuo(browser, context, origin, sizes, out, engine, h));
cases.set("refreshes", checkLiveRefreshes);
cases.set("state-races", checkStateRaces);
cases.set("age", ({ context, origin, h }) => checkAnswerAge(context, origin, h));

const groups = ["webhooks", ...cases.keys()];
assert.equal(new Set(groups).size, groups.length, "Browser case names must be unique");
const workers = Math.max(2, Math.min(4, Math.floor(availableParallelism() / 2)));
const [, , , selectedEngine, selectedGroup] = process.argv;
const engines = Object.entries({ chromium, webkit }).filter(([engine]) => !selectedEngine || engine === selectedEngine);
assert(engines.length, "Expected chromium or webkit");
assert(!selectedGroup || groups.includes(selectedGroup), `Expected one of ${groups.join(", ")}`);

/** Wait for siblings to finish cleanup even after a failure. @param {Promise<void>[]} tasks */
async function together(tasks) {
  const failures = (await Promise.allSettled(tasks)).flatMap(result => result.status === "rejected" ? [result.reason] : []);
  if (failures.length) throw new AggregateError(failures, "Browser checks failed");
}

/** @type {{engine: string, group: string, ms: number}[]} */
const timings = [];
const started = performance.now();
await together(engines.map(async ([engine, type]) => {
  const launch = () => type.launch(engine === "chromium" && process.env.CHROME ? { executablePath: process.env.CHROME } : {});
  const queue = selectedGroup ? [selectedGroup] : [...groups];
  const browser = await launch();
  try {
    await together(Array.from({ length: Math.min(workers, queue.length) }, async () => {
      for (let group; (group = queue.shift());) {
        const start = performance.now();
        if (group === "webhooks") {
          // A Linux WebKit network process failure here must not take the cookies of other cases with it.
          const another = await launch();
          try {
            await checkWebhooksWorking(another, sizes, (state, width) => `${out}/${engine}-${width}-webhook-${state}.png`);
          } finally {
            await another.close();
          }
        } else {
          await check(engine, browser, group, required(cases.get(group)));
        }
        const ms = Math.round(performance.now() - start);
        timings.push({ engine, group, ms });
        console.log(`${engine} ${group} passed in ${ms} ms`);
      }
    }));
  } finally {
    await browser.close();
  }
}));
const elapsed = Math.round(performance.now() - started);
timings.sort((a, b) => b.ms - a.ms);
console.log(`${timings.length} browser cases passed in ${elapsed} ms`);
if (!selectedEngine) {
  await Bun.write(`${out}/timings.json`, JSON.stringify({ elapsed, workersPerEngine: workers, timings }, null, 2) + "\n");
  if (process.env.GITHUB_STEP_SUMMARY) {
    const rows = timings.map(({ engine, group, ms }) => `| ${engine} | ${group} | ${ms} |`);
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, [
      `### Browser checks · ${elapsed} ms with ${workers} workers per engine`,
      "", "| Engine | Case | Milliseconds |", "| --- | --- | ---: |", ...rows, "",
    ].join("\n"));
  }
}

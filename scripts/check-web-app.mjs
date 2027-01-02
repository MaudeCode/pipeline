// Run with Bun so the disposable API harness can be imported. Browser binaries belong to Playwright.
import { checkAnswerAge } from "../test/answer-age.mjs";
import { atEverySize, atRest, openSignedInPage, required, retainedAfterRefresh, trackPageDiagnostics } from "../test/browser-helpers.mjs";
import { checkConnections } from "../test/connections-page.mjs";
import { checkContextMenu } from "../test/context-menu.mjs";
import { checkDialogPopover } from "../test/dialog-popover.mjs";
import { checkDispatchMenu } from "../test/dispatch-menu.mjs";
import * as duo from "../test/duo.mjs";
import { checkFlagHistory, checkFlagImport, checkFlags } from "../test/flag-page.mjs";
import * as controls from "../test/interactive-controls.mjs";
import { checkLiveEvents, checkLiveRefreshes } from "../test/live-events.mjs";
import { checkOidcFlows } from "../test/oidc-flows.mjs";
import { checkRelay, checkRelayPages } from "../test/relay-page.mjs";
import { checkReleaseFlows, checkReleaseLoading } from "../test/release-flows.mjs";
import { checkReleaseMenu } from "../test/release-menu.mjs";
import { checkReturnReads } from "../test/return-reads.mjs";
import { checkRunActions } from "../test/run-actions.mjs";
import { checkRunJobMenu } from "../test/run-job-menu.mjs";
import { checkRunsWebhook } from "../test/runs-webhook.mjs";
import { checkScheduleMenu } from "../test/schedule-menu.mjs";
import { checkSchedulePrefill } from "../test/schedule-prefill.mjs";
import { checkSettingsMenu } from "../test/settings-menu.mjs";
import * as slow from "../test/slow-github.mjs";
import { checkStateRaces } from "../test/state-races.mjs";
import { checkTouchMenu } from "../test/touch-menu.mjs";
import * as layout from "../test/viewport-matrix.mjs";
import { checkWebhooksWorking } from "../test/webhooks-working.mjs";
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync } from "node:fs";
import { availableParallelism } from "node:os";
import { pathToFileURL } from "node:url";
import { FakeOidc } from "../test/fake-oidc";
import { harness, within } from "../test/harness";

// The project's own playwright-core; PLAYWRIGHT_CORE points at another install, for a machine whose browsers match that one.
/** @type {typeof import("playwright-core")} */
const { chromium, webkit } = await import(process.env.PLAYWRIGHT_CORE ? pathToFileURL(`${process.env.PLAYWRIGHT_CORE}/index.mjs`).href : "playwright-core");
const out = process.argv[2] ?? "data/browser-checks";
console.log(`Screenshots in ${out}`);
mkdirSync(out, { recursive: true });
/** @type {[number, number][]} */
const sizes = [[382, 580], [594, 368], [385, 571], [669, 867], [951, 585], [1440, 900]];

/**
 * How long a case may take before it fails by name. Playwright gives up on its own waits after 30 seconds and says
 * what it waited for; this ends the ones it cannot, a promise in the page or in Bun that nothing settles.
 */
const CASE_LIMIT_MS = 60_000;

/**
 * The cases where things move as they do for most people: menus, dialogs, dropdown lists, panes and the Duo app's slides.
 * The rest ask for reduced motion, as waiting for each dialog to rise and each pane to fade took a quarter of their time.
 */
const MOVING = new Set(["context-menu", "dialogs", "combobox-place", "phone-panes", "wide-panes", "duo-slides"]);

/** Each case owns its browser, server, fake GitHub, database, cookies and clock. The server and the page are made side by side.
 * @param {string} engine @param {Promise<import("playwright-core").Browser>} launched
 * @param {string} group @param {(demo: import("../test/browser-helpers.mjs").Demo) => Promise<void>} run */
async function check(engine, launched, group, run) {
  /** @type {import("../test/harness").Harness | undefined} */
  let active;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: req => required(active).app.fetch(req) });
  const origin = `http://localhost:${server.port}`;
  /** @type {FakeOidc | undefined} */
  let provider;
  const serving = (async () => {
    const idp = await FakeOidc.start();
    provider = idp;
    const h = await harness({ realTime: !["release-loading", "releases", "release-menu"].includes(group), start: new Date().toISOString(), demo: true, env: {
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
    return { h, idp, webhookSecret, schedule, nightlyId: nightly.body.occurrence.latestAttempt.run.id };
  })();
  const settled = serving.catch(() => {}); // Who waits for the page's server throws this.
  try {
    const browser = await launched;
    const context = await browser.newContext({ isMobile: true, hasTouch: true, colorScheme: "dark", reducedMotion: MOVING.has(group) ? "no-preference" : "reduce" });
    /** @type {ReturnType<typeof trackPageDiagnostics> | undefined} */
    let diagnostics;
    try {
      const page = await openSignedInPage(context, serving.then(({ h }) => h), origin);
      diagnostics = trackPageDiagnostics(page);
      await within(run({
        engine, origin, out, sizes, browser, context, page, ...await serving,
        atRest: () => atRest(page),
        retainedAfterRefresh: selector => retainedAfterRefresh(page, selector),
      }), `${engine} ${group} to finish`, CASE_LIMIT_MS);
      diagnostics.assertClean();
    } catch (error) {
      if (diagnostics && error instanceof Error) await diagnostics.annotateFailure(error, engine, group, out);
      throw error;
    } finally {
      await context.close();
    }
  } finally {
    await settled;
    server.stop(true);
    provider?.stop();
    await active?.cleanup();
  }
}

// Start the long journeys first.
/** @type {Map<string, (demo: import("../test/browser-helpers.mjs").Demo) => Promise<void>>} */
const cases = new Map([
  ["slow-visits", slow.checkSlowVisits],
  ["returns-schedules", demo => checkReturnReads(demo, "schedules")],
  ["returns-runs", demo => checkReturnReads(demo, "runs")],
  ["returns-releases", demo => checkReturnReads(demo, "releases")],
  ["returns-stream", demo => checkReturnReads(demo, "stream")],
  ["saved-copies", slow.checkSavedCopies],
  ["stale-copies", slow.checkStaleCopies],
  ["live", checkLiveEvents],
  ["runs", checkRunsWebhook],
]);
// Each resizes what it shows through every size, so a size is checked without another browser or visit.
cases.set("page-sizes", layout.checkPageSizes);
cases.set("list-sizes", layout.checkListSizes);
cases.set("release-sizes", layout.checkReleaseSizes);
cases.set("form-sizes", layout.checkFormSizes);
cases.set("phone-panes", layout.checkPhonePanes);
cases.set("wide-panes", layout.checkWidePanes);
// Keep short cases at the end to fill gaps as workers finish the long ones.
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
cases.set("run-jobs", controls.checkRunJobs);
cases.set("token-editor", controls.checkTokenEditor);
cases.set("release-versions", controls.checkReleaseVersions);
cases.set("release-states", controls.checkReleaseStates);
cases.set("filters", controls.checkFilters);
cases.set("history-reasons", controls.checkHistoryReasons);
cases.set("sidebar-names", controls.checkSidebarNames);
cases.set("list-grip", controls.checkListGrip);
cases.set("combobox-keys", controls.checkComboboxKeys);
cases.set("combobox-free-text", controls.checkComboboxFreeText);
cases.set("combobox-place", controls.checkComboboxPlace);
cases.set("pane-focus", controls.checkPaneFocus);
cases.set("schedule-detail", controls.checkScheduleDetail);
cases.set("revoked-creator", controls.checkRevokedCreator);
cases.set("run-detail", controls.checkRunDetail);
cases.set("release-detail", controls.checkReleaseDetail);
cases.set("release-builds", controls.checkReleaseBuilds);
cases.set("release-removal", controls.checkReleaseRemoval);
cases.set("relay", checkRelay);
cases.set("relay-pages", checkRelayPages);
cases.set("release-loading", checkReleaseLoading);
cases.set("releases", checkReleaseFlows);
cases.set("release-menu", checkReleaseMenu);
cases.set("flag-import", demo => checkFlagImport(demo.page, demo.origin, state => atEverySize(demo, `flag-${state}`)));
cases.set("connections", demo => checkConnections(demo.page, demo.origin, demo.h, state => atEverySize(demo, `connections-${state}`)));
cases.set("flag-history", ({ page, origin }) => checkFlagHistory(page, origin));
cases.set("flags", ({ page, origin }) => checkFlags(page, origin));
cases.set("duo-recovery", duo.checkDuoRecovery);
cases.set("duo-timers", duo.checkDuoTimers);
cases.set("duo-filters", duo.checkDuoFilters);
cases.set("duo-slides", duo.checkDuoSlides);
cases.set("duo-refresh", duo.checkDuoRefresh);
cases.set("duo-panels", duo.checkDuoPanels);
cases.set("duo-run-retry", duo.checkDuoRunRetry);
cases.set("duo-tabs", duo.checkDuoTabs);
cases.set("duo-position", duo.checkDuoPosition);
cases.set("duo-clamped-position", duo.checkDuoClampedPosition);
cases.set("duo-flags", duo.checkDuoFlags);
cases.set("duo-settings", duo.checkDuoSettings);
cases.set("duo-old-rails", duo.checkDuoOldRails);
cases.set("duo-review-count", duo.checkDuoReviewCount);
cases.set("background-stream", slow.checkBackgroundStream);
cases.set("return-to-editor", slow.checkReturnToEditor);
cases.set("refreshes", checkLiveRefreshes);
cases.set("state-races", checkStateRaces);
cases.set("age", ({ context, origin, h }) => checkAnswerAge(context, origin, h));

const groups = ["webhooks", ...cases.keys()];
assert.equal(new Set(groups).size, groups.length, "Browser case names must be unique");
/**
 * The cases WebKit runs too: size, touch, focus, scrolling, page restoration, sign-in and the Duo app, where the two
 * engines differ. The rest check what the page does with an answer, which is the same script in both, so Chromium runs
 * them alone. Naming the engine and the case runs any of them in WebKit.
 */
const BOTH_ENGINES = new Set([
  ...groups.filter(group => group.startsWith("duo-") || group.endsWith("-sizes") || group.endsWith("-panes")),
  "webhooks", "connections", "slow-visits", "background-stream", "return-to-editor", "oidc", "dialogs", "touch-menu",
  "list-grip", "pane-focus", "combobox-keys", "combobox-free-text", "combobox-place",
]);
for (const group of [...BOTH_ENGINES, ...MOVING]) assert(groups.includes(group), `No browser case is called ${group}`);
const [, , , selectedEngine, selectedGroup] = process.argv;
const engines = Object.entries({ chromium, webkit }).filter(([engine]) => !selectedEngine || engine === selectedEngine);
assert(engines.length, "Expected chromium or webkit");
assert(!selectedGroup || groups.includes(selectedGroup), `Expected one of ${groups.join(", ")}`);

/** @type {{engine: string, group: string, ms: number, failure?: Error}[]} */
const timings = [];
const started = performance.now();
// One queue, so the engine with fewer cases leaves no worker idle.
const queue = (selectedGroup ? [selectedGroup] : groups).flatMap(group => engines
  .filter(([engine]) => selectedGroup || engine === "chromium" || BOTH_ENGINES.has(group))
  .map(([engine, type]) => ({ engine, type, group })));
/** Browsers on their way out. The next case need not wait for them, as nothing of theirs is shared.
 * @type {Promise<void>[]} */
const closing = [];
const workers = Math.min(queue.length, engines.length * Math.max(2, Math.min(4, Math.floor(availableParallelism() / 2))));
await Promise.all(Array.from({ length: workers }, async () => {
  for (let next; (next = queue.shift());) {
    const { engine, type, group } = next;
    const start = performance.now();
    /** @type {Error | undefined} */
    let failure;
    // A browser to itself, so a crash of WebKit's network process fails one case. On Linux that crash gives "WebKit
    // encountered an internal error" or drops the session cookie: https://github.com/microsoft/playwright/issues/42803
    const launched = type.launch(engine === "chromium" && process.env.CHROME ? { executablePath: process.env.CHROME } : {});
    try {
      if (group === "webhooks") {
        const checked = checkWebhooksWorking({ browser: await launched, engine, out, sizes });
        await within(checked, `${engine} webhooks to finish`, CASE_LIMIT_MS);
      } else {
        await check(engine, launched, group, required(cases.get(group)));
      }
    } catch (error) {
      failure = error instanceof Error ? error : new Error(String(error));
    } finally {
      closing.push(launched.then(browser => browser.close(), () => {})); // A failed launch has failed the case.
    }
    const ms = Math.round(performance.now() - start);
    timings.push({ engine, group, ms, failure });
    console.log(`${engine} ${group} ${failure ? "failed" : "passed"} in ${ms} ms`);
  }
}));
await Promise.all(closing);
const elapsed = Math.round(performance.now() - started);
timings.sort((a, b) => b.ms - a.ms);
const failures = timings.flatMap(({ failure }) => failure ?? []);
console.log(`${timings.length - failures.length} browser cases passed in ${elapsed} ms`);
// What `maudecode-ci test-durations` holds to the per-test budget.
await Bun.write(`${out}/junit.xml`, `<testsuites><testsuite name="browser">${timings.map(({ engine, group, ms, failure }) =>
  `<testcase classname="${engine}" name="${group}" time="${ms / 1000}">${failure ? `<failure message="${Bun.escapeHTML(failure.message)}"/>` : ""}</testcase>`).join("\n")}</testsuite></testsuites>\n`);
if (!selectedEngine) {
  await Bun.write(`${out}/timings.json`, JSON.stringify({ elapsed, workers, timings: timings.map(({ engine, group, ms }) => ({ engine, group, ms })) }, null, 2) + "\n");
  if (process.env.GITHUB_STEP_SUMMARY) {
    const rows = timings.map(({ engine, group, ms }) => `| ${engine} | ${group} | ${ms} |`);
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, [
      `### Browser checks · ${elapsed} ms with ${workers} workers`,
      "", "| Engine | Case | Milliseconds |", "| --- | --- | ---: |", ...rows, "",
    ].join("\n"));
  }
}
if (failures.length) throw new AggregateError(failures, "Browser checks failed");

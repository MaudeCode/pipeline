import assert from "node:assert/strict";
import { holdRoute, required } from "./browser-helpers.mjs";
import { readsFinished, trackReads } from "./browser-reads.mjs";

/**
 * Targeted regressions for client-side form/editor/history/webhook/split/runs state races (PIPE-159).
 * @param {import("./browser-helpers.mjs").Demo} demo
 */
export async function checkStateRaces({ browser, context, origin, page, h, schedule }) {
  // 1. formDialog disables #<id>-submit and ignores re-entrant submits while awaiting.
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(origin + "/");
  await page.locator("#new-schedule").click();
  await page.locator("#editor[open]").waitFor();
  await page.locator("#f-org option[value='example-org']").waitFor({ state: "attached" });
  await page.locator("#f-name").fill("Double submit guard");
  await page.locator("#f-org").selectOption("example-org");
  await page.locator("#f-repository").selectOption("example-org/api");
  await page.locator("#f-workflow:not([disabled])").waitFor();
  await page.locator("#f-workflow").click();
  await page.locator("#l-workflow li[role=option]").first().click();

  let postCount = 0;
  const firstPost = Promise.withResolvers();
  const finishPost = Promise.withResolvers();
  await page.route("**/api/schedules", async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    postCount++;
    if (postCount === 1) {
      firstPost.resolve(route);
      await finishPost.promise;
    }
    await route.fulfill({ status: 400, json: { error: "Validation failed", fields: { name: "Try again" } } });
  });
  await page.locator("#editor-submit").click();
  await firstPost.promise;
  assert.equal(await page.locator("#editor-submit").isDisabled(), true, "formDialog disables submit while awaiting");
  await page.locator("#editor form").evaluate((form) => {
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
  assert.equal(postCount, 1, "re-entrant submit events are ignored while awaiting");
  finishPost.resolve(undefined);
  await page.locator("#e-name", { hasText: "Try again" }).waitFor();
  assert.equal(await page.locator("#editor-submit").isDisabled(), false, "formDialog re-enables submit after failure");
  await page.unroute("**/api/schedules");

  // Restoring from bfcache after a departure-aborted submission resets the guard and re-enables submit.
  const departedPost = await holdRoute(page, "**/api/schedules", { keepRouting: true });
  await page.locator("#editor-submit").click();
  const departedRoute = await departedPost.route;
  assert.equal(await page.locator("#editor-submit").isDisabled(), true);
  const departedAbort = page.waitForEvent("requestfailed", (req) => req === departedRoute.request());
  await page.evaluate(() => {
    window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true }));
    window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
  });
  await departedRoute.abort().catch(() => {});
  await departedAbort;
  assert.equal(await page.locator("#editor-submit").isDisabled(), false, "bfcache restore resets formDialog submit guard");
  await page.unroute("**/api/schedules");
  await page.locator("#editor .dialog-head button").click();
  await page.locator("#editor").waitFor({ state: "hidden" });

  // 2. Schedules lazy-loads /api/meta on first editor open, and late /api/meta updates untouched new-schedule timezone to defaultZone without clobbering edited org/repo/timezone.
  const tzContext = await browser.newContext({
    storageState: await context.storageState(),
    timezoneId: "America/New_York",
    colorScheme: "dark",
  });
  try {
    const untouched = await tzContext.newPage();
    try {
      await untouched.addInitScript(() => localStorage.removeItem("repositories"));
      let metaRequests = 0;
      untouched.on("request", (req) => {
        if (new URL(req.url()).pathname === "/api/meta") metaRequests++;
      });
      const metaHold = await holdRoute(untouched, "**/api/meta");
      await untouched.goto(origin + "/");
      await untouched.locator("#detail .timeline li:not(.skeleton)").first().waitFor();
      assert.equal(metaRequests, 0, "Schedules must not request /api/meta on mount before the editor opens");
      await untouched.locator("#new-schedule").click();
      await untouched.locator("#editor[open]").waitFor();
      await metaHold.route;
      assert.equal(metaRequests, 1, "Opening the schedule editor fetches /api/meta once");
      assert.equal(await untouched.locator("#v-timezone").inputValue(), "UTC");
      const metaDone = untouched.waitForResponse((r) => new URL(r.url()).pathname === "/api/meta");
      await metaHold.release();
      await metaDone;
      await untouched.waitForFunction(() => /** @type {HTMLInputElement | null} */ (document.getElementById("v-timezone"))?.value === "America/New_York");
      assert.equal(await untouched.locator("#v-timezone").inputValue(), "America/New_York", "untouched new schedule adopts defaultZone when /api/meta resolves");
      await untouched.locator("#editor .dialog-head button").click();
      await untouched.locator("#editor").waitFor({ state: "hidden" });
      await untouched.locator("#new-schedule").click();
      await untouched.locator("#editor[open]").waitFor();
      assert.equal(metaRequests, 1, "Reopening the schedule editor reuses loaded /api/meta options");
    } finally {
      await untouched.close();
    }

    const edited = await tzContext.newPage();
    try {
      const metaHold = await holdRoute(edited, "**/api/meta");
      await edited.goto(origin + "/");
      await edited.locator("#new-schedule").click();
      await edited.locator("#editor[open]").waitFor();
      await metaHold.route;
      await edited.locator("#f-org").selectOption("acme-labs");
      await edited.locator("#f-repository").selectOption("acme-labs/cli");
      await edited.locator("#f-timezone").fill("Europe/London");
      const metaDone = edited.waitForResponse((r) => new URL(r.url()).pathname === "/api/meta");
      await metaHold.release();
      await metaDone;
      await edited.locator("#f-org option[value='example-org']").waitFor({ state: "attached" });
      assert.equal(await edited.locator("#f-org").inputValue(), "acme-labs", "late /api/meta preserves picked org");
      assert.equal(await edited.locator("#f-repository").inputValue(), "acme-labs/cli", "late /api/meta preserves picked repository");
      assert.equal(await edited.locator("#f-timezone").inputValue(), "Europe/London", "late /api/meta preserves edited timezone");
    } finally {
      await edited.close();
    }
  } finally {
    await tzContext.close();
  }

  // 3. Transient failure on History "Show older dispatches" does not commit limit or hide #history-more.
  const baseAt = h.clock.t;
  await h.app.store.locked(async () => {
    for (let i = 1; i <= 105; i++) {
      await h.app.store.insertOccurrence(schedule.id, "scheduled", baseAt - i * 60_000, "skipped", baseAt - i * 60_000);
    }
  });
  await page.goto(origin + "/history");
  await page.locator("#history-more button").waitFor({ state: "visible" });
  await page.route("**/api/occurrences?*", (route) => route.fulfill({ status: 503, json: { error: "History unavailable" } }), { times: 1 });
  const failedOlder = page.waitForResponse((r) => new URL(r.url()).pathname === "/api/occurrences" && r.status() === 503);
  await page.locator("#history-more button").click();
  await failedOlder;
  await page.locator("#status", { hasText: "History unavailable" }).waitFor();
  // Re-render history locally via search; before the fix limit=300 hid #history-more permanently.
  await page.locator("#history-filter-button").click();
  await page.locator("#history-q").fill("Talaria");
  await page.locator("#history-q").fill("");
  await page.keyboard.press("Escape");
  assert.equal(await page.locator("#history-more").isVisible(), true, "transient error must not hide Show older dispatches");
  const loadedOlder = page.waitForResponse((r) => new URL(r.url()).pathname === "/api/occurrences" && r.ok());
  await page.locator("#history-more button").click();
  await loadedOlder;
  await page.locator("#history-more").waitFor({ state: "hidden" });
  assert(await page.locator("#history .timeline li").count() > 100, "retrying Show older loads the older dispatches");

  // 4. webhook.js cancels stale checkEvents() on turnOff/newSecret and disables action buttons while running.
  const events1Hold = await holdRoute(page, "**/api/webhook/events");
  await page.goto(origin + "/webhook");
  const events1Route = await events1Hold.route;
  const deleteHold = await holdRoute(page, (url) => url.pathname === "/api/webhook");
  await page.locator("#turn-off").click();
  await page.locator("#ask-submit").waitFor();
  assert.equal(await page.locator("#turn-off").isDisabled(), true, "#turn-off disables while action runs");
  assert.equal(await page.locator("#new-secret").isDisabled(), true, "#new-secret disables while turnOff runs");
  await page.locator("#ask-submit").click();
  await deleteHold.route;
  assert.equal(await page.locator("#turn-off").isDisabled(), true, "#turn-off stays disabled while DELETE is in flight");
  await deleteHold.release();
  await page.locator("#webhook-off").waitFor({ state: "visible" });
  // Release the stale events request from before turnOff with a distinct error.
  await events1Route.fulfill({ status: 500, json: { error: "STALE_EVENT_ERROR" } }).catch(() => {});

  const postWebhookHold = await holdRoute(page, (url) => url.pathname === "/api/webhook");
  const events2Hold = await holdRoute(page, "**/api/webhook/events");
  await page.locator("[data-new-secret]").click();
  await postWebhookHold.route;
  assert.equal(await page.locator("[data-new-secret]").isDisabled(), true, "[data-new-secret] disables while POST is in flight");
  await postWebhookHold.release();
  await page.locator("#webhook").waitFor({ state: "visible" });
  await events2Hold.route;
  assert.doesNotMatch(await page.locator("#w-events").innerText(), /STALE_EVENT_ERROR/, "stale checkEvents response cannot overwrite subscribed after turnOff");
  await events2Hold.release();
  await page.locator("#w-events .badge").first().waitFor();

  // Restoring from bfcache after a departure-aborted webhook action re-enables action buttons.
  const departedSecret = await holdRoute(page, "**/api/webhook", { keepRouting: true });
  await page.locator("#new-secret").click();
  await page.locator("#ask-submit").click();
  const departedSecretRoute = await departedSecret.route;
  assert.equal(await page.locator("#new-secret").isDisabled(), true);
  const departedSecretAbort = page.waitForEvent("requestfailed", (req) => req === departedSecretRoute.request());
  await page.evaluate(() => {
    window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true }));
    window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
  });
  await departedSecretRoute.abort().catch(() => {});
  await departedSecretAbort;
  assert.equal(await page.locator("#new-secret").isDisabled(), false, "bfcache restore resets webhook action guard");
  assert.equal(await page.locator("#turn-off").isDisabled(), false, "bfcache restore re-enables #turn-off");
  await page.unroute("**/api/webhook");

  // 5a. splitPage backButton pops history cleanly without duplicate list entries or stale railDetail: true.
  await page.setViewportSize({ width: 382, height: 580 });
  await page.goto(origin + "/history");
  await page.goto(origin + "/");
  await page.locator("#schedule-list a").first().click();
  await page.locator("#detail .back").waitFor({ state: "visible" });
  assert.equal(await page.evaluate(() => Boolean(history.state?.railDetail)), true);
  await page.locator("#detail .back").click();
  await page.locator("#schedule-list").waitFor({ state: "visible" });
  assert.equal(new URL(page.url()).searchParams.get("schedule"), null);
  assert.equal(await page.evaluate(() => Boolean(history.state?.railDetail)), false, "list entry must not retain railDetail: true");
  await Promise.all([page.waitForURL(origin + "/history"), page.goBack()]);

  // Deep-linked detail with no railDetail returns in-place to the list rather than leaving the page.
  await page.goto(origin + "/?schedule=" + schedule.id);
  await page.locator("#detail .back").waitFor({ state: "visible" });
  await page.locator("#detail .back").click();
  await page.locator("#schedule-list").waitFor({ state: "visible" });
  assert.equal(new URL(page.url()).pathname, "/");
  assert.equal(await page.evaluate(() => Boolean(history.state?.railDetail)), false);

  // 5b. splitPage resizable() caches clientWidth on pointerdown, coalesces pointermove via rAF, flushes on pointerup, caches list.width on resize, and removes listeners cleanly.
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(origin + "/");
  await page.locator(".grip").waitFor({ state: "visible" });
  const splitPerf = await page.evaluate(() => {
    const readWidth = () => JSON.parse(localStorage.getItem("list.width") ?? "null");
    localStorage.removeItem("list.width");
    const split = document.getElementById("split");
    const grip = document.querySelector(".grip");
    if (!split || !grip) throw new Error("Missing #split or .grip");
    grip.setPointerCapture = () => {};

    const clientWidthDesc = Object.getOwnPropertyDescriptor(Element.prototype, "clientWidth");
    const origSetProperty = CSSStyleDeclaration.prototype.setProperty;
    const origGetItem = Storage.prototype.getItem;
    let clientWidthReads = 0;
    let listWritesDuringMoves = 0;
    let totalListWrites = 0;
    let storageReadsOnResize = 0;
    let countingResize = false;

    if (clientWidthDesc?.get) {
      Object.defineProperty(split, "clientWidth", {
        configurable: true,
        get() {
          clientWidthReads++;
          return clientWidthDesc.get?.call(this) ?? 0;
        },
      });
    }
    /** @param {string} prop @param {string | null} value @param {string} [priority] */
    CSSStyleDeclaration.prototype.setProperty = function (prop, value, priority) {
      if (this === split.style && prop === "--list") totalListWrites++;
      return origSetProperty.call(this, prop, value, priority);
    };
    Storage.prototype.getItem = function (key) {
      if (countingResize && key === "list.width") storageReadsOnResize++;
      return origGetItem.call(this, key);
    };

    try {
      grip.dispatchEvent(new PointerEvent("pointerdown", { clientX: 300, pointerId: 1, bubbles: true, cancelable: true }));
      const readsAfterDown = clientWidthReads;
      for (const x of [310, 320, 330, 340, 360]) {
        grip.dispatchEvent(new PointerEvent("pointermove", { clientX: x, pointerId: 1, bubbles: true }));
      }
      listWritesDuringMoves = totalListWrites;
      const readsDuringMoves = clientWidthReads - readsAfterDown;
      grip.dispatchEvent(new PointerEvent("pointerup", { clientX: 360, pointerId: 1, bubbles: true }));
      const writesAfterUp = totalListWrites;
      const readsAfterUp = clientWidthReads - readsAfterDown;
      const savedWidth = readWidth();

      countingResize = true;
      window.dispatchEvent(new Event("resize"));
      countingResize = false;
      const listVarAfterResize = split.style.getPropertyValue("--list");

      grip.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
      const afterReset = readWidth();
      grip.dispatchEvent(new PointerEvent("pointercancel", { clientX: 360, pointerId: 2, bubbles: true }));
      const leakedWidth = readWidth();
      return {
        readsAfterDown,
        readsDuringMoves,
        readsAfterUp,
        listWritesDuringMoves,
        writesAfterUp,
        savedWidth,
        storageReadsOnResize,
        listVarAfterResize,
        afterReset,
        leakedWidth,
      };
    } finally {
      delete /** @type {any} */ (split).clientWidth;
      CSSStyleDeclaration.prototype.setProperty = origSetProperty;
      Storage.prototype.getItem = origGetItem;
    }
  });
  assert.equal(splitPerf.readsAfterDown, 1, "pointerdown caches split.clientWidth once");
  assert.equal(splitPerf.readsDuringMoves, 0, "pointermove does not re-read split.clientWidth");
  assert.equal(splitPerf.readsAfterUp, 0, "pointerup flush uses cached split.clientWidth");
  assert.equal(splitPerf.listWritesDuringMoves, 0, "pointermove coalesces --list writes into rAF");
  assert.equal(splitPerf.writesAfterUp, 1, "pointerup flushes final --list width once");
  assert.notEqual(splitPerf.savedWidth, null, "drag saves list.width");
  assert.equal(splitPerf.storageReadsOnResize, 0, "resize uses cached list.width instead of localStorage.getItem");
  assert(splitPerf.listVarAfterResize.endsWith("px"), "resize preserves clamped --list width");
  assert.equal(splitPerf.afterReset, null, "dblclick resets list.width");
  assert.equal(splitPerf.leakedWidth, null, "orphaned pointercancel listener must not re-save list.width after reset");

  // 6. runs.js keeps surviving row hrefs synced when status or q filters change.
  await trackReads(page);
  await Promise.all([
    page.waitForResponse((r) => new URL(r.url()).pathname === "/api/runs"),
    page.goto(origin + "/runs?repository=example-org/api"),
  ]);
  await page.locator("#run-list a", { hasText: "CI on main" }).first().waitFor();
  await readsFinished(page);
  await page.locator("#run-filter-button").click();
  await page.locator("#run-q").fill("CI");
  await page.waitForFunction(() => new URL(location.href).searchParams.get("q") === "CI");
  const initialHref = required(await page.locator("#run-list a", { hasText: "CI on main" }).first().getAttribute("href"));
  assert.equal(new URL(initialHref, origin).searchParams.get("q"), "CI");
  // Refine q so the exact same row survives: its href must still update.
  await page.locator("#run-q").fill("CI on");
  await page.waitForFunction(() => new URL(location.href).searchParams.get("q") === "CI on");
  const updatedHref = required(await page.locator("#run-list a", { hasText: "CI on main" }).first().getAttribute("href"));
  assert.equal(new URL(updatedHref, origin).searchParams.get("q"), "CI on", "surviving run row href updates with q filter");
}

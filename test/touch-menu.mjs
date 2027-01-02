import assert from "node:assert/strict";
import { atEverySize, box, captureCopies, installPausedClock, openMenu, required, setViewport } from "./browser-helpers.mjs";
import { readsFinished, trackReads } from "./browser-reads.mjs";

/**
 * The long press that opens the shared menu where there is no right-click, on a schedule and a repository's link:
 * - Lifting the finger activates nothing and leaves no text selected; the next tap outside only closes.
 * - A native touch `contextmenu` before or after the 500 ms opens the menu once.
 * - Lifting early, moving over 10 px, scrolling and a second finger cancel it; tap, scroll and the `.grip` keep working.
 * - Text fields, logs (`pre.log`) and plain text keep the browser's own long press.
 * - The longest menu (a Releases repository with everything on) fits every size, and scrolls where it must.
 * The pages' menus open with the same code; each page's own case opens its menu with a right-click.
 * @param {import("./browser-helpers.mjs").Demo} demo
 */
export async function checkTouchMenu(demo) {
  const { engine, origin, page, h, atRest } = demo;
  await page.setViewportSize({ width: 1440, height: 900 });
  await installPausedClock(page, Date.now(), 1_000);

  const menu = openMenu(page);

  /**
   * Dispatch a touch press on `locator`, advance the paused clock by `holdMs`, and optionally release with synthetic click.
   * @param {import("playwright-core").Locator} locator
   * @param {{ holdMs?: number, release?: boolean, offsetX?: number, offsetY?: number | null, pointerId?: number }} [opts]
   */
  const touchPress = async (locator, { holdMs = 500, release = true, offsetX = 20, offsetY = null, pointerId = 1 } = {}) => {
    const bounds = await box(locator);
    const x = Math.round(bounds.x + Math.min(offsetX, Math.max(4, bounds.width / 2)));
    const y = Math.round(bounds.y + (offsetY ?? bounds.height / 2));
    await locator.evaluate((el, { x, y, pointerId }) => {
      el.dispatchEvent(new PointerEvent("pointerdown", {
        bubbles: true, cancelable: true, pointerId, pointerType: "touch", isPrimary: true, button: 0, buttons: 1, clientX: x, clientY: y,
      }));
      el.dispatchEvent(Object.assign(new Event("touchstart", { bubbles: true, cancelable: true }), {
        touches: [{ clientX: x, clientY: y, identifier: pointerId }],
        changedTouches: [{ clientX: x, clientY: y, identifier: pointerId }],
      }));
    }, { x, y, pointerId });
    if (holdMs > 0) await page.clock.fastForward(holdMs);
    if (release) {
      await locator.evaluate((el, { x, y, pointerId }) => {
        el.dispatchEvent(new PointerEvent("pointerup", {
          bubbles: true, cancelable: true, pointerId, pointerType: "touch", isPrimary: true, button: 0, buttons: 0, clientX: x, clientY: y,
        }));
        const te = Object.assign(new Event("touchend", { bubbles: true, cancelable: true }), {
          touches: [],
          changedTouches: [{ clientX: x, clientY: y, identifier: pointerId }],
        });
        el.dispatchEvent(te);
        // Simulate a browser synthetic click after lift to prove lifting activates nothing.
        el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0, clientX: x, clientY: y }));
      }, { x, y, pointerId });
    }
    return { x, y };
  };

  /** Assert `el` has `-webkit-touch-callout: none` in CSS (WebKit exposes it in computed style; Chromium parses it on the rule). */
  const hasNoCalloutAttr = (/** @type {import("playwright-core").Locator} */ locator) =>
    locator.evaluate((el) => {
      const owner = el.closest("[data-context-menu]");
      if (!owner) return false;
      const callout = /** @type {any} */ (getComputedStyle(owner)).webkitTouchCallout;
      return !callout || callout === "none";
    });

  // --- 1. Schedules: long press, no selection, lift opens nothing, next tap outside only closes, action works ---
  await page.goto(origin + "/");
  await page.locator("#schedule-list a").first().waitFor();
  const copied = await captureCopies(page);
  const secondSchedule = page.locator("#schedule-list a").nth(1);
  await secondSchedule.waitFor();
  assert.equal(await hasNoCalloutAttr(secondSchedule), true, `${engine}: schedule row disables touch callout`);

  const urlBeforeLongPress = page.url();
  await touchPress(secondSchedule);
  assert.equal(await menu.count(), 1, `${engine}: long press on schedule row opens menu`);
  assert.equal(page.url(), urlBeforeLongPress, `${engine}: lifting finger after long press does not open the row`);
  assert.equal(await page.evaluate(() => window.getSelection()?.toString() ?? ""), "", `${engine}: long press leaves no text selection`);

  // Next tap outside only closes the menu and does not activate #new-schedule or navigate.
  await page.locator("#new-schedule").evaluate((el) => {
    const r = el.getBoundingClientRect();
    const x = Math.round(r.left + r.width / 2);
    const y = Math.round(r.top + r.height / 2);
    el.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true, pointerId: 2, pointerType: "touch", isPrimary: true, clientX: x, clientY: y }));
    el.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, cancelable: true, pointerId: 2, pointerType: "touch", isPrimary: true, clientX: x, clientY: y }));
    el.dispatchEvent(Object.assign(new Event("touchend", { bubbles: true, cancelable: true }), { touches: [], changedTouches: [{ clientX: x, clientY: y, identifier: 2 }] }));
    el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, clientX: x, clientY: y }));
  });
  await menu.waitFor({ state: "hidden" });
  assert.equal(await page.locator("#editor[open]").count(), 0, `${engine}: outside tap closes menu without opening editor`);
  assert.equal(page.url(), urlBeforeLongPress, `${engine}: outside tap closes menu without navigating`);

  // Long press schedule row again and run Copy cron expression.
  await touchPress(secondSchedule);
  await menu.waitFor();
  await menu.getByRole("menuitem", { name: "Copy cron expression" }).click();
  await menu.waitFor({ state: "hidden" });
  await page.locator("#status:popover-open", { hasText: "Copied" }).waitFor();
  assert(await copied(), `${engine}: schedule long-press action works`);

  // Long press repositoryLink on Schedules and run Copy name.
  const repoLink = page.locator('#detail .facts a[href^="/runs?repository="]').first();
  await repoLink.waitFor();
  const repoName = (await repoLink.textContent())?.trim() ?? "";
  await touchPress(repoLink);
  await menu.waitFor();
  await menu.getByRole("menuitem", { name: "Copy name" }).click();
  await menu.waitFor({ state: "hidden" });
  assert.equal(await copied(), repoName, `${engine}: repositoryLink long-press Copy name works`);

  // --- 2. Gesture cancellation, native contextmenu deduplication, tap, scroll, and grip resize ---
  // Lifting at 499 ms does not open the menu.
  await touchPress(secondSchedule, { holdMs: 499 });
  assert.equal(await menu.count(), 0, `${engine}: lifting before 500 ms cancels long press`);

  // A normal tap still opens the row.
  const secondHref = required(await secondSchedule.getAttribute("href"));
  await secondSchedule.click();
  await page.waitForURL((url) => url.pathname + url.search === secondHref);

  // Moving more than 10 px cancels long press.
  const firstSchedule = page.locator("#schedule-list a").first();
  const startPos = await touchPress(firstSchedule, { holdMs: 200, release: false, pointerId: 3 });
  await firstSchedule.evaluate((el, { x, y }) => {
    el.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, pointerId: 3, pointerType: "touch", clientX: x, clientY: y + 14 }));
  }, startPos);
  await page.clock.fastForward(400);
  assert.equal(await menu.count(), 0, `${engine}: moving > 10 px cancels long press`);
  await firstSchedule.evaluate((el, { x, y }) => {
    el.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerId: 3, pointerType: "touch", clientX: x, clientY: y + 14 }));
  }, startPos);

  // Second finger cancels long press.
  const twoFingerPos = await touchPress(firstSchedule, { holdMs: 200, release: false, pointerId: 4 });
  await firstSchedule.evaluate((el, { x, y }) => {
    el.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerId: 5, pointerType: "touch", clientX: x + 30, clientY: y }));
  }, twoFingerPos);
  await page.clock.fastForward(400);
  assert.equal(await menu.count(), 0, `${engine}: second finger cancels long press`);
  await firstSchedule.evaluate((el, { x, y }) => {
    el.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerId: 5, pointerType: "touch", clientX: x + 30, clientY: y }));
    el.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerId: 4, pointerType: "touch", clientX: x, clientY: y }));
  }, twoFingerPos);

  // Scrolling starting on a row cancels long press and scrolls the pane.
  await setViewport(page, 382, 368);
  await page.locator(".back").click();
  await page.locator("#schedule-list a").first().waitFor();
  const scrollPos = await touchPress(page.locator("#schedule-list a").first(), { holdMs: 200, release: false, pointerId: 6 });
  const scrolled = await page.locator(".list-pane").evaluate((pane) => {
    pane.scrollTop = 40;
    pane.dispatchEvent(new Event("scroll"));
    return pane.scrollTop;
  });
  await page.clock.fastForward(400);
  assert.equal(await menu.count(), 0, `${engine}: scrolling cancels long press`);
  assert(scrolled > 0, `${engine}: pane scrolled`);
  await page.locator("#schedule-list a").first().evaluate((el, { x, y }) => {
    el.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerId: 6, pointerType: "touch", clientX: x, clientY: y }));
  }, scrollPos);

  // Native touch contextmenu before 500 ms opens menu once, and 500 ms timer does not reopen it.
  await setViewport(page, 1440, 900);
  const nativeTarget = page.locator("#schedule-list a").first();
  await nativeTarget.waitFor();
  await page.evaluate(() => {
    let opens = 0;
    /** @type {any} */ (window).__menuOpens = () => opens;
    document.addEventListener("toggle", (ev) => {
      if (ev.target instanceof Element && ev.target.matches('[role="menu"]') && /** @type {ToggleEvent} */ (ev).newState === "open") opens++;
    }, true);
  });
  const nativePos = await touchPress(nativeTarget, { holdMs: 300, release: false, pointerId: 7 });
  const nativePrevented = await nativeTarget.evaluate((el, { x, y }) => {
    const ev = Object.assign(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0 }), { pointerType: "touch" });
    return !el.dispatchEvent(ev);
  }, nativePos);
  assert.equal(nativePrevented, true, `${engine}: native touch contextmenu opens custom menu`);
  await menu.waitFor();
  await page.clock.fastForward(400);
  assert.equal(await page.evaluate(() => /** @type {any} */ (window).__menuOpens()), 1, `${engine}: native touch contextmenu + 500 ms timer opens menu only once`);
  await nativeTarget.evaluate((el, { x, y }) => {
    el.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, cancelable: true, pointerId: 7, pointerType: "touch", clientX: x, clientY: y }));
    el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, clientX: x, clientY: y }));
  }, nativePos);
  await page.keyboard.press("Escape");
  await menu.waitFor({ state: "hidden" });

  // Native touch contextmenu arriving AFTER our 500 ms timer opened the menu is suppressed so menu opens once.
  const latePos = await touchPress(nativeTarget, { holdMs: 500, release: false, pointerId: 8 });
  await menu.waitFor();
  const latePrevented = await nativeTarget.evaluate((el, { x, y }) => {
    const ev = Object.assign(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0 }), { pointerType: "touch" });
    return !el.dispatchEvent(ev);
  }, latePos);
  assert.equal(latePrevented, true, `${engine}: trailing native touch contextmenu is suppressed`);
  assert.equal(await page.evaluate(() => /** @type {any} */ (window).__menuOpens()), 2, `${engine}: trailing native touch contextmenu does not reopen menu`);
  await nativeTarget.evaluate((el, { x, y }) => {
    el.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, cancelable: true, pointerId: 8, pointerType: "touch", clientX: x, clientY: y }));
  }, latePos);
  await page.keyboard.press("Escape");
  await menu.waitFor({ state: "hidden" });

  // Dragging .grip (including after holding 600 ms) resizes the list and opens no menu.
  await setViewport(page, 951, 585);
  const listWidth = async () => (await box(page.locator(".list-pane"))).width;
  const widthBeforeGrip = await listWidth();
  const gripBounds = await box(page.locator(".grip"));
  const gripX = Math.round(gripBounds.x + gripBounds.width / 2);
  const gripY = Math.round(gripBounds.y + 80);
  await page.mouse.move(gripX, gripY);
  await page.mouse.down();
  await page.clock.fastForward(600);
  assert.equal(await menu.count(), 0, `${engine}: holding .grip never opens context menu`);
  await page.mouse.move(gripX + 60, gripY, { steps: 4 });
  await page.mouse.up();
  assert.equal(await listWidth(), widthBeforeGrip + 60, `${engine}: dragging .grip resizes list pane`);
  await page.locator(".grip").dblclick();
  await setViewport(page, 1440, 900);

  // --- 3. Plain text and text field keep system long press ---
  const heroPlain = page.locator("#detail .hero .sub").first();
  await heroPlain.waitFor();
  assert.equal(await heroPlain.evaluate((el) => Boolean(el.closest("[data-context-menu]"))), false, `${engine}: plain text is outside [data-context-menu]`);
  await touchPress(heroPlain);
  assert.equal(await menu.count(), 0, `${engine}: long press on plain text opens no custom menu`);

  await page.locator("#schedule-filter-button").click();
  const searchInput = page.locator('#schedule-filters input[type="search"]');
  await searchInput.waitFor();
  await touchPress(searchInput);
  assert.equal(await menu.count(), 0, `${engine}: long press in text field opens no custom menu`);
  await page.keyboard.press("Escape");

  // --- 4. A log and a copied field keep the system long press ---
  await page.goto(origin + "/runs");
  const failedCi = required(h.fake.runs.find((r) => r.repository === "example-org/api" && r.workflow === "ci.yml" && r.conclusion === "failure"));
  const runRow = page.locator(`#run-list a.run-row[href*="run=${failedCi.id}"]`);
  await runRow.waitFor();
  await runRow.click();
  const buildJob = page.locator("#detail .job", { hasText: "build" });
  await buildJob.waitFor();
  await touchPress(buildJob.locator("summary"));
  await menu.waitFor();
  await menu.getByRole("menuitem", { name: "Show log" }).click();
  await menu.waitFor({ state: "hidden" });
  const buildLog = buildJob.locator("pre.log");
  await buildLog.waitFor();

  // Long press on log keeps system behavior (no custom menu, touch contextmenu not prevented, text selectable).
  const logStyles = await buildLog.evaluate((el) => {
    const cs = getComputedStyle(el);
    return { userSelect: cs.userSelect || cs.webkitUserSelect, callout: /** @type {any} */ (cs).webkitTouchCallout };
  });
  assert.equal(logStyles.userSelect, "text", `${engine}: pre.log allows text selection`);
  assert(!logStyles.callout || logStyles.callout === "default", `${engine}: pre.log preserves touch callout`);
  await touchPress(buildLog);
  assert.equal(await menu.count(), 0, `${engine}: long press on pre.log opens no custom menu`);
  const logTouchCtxPrevented = await buildLog.evaluate((el) => {
    const ev = Object.assign(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 400, clientY: 400, button: 0 }), { pointerType: "touch" });
    return !el.dispatchEvent(ev);
  });
  assert.equal(logTouchCtxPrevented, false, `${engine}: touch contextmenu on pre.log is not prevented`);

  await page.goto(origin + "/webhook");
  const urlInput = page.locator('#w-facts input[aria-label="Payload URL"]');
  const inputStyles = await urlInput.evaluate((el) => {
    const cs = getComputedStyle(el);
    return { userSelect: cs.userSelect || cs.webkitUserSelect, callout: /** @type {any} */ (cs).webkitTouchCallout };
  });
  assert.equal(inputStyles.userSelect, "text", `${engine}: copy-field input allows text selection`);
  assert(!inputStyles.callout || inputStyles.callout === "default", `${engine}: copy-field input preserves touch callout`);
  await touchPress(urlInput);
  assert.equal(await menu.count(), 0, `${engine}: long press on webhook input opens no custom menu`);

  // --- 5. The longest menu at every size ---
  // A passing CI run on the staging commit of acme-labs/cli has Promote offered too, so every action is on at once.
  const sha = required((await h.call("GET", "/api/releases?repository=acme-labs/cli")).body.deployment?.staging?.deployedSha);
  h.fake.addRun({ repository: "acme-labs/cli", workflow: "ci.yml", event: "push", ref: "main", sha, status: "completed", conclusion: "success", createdAt: h.now() - 60_000 });
  await h.call("GET", "/api/releases?fresh=1&repository=acme-labs/cli");
  await trackReads(page);
  await setViewport(page, 382, 580);
  await page.goto(origin + "/releases");
  const row = page.locator('#release-list a[href*="repository=acme-labs%2Fcli"]');
  await row.waitFor();
  await readsFinished(page);
  await atEverySize(demo, "longest-menu", async (width, height, at) => {
    await page.keyboard.press("Escape"); // the size before left its menu open for its picture
    // A wide window opens a repository by itself.
    if (width > 900) await page.locator("#d-head h2").waitFor();
    await readsFinished(page);
    const finger = await touchPress(row);
    await menu.waitFor();
    await atRest();
    const bounds = await box(menu);
    const floor = width <= 640 || height <= 480 ? (await box(page.locator(".side"))).y : height;
    if (width <= 640) {
      assert.deepEqual([Math.round(bounds.x), Math.round(bounds.width)], [0, width], `${at}: the sheet spans the window`);
      assert(bounds.y >= 7 && bounds.y + bounds.height <= floor + 1, `${at}: the sheet is between the top edge and the tab bar (${JSON.stringify(bounds)})`);
      const heights = await menu.locator('[role="menuitem"]').evaluateAll((items) => items.map((item) => Math.round(item.getBoundingClientRect().height)));
      assert(heights.every((each) => each >= 44), `${at}: the sheet's lines are at least 44 px (${heights})`);
    } else {
      assert(bounds.x >= 7 && bounds.x + bounds.width <= width - 7 && bounds.y >= 7 && bounds.y + bounds.height <= floor - 7, `${at}: the menu fits (${JSON.stringify(bounds)})`);
      assert(Math.min(Math.abs(bounds.x - finger.x), Math.abs(bounds.x + bounds.width - finger.x)) <= 20, `${at}: the menu opens at the finger (${finger.x}, ${JSON.stringify(bounds)})`);
    }
    const scrolls = await menu.evaluate((el) => {
      el.scrollTop = 100;
      el.dispatchEvent(new Event("scroll"));
      const top = el.scrollTop;
      el.scrollTop = 0;
      return top > 0;
    });
    if (height < 600) assert(scrolls, `${at}: the longest menu scrolls`);
    assert.equal(await menu.count(), 1, `${at}: scrolling inside the menu leaves it open`);
  });
}

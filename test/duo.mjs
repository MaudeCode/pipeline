// Drive the same installed bridge as WebKit. Only the system message transport is replaced.
import assert from "node:assert/strict";
import { holdRoute, installRailPage, required, waitForEvents } from "./browser-helpers.mjs";

/** A page in the installed app on its outer display. @param {import("./browser-helpers.mjs").Demo} demo */
async function openRail({ context, origin }, path = "/") {
  const page = await context.newPage();
  await installRailPage(page);
  await page.setViewportSize({ width: 382, height: 580 });
  await page.goto(origin + path);
  await page.locator("html[data-duo]").waitFor({ state: "attached" });
  return page;
}

/** Send the page what tapping the rail sends. @param {import("playwright-core").Page} page @param {string} action @param {string} path */
const command = (page, action, path) => page.evaluate(({ action, path }) => window.schedulerRail(action, path, window.railState.context), { action, path });

/** A touch from the top of `pane` to `dx`, `dy`: whether it started a refresh.
 * @param {import("playwright-core").Page} page @param {string} pane */
const drag = (page, pane, dx = 0, dy = 100) => page.locator(pane).evaluate((node, { x, y }) => {
  /** @typedef {{clientX: number, clientY: number}} Point */
  /** @param {string} name @param {Point[]} touches @param {Point[]} changedTouches */
  const touch = (name, touches, changedTouches) => node.dispatchEvent(Object.assign(
    new Event(name, { bubbles: true }), { touches, changedTouches }));
  touch("touchstart", [{ clientX: 0, clientY: 0 }], []);
  touch("touchend", [], [{ clientX: x, clientY: y }]);
  return window.refreshing === true;
}, { x: dx, y: dy });

/** A failed live read leaves the current detail usable. Only the installed bridge carries the recovered position
 * into the replacement tab, which has no previous tab's session storage.
 * @param {import("./browser-helpers.mjs").Demo} demo */
export async function checkDuoRecovery({ context, origin, h }) {
  const schedule = await h.createSchedule({ name: "Duo original" });
  const path = "/?q=Duo&schedule=" + schedule.id;
  const narrow = { width: 382, height: 368 };
  const page = await context.newPage();
  try {
    await installRailPage(page);
    await page.setViewportSize(narrow);
    await Promise.all([waitForEvents(page), page.goto(origin + path)]);
    const title = page.locator("#detail h2").first();
    assert.equal(await title.textContent(), schedule.name);
    await page.route("**/api/schedules", route => route.fulfill({ status: 503, json: { error: "Duo read interrupted" } }), { times: 1 });
    const changed = "Duo updated";
    const edit = await h.call("PUT", "/api/schedules/" + schedule.id, { ...schedule, name: changed });
    assert.equal(edit.status, 200);
    await page.locator("#status:popover-open", { hasText: "Duo read interrupted" }).waitFor();
    assert.equal(await title.textContent(), schedule.name);
    await page.evaluate(() => {
      if (!window.schedulerDuo.pull) throw new Error("Missing pull-to-refresh bridge");
      return window.schedulerDuo.pull();
    });
    assert.equal(await title.textContent(), changed);
    assert.equal(await page.evaluate(() => window.refreshing), false);
    assert.equal(await page.locator("#status:popover-open, #live-status:popover-open").count(), 0);
    await page.locator("#detail").evaluate(pane => pane.scrollTop = 80);
    await page.waitForFunction(() => window.railPosition?.detail === 80);
    const position = await page.evaluate(() => window.railPosition);
    assert.equal(position.url, path);
    await page.close();

    const fresh = await context.newPage();
    try {
      await installRailPage(fresh, position);
      await fresh.setViewportSize(narrow);
      await fresh.goto(origin + position.url);
      await fresh.waitForFunction(() => window.railState?.back);
      for (const width of [382, 951, 382]) {
        await fresh.setViewportSize({ width, height: narrow.height });
        await fresh.waitForFunction(single => window.railState.back === single, width === 382);
        assert.equal(await fresh.locator("#detail h2").first().textContent(), changed);
        assert.equal(await fresh.locator("#detail").evaluate(pane => pane.scrollTop), 80);
        assert.equal(fresh.url(), origin + path);
        if (width === 951) {
          assert.equal(await fresh.locator("#schedule-list a").count(), 1);
          assert.match(await fresh.locator(".filter-chips").innerText(), /Duo/);
        }
      }
    } finally { await fresh.close(); }
  } finally {
    if (!page.isClosed()) await page.close();
    await h.call("DELETE", "/api/schedules/" + schedule.id);
  }
}

/** A running duration's tick does not rescan the document for the rail's controls.
 * @param {import("./browser-helpers.mjs").Demo} demo */
export async function checkDuoTimers(demo) {
  const page = await openRail(demo);
  // Count actual document-wide control scans during a timer tick, before bridge deduplication.
  const scans = await page.evaluate(async () => {
    const clock = document.createElement("span");
    clock.dataset.since = new Date().toISOString();
    document.body.append(clock);
    await Promise.resolve();
    await new Promise(requestAnimationFrame);
    const original = document.querySelectorAll;
    let count = 0;
    try {
      document.querySelectorAll = function (/** @type {string} */ selector) {
        if (selector === "[data-rail-tool]") count++;
        return original.call(this, selector);
      };
      clock.textContent = "1s";
      await Promise.resolve();
      clock.textContent = "2s";
      await new Promise(requestAnimationFrame);
      await new Promise(requestAnimationFrame);
      return count;
    } finally {
      document.querySelectorAll = original;
      clock.remove();
    }
  });
  assert.equal(scans, 0, "duration updates do not rescan native controls");
}

/** The rail's own filter sheet and the page's filters are one, and a command from before the page changed does nothing.
 * @param {import("./browser-helpers.mjs").Demo} demo */
export async function checkDuoFilters(demo) {
  const page = await openRail(demo);
  await command(page, "openAction", "filter");
  await page.waitForFunction(() => window.railState.filters || document.querySelector(".popover-panel:popover-open"));
  const sheet = await page.evaluate(() => window.railState.filters);
  assert.ok(sheet, "the rail opens system filter controls");
  assert.equal(await drag(page, ".list-pane"), false, "a native sheet owns its gestures");
  assert.equal(await page.locator(".popover-panel:popover-open").count(), 0);
  assert(sheet.fields.find(f => f.key === "state")?.options?.some(o => o.value === "paused"));
  /** @param {string} key @param {string} value @param {number} revision */
  const change = (key, value, revision) => page.evaluate(({ id, key, value, revision }) =>
    window.schedulerRail("setFilter", key, id, value, revision), { id: sheet.id, key, value, revision });
  await change("state", "paused", 1);
  await page.waitForFunction(() => new URL(location.href).searchParams.get("state") === "paused");
  assert.match(await page.locator("#schedule-list").innerText(), /Site link check/);
  await page.getByTitle("Remove the state filter").click();
  await page.waitForFunction(() => window.railState.filters?.fields.find(f => f.key === "state")?.value === "");
  await change("q", "API", 2);
  await page.evaluate(id => window.schedulerRail("closeFilters", "", id), sheet.id);
  await page.waitForFunction(() => !window.railState.filters && window.railState.actions.some(a => a.path === "filter" && a.badge === 1));
  assert.equal(await page.evaluate(() => window.railState.actions.find(a => a.path === "filter")?.accessibilityValue), "“API”");
  await change("q", "late edit", 3);
  assert.equal(new URL(page.url()).searchParams.get("q"), "API");
  const row = page.locator("#schedule-list a").first();
  const href = await row.getAttribute("href");
  assert(href);
  const stale = await page.evaluate(() => window.railState.context);
  await row.click();
  await page.waitForFunction(() => window.railState.back);
  assert.equal(await page.evaluate(() => window.railState.backLabel), "Back to schedules");
  await page.evaluate(ctx => window.schedulerRail("openAction", "add", ctx), stale);
  assert.equal(await page.locator("dialog[open]").count(), 0);
}

/** The slide between list and detail plays only where one of them shows at a time.
 * @param {import("./browser-helpers.mjs").Demo} demo */
export async function checkDuoSlides(demo) {
  const page = await openRail(demo);
  for (const [width, expectSlide] of /** @type {const} */ ([[800, false], [382, true]])) {
    await page.setViewportSize({ width, height: 585 });
    const slides = await page.evaluate(async () => {
      if (!document.startViewTransition) return null;
      document.documentElement.dataset.nav = "forward";
      try {
        const vt = document.startViewTransition(() => {});
        await vt.ready;
        const name = getComputedStyle(document.documentElement, "::view-transition-new(root)").animationName;
        vt.skipTransition();
        await vt.finished.catch(() => {});
        return name;
      } finally {
        delete document.documentElement.dataset.nav;
      }
    });
    if (slides !== null) assert.equal(slides.includes("slide-in"), expectSlide, `Duo ${width}px slide transition should be ${expectSlide} (got ${slides})`);
  }
}

/** Pulling the top of a pane down reads once and shows it is refreshing until the last answer is in, at every size.
 * @param {import("./browser-helpers.mjs").Demo} demo */
export async function checkDuoRefresh(demo) {
  const { engine, origin, out, sizes } = demo;
  const page = await openRail(demo, "/?q=API");
  const row = page.locator("#schedule-list a").first();
  const href = required(await row.getAttribute("href"));
  await row.click();
  await page.waitForFunction(() => window.railState.back);
  const pulls = /** @type {string[]} */ ([]);
  /** @param {import("playwright-core").Request} request */
  const record = request => {
    if (["/api/schedules", "/api/events"].includes(new URL(request.url()).pathname) || request.method() !== "GET") {
      pulls.push(request.method() + " " + new URL(request.url()).pathname);
    }
  };
  page.on("request", record);
  assert.equal(await drag(page, "#detail", 120), false, "sideways movement");
  assert.equal(await drag(page, "#detail", 0, 5), false, "tap");
  for (const [width, height] of sizes) {
    await page.setViewportSize({ width, height });
    await page.locator(".detail-title h2").first().waitFor();
    assert.equal(new URL(page.url()).searchParams.get("schedule"), new URL(href, origin).searchParams.get("schedule"));
    assert.equal(await page.locator(".side").isVisible(), false);
    assert.equal(await page.locator(".list-pane").isVisible(), width >= 701);
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await page.waitForFunction(() => document.getAnimations().every(a => a.effect?.getComputedTiming().iterations === Infinity));
    if (width === 382 || width === 951) {
      const before = page.url();
      const pane = width === 382 ? "#detail" : ".list-pane";
      await page.locator(pane).evaluate(node => node.scrollTop = 0);
      // Either detail request can be the last to finish. The spinner must cover both.
      const [slow, fast] = width === 382 ? ["occurrences", "cron-preview"] : ["cron-preview", "occurrences"];
      const path = "**/api/" + slow + "?*";
      const held = await holdRoute(page, path);
      try {
        const answered = page.waitForResponse("**/api/" + fast + "?*");
        assert.equal(await drag(page, pane), true);
        const [, response] = await Promise.all([held.route, answered]);
        await response.finished();
        assert.equal(await page.evaluate(() => window.refreshing), true, "still refreshing while waiting for " + slow);
      } finally {
        await held.release();
      }
      await page.waitForFunction(() => window.refreshing === false);
      assert.deepEqual(pulls.splice(0), ["GET /api/schedules"], "one current read, no writes or new stream");
      assert.equal(page.url(), before);
      assert.equal(await page.locator(".filter-chips .chip").count(), 1);
    }
    await page.screenshot({ path: `${out}/${engine}-duo-${width}.png` });
  }
}

/** The rail's Back closes what is open over the page, an editor or a context menu, before it leaves the page.
 * @param {import("./browser-helpers.mjs").Demo} demo */
export async function checkDuoPanels(demo) {
  const page = await openRail(demo, "/?q=API");
  const row = page.locator("#schedule-list a").first();
  await row.click();
  await page.waitForFunction(() => window.railState.back);
  await command(page, "back", "");
  await page.waitForFunction(() => !new URL(location.href).searchParams.has("schedule") && window.railState.back === false);
  await row.waitFor();
  assert.equal(await page.locator(".filter-chips .chip").count(), 1);
  await command(page, "openAction", "add");
  await page.locator("#editor[open]").waitFor();
  await page.waitForFunction(() => window.railState.modal);
  assert.equal(await page.evaluate(() => window.railState.backLabel), "Close");
  await command(page, "back", "");
  await page.locator("#editor").waitFor({ state: "hidden" });
  // Context menu counts as an active panel in Duo on both displays: Back closes it, rail tools step aside, and pull-to-refresh does not start.
  for (const [width, height] of /** @type {[number, number][]} */ ([[382, 580], [951, 585]])) {
    await page.setViewportSize({ width, height });
    await page.waitForFunction(([w, h]) => window.innerWidth === w && window.innerHeight === h, [width, height]);
    if (width >= 701) await page.locator("#detail h2").first().waitFor();
    await row.waitFor();
    const beforeUrl = page.url();
    await row.evaluate((el) => {
      const rect = el.getBoundingClientRect();
      el.dispatchEvent(new MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        button: 2,
        clientX: Math.round(rect.left + 24),
        clientY: Math.round(rect.top + rect.height / 2),
      }));
    });
    const openMenu = page.locator('[role="menu"]:popover-open');
    await openMenu.waitFor();
    await page.waitForFunction(() => window.railState?.modal === true && window.railState?.back === true && window.railState?.backLabel === "Close" && window.railState?.actions.length === 0);
    assert.equal(await drag(page, ".list-pane"), false, `Duo ${width}px: pull-to-refresh must not start while context menu is open`);
    if (width === 382) {
      await page.waitForFunction(() => document.getAnimations().every(a => a.effect?.getComputedTiming().iterations === Infinity));
      const sheet = await openMenu.boundingBox();
      assert(sheet && Math.round(sheet.x) === 0 && Math.round(sheet.width) === 382 && Math.abs(sheet.y + sheet.height - height) <= 1,
        `Duo 382px: sheet rests on bottom edge without browser tab bar offset (${JSON.stringify(sheet)})`);
    }
    await command(page, "back", "");
    await openMenu.waitFor({ state: "hidden" });
    await page.waitForFunction(() => window.railState?.modal === false && window.railState?.actions.length > 0);
    assert.equal(page.url(), beforeUrl, `Duo ${width}px: Back closes the context menu and does nothing else`);
  }
}

/** A run's action bar shows only while it has something to offer, so a failed read brings Retry and its success takes it away.
 * @param {import("./browser-helpers.mjs").Demo} demo */
export async function checkDuoRunRetry(demo) {
  const { h } = demo;
  const page = await openRail(demo);
  const staleRun = h.fake.addRun({
    repository: "example-org/api",
    workflow: "ci.yml",
    event: "push",
    ref: "main",
    status: "completed",
    conclusion: "success",
    createdAt: h.now() - 31 * 24 * 60 * 60 * 1000,
  });
  await command(page, "navigate", "/runs");
  await page.locator(`#run-list a[href*="run=${staleRun.id}"]`).click();
  await page.waitForFunction(() => window.railState.actions.some(a => a.path === "github"));
  assert.equal(await page.evaluate(() => window.railState.backLabel), "Back to runs");
  assert.equal(await page.locator(".detail-bar").isVisible(), false, "single-pane Duo Runs hides empty .detail-bar");
  await page.route("**/api/runs/*?*", route => route.fulfill({ status: 503, json: { error: "Run details unavailable" } }), { times: 1 });
  await page.evaluate(() => window.schedulerDuo.pull?.());
  await page.locator('.detail-bar button[aria-label="Retry run details"]').waitFor();
  assert.equal(await page.locator(".detail-bar").isVisible(), true, "single-pane Duo Runs shows .detail-bar when Retry appears");
  await page.locator('.detail-bar button[aria-label="Retry run details"]').click();
  await page.locator('.detail-bar button[aria-label="Retry run details"]').waitFor({ state: "detached" });
  assert.equal(await page.locator(".detail-bar").isVisible(), false, "single-pane Duo Runs hides .detail-bar again after retry succeeds");
}

/** The rail opens a run on GitHub, and each of its tabs comes back to where it was left.
 * @param {import("./browser-helpers.mjs").Demo} demo */
export async function checkDuoTabs(demo) {
  const page = await openRail(demo, "/?q=API");
  await command(page, "navigate", "/runs");
  await page.locator("#run-list a").first().click();
  await page.waitForFunction(() => window.railState.actions.some(a => a.path === "github"));
  const runLocation = page.url();
  const destination = await page.locator(".detail-bar [data-rail-tool=github]").getAttribute("href");
  assert.equal(await page.evaluate(() => window.railState.backLabel), "Back to runs");
  assert.equal(await page.evaluate(() => window.railState.actions.find(a => a.path === "github")?.url), destination);
  assert.equal(await page.locator(".detail-bar").isVisible(), true, "single-pane Duo Runs keeps .detail-bar visible for run actions");
  await page.evaluate(() => document.addEventListener("click", e => { e.preventDefault(); if (e.target instanceof Element) window.railOpened = e.target.closest("a")?.href; }, { once: true }));
  await command(page, "openAction", "github");
  assert.equal(await page.evaluate(() => window.railOpened), destination);
  await command(page, "navigate", "/");
  await page.waitForFunction(() => window.railState?.tab === "/" && window.railState.actions.some(a => a.path === "filter" && a.badge === 1));
  assert.equal(await page.locator(".filter-chips .chip").count(), 1);
  await command(page, "navigate", "/runs");
  await page.waitForURL(runLocation);
  await page.locator(".detail-title h2").first().waitFor();
}

/** The bridge brings back a detail and the list behind it, scrolled as they were, without session storage.
 * @param {import("./browser-helpers.mjs").Demo} demo */
export async function checkDuoPosition(demo) {
  const { origin } = demo;
  const page = await openRail(demo, "/runs");
  await page.locator("#run-list a").first().click();
  await page.waitForFunction(() => window.railState.back);
  const runLocation = page.url();
  // The installed bridge can restore an active detail independently of pagehide or session storage.
  await page.setViewportSize({ width: 382, height: 368 });
  await page.locator("#detail .job").first().waitFor();
  await page.locator("#detail").evaluate(el => el.scrollTop = 80);
  await page.waitForFunction(() => window.railPosition?.detail === 80);
  assert.equal(await drag(page, "#detail"), false, "a scrolled detail keeps the gesture");
  const position = await page.evaluate(() => window.railPosition);
  assert.equal(origin + position.url, runLocation);
  await page.goto("about:blank");
  await page.goto(runLocation);
  await page.locator("#detail .job").first().waitFor();
  await page.evaluate(saved => {
    const detail = document.querySelector("#detail");
    if (!detail || !window.schedulerDuo.activate) throw new Error("Missing detail or recovery bridge");
    detail.scrollTop = 0;
    window.schedulerDuo.activate(2, { ...saved, scroll: 72 });
  }, position);
  await page.waitForFunction(() => document.querySelector("#detail")?.scrollTop === 80);
  assert.equal(page.url(), runLocation);
  await command(page, "back", "");
  await page.locator(".list-pane").waitFor();
  assert.equal(await page.locator(".list-pane").evaluate(el => el.scrollTop), 72, "Back restores the hidden list after recovery");
}

/** A saved offset past the end of shorter content is dropped once restored, so a later change does not pull the pane back.
 * @param {import("./browser-helpers.mjs").Demo} demo */
export async function checkDuoClampedPosition(demo) {
  const page = await openRail(demo, "/runs");
  await page.setViewportSize({ width: 382, height: 368 });
  await page.locator("#run-list a").first().waitFor();
  // Clamped scroll restoration waits out skeletons, then clears pending offsets on shortened content so later mutations do not yank scroll back.
  const clampedList = await page.evaluate(async () => {
    const list = document.querySelector(".list-pane");
    const ul = document.querySelector("#run-list");
    if (!list || !ul || !window.schedulerDuo.activate) throw new Error("Missing list pane or bridge");
    const skeleton = document.createElement("li");
    skeleton.className = "skeleton";
    ul.append(skeleton);
    list.scrollTop = 0;
    window.schedulerDuo.activate(3, { url: location.pathname + location.search, scroll: 99999, detail: 0 });
    await Promise.resolve();
    const savedWhileSkeleton = window.railPosition?.scroll;
    skeleton.remove();
    await Promise.resolve();
    await new Promise(requestAnimationFrame);
    const maxScroll = Math.max(0, list.scrollHeight - list.clientHeight);
    const afterRestore = list.scrollTop;
    const savedAfterRestore = window.railPosition?.scroll;
    list.scrollTop = 0;
    const tick = document.createElement("span");
    tick.textContent = "1s";
    list.append(tick);
    await Promise.resolve();
    await new Promise(requestAnimationFrame);
    tick.remove();
    return { savedWhileSkeleton, maxScroll, afterRestore, savedAfterRestore, afterMutation: list.scrollTop };
  });
  assert.equal(clampedList.savedWhileSkeleton, 99999, "clamped scroll stays pending while a skeleton placeholder is still loading");
  assert(clampedList.afterRestore >= clampedList.maxScroll - 1, `expected clamped list scroll near ${clampedList.maxScroll}, got ${clampedList.afterRestore}`);
  assert.equal(clampedList.afterMutation, 0, "clamped list scroll does not yank back on subsequent DOM mutations");
  assert(clampedList.savedAfterRestore !== 99999, `saved position must not retain stale unclamped list offset (${clampedList.savedAfterRestore})`);
  await page.locator("#run-list a").first().click();
  await page.locator("#detail .job").first().waitFor();
  await page.evaluate(() => {
    const detail = document.querySelector("#detail");
    if (!detail || !window.schedulerDuo.activate) throw new Error("Missing detail pane or bridge");
    detail.scrollTop = 0;
    window.schedulerDuo.activate(4, { url: location.pathname + location.search, scroll: 0, detail: 99999 });
  });
  const clampedDetail = await page.evaluate(async () => {
    const detail = document.querySelector("#detail");
    if (!detail) throw new Error("Missing detail pane");
    const maxScroll = Math.max(0, detail.scrollHeight - detail.clientHeight);
    const afterRestore = detail.scrollTop;
    const savedAfterRestore = window.railPosition?.detail;
    detail.scrollTop = 0;
    const tick = document.createElement("span");
    tick.textContent = "1s";
    detail.append(tick);
    await Promise.resolve();
    await new Promise(requestAnimationFrame);
    tick.remove();
    return { maxScroll, afterRestore, savedAfterRestore, afterMutation: detail.scrollTop };
  });
  assert(clampedDetail.afterRestore >= clampedDetail.maxScroll - 1, `expected clamped detail scroll near ${clampedDetail.maxScroll}, got ${clampedDetail.afterRestore}`);
  assert.equal(clampedDetail.afterMutation, 0, "clamped detail scroll does not yank back on subsequent DOM mutations");
  assert(clampedDetail.savedAfterRestore !== 99999, `saved position must not retain stale unclamped detail offset (${clampedDetail.savedAfterRestore})`);
}

/** Feature Flags stays under Releases in the rail, and its filters work from the rail's sheet.
 * @param {import("./browser-helpers.mjs").Demo} demo */
export async function checkDuoFlags(demo) {
  const page = await openRail(demo);
  await command(page, "navigate", "/releases");
  await page.locator('.subnav a[href="/feature-flags"]').click();
  await page.waitForFunction(() => location.pathname === "/feature-flags" && window.railState?.tab === "/releases");
  await command(page, "openAction", "filter");
  await page.waitForFunction(() => window.railState.filters?.fields.some(f => f.key === "state"));
  await page.evaluate(() => window.schedulerRail("setFilter", "state", window.railState.filters?.id ?? "", "internal", 1));
  await page.locator("#flag-list a", { hasText: "mobile" }).waitFor();
  assert.equal(new URL(page.url()).searchParams.get("state"), "internal");
  assert.equal(await page.locator("#flag-list a").count(), 1);
}

/** The Settings pages share a rail tab that remembers which was open, until a visit to the sign-in page.
 * @param {import("./browser-helpers.mjs").Demo} demo */
export async function checkDuoSettings(demo) {
  const { origin } = demo;
  const page = await openRail(demo);
  // Settings subpages are derived from PAGES via data-settings-root, including Connections.
  await command(page, "navigate", "/tokens");
  await page.waitForFunction(() => location.pathname === "/tokens" && document.documentElement.dataset.duo === "1");
  await page.setViewportSize({ width: 951, height: 585 });
  const subnavStyle = await page.evaluate(() => {
    const session = document.querySelector(".subnav-session");
    const link = document.querySelector(".subnav-session a");
    const tab = document.querySelector('.subnav a[aria-current="page"]');
    if (!session || !link || !tab) return null;
    const s = getComputedStyle(session);
    const a = getComputedStyle(link);
    const t = getComputedStyle(tab);
    return {
      display: s.display,
      paddingLeft: a.paddingLeft,
      paddingRight: a.paddingRight,
      fontWeight: a.fontWeight,
      fontSize: parseFloat(a.fontSize),
      tabFontSize: parseFloat(t.fontSize),
      color: a.color,
      sessionColor: s.color,
    };
  });
  assert.ok(subnavStyle, "unfolded Duo Settings renders .subnav-session");
  assert.equal(subnavStyle.display, "flex");
  assert.equal(subnavStyle.paddingLeft, "0px", "unfolded Duo .subnav-session a has no tab padding");
  assert.equal(subnavStyle.paddingRight, "0px", "unfolded Duo .subnav-session a has no tab padding");
  assert.equal(subnavStyle.fontWeight, "400", "unfolded Duo .subnav-session a uses regular weight");
  assert(subnavStyle.fontSize < subnavStyle.tabFontSize, "unfolded Duo .subnav-session uses smaller muted typography");
  assert.equal(subnavStyle.color, subnavStyle.sessionColor, "unfolded Duo .subnav-session a inherits muted color");
  await page.setViewportSize({ width: 382, height: 580 });
  await page.locator('.subnav a[href="/connections"]').click();
  await page.waitForFunction(() => location.pathname === "/connections" && window.railState?.tab === "/tokens");
  await command(page, "navigate", "/runs");
  await page.waitForFunction(() => location.pathname === "/runs");
  await command(page, "navigate", "/tokens");
  await page.waitForFunction(() => location.pathname === "/connections" && window.railState?.tab === "/tokens");
  // A login visit clears Duo sessionStorage keys through reveal.js reusing REVEAL_KEYS.
  await page.evaluate(() => sessionStorage.setItem("scheduler.duo.related", "/runs"));
  await page.goto(origin + "/login");
  await page.waitForFunction(() => sessionStorage.getItem("scheduler.duo.tabs") === null && sessionStorage.getItem("scheduler.duo.related") === null);
}

/** The shipped 1.8 rail and a wrapper it does not recognize both keep the page's own filters in reach.
 * @param {import("./browser-helpers.mjs").Demo} demo */
export async function checkDuoOldRails({ context, origin }) {
  for (const version of [1, 0]) {
    const fallback = await context.newPage();
    try {
      await fallback.addInitScript(v => {
        window.schedulerDuo = { version: v, publish(state) { window.oldRail = state; } };
      }, version);
      await fallback.goto(origin);
      if (version === 1) {
        await fallback.waitForFunction(() => window.oldRail?.actions.some(a => a.path === "filter"));
        await fallback.evaluate(() => window.schedulerRail("openAction", "filter", window.oldRail.context));
      } else {
        await fallback.getByRole("button", { name: "Filter schedules" }).click();
        assert(await fallback.locator(".side nav").isVisible());
      }
      await fallback.locator(".popover-panel:popover-open input[type=search]").waitFor();
    } finally { await fallback.close(); }
  }
}

/** The rail's review count covers every schedule, also those a filter hides.
 * @param {import("./browser-helpers.mjs").Demo} demo */
export async function checkDuoReviewCount(demo) {
  const { origin, h } = demo;
  const page = await openRail(demo);
  // The filtered history can hide the new attempt. Its review count still covers all schedules.
  const connected = waitForEvents(page);
  await page.goto(origin + "/history?outcome=ok");
  await connected;
  /** @param {number} count */
  const reviewCount = async count => {
    await page.waitForFunction(n => window.railState?.tabs.find(t => t.path === "/history")?.badge === n, count);
    await page.locator(".page-head .waiting", { hasText: `${count} to review` }).waitFor();
    assert.equal(await page.locator(".nav-count").getAttribute("title"), `${count} waiting for review`);
    assert.equal(await page.locator(".nav-count .sr-only").textContent(), " waiting for review");
    assert.equal(new URL(page.url()).searchParams.get("outcome"), "ok");
  };
  const temporary = await h.createSchedule({ name: "Review badge" });
  try {
    await reviewCount(1);
    h.fake.faults.dispatch.push({ kind: "status", status: 500 });
    const result = await h.call("POST", `/api/schedules/${temporary.id}/trigger`);
    await reviewCount(2);
    await h.call("POST", `/api/attempts/${result.body.occurrence.latestAttempt.id}/resolve`, { outcome: "not_dispatched" });
    await reviewCount(1);
  } finally {
    await h.call("DELETE", `/api/schedules/${temporary.id}`);
  }
}

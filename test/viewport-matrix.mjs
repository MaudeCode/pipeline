// What depends on the size of the window. Each case loads a state once and resizes it through every size, so a size
// costs a resize and not another visit. What a page says at any size belongs to a Bun test or to a case at one size.
import assert from "node:assert/strict";
import { atEverySize, box, required, setViewport } from "./browser-helpers.mjs";

/** @typedef {import("./browser-helpers.mjs").Demo} Demo */

/** Too narrow or too short for a sidebar, the pages are a tab bar at the bottom edge. @param {number} width @param {number} height */
const isTabBar = (width, height) => width <= 640 || height <= 480;

/** Load what comes next at the first and narrowest size, where a list stands alone. @param {Demo} demo */
function startNarrow({ page, sizes }) {
  const [width, height] = required(sizes[0]);
  return page.setViewportSize({ width, height });
}

/** Nothing on the page is still loading. @param {import("playwright-core").Page} page */
const loaded = page => page.waitForFunction(() => !document.querySelector("main .skeleton, main .bone"));

/** The element holds its content without scrolling sideways. @param {import("playwright-core").Locator} locator @param {string} message */
const fitsAcross = async (locator, message) => assert(await locator.evaluate(el => el.scrollWidth <= el.clientWidth), message);

/** Text someone types into is at least 16 px, or a phone zooms in on it. @param {import("playwright-core").Locator} locator @param {string} message */
const typesAtFullSize = async (locator, message) =>
  assert(await locator.evaluateAll(inputs => inputs.length > 0 && inputs.every(el => parseFloat(getComputedStyle(el).fontSize) >= 16)), message);

/** At least as tall as a finger needs. @param {import("playwright-core").Locator} locator @param {string} message */
const tappable = async (locator, message) => assert((await box(locator)).height >= 44, `${message} must be at least 44 px tall`);

/** The window is a fixed frame: its panes scroll, the navigation stays and nothing runs off the screen.
 * @param {import("playwright-core").Page} page @param {number} tabs How many pages the navigation lists. @param {number} width @param {number} height @param {string} at */
async function checkFrame(page, tabs, width, height, at) {
  const frame = await page.evaluate(() => {
    const side = document.querySelector(".side");
    const nav = document.querySelector(".side nav");
    if (!side || !nav) throw new Error("Missing page navigation");
    const shown = (/** @type {string} */ selector) => [...document.querySelectorAll(selector)].filter(el => el.checkVisibility());
    const bar = () => { const { x, y, width, height } = side.getBoundingClientRect(); return { x, y, width, height }; };
    const before = bar();
    // Scrolled to the end, the navigation is where it was and the last thing on the page is clear of it.
    const panes = shown("main, .list-pane, .detail-pane");
    for (const pane of panes) pane.scrollTo(0, pane.scrollHeight);
    const end = Math.max(...panes.flatMap(pane => [...pane.children]).filter(el => el.checkVisibility()).map(el => el.getBoundingClientRect().bottom));
    const after = bar();
    for (const pane of panes) pane.scrollTo(0, 0);
    const labels = shown(".side nav a > span");
    return {
      before, after, end,
      current: shown('nav [aria-current="page"] > span').length,
      control: required(document.querySelector("nav a")).getBoundingClientRect().height,
      icon: required(document.querySelector(".side nav a svg")).getBoundingClientRect().width,
      labels: labels.length,
      cut: labels.filter(l => l.scrollWidth > l.clientWidth).length,
      navFits: nav.scrollWidth <= nav.clientWidth,
      sideFits: side.scrollWidth <= side.clientWidth && side.scrollHeight <= side.clientHeight,
      across: document.documentElement.scrollWidth <= innerWidth,
      down: document.documentElement.scrollHeight <= innerHeight,
      brand: shown(".side .brand").length,
      avatar: shown(".session .avatar").length,
      who: shown(".session .who").length,
    };
    /** @template T @param {T | null} value @returns {T} */
    function required(value) {
      if (value === null) throw new Error("Missing navigation link");
      return value;
    }
  });
  const bar = frame.before;
  assert.equal(frame.current, 1, `${at}: current page must have a visible label`);
  assert(frame.down, `${at}: the page scrolls; its panes should`);
  assert(frame.across, `${at}: horizontal overflow`);
  assert(frame.sideFits, `${at}: the navigation holds more than fits it`);
  assert(frame.navFits, `${at}: navigation overflows its bar`);
  assert.deepEqual(frame.after, bar, `${at}: scrolling moved the navigation`);
  // Everything else, a foldable's inner display included, has the sidebar.
  if (isTabBar(width, height)) {
    assert(frame.end <= bar.y + 1, `${at}: the end of the page is under the tab bar (${frame.end} past ${bar.y})`);
    assert(bar.height <= frame.control + 20, `${at}: enlarged navigation bar`);
    assert(Math.abs(bar.y + bar.height - height) <= 1, `${at}: the tab bar sits at the bottom edge (${bar.y + bar.height} of ${height})`);
    assert.equal(frame.labels, tabs, `${at}: every tab is labelled`);
    assert.equal(frame.cut, 0, `${at}: a tab's label is cut short`);
    assert.equal(frame.icon, 24, `${at}: tab icons are 24 px`);
  } else {
    // No wider than a foldable's inner display it starts as a rail: the brand, each page under its icon, and who is signed in as a picture.
    const rail = width <= 1100;
    assert.deepEqual(bar, { x: 0, y: 0, width: rail ? 64 : 224, height }, `${at}: the sidebar fills the left edge, ${rail ? "as a rail" : "open"}`);
    assert(frame.brand && (rail ? frame.avatar : frame.who), `${at}: the sidebar shows the brand and who is signed in`);
  }
}

/** The rows of the run list keep their two lines and their names, whatever the branch is called. @param {Demo} demo @param {string} at */
async function checkRunRows({ page }, at) {
  const rows = await page.locator("#run-list a").evaluateAll(all => all.filter(a => a.checkVisibility()).map(a => ({
    squeezed: (a.querySelector(".name")?.getBoundingClientRect().width ?? 0) < 60 || a.scrollWidth > a.clientWidth,
    height: Math.round(a.getBoundingClientRect().height),
  })));
  assert(rows.length > 0 && !rows.some(r => r.squeezed), `${at}: every run's name has room`);
  assert.equal(new Set(rows.map(r => r.height)).size, 1, `${at}: a run's row grew past its two lines (${rows.map(r => r.height)})`);
}

/** @param {Demo} demo @param {string} at */
async function checkTimelineRows({ page }, at) {
  await tappable(page.locator(".page-head .waiting"), `${at}: review badge button`);
  await tappable(page.locator("#history .timeline .who .sub").first(), `${at}: timeline reason target`);
  // A dispatch is two lines, its reason cut short; only one waiting for review is taller, by its actions on a phone.
  const tall = await page.locator("#history .timeline li").evaluateAll(rows => rows.filter(li => li.getBoundingClientRect().height > 84 && !li.querySelector(".row-action-group button")).length);
  assert.equal(tall, 0, `${at}: a dispatch's row is taller than two lines`);
}

/** The URL and secret to give GitHub are whole on the narrowest screen. @param {Demo} demo @param {string} at @param {boolean} tabBar */
async function checkWebhookFields({ page }, at, tabBar) {
  assert(await page.locator("#w-facts .copy-field").evaluateAll(fields => fields.length === 2 && fields.every(f => f.getBoundingClientRect().right <= innerWidth)), `${at}: a copy field runs off the screen`);
  await typesAtFullSize(page.locator("#w-facts .copy-field input"), `${at}: copy-field mono inputs must be at least 16 px on touch`);
  const [subnav, body] = [await box(page.locator(".page > .subnav")), await box(page.locator(".page"))];
  assert(Math.abs(subnav.x - body.x) <= 1 && Math.abs(subnav.x + subnav.width - (body.x + body.width)) <= 1, `${at}: .page > .subnav must align edge-to-edge with .page`);
  if (tabBar) await tappable(page.locator(".subnav-session a"), `${at}: .subnav-session a`);
}

/** Every page in the navigation, and every page under a section's tabs, so a new page is covered the day it is added.
 * @param {Demo} demo */
export async function checkPageSizes(demo) {
  const { engine, origin, context, page } = demo;
  const cdp = engine === "chromium" ? await context.newCDPSession(page) : null;
  await startNarrow(demo);
  /** @param {string} selector */
  const links = async selector => (await page.locator(selector).evaluateAll(nodes => nodes.map(a => a.getAttribute("href")))).map(required);
  await page.goto(origin + "/");
  await page.locator(".side nav a").first().waitFor();
  const paths = await links(".side nav a");
  const tabs = paths.length;
  assert(tabs >= 5, "The navigation lists the pages");
  for (const path of paths) {
    await startNarrow(demo);
    await page.goto(origin + path);
    for (const sub of await links(".subnav > a")) if (!paths.includes(sub)) paths.push(sub);
    await loaded(page);
    await atEverySize(demo, path.slice(1) || "schedules", async (width, height, at) => {
      await loaded(page); // A window that grew wide opens the first row.
      await checkFrame(page, tabs, width, height, at);
      const tabBar = isTabBar(width, height);
      if (path === "/runs") await checkRunRows(demo, at);
      if (path === "/history") await checkTimelineRows(demo, at);
      if (path === "/webhook") await checkWebhookFields(demo, at, tabBar);
      if (cdp && tabBar && path === "/") {
        // The browser owns the safe content viewport. Raw insets must not pad it a second time.
        const bar = await box(page.locator(".side"));
        await cdp.send("Emulation.setSafeAreaInsetsOverride", { insets: { top: 80, right: 84, bottom: 34, left: 0 } });
        assert.deepEqual(await box(page.locator(".side")), bar, `${at}: reported insets moved or enlarged navigation`);
        await cdp.send("Emulation.setSafeAreaInsetsOverride", { insets: { top: 0, right: 0, bottom: 0, left: 0 } });
      }
    });
    await page.locator("[data-context-menu]:visible").first().click({ button: "right", position: { x: 16, y: 16 } });
    assert(await page.locator('[role="menu"]:popover-open [role="menuitem"]').count(), `${engine} ${path}: page in PAGES offers no context menu`);
    await page.mouse.move(0, 0); // Nothing on the next page is under the pointer.
  }
}

/** The filter panels, a run with its log, and the flags of a repository. @param {Demo} demo */
export async function checkListSizes(demo) {
  const { origin, page } = demo;
  /** Open over the list, the panel stays on screen and clear of the tab bar at every size. @param {string} name @param {number} width @param {number} height @param {string} at */
  const panelFits = async (name, width, height, at) => {
    const panel = await box(page.locator(`#${name}-filters`));
    const limit = isTabBar(width, height) ? (await box(page.locator(".side"))).y : height;
    assert(panel.x >= 0 && panel.x + panel.width <= width, `${at}: the filter panel is on screen`);
    assert(panel.y >= 0 && panel.y + panel.height <= limit + 1, `${at}: the filter panel must clear viewport and tab bar (${panel.y + panel.height} > ${limit})`);
    await page.locator(`#${name}-q`).scrollIntoViewIfNeeded();
    const search = await box(page.locator(`#${name}-q`));
    assert(search.y >= panel.y - 1 && search.y + search.height <= panel.y + panel.height + 1, `${at}: the search box must be reachable inside the panel without clipping`);
  };

  await startNarrow(demo);
  await page.goto(origin + "/runs?repository=example-org/api");
  await page.locator("#run-list a", { hasText: "CI on main" }).first().waitFor();
  const listTop = (await box(page.locator("#run-list"))).y;
  await page.locator("#run-filter-button").click();
  await page.locator("#run-filters:popover-open").waitFor();
  assert.equal((await box(page.locator("#run-list"))).y, listTop, "opening the filters moves nothing");
  await atEverySize(demo, "run-filters", async (width, height, at) => {
    await tappable(page.locator(".filter-chips .chip", { hasText: "api" }), `${at}: removable filter chip`);
    await panelFits("run", width, height, at);
  });
  await page.keyboard.press("Escape");

  await page.locator("#run-list a", { hasText: "CI on main" }).first().click();
  await page.locator("#detail .job", { hasText: "lint" }).locator("summary strong").click();
  await page.locator("#detail .job", { hasText: "build" }).getByRole("button", { name: "Show log" }).click();
  await page.locator("pre.log").waitFor();
  await page.locator("pre.log").evaluate(() => document.querySelector(".detail-pane")?.scrollTo(0, 0));
  await atEverySize(demo, "run-detail", (_, __, at) => fitsAcross(page.locator("#detail"), `${at}: run detail overflows`));

  await startNarrow(demo);
  await page.goto(origin + "/history?outcome=attention");
  await page.locator("#history .timeline li:not(.skeleton)").first().waitFor();
  await atEverySize(demo, "history-filtered");
  await page.locator("#history-filter-button").click();
  await page.locator("#history-filters:popover-open").waitFor();
  await atEverySize(demo, null, (width, height, at) => panelFits("history", width, height, `${at} history`));

  await page.goto(origin + "/feature-flags?repository=example-org/mobile");
  await page.locator("#detail h2", { hasText: "mobile" }).waitFor();
  await atEverySize(demo, "flags-repository", (_, __, at) => fitsAcross(page.locator("#detail"), `${at}: flags overflow`));
  await page.locator("#detail .flag-rows a", { hasText: "Cloud sync" }).click();
  await page.locator("#detail", { hasText: "Owner review before the next beta" }).getByRole("radiogroup", { name: "Ships in", exact: true }).waitFor();
  await atEverySize(demo, "held", (_, __, at) => fitsAcross(page.locator("#detail"), `${at}: hold detail overflows`));
}

/** What a repository's release view holds in each state, and its dialogs. @param {Demo} demo */
export async function checkReleaseSizes(demo) {
  const { origin, page } = demo;
  const pane = page.locator(".detail-pane");
  /** @param {string} state @param {string} what */
  const shows = (state, what) => atEverySize(demo, state, (_, __, at) => fitsAcross(pane, `${at}: ${what} overflows`));
  /** A dialog is whole at every size. @param {string} state @param {string} selector */
  const asks = (state, selector) => atEverySize(demo, state, async (width, height, at) => {
    const dialog = await box(page.locator(selector));
    assert(dialog.x >= 0 && dialog.x + dialog.width <= width && dialog.y >= 0 && dialog.y + dialog.height <= height, `${at}: ${selector} off screen`);
  });
  /** @param {string} repository */
  const open = async repository => {
    await page.goto(`${origin}/releases?repository=${repository}`);
    await page.locator("#d-runs a").first().waitFor();
    await loaded(page);
  };
  const deployment = page.locator("#d-deployment");

  await startNarrow(demo);
  await open("example-org/api");
  await page.locator("#f-tag").fill("v1.5.0-rc.1");
  await pane.evaluate(el => el.scrollTo(0, 0));
  await atEverySize(demo, "release-detail", async (width, _, at) => {
    await fitsAcross(pane, `${at}: release detail overflows`);
    await typesAtFullSize(page.locator("#f-tag"), `${at}: #f-tag must be at least 16 px on touch`);
    const cut = await box(page.locator("#cut-button"));
    assert(cut.x + cut.width <= width, `${at}: cut button off screen`);
  });

  await open("acme-labs/cli");
  await shows("release-retry", "retry");
  await page.getByRole("button", { name: "Submit v0.4.0 for review", exact: true }).click();
  await page.locator("#ask h2", { hasText: "Submit v0.4.0 for Beta App Review?" }).waitFor();
  await asks("submission", "#ask");
  await page.locator("#ask .actions button", { hasText: "Cancel" }).click();
  await page.getByRole("button", { name: "Publish new build", exact: true }).click();
  await page.locator("#ask h2", { hasText: "Publish another build of v0.4.0?" }).waitFor();
  await asks("rebuild", "#ask");
  await page.locator("#ask .actions button", { hasText: "Cancel" }).click();

  for (const repository of ["acme-labs/cli", "acme-labs/site", "example-org/web"]) {
    if (repository !== "acme-labs/cli") await open(repository);
    await atEverySize(demo, `deployment-${repository.split("/")[1]}`, async (_, __, at) => {
      await fitsAcross(pane, `${at}: the deployment section overflows its pane`);
      await deployment.scrollIntoViewIfNeeded();
    });
  }

  await open("example-org/mobile");
  await shows("release-patch-on", "the automatic patch");
  await page.locator('#d-head button[aria-label="Automatic patch after 80 days"]').click();
  await page.locator("#patcher[open]").waitFor();
  await asks("release-patch", "#patcher");
  await page.keyboard.press("Escape");
  // A filter inside the scrolling detail can sit at the very bottom of the short landscape viewport.
  const buildFilter = page.locator("#build-filter-button");
  const panel = page.locator("#build-filters");
  await atEverySize(demo, null, async (_, height, at) => {
    await panel.evaluate(el => el.style.removeProperty("top")); // Opening gives it its place again.
    await buildFilter.evaluate(button => button.scrollIntoView({ block: "end" }));
    await buildFilter.click();
    await page.waitForFunction(() => document.getElementById("build-filters")?.style.top);
    await demo.atRest();
    const bounds = await box(panel);
    assert(bounds.y >= 0 && bounds.y + bounds.height <= height, `${at}: build filters outside viewport`);
    await page.keyboard.press("Escape");
  });
  await page.goto(`${origin}/releases?repository=example-org/mobile&build=apple-mobile-43`);
  await page.locator("#d-build").getByText("Offline reading improvements", { exact: true }).waitFor();
  await shows("archive", "build detail");
}

/** The App's events as GitHub gives them, and the editors of a schedule and a token. @param {Demo} demo */
export async function checkFormSizes(demo) {
  const { engine, out, origin, page, h } = demo;
  await startNarrow(demo);
  const events = page.locator("#w-events");
  const all = h.fake.appEvents;
  /** @param {string} state @param {string} text @param {number[]} counts Events on, events missing, and links to where the App turns them on. */
  const show = async (state, text, counts) => {
    await page.goto(origin + "/webhook");
    await events.getByText(text).first().waitFor();
    assert.deepEqual([await events.locator(".tone-ok").count(), await events.locator(".tone-warn").count(), await events.getByRole("link", { name: "Turn on in the App's settings" }).count()], counts, `${engine}: the events when ${state}`);
    await atEverySize(demo, `webhook-${state}`, async (_, __, at) => {
      assert(await events.locator("li").evaluateAll(rows => rows.length === 5 && rows.every(r => r.getBoundingClientRect().right <= innerWidth)), `${at}: the events run off the screen`);
      await events.scrollIntoViewIfNeeded();
    });
  };
  try {
    await show("missing", "New commits and version tags can show late", [2, 3, 1]);
    h.fake.faults.app.push({ kind: "status", status: 503 });
    await show("unchecked", "Could not load the App's events from GitHub", [0, 0, 0]); // No answer is no warning.
    h.fake.appEvents = [...all, "push", "create", "delete"];
    await show("on", "On", [5, 0, 0]);
  } finally {
    h.fake.appEvents = all;
  }

  for (const [path, name, inputs] of /** @type {const} */ ([["/", "schedule", "#f-cron, #f-inputs"], ["/tokens", "token", "#secret-value"]])) {
    await startNarrow(demo);
    await page.goto(origin + path);
    await page.locator(`#new-${name}`).click();
    await page.locator("#editor[open]").waitFor();
    // An editor opens ready to type its first field; only a dialog with no field to ask puts focus on its title.
    await page.waitForFunction(() => document.activeElement?.id === "f-name");
    if (name === "token") {
      await page.locator('input[name="scope"][value="selected"]').check();
      await page.locator("#repository-list summary").first().waitFor();
    }
    await atEverySize(demo, null, async (width, height, at) => {
      const footer = await box(page.locator("#editor .actions"));
      assert(footer.y >= 0 && footer.y + footer.height <= height, `${at} ${name}: editor footer outside viewport`);
      assert(await page.locator("#editor .dialog-body").evaluate(el => el.clientHeight > 0 && el.scrollWidth <= el.clientWidth), `${at} ${name}: the editor's body must scroll, and only down`);
      await typesAtFullSize(page.locator(inputs), `${at} ${name}: ${inputs} must be at least 16 px on touch`);
      if (name === "token") await tappable(page.locator("#repository-list summary").first(), `${at}: .repository-list summary`);
      if (width === 594) await page.screenshot({ path: `${out}/${engine}-landscape-${name}-editor.png` });
    });
  }
}

/** One pane at a time on a phone, both on the inner display it opens to. @param {Demo} demo */
export async function checkPhonePanes({ engine, origin, page }) {
  await page.setViewportSize({ width: 382, height: 580 });
  await page.goto(origin + "/");
  // The chosen schedule's bar, with the way back and its actions, stays while it scrolls.
  await page.locator("#schedule-list a").first().click();
  await page.locator("#detail .timeline li:not(.skeleton)").first().waitFor();
  assert(await page.locator(".detail-pane").evaluate(el => (el.scrollTo(0, el.scrollHeight), el.scrollTop > 0)), `${engine}: the schedule detail is long enough to scroll`);
  assert.equal((await box(page.locator(".detail-bar"))).y, 0, `${engine}: the detail's actions scrolled away`);
  // A question closes on a tap outside it, as Cancel does; an editor someone has typed into stays.
  await page.locator('.detail-bar button[aria-label="Delete"]').click();
  await page.locator("#ask[open]").waitFor();
  await page.mouse.click(2, 2);
  await page.locator("#ask").waitFor({ state: "detached" });
  await page.locator(".back").click();
  await page.locator("#new-schedule").click();
  await page.locator("#f-name").fill("Typed");
  await page.mouse.click(2, 2);
  assert(await page.locator("#editor").evaluate(el => el instanceof HTMLDialogElement && el.open), `${engine}: a tap outside closed an editor someone had typed into`);
  await page.locator("#editor .dialog-head button").first().click();
  // A foldable opened on the list: the window is now wide with nothing chosen, and shows the first schedule as a wide one does from the start.
  const first = required(await page.locator("#schedule-list .name").first().textContent());
  await setViewport(page, 951, 585);
  await page.locator("#detail h2", { hasText: first }).waitFor();

  // A message that stays clears the head of a Settings page, which has a row of tabs above it.
  await page.setViewportSize({ width: 382, height: 580 });
  await page.goto(origin + "/webhook");
  const clearsHead = await page.evaluate(async () => {
    const script = document.querySelector('script[type="module"]');
    if (!(script instanceof HTMLScriptElement)) throw new Error("Missing page module");
    const { notify } = await import(new URL("./ui/notify.js", script.src).href);
    notify("Saved", false);
    notify("Reconnecting…", false, async () => {});
    const head = document.querySelector(".page-head")?.getBoundingClientRect();
    const live = document.querySelector("#live-status")?.getBoundingClientRect();
    return Boolean(head && live && live.top >= head.bottom - 1);
  });
  assert(clearsHead, `${engine}: #live-status must clear .page-head below .subnav on Settings pages`);
}

/** The inner display of a foldable: the sidebar folds, the edge between the panes moves, and both are remembered. @param {Demo} demo */
export async function checkWidePanes({ engine, origin, page, atRest }) {
  await page.setViewportSize({ width: 951, height: 585 });
  await page.goto(origin + "/");
  // The sidebar's button names and draws what pressing it does, and open it still holds only what fits.
  const toggle = page.locator("#side-toggle");
  const drawn = async () => [await toggle.getAttribute("aria-label"), await toggle.locator("svg:visible use").getAttribute("href")];
  assert.deepEqual(await drawn(), ["Expand sidebar", "#i-panel-left-open"], `${engine}: the rail's button opens it`);
  await toggle.click();
  assert.deepEqual(await drawn(), ["Collapse sidebar", "#i-panel-left-close"], `${engine}: the open sidebar's button folds it`);
  await page.reload();
  await page.locator("#schedule-list a").first().waitFor();
  assert.equal((await box(page.locator(".side"))).width, 224, `${engine}: the sidebar's state outlives a reload`);
  assert(await page.locator(".side").evaluate(el => el.scrollWidth <= el.clientWidth && el.scrollHeight <= el.clientHeight) && await page.locator(".session .who").isVisible(), `${engine}: the open sidebar holds more than fits it`);
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${engine}: the open sidebar pushes the page off screen`);
  await toggle.click();
  // The sidebar eases to its width; the panes are measured once it is there.
  await atRest();

  // The edge between the panes resizes the list, this browser remembers the width, and a double tap resets it.
  const listWidth = async () => (await box(page.locator(".list-pane"))).width;
  const [was, grip] = [await listWidth(), await box(page.locator(".grip"))];
  await page.mouse.move(grip.x + grip.width / 2, grip.y + 100);
  await page.mouse.down();
  await page.mouse.move(grip.x + grip.width / 2 + 80, grip.y + 100, { steps: 4 });
  await page.mouse.up();
  assert.equal(await listWidth(), was + 80, `${engine}: dragging the edge resizes the list`);
  await page.reload();
  await page.locator("#schedule-list a").first().waitFor();
  assert.equal(await listWidth(), was + 80, `${engine}: the list's width outlives a reload`);
  // A page takes no pointer until it has faded in.
  await atRest();
  await page.locator(".grip").dblclick();
  assert.equal(await listWidth(), was, `${engine}: a double tap resets the list's width`);

  // The detail pane scrolls on its own and is reused, so another schedule must open at its top, not where this one was left.
  await page.locator("#detail .timeline li:not(.skeleton)").first().waitFor();
  const detail = page.locator(".detail-pane");
  const title = await detail.locator("h2").first().textContent();
  assert(await detail.evaluate(el => (el.scrollTo(0, el.scrollHeight), el.scrollTop > 0)), `${engine}: the schedule detail is long enough to scroll`);
  assert.equal((await box(page.locator(".detail-head"))).y, 0, `${engine}: the detail's bar scrolled away`);
  await page.locator("#schedule-list a:not([aria-current])").first().click();
  await page.waitForFunction((was) => document.querySelector(".detail-pane h2")?.textContent !== was, title);
  assert.equal(await detail.evaluate(el => el.scrollTop), 0, `${engine}: a newly chosen schedule opens at its top`);
}

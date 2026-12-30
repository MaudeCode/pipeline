import assert from "node:assert/strict";
import { box } from "./browser-helpers.mjs";

/**
 * Verify the shared right-click context menu (`ui/menu.js`) and its first use on `repositoryLink`:
 * - Right-clicking repository links on Runs, Schedules, Tokens and Webhook opens the menu at the pointer and actions work.
 * - Corner clamping at 382 px, 951 px and 1440 px keeps the whole menu inside the window; tall menus scroll.
 * - Browser menu opens (event not defaultPrevented) in search inputs, on selected text, on Shift+right-click, and on empty space.
 * - Keyboard opening (Shift+F10 and ContextMenu key), navigation (Arrows, Home, End, first letter), Enter, Escape/Tab focus return including across a live refresh that rebuilds the DOM node.
 * - Live refresh while open leaves the menu open and in place.
 * - Single open menu; outside click closes and does nothing else; scroll, Back, and opening a dialog close it.
 * - Failed action reports via `notify()`; running action cannot be started again while in flight.
 * - Hovered/focused item uses the list grey fill; `prefers-reduced-motion: reduce` opens without motion.
 * @param {import("./browser-helpers.mjs").Demo} demo
 */
export async function checkContextMenu({ engine, origin, page, h, atRest }) {
  await page.setViewportSize({ width: 1440, height: 900 });

  /** Stub clipboard writes so both Chromium and WebKit deterministically record copied text. */
  const installClipboardCapture = () =>
    page.evaluate(() => {
      const copied = /** @type {string[]} */ ([]);
      /** @type {any} */ (window).__copied = copied;
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: {
          writeText: async (/** @type {string} */ text) => {
            copied.push(text);
          },
        },
      });
    });

  /** Wait for the context menu to open and return its locator. */
  const menu = page.locator('[role="menu"]:popover-open');

  // 1. Right-clicking repositoryLink on Schedules, Runs, Tokens and Webhook opens at the pointer and each action works.
  await page.goto(origin + "/");
  const scheduleRepoLink = page.locator('#detail .facts a[href^="/runs?repository="]').first();
  await scheduleRepoLink.waitFor();
  await installClipboardCapture();
  const scheduleRepoName = (await scheduleRepoLink.textContent())?.trim() ?? "";
  assert(scheduleRepoName.includes("/"), `${engine}: schedule detail shows a repositoryLink`);

  const linkBounds = await box(scheduleRepoLink);
  const clickX = Math.round(linkBounds.x + 12);
  const clickY = Math.round(linkBounds.y + linkBounds.height / 2);
  await page.mouse.click(clickX, clickY, { button: "right" });
  assert.equal(await menu.count(), 1, `${engine}: exactly one context menu opens on right-clicking repositoryLink`);
  await atRest();
  const menuBounds = await box(menu);
  const xAtPointer = Math.abs(menuBounds.x - clickX) <= 4 || Math.abs(menuBounds.x + menuBounds.width - clickX) <= 4;
  const yAtPointer = Math.abs(menuBounds.y - clickY) <= 4 || Math.abs(menuBounds.y + menuBounds.height - clickY) <= 4;
  assert(xAtPointer && yAtPointer, `${engine}: menu opens at the pointer (${clickX},${clickY}) vs (${menuBounds.x},${menuBounds.y},${menuBounds.width}x${menuBounds.height})`);

  const labels = await menu.locator('[role="menuitem"]').allTextContents();
  assert.deepEqual(
    labels.map((l) => l.trim()),
    ["Open in new tab", "Copy link", "Runs in this repository", "New schedule in this repository…", "Open on GitHub", "Copy name"],
    `${engine}: repositoryLink menu lists link actions then repository actions`,
  );
  assert.equal(await menu.locator('[role="separator"]').count(), 1, `${engine}: link actions and repository actions are split by a hairline`);

  // Check link attributes for Open in new tab and Open on GitHub.
  const openTab = menu.getByRole("menuitem", { name: "Open in new tab" });
  assert.equal(await openTab.getAttribute("target"), "_blank", `${engine}: Open in new tab targets _blank`);
  assert((await openTab.getAttribute("href") ?? "").includes(`/runs?repository=${encodeURIComponent(scheduleRepoName)}`), `${engine}: Open in new tab points to repository runs`);
  const openGh = menu.getByRole("menuitem", { name: "Open on GitHub" });
  assert.equal(await openGh.getAttribute("target"), "_blank", `${engine}: Open on GitHub targets _blank`);
  assert.equal(await openGh.getAttribute("href"), `https://github.com/${scheduleRepoName}`, `${engine}: Open on GitHub points to GitHub repository`);

  // Verify pointer hover and keyboard focus grey fill match the site's list hover fill (--bg-hover).
  const expectedGrey = await page.evaluate(() => {
    const probe = document.createElement("div");
    probe.style.backgroundColor = "var(--bg-hover)";
    document.body.append(probe);
    const color = getComputedStyle(probe).backgroundColor;
    probe.remove();
    return color;
  });
  const copyNameItem = menu.getByRole("menuitem", { name: "Copy name" });
  await copyNameItem.hover();
  const hoverBg = await copyNameItem.evaluate((el) => getComputedStyle(el).backgroundColor);
  assert.equal(hoverBg, expectedGrey, `${engine}: hovered menu item uses the list grey fill (--bg-hover)`);
  // Move pointer off the menu, then focus a different item via keyboard to prove keyboard highlight independently.
  await page.mouse.move(4, 4);
  const runsItem = menu.getByRole("menuitem", { name: "Runs in this repository" });
  await runsItem.focus();
  const focusBg = await runsItem.evaluate((el) => getComputedStyle(el).backgroundColor);
  assert.equal(focusBg, expectedGrey, `${engine}: keyboard-focused menu item uses the list grey fill (--bg-hover)`);

  // Copy name works and notifies.
  await copyNameItem.click();
  await menu.waitFor({ state: "hidden" });
  await page.locator("#status:popover-open", { hasText: `Copied ${scheduleRepoName}` }).waitFor();
  assert.deepEqual(await page.evaluate(() => /** @type {any} */ (window).__copied), [scheduleRepoName], `${engine}: Copy name writes repository name to clipboard`);

  // Copy link works and notifies.
  await scheduleRepoLink.click({ button: "right" });
  await menu.waitFor();
  await menu.getByRole("menuitem", { name: "Copy link" }).click();
  await menu.waitFor({ state: "hidden" });
  await page.locator("#status:popover-open", { hasText: "Copied link" }).waitFor();
  const copiedList = await page.evaluate(() => /** @type {any} */ (window).__copied);
  assert.equal(copiedList.at(-1), `${origin}/runs?repository=${encodeURIComponent(scheduleRepoName)}`, `${engine}: Copy link writes full URL`);

  // Runs in this repository navigates to Runs filtered to that repository.
  await scheduleRepoLink.click({ button: "right" });
  await menu.waitFor();
  await Promise.all([
    page.waitForURL((url) => url.pathname === "/runs" && url.searchParams.get("repository") === scheduleRepoName),
    menu.getByRole("menuitem", { name: "Runs in this repository" }).click(),
  ]);

  // Runs page repositoryLink menu works.
  const runsRepo = page.locator('#detail .facts a[href^="/runs?repository="]').first();
  await runsRepo.waitFor();
  await installClipboardCapture();
  await runsRepo.click({ button: "right" });
  await menu.waitFor();
  await menu.getByRole("menuitem", { name: "Copy name" }).click();
  await menu.waitFor({ state: "hidden" });
  assert.deepEqual(await page.evaluate(() => /** @type {any} */ (window).__copied), [scheduleRepoName], `${engine}: Runs repositoryLink Copy name works`);

  // Tokens page repositoryLink menu works (pick a token with explicit repository list).
  await page.goto(origin + "/tokens");
  await page.locator("#token-list a").first().waitFor();
  // Select the first token that renders repository links in #d-repos, or find one from the list.
  const tokenLinks = page.locator("#token-list a");
  const tokenCount = await tokenLinks.count();
  let foundTokenRepo = false;
  for (let i = 0; i < tokenCount; i++) {
    await tokenLinks.nth(i).click();
    await page.locator("#detail .detail-head").waitFor();
    if ((await page.locator('#detail a[href^="/runs?repository="]').count()) > 0) {
      foundTokenRepo = true;
      break;
    }
  }
  assert(foundTokenRepo, `${engine}: demo Tokens page has a token with a repositoryLink`);
  await installClipboardCapture();
  const tokenRepoLink = page.locator('#detail a[href^="/runs?repository="]').first();
  const tokenRepoName = (await tokenRepoLink.textContent())?.trim() ?? "";
  await tokenRepoLink.click({ button: "right" });
  await menu.waitFor();
  await menu.getByRole("menuitem", { name: "Copy name" }).click();
  await menu.waitFor({ state: "hidden" });
  assert.deepEqual(await page.evaluate(() => /** @type {any} */ (window).__copied), [tokenRepoName], `${engine}: Tokens repositoryLink Copy name works`);

  // Webhook page repositoryLink menu works.
  await page.goto(origin + "/webhook");
  await page.locator('#w-hero a[href^="/runs?repository="]').first().waitFor();
  await installClipboardCapture();
  const webhookRepoLink = page.locator('#w-hero a[href^="/runs?repository="]').first();
  const webhookRepoName = (await webhookRepoLink.textContent())?.trim() ?? "";
  await webhookRepoLink.click({ button: "right" });
  await menu.waitFor();
  await menu.getByRole("menuitem", { name: "Copy name" }).click();
  await menu.waitFor({ state: "hidden" });
  assert.deepEqual(await page.evaluate(() => /** @type {any} */ (window).__copied), [webhookRepoName], `${engine}: Webhook repositoryLink Copy name works`);

  // 2. Browser's own menu opens (contextmenu not defaultPrevented and no custom menu):
  //    in a search box, on selected text, on Shift+right-click, and on empty space.
  await page.goto(origin + "/");
  await page.locator('#detail .facts a[href^="/runs?repository="]').first().waitFor();

  // Open filter popover to expose a search input.
  await page.locator("#schedule-filter-button").click();
  await page.locator("#schedule-filters:popover-open").waitFor();
  const searchPrevented = await page.evaluate(() => {
    const input = document.querySelector('#schedule-filters input[type="search"]');
    if (!input) throw new Error("Missing search input");
    const ev = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 50, clientY: 50, button: 2 });
    return !input.dispatchEvent(ev);
  });
  assert.equal(searchPrevented, false, `${engine}: search box allows browser context menu`);
  assert.equal(await menu.count(), 0, `${engine}: search box does not open custom menu`);
  await page.keyboard.press("Escape");
  await page.locator("#schedule-filters:not(:popover-open)").waitFor({ state: "attached" });

  // Selected text on a repositoryLink allows browser context menu.
  const selectedPrevented = await page.evaluate(() => {
    const link = document.querySelector('#detail .facts a[href^="/runs?repository="]');
    if (!link) throw new Error("Missing repository link");
    const range = document.createRange();
    range.selectNodeContents(link);
    const sel = window.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(range);
    const ev = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 100, clientY: 100, button: 2 });
    const prevented = !link.dispatchEvent(ev);
    sel?.removeAllRanges();
    return prevented;
  });
  assert.equal(selectedPrevented, false, `${engine}: selected text allows browser context menu`);
  assert.equal(await menu.count(), 0, `${engine}: selected text does not open custom menu`);

  // Shift+right-click on a repositoryLink allows browser context menu.
  const shiftPrevented = await page.evaluate(() => {
    const link = document.querySelector('#detail .facts a[href^="/runs?repository="]');
    if (!link) throw new Error("Missing repository link");
    const ev = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, shiftKey: true, clientX: 100, clientY: 100, button: 2 });
    return !link.dispatchEvent(ev);
  });
  assert.equal(shiftPrevented, false, `${engine}: Shift+right-click allows browser context menu`);
  assert.equal(await menu.count(), 0, `${engine}: Shift+right-click does not open custom menu`);

  // Empty space allows browser context menu.
  const emptyPrevented = await page.evaluate(() => {
    const ev = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 10, clientY: 10, button: 2 });
    return !document.body.dispatchEvent(ev);
  });
  assert.equal(emptyPrevented, false, `${engine}: empty space allows browser context menu`);
  assert.equal(await menu.count(), 0, `${engine}: empty space does not open custom menu`);

  // 3. Keyboard open (Shift+F10 and ContextMenu), navigation (Arrows, Home, End, first letter),
  //    Enter, Escape & Tab closing, live refresh leaving menu open & in place, and focus returning to rebuilt node.
  const repoEl = page.locator('#detail .facts a[href^="/runs?repository="]').first();
  await repoEl.focus();
  await page.keyboard.press("Shift+F10");
  await menu.waitFor();
  assert.equal(await page.evaluate(() => document.activeElement?.textContent?.trim()), "Open in new tab", `${engine}: Shift+F10 focuses first menu item`);

  await page.keyboard.press("ArrowDown");
  assert.equal(await page.evaluate(() => document.activeElement?.textContent?.trim()), "Copy link", `${engine}: ArrowDown moves to second item`);
  await page.keyboard.press("End");
  assert.equal(await page.evaluate(() => document.activeElement?.textContent?.trim()), "Copy name", `${engine}: End moves to last item`);
  await page.keyboard.press("ArrowDown");
  assert.equal(await page.evaluate(() => document.activeElement?.textContent?.trim()), "Open in new tab", `${engine}: ArrowDown wraps to first item`);
  await page.keyboard.press("ArrowUp");
  assert.equal(await page.evaluate(() => document.activeElement?.textContent?.trim()), "Copy name", `${engine}: ArrowUp wraps to last item`);
  await page.keyboard.press("Home");
  assert.equal(await page.evaluate(() => document.activeElement?.textContent?.trim()), "Open in new tab", `${engine}: Home moves to first item`);
  await page.keyboard.press("r");
  assert.equal(await page.evaluate(() => document.activeElement?.textContent?.trim()), "Runs in this repository", `${engine}: first-letter 'r' jumps to Runs in this repository`);
  await page.keyboard.press("c");
  assert.equal(await page.evaluate(() => document.activeElement?.textContent?.trim()), "Copy name", `${engine}: first-letter 'c' jumps to next 'C' item`);
  await page.keyboard.press("c");
  assert.equal(await page.evaluate(() => document.activeElement?.textContent?.trim()), "Copy link", `${engine}: second 'c' wraps to Copy link`);

  // Tab closes menu and returns focus to repositoryLink.
  await page.keyboard.press("Tab");
  await menu.waitFor({ state: "hidden" });
  assert.equal(
    await page.evaluate(() => document.activeElement?.getAttribute("href")),
    `/runs?repository=${encodeURIComponent(scheduleRepoName)}`,
    `${engine}: Tab closes menu and returns focus to repositoryLink`,
  );

  // Open with ContextMenu key, trigger a live refresh that rebuilds #detail while menu is open,
  // verify menu stays open and in place, and verify Escape returns focus to the newly rebuilt repositoryLink.
  await page.keyboard.press("ContextMenu");
  await menu.waitFor();
  await atRest();
  const boxBeforeRefresh = await box(menu);

  // Mark the old DOM node, mutate schedule on server, and run refresh() so #detail rebuilds its children.
  await page.evaluate(() => {
    const link = document.querySelector('#detail .facts a[href^="/runs?repository="]');
    if (!link) throw new Error("Missing repository link before refresh");
    /** @type {any} */ (window).__oldRepoLink = link;
  });
  // Pause the currently viewed schedule so `#detail` data signature changes and rebuilds its DOM nodes.
  const currentScheduleId = await page.evaluate(() => new URLSearchParams(location.search).get("schedule"));
  assert(currentScheduleId, `${engine}: current schedule ID is in URL`);
  const pauseRes = await h.call("POST", `/api/schedules/${currentScheduleId}/pause`);
  assert.equal(pauseRes.status, 200, `${engine}: pause schedule succeeds`);
  await page.evaluate(async () => {
    const script = document.querySelector('script[type="module"]');
    if (!(script instanceof HTMLScriptElement)) throw new Error("Missing page module");
    const { refresh } = await import(new URL("./lib/api.js", script.src).href);
    await refresh(undefined, true);
  });
  await page.waitForFunction(() => {
    const current = document.querySelector('#detail .facts a[href^="/runs?repository="]');
    const old = /** @type {any} */ (window).__oldRepoLink;
    return Boolean(current && old && current !== old && !old.isConnected);
  });

  // Menu must still be open and in the exact same position.
  assert.equal(await menu.count(), 1, `${engine}: live refresh leaves context menu open`);
  const boxAfterRefresh = await box(menu);
  assert.equal(Math.round(boxAfterRefresh.x), Math.round(boxBeforeRefresh.x), `${engine}: live refresh leaves menu X in place`);
  assert.equal(Math.round(boxAfterRefresh.y), Math.round(boxBeforeRefresh.y), `${engine}: live refresh leaves menu Y in place`);

  // Escape closes the menu and restores focus to the newly rebuilt repositoryLink!
  await page.keyboard.press("Escape");
  await menu.waitFor({ state: "hidden" });
  const restoredToNewLink = await page.evaluate(() => {
    const current = document.querySelector('#detail .facts a[href^="/runs?repository="]');
    return Boolean(current && document.activeElement === current);
  });
  assert.equal(restoredToNewLink, true, `${engine}: Escape restores focus to the rebuilt repositoryLink after live refresh`);

  // Enter runs the focused menu item.
  await installClipboardCapture();
  await page.keyboard.press("Shift+F10");
  await menu.waitFor();
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  await menu.waitFor({ state: "hidden" });
  assert.deepEqual(await page.evaluate(() => /** @type {any} */ (window).__copied), [scheduleRepoName], `${engine}: Enter executes Copy name`);

  // 4. Closing triggers: click elsewhere closes and does nothing else; scroll, Back, and opening a dialog close it.
  await repoEl.click({ button: "right" });
  await menu.waitFor();
  const urlBefore = page.url();
  // Clicking the History nav link while the menu is open must close the menu and NOT navigate.
  await page.locator('.side nav a[href="/history"]').click();
  await menu.waitFor({ state: "hidden" });
  assert.equal(page.url(), urlBefore, `${engine}: outside click that closes menu does not navigate`);

  // Clicking a button (#new-schedule) while menu is open must close menu and NOT open the editor dialog.
  await repoEl.click({ button: "right" });
  await menu.waitFor();
  await page.locator("#new-schedule").click();
  await menu.waitFor({ state: "hidden" });
  assert.equal(await page.locator("#editor[open]").count(), 0, `${engine}: outside click that closes menu does not activate buttons`);

  // Scrolling a pane closes the menu.
  await repoEl.click({ button: "right" });
  await menu.waitFor();
  await page.evaluate(() => {
    const pane = document.querySelector(".detail-pane");
    if (!pane) throw new Error("Missing detail-pane");
    pane.dispatchEvent(new Event("scroll"));
  });
  await menu.waitFor({ state: "hidden" });

  // Opening a dialog closes the menu.
  await repoEl.click({ button: "right" });
  await menu.waitFor();
  await page.evaluate(() => {
    const dialog = document.getElementById("editor");
    if (!(dialog instanceof HTMLDialogElement)) throw new Error("Missing #editor");
    dialog.showModal();
  });
  await menu.waitFor({ state: "hidden" });
  await page.evaluate(() => {
    const dialog = document.getElementById("editor");
    if (dialog instanceof HTMLDialogElement && dialog.open) dialog.close();
  });

  // Going Back closes the menu.
  const secondSchedule = page.locator("#schedule-list a").nth(1);
  await secondSchedule.click();
  await page.waitForFunction((prev) => location.href !== prev, urlBefore);
  await page.locator('#detail .facts a[href^="/runs?repository="]').first().click({ button: "right" });
  await menu.waitFor();
  await page.goBack();
  await menu.waitFor({ state: "hidden" });

  // 5. Corner visibility at 382 px, 951 px, and 1440 px + scrolling when taller than the window +
  //    single open menu + error through notify() + running action cannot be started again + reduced motion.
  await page.evaluate(async () => {
    const script = document.querySelector('script[type="module"]');
    if (!(script instanceof HTMLScriptElement)) throw new Error("Missing page module");
    const { contextMenu } = await import(new URL("./ui/menu.js", script.src).href);

    // Mount two test targets for corner clamping, tall menu scrolling, failing action, and in-flight guard.
    const host = document.createElement("div");
    host.id = "menu-test-host";
    host.style.cssText = "position:fixed;inset:0;pointer-events:none;z-index:10";

    const corner = document.createElement("button");
    corner.id = "menu-test-corner";
    corner.type = "button";
    corner.textContent = "Corner";
    corner.style.cssText = "position:fixed;right:2px;bottom:2px;pointer-events:auto";

    const tall = document.createElement("button");
    tall.id = "menu-test-tall";
    tall.type = "button";
    tall.textContent = "Tall";
    tall.style.cssText = "position:fixed;left:2px;top:2px;pointer-events:auto";

    /** @type {any} */ (window).__slowCalls = 0;
    /** @type {any} */ (window).__releaseSlow = () => {};

    contextMenu(corner, () => [
      [
        {
          label: "Slow action",
          icon: "play",
          run: () => {
            /** @type {any} */ (window).__slowCalls++;
            return new Promise((resolve) => {
              /** @type {any} */ (window).__releaseSlow = resolve;
            });
          },
        },
        {
          label: "Broken action",
          icon: "triangle-alert",
          run: async () => {
            throw new Error("Action boom");
          },
        },
      ],
      [
        {
          label: "Delete forever",
          icon: "trash-2",
          danger: true,
          run: () => {},
        },
      ],
    ]);

    contextMenu(tall, () => [
      Array.from({ length: 40 }, (_, i) => ({
        label: `Tall option ${i + 1}`,
        icon: "tag",
        run: () => {},
      })),
    ]);

    host.append(corner, tall);
    document.body.append(host);
  });

  // Sheet layout at 382 px (under 640 px) and corner clamping at 669 px, 951 px, and 1440 px.
  await page.setViewportSize({ width: 382, height: 580 });
  await page.waitForFunction(() => window.innerWidth === 382);
  await page.mouse.click(378, 576, { button: "right" });
  await menu.waitFor();
  await atRest();
  const sheetBounds = await box(menu);
  const tabBarBounds = await box(page.locator(".side"));
  assert.equal(Math.round(sheetBounds.x), 0, `${engine} 382px: sheet starts at left edge (${sheetBounds.x})`);
  assert.equal(Math.round(sheetBounds.width), 382, `${engine} 382px: sheet spans viewport width (${sheetBounds.width})`);
  assert(sheetBounds.y >= 7, `${engine} 382px: sheet top (${sheetBounds.y}) >= 8px edge`);
  assert(sheetBounds.y + sheetBounds.height <= tabBarBounds.y + 1, `${engine} 382px: sheet clears tab bar (${sheetBounds.y + sheetBounds.height} <= ${tabBarBounds.y})`);
  const itemHeight = (await box(menu.locator('[role="menuitem"]').first())).height;
  assert(itemHeight >= 44, `${engine} 382px: sheet lines are at least 44 px tall (${itemHeight})`);
  await page.keyboard.press("Escape");
  await menu.waitFor({ state: "hidden" });

  /** @type {[number, number][]} */
  const corners = [[669, 867], [951, 585], [1440, 900]];
  for (const [width, height] of corners) {
    await page.setViewportSize({ width, height });
    await page.waitForFunction((w) => window.innerWidth === w, width);
    await page.mouse.click(width - 4, height - 4, { button: "right" });
    await menu.waitFor();
    await atRest();
    const bounds = await box(menu);
    assert(bounds.x >= 7, `${engine} ${width}px: menu left (${bounds.x}) >= 8px edge`);
    assert(bounds.y >= 7, `${engine} ${width}px: menu top (${bounds.y}) >= 8px edge`);
    assert(bounds.x + bounds.width <= width - 7, `${engine} ${width}px: menu right (${bounds.x + bounds.width}) <= ${width - 8}`);
    assert(bounds.y + bounds.height <= height - 7, `${engine} ${width}px: menu bottom (${bounds.y + bounds.height}) <= ${height - 8}`);
  }

  // Only one menu open at a time + tall menu scrolls within window and internal scroll does not close it.
  await page.setViewportSize({ width: 951, height: 368 });
  await page.waitForFunction(() => window.innerWidth === 951 && window.innerHeight === 368);
  await page.mouse.click(8, 8, { button: "right" });
  await menu.waitFor();
  await atRest();
  assert.equal(await page.locator('[role="menu"]:popover-open').count(), 1, `${engine}: opening second menu replaces first`);
  const tallBounds = await box(menu);
  assert(tallBounds.y >= 7 && tallBounds.y + tallBounds.height <= 368 - 7, `${engine}: tall menu stays inside viewport height`);
  const scrollInfo = await menu.evaluate((el) => {
    el.scrollTop = 80;
    el.dispatchEvent(new Event("scroll"));
    return { scrollHeight: el.scrollHeight, clientHeight: el.clientHeight, scrollTop: el.scrollTop };
  });
  assert(scrollInfo.scrollHeight > scrollInfo.clientHeight, `${engine}: tall menu overflows and scrolls`);
  assert(scrollInfo.scrollTop > 0, `${engine}: tall menu actually scrolled`);
  assert.equal(await menu.count(), 1, `${engine}: scrolling inside the menu does not close it`);

  // Keyboard End/Home inside a tall menu scrolls the focused item into view within the menu without scrolling the page.
  await page.keyboard.press("End");
  const endVisible = await menu.evaluate((el) => {
    const active = document.activeElement;
    if (!(active instanceof HTMLElement) || !el.contains(active)) return null;
    const m = el.getBoundingClientRect();
    const a = active.getBoundingClientRect();
    return {
      text: active.textContent?.trim(),
      within: a.top >= m.top - 1 && a.bottom <= m.bottom + 1,
      scrollTop: el.scrollTop,
    };
  });
  assert(endVisible && endVisible.text === "Tall option 40" && endVisible.within && endVisible.scrollTop > 0, `${engine}: End scrolls last tall menu item into view (${JSON.stringify(endVisible)})`);
  await page.keyboard.press("Home");
  const homeVisible = await menu.evaluate((el) => {
    const active = document.activeElement;
    if (!(active instanceof HTMLElement) || !el.contains(active)) return null;
    const m = el.getBoundingClientRect();
    const a = active.getBoundingClientRect();
    return {
      text: active.textContent?.trim(),
      within: a.top >= m.top - 1 && a.bottom <= m.bottom + 1,
      scrollTop: el.scrollTop,
    };
  });
  assert(homeVisible && homeVisible.text === "Tall option 1" && homeVisible.within && homeVisible.scrollTop === 0, `${engine}: Home scrolls first tall menu item back into view (${JSON.stringify(homeVisible)})`);

  // Action that fails shows error through notify().
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.waitForFunction(() => window.innerWidth === 1440 && window.innerHeight === 900);
  await page.locator("#menu-test-corner").click({ button: "right" });
  await menu.waitFor();
  await menu.getByRole("menuitem", { name: "Broken action" }).click();
  await menu.waitFor({ state: "hidden" });
  await page.locator("#status.error:popover-open", { hasText: "Action boom" }).waitFor();

  // Action that is running cannot be started again until it finishes.
  await page.locator("#menu-test-corner").click({ button: "right" });
  await menu.waitFor();
  await menu.getByRole("menuitem", { name: "Slow action" }).click();
  await menu.waitFor({ state: "hidden" });
  assert.equal(await page.evaluate(() => /** @type {any} */ (window).__slowCalls), 1, `${engine}: Slow action started once`);

  // Reopen while still running: item must be disabled/busy and clicking it must not start it again.
  await page.locator("#menu-test-corner").click({ button: "right" });
  await menu.waitFor();
  const slowItem = menu.getByRole("menuitem", { name: "Slow action" });
  assert.equal(await slowItem.getAttribute("aria-disabled"), "true", `${engine}: running action is disabled in reopened menu`);
  assert.equal(await slowItem.getAttribute("aria-busy"), "true", `${engine}: running action marks aria-busy`);
  await slowItem.click({ force: true });
  assert.equal(await page.evaluate(() => /** @type {any} */ (window).__slowCalls), 1, `${engine}: running action cannot be started a second time`);

  // Finish the slow action and confirm it becomes runnable again.
  await page.evaluate(() => /** @type {any} */ (window).__releaseSlow());
  await page.waitForFunction(() => document.querySelector('[role="menu"]:popover-open [role="menuitem"]')?.getAttribute("aria-disabled") !== "true");
  await slowItem.click();
  await menu.waitFor({ state: "hidden" });
  assert.equal(await page.evaluate(() => /** @type {any} */ (window).__slowCalls), 2, `${engine}: settled action can run again`);
  await page.evaluate(() => /** @type {any} */ (window).__releaseSlow());

  // Reduced motion: menu opens with no running transitions or animations.
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.locator("#menu-test-corner").click({ button: "right" });
  await menu.waitFor();
  const motion = await menu.evaluate((el) => ({
    animations: el.getAnimations().length,
    transitionDuration: getComputedStyle(el).transitionDuration,
  }));
  assert.equal(motion.animations, 0, `${engine}: menu opens with no animations under prefers-reduced-motion`);
  assert.equal(motion.transitionDuration, "0s", `${engine}: menu has 0s transition under prefers-reduced-motion`);
  await page.keyboard.press("Escape");
  await menu.waitFor({ state: "hidden" });
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.evaluate(() => document.getElementById("menu-test-host")?.remove());
  await atRest();
}

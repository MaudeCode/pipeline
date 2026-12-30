import assert from "node:assert/strict";
import { box, required } from "./browser-helpers.mjs";

/** @param {import("./browser-helpers.mjs").Demo} demo @param {[number, number]} size */
export async function checkViewportMatrix({ engine, origin, out, context, page, h, atRest }, [width, height]) {
  const cdp = engine === "chromium" ? await context.newCDPSession(page) : null;
  // Every page in the navigation is checked, and every page under a section's tabs, so a new page is covered the day it is added.
  await page.locator(".side nav a").first().waitFor();
  /** @param {string} selector */
  const links = async selector => (await page.locator(selector).evaluateAll(nodes => nodes.map(a => a.getAttribute("href")))).map(required);
  const paths = await links(".side nav a");
  const tabs = paths.length;
  assert(tabs >= 5, "The navigation lists the pages");
  await page.setViewportSize({ width, height });
  for (const path of paths) {
    await page.goto(origin + path);
    for (const sub of await links(".subnav > a")) if (!paths.includes(sub)) paths.push(sub);
    const label = page.locator('nav [aria-current="page"] > span');
    assert(await label.isVisible(), `${engine} ${width} ${path}: current page must have a visible label`);
    const geometry = await page.evaluate(() => {
      const side = document.querySelector(".side");
      const nav = document.querySelector(".side nav");
      const link = document.querySelector("nav a");
      if (!side || !nav || !link) throw new Error("Missing page navigation");
      return {
        width: document.documentElement.scrollWidth,
        viewport: innerWidth,
        bar: side.getBoundingClientRect().height,
        control: link.getBoundingClientRect().height,
        navFits: nav.scrollWidth <= nav.clientWidth,
        pageScrolls: document.documentElement.scrollHeight > innerHeight,
        sideScrolls: side.scrollWidth > side.clientWidth || side.scrollHeight > side.clientHeight,
      };
    });
    // The window is a fixed frame: its panes scroll, so the page itself has nothing to scroll and can't carry the navigation with it.
    assert(!geometry.pageScrolls, `${engine} ${width} ${path}: the page scrolls; its panes should`);
    assert(!geometry.sideScrolls, `${engine} ${width} ${path}: the navigation holds more than fits it`);
    {
      // Scrolled to the end, the navigation is where it was and the last thing on the page is clear of it.
      const before = await box(page.locator(".side"));
      const last = await page.evaluate(() => {
        const panes = [...document.querySelectorAll("main, .list-pane, .detail-pane")].filter((el) => el.checkVisibility());
        for (const pane of panes) pane.scrollTo(0, pane.scrollHeight);
        const bottom = Math.max(...panes.flatMap((pane) => [...pane.children]).filter((el) => el.checkVisibility()).map((el) => el.getBoundingClientRect().bottom));
        for (const pane of panes) pane.scrollTo(0, 0);
        return bottom;
      });
      assert.deepEqual(await box(page.locator(".side")), before, `${engine} ${width} ${path}: scrolling moved the navigation`);
      if (width <= 640 || height <= 480) assert(last <= before.y + 1, `${engine} ${width} ${path}: the end of the page is under the tab bar (${last} past ${before.y})`);
    }
    assert(geometry.navFits, `${engine} ${width} ${path}: navigation overflows its bar`);
    assert(geometry.width <= geometry.viewport, `${engine} ${width} ${path}: horizontal overflow`);
    // Too narrow or too short for a sidebar, the pages are a tab bar at the bottom edge, every label showing and
    // its icons a size a thumb finds. Everything else, a foldable's inner display included, has the sidebar.
    const tabBar = width <= 640 || height <= 480;
    const bar = await box(page.locator(".side"));
    if (tabBar) {
      assert(geometry.bar <= geometry.control + 20, `${engine} ${width} ${path}: enlarged navigation bar`);
      assert(Math.abs(bar.y + bar.height - height) <= 1, `${engine} ${width} ${path}: the tab bar sits at the bottom edge (${bar.y + bar.height} of ${height})`);
      assert.equal(await page.locator(".side nav a > span:visible").count(), tabs, `${engine} ${width} ${path}: every tab is labelled`);
      assert(await page.locator(".side nav a > span").evaluateAll(labels => labels.every(l => l.scrollWidth <= l.clientWidth)), `${engine} ${width} ${path}: a tab's label is cut short`);
      assert.equal(await page.locator(".side nav a svg").first().evaluate(el => el.getBoundingClientRect().width), 24, `${engine} ${width} ${path}: tab icons are 24 px`);
    } else {
      assert.deepEqual([bar.x, bar.y, bar.height], [0, 0, height], `${engine} ${width} ${path}: the sidebar fills the left edge`);
      // No wider than a foldable's inner display it starts as a rail: the brand, each page under its icon, and who is signed in as a picture.
      const rail = width <= 1100;
      assert.equal(bar.width, rail ? 64 : 224, `${engine} ${width} ${path}: the sidebar is ${rail ? "a rail" : "open"}`);
      assert(await page.locator(".side .brand").isVisible() && await page.locator(rail ? ".session .avatar" : ".session .who").isVisible(), `${engine} ${width} ${path}: the sidebar shows the brand and who is signed in`);
    }
    if (cdp && tabBar) {
      // The browser owns the safe content viewport. Raw insets must not pad it a second time.
      await cdp.send("Emulation.setSafeAreaInsetsOverride", { insets: { top: 80, right: 84, bottom: 34, left: 0 } });
      const insetBar = await box(page.locator(".side"));
      assert.equal(insetBar.height, geometry.bar, `${width} ${path}: reported insets enlarged navigation`);
      assert.equal(insetBar.y, bar.y, `${width} ${path}: reported insets moved navigation`);
      await cdp.send("Emulation.setSafeAreaInsetsOverride", { insets: { top: 0, right: 0, bottom: 0, left: 0 } });
    }
    if (path === "/runs") {
      // Runs of every repository; the one filter button holds the search box and the repository picker.
      await page.locator("#run-list a", { hasText: "example-org/web" }).first().waitFor();
      // A run on a long branch name keeps its own name readable: the row's right side never crowds it out.
      const squeezed = await page.locator("#run-list a").evaluateAll(rows => rows.filter(a => (a.querySelector(".name")?.getBoundingClientRect().width ?? 0) < 60 || a.scrollWidth > a.clientWidth).length);
      assert.equal(squeezed, 0, `${engine} ${width}: every run's name has room`);
      // A row is two lines whatever it holds, the long branch name included.
      const heights = await page.locator("#run-list a").evaluateAll(rows => [...new Set(rows.map(a => Math.round(a.getBoundingClientRect().height)))]);
      assert.equal(heights.length, 1, `${engine} ${width}: a run's row grew past its two lines (${heights})`);
      const listTop = (await box(page.locator("#run-list"))).y;
      await page.locator("#run-filter-button").click();
      const panel = await box(page.locator("#run-filters"));
      assert(panel.x >= 0 && panel.x + panel.width <= width, `${engine} ${width}: the filter panel is on screen`);
      assert.equal((await box(page.locator("#run-list"))).y, listTop, `${engine} ${width}: opening the filters moves nothing`);
      const listed = await page.locator("#run-list a").count();
      await page.locator("#run-q").fill("failure");
      const found = await page.locator("#run-list a").evaluateAll(rows => rows.map(a => a.getAttribute("title") ?? ""));
      assert(found.length > 0 && found.length < listed && found.every(title => /failure/i.test(title)), `${engine} ${width}: the search box narrows the runs`);
      assert(await page.locator("#run-filter-button.active").count(), `${engine} ${width}: the button shows a filter is on`);
      await page.locator("#run-q").fill("");
      await page.locator("#run-repository").selectOption("example-org/api");
      await page.locator("#run-list a", { hasText: "CI on main" }).first().waitFor();
      await atRest();
      await page.screenshot({ path: `${out}/${engine}-${width}-run-filters.png` });
      await page.keyboard.press("Escape");
      // The filter is in the URL and shown as a chip; removing the chip removes the filter.
      assert.equal(new URL(page.url()).searchParams.get("repository"), "example-org/api", `${engine} ${width}: the filter is in the URL`);
      assert((await box(page.locator(".filter-chips .chip", { hasText: "api" }))).height >= 44, `${engine} ${width}: removable filter chip must be at least 44 px tall`);
      await page.locator(".filter-chips .chip", { hasText: "api" }).click();
      await page.locator("#run-list a", { hasText: "example-org/web" }).first().waitFor();
      assert.equal(await page.locator(".filter-chips .chip").count(), 0, `${engine} ${width}: removing its chip removes the filter`);
      await page.locator("#run-filter-button").click();
      await page.locator("#run-repository").selectOption("example-org/api");
      await page.locator("#run-list a", { hasText: "CI on main" }).first().waitFor();
      await page.keyboard.press("Escape");
      if (width === 1440) {
        // A running time counts up each second, not only when GitHub is read again.
        const probe = await page.evaluateHandle(() => {
          const node = document.createElement("span");
          node.dataset.since = new Date(Date.now() - 5_000).toISOString();
          document.body.append(node);
          return node;
        });
        try {
          await page.waitForFunction(node => /^\d+s$/.test(node.textContent), probe);
          const first = await probe.evaluate(node => parseInt(node.textContent));
          await page.waitForFunction(({ node, first }) => /^\d+s$/.test(node.textContent) && parseInt(node.textContent) > first, { node: probe, first });
        } finally {
          await probe.evaluate(node => node.remove());
          await probe.dispose();
        }
      }
    }
    if (path === "/feature-flags") await page.locator("#flag-list a").first().waitFor();
    if (path === "/releases") await page.locator("#release-list strong", { hasText: /v1\.[45]/ }).waitFor();
    if (width === 382 || width === 1440) {
      // Every page in PAGES must offer at least one live context menu.
      const openedMenuCount = await page.evaluate(() => {
        const targets = Array.from(document.querySelectorAll("[data-context-menu]")).filter((el) => el instanceof HTMLElement && el.checkVisibility());
        for (const el of targets) {
          const rect = el.getBoundingClientRect();
          const ev = new MouseEvent("contextmenu", {
            bubbles: true,
            cancelable: true,
            button: 2,
            clientX: Math.round(rect.left + Math.min(16, rect.width / 2)),
            clientY: Math.round(rect.top + Math.min(16, rect.height / 2)),
          });
          el.dispatchEvent(ev);
          const open = document.querySelector('[role="menu"]:popover-open');
          if (open) {
            const count = open.querySelectorAll('[role="menuitem"]').length;
            /** @type {HTMLElement} */ (open).hidePopover();
            if (count > 0) return count;
          }
        }
        return 0;
      });
      assert(openedMenuCount > 0, `${engine} ${width} ${path}: page in PAGES offers no context menu`);
    }
    await page.screenshot({ path: `${out}/${engine}-${width}-${path.slice(1) || "schedules"}.png`, fullPage: true });
    if (path === "/feature-flags") {
      await page.locator("#flag-list a", { hasText: "mobile" }).click();
      await page.locator("#detail h2", { hasText: "mobile" }).waitFor();
      await atRest();
      assert(await page.locator("#detail").evaluate(pane => pane.scrollWidth <= pane.clientWidth), "Flags fit");
      await page.screenshot({ path: `${out}/${engine}-${width}-flags-repository.png` });
      await page.locator("#detail .flag-rows a", { hasText: "Cloud sync" }).click();
      await page.locator("#detail", { hasText: "Owner review before the next beta" }).getByRole("radiogroup", { name: "Ships in", exact: true }).waitFor();
      await atRest();
      assert(await page.locator("#detail").evaluate(pane => pane.scrollWidth <= pane.clientWidth), "Hold detail fits");
      await page.screenshot({ path: `${out}/${engine}-${width}-held.png` });
      continue;
    }
    if (path === "/history") {
      assert((await box(page.locator(".page-head .waiting"))).height >= 44, `${engine} ${width}: review badge button must be at least 44 px tall`);
      assert((await box(page.locator("#history .timeline .who .sub").first())).height >= 44, `${engine} ${width}: timeline reason target must be at least 44 px tall`);
      // A dispatch is two lines, its reason cut short; only one waiting for review is taller, by its actions on a phone.
      const tall = await page.locator("#history .timeline li").evaluateAll(rows => rows.filter(li => li.getBoundingClientRect().height > 84 && !li.querySelector(".row-action-group button")).length);
      assert.equal(tall, 0, `${engine} ${width}: a dispatch's row is taller than two lines`);
      // The count of dispatches waiting for review is the way to them.
      const every = await page.locator("#history .timeline li").count();
      const historyReads = /** @type {string[]} */ ([]);
      /** @param {import("playwright-core").Request} req */
      const observeHistory = req => {
        const path = new URL(req.url()).pathname;
        if (["/api/schedules", "/api/occurrences"].includes(path)) historyReads.push(path);
      };
      page.on("request", observeHistory);
      await page.locator(".page-head .waiting").click();
      await page.waitForFunction((all) => { const n = document.querySelectorAll("#history .timeline li").length; return n > 0 && n < all; }, every);
      page.off("request", observeHistory);
      assert.deepEqual(historyReads, ["/api/occurrences"], "filtering uses the current schedule choices");
      assert.equal(new URL(page.url()).searchParams.get("outcome"), "attention", `${engine} ${width}: the review count filters the history`);
      await page.locator(".filter-chips .chip").click();
      await page.waitForFunction((all) => document.querySelectorAll("#history .timeline li").length === all, every);
      // The same filter button as Runs: a schedule picker and a search box, in a popup.
      const rows = await page.locator("#history .timeline li").count();
      await page.locator("#history-filter-button").click();
      await page.locator("#history-filters:popover-open").waitFor();
      await atRest();
      const filterPanel = await box(page.locator("#history-filters"));
      const bottomLimit = tabBar ? bar.y : height;
      assert(filterPanel.y >= 0 && filterPanel.y + filterPanel.height <= bottomLimit + 1, `${engine} ${width}: #history-filters must clear viewport and tab bar (${filterPanel.y + filterPanel.height} > ${bottomLimit})`);
      await page.locator("#history-q").scrollIntoViewIfNeeded();
      const searchBox = await box(page.locator("#history-q"));
      assert(searchBox.y >= filterPanel.y - 1 && searchBox.y + searchBox.height <= filterPanel.y + filterPanel.height + 1 && searchBox.y + searchBox.height <= bottomLimit + 1, `${engine} ${width}: #history-q must be reachable inside #history-filters without clipping`);
      await page.locator("#history-q").fill("needs review");
      assert.equal(await page.locator("#history .timeline li").count(), 1, `${engine} ${width}: the search box narrows the history`);
      assert(await page.locator("#history-filter-button.active").count(), `${engine} ${width}: the history filter button shows a filter is on`);
      await page.locator("#history-q").fill("");
      assert.equal(await page.locator("#history .timeline li").count(), rows, `${engine} ${width}: clearing the search shows everything again`);
      // By repository and by outcome, which the server narrows.
      await page.locator("#history-repository").selectOption("example-org/mobile");
      await page.waitForFunction(() => document.querySelectorAll("#history .timeline li").length === 1);
      await page.locator("#history-repository").selectOption("");
      await page.locator("#history-outcome").selectOption("attention");
      await page.waitForFunction((all) => { const n = document.querySelectorAll("#history .timeline li").length; return n > 0 && n < all; }, rows);
      await page.keyboard.press("Escape");
      await page.screenshot({ path: `${out}/${engine}-${width}-history-filtered.png`, fullPage: true });
      await page.locator(".filter-chips .chip").click();
      await page.waitForFunction((all) => document.querySelectorAll("#history .timeline li").length === all, rows);
      assert.match(required(await page.locator("#history .state a").first().getAttribute("href")), /^\/runs\?repository=/, "History opens runs in the site");
      continue;
    }
    if (path === "/releases") {
      await page.locator("#release-list a", { hasText: "api" }).click();
      await page.locator("#d-runs h3", { hasText: /Runs for v1\.[45]/ }).waitFor();
      await page.locator("#d-runs a").first().waitFor();
      const submission = page.locator("#d-facts div").filter({ has: page.getByText("Submission run", { exact: true }) });
      const submissionLink = submission.getByRole("link", { name: /^Success\s*, run #\d+$/ });
      assert.equal(await submissionLink.count(), 1, "success belongs to the workflow, not Apple approval");
      assert.match((await submissionLink.getAttribute("title")) ?? "", /^Success · run #\d+$/);
      // One of the two unreleased commits is a feature.
      const suggested = (await page.locator("#h-suggested", { hasText: "suggested" }).textContent()) ?? "";
      assert.equal(suggested, "Minor suggested · 1 feature since v1.4.0", `${engine} ${width}: a feature suggests a minor`);
      const bump = suggested.split(" ")[0]?.toLowerCase();
      assert.equal(await page.locator("#cut-button").textContent(), `Cut ${await page.locator(`code[data-tag="${bump}"]`).textContent()}`, `${engine} ${width}: the suggested bump is the default`);
      await page.locator("#f-tag").fill("v1.5.0-rc.1");
      assert(await page.locator("#f-tag").evaluate(el => parseFloat(getComputedStyle(el).fontSize)) >= 16, `${engine} ${width}: #f-tag must be at least 16 px on touch`);
      assert.equal(await page.locator("#cut-button").textContent(), "Cut v1.5.0-rc.1", `${engine} ${width}: typing a version chooses Custom`);
      const cutButton = await box(page.locator("#cut-button"));
      assert(cutButton.x + cutButton.width <= width, `${engine} ${width}: cut button off screen`);
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${engine} ${width} /releases: release detail overflows`);
      await page.evaluate(() => scrollTo(0, 0));
      // Choosing from the list fades the panes; the picture is of the page once that has ended.
      await page.waitForFunction(() => !document.getAnimations().length);
      await page.screenshot({ path: `${out}/${engine}-${width}-release-detail.png`, fullPage: true });
      // A tag-last repository whose last version failed: the version shows as failed with its run, and comes first to cut again.
      await page.goto(origin + "/releases?repository=acme-labs/cli");
      await page.locator("#d-runs h3", { hasText: "v0.5.0 failed" }).waitFor();
      await page.locator("#d-runs a", { hasText: "Release v0.5.0" }).waitFor();
      await page.locator("#cut-button:not([disabled])").waitFor();
      assert.equal(await page.locator("#cut-button").textContent(), "Cut v0.5.0", `${engine} ${width}: a failed version is offered again first`);
      assert.equal(await page.locator("#cut-form code[data-tag]:visible, form code[data-tag]:visible").filter({ hasText: /^v0\.5\.0$/ }).count(), 1, `${engine} ${width}: the failed version is offered once`);
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${engine} ${width} /releases: retry overflows`);
      await page.screenshot({ path: `${out}/${engine}-${width}-release-retry.png`, fullPage: true });
      // The shipped build is a submission target, even when the next release failed.
      const testing = page.locator("#d-facts div").filter({ has: page.getByText("Public testing", { exact: true }) });
      assert.equal(await testing.count(), 1, "an internal build must not be presented as public");
      await testing.getByRole("button", { name: "Submit v0.4.0 for review", exact: true }).click();
      await page.locator("#ask h2", { hasText: "Submit v0.4.0 for Beta App Review?" }).waitFor();
      await atRest();
      await page.screenshot({ path: `${out}/${engine}-${width}-submission.png` });
      await page.locator("#ask .actions button", { hasText: "Cancel" }).click();
      await page.getByRole("button", { name: "Publish new build", exact: true }).click();
      await page.locator("#ask h2", { hasText: "Publish another build of v0.4.0?" }).waitFor();
      const buildHead = (await h.call("GET", "/api/releases?repository=acme-labs/cli")).body.head.sha;
      assert((await page.locator("#ask .facts").innerText()).includes(buildHead.slice(0, 7)), "rebuild confirmation identifies the current head");
      await atRest();
      await page.screenshot({ path: `${out}/${engine}-${width}-rebuild.png` });
      await page.locator("#ask .actions button", { hasText: "Cancel" }).click();
      // Hosted repositories: staging ahead of production offers its commit, production on staging's commit offers nothing, and a commit CI failed on says so.
      for (const [repository, offered, blocked] of /** @type {const} */ ([["acme-labs/site", 1, 0], ["example-org/web", 0, 0], ["acme-labs/cli", 0, 1]])) {
        await page.goto(origin + "/releases?repository=" + repository);
        const deployment = page.locator("#d-deployment");
        await deployment.getByRole("heading", { name: "Deployment" }).waitFor();
        await deployment.getByRole("button", { name: "Deploy staging", exact: true }).and(page.locator(":enabled")).waitFor();
        const { staging } = (await h.call("GET", "/api/releases?repository=" + repository)).body.deployment;
        assert.equal(await deployment.getByRole("button", { name: `Promote ${staging.deployedSha.slice(0, 7)}`, exact: true }).count(), offered, `${engine} ${width} ${repository}: what staging runs is offered to production only while it is ahead`);
        assert.equal(await deployment.getByText(`${staging.deployedSha.slice(0, 7)} can't be promoted: its CI did not pass`).count(), blocked, `${engine} ${width} ${repository}: a commit that cannot be promoted says why`);
        assert(await page.evaluate(() => (({ scrollWidth, clientWidth }) => scrollWidth <= clientWidth)(document.querySelector(".detail-pane"))), `${engine} ${width} ${repository}: the deployment section overflows its pane`);
        await deployment.scrollIntoViewIfNeeded();
        await page.screenshot({ path: `${out}/${engine}-${width}-deployment-${repository.split("/")[1]}.png` });
      }
      // A repository with an automatic patch release: the hero says when it is due, and its dialog holds the days.
      await page.goto(origin + "/releases?repository=example-org/mobile");
      await page.locator("#d-facts dd", { hasText: "v0.8.1 in" }).waitFor();
      assert.equal(await page.locator("#d-deployment").isVisible(), false, `${engine} ${width}: a repository without the workflows has no Deployment section`);
      await page.locator('#release-list a .mark[title="Automatic patch after 80 days"]').waitFor({ state: "attached" });
      assert.equal(await page.locator('#d-head button.active[aria-label="Automatic patch after 80 days"]').count(), 1, `${engine} ${width}: the calendar button shows the setting is on`);
      await page.screenshot({ path: `${out}/${engine}-${width}-release-patch-on.png`, fullPage: true });
      await page.locator('#d-head button[aria-label="Automatic patch after 80 days"]').click();
      assert.equal(await page.evaluate(() => document.activeElement?.id), "f-patch-days", `${engine} ${width}: #patcher opens with focus on #f-patch-days`);
      assert.equal(await page.locator("#f-patch-days").inputValue(), "80", `${engine} ${width}: the dialog holds the days set`);
      const patcher = await box(page.locator("#patcher"));
      assert(patcher.x >= 0 && patcher.x + patcher.width <= width, `${engine} ${width}: automatic patch dialog off screen`);
      await page.screenshot({ path: `${out}/${engine}-${width}-release-patch.png` });
      await page.keyboard.press("Escape");
      // The demo app has a declaration and no trusted build workflow. Stop before a confirmation could start a release.
      await page.locator("#cut-button:not([disabled])").click();
      await page.locator("#status", { hasText: "Configure a trusted distribution workflow" }).waitFor();
      assert.equal(await page.locator("#ask").count(), 0, "a blocked build cannot offer a cut");
      await page.locator("#status").click();
      // A filter inside the scrolling detail can sit at the very bottom of the short landscape viewport.
      const buildFilter = page.locator("#build-filter-button");
      await buildFilter.evaluate(button => button.scrollIntoView({ block: "end" }));
      await buildFilter.click();
      await page.locator("#build-filters:popover-open").waitFor();
      await page.waitForFunction(() => document.getElementById("build-filters")?.style.top);
      await atRest();
      const bounds = await box(page.locator("#build-filters"));
      assert(bounds.y >= 0 && bounds.y + bounds.height <= height, `${engine} ${width}: build filters outside viewport`);
      await page.locator("#build-variant").selectOption("internalOnly");
      await buildFilter.click();
      await page.locator("#build-list a").click();
      await page.locator("#d-build").getByText("Offline reading improvements", { exact: true }).waitFor();
      assert.equal(new URL(page.url()).searchParams.get("build"), "apple-mobile-43");
      assert(await page.locator("#detail").evaluate(e => e.scrollWidth <= e.clientWidth), `${engine} ${width}: build detail overflows`);
      await atRest();
      await page.screenshot({ path: `${out}/${engine}-${width}-archive.png` });
      // The filter narrows the list to the repositories with an automatic patch release.
      await page.goto(origin + "/releases?patch=on");
      await page.locator("#release-list a", { hasText: "mobile" }).waitFor();
      assert.equal(await page.locator("#release-list a").count(), 1, `${engine} ${width}: the automatic patch filter lists only mobile`);
      continue;
    }
    if (path === "/runs") {
      // Forward across entries can land on a run in another repository than the one listed; it is restored, not dropped.
      const before = page.url();
      await page.locator("#run-list a").filter({ hasText: "CI on main" }).first().click();
      assert.notEqual(page.url(), before, "choosing CI must create the entry that Back will leave");
      const restored = page.url();
      await page.evaluate(() => history.back());
      await page.waitForFunction((url) => location.href !== url, restored);
      await page.locator(".filter-chips .chip", { hasText: "api" }).click();
      await page.waitForFunction(() => !new URLSearchParams(location.search).has("repository"));
      await page.evaluate(() => history.forward());
      await page.waitForFunction((url) => location.href === url, restored);
      await page.locator("#detail h2", { hasText: "CI" }).waitFor();
      assert.equal(new URL(page.url()).searchParams.get("repository"), "example-org/api", `${engine} ${width}: Forward restores the repository filter with its run`);
      if (width <= 900) await page.locator(".back").click();
      await page.locator("#run-list a").filter({ hasText: "CI" }).click();
      // A failed job is open and the passing one folded to its line; the tally says how they stand.
      await page.locator("#detail .job").first().waitFor();
      assert.deepEqual(await page.locator("#detail .job").evaluateAll(jobs => jobs.map(j => [j.querySelector("strong")?.textContent, Boolean(j.querySelector("details")?.open)])), [["build", true], ["lint", false]], `${engine} ${width}: a failed job opens by itself`);
      assert.match(required(await page.locator("#detail .block-head .muted").first().textContent()), /2 of 2 done · 1 failed/, `${engine} ${width}: the jobs' tally`);
      await page.locator("#detail .job", { hasText: "lint" }).locator("summary strong").click();
      assert.equal(await page.locator("#detail .job details[open]").count(), 2, `${engine} ${width}: a job opens to its steps`);
      await page.locator("#detail .job", { hasText: "build" }).getByRole("button", { name: "Show log" }).click();
      const log = page.locator("pre.log");
      await log.waitFor();
      assert(await log.evaluate(el => el.textContent.includes("Error: tests failed") && el.scrollTop > 0), `${engine} ${width}: the log opens at its end`);
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${engine} ${width} /runs: run detail overflows`);
      await page.evaluate(() => scrollTo(0, 0)); // A full-page capture draws the sticky bar where the page was scrolled to.
      await page.screenshot({ path: `${out}/${engine}-${width}-run-detail.png`, fullPage: true });
      continue;
    }
    if (path === "/connections") continue; // The `connections` case walks through it.
    if (path === "/webhook") {
      // The URL and secret to give GitHub, each with its copy button, whole on the narrowest screen.
      assert.equal(await page.locator("#w-hero .sub a").getAttribute("href"), "/runs?repository=example-org%2Fweb", `${engine} ${width}: the last delivery links its repository`);
      assert.equal(await page.locator('#w-facts .copy-field button[aria-label^="Copy "]').count(), 2, `${engine} ${width}: the URL and the secret can be copied`);
      assert.equal(await page.locator('#w-facts .copy-field button[aria-label="Show secret"]').count(), 1, `${engine} ${width}: the secret has a reveal toggle`);
      assert(await page.locator("#w-facts .copy-field").evaluateAll(fields => fields.every(f => f.getBoundingClientRect().right <= innerWidth)), `${engine} ${width}: a copy field runs off the screen`);
      assert(await page.locator("#w-facts .copy-field input").evaluateAll(inputs => inputs.every(el => parseFloat(getComputedStyle(el).fontSize) >= 16)), `${engine} ${width}: copy-field mono inputs must be at least 16 px on touch`);
      const subnav = await box(page.locator(".page > .subnav"));
      const pageBox = await box(page.locator(".page"));
      assert(Math.abs(subnav.x - pageBox.x) <= 1 && Math.abs((subnav.x + subnav.width) - (pageBox.x + pageBox.width)) <= 1, `${engine} ${width}: .page > .subnav must align edge-to-edge with .page`);
      if (tabBar) assert((await box(page.locator(".subnav-session a"))).height >= 44, `${engine} ${width}: .subnav-session a must be at least 44 px tall`);
      if (width === 382) {
        const clearsHead = await page.evaluate(async () => {
          const script = document.querySelector('script[type="module"]');
          if (!(script instanceof HTMLScriptElement)) throw new Error("Missing page module");
          const { notify } = await import(new URL("./ui/notify.js", script.src).href);
          notify("Saved", false);
          notify("Reconnecting…", false, async () => {});
          const head = document.querySelector(".page-head")?.getBoundingClientRect();
          const live = document.querySelector("#live-status")?.getBoundingClientRect();
          notify("", false, async () => {});
          notify("");
          return Boolean(head && live && live.top >= head.bottom - 1);
        });
        assert(clearsHead, `${engine} ${width}: #live-status must clear .page-head below .subnav on Settings pages`);
      }
      // Each event's state as GitHub gives it: missing ones say what is late and link to where they are turned on; no answer is no warning.
      const events = page.locator("#w-events");
      const all = h.fake.appEvents;
      /** @param {string} state @param {string} text */
      const show = async (state, text) => {
        if (state !== "missing") await page.goto(origin + path);
        await events.getByText(text).first().waitFor();
        assert(await events.locator("li").evaluateAll(rows => rows.length === 5 && rows.every(r => r.getBoundingClientRect().right <= innerWidth)), `${engine} ${width}: the ${state} events run off the screen`);
        await events.scrollIntoViewIfNeeded();
        await page.screenshot({ path: `${out}/${engine}-${width}-webhook-${state}.png` });
        return [await events.locator(".tone-ok").count(), await events.locator(".tone-warn").count(), await events.getByRole("link", { name: "Turn on in the App's settings" }).count()];
      };
      try {
        assert.deepEqual(await show("missing", "New commits and version tags can show late"), [2, 3, 1], `${engine} ${width}: the demo App misses three events`);
        h.fake.faults.app.push({ kind: "status", status: 503 });
        assert.deepEqual(await show("unchecked", "Could not load the App's events from GitHub"), [0, 0, 0], `${engine} ${width}: events that could not be checked are no warning`);
        h.fake.appEvents = [...all, "push", "create", "delete"];
        assert.deepEqual(await show("on", "On"), [5, 0, 0], `${engine} ${width}: with every event on there is nothing to do`);
      } finally {
        h.fake.appEvents = all;
      }
      continue;
    }
    if (path === "/") {
      // Schedules narrow by repository too.
      await page.locator("#schedule-filter-button").click();
      await page.locator("#schedule-repository").selectOption("example-org/web");
      await page.keyboard.press("Escape");
      assert.deepEqual(await page.locator("#schedule-list .name").allTextContents(), ["Web smoke test"], `${engine} ${width}: schedules narrow by repository`);
      await page.locator(".filter-chips .chip").click();
      assert((await page.locator("#schedule-list .name").count()) > 1, `${engine} ${width}: removing the chip shows every schedule again`);
      if (width === 382) {
        // One pane at a time: the chosen schedule's bar, with the way back and its actions, stays while it scrolls.
        await page.locator("#schedule-list a").first().click();
        await page.locator("#detail .timeline li:not(.skeleton)").first().waitFor();
        assert(await page.locator(".detail-pane").evaluate(el => (el.scrollTo(0, el.scrollHeight), el.scrollTop > 0)), `${engine} ${width}: the schedule detail is long enough to scroll`);
        assert.equal((await box(page.locator(".detail-bar"))).y, 0, `${engine} ${width}: the detail's actions scrolled away`);
        // A question closes on a tap outside it, as Cancel does; an editor someone has typed into stays.
        await page.locator('.detail-bar button[aria-label="Delete"]').click();
        await page.locator("#ask[open]").waitFor();
        await page.mouse.click(2, 2);
        await page.locator("#ask").waitFor({ state: "detached" });
        await page.locator(".back").click();
        await page.locator("#new-schedule").click();
        await page.locator("#f-name").fill("Typed");
        await page.mouse.click(2, 2);
        assert(await page.locator("#editor").evaluate(el => el instanceof HTMLDialogElement && el.open), `${engine} ${width}: a tap outside closed an editor someone had typed into`);
        await page.locator("#editor .dialog-head button").first().click();
        // A foldable opened on the list: the window is now wide with nothing chosen, and shows the first schedule as a wide one does from the start.
        const first = required(await page.locator("#schedule-list .name").first().textContent());
        await page.setViewportSize({ width: 951, height: 585 });
        await page.locator("#detail h2", { hasText: first }).waitFor();
        await page.setViewportSize({ width, height });
        await page.locator(".back").click();
      }
      if (width === 951) {
        // The sidebar folds to a rail and opens again. Its button names and draws what pressing it does, the choice outlives a reload, and open it still holds only what fits.
        const toggle = page.locator("#side-toggle");
        const drawn = () => toggle.locator("svg:visible use").getAttribute("href");
        assert.deepEqual([await toggle.getAttribute("aria-label"), await drawn()], ["Expand sidebar", "#i-panel-left-open"], `${engine} ${width}: the rail's button opens it`);
        await toggle.click();
        assert.deepEqual([await toggle.getAttribute("aria-label"), await drawn()], ["Collapse sidebar", "#i-panel-left-close"], `${engine} ${width}: the open sidebar's button folds it`);
        await page.reload();
        await page.locator("#schedule-list a").first().waitFor();
        assert.equal((await box(page.locator(".side"))).width, 224, `${engine} ${width}: the sidebar's state outlives a reload`);
        assert(await page.locator(".side").evaluate(el => el.scrollWidth <= el.clientWidth && el.scrollHeight <= el.clientHeight) && await page.locator(".session .who").isVisible(), `${engine} ${width}: the open sidebar holds more than fits it`);
        assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${engine} ${width}: the open sidebar pushes the page off screen`);
        await toggle.click();
        // The sidebar eases to its width; the panes are measured once it is there.
        await atRest();
        // The choice was this step's own; the widths after it start from none.
        await page.evaluate(() => localStorage.removeItem("side"));
        // The edge between the panes resizes the list, this browser remembers the width, and a double tap resets it.
        const listWidth = async () => (await box(page.locator(".list-pane"))).width;
        const [was, grip] = [await listWidth(), await box(page.locator(".grip"))];
        await page.mouse.move(grip.x + grip.width / 2, grip.y + 100);
        await page.mouse.down();
        await page.mouse.move(grip.x + grip.width / 2 + 80, grip.y + 100, { steps: 4 });
        await page.mouse.up();
        assert.equal(await listWidth(), was + 80, `${engine} ${width}: dragging the edge resizes the list`);
        await page.reload();
        await page.locator("#schedule-list a").first().waitFor();
        assert.equal(await listWidth(), was + 80, `${engine} ${width}: the list's width outlives a reload`);
        // A page takes no pointer until it has faded in.
        await atRest();
        await page.locator(".grip").dblclick();
        assert.equal(await listWidth(), was, `${engine} ${width}: a double tap resets the list's width`);
        // The detail pane scrolls on its own and is reused, so another schedule must open at its top, not where this one was left.
        const detail = page.locator(".detail-pane");
        const title = await detail.locator("h2").first().textContent();
        assert(await detail.evaluate(el => (el.scrollTo(0, el.scrollHeight), el.scrollTop > 0)), `${engine} ${width}: the schedule detail is long enough to scroll`);
        assert.equal((await box(page.locator(".detail-head"))).y, 0, `${engine} ${width}: the detail's bar scrolled away`);
        await page.locator("#schedule-list a:not([aria-current])").first().click();
        await page.waitForFunction((was) => document.querySelector(".detail-pane h2")?.textContent !== was, title);
        assert.equal(await detail.evaluate(el => el.scrollTop), 0, `${engine} ${width}: a newly chosen schedule opens at its top`);
      }
    }
    await page.locator(path === "/" ? "#new-schedule" : "#new-token").click();
    // The dialog rises into place; it is measured where it comes to rest.
    await atRest();
    // An editor opens ready to type its first field; only a dialog with no field to ask puts focus on its title.
    assert.equal(await page.evaluate(() => document.activeElement?.id), "f-name", `${engine} ${width} ${path}: the editor opens with focus on its name`);
    const footer = await box(page.locator("#editor .actions"));
    assert(footer.y >= 0 && footer.y + footer.height <= height, `${engine} ${width} ${path}: editor footer outside viewport`);
    assert(await page.locator("#editor .dialog-body").evaluate(el => el.clientHeight > 0), "Editor body must remain scrollable");
    assert(await page.locator("#editor .dialog-body").evaluate(el => el.scrollWidth <= el.clientWidth), "Editor fields must fit without horizontal scrolling");
    if (path === "/") {
      for (const selector of ["#f-cron", "#f-inputs"]) {
        assert(await page.locator(selector).evaluate(el => parseFloat(getComputedStyle(el).fontSize)) >= 16, `${engine} ${width}: ${selector} must be at least 16 px on touch`);
      }
    } else if (path === "/tokens") {
      await page.locator('input[name="scope"][value="selected"]').check();
      await page.locator("#repository-list summary").first().waitFor();
      assert((await box(page.locator("#repository-list summary").first())).height >= 44, `${engine} ${width}: .repository-list summary must be at least 44 px tall`);
      assert(await page.locator("#secret-value").evaluate(el => parseFloat(getComputedStyle(el).fontSize)) >= 16, `${engine} ${width}: #secret-value must be at least 16 px on touch`);
      await page.locator('input[name="scope"][value="all"]').check();
    }
    if (width === 594) await page.screenshot({ path: `${out}/${engine}-landscape-${path === "/" ? "schedule" : "token"}-editor.png` });
    await page.locator("#editor .dialog-head button").first().click();
  }
  console.log(`${engine} ${width}x${height}: navigation, content and editor fit`);
}

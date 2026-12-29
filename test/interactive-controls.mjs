import assert from "node:assert/strict";
import { holdRoute, installPausedClock, required, signInPage, waitForEvents } from "./browser-helpers.mjs";
import { readsFinished, trackReads } from "./browser-reads.mjs";

/** Verify every visible `section.block` in `scope` links `aria-labelledby` to its own `<h3>` with unique IDs.
 * @param {import("playwright-core").Page} page @param {string} scope @param {string} label */
async function assertBlocksLabelled(page, scope, label) {
  const result = await page.evaluate((selector) => {
    const sections = [...document.querySelectorAll(`${selector} section.block`)].filter((el) => el.checkVisibility());
    const ids = [];
    const problems = [];
    for (const section of sections) {
      const ref = section.getAttribute("aria-labelledby");
      if (!ref) {
        problems.push(`missing aria-labelledby on section (${section.id || section.querySelector("h3")?.textContent || "unnamed"})`);
        continue;
      }
      const heading = document.getElementById(ref);
      if (!heading || heading.tagName !== "H3" || !section.contains(heading)) {
        problems.push(`aria-labelledby="${ref}" does not point to an <h3> inside its section`);
        continue;
      }
      ids.push(ref);
    }
    return { count: sections.length, unique: new Set(ids).size === ids.length, problems };
  }, scope);
  assert(result.count > 0, `${label}: expected at least one visible section.block`);
  assert.deepEqual(result.problems, [], `${label}: every visible section.block must link aria-labelledby to its <h3>`);
  assert(result.unique, `${label}: section.block heading IDs must be unique`);
}

/** Verify nested-control isolation in `<details>` (Runs jobs and repositoryPicker), valid `.versions` Custom radio
 * keyboard/pointer behavior, and table/landmark ARIA across Tokens, History, Runs, and Releases.
 * @param {import("./browser-helpers.mjs").Demo} demo */
export async function checkInteractiveControls({ engine, origin, browser, page, h, atRest }) {
  await page.setViewportSize({ width: 1440, height: 900 });
  await trackReads(page);

  // 1. Runs jobSection: Show log / Hide log sits outside <summary> and keeps <details> open across fetches, failures, and hides.
  await page.goto(origin + "/runs?repository=example-org/api");
  await page.locator("#run-list a", { hasText: "CI on main" }).first().click();
  await page.locator("#detail .job").first().waitFor();
  await readsFinished(page);
  await assertBlocksLabelled(page, "#detail", `${engine} /runs`);

  const buildJob = page.locator("#detail .job", { hasText: "build" });
  const lintJob = page.locator("#detail .job", { hasText: "lint" });
  /** @param {import("playwright-core").Locator} job */
  const jobOpen = (job) => job.evaluate((node) => (node instanceof HTMLDetailsElement ? node : node.querySelector("details"))?.open ?? false);

  assert.equal(await jobOpen(buildJob), true, `${engine}: failed build job starts open`);
  assert.equal(await jobOpen(lintJob), false, `${engine}: passing lint job starts closed`);
  assert.equal(await page.locator("#detail .job summary button").count(), 0, `${engine}: log buttons must not be nested inside <summary>`);

  const logHold = await holdRoute(page, "**/api/jobs/*/log*");
  await buildJob.getByRole("button", { name: "Show log" }).click();
  const logRoute = await logHold.route;
  assert.equal(await jobOpen(buildJob), true, `${engine}: clicking Show log on an open job must not collapse <details> while fetching`);
  await logRoute.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: "Log unavailable" }) });
  await page.locator("#status:popover-open", { hasText: "Log unavailable" }).waitFor();
  assert.equal(await jobOpen(buildJob), true, `${engine}: failed log fetch must leave open job open`);
  await page.locator("#status").click();
  await page.locator("#status:not(:popover-open)").waitFor({ state: "attached" });

  await buildJob.getByRole("button", { name: "Show log" }).click();
  await page.locator("#detail pre.log").waitFor();
  assert.equal(await jobOpen(buildJob), true, `${engine}: build job remains open once log loads`);
  assert.equal(await page.locator("#detail .job summary button").count(), 0, `${engine}: Hide log button must not be nested inside <summary>`);
  await buildJob.getByRole("button", { name: "Hide log" }).click();
  await page.locator("#detail pre.log").waitFor({ state: "detached" });
  assert.equal(await jobOpen(buildJob), true, `${engine}: clicking Hide log must leave job open`);

  // 2. Tokens #scoped-permissions ARIA, block() ARIA, and repositoryPicker org checkbox outside <summary>.
  await page.goto(origin + "/tokens");
  await page.locator("#token-list a").first().waitFor();
  await page.locator("#detail section.block").first().waitFor();
  await assertBlocksLabelled(page, "#detail", `${engine} /tokens`);

  await page.locator("#new-token").click();
  await page.locator("#editor[open]").waitFor();
  await atRest();

  const tableAria = await page.evaluate(() => {
    const table = document.getElementById("scoped-permissions");
    const ref = table?.getAttribute("aria-labelledby") ?? null;
    const legend = ref ? document.getElementById(ref) : null;
    const rowHeaders = [...(table?.querySelectorAll("tbody th") ?? [])];
    return {
      labelledBy: ref,
      legendTag: legend?.tagName ?? null,
      legendText: legend?.textContent?.trim() ?? null,
      rowHeaderCount: rowHeaders.length,
      allRowScoped: rowHeaders.length > 0 && rowHeaders.every((th) => th.getAttribute("scope") === "row"),
    };
  });
  assert.equal(tableAria.legendTag, "LEGEND", `${engine}: #scoped-permissions aria-labelledby must point to its <legend>`);
  assert.equal(tableAria.legendText, "On schedules", `${engine}: #scoped-permissions legend text`);
  assert.equal(tableAria.rowHeaderCount, 6, `${engine}: #scoped-permissions has 6 scoped permission rows`);
  assert.equal(tableAria.allRowScoped, true, `${engine}: every #scoped-permissions tbody <th> must carry scope="row"`);

  await page.locator('input[name="scope"][value="selected"]').check();
  await page.locator('#repository-list input[aria-label^="All repositories in "]').first().waitFor();
  assert.equal(await page.locator("#repository-list summary input").count(), 0, `${engine}: org checkbox must not be nested inside <summary>`);

  const firstOrg = page.locator('#repository-list input[aria-label^="All repositories in "]').first();
  const firstDetails = page.locator("#repository-list details").first();
  assert.equal(await firstDetails.evaluate((d) => d instanceof HTMLDetailsElement && d.open), false, `${engine}: org group starts closed when unselected`);

  await firstOrg.click();
  assert.equal(await firstOrg.isChecked(), true, `${engine}: org checkbox checks`);
  assert.equal(await firstDetails.evaluate((d) => d instanceof HTMLDetailsElement && d.open), false, `${engine}: checking org checkbox must not open <details>`);
  assert.equal(await firstDetails.locator('input[name="repositories"]:not(:checked)').count(), 0, `${engine}: checking org checkbox checks all repositories in that org`);

  await firstOrg.click();
  assert.equal(await firstOrg.isChecked(), false, `${engine}: org checkbox unchecks`);
  assert.equal(await firstDetails.evaluate((d) => d instanceof HTMLDetailsElement && d.open), false, `${engine}: unchecking org checkbox must not open <details>`);
  assert.equal(await firstDetails.locator('input[name="repositories"]:checked').count(), 0, `${engine}: unchecking org checkbox unchecks all repositories in that org`);

  await firstDetails.locator("summary").click();
  assert.equal(await firstDetails.evaluate((d) => d instanceof HTMLDetailsElement && d.open), true, `${engine}: clicking <summary> opens org <details>`);
  await firstOrg.click();
  assert.equal(await firstDetails.evaluate((d) => d instanceof HTMLDetailsElement && d.open), true, `${engine}: checking org checkbox while open must not collapse <details>`);

  const filterQueries = await page.evaluate(() => {
    const list = document.getElementById("repository-list");
    const search = list?.querySelector('input[type="search"]');
    if (!(list instanceof HTMLElement) || !(search instanceof HTMLInputElement)) throw new Error("Missing repositoryPicker");
    const origQS = Element.prototype.querySelector;
    const origQSA = Element.prototype.querySelectorAll;
    let queries = 0;
    /** @param {string} selector */
    Element.prototype.querySelector = function (selector) {
      if (list.contains(this)) queries++;
      return origQS.call(this, selector);
    };
    /** @param {string} selector */
    Element.prototype.querySelectorAll = function (selector) {
      if (list.contains(this)) queries++;
      return origQSA.call(this, selector);
    };
    const setQuery = (/** @type {string} */ value) => {
      search.value = value;
      search.dispatchEvent(new Event("input", { bubbles: true }));
    };
    try {
      setQuery("cli");
      const cliMatches = {
        exampleVisible: !origQS.call(list, 'input[aria-label="All repositories in example-org"]')?.closest(".repository-group")?.hasAttribute("hidden"),
        acmeVisible: !origQS.call(list, 'input[aria-label="All repositories in acme-labs"]')?.closest(".repository-group")?.hasAttribute("hidden"),
        noneHidden: Boolean(origQS.call(list, ".none")?.hasAttribute("hidden")),
      };
      setQuery("zzz-no-match");
      const emptyVisible = !origQS.call(list, ".none")?.hasAttribute("hidden");
      setQuery("");
      const restored = {
        exampleVisible: !origQS.call(list, 'input[aria-label="All repositories in example-org"]')?.closest(".repository-group")?.hasAttribute("hidden"),
        acmeVisible: !origQS.call(list, 'input[aria-label="All repositories in acme-labs"]')?.closest(".repository-group")?.hasAttribute("hidden"),
      };
      setQuery("cli");
      return { queries, cliMatches, emptyVisible, restored };
    } finally {
      Element.prototype.querySelector = origQS;
      Element.prototype.querySelectorAll = origQSA;
    }
  });
  assert.equal(filterQueries.queries, 0, `${engine}: repositoryPicker filtering performs zero per-keystroke DOM queries`);
  assert.deepEqual(filterQueries.cliMatches, { exampleVisible: false, acmeVisible: true, noneHidden: true }, `${engine}: filtering keeps only matching org`);
  assert.equal(filterQueries.emptyVisible, true, `${engine}: non-matching query reveals .none message`);
  assert.deepEqual(filterQueries.restored, { exampleVisible: true, acmeVisible: true }, `${engine}: clearing filter restores all org groups`);
  assert.equal(await page.locator('#repository-list input[aria-label="All repositories in example-org"]').isVisible(), false, `${engine}: filtering hides non-matching org checkbox`);
  assert.equal(await page.locator('#repository-list input[aria-label="All repositories in acme-labs"]').isVisible(), true, `${engine}: filtering keeps matching org checkbox visible`);
  await page.locator("#editor .dialog-head button").first().click();

  // 3. Releases .versions Custom choice: valid HTML, no keyboard arrow focus trap, pointer click & focus select Custom.
  await page.goto(origin + "/releases?repository=example-org/api");
  await page.locator("#cut-button:not([disabled])").waitFor();
  await readsFinished(page);
  await assertBlocksLabelled(page, "#release", `${engine} /releases`);

  const versionsHtml = await page.evaluate(() => {
    const customInput = document.getElementById("f-tag");
    const labels = [...document.querySelectorAll(".versions label")];
    const customRadio = document.getElementById("f-bump-custom");
    const customLabel = document.querySelector('.versions label[for="f-bump-custom"]');
    return {
      tagInsideLabel: Boolean(customInput?.closest("label")),
      maxInputsPerLabel: Math.max(0, ...labels.map((l) => l.querySelectorAll("input").length)),
      hasCustomRadio: customRadio instanceof HTMLInputElement && customRadio.type === "radio",
      customLabelText: customLabel?.textContent?.trim() ?? null,
    };
  });
  assert.equal(versionsHtml.tagInsideLabel, false, `${engine}: #f-tag must not be nested inside a <label>`);
  assert(versionsHtml.maxInputsPerLabel <= 1, `${engine}: each .versions <label> may wrap at most one <input>`);
  assert.equal(versionsHtml.hasCustomRadio, true, `${engine}: Custom radio uses #f-bump-custom`);
  assert.equal(versionsHtml.customLabelText, "Custom", `${engine}: label[for=f-bump-custom] labels Custom radio`);

  const majorRadio = page.locator('.versions input[name="bump"][value="major"]');
  const customRadio = page.locator('.versions input[name="bump"][value="custom"]');
  await page.locator(".versions label", { hasText: "Major" }).click();
  await majorRadio.focus();
  await page.keyboard.press("ArrowRight");
  assert.equal(await customRadio.isChecked(), true, `${engine}: ArrowRight from Major selects Custom`);
  assert.equal(await page.evaluate(() => document.activeElement?.id), "f-bump-custom", `${engine}: ArrowRight onto Custom must keep focus on the radio instead of trapping in #f-tag`);
  await page.keyboard.press("ArrowLeft");
  assert.equal(await majorRadio.isChecked(), true, `${engine}: ArrowLeft from Custom moves back to Major`);
  assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("value")), "major", `${engine}: ArrowLeft returns focus to Major radio`);

  await page.locator('.versions label[for="f-bump-custom"]').click();
  assert.equal(await customRadio.isChecked(), true, `${engine}: clicking Custom label selects Custom`);
  assert.equal(await page.evaluate(() => document.activeElement?.id), "f-tag", `${engine}: clicking Custom label focuses #f-tag for immediate typing`);
  await page.keyboard.type("v1.5.0-rc.2");
  assert.equal(await page.locator("#cut-button").textContent(), "Cut v1.5.0-rc.2", `${engine}: typing after clicking Custom updates the cut button`);

  await page.locator(".versions label", { hasText: "Patch" }).click();
  await page.locator("#f-tag").focus();
  assert.equal(await customRadio.isChecked(), true, `${engine}: focusing #f-tag selects Custom`);

  // 4. History landmark & .filter-chips role="group".
  await page.goto(origin + "/history");
  await page.locator("#history .timeline li").first().waitFor();
  const historyAria = await page.evaluate(() => {
    const history = document.getElementById("history");
    const chips = document.querySelector(".filter-chips");
    return {
      historyTag: history?.tagName ?? null,
      historyLabelledBy: history?.getAttribute("aria-labelledby") ?? null,
      chipsRole: chips?.getAttribute("role") ?? null,
      chipsLabel: chips?.getAttribute("aria-label") ?? null,
    };
  });
  assert.equal(historyAria.historyTag, "SECTION", `${engine}: #history must be a <section> landmark`);
  assert.equal(historyAria.historyLabelledBy, "history-heading", `${engine}: #history must keep aria-labelledby="history-heading"`);
  assert.equal(historyAria.chipsRole, "group", `${engine}: .filter-chips must carry role="group"`);
  assert.equal(historyAria.chipsLabel, "Active filters", `${engine}: .filter-chips must keep aria-label="Active filters"`);

  // 4b. Dispatch timeline .sub renders as a keyboard-accessible button toggling .open and aria-expanded.
  const dispatchSub = page.locator("#history .timeline li .who .sub").first();
  const subMeta = await dispatchSub.evaluate((node) => ({
    tag: node.tagName,
    type: node.getAttribute("type"),
    expanded: node.getAttribute("aria-expanded"),
    cursor: getComputedStyle(node).cursor,
    open: node.classList.contains("open"),
  }));
  assert.equal(subMeta.tag, "BUTTON", `${engine}: dispatch reason .sub must be a <button>`);
  assert.equal(subMeta.type, "button", `${engine}: dispatch reason .sub must have type="button"`);
  assert.equal(subMeta.expanded, "false", `${engine}: dispatch reason .sub starts with aria-expanded="false"`);
  assert.equal(subMeta.cursor, "pointer", `${engine}: dispatch reason .sub has pointer cursor`);
  assert.equal(subMeta.open, false, `${engine}: dispatch reason .sub starts collapsed`);
  await dispatchSub.focus();
  await page.keyboard.press("Enter");
  assert.equal(await dispatchSub.getAttribute("aria-expanded"), "true", `${engine}: Enter expands dispatch reason .sub`);
  assert.equal(await dispatchSub.evaluate((node) => node.classList.contains("open")), true, `${engine}: Enter adds .open to dispatch reason .sub`);
  await page.keyboard.press("Space");
  assert.equal(await dispatchSub.getAttribute("aria-expanded"), "false", `${engine}: Space collapses dispatch reason .sub`);
  assert.equal(await dispatchSub.evaluate((node) => node.classList.contains("open")), false, `${engine}: Space removes .open from dispatch reason .sub`);

  // 5. Sidebar nav badge SR text (no aria-label hiding .nav-count) and rail .brand accessible name + h1.
  const navCheck = await page.evaluate(() => {
    const links = [...document.querySelectorAll(".side nav a")];
    const historyLink = document.querySelector('.side nav a[href="/history"]');
    const badge = historyLink?.querySelector(".nav-count");
    const sr = badge?.querySelector(".sr-only");
    return {
      anyAriaLabel: links.some((a) => a.hasAttribute("aria-label")),
      allTitled: links.length > 0 && links.every((a) => Boolean(a.getAttribute("title")?.trim())),
      srText: sr?.textContent ?? null,
      historyText: historyLink?.textContent ?? "",
    };
  });
  assert.equal(navCheck.anyAriaLabel, false, `${engine}: .side nav a must not set redundant aria-label that hides .nav-count`);
  assert.equal(navCheck.allTitled, true, `${engine}: .side nav a must keep title for Duo rail and tooltips`);
  assert.equal(navCheck.srText, " waiting for review", `${engine}: .nav-count must include sr-only review label`);
  assert.match(navCheck.historyText, /History\s+\d+\s+waiting for review/, `${engine}: History nav link text must announce link name and live review count cleanly`);

  await page.setViewportSize({ width: 951, height: 585 });
  await page.goto(origin + "/");
  await page.locator("#schedule-list a").first().waitFor();
  const railBrand = await page.evaluate(() => {
    const brand = document.querySelector(".side .brand");
    const h1 = brand?.querySelector("h1");
    return {
      side: document.documentElement.dataset.side,
      title: brand?.getAttribute("title") ?? null,
      h1Display: h1 ? getComputedStyle(h1).display : null,
    };
  });
  assert.equal(railBrand.side, "rail", `${engine}: 951px viewport renders sidebar as rail`);
  assert.equal(railBrand.title, "Pipeline", `${engine}: .brand carries title="Pipeline"`);
  assert.notEqual(railBrand.h1Display, "none", `${engine}: rail .brand h1 must use sr-only clipping, not display: none`);
  assert.equal(await page.getByRole("link", { name: "Pipeline" }).count(), 1, `${engine}: rail .brand exposes accessible link name "Pipeline"`);
  assert.equal(await page.getByRole("heading", { level: 1, name: "Pipeline" }).count(), 1, `${engine}: rail page retains an accessible <h1>`);

  // Same-breakpoint resize triggers zero data-side or #side-toggle attribute writes.
  const unchangedResizeMutations = await page.evaluate(async () => {
    const toggle = document.getElementById("side-toggle");
    if (!toggle) throw new Error("Missing #side-toggle");
    let mutations = 0;
    const observer = new MutationObserver((records) => { mutations += records.length; });
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-side"] });
    observer.observe(toggle, { attributes: true, attributeFilter: ["title", "aria-label", "aria-expanded"] });
    try {
      window.dispatchEvent(new Event("resize"));
      await Promise.resolve();
      return mutations;
    } finally {
      observer.disconnect();
    }
  });
  assert.equal(unchangedResizeMutations, 0, `${engine}: unchanged resize writes neither data-side nor #side-toggle attributes`);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.waitForFunction(() => document.documentElement.dataset.side === "full");
  await atRest();

  // 5a. Split-pane .grip keyboard resize, ARIA value attributes, :focus-visible::after indicator, and Enter reset.
  await page.evaluate(() => localStorage.removeItem("list.width"));
  const grip = page.locator(".grip");
  const gripInit = await page.evaluate(() => {
    const split = document.getElementById("split");
    const list = split?.querySelector(".list-pane");
    const sep = split?.querySelector(".grip");
    if (!(split instanceof HTMLElement) || !(list instanceof HTMLElement) || !(sep instanceof HTMLElement)) {
      throw new Error("Missing split/list/grip");
    }
    return {
      tabIndex: sep.getAttribute("tabindex"),
      controls: sep.getAttribute("aria-controls"),
      listId: list.id,
      min: Number(sep.getAttribute("aria-valuemin")),
      max: Number(sep.getAttribute("aria-valuemax")),
      now: Number(sep.getAttribute("aria-valuenow")),
      expectedMax: Math.max(220, Math.round(split.clientWidth - 360)),
      width: Math.round(list.getBoundingClientRect().width),
    };
  });
  assert.equal(gripInit.tabIndex, "0", `${engine}: .grip must be keyboard focusable (tabindex="0")`);
  assert(gripInit.listId.length > 0 && gripInit.controls === gripInit.listId, `${engine}: .grip aria-controls must reference .list-pane id`);
  assert.equal(gripInit.min, 220, `${engine}: .grip aria-valuemin is 220`);
  assert.equal(gripInit.max, gripInit.expectedMax, `${engine}: .grip aria-valuemax matches split container width - 360`);
  assert.equal(gripInit.now, gripInit.width, `${engine}: .grip aria-valuenow matches current list width`);

  await grip.focus();
  await page.keyboard.press("ArrowRight");
  const listWidth = () => page.locator(".list-pane").evaluate((el) => Math.round(el.getBoundingClientRect().width));
  assert.equal(await listWidth(), gripInit.width + 20, `${engine}: ArrowRight widens list by 20px`);
  assert.equal(Number(await grip.getAttribute("aria-valuenow")), gripInit.width + 20, `${engine}: ArrowRight updates aria-valuenow`);
  await atRest();
  const focusIndicator = await grip.evaluate((el) => {
    const after = getComputedStyle(el, "::after");
    return { visible: el.matches(":focus-visible"), width: after.width, bg: after.backgroundColor };
  });
  assert.equal(focusIndicator.visible, true, `${engine}: keyboard interaction activates :focus-visible on .grip`);
  assert.equal(focusIndicator.width, "3px", `${engine}: .grip:focus-visible::after renders 3px indicator`);
  assert.notEqual(focusIndicator.bg, "rgba(0, 0, 0, 0)", `${engine}: .grip:focus-visible::after renders visible accent color`);
  await page.keyboard.press("Shift+ArrowRight");
  assert.equal(await listWidth(), gripInit.width + 80, `${engine}: Shift+ArrowRight widens list by 60px`);
  await page.keyboard.press("ArrowLeft");
  assert.equal(await listWidth(), gripInit.width + 60, `${engine}: ArrowLeft narrows list by 20px`);
  await page.keyboard.press("Shift+ArrowLeft");
  assert.equal(await listWidth(), gripInit.width, `${engine}: Shift+ArrowLeft narrows list by 60px`);
  await page.keyboard.press("Home");
  assert.equal(await listWidth(), 220, `${engine}: Home sets list to minimum width (220px)`);
  assert.equal(await grip.getAttribute("aria-valuenow"), "220", `${engine}: Home updates aria-valuenow to 220`);
  await page.keyboard.press("End");
  assert.equal(await listWidth(), gripInit.expectedMax, `${engine}: End sets list to maximum width`);
  assert.equal(Number(await grip.getAttribute("aria-valuenow")), gripInit.expectedMax, `${engine}: End updates aria-valuenow to max`);
  await page.keyboard.press("Enter");
  assert.equal(await listWidth(), gripInit.width, `${engine}: Enter resets list width to stylesheet default`);
  assert.equal(Number(await grip.getAttribute("aria-valuenow")), gripInit.width, `${engine}: Enter updates aria-valuenow to default width`);
  assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem("list.width") ?? "null")), null, `${engine}: Enter clears saved list.width`);

  // 5b. Combobox ArrowDown/ArrowUp/Home/End DOM stability, "No matches" presentation role, Escape revert, non-strict Enter, and flipped fixed positioning.
  await Promise.all([
    page.waitForResponse((r) => new URL(r.url()).pathname === "/api/meta"),
    page.locator("#new-schedule").click(),
  ]);
  await page.locator("#editor[open]").waitFor();
  await atRest();
  await page.locator("#f-timezone").focus();
  await page.locator('#l-timezone li[role="option"]').first().waitFor();
  const comboResult = await page.evaluate(() => {
    const input = document.getElementById("f-timezone");
    const list = document.getElementById("l-timezone");
    if (!(input instanceof HTMLInputElement) || !list) throw new Error("Missing timezone combobox");
    const initialNodes = [...list.children];
    const startIdx = initialNodes.findIndex((li) => li.getAttribute("aria-selected") === "true");
    const send = (/** @type {string} */ key) => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
      const nodes = [...list.children];
      const idx = nodes.findIndex((li) => li.getAttribute("aria-selected") === "true");
      return {
        idx,
        sameNodes: nodes.length === initialNodes.length && nodes.every((n, i) => n === initialNodes[i]),
        descMatches: input.getAttribute("aria-activedescendant") === nodes[idx]?.id,
        selectedCount: nodes.filter((li) => li.getAttribute("aria-selected") === "true").length,
      };
    };
    const down = send("ArrowDown");
    const up = send("ArrowUp");
    const end = send("End");
    const home = send("Home");
    return { count: initialNodes.length, startIdx, down, up, end, home };
  });
  assert(comboResult.count > 10, `${engine}: timezone combobox lists many options (${comboResult.count})`);
  assert.equal(comboResult.down.sameNodes, true, `${engine}: Combobox ArrowDown keeps existing <li> node references intact`);
  assert.equal(comboResult.up.sameNodes, true, `${engine}: Combobox ArrowUp keeps existing <li> node references intact`);
  assert.equal(comboResult.end.sameNodes, true, `${engine}: Combobox End keeps existing <li> node references intact`);
  assert.equal(comboResult.home.sameNodes, true, `${engine}: Combobox Home keeps existing <li> node references intact`);
  assert.equal(comboResult.down.idx, Math.min(comboResult.startIdx + 1, comboResult.count - 1), `${engine}: Combobox ArrowDown advances selection`);
  assert.equal(comboResult.up.idx, comboResult.startIdx, `${engine}: Combobox ArrowUp restores selection`);
  assert.equal(comboResult.end.idx, comboResult.count - 1, `${engine}: Combobox End jumps to last option`);
  assert.equal(comboResult.home.idx, 0, `${engine}: Combobox Home jumps to first option`);
  assert.equal(comboResult.down.descMatches && comboResult.up.descMatches && comboResult.end.descMatches && comboResult.home.descMatches, true, `${engine}: Combobox arrow/Home/End update aria-activedescendant`);
  assert.equal(comboResult.down.selectedCount, 1, `${engine}: exactly one combobox option has aria-selected=true`);

  // Empty match state renders role="presentation".
  await page.locator("#f-timezone").fill("zzz-no-such-timezone");
  await page.locator("#l-timezone li.none").waitFor();
  assert.equal(await page.locator("#l-timezone li.none").getAttribute("role"), "presentation", `${engine}: Combobox "No matches" item carries role="presentation"`);
  assert.equal(await page.locator("#f-timezone").getAttribute("aria-activedescendant"), null, `${engine}: Combobox clears aria-activedescendant on empty matches`);

  // Escape reverts exact typed match instead of committing it, without closing #editor.
  const committedTz = await page.locator("#v-timezone").inputValue();
  const otherTz = committedTz === "America/New_York" ? "Europe/London" : "America/New_York";
  await page.locator("#f-timezone").fill(otherTz);
  await page.locator('#l-timezone li[role="option"]').first().waitFor();
  await page.keyboard.press("Escape");
  assert.equal(await page.locator("#editor").evaluate((d) => d instanceof HTMLDialogElement && d.open), true, `${engine}: Escape in open Combobox keeps #editor open`);
  assert.equal(await page.locator("#l-timezone").isHidden(), true, `${engine}: Escape closes Combobox listbox`);
  assert.equal(await page.locator("#f-timezone").inputValue(), committedTz, `${engine}: Escape reverts input value instead of committing exact typed match`);
  assert.equal(await page.locator("#v-timezone").inputValue(), committedTz, `${engine}: Escape preserves previously committed hidden value`);

  // Non-strict Combobox (#f-ref when Contents: read is absent) starts active=-1 so Enter keeps a custom prefix ref.
  h.fake.refusedReads.add("/repos/acme-labs/cli/branches");
  try {
    await page.locator("#f-org").selectOption("acme-labs");
    await page.locator("#f-repository").selectOption("acme-labs/cli");
    await page.locator("#h-ref", { hasText: "Grant the GitHub App Contents: read" }).waitFor();
    await page.locator("#f-ref").focus();
    await page.locator('#l-ref li[role="option"]').first().waitFor();
    assert.equal(await page.locator('#l-ref li[aria-selected="true"]').count(), 0, `${engine}: non-strict Combobox starts with no pre-selected option`);
    assert.equal(await page.locator("#f-ref").getAttribute("aria-activedescendant"), null, `${engine}: non-strict Combobox starts without aria-activedescendant`);
    await page.locator("#f-ref").fill("mai");
    await page.locator('#l-ref li[role="option"]', { hasText: "main" }).waitFor();
    assert.equal(await page.locator('#l-ref li[aria-selected="true"]').count(), 0, `${engine}: typing custom prefix keeps active=-1 in non-strict mode`);
    await page.keyboard.press("Enter");
    assert.equal(await page.locator("#l-ref").isHidden(), true, `${engine}: Enter closes non-strict Combobox`);
    assert.equal(await page.locator("#f-ref").inputValue(), "mai", `${engine}: Enter keeps custom typed ref instead of overwriting with matching branch`);
    assert.equal(await page.locator("#v-ref").inputValue(), "mai", `${engine}: hidden value holds custom typed ref`);
    await page.locator("#f-ref").fill("other-ref");
    await page.locator("#l-ref:not([hidden])").waitFor();
    await page.keyboard.press("Escape");
    assert.equal(await page.locator("#f-ref").inputValue(), "mai", `${engine}: Escape in non-strict Combobox reverts to committed custom ref`);
    assert.equal(await page.locator("#v-ref").inputValue(), "mai", `${engine}: Escape in non-strict Combobox reverts hidden value`);
  } finally {
    h.fake.refusedReads.delete("/repos/acme-labs/cli/branches");
  }

  // Fixed/top-layer positioning flips #l-timezone above #f-timezone at 594x368 without clipping inside .dialog-body.
  await page.setViewportSize({ width: 594, height: 368 });
  await page.locator("#f-timezone").evaluate((el) => el.scrollIntoView({ block: "end" }));
  await page.locator("#f-timezone").focus();
  await page.locator('#l-timezone li[role="option"]').first().waitFor();
  const tzGeom = await page.evaluate(() => {
    const input = document.getElementById("f-timezone");
    const list = document.getElementById("l-timezone");
    const body = document.querySelector("#editor .dialog-body");
    if (!input || !list || !body) throw new Error("Missing timezone layout elements");
    const ir = input.getBoundingClientRect();
    const lr = list.getBoundingClientRect();
    const br = body.getBoundingClientRect();
    return {
      position: getComputedStyle(list).position,
      popoverOpen: list.matches(":popover-open"),
      ir: { top: ir.top, bottom: ir.bottom, left: ir.left, right: ir.right },
      lr: { top: lr.top, bottom: lr.bottom, left: lr.left, right: lr.right, height: lr.height },
      br: { top: br.top, bottom: br.bottom },
    };
  });
  assert.equal(tzGeom.position, "fixed", `${engine}: Combobox listbox uses position: fixed`);
  assert.equal(tzGeom.popoverOpen, true, `${engine}: Combobox listbox renders in the top layer`);
  assert(tzGeom.lr.height >= 80, `${engine}: #l-timezone at 594x368 has usable height (${tzGeom.lr.height})`);
  assert(tzGeom.lr.top >= 0 && tzGeom.lr.bottom <= 368 && tzGeom.lr.left >= 0 && tzGeom.lr.right <= 594, `${engine}: #l-timezone stays inside 594x368 viewport`);
  assert(tzGeom.lr.bottom <= tzGeom.ir.top + 1, `${engine}: #l-timezone flips above #f-timezone when space below is tight (${tzGeom.lr.bottom} <= ${tzGeom.ir.top})`);
  await page.keyboard.press("Escape");
  await page.locator("#l-timezone").waitFor({ state: "hidden" });
  await page.locator("#editor .dialog-head button").first().click();
  await page.locator("#editor:not([open])").waitFor({ state: "attached" });

  // 5c. Single-pane splitPage forward/back focus transfer (and deep-link fallback to list heading).
  await page.setViewportSize({ width: 382, height: 580 });
  await page.goto(origin + "/");
  await page.locator("#schedule-list a").nth(1).waitFor();
  const secondRow = page.locator("#schedule-list a").nth(1);
  const secondHref = required(await secondRow.getAttribute("href"));
  await secondRow.focus();
  await page.keyboard.press("Enter");
  await page.locator("#detail .detail-title h2").waitFor({ state: "visible" });
  const forwardFocus = await page.evaluate(() => {
    const active = document.activeElement;
    return {
      tag: active?.tagName ?? null,
      inDetail: Boolean(active && document.getElementById("detail")?.contains(active)),
      tabIndex: active?.getAttribute("tabindex") ?? null,
    };
  });
  assert.equal(forwardFocus.tag, "H2", `${engine}: single-pane forward navigation focuses detail heading`);
  assert.equal(forwardFocus.inDetail, true, `${engine}: single-pane forward focus stays inside #detail`);
  assert.equal(forwardFocus.tabIndex, "-1", `${engine}: focused detail heading sets tabindex="-1"`);

  await page.locator("#detail .back").focus();
  await page.keyboard.press("Enter");
  await page.locator("#schedule-list").waitFor({ state: "visible" });
  const backFocus = await page.evaluate(() => {
    const active = document.activeElement;
    return {
      tag: active?.tagName ?? null,
      href: active instanceof HTMLAnchorElement ? active.pathname + active.search : null,
    };
  });
  assert.equal(backFocus.tag, "A", `${engine}: single-pane back navigation restores focus to row link`);
  assert.equal(backFocus.href, secondHref, `${engine}: single-pane back navigation focuses the previously selected row`);

  // Deep-linked detail with no prior row anchor falls back to the list heading instead of document.body.
  await page.goto(origin + secondHref);
  await page.locator("#detail .back").waitFor({ state: "visible" });
  await page.locator("#detail .back").focus();
  await page.keyboard.press("Enter");
  await page.locator("#schedule-list").waitFor({ state: "visible" });
  const fallbackFocus = await page.evaluate(() => ({
    id: document.activeElement?.id ?? null,
    tag: document.activeElement?.tagName ?? null,
    tabIndex: document.activeElement?.getAttribute("tabindex") ?? null,
  }));
  assert.equal(fallbackFocus.id, "schedules-heading", `${engine}: single-pane deep-link back falls back to list heading`);
  assert.equal(fallbackFocus.tabIndex, "-1", `${engine}: fallback list heading sets tabindex="-1"`);

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.waitForFunction(() => document.documentElement.dataset.side === "full");
  await atRest();

  // 6. Schedules: no aria-live on #detail, skeleton aria-busy, tooltips, and active vs revoked creator token links.
  const cronHold = await holdRoute(page, (url) => url.pathname === "/api/cron-preview");
  const occHold = await holdRoute(page, (url) => url.pathname === "/api/occurrences");
  await page.goto(origin + "/");
  await page.locator("#detail .block ol.rows").waitFor();
  await Promise.all([cronHold.route, occHold.route]);
  assert.equal(await page.locator("#detail").getAttribute("aria-live"), null, `${engine}: Schedules #detail must not set aria-live`);
  assert.equal(await page.locator("#detail .block ol.rows").getAttribute("aria-busy"), "true", `${engine}: Schedules upcomingList sets aria-busy="true" while loading`);
  assert.equal(await page.locator("#detail ol.timeline").getAttribute("aria-busy"), "true", `${engine}: Schedules timeline sets aria-busy="true" while loading`);
  await Promise.all([cronHold.release(), occHold.release()]);
  await page.locator('#detail .block ol.rows[aria-busy="false"]').waitFor();
  await page.locator('#detail ol.timeline[aria-busy="false"]').waitFor();

  const scheduleTitles = await page.evaluate(() => {
    const row = [...document.querySelectorAll("#schedule-list a")].find((a) => a.textContent?.includes("API nightly"));
    const h2 = document.querySelector("#detail .detail-title h2");
    const sub = document.querySelector("#detail .detail-title .sub");
    return {
      rowTitle: row?.getAttribute("title") ?? "",
      h2Text: h2?.textContent?.trim() ?? "",
      h2Title: h2?.getAttribute("title") ?? "",
      subText: sub?.textContent?.trim() ?? "",
      subTitle: sub?.getAttribute("title") ?? "",
    };
  });
  assert(scheduleTitles.rowTitle.includes("API nightly") && scheduleTitles.rowTitle.includes("example-org/api"), `${engine}: Schedule row title includes full row identity`);
  assert.equal(scheduleTitles.h2Title, scheduleTitles.h2Text, `${engine}: Schedules detailHead h2 sets full text in title`);
  assert.equal(scheduleTitles.subTitle, scheduleTitles.subText, `${engine}: Schedules detailHead .sub sets full text in title`);

  await page.locator("#schedule-list a", { hasText: "Web smoke test" }).click();
  await page.locator("#detail .detail-title h2", { hasText: "Web smoke test" }).waitFor();
  const activeCreatorHref = required(await page.locator('#detail dl.facts div:has(> dt:text-is("Created by")) dd a').getAttribute("href"));
  assert.match(activeCreatorHref, /^\/tokens\?token=\d+$/, `${engine}: Active creator token links directly via /tokens?token=<id>`);
  await page.locator('#detail dl.facts div:has(> dt:text-is("Created by")) dd a').click();
  await page.locator("#detail .detail-title h2", { hasText: "nightly-bot" }).waitFor();
  const tokenTitles = await page.evaluate(() => {
    const row = [...document.querySelectorAll("#token-list a")].find((a) => a.textContent?.includes("nightly-bot"));
    const h2 = document.querySelector("#detail .detail-title h2");
    const sub = document.querySelector("#detail .detail-title .sub");
    return {
      rowTitle: row?.getAttribute("title") ?? "",
      h2Title: h2?.getAttribute("title") ?? "",
      subTitle: sub?.getAttribute("title") ?? "",
    };
  });
  assert(tokenTitles.rowTitle.includes("nightly-bot") && tokenTitles.rowTitle.includes("permission"), `${engine}: Token row title includes full row identity`);
  assert.equal(tokenTitles.h2Title, "nightly-bot", `${engine}: Tokens detailHead h2 sets title`);
  assert(tokenTitles.subTitle.startsWith("Created "), `${engine}: Tokens detailHead .sub sets title`);

  const createdTok = await h.call("POST", "/api/tokens", { name: "ephemeral-creator", permissions: { create: true }, repositories: null, limits: {} });
  const tempSched = await h.call("POST", "/api/schedules", {
    name: "Revoked creator check", repository: "example-org/api", workflow: "nightly.yml", ref: "main", inputs: {}, cron: "0 4 * * *", timezone: "UTC",
  }, { authorization: `Bearer ${createdTok.body.secret}` });
  try {
    await h.call("DELETE", `/api/tokens/${createdTok.body.token.id}`);
    await page.goto(`${origin}/?schedule=${tempSched.body.schedule.id}`);
    await page.locator("#detail .detail-title h2", { hasText: "Revoked creator check" }).waitFor();
    const revokedCreator = await page.locator('#detail dl.facts div:has(> dt:text-is("Created by")) dd').evaluate((dd) => ({
      text: dd.textContent?.trim() ?? "",
      links: dd.querySelectorAll("a").length,
    }));
    assert.equal(revokedCreator.links, 0, `${engine}: Revoked creator token must render plain text without a dead link`);
    assert.equal(revokedCreator.text, "Token ephemeral-creator (revoked)", `${engine}: Revoked creator token text`);
  } finally {
    await h.call("DELETE", `/api/schedules/${tempSched.body.schedule.id}`);
  }

  // 7. Runs: no aria-live on #detail, loading detailHead aria-busy + heading, decorative job dot, tooltips, .sr-only spacing, and Commit link.
  const webRun = required(h.fake.runs.find((r) => r.repository === "example-org/web"));
  await page.evaluate(() => localStorage.removeItem("runs.view"));
  const runsListHold = await holdRoute(page, (url) => url.pathname === "/api/runs" && url.searchParams.get("repository") === "example-org/web");
  const runDetailHold = await holdRoute(page, (url) => url.pathname === `/api/runs/${webRun.id}`);
  await page.goto(`${origin}/runs?repository=example-org/web&run=${webRun.id}`);
  await page.locator("#detail .detail-head").waitFor();
  assert.equal(await page.locator("#detail").getAttribute("aria-live"), null, `${engine}: Runs #detail must not set aria-live`);
  const loadingHead = await page.locator("#detail .detail-head").evaluate((head) => ({
    ariaBusy: head.getAttribute("aria-busy"),
    h2Text: head.querySelector("h2")?.textContent?.trim() ?? "",
  }));
  assert.equal(loadingHead.ariaBusy, "true", `${engine}: Runs loading detailHead sets aria-busy="true"`);
  assert(loadingHead.h2Text.length > 0, `${engine}: Runs loading detailHead h2 has non-empty accessible loading text`);
  await Promise.all([runsListHold.release(), runDetailHold.release()]);
  await page.locator("#detail .job").first().waitFor();
  await readsFinished(page);
  const loadedRun = (await h.call("GET", `/api/runs/${webRun.id}?repository=example-org/web`)).body.run;

  const runsA11y = await page.evaluate(() => {
    const head = document.querySelector("#detail .detail-head");
    const h2 = head?.querySelector("h2");
    const sub = head?.querySelector(".sub");
    const row = document.querySelector("#run-list a");
    const jobSummary = document.querySelector("#detail .job summary");
    const jobDot = jobSummary?.querySelector(".dot");
    const jobStrong = jobSummary?.querySelector("strong");
    const stepRow = document.querySelector("#detail .job .rows li");
    const stepSr = stepRow?.querySelector(".sr-only");
    const stepLabel = stepRow?.querySelector(".label");
    const commitLink = document.querySelector('#detail dl.facts div:has(> dt) dd a[target="_blank"]');
    return {
      headBusy: head?.getAttribute("aria-busy"),
      h2Title: h2?.getAttribute("title") ?? "",
      subTitle: sub?.getAttribute("title") ?? "",
      rowTitle: row?.getAttribute("title") ?? "",
      jobSummarySrCount: jobSummary?.querySelectorAll(".sr-only").length ?? -1,
      jobDotHidden: jobDot?.getAttribute("aria-hidden"),
      jobStrongTitle: jobStrong?.getAttribute("title") ?? "",
      stepSrText: stepSr?.textContent ?? "",
      stepLabelText: stepLabel?.textContent?.trim() ?? "",
      stepLabelTitle: stepLabel?.getAttribute("title") ?? "",
      commitHref: commitLink?.getAttribute("href") ?? "",
      commitRel: commitLink?.getAttribute("rel") ?? "",
    };
  });
  assert.equal(runsA11y.headBusy, "false", `${engine}: Runs detailHead sets aria-busy="false" once loaded`);
  assert(runsA11y.h2Title.length > 0, `${engine}: Runs detailHead h2 sets title`);
  assert(runsA11y.subTitle.includes(" · "), `${engine}: Runs detailHead .sub sets separated full text in title`);
  assert(runsA11y.rowTitle.includes("example-org/web"), `${engine}: runItem title includes workflow and repository`);
  assert.equal(runsA11y.jobSummarySrCount, 0, `${engine}: jobSection decorative dot must not duplicate badge status in .sr-only`);
  assert.equal(runsA11y.jobDotHidden, "true", `${engine}: jobSection decorative dot is aria-hidden`);
  assert(runsA11y.jobStrongTitle.length > 0, `${engine}: jobSection job name sets title`);
  assert(runsA11y.stepSrText.endsWith(" "), `${engine}: toneDot .sr-only includes trailing whitespace separator`);
  assert.equal(runsA11y.stepLabelTitle, runsA11y.stepLabelText, `${engine}: job step .label sets full text in title`);
  assert(runsA11y.commitHref.endsWith(`/example-org/web/commit/${loadedRun.sha}`), `${engine}: Runs Commit fact links to GitHub commit (${runsA11y.commitHref})`);
  assert.equal(runsA11y.commitRel, "noopener noreferrer", `${engine}: Runs Commit link uses externalLink rel`);

  // 8. Releases: #d-hero aria-busy, !tag All runs link, row/commit/header tooltips, markEl spacing, and remove settling.
  await page.evaluate(() => localStorage.removeItem("releases.views"));
  const releaseHold = await holdRoute(page, (url) => url.pathname === "/api/releases" && url.searchParams.get("repository") === "acme-labs/docs");
  await page.goto(origin + "/releases?repository=acme-labs/docs");
  await releaseHold.route;
  assert.equal(await page.locator("#d-hero").getAttribute("aria-busy"), "true", `${engine}: Releases #d-hero sets aria-busy="true" while loading`);
  await releaseHold.release();
  await page.locator('#d-hero[aria-busy="false"]').waitFor();
  await readsFinished(page);

  await page.goto(origin + "/releases?repository=acme-labs/site");
  await page.locator("#d-runs a").first().waitFor();
  await readsFinished(page);

  const releasesCheck = await page.evaluate(() => {
    const siteRow = [...document.querySelectorAll("#release-list a")].find((a) => a.textContent?.includes("site"));
    const mobileName = [...document.querySelectorAll("#release-list a .name")].find((n) => n.textContent?.includes("mobile"));
    const allRuns = document.querySelector('#d-runs a[href="/runs?repository=acme-labs%2Fsite"]');
    const commitLabel = document.querySelector("#d-commits .rows .label");
    const h2 = document.querySelector("#d-head h2");
    const sub = document.querySelector("#d-head .sub");
    return {
      siteRowTitle: siteRow?.getAttribute("title") ?? "",
      mobileMarkSr: mobileName?.querySelector(".mark .sr-only")?.textContent ?? "",
      hasAllRunsWhenUntagged: Boolean(allRuns?.checkVisibility()),
      commitLabelText: commitLabel?.textContent?.trim() ?? "",
      commitLabelTitle: commitLabel?.getAttribute("title") ?? "",
      h2Title: h2?.getAttribute("title") ?? "",
      subTitle: sub?.getAttribute("title") ?? "",
    };
  });
  assert(releasesCheck.siteRowTitle.includes("site") && releasesCheck.siteRowTitle.includes("acme-labs"), `${engine}: Release row title includes repository name and owner`);
  assert(releasesCheck.mobileMarkSr.startsWith(" "), `${engine}: markEl .sr-only includes leading whitespace separator`);
  assert.equal(releasesCheck.hasAllRunsWhenUntagged, true, `${engine}: Releases keeps "All runs" link visible when !tag`);
  assert.equal(releasesCheck.commitLabelTitle, releasesCheck.commitLabelText, `${engine}: Unreleased commit .label sets full text in title`);
  assert.equal(releasesCheck.h2Title, "site", `${engine}: Releases detailHead h2 sets title`);
  assert(releasesCheck.subTitle.includes("acme-labs"), `${engine}: Releases detailHead .sub sets title`);

  // Removing a repository on a wide screen settles immediately onto the next remaining repository.
  await page.getByRole("button", { name: "Remove from Releases" }).click();
  await page.locator("#ask[open]").waitFor();
  await page.locator("#ask-submit", { hasText: "Remove" }).click();
  await page.waitForFunction(() => {
    const repo = new URL(location.href).searchParams.get("repository");
    return Boolean(repo && repo !== "acme-labs/site");
  });
  await readsFinished(page);
  assert.equal(await page.locator("#detail").evaluate((el) => el.classList.contains("idle")), false, `${engine}: Removing a release repository settles wide pane onto the next repository instead of idle`);
  assert.equal(await page.locator("#release").isVisible(), true, `${engine}: Next repository detail is visible after removal`);

  // 9. tick() 1-second duration updates produce zero childList mutations on document.body, and unchanged 60s ticks produce zero .mark title mutations.
  const timedContext = await browser.newContext({ isMobile: true, hasTouch: true, colorScheme: "dark" });
  try {
    const timedPage = await timedContext.newPage();
    await timedPage.setViewportSize({ width: 1440, height: 900 });
    await signInPage(timedPage, origin, { waitForDetail: true });
    const fixedNow = Date.parse("2026-11-02T12:00:00Z");
    await installPausedClock(timedPage, fixedNow, 0);
    const connected = waitForEvents(timedPage);
    await timedPage.goto(origin + "/");
    await Promise.all([
      connected,
      timedPage.locator('#detail .block ol.rows[aria-busy="false"]').waitFor(),
      timedPage.locator('#detail ol.timeline[aria-busy="false"]').waitFor(),
    ]);
    await timedPage.evaluate((baseMs) => {
      const durationNode = document.createElement("span");
      durationNode.id = "tick-probe-duration";
      durationNode.dataset.since = new Date(baseMs).toISOString();
      durationNode.textContent = "0s";
      const mark = document.createElement("span");
      mark.id = "tick-probe-mark";
      mark.className = "mark";
      const sr = document.createElement("span");
      sr.className = "sr-only";
      const until = document.createElement("span");
      until.dataset.until = new Date(baseMs + 2 * 3600_000 + 1800_000).toISOString();
      until.textContent = "in 2h";
      sr.append(" Auto-patch ", until, " ");
      mark.append(sr);
      mark.title = (sr.textContent ?? "").trim();
      document.body.append(durationNode, mark);
    }, fixedNow);
    await timedPage.evaluate(async () => {
      await Promise.resolve();
      const state = { childList: 0, title: 0 };
      const observer = new MutationObserver((records) => {
        for (const r of records) {
          if (r.type === "childList") state.childList++;
          if (r.type === "attributes" && r.attributeName === "title") state.title++;
        }
      });
      observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["title"] });
      /** @type {any} */ (window).__tickProbe = { state, observer };
    });
    await timedPage.clock.runFor(1_000);
    await timedPage.clock.runFor(1_000);
    const afterSeconds = await timedPage.evaluate(() => ({
      text: document.getElementById("tick-probe-duration")?.textContent ?? "",
      childList: /** @type {any} */ (window).__tickProbe.state.childList,
    }));
    assert.equal(afterSeconds.text, "2s", `${engine}: 1-second duration tick advances text to 2s`);
    assert.equal(afterSeconds.childList, 0, `${engine}: 1-second duration ticks produce zero childList mutations on document.body`);
    await timedPage.clock.runFor(60_000);
    const afterMinute = await timedPage.evaluate(() => {
      const probe = /** @type {any} */ (window).__tickProbe;
      probe.observer.disconnect();
      return {
        text: document.getElementById("tick-probe-duration")?.textContent ?? "",
        childList: probe.state.childList,
        title: probe.state.title,
      };
    });
    assert.equal(afterMinute.text, "1m 02s", `${engine}: duration continues advancing across 60s tick`);
    assert.equal(afterMinute.childList, 0, `${engine}: relative and duration ticks produce zero childList mutations`);
    assert.equal(afterMinute.title, 0, `${engine}: unchanged .mark title produces zero attribute mutations`);
  } finally {
    await timedContext.close();
  }
}

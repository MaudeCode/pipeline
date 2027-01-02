import assert from "node:assert/strict";
import { holdRoute, required } from "./browser-helpers.mjs";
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

/** A job's log buttons sit outside its `<summary>`, so using one never folds the job, whether the log loads or fails.
 * @param {import("./browser-helpers.mjs").Demo} demo */
export async function checkRunJobs({ origin, page }) {
  await page.setViewportSize({ width: 1440, height: 900 });
  await trackReads(page);
  await page.goto(origin + "/runs?repository=example-org/api");
  await page.locator("#run-list a", { hasText: "CI on main" }).first().click();
  await page.locator("#detail .job").first().waitFor();
  await readsFinished(page);
  await assertBlocksLabelled(page, "#detail", `/runs`);

  const buildJob = page.locator("#detail .job", { hasText: "build" });
  const lintJob = page.locator("#detail .job", { hasText: "lint" });
  /** @param {import("playwright-core").Locator} job */
  const jobOpen = (job) => job.evaluate((node) => (node instanceof HTMLDetailsElement ? node : node.querySelector("details"))?.open ?? false);

  assert.equal(await jobOpen(buildJob), true, `failed build job starts open`);
  assert.equal(await jobOpen(lintJob), false, `passing lint job starts closed`);
  assert.match(required(await page.locator("#detail .block-head .muted").first().textContent()), /2 of 2 done · 1 failed/, `the jobs' tally`);
  await lintJob.locator("summary strong").click();
  assert.equal(await jobOpen(lintJob), true, `a job opens to its steps`);
  assert.equal(await page.locator("#detail .job summary button").count(), 0, `log buttons must not be nested inside <summary>`);

  const logHold = await holdRoute(page, "**/api/jobs/*/log*");
  await buildJob.getByRole("button", { name: "Show log" }).click();
  const logRoute = await logHold.route;
  assert.equal(await jobOpen(buildJob), true, `clicking Show log on an open job must not collapse <details> while fetching`);
  await logRoute.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: "Log unavailable" }) });
  await page.locator("#status:popover-open", { hasText: "Log unavailable" }).waitFor();
  assert.equal(await jobOpen(buildJob), true, `failed log fetch must leave open job open`);
  await page.locator("#status").click();
  await page.locator("#status:not(:popover-open)").waitFor({ state: "attached" });

  await buildJob.getByRole("button", { name: "Show log" }).click();
  await page.locator("#detail pre.log").waitFor();
  assert(await page.locator("#detail pre.log").evaluate((el) => el.textContent.includes("Error: tests failed") && el.scrollTop > 0), `the log opens at its end`);
  assert.equal(await jobOpen(buildJob), true, `build job remains open once log loads`);
  assert.equal(await page.locator("#detail .job summary button").count(), 0, `Hide log button must not be nested inside <summary>`);
  await buildJob.getByRole("button", { name: "Hide log" }).click();
  await page.locator("#detail pre.log").waitFor({ state: "detached" });
  assert.equal(await jobOpen(buildJob), true, `clicking Hide log must leave job open`);
}

/** The token editor's repository picker: an organization's checkbox takes all its repositories without opening or folding its group.
 * @param {import("./browser-helpers.mjs").Demo} demo */
export async function checkTokenEditor({ origin, page, atRest }) {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(origin + "/tokens");
  await page.locator("#token-list a").first().waitFor();
  await page.locator("#detail section.block").first().waitFor();
  await assertBlocksLabelled(page, "#detail", `/tokens`);

  await page.locator("#new-token").click();
  await page.locator("#editor[open]").waitFor();
  await atRest();

  const table = page.getByRole("table", { name: "On schedules" });
  assert.equal(await table.getByRole("rowheader").count(), 6, `each scoped permission heads its row`);

  await page.locator('input[name="scope"][value="selected"]').check();
  await page.locator('#repository-list input[aria-label^="All repositories in "]').first().waitFor();
  assert.equal(await page.locator("#repository-list summary input").count(), 0, `org checkbox must not be nested inside <summary>`);

  const firstOrg = page.locator('#repository-list input[aria-label^="All repositories in "]').first();
  const firstDetails = page.locator("#repository-list details").first();
  assert.equal(await firstDetails.evaluate((d) => d instanceof HTMLDetailsElement && d.open), false, `org group starts closed when unselected`);

  await firstOrg.click();
  assert.equal(await firstOrg.isChecked(), true, `org checkbox checks`);
  assert.equal(await firstDetails.evaluate((d) => d instanceof HTMLDetailsElement && d.open), false, `checking org checkbox must not open <details>`);
  assert.equal(await firstDetails.locator('input[name="repositories"]:not(:checked)').count(), 0, `checking org checkbox checks all repositories in that org`);

  await firstOrg.click();
  assert.equal(await firstOrg.isChecked(), false, `org checkbox unchecks`);
  assert.equal(await firstDetails.evaluate((d) => d instanceof HTMLDetailsElement && d.open), false, `unchecking org checkbox must not open <details>`);
  assert.equal(await firstDetails.locator('input[name="repositories"]:checked').count(), 0, `unchecking org checkbox unchecks all repositories in that org`);

  await firstDetails.locator("summary").click();
  assert.equal(await firstDetails.evaluate((d) => d instanceof HTMLDetailsElement && d.open), true, `clicking <summary> opens org <details>`);
  await firstOrg.click();
  assert.equal(await firstDetails.evaluate((d) => d instanceof HTMLDetailsElement && d.open), true, `checking org checkbox while open must not collapse <details>`);

  // Filtering keeps the matching organization, says when none match, and gives them all back.
  const search = page.locator('#repository-list input[type="search"]');
  const orgs = async () => Promise.all(["example-org", "acme-labs"].map((org) => page.locator(`#repository-list input[aria-label="All repositories in ${org}"]`).isVisible()));
  await search.fill("cli");
  assert.deepEqual(await orgs(), [false, true], `filtering keeps only the matching organization`);
  await search.fill("zzz-no-match");
  await page.locator("#repository-list .none").waitFor({ state: "visible" });
  assert.deepEqual(await orgs(), [false, false], `a filter nothing matches hides every organization`);
  await search.fill("");
  assert.deepEqual(await orgs(), [true, true], `clearing the filter restores every organization`);
  assert.equal(await page.locator("#repository-list .none").isVisible(), false, `the no-match line goes with the filter`);
}

/** The Custom version is chosen by click, by focus and by arrow keys, and the arrows do not get stuck in its text field.
 * @param {import("./browser-helpers.mjs").Demo} demo */
export async function checkReleaseVersions({ origin, page }) {
  await page.setViewportSize({ width: 1440, height: 900 });
  await trackReads(page);
  await page.goto(origin + "/releases?repository=example-org/api");
  await page.locator("#cut-button:not([disabled])").waitFor();
  await readsFinished(page);
  await assertBlocksLabelled(page, "#release", `/releases`);

  const majorRadio = page.locator('.versions input[name="bump"][value="major"]');
  const customRadio = page.locator('.versions input[name="bump"][value="custom"]');
  await page.locator(".versions label", { hasText: "Major" }).click();
  await majorRadio.focus();
  await page.keyboard.press("ArrowRight");
  assert.equal(await customRadio.isChecked(), true, `ArrowRight from Major selects Custom`);
  assert.equal(await page.evaluate(() => document.activeElement?.id), "f-bump-custom", `ArrowRight onto Custom must keep focus on the radio instead of trapping in #f-tag`);
  await page.keyboard.press("ArrowLeft");
  assert.equal(await majorRadio.isChecked(), true, `ArrowLeft from Custom moves back to Major`);
  assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("value")), "major", `ArrowLeft returns focus to Major radio`);

  await page.locator('.versions label[for="f-bump-custom"]').click();
  assert.equal(await customRadio.isChecked(), true, `clicking Custom label selects Custom`);
  assert.equal(await page.evaluate(() => document.activeElement?.id), "f-tag", `clicking Custom label focuses #f-tag for immediate typing`);
  await page.keyboard.type("v1.5.0-rc.2");
  assert.equal(await page.locator("#cut-button").textContent(), "Cut v1.5.0-rc.2", `typing after clicking Custom updates the cut button`);

  await page.locator(".versions label", { hasText: "Patch" }).click();
  await page.locator("#f-tag").focus();
  assert.equal(await customRadio.isChecked(), true, `focusing #f-tag selects Custom`);
}

/** A dispatch's reason in History unfolds from the keyboard.
 * @param {import("./browser-helpers.mjs").Demo} demo */
export async function checkHistoryReasons({ origin, page }) {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(origin + "/history");
  await page.locator("#history .timeline li").first().waitFor();
  assert.equal(await page.locator('.filter-chips[role="group"][aria-label="Active filters"]').count(), 1, `the active filters are a named group`);

  // Dispatch timeline .sub renders as a keyboard-accessible button toggling .open and aria-expanded.
  const dispatchSub = page.locator("#history .timeline li .who .sub").first();
  const subMeta = await dispatchSub.evaluate((node) => ({
    tag: node.tagName,
    type: node.getAttribute("type"),
    expanded: node.getAttribute("aria-expanded"),
    cursor: getComputedStyle(node).cursor,
    open: node.classList.contains("open"),
  }));
  assert.equal(subMeta.tag, "BUTTON", `dispatch reason .sub must be a <button>`);
  assert.equal(subMeta.type, "button", `dispatch reason .sub must have type="button"`);
  assert.equal(subMeta.expanded, "false", `dispatch reason .sub starts with aria-expanded="false"`);
  assert.equal(subMeta.cursor, "pointer", `dispatch reason .sub has pointer cursor`);
  assert.equal(subMeta.open, false, `dispatch reason .sub starts collapsed`);
  await dispatchSub.focus();
  await page.keyboard.press("Enter");
  assert.equal(await dispatchSub.getAttribute("aria-expanded"), "true", `Enter expands dispatch reason .sub`);
  assert.equal(await dispatchSub.evaluate((node) => node.classList.contains("open")), true, `Enter adds .open to dispatch reason .sub`);
  await page.keyboard.press("Space");
  assert.equal(await dispatchSub.getAttribute("aria-expanded"), "false", `Space collapses dispatch reason .sub`);
  assert.equal(await dispatchSub.evaluate((node) => node.classList.contains("open")), false, `Space removes .open from dispatch reason .sub`);
}

/** The sidebar says its links' names and the review count, and folded to a rail it keeps the site's name and heading.
 * @param {import("./browser-helpers.mjs").Demo} demo */
export async function checkSidebarNames({ origin, page }) {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(origin + "/");
  await page.getByRole("link", { name: /^History\s+\d+\s+waiting for review$/ }).waitFor();

  await page.setViewportSize({ width: 951, height: 585 });
  await page.goto(origin + "/");
  await page.locator("#schedule-list a").first().waitFor();
  assert.equal(await page.evaluate(() => document.documentElement.dataset.side), "rail", `951px viewport renders sidebar as rail`);
  assert.equal(await page.getByRole("link", { name: "Pipeline" }).count(), 1, `rail .brand exposes accessible link name "Pipeline"`);
  assert.equal(await page.getByRole("heading", { level: 1, name: "Pipeline" }).count(), 1, `rail page retains an accessible <h1>`);
}

/** The edge between list and detail resizes from the keyboard, says its value and resets.
 * @param {import("./browser-helpers.mjs").Demo} demo */
export async function checkListGrip({ origin, page, atRest }) {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(origin + "/");
  await page.locator("#schedule-list a").first().waitFor();
  await atRest();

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
  assert.equal(gripInit.tabIndex, "0", `.grip must be keyboard focusable (tabindex="0")`);
  assert(gripInit.listId.length > 0 && gripInit.controls === gripInit.listId, `.grip aria-controls must reference .list-pane id`);
  assert.equal(gripInit.min, 220, `.grip aria-valuemin is 220`);
  assert.equal(gripInit.max, gripInit.expectedMax, `.grip aria-valuemax matches split container width - 360`);
  assert.equal(gripInit.now, gripInit.width, `.grip aria-valuenow matches current list width`);

  await grip.focus();
  await page.keyboard.press("ArrowRight");
  const listWidth = () => page.locator(".list-pane").evaluate((el) => Math.round(el.getBoundingClientRect().width));
  assert.equal(await listWidth(), gripInit.width + 20, `ArrowRight widens list by 20px`);
  assert.equal(Number(await grip.getAttribute("aria-valuenow")), gripInit.width + 20, `ArrowRight updates aria-valuenow`);
  await atRest();
  const focusIndicator = await grip.evaluate((el) => {
    const after = getComputedStyle(el, "::after");
    return { visible: el.matches(":focus-visible"), width: after.width, bg: after.backgroundColor };
  });
  assert.equal(focusIndicator.visible, true, `keyboard interaction activates :focus-visible on .grip`);
  assert.equal(focusIndicator.width, "3px", `.grip:focus-visible::after renders 3px indicator`);
  assert.notEqual(focusIndicator.bg, "rgba(0, 0, 0, 0)", `.grip:focus-visible::after renders visible accent color`);
  await page.keyboard.press("Shift+ArrowRight");
  assert.equal(await listWidth(), gripInit.width + 80, `Shift+ArrowRight widens list by 60px`);
  await page.keyboard.press("ArrowLeft");
  assert.equal(await listWidth(), gripInit.width + 60, `ArrowLeft narrows list by 20px`);
  await page.keyboard.press("Shift+ArrowLeft");
  assert.equal(await listWidth(), gripInit.width, `Shift+ArrowLeft narrows list by 60px`);
  await page.keyboard.press("Home");
  assert.equal(await listWidth(), 220, `Home sets list to minimum width (220px)`);
  assert.equal(await grip.getAttribute("aria-valuenow"), "220", `Home updates aria-valuenow to 220`);
  await page.keyboard.press("End");
  assert.equal(await listWidth(), gripInit.expectedMax, `End sets list to maximum width`);
  assert.equal(Number(await grip.getAttribute("aria-valuenow")), gripInit.expectedMax, `End updates aria-valuenow to max`);
  await page.keyboard.press("Enter");
  assert.equal(await listWidth(), gripInit.width, `Enter resets list width to stylesheet default`);
  assert.equal(Number(await grip.getAttribute("aria-valuenow")), gripInit.width, `Enter updates aria-valuenow to default width`);
  assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem("list.width") ?? "null")), null, `Enter clears saved list.width`);
}

/** Open the New schedule editor. @param {import("./browser-helpers.mjs").Demo} demo */
async function openEditor({ origin, page, atRest }) {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(origin + "/");
  await page.locator("#schedule-list a").first().waitFor();
  await Promise.all([
    page.waitForResponse((r) => new URL(r.url()).pathname === "/api/meta"),
    page.locator("#new-schedule").click(),
  ]);
  await page.locator("#editor[open]").waitFor();
  await atRest();
}

/** The time zone list follows the keyboard, says when nothing matches, and Escape gives the saved choice back without closing the editor.
 * @param {import("./browser-helpers.mjs").Demo} demo */
export async function checkComboboxKeys(demo) {
  const { page } = demo;
  await openEditor(demo);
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
  assert(comboResult.count > 10, `timezone combobox lists many options (${comboResult.count})`);
  assert.equal(comboResult.down.sameNodes, true, `Combobox ArrowDown keeps existing <li> node references intact`);
  assert.equal(comboResult.up.sameNodes, true, `Combobox ArrowUp keeps existing <li> node references intact`);
  assert.equal(comboResult.end.sameNodes, true, `Combobox End keeps existing <li> node references intact`);
  assert.equal(comboResult.home.sameNodes, true, `Combobox Home keeps existing <li> node references intact`);
  assert.equal(comboResult.down.idx, Math.min(comboResult.startIdx + 1, comboResult.count - 1), `Combobox ArrowDown advances selection`);
  assert.equal(comboResult.up.idx, comboResult.startIdx, `Combobox ArrowUp restores selection`);
  assert.equal(comboResult.end.idx, comboResult.count - 1, `Combobox End jumps to last option`);
  assert.equal(comboResult.home.idx, 0, `Combobox Home jumps to first option`);
  assert.equal(comboResult.down.descMatches && comboResult.up.descMatches && comboResult.end.descMatches && comboResult.home.descMatches, true, `Combobox arrow/Home/End update aria-activedescendant`);
  assert.equal(comboResult.down.selectedCount, 1, `exactly one combobox option has aria-selected=true`);

  // Empty match state renders role="presentation".
  await page.locator("#f-timezone").fill("zzz-no-such-timezone");
  await page.locator("#l-timezone li.none").waitFor();
  assert.equal(await page.locator("#l-timezone li.none").getAttribute("role"), "presentation", `Combobox "No matches" item carries role="presentation"`);
  assert.equal(await page.locator("#f-timezone").getAttribute("aria-activedescendant"), null, `Combobox clears aria-activedescendant on empty matches`);

  // Escape reverts exact typed match instead of committing it, without closing #editor.
  const committedTz = await page.locator("#v-timezone").inputValue();
  const otherTz = committedTz === "America/New_York" ? "Europe/London" : "America/New_York";
  await page.locator("#f-timezone").fill(otherTz);
  await page.locator('#l-timezone li[role="option"]').first().waitFor();
  await page.keyboard.press("Escape");
  assert.equal(await page.locator("#editor").evaluate((d) => d instanceof HTMLDialogElement && d.open), true, `Escape in open Combobox keeps #editor open`);
  assert.equal(await page.locator("#l-timezone").isHidden(), true, `Escape closes Combobox listbox`);
  assert.equal(await page.locator("#f-timezone").inputValue(), committedTz, `Escape reverts input value instead of committing exact typed match`);
  assert.equal(await page.locator("#v-timezone").inputValue(), committedTz, `Escape preserves previously committed hidden value`);
}

/** Where GitHub will not list branches, a typed ref is kept as it is.
 * @param {import("./browser-helpers.mjs").Demo} demo */
export async function checkComboboxFreeText(demo) {
  const { page, h } = demo;
  await openEditor(demo);
  h.fake.refusedReads.add("/repos/acme-labs/cli/branches");
  await page.locator("#f-org").selectOption("acme-labs");
  await page.locator("#f-repository").selectOption("acme-labs/cli");
  await page.locator("#h-ref", { hasText: "Grant the GitHub App Contents: read" }).waitFor();
  await page.locator("#f-ref").focus();
  await page.locator('#l-ref li[role="option"]').first().waitFor();
  assert.equal(await page.locator('#l-ref li[aria-selected="true"]').count(), 0, `non-strict Combobox starts with no pre-selected option`);
  assert.equal(await page.locator("#f-ref").getAttribute("aria-activedescendant"), null, `non-strict Combobox starts without aria-activedescendant`);
  await page.locator("#f-ref").fill("mai");
  await page.locator('#l-ref li[role="option"]', { hasText: "main" }).waitFor();
  assert.equal(await page.locator('#l-ref li[aria-selected="true"]').count(), 0, `typing custom prefix keeps active=-1 in non-strict mode`);
  await page.keyboard.press("Enter");
  assert.equal(await page.locator("#l-ref").isHidden(), true, `Enter closes non-strict Combobox`);
  assert.equal(await page.locator("#f-ref").inputValue(), "mai", `Enter keeps custom typed ref instead of overwriting with matching branch`);
  assert.equal(await page.locator("#v-ref").inputValue(), "mai", `hidden value holds custom typed ref`);
  await page.locator("#f-ref").fill("other-ref");
  await page.locator("#l-ref:not([hidden])").waitFor();
  await page.keyboard.press("Escape");
  assert.equal(await page.locator("#f-ref").inputValue(), "mai", `Escape in non-strict Combobox reverts to committed custom ref`);
  assert.equal(await page.locator("#v-ref").inputValue(), "mai", `Escape in non-strict Combobox reverts hidden value`);
}

/** The time zone list stays on the screen: above its input where there is no room below, and at the edge while its input is scrolled out of view.
 * @param {import("./browser-helpers.mjs").Demo} demo */
export async function checkComboboxPlace(demo) {
  const { page } = demo;
  await openEditor(demo);
  await page.setViewportSize({ width: 594, height: 368 });
  const input = page.locator("#f-timezone");
  await input.focus();
  await page.locator('#l-timezone li[role="option"]').first().waitFor();
  /** WebKit can settle a scroll in several steps, so this waits for where the list ends up. @param {boolean} inputShown @param {string} why */
  const settles = async (inputShown, why) => {
    /** @param {{ shown: boolean, report?: boolean }} want */
    const read = ({ shown, report }) => {
      const field = document.getElementById("f-timezone")?.getBoundingClientRect();
      const list = document.getElementById("l-timezone");
      if (!field || !list) throw new Error("Missing timezone combobox");
      const box = list.getBoundingClientRect();
      const inside = box.top >= 0 && box.bottom <= innerHeight && box.left >= 0 && box.right <= innerWidth;
      const fieldShown = field.top >= 0 && field.bottom <= innerHeight;
      const ok = list.matches(":popover-open") && inside && box.height >= 80 && fieldShown === shown && (!shown || box.bottom <= field.top + 1);
      return report ? JSON.stringify({ input: field, list: box }) : ok;
    };
    await page.waitForFunction(read, { shown: inputShown }).catch(async () => assert.fail(`${why}: ${await page.evaluate(read, { shown: inputShown, report: true })}`));
  };
  await input.evaluate((el) => el.scrollIntoView({ block: "end" }));
  await settles(true, "the list opens above an input with no room below it, inside the screen");
  // The list follows on the scroll event. Read before it, the list is still where it was and proves nothing.
  await page.locator("#editor .dialog-body").evaluate((body) => new Promise((scrolled) => {
    if (!body.scrollTop) throw new Error("Expected the editor to be scrolled down to its time zone");
    addEventListener("scroll", scrolled, { capture: true, once: true });
    body.scrollTop = 0;
  }).then(() => {}));
  await settles(false, "the list stays inside the screen while its input is scrolled out of view");
}

/** In a single pane, opening a row moves focus to its heading and Back returns it to the row, or to the list's heading when the page opened on a detail.
 * @param {import("./browser-helpers.mjs").Demo} demo */
export async function checkPaneFocus({ origin, page }) {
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
  assert.equal(forwardFocus.tag, "H2", `single-pane forward navigation focuses detail heading`);
  assert.equal(forwardFocus.inDetail, true, `single-pane forward focus stays inside #detail`);
  assert.equal(forwardFocus.tabIndex, "-1", `focused detail heading sets tabindex="-1"`);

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
  assert.equal(backFocus.tag, "A", `single-pane back navigation restores focus to row link`);
  assert.equal(backFocus.href, secondHref, `single-pane back navigation focuses the previously selected row`);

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
  assert.equal(fallbackFocus.id, "schedules-heading", `single-pane deep-link back falls back to list heading`);
  assert.equal(fallbackFocus.tabIndex, "-1", `fallback list heading sets tabindex="-1"`);
}

/** A schedule's detail says what is loading, names in full what it cuts short and links to the token that made it.
 * @param {import("./browser-helpers.mjs").Demo} demo */
export async function checkScheduleDetail({ origin, page }) {
  await page.setViewportSize({ width: 1440, height: 900 });
  const cronHold = await holdRoute(page, (url) => url.pathname === "/api/cron-preview");
  const occHold = await holdRoute(page, (url) => url.pathname === "/api/occurrences");
  await page.goto(origin + "/");
  await page.locator("#detail .block ol.rows").waitFor();
  await Promise.all([cronHold.route, occHold.route]);
  assert.equal(await page.locator("#detail .block ol.rows").getAttribute("aria-busy"), "true", `Schedules upcomingList sets aria-busy="true" while loading`);
  assert.equal(await page.locator("#detail ol.timeline").getAttribute("aria-busy"), "true", `Schedules timeline sets aria-busy="true" while loading`);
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
  assert(scheduleTitles.rowTitle.includes("API nightly") && scheduleTitles.rowTitle.includes("example-org/api"), `Schedule row title includes full row identity`);
  assert.equal(scheduleTitles.h2Title, scheduleTitles.h2Text, `Schedules detailHead h2 sets full text in title`);
  assert.equal(scheduleTitles.subTitle, scheduleTitles.subText, `Schedules detailHead .sub sets full text in title`);

  await page.locator("#schedule-list a", { hasText: "Web smoke test" }).click();
  await page.locator("#detail .detail-title h2", { hasText: "Web smoke test" }).waitFor();
  const activeCreatorHref = required(await page.locator('#detail dl.facts div:has(> dt:text-is("Created by")) dd a').getAttribute("href"));
  assert.match(activeCreatorHref, /^\/tokens\?token=\d+$/, `Active creator token links directly via /tokens?token=<id>`);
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
  assert(tokenTitles.rowTitle.includes("nightly-bot") && tokenTitles.rowTitle.includes("permission"), `Token row title includes full row identity`);
  assert.equal(tokenTitles.h2Title, "nightly-bot", `Tokens detailHead h2 sets title`);
  assert(tokenTitles.subTitle.startsWith("Created "), `Tokens detailHead .sub sets title`);

}

/** A schedule whose token was revoked names it without a dead link.
 * @param {import("./browser-helpers.mjs").Demo} demo */
export async function checkRevokedCreator({ origin, page, h }) {
  await page.setViewportSize({ width: 1440, height: 900 });
  const createdTok = await h.call("POST", "/api/tokens", { name: "ephemeral-creator", permissions: { create: true }, repositories: null, limits: {} });
  const tempSched = await h.call("POST", "/api/schedules", {
    name: "Revoked creator check", repository: "example-org/api", workflow: "nightly.yml", ref: "main", inputs: {}, cron: "0 4 * * *", timezone: "UTC",
  }, { authorization: `Bearer ${createdTok.body.secret}` });
  await h.call("DELETE", `/api/tokens/${createdTok.body.token.id}`);
  await page.goto(`${origin}/?schedule=${tempSched.body.schedule.id}`);
  await page.locator("#detail .detail-title h2", { hasText: "Revoked creator check" }).waitFor();
  const revokedCreator = await page.locator('#detail dl.facts div:has(> dt:text-is("Created by")) dd').evaluate((dd) => ({
    text: dd.textContent?.trim() ?? "",
    links: dd.querySelectorAll("a").length,
  }));
  assert.equal(revokedCreator.links, 0, `Revoked creator token must render plain text without a dead link`);
  assert.equal(revokedCreator.text, "Token ephemeral-creator (revoked)", `Revoked creator token text`);
}

/** A run's detail says it is loading, names in full what it cuts short, says each status once and links to its commit.
 * @param {import("./browser-helpers.mjs").Demo} demo */
export async function checkRunDetail({ origin, page, h }) {
  await page.setViewportSize({ width: 1440, height: 900 });
  await trackReads(page);
  const webRun = required(h.fake.runs.find((r) => r.repository === "example-org/web"));
  const runsListHold = await holdRoute(page, (url) => url.pathname === "/api/runs" && url.searchParams.get("repository") === "example-org/web");
  const runDetailHold = await holdRoute(page, (url) => url.pathname === `/api/runs/${webRun.id}`);
  await page.goto(`${origin}/runs?repository=example-org/web&run=${webRun.id}`);
  await page.locator("#detail .detail-head").waitFor();
  const loadingHead = await page.locator("#detail .detail-head").evaluate((head) => ({
    ariaBusy: head.getAttribute("aria-busy"),
    h2Text: head.querySelector("h2")?.textContent?.trim() ?? "",
  }));
  assert.equal(loadingHead.ariaBusy, "true", `Runs loading detailHead sets aria-busy="true"`);
  assert(loadingHead.h2Text.length > 0, `Runs loading detailHead h2 has non-empty accessible loading text`);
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
  assert.equal(runsA11y.headBusy, "false", `Runs detailHead sets aria-busy="false" once loaded`);
  assert(runsA11y.h2Title.length > 0, `Runs detailHead h2 sets title`);
  assert(runsA11y.subTitle.includes(" · "), `Runs detailHead .sub sets separated full text in title`);
  assert(runsA11y.rowTitle.includes("example-org/web"), `runItem title includes workflow and repository`);
  assert.equal(runsA11y.jobSummarySrCount, 0, `jobSection decorative dot must not duplicate badge status in .sr-only`);
  assert.equal(runsA11y.jobDotHidden, "true", `jobSection decorative dot is aria-hidden`);
  assert(runsA11y.jobStrongTitle.length > 0, `jobSection job name sets title`);
  assert(runsA11y.stepSrText.endsWith(" "), `toneDot .sr-only includes trailing whitespace separator`);
  assert.equal(runsA11y.stepLabelTitle, runsA11y.stepLabelText, `job step .label sets full text in title`);
  assert(runsA11y.commitHref.endsWith(`/example-org/web/commit/${loadedRun.sha}`), `Runs Commit fact links to GitHub commit (${runsA11y.commitHref})`);
  assert.equal(runsA11y.commitRel, "noopener noreferrer", `Runs Commit link uses externalLink rel`);
}

/** A repository's release view says it is loading, names in full what it cuts short and keeps All runs before a first tag.
 * @param {import("./browser-helpers.mjs").Demo} demo */
export async function checkReleaseDetail({ origin, page }) {
  await page.setViewportSize({ width: 1440, height: 900 });
  await trackReads(page);
  const releaseHold = await holdRoute(page, (url) => url.pathname === "/api/releases" && url.searchParams.get("repository") === "acme-labs/docs");
  await page.goto(origin + "/releases?repository=acme-labs/docs");
  await releaseHold.route;
  assert.equal(await page.locator("#d-hero").getAttribute("aria-busy"), "true", `Releases #d-hero sets aria-busy="true" while loading`);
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
  assert(releasesCheck.siteRowTitle.includes("site") && releasesCheck.siteRowTitle.includes("acme-labs"), `Release row title includes repository name and owner`);
  assert(releasesCheck.mobileMarkSr.startsWith(" "), `markEl .sr-only includes leading whitespace separator`);
  assert.equal(releasesCheck.hasAllRunsWhenUntagged, true, `Releases keeps "All runs" link visible when !tag`);
  assert.equal(releasesCheck.commitLabelTitle, releasesCheck.commitLabelText, `Unreleased commit .label sets full text in title`);
  assert.equal(releasesCheck.h2Title, "site", `Releases detailHead h2 sets title`);
  assert(releasesCheck.subTitle.includes("acme-labs"), `Releases detailHead .sub sets title`);

}

/** Build history lists the newest builds, and the older ones when asked or searched for.
 * @param {import("./browser-helpers.mjs").Demo} demo */
export async function checkReleaseBuilds({ origin, page }) {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(origin + "/releases?repository=example-org/mobile");
  const names = page.locator("#build-list .name");
  const older = page.getByRole("button", { name: "Show older builds" });
  await names.first().waitFor();
  const recent = ["0.8.1 (44)", "0.8.1 (43)", "0.8.0 (41)", "0.7.1 (40)", "0.7.0 (39)"];
  assert.deepEqual(await names.allTextContents(), recent, "only the five newest builds at first");

  await page.locator("#build-filter-button").click();
  await page.locator("#build-find").fill("0.5.0");
  await page.locator("#build-list", { hasText: "0.5.0 (37)" }).waitFor();
  assert.deepEqual(await names.allTextContents(), ["0.5.0 (37)"], "a search reaches the builds that were not listed");
  assert.equal(await older.isVisible(), false, "nothing older matches");
  await page.locator("#build-find").fill("");
  await page.keyboard.press("Escape");

  await older.press("Enter");
  await names.getByText("0.5.0 (37)").waitFor();
  assert.deepEqual(await names.allTextContents(), [...recent, "0.6.0 (38)", "0.5.0 (37)"]);
  assert.equal(await older.isVisible(), false, "every build is listed");
  assert.match(await page.evaluate(() => document.activeElement?.textContent ?? ""), /0\.6\.0 \(38\)/, "the keyboard continues at the first older build");

  // The list's search chooses a repository without a click.
  await page.locator("#release-filter-button").click();
  for (const repository of ["web", "mobile"]) {
    await page.locator("#release-q").fill(repository);
    await page.locator("#d-head h2", { hasText: repository }).waitFor();
  }
  await names.first().waitFor();
  assert.deepEqual(await names.allTextContents(), recent, "another repository in between hides the older builds again");
}

/** Removing a repository on a wide screen opens the next one.
 * @param {import("./browser-helpers.mjs").Demo} demo */
export async function checkReleaseRemoval({ origin, page }) {
  await page.setViewportSize({ width: 1440, height: 900 });
  await trackReads(page);
  await page.goto(origin + "/releases?repository=acme-labs/site");
  await page.locator("#d-runs a").first().waitFor();
  await readsFinished(page);
  await page.getByRole("button", { name: "Remove from Releases" }).click();
  await page.locator("#ask[open]").waitFor();
  await page.locator("#ask-submit", { hasText: "Remove" }).click();
  await page.waitForFunction(() => {
    const repo = new URL(location.href).searchParams.get("repository");
    return Boolean(repo && repo !== "acme-labs/site");
  });
  await readsFinished(page);
  assert.equal(await page.locator("#detail").evaluate((el) => el.classList.contains("idle")), false, `Removing a release repository settles wide pane onto the next repository instead of idle`);
  assert.equal(await page.locator("#release").isVisible(), true, `Next repository detail is visible after removal`);
}

/** A list's filters narrow it, show as chips that remove them, and are part of the address, which Forward brings back.
 * @param {import("./browser-helpers.mjs").Demo} demo */
export async function checkFilters({ origin, page }) {
  await page.setViewportSize({ width: 1440, height: 900 });
  const chips = page.locator(".filter-chips .chip");
  const query = () => new URL(page.url()).searchParams;
  /** @param {string} rows @param {(count: number) => boolean} enough */
  const narrowed = async (rows, enough) => {
    const count = await page.locator(rows).count();
    assert(enough(count), `${rows}: ${count} after filtering`);
  };

  await page.goto(origin + "/runs");
  const runs = page.locator("#run-list a");
  await runs.filter({ hasText: "example-org/web" }).first().waitFor();
  const listed = await runs.count();
  await page.locator("#run-filter-button").click();
  await page.locator("#run-q").fill("failure");
  await narrowed("#run-list a", (n) => n > 0 && n < listed);
  assert((await runs.evaluateAll((rows) => rows.map((a) => a.getAttribute("title") ?? ""))).every((title) => /failure/i.test(title)), "the search box lists only what it finds");
  await page.locator("#run-filter-button.active").waitFor();
  await page.locator("#run-q").fill("");
  await page.locator("#run-repository").selectOption("example-org/api");
  await runs.filter({ hasText: "CI on main" }).first().waitFor();
  await page.keyboard.press("Escape");
  assert.equal(query().get("repository"), "example-org/api", "the filter is in the URL");
  // Forward across entries can land on a run in another repository than the one listed; it is restored, not dropped.
  await runs.filter({ hasText: "CI on main" }).first().click();
  const restored = page.url();
  await page.goBack();
  await page.waitForFunction((url) => location.href !== url, restored);
  await chips.filter({ hasText: "api" }).click();
  await runs.filter({ hasText: "example-org/web" }).first().waitFor();
  assert.deepEqual([await chips.count(), query().has("repository")], [0, false], "removing its chip removes the filter");
  await page.goForward();
  await page.waitForFunction((url) => location.href === url, restored);
  await page.locator("#detail h2", { hasText: "CI" }).waitFor();
  assert.equal(query().get("repository"), "example-org/api", "Forward restores the repository filter with its run");

  // The count of dispatches waiting for review is the way to them, and reads nothing but them.
  await page.goto(origin + "/history");
  const entries = page.locator("#history .timeline li:not(.skeleton)");
  await entries.first().waitFor();
  const every = await entries.count();
  const reads = /** @type {string[]} */ ([]);
  page.on("request", (request) => void reads.push(new URL(request.url()).pathname));
  const attention = () => page.waitForFunction((all) => { const n = document.querySelectorAll("#history .timeline li").length; return n > 0 && n < all; }, every);
  const everything = () => page.waitForFunction((all) => document.querySelectorAll("#history .timeline li").length === all, every);
  await page.locator(".page-head .waiting").click();
  await attention();
  assert.deepEqual(reads.filter((path) => ["/api/schedules", "/api/occurrences"].includes(path)), ["/api/occurrences"], "filtering uses the current schedule choices");
  assert.equal(query().get("outcome"), "attention", "the review count filters the history");
  await chips.click();
  await everything();
  assert.match(required(await page.locator("#history .state a").first().getAttribute("href")), /^\/runs\?repository=/, "History opens runs in the site");
  await page.locator("#history-filter-button").click();
  await page.locator("#history-q").fill("needs review");
  await narrowed("#history .timeline li", (n) => n === 1);
  await page.locator("#history-q").fill("");
  await narrowed("#history .timeline li", (n) => n === every);
  // By repository and by outcome, which the server narrows.
  await page.locator("#history-repository").selectOption("example-org/mobile");
  await page.waitForFunction(() => document.querySelectorAll("#history .timeline li").length === 1);
  await page.locator("#history-repository").selectOption("");
  await everything();
  await page.locator("#history-outcome").selectOption("attention");
  await attention();

  await page.goto(origin + "/");
  await page.locator("#schedule-list a").first().waitFor();
  await page.locator("#schedule-filter-button").click();
  await page.locator("#schedule-repository").selectOption("example-org/web");
  assert.deepEqual(await page.locator("#schedule-list .name").allTextContents(), ["Web smoke test"], "schedules narrow by repository");

  await page.goto(origin + "/releases?patch=on");
  await page.locator("#release-list a", { hasText: "mobile" }).waitFor();
  await narrowed("#release-list a", (n) => n === 1);
}

/** What a release view says and offers in each state a repository can be in: shipped, failed, hosted, and built with no workflow to trust.
 * @param {import("./browser-helpers.mjs").Demo} demo */
export async function checkReleaseStates({ origin, page, h }) {
  await page.setViewportSize({ width: 1440, height: 900 });
  await trackReads(page);
  /** @param {string} repository */
  const open = async (repository) => {
    await page.goto(`${origin}/releases?repository=${repository}`);
    await page.locator("#d-runs a").first().waitFor();
    await readsFinished(page);
    return (await h.call("GET", `/api/releases?repository=${repository}`)).body;
  };
  /** @param {string} name */
  const fact = (name) => page.locator("#d-facts div").filter({ has: page.getByText(name, { exact: true }) });
  const deployment = page.locator("#d-deployment");

  await open("example-org/api");
  const submission = fact("Submission run").getByRole("link", { name: /^Success\s*, run #\d+$/ });
  assert.match((await submission.getAttribute("title")) ?? "", /^Success · run #\d+$/, "success belongs to the workflow, not Apple approval");
  assert.equal(await page.locator("#h-suggested").textContent(), "Minor suggested · 1 feature since v1.4.0");
  assert.equal(await page.locator("#cut-button").textContent(), "Cut v1.5.0", "the suggested bump is the default");

  // A tag-last repository whose last version failed: the version shows as failed with its run, and comes first to cut again.
  const cli = await open("acme-labs/cli");
  await page.locator("#d-runs h3", { hasText: "v0.5.0 failed" }).waitFor();
  await page.locator("#d-runs a", { hasText: "Release v0.5.0" }).waitFor();
  assert.equal(await page.locator("#cut-button").textContent(), "Cut v0.5.0", "a failed version is offered again first");
  assert.equal(await page.locator("form code[data-tag]:visible").filter({ hasText: /^v0\.5\.0$/ }).count(), 1, "the failed version is offered once");
  // The shipped build is a submission target, even when the next release failed.
  await fact("Public testing").getByRole("button", { name: "Submit v0.4.0 for review", exact: true }).waitFor();
  await page.getByRole("button", { name: "Publish new build", exact: true }).click();
  await page.locator("#ask h2", { hasText: "Publish another build of v0.4.0?" }).waitFor();
  assert((await page.locator("#ask .facts").innerText()).includes(cli.head.sha.slice(0, 7)), "rebuild confirmation identifies the current head");
  await page.locator("#ask .actions button", { hasText: "Cancel" }).click();

  // Staging ahead of production offers its commit, production on staging's commit offers nothing, and a commit CI failed on says so.
  for (const [repository, offered, blocked] of /** @type {const} */ ([["acme-labs/cli", 0, 1], ["acme-labs/site", 1, 0], ["example-org/web", 0, 0]])) {
    const sha = (repository === "acme-labs/cli" ? cli : await open(repository)).deployment.staging.deployedSha.slice(0, 7);
    await deployment.getByRole("button", { name: "Deploy staging", exact: true }).and(page.locator(":enabled")).waitFor();
    assert.deepEqual([await deployment.getByRole("button", { name: `Promote ${sha}`, exact: true }).count(), await deployment.getByText(`${sha} can't be promoted: its CI did not pass`).count()], [offered, blocked], `${repository}: what production is offered`);
  }

  // An automatic patch release says when it is due, and its dialog holds the days.
  await open("example-org/mobile");
  await page.locator("#d-facts dd", { hasText: "v0.8.1 in" }).waitFor();
  assert.equal(await deployment.isVisible(), false, "a repository without the workflows has no Deployment section");
  await page.locator('#release-list a .mark[title="Automatic patch after 80 days"]').waitFor({ state: "attached" });
  await page.locator('#d-head button.active[aria-label="Automatic patch after 80 days"]').click();
  assert.equal(await page.locator("#f-patch-days").inputValue(), "80", "the dialog holds the days set");
  await page.keyboard.press("Escape");
  // The demo app has a declaration and no trusted build workflow. Stop before a confirmation could start a release.
  await page.locator("#cut-button:not([disabled])").click();
  await page.locator("#status", { hasText: "Configure a trusted distribution workflow" }).waitFor();
  assert.equal(await page.locator("#ask").count(), 0, "a blocked build cannot offer a cut");
  await page.locator("#status").click();
  await page.locator("#build-filter-button").click();
  await page.locator("#build-variant").selectOption("internalOnly");
  await page.keyboard.press("Escape");
  await page.locator("#build-list a").click();
  await page.locator("#d-build").getByText("Offline reading improvements", { exact: true }).waitFor();
  assert.equal(new URL(page.url()).searchParams.get("build"), "apple-mobile-43");
}

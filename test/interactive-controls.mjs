import assert from "node:assert/strict";
import { holdRoute } from "./browser-helpers.mjs";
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
export async function checkInteractiveControls({ engine, origin, page, atRest }) {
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

  await page.locator('#repository-list input[type="search"]').fill("cli");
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
}

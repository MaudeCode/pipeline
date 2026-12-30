import assert from "node:assert/strict";
import { installPausedClock, required } from "./browser-helpers.mjs";
import { readsFinished, trackReads } from "./browser-reads.mjs";

/**
 * Verify right-clicking workflow runs and jobs (`runItem`, Runs detail head, and Jobs block):
 * - Run menu opens on Runs (all repositories and narrowed), on a run's detail head, and on runs under
 *   Releases (release runs and deployment runs), with each action working.
 * - "Only this repository" narrows Runs, shows the chip, survives a reload, and disappears once narrowed.
 * - A tag's run says "Copy tag" only when the server can tell it is a tag (Releases tag-push runs),
 *   "Copy branch" for known branches (PR/schedule/deployment), and "Copy branch or tag" otherwise.
 * - Job menu offers "Show log" / "Hide log" for finished jobs (shared with the icon button, scrolled to end),
 *   "Copy log" once loaded (copying the full log), "Open job on GitHub" when GitHub gave a link, and offers
 *   neither log action for a running job.
 * - Right-clicking a job leaves it folded or open as it was; selected text in an open log keeps the browser's menu.
 * - While runs refresh every 10 seconds, an open menu stays open and acts on the run it was opened for.
 * @param {import("./browser-helpers.mjs").Demo} demo
 */
export async function checkRunJobMenu({ engine, origin, browser, context, page, h }) {
  await page.setViewportSize({ width: 1440, height: 900 });
  await trackReads(page);

  /** Stub clipboard writes so both Chromium and WebKit deterministically record copied text. @param {import("playwright-core").Page} target */
  const installClipboardCapture = (target = page) =>
    target.evaluate(() => {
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

  const menu = page.locator('[role="menu"]:popover-open');
  const menuLabels = async (target = page) =>
    (await target.locator('[role="menu"]:popover-open [role="menuitem"]').allTextContents()).map((t) => t.trim());

  // --- 1. Runs page across all repositories ---
  await page.goto(origin + "/runs");
  await page.locator("#run-list a.run-row").first().waitFor();
  await readsFinished(page);
  await installClipboardCapture();

  // 1a. Push tag run on Runs (example-org/api Release v1.4.0): server cannot tell it is a tag -> "Copy branch or tag".
  const apiReleaseFake = required(h.fake.runs.find((r) => r.repository === "example-org/api" && r.workflow === "release.yml" && r.ref === "v1.4.0"));
  const apiReleaseView = (await h.call("GET", `/api/runs/${apiReleaseFake.id}?repository=example-org/api`)).body.run;
  const apiReleaseRow = page.locator(`#run-list a.run-row[href*="run=${apiReleaseFake.id}"]`);
  await apiReleaseRow.waitFor();
  await apiReleaseRow.click({ button: "right" });
  await menu.waitFor();
  assert.deepEqual(
    await menuLabels(),
    ["Open in new tab", "Copy link", "Re-run all jobs", "Open on GitHub", "Copy commit SHA", "Copy branch or tag", "Schedule this workflow…", "Only this repository"],
    `${engine}: push tag run on Runs offers Re-run all jobs, Copy branch or tag, Schedule this workflow… and Only this repository`,
  );
  assert.equal(await menu.locator('[role="separator"]').count(), 3, `${engine}: link, rerun, run, and repository groups are separated`);

  const ghItem = menu.getByRole("menuitem", { name: "Open on GitHub", exact: true });
  assert.equal(await ghItem.getAttribute("target"), "_blank", `${engine}: Open on GitHub opens in a new tab`);
  assert.equal(await ghItem.getAttribute("href"), apiReleaseView.htmlUrl, `${engine}: Open on GitHub links to the run on GitHub`);

  await menu.getByRole("menuitem", { name: "Copy commit SHA", exact: true }).click();
  await menu.waitFor({ state: "hidden" });
  await page.locator("#status:popover-open", { hasText: "Copied commit SHA" }).waitFor();
  assert.equal((await page.evaluate(() => /** @type {any} */ (window).__copied)).at(-1), apiReleaseView.sha, `${engine}: Copy commit SHA copies full SHA`);

  await apiReleaseRow.click({ button: "right" });
  await menu.waitFor();
  await menu.getByRole("menuitem", { name: "Copy branch or tag", exact: true }).click();
  await menu.waitFor({ state: "hidden" });
  assert.equal((await page.evaluate(() => /** @type {any} */ (window).__copied)).at(-1), "v1.4.0", `${engine}: Copy branch or tag copies the ref`);

  // 1b. PR run on Runs (acme-labs/site): known branch -> "Copy branch".
  const prFake = required(h.fake.runs.find((r) => r.repository === "acme-labs/site" && r.event === "pull_request"));
  const prRow = page.locator(`#run-list a.run-row[href*="run=${prFake.id}"]`);
  await prRow.waitFor();
  await prRow.click({ button: "right" });
  await menu.waitFor();
  assert.deepEqual(
    await menuLabels(),
    ["Open in new tab", "Copy link", "Re-run all jobs", "Open on GitHub", "Copy commit SHA", "Copy branch", "Schedule this workflow…", "Only this repository"],
    `${engine}: pull_request run on Runs offers Re-run all jobs, Copy branch, Schedule this workflow… and Only this repository`,
  );
  await menu.getByRole("menuitem", { name: "Copy branch", exact: true }).click();
  await menu.waitFor({ state: "hidden" });
  assert.equal((await page.evaluate(() => /** @type {any} */ (window).__copied)).at(-1), prFake.ref, `${engine}: Copy branch copies the full branch name`);

  // 1c. Run detail head on Runs (all repositories): opens menu with no link actions on the title, and actions work.
  await prRow.click();
  await page.locator("#detail .detail-title h2", { hasText: "CI" }).waitFor();
  await readsFinished(page);
  await page.locator("#detail .detail-title h2").click({ button: "right" });
  await menu.waitFor();
  assert.deepEqual(
    await menuLabels(),
    ["Re-run all jobs", "Open on GitHub", "Copy commit SHA", "Copy branch", "Schedule this workflow…", "Only this repository"],
    `${engine}: run detail head offers Re-run all jobs, run actions, Schedule this workflow… and Only this repository when listing all repos`,
  );
  const prView = (await h.call("GET", `/api/runs/${prFake.id}?repository=acme-labs/site`)).body.run;
  await menu.getByRole("menuitem", { name: "Copy commit SHA", exact: true }).click();
  await menu.waitFor({ state: "hidden" });
  assert.equal((await page.evaluate(() => /** @type {any} */ (window).__copied)).at(-1), prView.sha, `${engine}: detail head Copy commit SHA copies full SHA`);

  // 1d. "Only this repository" narrows Runs, shows the chip, survives a reload, and is not offered once narrowed.
  await apiReleaseRow.click({ button: "right" });
  await menu.waitFor();
  const narrowed = page.waitForResponse((r) => new URL(r.url()).pathname === "/api/runs" && new URL(r.url()).searchParams.get("repository") === "example-org/api");
  await menu.getByRole("menuitem", { name: "Only this repository", exact: true }).click();
  await menu.waitFor({ state: "hidden" });
  await narrowed;
  await page.locator(".filter-chips .chip", { hasText: "Repository" }).waitFor();
  await readsFinished(page);
  assert.equal(new URL(page.url()).searchParams.get("repository"), "example-org/api", `${engine}: Only this repository updates URL`);
  assert.equal(await page.locator("#run-list a.run-row").filter({ hasText: "acme-labs/site" }).count(), 0, `${engine}: narrowed list hides other repositories`);

  await page.reload();
  await page.locator("#run-list a.run-row").first().waitFor();
  await page.locator(".filter-chips .chip", { hasText: "Repository" }).waitFor();
  await readsFinished(page);
  assert.equal(new URL(page.url()).searchParams.get("repository"), "example-org/api", `${engine}: repository filter survives reload`);

  await page.locator("#run-list a.run-row").first().click({ button: "right" });
  await menu.waitFor();
  const narrowedRowLabels = await menuLabels();
  assert(!narrowedRowLabels.includes("Only this repository"), `${engine}: Only this repository is omitted when already narrowed`);
  assert(!narrowedRowLabels.includes("Runs in this repository"), `${engine}: Runs in this repository is omitted on Runs`);
  await page.keyboard.press("Escape");
  await menu.waitFor({ state: "hidden" });

  await page.locator("#detail .detail-title h2").click({ button: "right" });
  await menu.waitFor();
  const narrowedHeadLabels = await menuLabels();
  assert(!narrowedHeadLabels.includes("Only this repository"), `${engine}: detail head omits Only this repository when already narrowed`);
  assert(!narrowedHeadLabels.includes("Runs in this repository"), `${engine}: detail head omits Runs in this repository on Runs`);
  await page.keyboard.press("Escape");
  await menu.waitFor({ state: "hidden" });

  // --- 2. Job menu on Runs ---
  const failedCi = required(h.fake.runs.find((r) => r.repository === "example-org/api" && r.workflow === "ci.yml" && r.conclusion === "failure"));
  const expectedLog = required(h.fake.jobLogs.get(failedCi.id * 10 + 1));
  await page.locator(`#run-list a.run-row[href*="run=${failedCi.id}"]`).click();
  const buildJob = page.locator("#detail .job", { hasText: "build" });
  const lintJob = page.locator("#detail .job", { hasText: "lint" });
  await buildJob.waitFor();
  await lintJob.waitFor();
  await readsFinished(page);
  await installClipboardCapture();

  // Failed build job opens by itself; passing lint job starts folded.
  assert.equal(await buildJob.locator("details").evaluate((d) => /** @type {HTMLDetailsElement} */ (d).open), true, `${engine}: failed job starts open`);
  assert.equal(await lintJob.locator("details").evaluate((d) => /** @type {HTMLDetailsElement} */ (d).open), false, `${engine}: passed job starts folded`);

  // Right-clicking folded lint job leaves it folded and offers Show log + Open job on GitHub (no Copy log yet).
  await lintJob.locator("summary").click({ button: "right" });
  await menu.waitFor();
  assert.equal(await lintJob.locator("details").evaluate((d) => /** @type {HTMLDetailsElement} */ (d).open), false, `${engine}: right-clicking folded job keeps it folded`);
  assert.deepEqual(
    await menuLabels(),
    ["Show log", "Open job on GitHub"],
    `${engine}: finished job before loading log offers Show log and Open job on GitHub`,
  );
  const lintGh = menu.getByRole("menuitem", { name: "Open job on GitHub", exact: true });
  assert.equal(await lintGh.getAttribute("target"), "_blank", `${engine}: Open job on GitHub opens in a new tab`);
  assert((await lintGh.getAttribute("href") ?? "").includes(`/job/${failedCi.id * 10 + 2}`), `${engine}: Open job on GitHub points to the job URL`);
  await page.keyboard.press("Escape");
  await menu.waitFor({ state: "hidden" });

  // Right-clicking open build job leaves it open; Show log loads the log scrolled to its end.
  await buildJob.locator("summary").click({ button: "right" });
  await menu.waitFor();
  assert.equal(await buildJob.locator("details").evaluate((d) => /** @type {HTMLDetailsElement} */ (d).open), true, `${engine}: right-clicking open job keeps it open`);
  assert.deepEqual(await menuLabels(), ["Show log", "Open job on GitHub"], `${engine}: build job before loading log offers Show log and Open job on GitHub`);
  await menu.getByRole("menuitem", { name: "Show log", exact: true }).click();
  await menu.waitFor({ state: "hidden" });
  const buildLog = buildJob.locator("pre.log");
  await buildLog.waitFor();
  const scrollState = await buildLog.evaluate((el) => ({ top: el.scrollTop, height: el.clientHeight, total: el.scrollHeight }));
  assert(scrollState.top > 0 && scrollState.top + scrollState.height >= scrollState.total - 2, `${engine}: Show log from menu scrolls to the end (${JSON.stringify(scrollState)})`);
  assert.equal(await buildJob.getByRole("button", { name: "Hide log" }).count(), 1, `${engine}: Show log updates the shared icon button to Hide log`);

  // Once loaded, the job menu offers Hide log, Copy log, and Open job on GitHub. Copy log copies the whole log.
  await buildJob.locator("summary").click({ button: "right" });
  await menu.waitFor();
  assert.deepEqual(
    await menuLabels(),
    ["Hide log", "Copy log", "Open job on GitHub"],
    `${engine}: finished job with loaded log offers Hide log, Copy log, and Open job on GitHub`,
  );
  await menu.getByRole("menuitem", { name: "Copy log", exact: true }).click();
  await menu.waitFor({ state: "hidden" });
  await page.locator("#status:popover-open", { hasText: "Copied log" }).waitFor();
  assert.equal((await page.evaluate(() => /** @type {any} */ (window).__copied)).at(-1), expectedLog, `${engine}: Copy log copies the full log`);

  // Selected text in an open log keeps the browser's own context menu.
  const logSelectionPrevented = await page.evaluate(() => {
    const pre = document.querySelector("#detail pre.log");
    if (!pre || !pre.firstChild) throw new Error("Missing log text");
    const range = document.createRange();
    range.setStart(pre.firstChild, 0);
    range.setEnd(pre.firstChild, 20);
    const sel = window.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(range);
    const ev = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 400, clientY: 400, button: 2 });
    const prevented = !pre.dispatchEvent(ev);
    sel?.removeAllRanges();
    return prevented;
  });
  assert.equal(logSelectionPrevented, false, `${engine}: selected text in an open log keeps the browser context menu`);
  assert.equal(await menu.count(), 0, `${engine}: selected text in an open log does not open the custom menu`);

  // Hide log from the menu removes the log and Copy log disappears.
  await buildJob.locator("summary").click({ button: "right" });
  await menu.waitFor();
  await menu.getByRole("menuitem", { name: "Hide log", exact: true }).click();
  await menu.waitFor({ state: "hidden" });
  await buildLog.waitFor({ state: "detached" });
  await buildJob.locator("summary").click({ button: "right" });
  await menu.waitFor();
  assert.deepEqual(await menuLabels(), ["Show log", "Open job on GitHub"], `${engine}: hiding log removes Copy log and restores Show log`);
  await page.keyboard.press("Escape");
  await menu.waitFor({ state: "hidden" });

  // Running job offers neither Show log nor Copy log, only Open job on GitHub.
  const runningRelease = required(h.fake.runs.find((r) => r.repository === "example-org/web" && r.status === "in_progress"));
  await page.goto(`${origin}/runs?repository=example-org/web&run=${runningRelease.id}`);
  const runningBuild = page.locator("#detail .job", { hasText: "build" });
  await runningBuild.waitFor();
  await readsFinished(page);
  await runningBuild.locator("summary").click({ button: "right" });
  await menu.waitFor();
  assert.deepEqual(
    await menuLabels(),
    ["Open job on GitHub"],
    `${engine}: running job offers neither Show log nor Copy log`,
  );
  await page.keyboard.press("Escape");
  await menu.waitFor({ state: "hidden" });

  // When GitHub gave no link for a job, "Open job on GitHub" is omitted (leaving a running job with no custom menu).
  const stripUrl = `**/api/runs/${runningRelease.id}*`;
  await page.route(stripUrl, async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    for (const job of body.jobs) job.htmlUrl = null;
    await route.fulfill({ response, json: body });
  });
  try {
    await page.goto(`${origin}/runs?repository=example-org/web&run=${runningRelease.id}`);
    await runningBuild.waitFor();
    await readsFinished(page);
    const noLinkPrevented = await runningBuild.locator("summary").evaluate((node) => {
      const ev = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 400, clientY: 200, button: 2 });
      return !node.dispatchEvent(ev);
    });
    assert.equal(noLinkPrevented, false, `${engine}: running job without htmlUrl leaves the browser context menu alone`);
    const lintWithoutLink = page.locator("#detail .job", { hasText: "lint" });
    await lintWithoutLink.locator("summary").click({ button: "right" });
    await menu.waitFor();
    assert.deepEqual(await menuLabels(), ["Show log"], `${engine}: finished job without htmlUrl omits Open job on GitHub`);
    await page.keyboard.press("Escape");
    await menu.waitFor({ state: "hidden" });
  } finally {
    await page.unroute(stripUrl);
  }

  // --- 3. Releases page: release runs and deployment runs ---
  await page.goto(origin + "/releases?repository=example-org/api");
  const releaseRunRow = page.locator("#d-runs a.run-row").first();
  await releaseRunRow.waitFor();
  await readsFinished(page);
  await installClipboardCapture();
  await releaseRunRow.click({ button: "right" });
  await menu.waitFor();
  assert.deepEqual(
    await menuLabels(),
    ["Open in new tab", "Copy link", "Re-run all jobs", "Open on GitHub", "Copy commit SHA", "Copy tag", "Schedule this workflow…", "Runs in this repository"],
    `${engine}: tag-mode release run on Releases offers Re-run all jobs, Copy tag, Schedule this workflow… and Runs in this repository`,
  );
  await menu.getByRole("menuitem", { name: "Copy tag", exact: true }).click();
  await menu.waitFor({ state: "hidden" });
  assert.equal((await page.evaluate(() => /** @type {any} */ (window).__copied)).at(-1), "v1.4.0", `${engine}: Copy tag copies the tag name`);

  await releaseRunRow.click({ button: "right" });
  await menu.waitFor();
  await Promise.all([
    page.waitForURL((url) => url.pathname === "/runs" && url.searchParams.get("repository") === "example-org/api"),
    menu.getByRole("menuitem", { name: "Runs in this repository", exact: true }).click(),
  ]);
  await page.locator("#run-list a.run-row").first().waitFor();
  await readsFinished(page);

  // Deployment run on Releases (example-org/web): offers Copy branch and Runs in this repository.
  await page.goto(origin + "/releases?repository=example-org/web");
  const deployRunRow = page.locator("#d-deployment a.run-row").first();
  await deployRunRow.waitFor();
  await readsFinished(page);
  await installClipboardCapture();
  await deployRunRow.click({ button: "right" });
  await menu.waitFor();
  assert.deepEqual(
    await menuLabels(),
    ["Open in new tab", "Copy link", "Re-run failed jobs", "Re-run all jobs", "Open on GitHub", "Copy commit SHA", "Copy branch", "Schedule this workflow…", "Runs in this repository"],
    `${engine}: failed deployment run on Releases offers Re-run failed jobs, Re-run all jobs, Copy branch, Schedule this workflow… and Runs in this repository`,
  );
  await menu.getByRole("menuitem", { name: "Copy branch", exact: true }).click();
  await menu.waitFor({ state: "hidden" });
  assert.equal((await page.evaluate(() => /** @type {any} */ (window).__copied)).at(-1), "main", `${engine}: deployment run Copy branch copies main`);

  // --- 4. 10-second live refresh while menu is open ---
  // Use an isolated page so fake clock changes do not affect other pages in the shared context.
  const pollPage = await browser.newPage({ storageState: await context.storageState(), viewport: { width: 1440, height: 900 } });
  let addedRun = null;
  try {
    await installPausedClock(pollPage, Date.now(), 5_000);
    await trackReads(pollPage);
    await pollPage.route("**/api/events*", () => {});
    await pollPage.goto(origin + "/runs?repository=example-org/web");
    const targetFake = required(h.fake.runs.find((r) => r.repository === "example-org/web" && r.workflow === "ci.yml"));
    const targetView = (await h.call("GET", `/api/runs/${targetFake.id}?repository=example-org/web`)).body.run;
    const targetRow = pollPage.locator(`#run-list a.run-row[href*="run=${targetFake.id}"]`);
    await targetRow.waitFor();
    await readsFinished(pollPage);
    await installClipboardCapture(pollPage);

    // Open the menu for targetFake while the page is actively polling every 10s (web has an in_progress release run).
    await targetRow.click({ button: "right" });
    const pollMenu = pollPage.locator('[role="menu"]:popover-open');
    await pollMenu.waitFor();

    // Seed a newer run on example-org/web and advance the 10s polling timer.
    addedRun = h.fake.addRun({
      repository: "example-org/web",
      workflow: "ci.yml",
      event: "push",
      ref: "main",
      status: "completed",
      conclusion: "success",
      createdAt: Date.now() + 1_000,
    });
    await h.call("GET", "/api/runs?fresh=1&repository=example-org/web");
    const refreshed = pollPage.waitForResponse((r) => new URL(r.url()).pathname === "/api/runs");
    await pollPage.clock.fastForward(10_000);
    await refreshed;
    await pollPage.locator(`#run-list a.run-row[href*="run=${addedRun.id}"]`).waitFor();
    await readsFinished(pollPage);

    // The menu stayed open across the refresh and still acts on the run it was opened for.
    assert.equal(await pollMenu.count(), 1, `${engine}: open run menu stays open across 10-second refresh`);
    await pollMenu.getByRole("menuitem", { name: "Copy commit SHA", exact: true }).click();
    await pollMenu.waitFor({ state: "hidden" });
    assert.equal(
      (await pollPage.evaluate(() => /** @type {any} */ (window).__copied)).at(-1),
      targetView.sha,
      `${engine}: open run menu acts on the run it was opened for after 10-second refresh`,
    );
  } finally {
    if (addedRun) {
      const idx = h.fake.runs.indexOf(addedRun);
      if (idx >= 0) h.fake.runs.splice(idx, 1);
      await h.call("GET", "/api/runs?fresh=1&repository=example-org/web");
    }
    await pollPage.close();
  }
}

import assert from "node:assert/strict";
import { captureCopies, chooseFrom, installPausedClock, openMenuOn, required } from "./browser-helpers.mjs";
import { readsFinished, trackReads } from "./browser-reads.mjs";

/**
 * The menus of a run, on Runs and on Releases, and of a job: each opens where the run is shown, keeps to the run it was
 * opened on while the list is read again, and a job's shares its log with the button. What they offer is
 * `test/actions.test.ts`'s.
 * @param {import("./browser-helpers.mjs").Demo} demo
 */
export async function checkRunJobMenu({ origin, page, h }) {
  await page.setViewportSize({ width: 1440, height: 900 });
  await installPausedClock(page, Date.now(), 5_000);
  await trackReads(page);
  const run = (/** @type {string} */ repository, /** @type {string} */ workflow) => required(h.fake.runs.find((r) => r.repository === repository && r.workflow === workflow));
  const row = (/** @type {{ id: number }} */ { id }) => page.locator(`#run-list a.run-row[href*="run=${id}"]`);
  const only = { name: "Only this repository", exact: true };

  await page.goto(origin + "/runs");
  const failed = run("example-org/api", "ci.yml");
  await row(failed).waitFor();
  await readsFinished(page);
  await chooseFrom(row(failed), only.name);
  await page.waitForURL((url) => url.searchParams.get("repository") === "example-org/api");
  await page.locator(".filter-chips .chip", { hasText: "api" }).waitFor();
  await readsFinished(page);
  assert.equal(await (await openMenuOn(row(failed))).getByRole("menuitem", only).count(), 0, "a list of one repository does not offer it again");
  await page.keyboard.press("Escape");

  // A job's menu leaves it as it was, and shows, copies and hides its log.
  await row(failed).click();
  const job = (/** @type {string} */ name) => page.locator("#detail .job", { hasText: name });
  await job("lint").waitFor();
  await readsFinished(page);
  const copied = await captureCopies(page);
  await openMenuOn(job("lint").locator("summary"));
  assert.equal(await job("lint").locator("details[open]").count(), 0, "a right-click leaves a folded job folded");
  await page.keyboard.press("Escape");
  await chooseFrom(job("build").locator("summary"), "Show log");
  const log = job("build").locator("pre.log");
  await log.waitFor();
  assert(await log.evaluate((el) => el.scrollTop > 0 && el.scrollTop + el.clientHeight >= el.scrollHeight - 2), "the log opens at its end");
  await job("build").getByRole("button", { name: "Hide log" }).waitFor();
  await chooseFrom(job("build").locator("summary"), "Copy log");
  await page.locator("#status:popover-open", { hasText: "Copied log" }).waitFor();
  assert.equal(await copied(), h.fake.jobLogs.get(failed.id * 10 + 1), "the whole log is copied");
  assert.equal(await log.evaluate((el) => {
    getSelection()?.selectAllChildren(el);
    const browsers = el.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 }));
    getSelection()?.removeAllRanges();
    return browsers;
  }), true, "selected text keeps the browser's menu");
  await chooseFrom(job("build").locator("summary"), "Hide log");
  await log.waitFor({ state: "detached" });

  await page.goto(origin + "/releases?repository=example-org/api");
  const released = page.locator("#d-runs a.run-row").first();
  await released.waitFor();
  await readsFinished(page);
  await chooseFrom(released, "Runs in this repository");
  await page.waitForURL((url) => url.pathname === "/runs" && url.searchParams.get("repository") === "example-org/api");

  // A list with a run going is read every 10 seconds. The open menu stays, on the run it was opened for.
  await page.goto(origin + "/runs?repository=example-org/web");
  const target = run("example-org/web", "ci.yml");
  await row(target).waitFor();
  await readsFinished(page);
  const copiedLater = await captureCopies(page);
  const menu = await openMenuOn(row(target));
  const added = h.fake.addRun({ repository: "example-org/web", workflow: "ci.yml", event: "push", ref: "main", status: "completed", conclusion: "success", createdAt: Date.now() + 1_000 });
  await h.call("GET", "/api/runs?fresh=1&repository=example-org/web");
  await page.clock.fastForward(10_000);
  await row(added).waitFor();
  await readsFinished(page);
  await menu.getByRole("menuitem", { name: "Copy commit SHA" }).click();
  await menu.waitFor({ state: "hidden" });
  assert.equal(await copiedLater(), (await h.call("GET", `/api/runs/${target.id}?repository=example-org/web`)).body.run.sha);
}

import assert from "node:assert/strict";
import { chooseFrom, openMenuOn, required } from "./browser-helpers.mjs";

const MINUTE = 60_000;

/**
 * A dispatch's menu, on History and under its schedule: it opens, settles each way a dispatch that needs review can be
 * settled, and narrows History to the schedule. What it offers in each state is `test/actions.test.ts`'s.
 * @param {import("./browser-helpers.mjs").Demo} demo
 */
export async function checkDispatchMenu({ origin, page, h }) {
  await page.setViewportSize({ width: 1440, height: 900 });
  const { store } = h.app;
  const schedules = await store.listSchedules();
  const named = (/** @type {string} */ name) => required(schedules.find((s) => s.name === name));
  const [smoke, nightly, mobile] = [named("Web smoke test"), named("API nightly"), named("Mobile weekly build")];

  /** A dispatch GitHub never answered, and a run it may have started. @param {number} at @param {string} error @param {number} later When the run started after it. */
  const unanswered = async (at, error, later) => {
    const occurrence = required(await store.insertOccurrence(smoke.id, "manual", at, "claimed", at));
    const { attemptId } = required(await store.beginAttempt(occurrence, at));
    await store.finishAttempt(attemptId, { state: "unknown", error }, at);
    return h.fake.addRun({
      repository: smoke.repository, workflow: smoke.workflow, event: "workflow_dispatch", ref: smoke.ref,
      status: "completed", conclusion: "success", createdAt: at + later,
    });
  };
  const now = h.clock.now();
  const found = await unanswered(now - 35 * MINUTE, "Lost the response", 2_000);
  const chosen = await unanswered(now - 75 * MINUTE, "Closed the connection", 15 * MINUTE);
  await h.app.drain();

  await page.goto(origin + "/history");
  const row = (/** @type {string} */ text) => page.locator("#history .timeline li", { hasText: text }).first();
  const dialog = page.locator("dialog.confirm[open]");
  /** Linked to its run, a dispatch has nothing left to review and its menu is a run's. @param {string} text @param {number} run */
  const linked = async (text, run) => {
    await row(text).locator(`.state a[href*="run=${run}"]`).waitFor();
    assert.equal(await row(text).locator(".row-action-group button").count(), 0, `${text}: the review buttons go`);
    const menu = await openMenuOn(row(text).locator(".t"));
    assert.deepEqual([await menu.getByRole("menuitem", { name: "Open run", exact: true }).count(), await menu.getByRole("menuitem", { name: "Link run…" }).count()], [1, 0], `${text}: the menu follows`);
    await page.keyboard.press("Escape");
    await menu.waitFor({ state: "hidden" });
  };

  await chooseFrom(row("Lost the response").locator(".sub"), "Check GitHub");
  await page.locator("#status:popover-open", { hasText: `Linked run #${found.id}` }).waitFor();
  await linked("Lost the response", found.id);

  await chooseFrom(row("Closed the connection").locator(".sub"), "Link run…");
  await dialog.getByLabel("ID of the GitHub run this dispatch created").fill(String(chosen.id));
  await dialog.getByRole("button", { name: "Link run", exact: true }).click();
  await linked("Closed the connection", chosen.id);

  await chooseFrom(row("Dispatch request timed out").locator(".sub"), "Mark not dispatched…");
  await dialog.getByText("This records that GitHub has no run for this dispatch. It is not retried by itself.").waitFor();
  await dialog.getByRole("button", { name: "Mark not dispatched", exact: true }).click();
  await row("Operator confirmed the dispatch did not create a run").waitFor();

  await chooseFrom(row("Mobile weekly build").locator(".sub"), "Only this schedule");
  await page.locator(".filter-chips .chip", { hasText: mobile.name }).waitFor();
  await page.waitForFunction(() => document.querySelectorAll("#history .timeline li").length === 1);
  assert.equal(new URL(page.url()).searchParams.get("schedule"), String(mobile.id), "the schedule is in the URL");
  const menu = await openMenuOn(row("Mobile weekly build").locator(".sub"));
  await menu.locator(".active", { hasText: "Only this schedule" }).waitFor();

  // Under its schedule, a dispatch that offers nothing leaves the browser's own menu alone.
  await page.goto(`${origin}/?schedule=${nightly.id}`);
  const recent = page.locator("#detail .timeline li:not(.skeleton)");
  await recent.filter({ hasText: "Skipped" }).waitFor();
  assert.equal(await recent.filter({ hasText: "Skipped" }).evaluate((el) => el.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 }))), true, "the browser's menu opens");
  await chooseFrom(recent.filter({ hasText: "Success" }).first().locator(".t"), "Open run");
  await page.waitForURL((url) => url.pathname === "/runs" && url.searchParams.get("repository") === nightly.repository && url.searchParams.has("run"));
}

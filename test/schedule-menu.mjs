import assert from "node:assert/strict";
import { chooseFrom, openMenu, openMenuOn, required } from "./browser-helpers.mjs";

/**
 * A schedule's menu acts on the row it was opened on and leaves the open schedule open, also when that schedule was
 * paused or deleted elsewhere meanwhile. What it offers is `test/actions.test.ts`'s.
 * @param {import("./browser-helpers.mjs").Demo} demo
 */
export async function checkScheduleMenu({ origin, page, h }) {
  await page.setViewportSize({ width: 1440, height: 900 });
  const refreshBrowser = () =>
    page.evaluate(async () => {
      const script = document.querySelector('script[type="module"]');
      if (!(script instanceof HTMLScriptElement)) throw new Error("Missing page module");
      const { refresh } = await import(new URL("./lib/api.js", script.src).href);
      await refresh(undefined, true);
    });
  const menu = openMenu(page);
  const open = await h.createSchedule({ name: "Alpha Anchor", cron: "15 4 * * *" });
  const other = await h.createSchedule({ name: "Beta Target", cron: "45 5 * * *" });
  const row = (/** @type {{ id: number }} */ schedule) => page.locator(`#schedule-list a[href*="schedule=${schedule.id}"]`);
  const title = page.locator("#detail .detail-head h2");
  const ask = page.locator("#ask");
  const says = (/** @type {string} */ text) => page.locator("#status:popover-open", { hasText: text }).waitFor();
  await page.goto(`${origin}/?schedule=${open.id}`);
  await title.getByText(open.name).waitFor();
  const address = page.url();
  const stays = async () => assert.deepEqual([page.url(), await title.textContent()], [address, open.name], "the open schedule stays open");
  /** @param {import("playwright-core").Locator} target @param {string} name */
  const remove = async (target, name) => {
    await chooseFrom(target, "Delete…");
    await ask.getByRole("heading", { name: `Delete ${name}?` }).waitFor();
    await ask.locator("button.danger-fill").click();
    await ask.waitFor({ state: "detached" });
  };

  await chooseFrom(row(other), "Run now");
  await says(`${other.name}:`);
  await stays();

  // Paused elsewhere while the menu is open, it is neither paused again nor resumed.
  /** @type {string[]} */
  const toggles = [];
  page.on("request", (request) => void (/\/(pause|resume)$/.test(request.url()) && toggles.push(request.url())));
  await openMenuOn(row(other));
  await h.call("POST", `/api/schedules/${other.id}/pause`);
  await refreshBrowser();
  await row(other).locator(".lead.off", { hasText: "Paused" }).waitFor();
  await menu.getByRole("menuitem", { name: "Pause" }).click();
  await says(`${other.name} is already paused`);
  assert.deepEqual(toggles, [], "a menu that is out of date sends nothing");
  await chooseFrom(row(other), "Resume");
  await row(other).locator(".lead.off").waitFor({ state: "detached" });
  await stays();

  // Saving an edit opens what was edited.
  await chooseFrom(row(other), "Edit…");
  await page.locator("#editor[open]").getByRole("heading", { name: `Edit ${other.name}` }).waitFor();
  await page.locator("#f-name").fill("Beta edited");
  await page.locator("#editor-submit").click();
  await page.waitForURL((url) => url.searchParams.get("schedule") === String(other.id));
  await title.getByText("Beta edited").waitFor();
  await row(open).click();
  await title.getByText(open.name).waitFor();
  await remove(row(other), "Beta edited");
  await row(other).waitFor({ state: "detached" });
  await stays();

  // Deleted elsewhere while the menu is open, whether or not the page has heard of it.
  for (const [name, action, heard] of /** @type {const} */ ([["Gone and heard", "Edit…", true], ["Gone unheard", "Run now", false]])) {
    const gone = await h.createSchedule({ name });
    await refreshBrowser();
    await openMenuOn(row(gone));
    await h.call("DELETE", `/api/schedules/${gone.id}`);
    if (heard) {
      await refreshBrowser();
      await row(gone).waitFor({ state: "detached" });
    }
    await menu.getByRole("menuitem", { name: action }).click();
    await page.locator("#status.error:popover-open", { hasText: `${name} was deleted` }).waitFor();
    await row(gone).waitFor({ state: "detached" });
    assert.equal(await page.locator("#editor[open]").count(), 0, "no editor opens for a schedule that is gone");
  }

  // Deleting the open schedule opens the first one left on a wide screen, and returns to the list on a narrow one.
  await remove(row(open), open.name);
  const first = required(await page.locator("#schedule-list .name").first().textContent());
  assert.notEqual(first, open.name);
  await title.getByText(first).waitFor();
  const current = required(await page.locator("#schedule-list a[aria-current='true']").getAttribute("href"));
  await page.waitForURL((url) => url.search === new URL(current, origin).search);

  const narrow = await h.createSchedule({ name: "Narrow target" });
  await page.setViewportSize({ width: 382, height: 580 });
  await page.goto(`${origin}/?schedule=${narrow.id}`);
  await title.getByText(narrow.name).waitFor();
  await remove(title, narrow.name);
  await page.locator("#split:not(.has-selection)").waitFor();
  await page.waitForURL((url) => !url.searchParams.has("schedule"));
  assert.equal(await row(narrow).count(), 0, "the deleted schedule leaves the list");
}

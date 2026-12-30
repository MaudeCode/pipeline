import assert from "node:assert/strict";
import { readsFinished, trackReads } from "./browser-reads.mjs";

/**
 * Verify schedule context menus on list rows and `.detail-head`:
 * - Detail bar keeps the exact icon buttons, names and order (`Run now`, `Pause`/`Resume`, `Edit`, `Delete`).
 * - Right-clicking a non-open schedule row or `.detail-head` opens the shared menu with the expected groups and red `Delete…`.
 * - From a non-open row: Copy cron expression, History/Runs links, Run now (naming the schedule), Pause, Resume,
 *   Edit… (cancel keeps selection; save opens edited schedule), and Delete… act on that schedule without changing
 *   the open schedule or URL (except after saving an edit).
 * - Stale state while menu is open: pausing a schedule already paused elsewhere sends no duplicate pause request;
 *   acting on a schedule deleted elsewhere (with or without a prior live refresh) reports a clear error.
 * - Deleting the open schedule from its row (wide) selects the first remaining schedule, and from `.detail-head`
 *   (narrow) returns to the list.
 * @param {import("./browser-helpers.mjs").Demo} demo
 */
export async function checkScheduleMenu({ engine, origin, page, h }) {
  await page.setViewportSize({ width: 1440, height: 900 });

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

  const refreshBrowser = () =>
    page.evaluate(async () => {
      const script = document.querySelector('script[type="module"]');
      if (!(script instanceof HTMLScriptElement)) throw new Error("Missing page module");
      const { refresh } = await import(new URL("./lib/api.js", script.src).href);
      await refresh(undefined, true);
    });

  const menu = page.locator('[role="menu"]:popover-open');

  // Seed two dedicated schedules so mutations never interfere with the rest of the demo world.
  const targetA = await h.createSchedule({ name: "Alpha Anchor", cron: "15 4 * * *", timezone: "UTC" });
  const targetB = await h.createSchedule({ name: "Beta Target", cron: "45 5 * * *", timezone: "UTC" });

  await page.goto(`${origin}/?schedule=${targetA.id}`);
  await page.locator("#detail .detail-head h2", { hasText: targetA.name }).waitFor();
  await installClipboardCapture();

  const rowA = page.locator(`#schedule-list a[href*="schedule=${targetA.id}"]`);
  const rowB = page.locator(`#schedule-list a[href*="schedule=${targetB.id}"]`);
  await rowA.waitFor();
  await rowB.waitFor();

  // 1. Detail bar has the exact icon buttons, names and order as before.
  const barButtons = await page.locator(".detail-bar .toolbar button").evaluateAll((nodes) =>
    nodes.map((node) => ({
      label: node.getAttribute("aria-label"),
      title: node.getAttribute("title"),
      icon: node.querySelector("use")?.getAttribute("href"),
      danger: node.classList.contains("danger"),
    })),
  );
  assert.deepEqual(
    barButtons,
    [
      { label: "Run now", title: "Run now", icon: "#i-zap", danger: false },
      { label: "Pause", title: "Pause", icon: "#i-pause", danger: false },
      { label: "Edit", title: "Edit", icon: "#i-pencil", danger: false },
      { label: "Delete", title: "Delete", icon: "#i-trash-2", danger: true },
    ],
    `${engine}: schedule detail bar preserves icon buttons, names and order`,
  );

  // 2. Right-clicking a non-open schedule row opens the shared menu with link actions + 4 schedule groups.
  await rowB.click({ button: "right" });
  assert.equal(await menu.count(), 1, `${engine}: right-clicking a schedule row opens the context menu`);
  const rowLabels = (await menu.locator('[role="menuitem"]').allTextContents()).map((t) => t.trim());
  assert.deepEqual(
    rowLabels,
    [
      "Open in new tab",
      "Copy link",
      "Run now",
      "Pause",
      "Edit…",
      "Duplicate…",
      "History of this schedule",
      "Runs in this repository",
      "Copy cron expression",
      "Delete…",
    ],
    `${engine}: schedule row menu lists link actions then the four schedule action groups`,
  );
  assert.equal(await menu.locator('[role="separator"]').count(), 4, `${engine}: schedule row menu separates all five groups`);
  const deleteRowItem = menu.getByRole("menuitem", { name: "Delete…" });
  assert.equal(await deleteRowItem.evaluate((el) => el.classList.contains("danger")), true, `${engine}: Delete… is marked danger`);

  // Verify links point to Beta Target's history and repository runs.
  const historyItem = menu.getByRole("menuitem", { name: "History of this schedule" });
  assert.equal(await historyItem.getAttribute("href"), `/history?schedule=${targetB.id}`, `${engine}: History of this schedule links to schedule history`);
  const runsItem = menu.getByRole("menuitem", { name: "Runs in this repository" });
  assert.equal(
    await runsItem.getAttribute("href"),
    `/runs?repository=${encodeURIComponent(targetB.repository)}`,
    `${engine}: Runs in this repository links to repository runs`,
  );

  // 3. Copy cron expression from non-open row leaves open schedule and URL intact.
  const urlBefore = page.url();
  await menu.getByRole("menuitem", { name: "Copy cron expression" }).click();
  await menu.waitFor({ state: "hidden" });
  await page.locator("#status:popover-open", { hasText: `Copied ${targetB.cron}` }).waitFor();
  assert.deepEqual(await page.evaluate(() => /** @type {any} */ (window).__copied), [targetB.cron], `${engine}: Copy cron expression copies target cron`);
  assert.equal(page.url(), urlBefore, `${engine}: Copy cron expression keeps URL unchanged`);
  assert.equal((await page.locator("#detail .detail-head h2").textContent())?.trim(), targetA.name, `${engine}: Copy cron expression keeps open schedule unchanged`);

  // 4. Right-clicking `.detail-head` opens the schedule menu without link actions.
  await page.locator("#detail .detail-title h2").click({ button: "right" });
  await menu.waitFor();
  const headLabels = (await menu.locator('[role="menuitem"]').allTextContents()).map((t) => t.trim());
  assert.deepEqual(
    headLabels,
    [
      "Run now",
      "Pause",
      "Edit…",
      "Duplicate…",
      "History of this schedule",
      "Runs in this repository",
      "Copy cron expression",
      "Delete…",
    ],
    `${engine}: detail head menu lists the four schedule action groups without link actions`,
  );
  assert.equal(await menu.locator('[role="separator"]').count(), 3, `${engine}: detail head menu separates the four groups`);
  await page.keyboard.press("Escape");
  await menu.waitFor({ state: "hidden" });

  // 5. History of this schedule and Runs in this repository navigate from the menu.
  await rowB.click({ button: "right" });
  await menu.waitFor();
  await Promise.all([
    page.waitForURL((url) => url.pathname === "/history" && url.searchParams.get("schedule") === String(targetB.id)),
    menu.getByRole("menuitem", { name: "History of this schedule" }).click(),
  ]);
  await page.locator(".filter-chips .chip", { hasText: targetB.name }).waitFor();
  await page.goto(urlBefore);
  await page.locator("#detail .detail-head h2", { hasText: targetA.name }).waitFor();

  await trackReads(page);
  await rowB.click({ button: "right" });
  await menu.waitFor();
  await Promise.all([
    page.waitForURL((url) => url.pathname === "/runs" && url.searchParams.get("repository") === targetB.repository),
    page.waitForResponse((r) => new URL(r.url()).pathname === "/api/runs"),
    menu.getByRole("menuitem", { name: "Runs in this repository" }).click(),
  ]);
  await page.locator("#run-list a").first().waitFor();
  await readsFinished(page);
  await page.goto(urlBefore);
  await page.locator("#detail .detail-head h2", { hasText: targetA.name }).waitFor();

  // 6. Run now from non-open row B notifies with B's name and leaves A and URL unchanged.
  await rowB.click({ button: "right" });
  await menu.waitFor();
  await menu.getByRole("menuitem", { name: "Run now" }).click();
  await menu.waitFor({ state: "hidden" });
  await page.locator("#status:popover-open", { hasText: `${targetB.name}:` }).waitFor();
  assert.equal(page.url(), urlBefore, `${engine}: Run now from non-open row keeps URL unchanged`);
  assert.equal((await page.locator("#detail .detail-head h2").textContent())?.trim(), targetA.name, `${engine}: Run now from non-open row keeps open schedule unchanged`);
  const occRes = await h.call("GET", `/api/occurrences?scheduleId=${targetB.id}&limit=5`);
  assert(occRes.body.occurrences.length >= 1, `${engine}: Run now triggered the clicked schedule on the server`);

  // 7. Pause and Resume from non-open row B act on B and leave A and URL unchanged.
  await rowB.click({ button: "right" });
  await menu.waitFor();
  await menu.getByRole("menuitem", { name: "Pause" }).click();
  await menu.waitFor({ state: "hidden" });
  await rowB.locator(".lead.off", { hasText: "Paused" }).waitFor();
  assert.equal(page.url(), urlBefore, `${engine}: Pause from non-open row keeps URL unchanged`);
  assert.equal((await page.locator("#detail .detail-head h2").textContent())?.trim(), targetA.name, `${engine}: Pause from non-open row keeps open schedule unchanged`);

  await rowB.click({ button: "right" });
  await menu.waitFor();
  assert.equal(await menu.getByRole("menuitem", { name: "Resume" }).count(), 1, `${engine}: paused schedule menu offers Resume`);
  await menu.getByRole("menuitem", { name: "Resume" }).click();
  await menu.waitFor({ state: "hidden" });
  await rowB.locator(".lead.off").waitFor({ state: "detached" });
  assert.equal(page.url(), urlBefore, `${engine}: Resume from non-open row keeps URL unchanged`);
  assert.equal((await page.locator("#detail .detail-head h2").textContent())?.trim(), targetA.name, `${engine}: Resume from non-open row keeps open schedule unchanged`);

  // 8. A schedule paused elsewhere while the menu is open is not paused again (nor resumed).
  /** @type {string[]} */
  const togglePosts = [];
  const onRequest = (/** @type {import("playwright-core").Request} */ req) => {
    if (req.method() === "POST" && (req.url().endsWith(`/api/schedules/${targetB.id}/pause`) || req.url().endsWith(`/api/schedules/${targetB.id}/resume`))) {
      togglePosts.push(req.url());
    }
  };
  page.on("request", onRequest);
  try {
    await rowB.click({ button: "right" });
    await menu.waitFor();
    assert.equal(await menu.getByRole("menuitem", { name: "Pause" }).count(), 1, `${engine}: active schedule menu offers Pause`);
    const pausedElsewhere = await h.call("POST", `/api/schedules/${targetB.id}/pause`);
    assert.equal(pausedElsewhere.status, 200, `${engine}: pausing schedule elsewhere succeeds`);
    await refreshBrowser();
    await rowB.locator(".lead.off", { hasText: "Paused" }).waitFor();
    // Menu stays open; clicking Pause must not send another /pause or /resume request.
    assert.equal(await menu.count(), 1, `${engine}: live refresh leaves schedule menu open`);
    await menu.getByRole("menuitem", { name: "Pause" }).click();
    await menu.waitFor({ state: "hidden" });
    await page.locator("#status:popover-open", { hasText: `${targetB.name} is already paused` }).waitFor();
    assert.deepEqual(togglePosts, [], `${engine}: stale Pause click sends no pause or resume request`);
  } finally {
    page.off("request", onRequest);
  }
  await h.call("POST", `/api/schedules/${targetB.id}/resume`);
  await refreshBrowser();
  await rowB.locator(".lead.off").waitFor({ state: "detached" });

  // 9. Edit… from non-open row B: cancelling keeps A open; saving opens edited B.
  await rowB.click({ button: "right" });
  await menu.waitFor();
  await menu.getByRole("menuitem", { name: "Edit…" }).click();
  await menu.waitFor({ state: "hidden" });
  await page.locator("#editor[open]").waitFor();
  assert.equal((await page.locator("#editor-heading").textContent())?.trim(), `Edit ${targetB.name}`, `${engine}: Edit… opens editor for clicked schedule`);
  await page.locator("#editor button", { hasText: "Cancel" }).click();
  await page.locator("#editor:not([open])").waitFor({ state: "attached" });
  assert.equal(page.url(), urlBefore, `${engine}: cancelling Edit… keeps URL unchanged`);
  assert.equal((await page.locator("#detail .detail-head h2").textContent())?.trim(), targetA.name, `${engine}: cancelling Edit… keeps open schedule unchanged`);

  const editedName = `${targetB.name} edited`;
  await rowB.click({ button: "right" });
  await menu.waitFor();
  await menu.getByRole("menuitem", { name: "Edit…" }).click();
  await menu.waitFor({ state: "hidden" });
  await page.locator("#editor[open]").waitFor();
  await page.locator("#f-name").fill(editedName);
  await page.locator("#editor-submit").click();
  await page.locator("#editor:not([open])").waitFor({ state: "attached" });
  await page.waitForURL((url) => url.searchParams.get("schedule") === String(targetB.id));
  await page.locator("#detail .detail-head h2", { hasText: editedName }).waitFor();

  // Switch back to A before deleting B from its non-open row.
  await rowA.click();
  await page.waitForURL((url) => url.searchParams.get("schedule") === String(targetA.id));
  await page.locator("#detail .detail-head h2", { hasText: targetA.name }).waitFor();

  // 10. Delete… from non-open row B removes B and leaves A and URL unchanged.
  await rowB.click({ button: "right" });
  await menu.waitFor();
  await menu.getByRole("menuitem", { name: "Delete…" }).click();
  await menu.waitFor({ state: "hidden" });
  await page.locator("#ask[open]").waitFor();
  assert.equal((await page.locator("#ask-heading").textContent())?.trim(), `Delete ${editedName}?`, `${engine}: Delete… confirmation names clicked schedule`);
  await page.locator("#ask button.danger-fill").click();
  await page.locator("#ask").waitFor({ state: "detached" });
  await rowB.waitFor({ state: "detached" });
  await page.locator("#status:popover-open", { hasText: `Deleted ${editedName}` }).waitFor();
  assert.equal(page.url(), urlBefore, `${engine}: Delete… from non-open row keeps URL unchanged`);
  assert.equal((await page.locator("#detail .detail-head h2").textContent())?.trim(), targetA.name, `${engine}: Delete… from non-open row keeps open schedule unchanged`);

  // 11. Schedule deleted elsewhere while menu is open gives a clear message (both after refresh and before refresh).
  const goneRefreshed = await h.createSchedule({ name: "Ephemeral Refreshed" });
  await refreshBrowser();
  const rowRefreshed = page.locator(`#schedule-list a[href*="schedule=${goneRefreshed.id}"]`);
  await rowRefreshed.waitFor();
  await rowRefreshed.click({ button: "right" });
  await menu.waitFor();
  await h.call("DELETE", `/api/schedules/${goneRefreshed.id}`);
  await refreshBrowser();
  await rowRefreshed.waitFor({ state: "detached" });
  assert.equal(await menu.count(), 1, `${engine}: menu remains open after schedule deleted elsewhere`);
  await menu.getByRole("menuitem", { name: "Edit…" }).click();
  await menu.waitFor({ state: "hidden" });
  await page.locator("#status.error:popover-open", { hasText: `${goneRefreshed.name} was deleted` }).waitFor();
  assert.equal(await page.locator("#editor[open]").count(), 0, `${engine}: Edit… does not open editor for deleted schedule`);

  const goneUnrefreshed = await h.createSchedule({ name: "Ephemeral Stale" });
  await refreshBrowser();
  const rowStale = page.locator(`#schedule-list a[href*="schedule=${goneUnrefreshed.id}"]`);
  await rowStale.waitFor();
  await rowStale.click({ button: "right" });
  await menu.waitFor();
  await h.call("DELETE", `/api/schedules/${goneUnrefreshed.id}`);
  await menu.getByRole("menuitem", { name: "Run now" }).click();
  await menu.waitFor({ state: "hidden" });
  await page.locator("#status.error:popover-open", { hasText: `${goneUnrefreshed.name} was deleted` }).waitFor();
  await rowStale.waitFor({ state: "detached" });

  // 12. Deleting the OPEN schedule from its row on a wide viewport selects the first remaining schedule.
  await rowA.click({ button: "right" });
  await menu.waitFor();
  await menu.getByRole("menuitem", { name: "Delete…" }).click();
  await menu.waitFor({ state: "hidden" });
  await page.locator("#ask[open]").waitFor();
  await page.locator("#ask button.danger-fill").click();
  await page.locator("#ask").waitFor({ state: "detached" });
  await rowA.waitFor({ state: "detached" });
  const firstRemainingName = (await page.locator("#schedule-list .name").first().textContent())?.trim() ?? "";
  assert(firstRemainingName && firstRemainingName !== targetA.name, `${engine}: another schedule leads the list after deleting open schedule`);
  await page.locator("#detail .detail-head h2", { hasText: firstRemainingName }).waitFor();
  const currentHref = await page.locator("#schedule-list a[aria-current='true']").getAttribute("href");
  const expectedId = currentHref ? new URL(currentHref, origin).searchParams.get("schedule") : null;
  assert(expectedId, `${engine}: first remaining schedule is marked current`);
  await page.waitForURL((url) => url.searchParams.get("schedule") === expectedId);

  // 13. Deleting the OPEN schedule on a narrow viewport (single pane) returns to the list.
  const narrowTarget = await h.createSchedule({ name: "Narrow Delete Target" });
  await page.setViewportSize({ width: 382, height: 580 });
  await page.goto(`${origin}/?schedule=${narrowTarget.id}`);
  await page.locator("#detail .detail-head h2", { hasText: narrowTarget.name }).waitFor();
  assert.equal(await page.locator("#split.has-selection").count(), 1, `${engine}: narrow viewport shows open schedule detail`);
  await page.locator("#detail .detail-title h2").click({ button: "right" });
  await menu.waitFor();
  await menu.getByRole("menuitem", { name: "Delete…" }).click();
  await menu.waitFor({ state: "hidden" });
  await page.locator("#ask[open]").waitFor();
  await page.locator("#ask button.danger-fill").click();
  await page.locator("#ask").waitFor({ state: "detached" });
  await page.locator("#split:not(.has-selection)").waitFor();
  await page.waitForURL((url) => !url.searchParams.has("schedule"));
  assert.equal(await page.locator(`#schedule-list a[href*="schedule=${narrowTarget.id}"]`).count(), 0, `${engine}: deleted schedule is removed from narrow list`);
}

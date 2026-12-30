import assert from "node:assert/strict";
import { box } from "./browser-helpers.mjs";

/**
 * Verify right-clicking dispatch rows (`dispatchItem` in `public/ui/timeline.js`) on History and on a schedule's
 * Recent dispatches:
 * - Right-clicking anywhere on a dispatch opens its menu, with link actions only when the pointer is over a link.
 * - Dispatches without a run, error or review state do not offer what they do not have.
 * - Shared conditions between row icon buttons and context menu (including accepted-without-run vs needsReview).
 * - "Copy error" copies the full error even when the single-line summary truncates it.
 * - A dispatch needing review can be resolved via Check GitHub, Link run… and Mark not dispatched… from the menu,
 *   using the exact same confirmation dialogs as the buttons.
 * - "Only this schedule" narrows History, shows the chip, marks the item active, and survives a reload.
 * - On a schedule's detail (compact timeline), schedule-navigation/filter items are omitted and rows with no actions
 *   leave the browser context menu alone.
 * @param {import("./browser-helpers.mjs").Demo} demo
 */
export async function checkDispatchMenu({ engine, origin, page, h, atRest }) {
  await page.setViewportSize({ width: 1440, height: 900 });

  const { store } = h.app;
  const schedules = await store.listSchedules();
  const smoke = schedules.find((s) => s.name === "Web smoke test");
  const nightly = schedules.find((s) => s.name === "API nightly");
  const mobile = schedules.find((s) => s.name === "Mobile weekly build");
  assert(smoke && nightly && mobile, `${engine}: demo schedules exist`);

  const now = h.clock.now();
  const MINUTE = 60_000;
  const LONG_ERROR =
    "GitHub Actions dispatch failed after gateway timeout while waiting for workflow_dispatch acknowledgement: "
    + "upstream edge proxy closed connection before returning workflow_run_id (trace-id=pipe-108-full-error-check-9876543210)";

  // Seed deterministic dispatch states:
  // 1. Unknown attempt with a unique matching GitHub run -> resolved via "Check GitHub".
  const reconcileAt = now - 35 * MINUTE;
  const reconcileOcc = await store.insertOccurrence(smoke.id, "manual", reconcileAt, "claimed", reconcileAt);
  assert(reconcileOcc, `${engine}: seeded reconcile occurrence`);
  const reconcileClaim = await store.beginAttempt(reconcileOcc, reconcileAt);
  assert(reconcileClaim, `${engine}: seeded reconcile attempt`);
  await store.finishAttempt(reconcileClaim.attemptId, {
    state: "unknown",
    error: "Reconcile candidate lost response",
  }, reconcileAt);
  const reconcileRun = h.fake.addRun({
    repository: smoke.repository,
    workflow: smoke.workflow,
    event: "workflow_dispatch",
    ref: smoke.ref,
    status: "completed",
    conclusion: "success",
    createdAt: reconcileAt + 2_000,
  });

  // 2. Unknown attempt with a long error and a manually linkable run -> tests "Copy error" (full text) and "Link run…".
  const linkAt = now - 75 * MINUTE;
  const linkOcc = await store.insertOccurrence(smoke.id, "manual", linkAt, "claimed", linkAt);
  assert(linkOcc, `${engine}: seeded link occurrence`);
  const linkClaim = await store.beginAttempt(linkOcc, linkAt);
  assert(linkClaim, `${engine}: seeded link attempt`);
  await store.finishAttempt(linkClaim.attemptId, {
    state: "unknown",
    error: LONG_ERROR,
  }, linkAt);
  const manualRun = h.fake.addRun({
    repository: smoke.repository,
    workflow: smoke.workflow,
    event: "workflow_dispatch",
    ref: smoke.ref,
    status: "completed",
    conclusion: "success",
    createdAt: linkAt + 15 * MINUTE,
  });

  // 3. Accepted attempt without a run -> offers ONLY "Check GitHub" (not "Link run…" or "Mark not dispatched…").
  const acceptedAt = now - 95 * MINUTE;
  const acceptedOcc = await store.insertOccurrence(nightly.id, "manual", acceptedAt, "claimed", acceptedAt);
  assert(acceptedOcc, `${engine}: seeded accepted-no-run occurrence`);
  const acceptedClaim = await store.beginAttempt(acceptedOcc, acceptedAt);
  assert(acceptedClaim, `${engine}: seeded accepted-no-run attempt`);
  await store.finishAttempt(acceptedClaim.attemptId, {
    state: "accepted",
    httpStatus: 204,
  }, acceptedAt);

  await h.app.drain();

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

  const menu = page.locator('[role="menu"]:popover-open');
  const menuLabels = async () => (await menu.locator('[role="menuitem"]').allTextContents()).map((t) => t.trim());

  // --- History page ---
  await page.goto(origin + "/history");
  await page.locator("#history .timeline li").first().waitFor();
  await installClipboardCapture();

  // 1. Dispatch with run, no error, no review (API nightly Success): right-click non-link, schedule link, and run badge link.
  const successRow = page.locator("#history .timeline li", { hasText: "API nightly" }).filter({ hasText: "Success" }).first();
  await successRow.waitFor();
  const successHeight = (await box(successRow)).height;
  assert(successHeight <= 84, `${engine}: normal dispatch row keeps its compact two-line height (${successHeight}px)`);

  await successRow.locator(".t").click({ button: "right" });
  assert.equal(await menu.count(), 1, `${engine}: right-clicking a dispatch row on History opens the context menu`);
  assert.deepEqual(
    await menuLabels(),
    ["Open run", "Open run on GitHub", "Re-run all jobs", "Open schedule", "Only this schedule"],
    `${engine}: successful dispatch with run offers run, rerun, and schedule actions`,
  );
  assert.equal(await menu.locator('[role="separator"]').count(), 2, `${engine}: run, rerun, and schedule groups are separated`);

  const openRunHref = await menu.getByRole("menuitem", { name: "Open run", exact: true }).getAttribute("href");
  assert(openRunHref && openRunHref.startsWith(`/runs?repository=${encodeURIComponent(nightly.repository)}&run=`), `${engine}: Open run points to the run in Pipeline (${openRunHref})`);
  const openRunGh = menu.getByRole("menuitem", { name: "Open run on GitHub", exact: true });
  assert.equal(await openRunGh.getAttribute("target"), "_blank", `${engine}: Open run on GitHub opens in a new tab`);
  assert((await openRunGh.getAttribute("href") ?? "").includes(`/actions/runs/`), `${engine}: Open run on GitHub points to GitHub actions run`);
  assert.equal(
    await menu.getByRole("menuitem", { name: "Open schedule", exact: true }).getAttribute("href"),
    `/?schedule=${nightly.id}`,
    `${engine}: Open schedule points to the schedule detail`,
  );

  // Right-clicking the schedule name link prepends Open in new tab + Copy link for that schedule link.
  await page.keyboard.press("Escape");
  await menu.waitFor({ state: "hidden" });
  await successRow.locator("a.name").click({ button: "right" });
  await menu.waitFor();
  assert.deepEqual(
    await menuLabels(),
    ["Open in new tab", "Copy link", "Open run", "Open run on GitHub", "Re-run all jobs", "Open schedule", "Only this schedule"],
    `${engine}: right-clicking schedule link prepends link actions`,
  );
  assert.equal(
    await menu.getByRole("menuitem", { name: "Open in new tab", exact: true }).getAttribute("href"),
    `${origin}/?schedule=${nightly.id}`,
    `${engine}: Open in new tab targets the schedule link under the pointer`,
  );

  // Right-clicking the run badge link prepends Open in new tab + Copy link for the run link.
  await page.keyboard.press("Escape");
  await menu.waitFor({ state: "hidden" });
  await successRow.locator(".state a").click({ button: "right" });
  await menu.waitFor();
  assert.deepEqual(
    await menuLabels(),
    ["Open in new tab", "Copy link", "Open run", "Open run on GitHub", "Re-run all jobs", "Open schedule", "Only this schedule"],
    `${engine}: right-clicking run badge link prepends link actions`,
  );
  assert.equal(
    await menu.getByRole("menuitem", { name: "Open in new tab", exact: true }).getAttribute("href"),
    `${origin}${openRunHref}`,
    `${engine}: Open in new tab targets the run badge link under the pointer`,
  );

  // Open run navigates to the run.
  await Promise.all([
    page.waitForURL((url) => url.pathname === "/runs" && url.searchParams.get("repository") === nightly.repository && Boolean(url.searchParams.get("run"))),
    menu.getByRole("menuitem", { name: "Open run", exact: true }).click(),
  ]);

  // Return to History for the remaining cases.
  await page.goto(origin + "/history");
  await page.locator("#history .timeline li").first().waitFor();
  await installClipboardCapture();

  // 2. Dispatch with no run, no error, nothing to review (API nightly Skipped).
  const skippedRow = page.locator("#history .timeline li", { hasText: "API nightly" }).filter({ hasText: "Skipped" }).first();
  await skippedRow.waitFor();
  await skippedRow.locator(".sub").click({ button: "right" });
  await menu.waitFor();
  assert.deepEqual(
    await menuLabels(),
    ["Open schedule", "Only this schedule"],
    `${engine}: skipped dispatch offers neither run, review, nor error actions`,
  );
  await page.keyboard.press("Escape");
  await menu.waitFor({ state: "hidden" });

  // 3. Dispatch with error, no run, nothing to review (Mobile weekly build Rejected).
  const rejectedRow = page.locator("#history .timeline li", { hasText: "Mobile weekly build" }).filter({ hasText: "Rejected" }).first();
  await rejectedRow.waitFor();
  await rejectedRow.locator(".sub").click({ button: "right" });
  await menu.waitFor();
  assert.deepEqual(
    await menuLabels(),
    ["Open schedule", "Only this schedule", "Copy error"],
    `${engine}: rejected dispatch offers schedule actions and Copy error only`,
  );
  await page.keyboard.press("Escape");
  await menu.waitFor({ state: "hidden" });

  // 4. Accepted dispatch without a run: button and menu share the exact condition (Check GitHub only).
  const acceptedRow = page.locator("#history .timeline li", { hasText: "API nightly" }).filter({ hasText: "Accepted" }).first();
  await acceptedRow.waitFor();
  const acceptedButtons = await acceptedRow.locator(".row-action-group button").evaluateAll((els) => els.map((el) => el.getAttribute("aria-label")));
  assert.deepEqual(acceptedButtons, ["Check GitHub"], `${engine}: accepted-without-run row draws only Check GitHub button`);
  await acceptedRow.locator(".sub").click({ button: "right" });
  await menu.waitFor();
  assert.deepEqual(
    await menuLabels(),
    ["Check GitHub", "Open schedule", "Only this schedule"],
    `${engine}: accepted-without-run menu offers Check GitHub and not Link run… or Mark not dispatched…`,
  );
  await page.keyboard.press("Escape");
  await menu.waitFor({ state: "hidden" });

  // 5. "Copy error" copies the full error even when the line truncates it.
  // Use 951 px width so the long error reliably overflows the single line in both engines.
  await page.setViewportSize({ width: 951, height: 700 });
  const longErrorRow = page.locator("#history .timeline li", { hasText: "pipe-108-full-error-check-9876543210" }).first();
  await longErrorRow.waitFor();
  const truncated = await longErrorRow.locator(".sub").evaluate((el) => el.scrollWidth > el.clientWidth);
  assert.equal(truncated, true, `${engine}: long error is visually truncated on its line`);
  const reviewButtonLabels = await longErrorRow.locator(".row-action-group button").evaluateAll((els) => els.map((el) => el.getAttribute("aria-label")));
  assert.deepEqual(reviewButtonLabels, ["Check GitHub", "Link run…", "Mark not dispatched…"], `${engine}: review row draws all three review icon buttons`);

  await longErrorRow.locator(".sub").click({ button: "right" });
  await menu.waitFor();
  assert.deepEqual(
    await menuLabels(),
    ["Check GitHub", "Link run…", "Mark not dispatched…", "Open schedule", "Only this schedule", "Copy error"],
    `${engine}: needs-review dispatch with error offers review, schedule, and Copy error actions`,
  );
  await menu.getByRole("menuitem", { name: "Copy error", exact: true }).click();
  await menu.waitFor({ state: "hidden" });
  await page.locator("#status:popover-open", { hasText: "Copied error" }).waitFor();
  assert.equal(
    (await page.evaluate(() => /** @type {any} */ (window).__copied)).at(-1),
    LONG_ERROR,
    `${engine}: Copy error copies the whole untruncated error`,
  );
  await page.setViewportSize({ width: 1440, height: 900 });

  // 6. Resolve needing-review dispatches in all three ways from the menu, with the same dialogs as the buttons.
  // 6a. Check GitHub (reconcile finds and links reconcileRun).
  const reconcileRow = page.locator("#history .timeline li", { hasText: "Reconcile candidate lost response" }).first();
  await reconcileRow.waitFor();
  await reconcileRow.locator(".sub").click({ button: "right" });
  await menu.waitFor();
  await menu.getByRole("menuitem", { name: "Check GitHub", exact: true }).click();
  await menu.waitFor({ state: "hidden" });
  await page.locator("#status:popover-open", { hasText: `Linked run #${reconcileRun.id}` }).waitFor();
  await reconcileRow.locator(`.state a[href*="run=${reconcileRun.id}"]`).waitFor();
  assert.equal(await reconcileRow.locator(".row-action-group button").count(), 0, `${engine}: reconciled row drops review buttons`);
  await reconcileRow.locator(".t").click({ button: "right" });
  await menu.waitFor();
  assert.deepEqual(
    await menuLabels(),
    ["Open run", "Open run on GitHub", "Open schedule", "Only this schedule", "Copy error", "Cancel run"],
    `${engine}: reconciled row menu switches from review actions to run actions`,
  );
  await page.keyboard.press("Escape");
  await menu.waitFor({ state: "hidden" });

  // 6b. Link run… (opens askFor dialog with the same question as the button, links manualRun).
  await longErrorRow.locator(".sub").click({ button: "right" });
  await menu.waitFor();
  await menu.getByRole("menuitem", { name: "Link run…", exact: true }).click();
  await menu.waitFor({ state: "hidden" });
  const linkDialog = page.locator("dialog.confirm[open]");
  await linkDialog.waitFor();
  assert.equal((await linkDialog.locator("h2").textContent())?.trim(), "Link a run", `${engine}: Link run… dialog keeps its title`);
  assert.equal((await linkDialog.locator("label").textContent())?.trim(), "ID of the GitHub run this dispatch created", `${engine}: Link run… dialog keeps its label`);
  await linkDialog.locator("input").fill(String(manualRun.id));
  await linkDialog.getByRole("button", { name: "Link run", exact: true }).click();
  await linkDialog.waitFor({ state: "hidden" });
  await longErrorRow.locator(`.state a[href*="run=${manualRun.id}"]`).waitFor();
  assert.equal(await longErrorRow.locator(".row-action-group button").count(), 0, `${engine}: manually linked row drops review buttons`);
  await longErrorRow.locator(".t").click({ button: "right" });
  await menu.waitFor();
  assert.deepEqual(
    await menuLabels(),
    ["Open run", "Open run on GitHub", "Open schedule", "Only this schedule", "Copy error", "Cancel run"],
    `${engine}: manually linked row menu offers run actions instead of review actions`,
  );
  await page.keyboard.press("Escape");
  await menu.waitFor({ state: "hidden" });

  // 6c. Mark not dispatched… (opens confirmAction dialog with the same question as the button).
  const demoUnknownRow = page.locator("#history .timeline li", { hasText: "Dispatch request timed out; GitHub may have created a run" }).first();
  await demoUnknownRow.waitFor();
  await demoUnknownRow.locator(".sub").click({ button: "right" });
  await menu.waitFor();
  await menu.getByRole("menuitem", { name: "Mark not dispatched…", exact: true }).click();
  await menu.waitFor({ state: "hidden" });
  const confirmDialog = page.locator("dialog.confirm[open]");
  await confirmDialog.waitFor();
  assert.equal((await confirmDialog.locator("h2").textContent())?.trim(), "Mark as not dispatched?", `${engine}: Mark not dispatched… dialog keeps its title`);
  assert(
    ((await confirmDialog.textContent()) ?? "").includes("This records that GitHub has no run for this dispatch. It is not retried by itself."),
    `${engine}: Mark not dispatched… dialog keeps its confirmation copy`,
  );
  await confirmDialog.getByRole("button", { name: "Mark not dispatched", exact: true }).click();
  await confirmDialog.waitFor({ state: "hidden" });
  const abandonedRow = page.locator("#history .timeline li", { hasText: "Operator confirmed the dispatch did not create a run" }).first();
  await abandonedRow.waitFor();
  assert.equal(await abandonedRow.locator(".row-action-group button").count(), 0, `${engine}: abandoned row drops review buttons`);
  await abandonedRow.locator(".t").click({ button: "right" });
  await menu.waitFor();
  assert.deepEqual(
    await menuLabels(),
    ["Open schedule", "Only this schedule", "Copy error"],
    `${engine}: abandoned row offers neither run nor review actions`,
  );
  await page.keyboard.press("Escape");
  await menu.waitFor({ state: "hidden" });

  // 7. "Only this schedule" narrows History, shows the chip, and survives a reload.
  await rejectedRow.locator(".sub").click({ button: "right" });
  await menu.waitFor();
  await menu.getByRole("menuitem", { name: "Only this schedule", exact: true }).click();
  await menu.waitFor({ state: "hidden" });
  await page.waitForFunction((id) => new URL(location.href).searchParams.get("schedule") === id, String(mobile.id));
  await page.locator(".filter-chips .chip", { hasText: "Mobile weekly build" }).waitFor();
  await page.waitForFunction(() => document.querySelectorAll("#history .timeline li").length === 1);
  assert.equal(await page.locator("#history .timeline li", { hasText: "Mobile weekly build" }).count(), 1, `${engine}: Only this schedule narrows History to that schedule`);

  // Reopen menu while filtered: "Only this schedule" is marked active.
  await page.locator("#history .timeline li").first().locator(".sub").click({ button: "right" });
  await menu.waitFor();
  assert.equal(
    await menu.getByRole("menuitem", { name: "Only this schedule", exact: true }).evaluate((el) => el.classList.contains("active")),
    true,
    `${engine}: Only this schedule marks active when already filtering by that schedule`,
  );
  await page.keyboard.press("Escape");
  await menu.waitFor({ state: "hidden" });

  // Reloading preserves the schedule filter, chip, and narrowed list.
  await page.reload();
  await page.locator(".filter-chips .chip", { hasText: "Mobile weekly build" }).waitFor();
  await page.locator("#history .timeline li", { hasText: "Mobile weekly build" }).first().waitFor();
  assert.equal(new URL(page.url()).searchParams.get("schedule"), String(mobile.id), `${engine}: schedule filter stays in URL after reload`);
  assert.equal(await page.locator("#history .timeline li").count(), 1, `${engine}: narrowed History list survives reload`);

  // "Open schedule" navigates to that schedule's detail page.
  await page.locator("#history .timeline li").first().locator(".sub").click({ button: "right" });
  await menu.waitFor();
  await Promise.all([
    page.waitForURL((url) => url.pathname === "/" && url.searchParams.get("schedule") === String(mobile.id)),
    menu.getByRole("menuitem", { name: "Open schedule", exact: true }).click(),
  ]);

  // --- Schedule detail page (Recent dispatches, compact: true) ---
  await page.locator("#detail .timeline li:not(.skeleton)").first().waitFor();
  await installClipboardCapture();

  // Rejected dispatch on Mobile weekly build detail: only Copy error (no Open schedule / Only this schedule).
  const detailRejected = page.locator("#detail .timeline li", { hasText: "Rejected" }).first();
  await detailRejected.waitFor();
  await detailRejected.locator(".sub").click({ button: "right" });
  await menu.waitFor();
  assert.deepEqual(
    await menuLabels(),
    ["Copy error"],
    `${engine}: compact dispatch with error only offers Copy error`,
  );
  await menu.getByRole("menuitem", { name: "Copy error", exact: true }).click();
  await menu.waitFor({ state: "hidden" });
  assert.equal(
    (await page.evaluate(() => /** @type {any} */ (window).__copied)).at(-1),
    "Workflow does not have 'workflow_dispatch' trigger",
    `${engine}: Copy error works from a schedule's Recent dispatches`,
  );

  // Switch to API nightly detail: check run badge link, non-link area, accepted-no-run, and Skipped (no menu).
  await page.locator("#schedule-list a", { hasText: "API nightly" }).click();
  await page.waitForFunction((id) => new URL(location.href).searchParams.get("schedule") === id, String(nightly.id));
  await page.locator("#detail .timeline li:not(.skeleton)", { hasText: "Skipped" }).waitFor();

  const detailSuccess = page.locator("#detail .timeline li", { hasText: "Success" }).first();
  const detailRunHref = await detailSuccess.locator(".state a").getAttribute("href");
  assert(detailRunHref && detailRunHref.startsWith("/runs?"), `${engine}: compact success row has run badge link`);

  // Right-click on the run badge link -> Open in new tab + Copy link + Open run + Open run on GitHub.
  await detailSuccess.locator(".state a").click({ button: "right" });
  await menu.waitFor();
  assert.deepEqual(
    await menuLabels(),
    ["Open in new tab", "Copy link", "Open run", "Open run on GitHub", "Re-run all jobs"],
    `${engine}: compact dispatch run badge link opens link and run actions without schedule items`,
  );
  assert.equal(
    await menu.getByRole("menuitem", { name: "Open in new tab", exact: true }).getAttribute("href"),
    `${origin}${detailRunHref}`,
    `${engine}: compact Open in new tab points to the run badge URL`,
  );
  await page.keyboard.press("Escape");
  await menu.waitFor({ state: "hidden" });

  // Right-click on non-link area of compact success row -> Open run + Open run on GitHub only.
  await detailSuccess.locator(".t").click({ button: "right" });
  await menu.waitFor();
  assert.deepEqual(
    await menuLabels(),
    ["Open run", "Open run on GitHub", "Re-run all jobs"],
    `${engine}: compact dispatch non-link right-click omits Open in new tab and schedule items`,
  );
  await page.keyboard.press("Escape");
  await menu.waitFor({ state: "hidden" });

  // Compact Skipped row (no run, no error, no review, compact) has no actions -> browser menu is not prevented.
  const detailSkippedPrevented = await page.evaluate(() => {
    const row = Array.from(document.querySelectorAll("#detail .timeline li")).find((li) => li.textContent?.includes("Skipped"));
    if (!row) throw new Error("Missing Skipped row in schedule detail");
    const ev = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 200, clientY: 200, button: 2 });
    return !row.dispatchEvent(ev);
  });
  assert.equal(detailSkippedPrevented, false, `${engine}: compact dispatch with no run, error or review lets browser menu open`);
  assert.equal(await menu.count(), 0, `${engine}: compact empty-action dispatch does not open custom menu`);

  await atRest();
}

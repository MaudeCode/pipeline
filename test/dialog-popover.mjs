import assert from "node:assert/strict";
import { box, holdRoute } from "./browser-helpers.mjs";

/** Verify modal toast dismissal, filter popover keyboard/resize accessibility, dialog autofocus, form validation ARIA, and adder error recovery.
 * @param {import("./browser-helpers.mjs").Demo} demo */
export async function checkDialogPopover({ engine, origin, page, atRest }) {
  await page.setViewportSize({ width: 1440, height: 900 });

  // 1. #status toast inside a modal <dialog> can be clicked to dismiss, and returns to document.body when a modal closes.
  await page.goto(origin);
  await page.locator("#new-schedule").click();
  await page.locator("#editor[open]").waitFor();
  await atRest();
  await page.evaluate(async () => {
    const script = document.querySelector('script[type="module"]');
    if (!(script instanceof HTMLScriptElement)) throw new Error("Missing page module");
    const { notify } = await import(new URL("./ui/notify.js", script.src).href);
    notify("Modal toast failure", true);
  });
  await page.locator("#status:popover-open", { hasText: "Modal toast failure" }).waitFor();
  assert.equal(
    await page.evaluate(() => document.getElementById("status")?.parentElement?.id),
    "editor",
    `${engine}: #status is reparented into the open modal dialog`,
  );
  await page.locator("#status").click();
  await page.locator("#status:not(:popover-open)").waitFor({ state: "attached" });
  assert.equal(await page.locator("#status").textContent(), "", `${engine}: clicking #status inside an open modal dismisses it`);

  // Leaving a toast open while closing the modal moves it back to document.body and keeps it open.
  await page.evaluate(async () => {
    const script = document.querySelector('script[type="module"]');
    if (!(script instanceof HTMLScriptElement)) throw new Error("Missing page module");
    const { notify } = await import(new URL("./ui/notify.js", script.src).href);
    notify("Persists past modal close", true);
  });
  await page.locator("#status:popover-open", { hasText: "Persists past modal close" }).waitFor();
  await page.locator("#editor .dialog-head button").first().click();
  await page.locator("#editor:not([open])").waitFor({ state: "attached" });
  await page.waitForFunction(() => document.getElementById("status")?.parentElement === document.body);
  assert.equal(await page.locator("#status:popover-open").count(), 1, `${engine}: #status stays visible after the modal closes`);
  await page.locator("#status").click();

  // Toggling a <details> element while #live-status is open must not trigger dialog:modal scans.
  const detailsScans = await page.evaluate(async () => {
    const script = document.querySelector('script[type="module"]');
    if (!(script instanceof HTMLScriptElement)) throw new Error("Missing page module");
    const { notify } = await import(new URL("./ui/notify.js", script.src).href);
    const retry = async () => {};
    notify("Live updates delayed", false, retry);
    await Promise.resolve();
    const details = document.createElement("details");
    document.body.append(details);
    const original = document.querySelectorAll;
    let scans = 0;
    try {
      document.querySelectorAll = function (/** @type {string} */ selector) {
        if (selector === "dialog:modal") scans++;
        return original.call(this, selector);
      };
      details.open = true;
      await Promise.resolve();
      details.open = false;
      await Promise.resolve();
      return scans;
    } finally {
      document.querySelectorAll = original;
      details.remove();
      notify("", false, retry);
    }
  });
  assert.equal(detailsScans, 0, `${engine}: toggling <details> does not scan dialog:modal while #live-status is visible`);

  // 2. Filter popover ARIA attributes, keyboard focus in/out, Escape restoration, resize repositioning, and askFor autofocus.
  await page.goto(origin + "/history");
  await page.locator("#history .timeline li").first().waitFor();
  const filterBtn = page.locator("#history-filter-button");
  assert.equal(await filterBtn.getAttribute("aria-controls"), "history-filters", `${engine}: filter button sets aria-controls`);
  assert.equal(await filterBtn.getAttribute("aria-expanded"), "false", `${engine}: filter button starts with aria-expanded=false`);

  await filterBtn.focus();
  await page.keyboard.press("Enter");
  await page.locator("#history-filters:popover-open").waitFor();
  await page.waitForFunction(() => document.activeElement?.id === "history-repository");
  assert.equal(await filterBtn.getAttribute("aria-expanded"), "true", `${engine}: filter button sets aria-expanded=true while open`);

  // Shift+Tab from the first control closes the popover and returns focus to the trigger button.
  await page.keyboard.press("Shift+Tab");
  await page.locator("#history-filters:not(:popover-open)").waitFor({ state: "attached" });
  await page.waitForFunction(() => document.activeElement?.id === "history-filter-button");
  assert.equal(await filterBtn.getAttribute("aria-expanded"), "false", `${engine}: closing popover clears aria-expanded`);

  // Reopen, walk controls with Tab to #history-q, then Tab out to close the popover.
  await page.keyboard.press("Enter");
  await page.locator("#history-filters:popover-open").waitFor();
  await page.waitForFunction(() => document.activeElement?.id === "history-repository");
  await page.keyboard.press("Tab");
  assert.equal(await page.evaluate(() => document.activeElement?.id), "history-schedule");
  await page.keyboard.press("Tab");
  assert.equal(await page.evaluate(() => document.activeElement?.id), "history-outcome");
  await page.keyboard.press("Tab");
  assert.equal(await page.evaluate(() => document.activeElement?.id), "history-q");
  await page.keyboard.press("Tab");
  await page.locator("#history-filters:not(:popover-open)").waitFor({ state: "attached" });
  assert.equal(await filterBtn.getAttribute("aria-expanded"), "false", `${engine}: Tab past last control closes popover`);

  // Reopen and verify resize repositioning into 594x368 clears the bottom tab bar, then Escape restores trigger focus.
  await filterBtn.click();
  await page.locator("#history-filters:popover-open").waitFor();
  await page.waitForFunction(() => document.activeElement?.id === "history-repository");
  await atRest();
  const widePanel = await box(page.locator("#history-filters"));
  await page.setViewportSize({ width: 594, height: 368 });
  await page.waitForFunction((prevLeft) => {
    const el = document.getElementById("history-filters");
    return Boolean(el && Math.abs(el.getBoundingClientRect().left - prevLeft) > 20);
  }, widePanel.x);
  const narrowPanel = await box(page.locator("#history-filters"));
  const tabBar = await box(page.locator(".side"));
  assert(narrowPanel.x >= 0 && narrowPanel.x + narrowPanel.width <= 594, `${engine}: resized filter popover stays horizontally in viewport`);
  assert(narrowPanel.y >= 0 && narrowPanel.y + narrowPanel.height <= tabBar.y + 1, `${engine}: resized filter popover clears bottom tab bar (${narrowPanel.y + narrowPanel.height} > ${tabBar.y})`);
  await page.keyboard.press("Escape");
  await page.locator("#history-filters:not(:popover-open)").waitFor({ state: "attached" });
  await page.waitForFunction(() => document.activeElement?.id === "history-filter-button");

  // 3. askFor() focuses its input directly instead of the heading.
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.getByRole("button", { name: "Link run…", exact: true }).first().click();
  await page.locator("#ask[open]").waitFor();
  assert.equal(await page.evaluate(() => document.activeElement?.id), "ask-value", `${engine}: askFor() opens with focus on #ask-value`);
  await page.locator("#ask .actions button", { hasText: "Cancel" }).click();
  await page.locator("#ask").waitFor({ state: "detached" });

  // 4. #patcher autofocus + formDialog validation accessibility (role=alert, aria-invalid, aria-describedby, focus first invalid).
  await page.goto(origin + "/releases?repository=example-org/mobile");
  await page.locator('#d-head button[aria-label="Automatic patch after 80 days"]').waitFor();
  await page.locator('#d-head button[aria-label="Automatic patch after 80 days"]').click();
  await page.locator("#patcher[open]").waitFor();
  assert.equal(await page.evaluate(() => document.activeElement?.id), "f-patch-days", `${engine}: #patcher focuses #f-patch-days`);
  await page.locator("#f-patch-days").fill("0");
  await page.locator("#patcher-submit").click();
  await page.locator("#e-patchAfterDays", { hasText: "Enter a whole number" }).waitFor();
  assert.equal(await page.locator("#e-patchAfterDays").getAttribute("role"), "alert", `${engine}: .field-error carries role=alert`);
  assert.equal(await page.locator("#f-patch-days").getAttribute("aria-invalid"), "true", `${engine}: invalid control gets aria-invalid=true`);
  assert((await page.locator("#f-patch-days").getAttribute("aria-describedby") ?? "").split(/\s+/).includes("e-patchAfterDays"), `${engine}: invalid control links aria-describedby to error element`);
  assert.equal(await page.evaluate(() => document.activeElement?.id), "f-patch-days", `${engine}: validation failure focuses the first invalid control`);
  await page.locator("#patcher .dialog-head button").first().click();
  await page.locator("#patcher:not([open])").waitFor({ state: "attached" });
  await page.locator('#d-head button[aria-label="Automatic patch after 80 days"]').click();
  await page.locator("#patcher[open]").waitFor();
  assert.equal(await page.locator("#f-patch-days").getAttribute("aria-invalid"), null, `${engine}: reopening formDialog clears aria-invalid`);
  await page.locator("#patcher .dialog-head button").first().click();

  // 5. openAdder() sets aria-busy while loading and clears the loading bone + aria-busy when GET /api/meta fails.
  await page.evaluate(() => localStorage.clear());
  const metaHold = await holdRoute(page, "**/api/meta");
  await page.locator("#add-repository").click();
  await page.locator("#adder[open]").waitFor();
  const metaRoute = await metaHold.route;
  assert.equal(await page.locator("#adder-list").getAttribute("aria-busy"), "true", `${engine}: #adder-list sets aria-busy while loading`);
  assert.equal(await page.locator("#adder-list .bone").count(), 1, `${engine}: #adder-list shows a loading bone while loading`);
  await metaRoute.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: "GitHub unavailable" }) });
  await page.locator("#e-repository", { hasText: "GitHub unavailable" }).waitFor();
  assert.equal(await page.locator("#e-repository").getAttribute("role"), "alert", `${engine}: #e-repository announces error with role=alert`);
  assert.equal(await page.locator("#adder-list .bone").count(), 0, `${engine}: #adder-list clears loading bone on /api/meta error`);
  assert.equal(await page.locator("#adder-list").getAttribute("aria-busy"), null, `${engine}: #adder-list clears aria-busy on /api/meta error`);
  await page.locator("#adder .dialog-head button").first().click();
}

import { readsFinished, trackReads } from "./browser-reads.mjs";
import assert from "node:assert/strict";

/** @param {import("playwright-core").Page} page @param {string} origin */
export async function checkFlags(page, origin) {
  await trackReads(page);
  const response = await page.goto(origin + "/feature-flags?state=dev&q=reader&flag=example-org/mobile/reader");
  assert.equal(response?.status(), 200, "open a filtered decision directly");
  const detail = page.locator("#detail");
  await detail.getByRole("heading", { name: "Reader mode" }).waitFor();
  const toggle = detail.getByRole("radiogroup", { name: "Ships in", exact: true });
  /** @param {string} name */
  const choice = name => toggle.getByRole("radio", { name, exact: true });
  await toggle.waitFor();
  const selected = page.url();
  const resume = () => page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })));
  await page.route(url => url.pathname === "/api/feature-flags" && url.searchParams.get("repository") === "example-org/mobile" && !url.searchParams.has("featureId"),
    route => route.fulfill({ status: 502, json: { error: "Catalog unavailable" } }), { times: 1 });
  await resume();
  await detail.locator(".field-error", { hasText: "Catalog unavailable" }).waitFor();
  assert.equal(page.url(), selected, "a failed refresh preserves the filtered deep link");
  assert.equal(await detail.locator("h2").textContent(), "Reader mode");
  assert.equal(await toggle.count(), 0);
  await resume();
  await toggle.waitFor();
  const decisions = "**/api/feature-flags/decision";
  // Let the server commit, then lose just its first reply.
  await page.route(decisions, async route => {
    const saved = await route.fetch();
    assert.equal(saved.status(), 200);
    await route.fulfill({ status: 502, body: "Reply lost at gateway" });
  }, { times: 1 });
  const replay = page.waitForResponse(r => r.url().endsWith("/feature-flags/decision") && r.status() !== 502);
  await choice("Internal").check();
  assert.equal((await replay).status(), 200);
  await detail.locator("input[value=internal]:checked:enabled").waitFor(); // It stays open, though the filter now leaves it out.
  await detail.getByRole("button", { name: "Back to mobile" }).click();
  await page.locator("#flag-empty", { hasText: "No matching flags" }).waitFor();
  await page.goto(origin + "/feature-flags?flag=example-org/mobile/reader");
  await toggle.waitFor();
  assert(await choice("Internal").isChecked(), "one touch saved the choice");
  // A refused save puts the toggle back.
  await page.route(decisions, route => route.fulfill({ status: 409, json: { error: "Changed elsewhere" } }), { times: 1 });
  await toggle.getByText("Public", { exact: true }).click();
  await page.locator("#status", { hasText: "Changed elsewhere" }).waitFor();
  await detail.locator("input[value=internal]:checked:enabled").waitFor();
  // A held flag is Dev already, so the toggle alone could not lift its hold.
  await page.goto(origin + "/feature-flags?flag=example-org/mobile/sync");
  await detail.getByRole("button", { name: "Release hold" }).click();
  await detail.locator("dt", { hasText: "On hold" }).waitFor({ state: "detached" });
  assert(await choice("Dev").isChecked(), "releasing a hold adds the flag to no build");
  await page.goto(origin + "/feature-flags?flag=example-org/mobile/offline");
  await detail.getByRole("link", { name: "0.8.1 (43)" }).click();
  const edit = page.getByRole("button", { name: "Edit launch for offline" });
  await edit.waitFor();
  await readsFinished(page);
  await edit.click();
  await page.getByRole("textbox", { name: "Public summary" }).fill("Read on flights");
  await page.getByLabel("Approve public summary").check();
  await page.getByLabel("Approved highlight IDs").fill("offline");
  await page.locator("#note-reason").fill("Review public launch");
  await page.locator("#edition-submit").click();
  await page.locator("#ask-submit").click();
  await page.locator("#d-edition").getByText("Read on flights", { exact: false }).first().waitFor();
}

/** An operator enrolls a repository from the page: pick it, review what its file adds, give a reason and confirm.
 * @param {import("playwright-core").Page} page @param {string} origin @param {(state: string) => Promise<unknown>} shot */
export async function checkFlagImport(page, origin, shot) {
  await page.goto(origin + "/feature-flags");
  await page.locator("#flag-list a", { hasText: "mobile" }).waitFor();
  const start = page.locator("#flag-import-mount").getByRole("button", { name: "Import feature flags" });
  // The filter panel has a Repository field of its own.
  const dialog = page.locator("#ask");
  const submit = page.locator("#ask-submit");
  const organization = dialog.getByLabel("Organization", { exact: true });
  const repositories = dialog.getByLabel("Repository", { exact: true });
  const pick = async (/** @type {string} */ repository) => {
    await start.click();
    await organization.selectOption("example-org");
    await repositories.selectOption(repository);
    await submit.click();
  };
  await pick("example-org/api");
  await page.getByText("No .github/feature-flags.json on the default branch").waitFor();
  await start.click();
  assert(await repositories.isDisabled(), "a repository was offered before its organization");
  await organization.selectOption("acme-labs");
  assert.deepEqual(await repositories.locator("option:enabled").allTextContents(), ["cli", "docs", "site"]);
  await submit.click();
  await dialog.locator(".field-error", { hasText: "Required" }).waitFor();
  await shot("import-repository");
  await page.keyboard.press("Escape");
  await pick("example-org/web");
  await dialog.getByText("One-page checkout").waitFor();
  await shot("import-review");
  await submit.click();
  await page.waitForURL(url => url.searchParams.get("repository") === "example-org/web");
  await page.locator("#detail .flag-rows a", { hasText: "One-page checkout" }).waitFor();
}

/** A repository, its flags with a toggle each, one flag, and the way back through them.
 * @param {import("playwright-core").Page} page @param {string} origin */
export async function checkFlagHistory(page, origin) {
  await page.setViewportSize({ width: 951, height: 585 });
  await page.goto(origin + "/feature-flags");
  const title = page.locator("#detail h2");
  const rows = page.locator("#detail .flag-rows li");
  const repositories = page.locator("#flag-list a");
  await repositories.nth(1).waitFor();
  assert.deepEqual(await repositories.locator(".name").allTextContents(), ["docs", "mobile"], "one row per repository");
  await repositories.filter({ hasText: "mobile" }).click();
  await title.getByText("mobile").waitFor();
  assert.equal(await rows.count(), 5, "only this repository's active flags");

  // A toggle saves in its row, leaves the others alone and keeps the keyboard.
  const reader = page.getByRole("radiogroup", { name: "Reader mode ships in" });
  await reader.getByRole("radio", { name: "Public" }).focus();
  const saved = page.waitForResponse(r => r.url().endsWith("/feature-flags/decision"));
  await reader.getByRole("radio", { name: "Public" }).check();
  assert.equal((await saved).status(), 200);
  await page.waitForFunction(() => document.activeElement?.matches('[aria-label="Reader mode ships in"] [value=distribution]:checked:enabled'));
  assert.equal(await page.locator("#detail input[value=distribution]:checked").count(), 1);

  await rows.getByRole("link", { name: "Cloud sync" }).click();
  await title.getByText("Cloud sync").waitFor();
  assert.equal(new URL(page.url()).searchParams.get("flag"), "example-org/mobile/sync");
  await page.getByRole("button", { name: "Back to mobile" }).click();
  await page.waitForURL(url => !url.searchParams.has("flag"));
  await title.getByText("mobile").waitFor();
  await page.goForward();
  await title.getByText("Cloud sync").waitFor();

  // A filter leaves the flag and lists only repositories holding a match. Back undoes the choice of another.
  await page.locator("#flag-filter-button").click();
  await page.locator("#flag-state").selectOption("retired");
  await page.keyboard.press("Escape");
  await rows.getByText("Classic layout").waitFor();
  assert(!new URL(page.url()).searchParams.has("flag"), "the flag that closed left the URL");
  assert.deepEqual(await repositories.locator(".name").allTextContents(), ["mobile"]);
  await page.goto(origin + "/feature-flags?flag=example-org/mobile/sync");
  await repositories.filter({ hasText: "docs" }).click();
  await title.getByText("docs").waitFor();
  await page.goBack();
  await title.getByText("Cloud sync").waitFor();
}

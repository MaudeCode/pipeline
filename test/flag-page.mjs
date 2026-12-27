import { readsFinished, trackReads } from "./browser-reads.mjs";
import assert from "node:assert/strict";

/** @param {import("playwright-core").Page} page @param {string} origin */
export async function checkFlags(page, origin) {
  await trackReads(page);
  const response = await page.goto(origin + "/feature-flags?state=ready&flag=example-org/mobile/reader");
  assert.equal(response?.status(), 200, "open a filtered decision directly");
  const detail = page.locator("#detail");
  await detail.getByRole("heading", { name: "Reader mode" }).waitFor();
  await detail.getByLabel("Availability").waitFor();
  const selected = page.url();
  const resume = () => page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })));
  await page.route(url => url.pathname === "/api/feature-flags" && !url.searchParams.has("featureId"),
    route => route.fulfill({ status: 502, json: { error: "Catalog unavailable" } }), { times: 1 });
  await resume();
  await page.locator("#flag-error", { hasText: "Catalog unavailable" }).waitFor();
  assert.equal(page.url(), selected, "a failed refresh preserves the filtered deep link");
  assert.equal(await detail.locator("h2").textContent(), "Reader mode");
  assert.equal(await detail.getByRole("button", { name: "Save decision" }).count(), 0);
  await resume();
  await page.locator("#flag-error").waitFor({ state: "hidden" });
  const decisions = "**/api/feature-flags/decision";
  // Let the server commit, then lose just its first reply.
  await page.route(decisions, async route => {
    const saved = await route.fetch();
    assert.equal(saved.status(), 200);
    await route.fulfill({ status: 502, body: "Reply lost at gateway" });
  }, { times: 1 });
  await detail.getByLabel("Availability").selectOption("internal");
  await detail.getByRole("button", { name: "Save decision" }).click();
  await page.locator("#ask-value").fill("Review with the team");
  await page.locator("#ask-submit").click();
  const replay = page.waitForResponse(r => r.url().endsWith("/feature-flags/decision") && r.status() !== 502);
  await page.locator("#ask-submit", { hasText: "Confirm" }).click();
  assert.equal((await replay).status(), 200);
  await page.locator("#flag-empty", { hasText: "No matching flags" }).waitFor();
  await page.goto(origin + "/feature-flags?flag=example-org/mobile/reader");
  await detail.getByText("Review with the team", { exact: false }).first().waitFor();
  assert.equal(await detail.getByLabel("Availability").inputValue(), "internal");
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

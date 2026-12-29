import assert from "node:assert/strict";
import { required } from "./browser-helpers.mjs";

/** @param {import("./browser-helpers.mjs").Demo} demo */
export async function checkRelay({ page, origin, h, engine }) {
  await page.goto(origin + "/webhook");
  await page.locator("#w-events .badge").first().waitFor();
  const relay = page.locator("#w-relay");
  assert.equal(await relay.count(), 1, "Webhook includes Relay diagnostics");
  const refresh = relay.getByRole("button", { name: "Refresh Relay" });
  for (const [state, label] of /** @type {const} */ ([["offline", "Disconnected"], ["stale", "Stale connection"], ["empty", "None yet"], ["degraded", "Degraded"]])) {
    h.fake.relay.state = state;
    await refresh.click();
    await relay.getByText(label, { exact: true }).first().waitFor();
  }
  await page.setViewportSize({ width: 594, height: 368 });
  await relay.getByRole("button", { name: /^Replay delivery/ }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Replay", exact: true }).click();
  await relay.getByText("No failed deliveries", { exact: true }).waitFor();
  assert.equal(await relay.locator(".rows button").count(), 0, engine + " clears the replayed failure");
}

/** @param {import("./browser-helpers.mjs").Demo} demo */
export async function checkRelayPages({ page, origin, h }) {
  const clock = Date.now();
  await page.clock.install({ time: new Date(clock) });
  await page.clock.pauseAt(new Date(clock + 5000));
  await page.goto(origin + "/webhook");
  await page.locator("#relay-stats").getByText(/1 failed/).waitFor();
  // The harness holds the stream pending. A visible return starts following.
  h.fake.relay.extraFailures = 50;
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  const rows = page.locator("#relay-failures li");
  await page.getByRole("button", { name: "Load more failures" }).click();
  await rows.nth(50).waitFor();
  const last = await rows.nth(50).locator("button").getAttribute("aria-label");
  h.fake.relay.extraFailures++;
  await page.clock.fastForward(10_000);
  await page.locator("#relay-stats").getByText(/52 failed/).waitFor();
  assert(await page.getByRole("button", { name: required(last) }).count(), "polling preserves the second page");
}

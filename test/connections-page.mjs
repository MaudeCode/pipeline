import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { demoObserver } from "../src/demo";

/** Connect, choose where tickets go and disconnect, as the operator does. @param {import("playwright-core").Page} page @param {string} origin @param {import("./harness").Harness} h @param {(state: string) => Promise<void>} shot */
export async function checkConnections(page, origin, h, shot) {
  await page.goto(origin + "/connections");
  const project = page.getByRole("combobox", { name: "Cleanup tickets for example-org/mobile" });
  await page.locator("#c-tickets select:enabled").waitFor();
  assert.equal(await project.locator("option:checked").textContent(), "Mobile");
  await project.selectOption("Website");
  await page.locator("#status", { hasText: "Cleanup tickets on" }).waitFor();
  await page.unroute("**/api/events*"); // The harness holds it; from here the page hears of changes.
  await page.reload();
  await page.locator("#c-tickets select:enabled").waitFor();
  assert.equal(await project.locator("option:checked").textContent(), "Website", "the choice is saved");

  // An Apple read that ends while the page is open shows without a reload.
  const due = Date.now() + 2 * 24 * 60 * 60_000;
  assert(await h.app.store.beginApple(demoObserver, "demo", "next", due));
  await h.app.store.failApple(demoObserver, "next", due, "unavailable");
  await h.tick();
  await page.locator("#c-apple", { hasText: "Apple unavailable" }).waitFor();

  // A refused token is named on its field, and what was connected stays.
  await page.getByRole("button", { name: "Replace the Kanvil token" }).click();
  const kanvil = page.locator("#kanvil");
  assert.equal(await kanvil.getByLabel("Address").inputValue(), "https://kanvil.example.com");
  await kanvil.getByLabel("Token").fill("wrong");
  await page.locator("#kanvil-submit").click();
  await page.locator("#e-token", { hasText: "Kanvil refused this token" }).waitFor();
  await shot("refused");
  await kanvil.getByRole("button", { name: "Cancel" }).click();

  /** @param {string} name */
  const disconnect = async name => {
    await page.getByRole("button", { name: "Disconnect " + name }).click();
    await page.locator("#ask").getByRole("button", { name: "Disconnect", exact: true }).click();
    await page.getByRole("button", { name: "Connect " + name, exact: true }).waitFor();
  };
  await disconnect("App Store Connect");
  await page.getByRole("button", { name: "Connect App Store Connect", exact: true }).click();
  const apple = page.locator("#apple");
  await apple.getByLabel("Issuer ID").fill("issuer");
  await apple.getByLabel("Key ID").fill("NEWKEY1234");
  await shot("apple");
  await apple.getByLabel("Private key").fill(String(generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ format: "pem", type: "pkcs8" })));
  await page.locator("#apple-submit").click();
  // Kanvil stayed connected, so its projects are still there to choose from.
  await page.locator("#c-tickets select:enabled").waitFor();

  await disconnect("Kanvil");
  // Connected in another tab, its projects are offered here too.
  assert.equal((await h.call("PUT", "/api/connections/kanvil", { url: "https://kanvil.example.com", token: "other" })).status, 200);
  await page.locator("#c-tickets select:enabled").waitFor();
  await disconnect("Kanvil");
  await disconnect("App Store Connect");
  assert(await page.locator("#c-tickets").isHidden(), "without both there is nowhere to open tickets");
  await page.locator("#status").click();
  await shot("off");
}

import assert from "node:assert/strict";
import { captureCopies, chooseFrom, openMenu, openMenuOn } from "./browser-helpers.mjs";

/**
 * The menus of Tokens, Webhook, Connections and Feature Flags: each opens and acts on what it was opened on, and no
 * secret reaches the page outside its own field, the console or the server's log. What a token's menu and a flag's
 * offer is `test/actions.test.ts`'s.
 * @param {import("./browser-helpers.mjs").Demo} demo
 */
export async function checkSettingsMenu({ origin, page, h, webhookSecret }) {
  await page.setViewportSize({ width: 1440, height: 900 });
  const printed = /** @type {string[]} */ ([]);
  page.on("console", (message) => void printed.push(message.text()));
  /** @param {string} secret @param {string} when */
  const keptSecret = async (secret, when) => {
    assert(secret.length >= 16, `${when}: a real secret`);
    const shown = await page.evaluate((value) => {
      const copy = /** @type {HTMLElement} */ (document.body.cloneNode(true));
      copy.querySelector("#first-view")?.remove();
      const fields = [...document.querySelectorAll("input, textarea")].filter((el) => el.id !== "secret-value" && el.getAttribute("aria-label") !== "Secret");
      return copy.innerHTML.includes(value) || fields.some((el) => /** @type {HTMLInputElement} */ (el).value.includes(value));
    }, secret);
    assert.deepEqual([shown, [...printed, ...h.logs].some((line) => line.includes(secret))], [false, false], `${when}: the secret is in the page, the console or the log`);
  };
  const menu = openMenu(page);
  const dialog = page.locator("dialog.confirm[open]");
  /** @param {string} question @param {string} warning @param {string} answer */
  const confirm = async (question, warning, answer) => {
    await dialog.getByRole("heading", { name: question, exact: true }).waitFor();
    await dialog.filter({ hasText: warning }).waitFor();
    await dialog.getByRole("button", { name: answer, exact: true }).click();
    await dialog.waitFor({ state: "hidden" });
  };
  const says = (/** @type {string} */ text) => page.locator("#status:popover-open", { hasText: text }).waitFor();

  await page.goto(origin + "/tokens");
  const row = (/** @type {string} */ name) => page.locator("#token-list a", { hasText: name });
  const title = page.locator("#detail .detail-title h2");
  await row("nightly-bot").click();
  await title.getByText("nightly-bot").waitFor();
  const address = page.url();
  const stays = async () => assert.deepEqual([page.url(), await title.textContent()], [address, "nightly-bot"], "the open token stays open");

  await chooseFrom(row("release-agent"), "Regenerate…");
  await confirm("Regenerate release-agent?", "Its current secret stops working at once. The new one is shown once.", "Regenerate");
  await page.locator("#secret[open]").getByRole("heading", { name: "release-agent" }).waitFor();
  const secret = await page.locator("#secret-value").inputValue();
  await keptSecret(secret, "a new token, shown once");
  await page.locator("#secret .dialog-head button").first().click();
  await page.waitForFunction(() => /** @type {HTMLInputElement | null} */ (document.getElementById("secret-value"))?.value === "");
  await keptSecret(secret, "a new token, closed");
  await stays();
  await chooseFrom(row("dashboard"), "Revoke…");
  await confirm("Revoke dashboard?", "Its secret stops working at once. Schedules it created keep running.", "Revoke");
  await row("dashboard").waitFor({ state: "detached" });
  await stays();
  // Saving an edit opens what was edited.
  await chooseFrom(row("release-agent"), "Edit…");
  await page.locator("#editor[open]").getByRole("heading", { name: "Edit release-agent" }).waitFor();
  await page.locator("#f-name").fill("release-bot");
  await page.locator("#editor-submit").click();
  await title.getByText("release-bot").waitFor();
  // With one pane, revoking the open token returns to the list.
  await page.setViewportSize({ width: 382, height: 580 });
  await chooseFrom(title, "Revoke…");
  await confirm("Revoke release-bot?", "", "Revoke");
  await row("release-bot").waitFor({ state: "detached" });
  await page.locator("#split:not(.has-selection)").waitFor();
  assert.equal(new URL(page.url()).searchParams.has("token"), false);

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(origin + "/webhook");
  const facts = page.locator("#w-facts dt", { hasText: "Status" });
  const field = page.locator('#w-facts input[aria-label="Secret"]');
  await facts.waitFor();
  let copied = await captureCopies(page);
  await openMenuOn(page.locator("#w-hero h3"));
  assert.deepEqual(await menu.locator('[role="menuitem"]').evaluateAll((items) => items.map((item) => [item.textContent, item.classList.contains("danger")])),
    [["Copy payload URL", false], ["Copy secret", false], ["Make a new secret…", true]]);
  await menu.getByRole("menuitem", { name: "Copy payload URL" }).click();
  await says("Copied the payload url");
  assert.equal(await copied(), `${origin}/webhooks/github`);
  // A repository's name inside it keeps its own menu, and its two fields keep the browser's.
  await (await openMenuOn(page.locator('#w-hero a[href^="/runs?repository="]').first())).getByRole("menuitem", { name: "Copy name" }).waitFor();
  await page.keyboard.press("Escape");
  /** The browser's own menu is left to open on each of these. @param {string} selector */
  const browsers = (selector) => page.locator(selector).evaluateAll((all) => all.map((el) => el.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 }))));
  assert.deepEqual(await browsers("#w-facts .copy-field input"), [true, true]);

  const before = await webhookSecret();
  await chooseFrom(facts, "Make a new secret…");
  await dialog.waitFor();
  assert.deepEqual([await page.locator("#new-secret").isDisabled(), await page.locator("#turn-off").isDisabled()], [true, true], "the buttons wait for the menu's question");
  await confirm("Make a new secret?", "Deliveries signed with the current one are refused until the App's webhook has the new one.", "Make secret");
  await says("Give the GitHub App's webhook this secret");
  const after = await webhookSecret();
  assert.notEqual(after, before);
  await chooseFrom(facts, "Copy secret");
  await says("Copied the secret");
  assert.deepEqual([await copied(), await field.inputValue(), await field.getAttribute("type")], [after, after, "password"], "the new secret is copied and stays masked");
  await keptSecret(after, "a new webhook secret");
  await page.locator("#turn-off").click();
  await confirm("Turn off the webhook?", "", "Turn off");
  await page.locator("#webhook-off", { hasText: "No webhook yet" }).waitFor();
  assert.deepEqual(await browsers("#webhook-off, #webhook"), [true, true], "with no webhook there is no menu");

  for (const [path, target, name, text] of /** @type {const} */ ([
    ["/feature-flags", "#flag-list a:has-text('mobile')", "Copy name", "example-org/mobile"],
    ["/connections", "#c-kanvil h3", "Copy address", "https://kanvil.example.com"],
  ])) {
    await page.goto(origin + path);
    await page.locator(target).waitFor();
    copied = await captureCopies(page);
    await chooseFrom(page.locator(target), name);
    await page.locator("#status:popover-open", { hasText: "Copied" }).waitFor();
    assert.equal(await copied(), text, `${path}: ${name}`);
  }
}

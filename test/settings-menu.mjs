import assert from "node:assert/strict";

/**
 * Verify right-clicking tokens (list rows and detail head) and the webhook page's content:
 * - Token row and detail head menus share actions with the detail bar, with Regenerate… and Revoke… in red.
 * - The detail bar keeps its Edit, Regenerate, and Revoke buttons as before.
 * - Acting on a non-open token row leaves the open token open, except saving an edit which opens the edited token.
 * - Regenerate from a non-open row names the right token in the dialog, shows its new secret once, and clears it on close.
 * - Revoking the open token returns to the list.
 * - Webhook menu opens on #w-hero (Last delivery) and #w-facts, keeps the browser menu inside the two copy inputs
 *   and the repository menu on repositoryLink, runs Copy payload URL, Copy secret, and Make a new secret… (in red),
 *   and does not open when no webhook is set up.
 * - No secret is written to the page outside its dialog/field or to server/browser logs.
 * @param {import("./browser-helpers.mjs").Demo} demo
 */
export async function checkSettingsMenu({ engine, origin, page, h, webhookSecret, atRest }) {
  await page.setViewportSize({ width: 1440, height: 900 });

  /** @type {string[]} */
  const consoleMessages = [];
  page.on("console", (msg) => consoleMessages.push(msg.text()));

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

  /** Assert `secret` never appears in rendered page text/HTML (outside its field/dialog and server #first-view), browser console, or server logs. @param {string} secret @param {string} label */
  const assertSecretNotLeaked = async (secret, label) => {
    assert(secret.length >= 16, `${engine}: ${label} is a real secret`);
    const leakedInDom = await page.evaluate((value) => {
      const inText = (document.body.innerText ?? "").includes(value);
      const clone = /** @type {HTMLElement} */ (document.body.cloneNode(true));
      clone.querySelector("#first-view")?.remove();
      const inBodyHtml = clone.innerHTML.includes(value);
      const inOtherInputs = Array.from(document.querySelectorAll("input, textarea")).some((node) => {
        if (!(node instanceof HTMLInputElement || node instanceof HTMLTextAreaElement)) return false;
        if (node.id === "secret-value" || node.getAttribute("aria-label") === "Secret") return false;
        return node.value.includes(value);
      });
      return { inText, inBodyHtml, inOtherInputs };
    }, secret);
    assert.deepEqual(leakedInDom, { inText: false, inBodyHtml: false, inOtherInputs: false }, `${engine}: ${label} must not appear in DOM outside its field/dialog`);
    assert.equal(consoleMessages.some((m) => m.includes(secret)), false, `${engine}: ${label} must not appear in browser console`);
    assert.equal(h.logs.some((l) => l.includes(secret)), false, `${engine}: ${label} must not appear in server logs`);
  };

  const menu = page.locator('[role="menu"]:popover-open');
  const menuLabels = async () => (await menu.locator('[role="menuitem"]').allTextContents()).map((t) => t.trim());
  const menuDangerLabels = async () => (await menu.locator('[role="menuitem"].danger').allTextContents()).map((t) => t.trim());

  // --- Tokens page ---
  await page.goto(origin + "/tokens");
  await page.locator("#token-list a").first().waitFor();
  await page.locator("#detail .detail-head").waitFor();
  await installClipboardCapture();

  // Demo world has three tokens: nightly-bot, release-agent, dashboard. Select nightly-bot explicitly.
  const rowOf = (/** @type {string} */ name) => page.locator("#token-list li", { hasText: name }).first();
  await rowOf("nightly-bot").locator("a").click();
  await page.locator("#detail .detail-title h2", { hasText: "nightly-bot" }).waitFor();
  const nightlyId = new URL(page.url()).searchParams.get("token");
  assert(nightlyId, `${engine}: nightly-bot is selected in URL`);

  // Detail bar keeps the exact same buttons as before.
  const barButtons = await page.locator("#detail .detail-bar .toolbar button").evaluateAll((els) =>
    els.map((el) => ({
      label: el.getAttribute("aria-label"),
      title: el.getAttribute("title"),
      danger: el.classList.contains("danger"),
      quiet: el.classList.contains("quiet"),
    })),
  );
  assert.deepEqual(
    barButtons,
    [
      { label: "Edit", title: "Edit", danger: false, quiet: true },
      { label: "Regenerate", title: "Regenerate", danger: false, quiet: true },
      { label: "Revoke", title: "Revoke", danger: true, quiet: true },
    ],
    `${engine}: token detail bar keeps the same buttons as before`,
  );

  // Right-clicking the detail head opens Edit…, Copy name, Regenerate…, Revoke… (no link items).
  await page.locator("#detail .detail-title h2").click({ button: "right" });
  assert.equal(await menu.count(), 1, `${engine}: right-clicking token detail head opens the context menu`);
  assert.deepEqual(
    await menuLabels(),
    ["Edit…", "Copy name", "Regenerate…", "Revoke…"],
    `${engine}: token detail head menu lists Edit…, Copy name, Regenerate…, Revoke…`,
  );
  assert.deepEqual(await menuDangerLabels(), ["Regenerate…", "Revoke…"], `${engine}: Regenerate… and Revoke… are red`);
  assert.equal(await menu.locator('[role="separator"]').count(), 2, `${engine}: token detail head menu has three groups`);
  await page.keyboard.press("Escape");
  await menu.waitFor({ state: "hidden" });

  // Right-clicking an unselected list row opens link actions + the token's menu, leaving nightly-bot open.
  await rowOf("release-agent").locator("a").click({ button: "right" });
  assert.equal(await menu.count(), 1, `${engine}: right-clicking a token list row opens the context menu`);
  assert.deepEqual(
    await menuLabels(),
    ["Open in new tab", "Copy link", "Edit…", "Copy name", "Regenerate…", "Revoke…"],
    `${engine}: token list row menu prepends link actions before the token actions`,
  );
  assert.deepEqual(await menuDangerLabels(), ["Regenerate…", "Revoke…"], `${engine}: row menu marks Regenerate… and Revoke… in red`);
  assert.equal(await menu.locator('[role="separator"]').count(), 3, `${engine}: row menu separates link, edit, copy, and danger groups`);

  // Copy name on an unselected row copies that row's name and keeps nightly-bot open.
  await menu.getByRole("menuitem", { name: "Copy name", exact: true }).click();
  await menu.waitFor({ state: "hidden" });
  await page.locator("#status:popover-open", { hasText: "Copied release-agent" }).waitFor();
  assert.equal((await page.evaluate(() => /** @type {any} */ (window).__copied)).at(-1), "release-agent", `${engine}: Copy name copies the right-clicked token name`);
  assert.equal(new URL(page.url()).searchParams.get("token"), nightlyId, `${engine}: Copy name leaves the open token open`);

  // Regenerate… on an unselected row asks the same question, names the right token, shows its new secret once, and keeps nightly-bot open.
  await rowOf("release-agent").locator("a").click({ button: "right" });
  await menu.waitFor();
  await menu.getByRole("menuitem", { name: "Regenerate…", exact: true }).click();
  await menu.waitFor({ state: "hidden" });
  const confirmDialog = page.locator("dialog.confirm[open]");
  await confirmDialog.waitFor();
  assert.equal((await confirmDialog.locator("h2").textContent())?.trim(), "Regenerate release-agent?", `${engine}: Regenerate confirmation names the row's token`);
  assert(
    ((await confirmDialog.textContent()) ?? "").includes("Its current secret stops working at once. The new one is shown once."),
    `${engine}: Regenerate confirmation uses the button's exact copy`,
  );
  await confirmDialog.getByRole("button", { name: "Regenerate", exact: true }).click();
  await confirmDialog.waitFor({ state: "hidden" });
  const secretDialog = page.locator("#secret[open]");
  await secretDialog.waitFor();
  assert.equal((await page.locator("#secret-heading").textContent())?.trim(), "release-agent", `${engine}: secret dialog names the regenerated token`);
  const newTokenSecret = await page.locator("#secret-value").inputValue();
  assert(newTokenSecret.length >= 16, `${engine}: secret dialog shows the new token secret`);
  await assertSecretNotLeaked(newTokenSecret, "regenerated token secret while dialog open");
  // Close the secret dialog; the secret is cleared once the close event settles and nightly-bot is still open.
  await secretDialog.locator(".dialog-head button").first().click();
  await secretDialog.waitFor({ state: "hidden" });
  await page.waitForFunction(() => /** @type {HTMLInputElement | null} */ (document.getElementById("secret-value"))?.value === "");
  assert.equal(await page.locator("#secret-value").inputValue(), "", `${engine}: secret field clears once the dialog closes`);
  await assertSecretNotLeaked(newTokenSecret, "regenerated token secret after dialog closed");
  assert.equal(new URL(page.url()).searchParams.get("token"), nightlyId, `${engine}: Regenerate from another row leaves the open token open`);
  assert.equal((await page.locator("#detail .detail-title h2").textContent())?.trim(), "nightly-bot", `${engine}: detail pane still shows nightly-bot after regenerating another row`);

  // Edit… on an unselected row: cancelling leaves nightly-bot open; saving opens the edited token.
  await rowOf("release-agent").locator("a").click({ button: "right" });
  await menu.waitFor();
  await menu.getByRole("menuitem", { name: "Edit…", exact: true }).click();
  await menu.waitFor({ state: "hidden" });
  const editorDialog = page.locator("#editor[open]");
  await editorDialog.waitFor();
  assert.equal((await page.locator("#editor-heading").textContent())?.trim(), "Edit release-agent", `${engine}: Edit… opens the editor for the row's token`);
  assert.equal(await page.locator("#f-name").inputValue(), "release-agent", `${engine}: editor loads the row's token name`);
  await editorDialog.getByRole("button", { name: "Cancel", exact: true }).click();
  await editorDialog.waitFor({ state: "hidden" });
  assert.equal(new URL(page.url()).searchParams.get("token"), nightlyId, `${engine}: cancelling Edit… from another row keeps the open token open`);

  // Now edit and save release-agent -> saving opens the edited token.
  await rowOf("release-agent").locator("a").click({ button: "right" });
  await menu.waitFor();
  await menu.getByRole("menuitem", { name: "Edit…", exact: true }).click();
  await menu.waitFor({ state: "hidden" });
  await editorDialog.waitFor();
  await page.locator("#f-name").fill("release-bot");
  await page.locator("#editor-submit").click();
  await editorDialog.waitFor({ state: "hidden" });
  await page.locator("#detail .detail-title h2", { hasText: "release-bot" }).waitFor();
  const releaseBotId = new URL(page.url()).searchParams.get("token");
  assert(releaseBotId && releaseBotId !== nightlyId, `${engine}: saving Edit… opens the edited token`);

  // Revoke… on a non-open row (dashboard) asks the same question, deletes it, and leaves release-bot open.
  await rowOf("dashboard").locator("a").click({ button: "right" });
  await menu.waitFor();
  await menu.getByRole("menuitem", { name: "Revoke…", exact: true }).click();
  await menu.waitFor({ state: "hidden" });
  await confirmDialog.waitFor();
  assert.equal((await confirmDialog.locator("h2").textContent())?.trim(), "Revoke dashboard?", `${engine}: Revoke confirmation names the row's token`);
  assert(
    ((await confirmDialog.textContent()) ?? "").includes("Its secret stops working at once. Schedules it created keep running."),
    `${engine}: Revoke confirmation uses the button's exact copy`,
  );
  await confirmDialog.getByRole("button", { name: "Revoke", exact: true }).click();
  await confirmDialog.waitFor({ state: "hidden" });
  await page.locator("#status:popover-open", { hasText: "Revoked dashboard" }).waitFor();
  await page.waitForFunction(() => !Array.from(document.querySelectorAll("#token-list a")).some((a) => a.textContent?.includes("dashboard")));
  assert.equal(new URL(page.url()).searchParams.get("token"), releaseBotId, `${engine}: Revoke from another row leaves the open token open`);
  assert.equal((await page.locator("#detail .detail-title h2").textContent())?.trim(), "release-bot", `${engine}: detail pane stays on release-bot after revoking dashboard`);

  // Revoking the open token from its detail head on a narrow viewport returns to the list.
  await page.setViewportSize({ width: 382, height: 580 });
  await page.locator("#detail .detail-title h2").click({ button: "right" });
  await menu.waitFor();
  await menu.getByRole("menuitem", { name: "Revoke…", exact: true }).click();
  await menu.waitFor({ state: "hidden" });
  await confirmDialog.waitFor();
  assert.equal((await confirmDialog.locator("h2").textContent())?.trim(), "Revoke release-bot?", `${engine}: detail head Revoke names the open token`);
  await confirmDialog.getByRole("button", { name: "Revoke", exact: true }).click();
  await confirmDialog.waitFor({ state: "hidden" });
  await page.waitForFunction(
    () =>
      !new URL(location.href).searchParams.get("token")
      && !document.getElementById("split")?.classList.contains("has-selection")
      && !Array.from(document.querySelectorAll("#token-list a")).some((a) => a.textContent?.includes("release-bot")),
  );
  assert.equal(await rowOf("release-bot").count(), 0, `${engine}: revoked open token is removed from the list`);

  // --- Webhook page ---
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(origin + "/webhook");
  await page.locator("#w-facts .facts").waitFor();
  await page.locator("#w-hero h3").waitFor();
  await installClipboardCapture();

  const initialSecret = await webhookSecret();
  await assertSecretNotLeaked(initialSecret, "initial webhook secret");

  // Right-clicking Last delivery (#w-hero) outside repositoryLink opens the webhook menu.
  await page.locator("#w-hero h3").click({ button: "right" });
  assert.equal(await menu.count(), 1, `${engine}: right-clicking Last delivery opens the webhook menu`);
  assert.deepEqual(
    await menuLabels(),
    ["Copy payload URL", "Copy secret", "Make a new secret…"],
    `${engine}: webhook menu lists Copy payload URL, Copy secret, and Make a new secret…`,
  );
  assert.deepEqual(await menuDangerLabels(), ["Make a new secret…"], `${engine}: Make a new secret… is red`);
  assert.equal(await menu.locator('[role="separator"]').count(), 1, `${engine}: webhook menu separates copy items from Make a new secret…`);

  // Copy payload URL copies origin + webhook path.
  await menu.getByRole("menuitem", { name: "Copy payload URL", exact: true }).click();
  await menu.waitFor({ state: "hidden" });
  await page.locator("#status:popover-open", { hasText: "Copied the payload url" }).waitFor();
  assert.equal(
    (await page.evaluate(() => /** @type {any} */ (window).__copied)).at(-1),
    `${origin}/webhooks/github`,
    `${engine}: Copy payload URL copies the webhook URL`,
  );

  // Right-clicking repositoryLink inside #w-hero still opens the repository menu, not the webhook menu.
  await page.locator('#w-hero a[href^="/runs?repository="]').first().click({ button: "right" });
  await menu.waitFor();
  assert.deepEqual(
    await menuLabels(),
    ["Open in new tab", "Copy link", "Runs in this repository", "New schedule in this repository…", "Open on GitHub", "Copy name"],
    `${engine}: repositoryLink inside Last delivery keeps its own repository menu`,
  );
  await page.keyboard.press("Escape");
  await menu.waitFor({ state: "hidden" });

  // Right-clicking #w-facts opens the webhook menu, and Copy secret copies the secret without unmasking or leaking it.
  await page.locator("#w-facts dt", { hasText: "Status" }).click({ button: "right" });
  await menu.waitFor();
  assert.deepEqual(
    await menuLabels(),
    ["Copy payload URL", "Copy secret", "Make a new secret…"],
    `${engine}: right-clicking webhook facts opens the webhook menu`,
  );
  await menu.getByRole("menuitem", { name: "Copy secret", exact: true }).click();
  await menu.waitFor({ state: "hidden" });
  await page.locator("#status:popover-open", { hasText: "Copied the secret" }).waitFor();
  assert.equal((await page.evaluate(() => /** @type {any} */ (window).__copied)).at(-1), initialSecret, `${engine}: Copy secret copies the webhook secret`);
  assert.equal(
    await page.locator('#w-facts input[aria-label="Secret"]').getAttribute("type"),
    "password",
    `${engine}: Copy secret keeps the secret field masked`,
  );
  await assertSecretNotLeaked(initialSecret, "webhook secret after Copy secret");

  // Right-clicking inside the Payload URL and Secret copy inputs keeps the browser's own context menu.
  for (const fieldLabel of ["Payload URL", "Secret"]) {
    const prevented = await page.evaluate((label) => {
      const input = document.querySelector(`#w-facts input[aria-label="${label}"]`);
      if (!input) throw new Error(`Missing ${label} input`);
      const ev = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 200, clientY: 200, button: 2 });
      return !input.dispatchEvent(ev);
    }, fieldLabel);
    assert.equal(prevented, false, `${engine}: right-clicking inside ${fieldLabel} input keeps browser menu`);
    assert.equal(await menu.count(), 0, `${engine}: right-clicking inside ${fieldLabel} input opens no custom menu`);
  }

  // Make a new secret… asks the same confirmation question, rotates the secret, updates the masked field, and Copy secret copies the new one.
  await page.locator("#w-facts dt", { hasText: "Content type" }).click({ button: "right" });
  await menu.waitFor();
  await menu.getByRole("menuitem", { name: "Make a new secret…", exact: true }).click();
  await menu.waitFor({ state: "hidden" });
  await confirmDialog.waitFor();
  assert.equal(await page.locator("#new-secret").isDisabled(), true, `${engine}: #new-secret button disables while menu mutation runs`);
  assert.equal(await page.locator("#turn-off").isDisabled(), true, `${engine}: #turn-off button disables while menu mutation runs`);
  assert.equal((await confirmDialog.locator("h2").textContent())?.trim(), "Make a new secret?", `${engine}: Make a new secret… asks the same confirmation`);
  assert(
    ((await confirmDialog.textContent()) ?? "").includes("Deliveries signed with the current one are refused until the App's webhook has the new one."),
    `${engine}: Make a new secret… uses the button's exact confirmation copy`,
  );
  await confirmDialog.getByRole("button", { name: "Make secret", exact: true }).click();
  await confirmDialog.waitFor({ state: "hidden" });
  await page.locator("#status:popover-open", { hasText: "Give the GitHub App's webhook this secret" }).waitFor();
  const rotatedSecret = await webhookSecret();
  assert.notEqual(rotatedSecret, initialSecret, `${engine}: Make a new secret… rotates the webhook secret`);
  assert.equal(await page.locator('#w-facts input[aria-label="Secret"]').inputValue(), rotatedSecret, `${engine}: secret field updates to the new secret`);
  assert.equal(await page.locator('#w-facts input[aria-label="Secret"]').getAttribute("type"), "password", `${engine}: rotated secret field stays masked`);
  await assertSecretNotLeaked(rotatedSecret, "rotated webhook secret");

  await page.locator("#w-facts dt", { hasText: "Status" }).click({ button: "right" });
  await menu.waitFor();
  await menu.getByRole("menuitem", { name: "Copy secret", exact: true }).click();
  await menu.waitFor({ state: "hidden" });
  assert.equal((await page.evaluate(() => /** @type {any} */ (window).__copied)).at(-1), rotatedSecret, `${engine}: Copy secret copies the rotated webhook secret`);
  await assertSecretNotLeaked(rotatedSecret, "rotated webhook secret after Copy secret");

  // With no webhook set up, there is no menu.
  await page.locator("#turn-off").click();
  await confirmDialog.waitFor();
  await confirmDialog.getByRole("button", { name: "Turn off", exact: true }).click();
  await confirmDialog.waitFor({ state: "hidden" });
  await page.locator("#webhook-off", { hasText: "No webhook yet" }).waitFor();
  const offPrevented = await page.evaluate(() => {
    const empty = document.getElementById("webhook-off");
    const section = document.getElementById("webhook");
    if (!empty || !section) throw new Error("Missing webhook containers");
    const ev1 = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 200, clientY: 200, button: 2 });
    const ev2 = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 200, clientY: 200, button: 2 });
    return [!empty.dispatchEvent(ev1), !section.dispatchEvent(ev2)];
  });
  assert.deepEqual(offPrevented, [false, false], `${engine}: with no webhook set up, neither empty state nor webhook section opens a menu`);
  assert.equal(await menu.count(), 0, `${engine}: no custom menu opens when webhook is off`);

  await atRest();
}

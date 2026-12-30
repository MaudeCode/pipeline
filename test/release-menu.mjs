import assert from "node:assert/strict";
import { holdRoute, installPausedClock, required, setVisibility } from "./browser-helpers.mjs";
import { readsFinished, trackReads } from "./browser-reads.mjs";
import { deliver } from "./harness";

/**
 * Verify Releases context menus (PIPE-106):
 * - Repository menu on list rows and detail head matches pane buttons across every demo state.
 * - Loading and unreadable repositories disable starting actions while keeping Open on GitHub and Remove enabled.
 * - Acting on a non-open row (cut suggested, cut other bump, retry failed, publish new build, submit for review,
 *   deploy staging, promote, automatic patch, remove) targets that repository; starts open it and follow the run,
 *   Cancel changes nothing, and removing another row leaves the open row open.
 * - Head moving by a push while the confirmation dialog is open still sends the commit the dialog named.
 * - Unreleased commit menu (including Release <chosen> at <sha> on tag-last repos) and latest release hero menu work,
 *   and the commit icon button keeps working.
 * @param {import("./browser-helpers.mjs").Demo} demo
 */
export async function checkReleaseMenu({ engine, origin, context, page, h, webhookSecret, atRest }) {
  /** Stub clipboard writes so both Chromium and WebKit deterministically record copied text. @param {import("playwright-core").Page} target */
  const installClipboardCapture = (target) =>
    target.evaluate(() => {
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

  /** Read visible menu item labels and disabled state. @param {import("playwright-core").Locator} locator */
  const menuItems = (locator = menu) =>
    locator.locator('[role="menuitem"]').evaluateAll((nodes) =>
      nodes.map((node) => ({
        label: (node.textContent ?? "").trim(),
        disabled: node.getAttribute("aria-disabled") === "true",
        danger: node.classList.contains("danger"),
        href: node instanceof HTMLAnchorElement ? node.getAttribute("href") : null,
      })),
    );

  /** Right-click a repository row in `#release-list` and assert the context menu opened. @param {string} repo */
  const openRowMenu = async (repo, target = page) => {
    const row = target.locator(`#release-list a[href*="repository=${encodeURIComponent(repo)}"]`);
    await row.waitFor();
    await row.click({ button: "right" });
    const m = target.locator('[role="menu"]:popover-open');
    assert.equal(await m.count(), 1, `${engine}: right-clicking ${repo} row opens the context menu`);
    return m;
  };

  // 1. Loading state: a repository still loading has its starting actions disabled,
  //    and can still be opened on GitHub and removed.
  {
    const loadingPage = await context.newPage();
    try {
      await loadingPage.setViewportSize({ width: 1440, height: 900 });
      await loadingPage.addInitScript(() => localStorage.removeItem("releases.views"));
      await loadingPage.route("**/api/events*", () => {});
      const held = await holdRoute(
        loadingPage,
        (url) => url.pathname === "/api/releases" && url.searchParams.get("repository") === "acme-labs/site",
        { holdAll: true },
      );
      await loadingPage.goto(origin + "/releases?repository=example-org/api", { waitUntil: "domcontentloaded" });
      await held.route;
      await loadingPage.locator("#cut-button:not([disabled])").waitFor();

      const m = await openRowMenu("acme-labs/site", loadingPage);
      const items = await menuItems(m);
      const cut = items.find((i) => i.label === "Cut release");
      assert(cut && cut.disabled, `${engine}: loading repository disables starting release action (${JSON.stringify(items)})`);
      const patch = items.find((i) => i.label === "Automatic patch release…");
      assert(patch && patch.disabled, `${engine}: loading repository disables automatic patch action`);
      const gh = items.find((i) => i.label === "Open on GitHub");
      assert(gh && !gh.disabled && gh.href === "https://github.com/acme-labs/site", `${engine}: loading repository keeps Open on GitHub enabled`);
      const remove = items.find((i) => i.label === "Remove from Releases");
      assert(remove && !remove.disabled && remove.danger, `${engine}: loading repository keeps Remove enabled in red`);

      await loadingPage.keyboard.press("Escape");
      await m.waitFor({ state: "hidden" });
      await held.release();
    } finally {
      await loadingPage.close();
    }
  }

  await page.setViewportSize({ width: 1440, height: 900 });
  await installPausedClock(page, h.clock.now() - 5_000, 5_000);
  await trackReads(page);
  const poll = async () => {
    await readsFinished(page);
    const step = 11_000;
    h.clock.advance(step);
    await page.clock.fastForward(step);
  };

  await page.goto(origin + "/releases?repository=example-org/api");
  await page.locator("#cut-button:not([disabled])", { hasText: "Cut v1.5.0" }).waitFor();
  await readsFinished(page);
  await installClipboardCapture(page);

  // 2. Menu and detail pane buttons offer the same actions in every state of the demo world,
  //    and the row menu and detail-head menu share the same repository actions.
  const demoRepos = [
    "example-org/api",
    "example-org/web",
    "example-org/mobile",
    "acme-labs/site",
    "acme-labs/cli",
    "example-org/worker",
  ];
  for (const repo of demoRepos) {
    await page.locator(`#release-list a[href*="repository=${encodeURIComponent(repo)}"]`).click();
    await page.locator("#d-head h2", { hasText: repo.split("/")[1] }).waitFor();
    await readsFinished(page);

    await openRowMenu(repo);
    const rowItems = await menuItems();
    const rowRepoItems = rowItems.filter((i) => i.label !== "Open in new tab" && i.label !== "Copy link");
    await page.keyboard.press("Escape");
    await menu.waitFor({ state: "hidden" });

    // Detail head menu matches the row's repository actions identically.
    await page.locator("#d-head .detail-title h2").click({ button: "right" });
    await menu.waitFor();
    const headItems = await menuItems();
    assert.deepEqual(headItems, rowRepoItems, `${engine} ${repo}: detail-head menu matches list-row repository menu`);
    await page.keyboard.press("Escape");
    await menu.waitFor({ state: "hidden" });

    // Compare Group 2 actions and enabled state against the detail pane's own buttons.
    const panePublish = page.locator('#d-facts button[aria-label="Publish new build"]');
    const menuPublish = rowRepoItems.find((i) => i.label === "Publish new build");
    assert.equal(Boolean(menuPublish), (await panePublish.count()) === 1, `${engine} ${repo}: Publish new build matches pane`);
    if (menuPublish) assert.equal(menuPublish.disabled, await panePublish.isDisabled(), `${engine} ${repo}: Publish new build disabled state matches`);

    const paneSubmit = page.locator("#d-facts button.submit-build");
    const menuSubmit = rowRepoItems.find((i) => /^(?:Resubmit|Submit) .+ for review$/.test(i.label));
    assert.equal(Boolean(menuSubmit), (await paneSubmit.count()) === 1, `${engine} ${repo}: Submit for review matches pane`);
    if (menuSubmit) {
      assert.equal(menuSubmit.label, (await paneSubmit.textContent())?.trim(), `${engine} ${repo}: Submit label matches pane`);
      assert.equal(menuSubmit.disabled, await paneSubmit.isDisabled(), `${engine} ${repo}: Submit disabled state matches`);
    }

    const paneStaging = page.locator('#d-deployment button[aria-label="Deploy staging"]');
    const menuStaging = rowRepoItems.find((i) => i.label === "Deploy staging");
    assert.equal(Boolean(menuStaging), (await paneStaging.count()) === 1, `${engine} ${repo}: Deploy staging matches pane`);
    if (menuStaging) assert.equal(menuStaging.disabled, await paneStaging.isDisabled(), `${engine} ${repo}: Deploy staging disabled state matches`);

    const panePromote = page.locator("#d-deployment button", { hasText: /^Promote / });
    const menuPromote = rowRepoItems.find((i) => /^Promote [0-9a-f]{7}$/.test(i.label));
    assert.equal(Boolean(menuPromote), (await panePromote.count()) === 1, `${engine} ${repo}: Promote matches pane`);
    if (menuPromote) {
      assert.equal(menuPromote.label, (await panePromote.textContent())?.trim(), `${engine} ${repo}: Promote label matches pane`);
      assert.equal(menuPromote.disabled, await panePromote.isDisabled(), `${engine} ${repo}: Promote disabled state matches`);
    }

    // Release items match the cut button's disabled state and expected ordering.
    const releaseItems = rowRepoItems.filter((i) => i.label.startsWith("Cut ") || i.label.startsWith("Retry "));
    assert(releaseItems.length >= 3, `${engine} ${repo}: release actions are listed`);
    const cutDisabled = await page.locator("#cut-button").isDisabled();
    for (const item of releaseItems) {
      assert.equal(item.disabled, cutDisabled, `${engine} ${repo}: "${item.label}" disabled state matches #cut-button`);
    }

    if (repo === "example-org/api") {
      assert.deepEqual(
        releaseItems.map((i) => i.label),
        ["Cut v1.5.0 · Minor · suggested", "Cut v1.4.1 · Patch", "Cut v2.0.0 · Major"],
        `${engine}: api puts suggested Minor first`,
      );
    } else if (repo === "acme-labs/cli") {
      assert.deepEqual(
        releaseItems.map((i) => i.label),
        ["Retry v0.5.0", "Cut v0.4.1 · Patch", "Cut v1.0.0 · Major"],
        `${engine}: cli puts Retry v0.5.0 first and does not offer v0.5.0 twice`,
      );
    } else if (repo === "acme-labs/site") {
      assert.deepEqual(
        releaseItems.map((i) => i.label),
        ["Cut v0.1.0 · Minor · suggested", "Cut v0.0.1 · Patch", "Cut v1.0.0 · Major"],
        `${engine}: unreleased site offers first release Minor suggested`,
      );
    } else if (repo === "example-org/worker") {
      assert(releaseItems.every((i) => i.disabled), `${engine}: unreadable worker disables all release actions`);
      const gh = rowRepoItems.find((i) => i.label === "Open on GitHub");
      const remove = rowRepoItems.find((i) => i.label === "Remove from Releases");
      assert(gh && !gh.disabled, `${engine}: unreadable worker keeps Open on GitHub enabled`);
      assert(remove && !remove.disabled && remove.danger, `${engine}: unreadable worker keeps Remove enabled`);
    }
  }

  // 3. Cancel from another row leaves open repository, its form, and the address unchanged.
  await page.locator('#release-list a[href*="repository=example-org%2Fapi"]').click();
  await page.locator("#cut-button:not([disabled])", { hasText: "Cut v1.5.0" }).waitFor();
  await readsFinished(page);
  await page.locator(".versions label", { hasText: "Major" }).click();
  assert.equal(await page.locator("#cut-button").textContent(), "Cut v2.0.0");
  const urlBeforeCancel = page.url();

  await openRowMenu("example-org/web");
  await menu.getByRole("menuitem", { name: "Cut v2.0.1 · Patch · suggested" }).click();
  await page.locator("#ask[open] .dialog-head h2", { hasText: "Cut v2.0.1?" }).waitFor();
  assert.equal(await page.locator("#ask .facts dd").first().textContent(), "example-org/web", `${engine}: confirmation names non-open repository`);
  await page.locator("#ask .actions button", { hasText: "Cancel" }).click();
  await page.locator("#ask").waitFor({ state: "detached" });
  assert.equal(page.url(), urlBeforeCancel, `${engine}: Cancel leaves address unchanged`);
  assert.equal(await page.locator("#d-head h2").textContent(), "api", `${engine}: Cancel leaves open repository unchanged`);
  assert.equal(await page.locator("#cut-button").textContent(), "Cut v2.0.0", `${engine}: Cancel leaves open repository form unchanged`);
  assert.equal(h.fake.taggedCommit("example-org/web", "v2.0.1"), null, `${engine}: Cancel tags nothing`);

  // 4. Retry failed version from another row while a push moves the head during confirmation:
  //    the request carries the commit the question named, and opens that repository to follow the start.
  const cliBeforePush = (await h.call("GET", "/api/releases?repository=acme-labs/cli")).body.head.sha;
  await openRowMenu("acme-labs/cli");
  await menu.getByRole("menuitem", { name: "Retry v0.5.0" }).click();
  await page.locator("#ask[open] .dialog-head h2", { hasText: "Cut v0.5.0?" }).waitFor();
  assert.equal(await page.locator("#ask .facts dd").first().textContent(), "acme-labs/cli");
  assert.match(required(await page.locator("#ask .facts dd").nth(1).textContent()), new RegExp(cliBeforePush.slice(0, 7)));

  const pushedDuringAsk = h.fake.commit("acme-labs/cli", "chore: pushed while dialog was open");
  assert.notEqual(pushedDuringAsk, cliBeforePush);
  await deliver(h, await webhookSecret(), "push", h.fake.refPayload("push", "acme-labs/cli", "branch", "main"));
  await setVisibility(page);
  await readsFinished(page);

  await page.locator("#ask-submit", { hasText: "Cut v0.5.0" }).click();
  await page.waitForURL((url) => url.pathname === "/releases" && url.searchParams.get("repository") === "acme-labs/cli");
  await page.locator("#d-runs p", { hasText: "Waiting for GitHub to start v0.5.0's runs…" }).waitFor();
  assert.deepEqual(
    h.fake.dispatchRequests.at(-1),
    { repository: "acme-labs/cli", workflow: "release.yml", ref: "main", inputs: { tag: "v0.5.0", sha: cliBeforePush } },
    `${engine}: request carries the commit named in confirmation even after a push moved head`,
  );
  await poll();
  await page.locator("#d-runs h3", { hasText: "Releasing v0.5.0" }).waitFor({ timeout: 25_000 });
  h.fake.completeRun(required(h.fake.runs.findLast((r) => r.repository === "acme-labs/cli")).id, "failure");
  await poll();
  await page.locator("#d-runs h3", { hasText: "v0.5.0 failed" }).waitFor({ timeout: 25_000 });

  // 5. Cut suggested version from another row (example-org/api while acme-labs/cli is open).
  const apiHead = (await h.call("GET", "/api/releases?repository=example-org/api")).body.head.sha;
  await openRowMenu("example-org/api");
  await menu.getByRole("menuitem", { name: "Cut v1.5.0 · Minor · suggested" }).click();
  await page.locator("#ask[open] .dialog-head h2", { hasText: "Cut v1.5.0?" }).waitFor();
  await page.locator("#ask-submit", { hasText: "Cut v1.5.0" }).click();
  await page.waitForURL((url) => url.pathname === "/releases" && url.searchParams.get("repository") === "example-org/api");
  await page.locator("#d-runs p", { hasText: "Waiting for GitHub to start v1.5.0's runs…" }).waitFor();
  await poll();
  await page.locator("#d-runs h3", { hasText: "Runs for v1.5.0" }).waitFor({ timeout: 25_000 });
  assert.equal(h.fake.taggedCommit("example-org/api", "v1.5.0"), apiHead, `${engine}: suggested cut tagged api head`);

  // 6. Cut another (non-suggested) bump from another row (acme-labs/site Patch while api is open).
  const siteHead = (await h.call("GET", "/api/releases?repository=acme-labs/site")).body.head.sha;
  await openRowMenu("acme-labs/site");
  await menu.getByRole("menuitem", { name: "Cut v0.0.1 · Patch" }).click();
  await page.locator("#ask[open] .dialog-head h2", { hasText: "Cut v0.0.1?" }).waitFor();
  await page.locator("#ask-submit", { hasText: "Cut v0.0.1" }).click();
  await page.waitForURL((url) => url.pathname === "/releases" && url.searchParams.get("repository") === "acme-labs/site");
  await page.locator("#d-runs p", { hasText: "Waiting for GitHub to start v0.0.1's runs…" }).waitFor();
  await poll();
  await page.locator("#d-runs h3", { hasText: "Runs for v0.0.1" }).waitFor({ timeout: 25_000 });
  assert.equal(h.fake.taggedCommit("acme-labs/site", "v0.0.1"), siteHead, `${engine}: non-suggested Patch cut tagged site head`);

  // 7. Submit for review from another row (acme-labs/cli while mobile is open).
  await openRowMenu("acme-labs/cli");
  await menu.getByRole("menuitem", { name: "Submit v0.4.0 for review" }).click();
  await page.locator("#ask[open] .dialog-head h2", { hasText: "Submit v0.4.0 for Beta App Review?" }).waitFor();
  await page.locator("#ask-submit", { hasText: "Submit for review" }).click();
  await page.waitForURL((url) => url.pathname === "/releases" && url.searchParams.get("repository") === "acme-labs/cli");
  await page.locator("#d-facts", { hasText: "Waiting for GitHub to start v0.4.0…" }).waitFor();
  assert.deepEqual(
    h.fake.dispatchRequests.at(-1),
    { repository: "acme-labs/cli", workflow: "testflight-public.yml", ref: "main", inputs: { tag: "v0.4.0" } },
    `${engine}: Submit for review dispatched for non-open cli`,
  );
  await poll();
  h.fake.completeRun(required(h.fake.runs.findLast((r) => r.repository === "acme-labs/cli" && r.workflow === "testflight-public.yml")).id, "success");
  await poll();

  // 8. Publish new build from another row (acme-labs/cli while example-org/api is open).
  await page.locator('#release-list a[href*="repository=example-org%2Fapi"]').click();
  await page.locator("#d-head h2", { hasText: "api" }).waitFor();
  await readsFinished(page);
  const cliRebuildHead = (await h.call("GET", "/api/releases?repository=acme-labs/cli")).body.head.sha;
  await openRowMenu("acme-labs/cli");
  await menu.getByRole("menuitem", { name: "Publish new build" }).click();
  await page.locator("#ask[open] .dialog-head h2", { hasText: "Publish another build of v0.4.0?" }).waitFor();
  await page.locator("#ask-submit", { hasText: "Publish new build" }).click();
  await page.waitForURL((url) => url.pathname === "/releases" && url.searchParams.get("repository") === "acme-labs/cli");
  await page.locator("#d-runs p", { hasText: "Waiting for GitHub to start v0.4.0's runs…" }).waitFor();
  assert.deepEqual(
    h.fake.dispatchRequests.at(-1),
    { repository: "acme-labs/cli", workflow: "release.yml", ref: "main", inputs: { tag: "v0.4.0", sha: cliRebuildHead, rebuild: "true" } },
    `${engine}: Publish new build dispatched rebuild for non-open cli`,
  );
  await poll();
  h.fake.completeRun(required(h.fake.runs.findLast((r) => r.repository === "acme-labs/cli" && r.workflow === "release.yml")).id, "success");
  await poll();

  // 9. Deploy staging from another row (example-org/web while cli is open).
  const webHead = (await h.call("GET", "/api/releases?repository=example-org/web")).body.head.sha;
  await openRowMenu("example-org/web");
  await menu.getByRole("menuitem", { name: "Deploy staging" }).click();
  await page.locator("#ask[open] .dialog-head h2", { hasText: `Deploy ${webHead.slice(0, 7)} to staging?` }).waitFor();
  await page.locator("#ask-submit", { hasText: "Deploy" }).click();
  await page.waitForURL((url) => url.pathname === "/releases" && url.searchParams.get("repository") === "example-org/web");
  await page.locator("#d-deployment", { hasText: `Waiting for GitHub to start ${webHead.slice(0, 7)}…` }).waitFor();
  assert.deepEqual(
    h.fake.dispatchRequests.at(-1),
    { repository: "example-org/web", workflow: "deploy-staging.yml", ref: "main", inputs: { sha: webHead } },
    `${engine}: Deploy staging dispatched for non-open web`,
  );
  await poll();

  // 10. Promote from another row (acme-labs/site while web is open).
  const siteStagingSha = (await h.call("GET", "/api/releases?repository=acme-labs/site")).body.deployment.staging.deployedSha;
  await openRowMenu("acme-labs/site");
  await menu.getByRole("menuitem", { name: `Promote ${siteStagingSha.slice(0, 7)}` }).click();
  await page.locator("#ask[open] .dialog-head h2", { hasText: `Promote ${siteStagingSha.slice(0, 7)} to production?` }).waitFor();
  await page.locator("#ask-submit", { hasText: `Promote ${siteStagingSha.slice(0, 7)}` }).click();
  await page.waitForURL((url) => url.pathname === "/releases" && url.searchParams.get("repository") === "acme-labs/site");
  await page.locator("#d-deployment", { hasText: `Waiting for GitHub to start ${siteStagingSha.slice(0, 7)}…` }).waitFor();
  assert.deepEqual(
    h.fake.dispatchRequests.at(-1),
    { repository: "acme-labs/site", workflow: "promote-production.yml", ref: "main", inputs: { sha: siteStagingSha } },
    `${engine}: Promote dispatched for non-open site`,
  );
  await poll();

  // 11. Set automatic patch on another row (example-org/web while acme-labs/site stays open).
  await openRowMenu("example-org/web");
  await menu.getByRole("menuitem", { name: "Automatic patch release…" }).click();
  await page.locator("#patcher[open]").waitFor();
  await page.locator("#f-patch-days").fill("30");
  await page.locator("#patcher-submit").click();
  await page.locator("#patcher:not([open])").waitFor({ state: "attached" });
  await readsFinished(page);
  assert.equal((await h.call("GET", "/api/releases?repository=example-org/web")).body.patch?.afterDays, 30, `${engine}: automatic patch saved for non-open web`);
  assert.equal(new URL(page.url()).searchParams.get("repository"), "acme-labs/site", `${engine}: setting automatic patch on another row leaves open repo open`);

  // 12. Remove another row (example-org/worker) leaves the open repository (acme-labs/site) open.
  await openRowMenu("example-org/worker");
  await menu.getByRole("menuitem", { name: "Remove from Releases" }).click();
  await page.locator("#ask[open] .dialog-head h2", { hasText: "Remove worker?" }).waitFor();
  await page.locator("#ask-submit", { hasText: "Remove" }).click();
  await page.locator('#release-list a[href*="repository=example-org%2Fworker"]').waitFor({ state: "detached" });
  await readsFinished(page);
  assert.equal((await h.call("GET", "/api/release-repositories")).body.repositories.includes("example-org/worker"), false, `${engine}: server removed worker`);
  assert.equal(new URL(page.url()).searchParams.get("repository"), "acme-labs/site", `${engine}: removing another row leaves open repo open`);
  assert.equal(await page.locator("#d-head h2").textContent(), "site", `${engine}: removing another row keeps open repo detail shown`);

  // 13. Unreleased commit menu and commit icon button (tag-last cli) + latest release hero menu (api).
  await page.locator('#release-list a[href*="repository=acme-labs%2Fcli"]').click();
  await page.locator("#d-head h2", { hasText: "cli" }).waitFor();
  await readsFinished(page);
  await page.locator(".versions label", { hasText: "Major" }).click();
  assert.equal(await page.locator("#cut-button").textContent(), "Cut v1.0.0");

  const cliView = (await h.call("GET", "/api/releases?repository=acme-labs/cli")).body;
  const commit = cliView.commits[1];
  const commitRow = page.locator("#d-commits li", { hasText: commit.message });
  await commitRow.locator(".label").click({ button: "right" });
  await menu.waitFor();
  const commitItems = await menuItems();
  assert.deepEqual(
    commitItems.map((i) => i.label),
    [`Release v1.0.0 at ${commit.sha.slice(0, 7)}`, "Open on GitHub", "Copy SHA", "Copy message"],
    `${engine}: tag-last commit menu lists Release <chosen> at <sha>, GitHub, Copy SHA, Copy message`,
  );

  // Copy SHA copies full SHA.
  await menu.getByRole("menuitem", { name: "Copy SHA" }).click();
  await menu.waitFor({ state: "hidden" });
  assert.equal((await page.evaluate(() => /** @type {any} */ (window).__copied)).at(-1), commit.sha, `${engine}: Copy SHA copies full commit SHA`);

  // Copy message copies full commit message.
  await commitRow.locator(".label").click({ button: "right" });
  await menu.waitFor();
  await menu.getByRole("menuitem", { name: "Copy message" }).click();
  await menu.waitFor({ state: "hidden" });
  assert.equal((await page.evaluate(() => /** @type {any} */ (window).__copied)).at(-1), commit.message, `${engine}: Copy message copies commit message`);

  // Release <chosen> at <sha> from commit menu dispatches that version and commit.
  await commitRow.locator(".label").click({ button: "right" });
  await menu.waitFor();
  await menu.getByRole("menuitem", { name: `Release v1.0.0 at ${commit.sha.slice(0, 7)}` }).click();
  await page.locator("#ask[open] .dialog-head h2", { hasText: "Cut v1.0.0?" }).waitFor();
  assert.match(required(await page.locator("#ask .facts dd").nth(1).textContent()), new RegExp(commit.sha.slice(0, 7)));
  await page.locator("#ask-submit", { hasText: "Cut v1.0.0" }).click();
  await page.locator("#d-runs p", { hasText: "Waiting for GitHub to start v1.0.0's runs…" }).waitFor();
  assert.deepEqual(
    h.fake.dispatchRequests.at(-1),
    { repository: "acme-labs/cli", workflow: "release.yml", ref: "main", inputs: { tag: "v1.0.0", sha: commit.sha } },
    `${engine}: commit menu dispatches chosen version at that commit`,
  );
  await poll();
  h.fake.completeRun(required(h.fake.runs.findLast((r) => r.repository === "acme-labs/cli")).id, "failure");
  await poll();

  // Commit icon button still works as before.
  const firstCommit = cliView.commits[0];
  await page.locator("#d-commits li", { hasText: firstCommit.message }).getByRole("button", { name: `Release ${firstCommit.sha.slice(0, 7)}` }).click();
  await page.locator("#ask[open] .dialog-head h2", { hasText: "Cut v1.0.0?" }).waitFor();
  assert.match(required(await page.locator("#ask .facts dd").nth(1).textContent()), new RegExp(firstCommit.sha.slice(0, 7)));
  await page.locator("#ask .actions button", { hasText: "Cancel" }).click();
  await page.locator("#ask").waitFor({ state: "detached" });

  // Latest release hero menu + tag-mode commit menu on example-org/api.
  h.fake.commit("example-org/api", "fix: tag-mode commit menu check");
  await deliver(h, await webhookSecret(), "push", h.fake.refPayload("push", "example-org/api", "branch", "main"));
  await page.locator('#release-list a[href*="repository=example-org%2Fapi"]').click();
  await page.locator("#d-head h2", { hasText: "api" }).waitFor();
  await page.locator("#d-commits li", { hasText: "fix: tag-mode commit menu check" }).waitFor();
  await readsFinished(page);

  await page.locator("#d-commits li", { hasText: "fix: tag-mode commit menu check" }).locator(".label").click({ button: "right" });
  await menu.waitFor();
  assert.deepEqual(
    (await menuItems()).map((i) => i.label),
    ["Open on GitHub", "Copy SHA", "Copy message"],
    `${engine}: tag-mode commit menu omits Release action`,
  );
  await page.keyboard.press("Escape");
  await menu.waitFor({ state: "hidden" });

  const heroVersion = page.locator("#d-hero .big a");
  await heroVersion.waitFor();
  await heroVersion.click({ button: "right" });
  await menu.waitFor();
  assert.deepEqual(
    (await menuItems()).map((i) => i.label),
    ["Open in new tab", "Copy link", "Open on GitHub", "Copy version"],
    `${engine}: latest release hero menu lists link actions, Open on GitHub, Copy version`,
  );
  await menu.getByRole("menuitem", { name: "Copy version" }).click();
  await menu.waitFor({ state: "hidden" });
  assert.equal((await page.evaluate(() => /** @type {any} */ (window).__copied)).at(-1), "v1.5.0", `${engine}: Copy version copies latest tag`);
  await atRest();
}

import assert from "node:assert/strict";
import { required } from "./browser-helpers.mjs";
import { readsFinished, trackReads } from "./browser-reads.mjs";

/**
 * Verify prefilled schedule editor addresses (`/?new&repository=…&workflow=…&ref=…`), context menu
 * entry points ("New schedule in this repository…", "Schedule this workflow…", "Duplicate…"),
 * URL/history cleanup, unknown/markup safety, SSO vs manual login, and 382 px sheet layout.
 * @param {import("./browser-helpers.mjs").Demo} demo
 */
export async function checkSchedulePrefill({ engine, origin, browser, page, h, idp }) {
  await page.setViewportSize({ width: 1440, height: 900 });
  await trackReads(page);

  const menu = page.locator('[role="menu"]:popover-open');
  const editor = page.locator("#editor[open]");

  /** Wait for the schedule editor's workflow and ref pickers to finish loading. @param {import("playwright-core").Page} target */
  const waitEditorLoaded = async (target = page) => {
    await target.locator("#editor[open]").waitFor();
    await target.locator("#f-workflow:not([disabled])").waitFor();
    await target.locator("#f-ref:not([disabled])").waitFor();
  };

  /** Assert the browser URL is plain Schedules with no prefill query params and no repository filter chip. @param {import("playwright-core").Page} target @param {string} label */
  const assertPlainSchedulesUrl = async (target, label) => {
    const url = new URL(target.url());
    assert.equal(url.pathname, "/", `${engine}: ${label} stays on Schedules`);
    for (const key of ["new", "repository", "workflow", "ref"]) {
      assert.equal(url.searchParams.has(key), false, `${engine}: ${label} clears ?${key} from URL (${url.search})`);
    }
    assert.equal(await target.locator(".filter-chips .chip").count(), 0, `${engine}: ${label} activates no filter chips`);
  };

  // Seed dedicated push runs on main and develop for a dispatchable workflow so ref prefill is proven distinctly from defaultBranch.
  const pushMain = h.fake.addRun({ repository: "example-org/api", workflow: "nightly.yml", event: "push", ref: "main", status: "completed", conclusion: "success", createdAt: h.clock.now() - 10_000 });
  const pushDevelop = h.fake.addRun({ repository: "example-org/api", workflow: "nightly.yml", event: "push", ref: "develop", status: "completed", conclusion: "success", createdAt: h.clock.now() - 5_000 });
  const duplicateSource = await h.createSchedule({
    name: "Release Sync",
    repository: "example-org/api",
    workflow: "release.yml",
    ref: "v1.4.0",
    cron: "15 4 * * 1",
    timezone: "Europe/Berlin",
    inputs: { channel: "beta" },
  });

  // 1. From a repository name (repositoryLink on Runs): opens editor with repo filled in, saving creates schedule.
  await page.goto(origin + "/runs?repository=example-org/api");
  await page.locator("#detail .facts a[href^='/runs?repository=']").first().waitFor();
  await readsFinished(page);
  await page.locator("#detail .facts a[href^='/runs?repository=']").first().click({ button: "right" });
  await menu.waitFor();
  const repoNewItem = menu.getByRole("menuitem", { name: "New schedule in this repository…", exact: true });
  assert.equal(await repoNewItem.getAttribute("href"), "/?new&repository=example-org%2Fapi", `${engine}: repositoryLink links to prefilled editor`);
  await Promise.all([
    page.waitForURL((url) => url.pathname === "/"),
    repoNewItem.click(),
  ]);
  await waitEditorLoaded();
  await assertPlainSchedulesUrl(page, "repositoryLink prefill");
  assert.equal(await page.locator("#f-org").inputValue(), "example-org", `${engine}: repositoryLink prefills org`);
  assert.equal(await page.locator("#f-repository").inputValue(), "example-org/api", `${engine}: repositoryLink prefills repository`);
  assert.equal(await page.locator("#v-workflow").inputValue(), "", `${engine}: repositoryLink leaves workflow blank`);
  assert.equal(await page.locator("#v-ref").inputValue(), "main", `${engine}: repositoryLink defaults ref to default branch`);
  await page.locator("#f-workflow").click();
  await page.locator('#l-workflow [role="option"]', { hasText: "Nightly" }).click();
  await page.locator("#f-name").fill("From Repo Link");
  await Promise.all([
    page.waitForResponse((r) => new URL(r.url()).pathname === "/api/schedules" && r.request().method() === "POST" && r.status() === 201),
    page.locator("#editor-submit").click(),
  ]);
  await editor.waitFor({ state: "hidden" });
  const savedFromRepo = (await h.call("GET", "/api/schedules")).body.schedules.find((/** @type {any} */ s) => s.name === "From Repo Link");
  assert(savedFromRepo && savedFromRepo.repository === "example-org/api" && savedFromRepo.workflow === "nightly.yml" && savedFromRepo.ref === "main", `${engine}: saving from repositoryLink creates schedule`);

  // 2. From a repository on Releases: opens editor with that repository filled in and saves.
  await page.goto(origin + "/releases?repository=example-org/api");
  await page.locator("#cut-button:not([disabled])").waitFor();
  await readsFinished(page);
  const cliRow = page.locator(`#release-list a[href*="repository=${encodeURIComponent("acme-labs/cli")}"]`);
  await cliRow.waitFor();
  await cliRow.click({ button: "right" });
  await menu.waitFor();
  const relNewItem = menu.getByRole("menuitem", { name: "New schedule in this repository…", exact: true });
  assert.equal(await relNewItem.getAttribute("href"), "/?new&repository=acme-labs%2Fcli", `${engine}: Releases row links to prefilled editor`);
  await Promise.all([
    page.waitForURL((url) => url.pathname === "/"),
    relNewItem.click(),
  ]);
  await waitEditorLoaded();
  await assertPlainSchedulesUrl(page, "Releases prefill");
  assert.equal(await page.locator("#f-repository").inputValue(), "acme-labs/cli", `${engine}: Releases prefills repository`);
  await page.locator("#f-workflow").click();
  await page.locator('#l-workflow [role="option"]', { hasText: "Nightly" }).click();
  await page.locator("#f-name").fill("From Releases");
  await Promise.all([
    page.waitForResponse((r) => new URL(r.url()).pathname === "/api/schedules" && r.request().method() === "POST" && r.status() === 201),
    page.locator("#editor-submit").click(),
  ]);
  await editor.waitFor({ state: "hidden" });
  const savedFromReleases = (await h.call("GET", "/api/schedules")).body.schedules.find((/** @type {any} */ s) => s.name === "From Releases");
  assert(savedFromReleases && savedFromReleases.repository === "acme-labs/cli" && savedFromReleases.workflow === "nightly.yml", `${engine}: saving from Releases creates schedule`);

  // 3. From workflow runs: push to main, push to develop (with Close / Reload / Back check), PR, tag, non-dispatchable, dynamic.
  await page.goto(origin + "/runs");
  await page.locator("#run-list a.run-row").first().waitFor();
  await readsFinished(page);

  // 3a. Dynamic workflow run (outside .github/workflows/) offers NO "Schedule this workflow…".
  const dynamicFake = required(h.fake.runs.find((r) => r.path === "dynamic/pages/pages-build-deployment"));
  const dynamicRow = page.locator(`#run-list a.run-row[href*="run=${dynamicFake.id}"]`);
  await dynamicRow.waitFor();
  await dynamicRow.click({ button: "right" });
  await menu.waitFor();
  assert.equal(await menu.getByRole("menuitem", { name: "Schedule this workflow…" }).count(), 0, `${engine}: dynamic workflow run omits Schedule this workflow…`);
  await page.keyboard.press("Escape");
  await menu.waitFor({ state: "hidden" });

  // 3b. Push to main fills in repository, workflow, name and main, and saves cleanly.
  const mainRow = page.locator(`#run-list a.run-row[href*="run=${pushMain.id}"]`);
  await mainRow.waitFor();
  await mainRow.click({ button: "right" });
  await menu.waitFor();
  const mainItem = menu.getByRole("menuitem", { name: "Schedule this workflow…", exact: true });
  assert.equal(
    await mainItem.getAttribute("href"),
    "/?new&repository=example-org%2Fapi&workflow=nightly.yml&ref=main",
    `${engine}: push to main links with repository, workflow and ref=main`,
  );
  await Promise.all([
    page.waitForURL((url) => url.pathname === "/"),
    mainItem.click(),
  ]);
  await waitEditorLoaded();
  await assertPlainSchedulesUrl(page, "push-main run prefill");
  assert.equal(await page.locator("#f-repository").inputValue(), "example-org/api", `${engine}: push-main prefills repository`);
  assert.equal(await page.locator("#v-workflow").inputValue(), "nightly.yml", `${engine}: push-main prefills workflow`);
  assert.equal(await page.locator("#f-name").inputValue(), "Nightly", `${engine}: push-main auto-fills name from workflow`);
  assert.equal(await page.locator("#v-ref").inputValue(), "main", `${engine}: push-main prefills main`);
  await page.locator("#f-name").fill("From Main Run");
  await Promise.all([
    page.waitForResponse((r) => new URL(r.url()).pathname === "/api/schedules" && r.request().method() === "POST" && r.status() === 201),
    page.locator("#editor-submit").click(),
  ]);
  await editor.waitFor({ state: "hidden" });
  const savedFromMain = (await h.call("GET", "/api/schedules")).body.schedules.find((/** @type {any} */ s) => s.name === "From Main Run");
  assert(savedFromMain && savedFromMain.repository === "example-org/api" && savedFromMain.workflow === "nightly.yml" && savedFromMain.ref === "main", `${engine}: saving from push-main run creates schedule`);

  // 3c. Push to non-default branch develop fills in develop; closing, Reload and Back do not reopen the editor.
  await page.goto(origin + "/runs");
  await page.locator(`#run-list a.run-row[href*="run=${pushDevelop.id}"]`).waitFor();
  await readsFinished(page);
  await page.locator(`#run-list a.run-row[href*="run=${pushDevelop.id}"]`).click({ button: "right" });
  await menu.waitFor();
  const devItem = menu.getByRole("menuitem", { name: "Schedule this workflow…", exact: true });
  assert.equal(
    await devItem.getAttribute("href"),
    "/?new&repository=example-org%2Fapi&workflow=nightly.yml&ref=develop",
    `${engine}: push to develop links with ref=develop`,
  );
  await Promise.all([
    page.waitForURL((url) => url.pathname === "/"),
    devItem.click(),
  ]);
  await waitEditorLoaded();
  await assertPlainSchedulesUrl(page, "push-develop run prefill");
  assert.equal(await page.locator("#v-ref").inputValue(), "develop", `${engine}: push-develop prefills develop`);
  // Closing leaves plain Schedules; Reload and Back/Forward do not reopen the editor.
  await page.locator("#editor .dialog-head button").click();
  await editor.waitFor({ state: "hidden" });
  await assertPlainSchedulesUrl(page, "after closing prefilled editor");
  await page.reload();
  await page.locator("#schedule-list a").first().waitFor();
  assert.equal(await editor.count(), 0, `${engine}: reload does not reopen the prefilled editor`);
  await page.goBack();
  await page.waitForURL((url) => url.pathname === "/runs");
  await page.locator("#run-list a.run-row").first().waitFor();
  await readsFinished(page);
  await page.goForward();
  await page.waitForURL((url) => url.pathname === "/");
  await page.locator("#schedule-list a").first().waitFor();
  assert.equal(await editor.count(), 0, `${engine}: Forward after Back does not reopen the prefilled editor`);

  // 3d. Pull request run omits ref from link and does not fill in the PR branch; non-dispatchable workflow reports editor error.
  await page.goto(origin + "/runs");
  const prFake = required(h.fake.runs.find((r) => r.repository === "acme-labs/site" && r.event === "pull_request"));
  const prRow = page.locator(`#run-list a.run-row[href*="run=${prFake.id}"]`);
  await prRow.waitFor();
  await readsFinished(page);
  await prRow.click({ button: "right" });
  await menu.waitFor();
  const prItem = menu.getByRole("menuitem", { name: "Schedule this workflow…", exact: true });
  assert.equal(
    await prItem.getAttribute("href"),
    "/?new&repository=acme-labs%2Fsite&workflow=ci.yml",
    `${engine}: pull request run omits ref from Schedule this workflow… link`,
  );
  await Promise.all([
    page.waitForURL((url) => url.pathname === "/"),
    prItem.click(),
  ]);
  await waitEditorLoaded();
  assert.equal(await page.locator("#f-repository").inputValue(), "acme-labs/site", `${engine}: PR run prefills repository`);
  assert.equal(await page.locator("#v-ref").inputValue(), "main", `${engine}: PR run does not fill in PR branch`);
  assert.equal(await page.locator("#v-workflow").inputValue(), "", `${engine}: non-dispatchable ci.yml is left blank`);
  assert.match(await page.locator("#e-workflow").textContent() ?? "", /workflow_dispatch/, `${engine}: editor reports non-dispatchable workflow`);
  await page.locator("#editor .dialog-head button").click();
  await editor.waitFor({ state: "hidden" });

  // 3e. Tag run on Releases (refType: "tag") omits ref from link; tag push run on Runs refuses the tag in the editor.
  await page.goto(origin + "/releases?repository=example-org/api");
  const releaseRunRow = page.locator("#d-runs a.run-row").first();
  await releaseRunRow.waitFor();
  await readsFinished(page);
  await releaseRunRow.click({ button: "right" });
  await menu.waitFor();
  const relRunItem = menu.getByRole("menuitem", { name: "Schedule this workflow…", exact: true });
  assert.equal(
    await relRunItem.getAttribute("href"),
    "/?new&repository=example-org%2Fapi&workflow=release.yml",
    `${engine}: tag-mode release run omits ref from Schedule this workflow… link`,
  );
  await page.keyboard.press("Escape");
  await menu.waitFor({ state: "hidden" });

  await page.goto(origin + "/runs?repository=example-org/api");
  const apiTagPush = required(h.fake.runs.find((r) => r.repository === "example-org/api" && r.workflow === "release.yml" && r.ref === "v1.4.0"));
  const tagPushRow = page.locator(`#run-list a.run-row[href*="run=${apiTagPush.id}"]`);
  await tagPushRow.waitFor();
  await readsFinished(page);
  await tagPushRow.click({ button: "right" });
  await menu.waitFor();
  await Promise.all([
    page.waitForURL((url) => url.pathname === "/"),
    menu.getByRole("menuitem", { name: "Schedule this workflow…", exact: true }).click(),
  ]);
  await waitEditorLoaded();
  assert.equal(await page.locator("#v-workflow").inputValue(), "release.yml", `${engine}: tag push run prefills release.yml`);
  assert.equal(await page.locator("#v-ref").inputValue(), "main", `${engine}: tag push run does not fill in tag v1.4.0`);
  await page.locator("#editor .dialog-head button").click();
  await editor.waitFor({ state: "hidden" });

  // 4. Duplicate… on a schedule copies workflow, branch or tag, cron, time zone and inputs, and saves beside the first.
  const sourceRow = page.locator(`#schedule-list a[href*="schedule=${duplicateSource.id}"]`);
  await sourceRow.waitFor();
  await sourceRow.click({ button: "right" });
  await menu.waitFor();
  await menu.getByRole("menuitem", { name: "Duplicate…", exact: true }).click();
  await waitEditorLoaded();
  assert.equal((await page.locator("#editor-heading").textContent())?.trim(), "New schedule", `${engine}: Duplicate… opens as New schedule`);
  assert.equal(await page.locator("#f-name").inputValue(), "Release Sync copy", `${engine}: Duplicate… appends copy to name`);
  assert.equal(await page.locator("#f-repository").inputValue(), "example-org/api", `${engine}: Duplicate… copies repository`);
  assert.equal(await page.locator("#v-workflow").inputValue(), "release.yml", `${engine}: Duplicate… copies workflow`);
  assert.equal(await page.locator("#v-ref").inputValue(), "v1.4.0", `${engine}: Duplicate… preserves tag ref`);
  assert.equal(await page.locator("#f-cron").inputValue(), "15 4 * * 1", `${engine}: Duplicate… copies cron`);
  assert.equal(await page.locator("#v-timezone").inputValue(), "Europe/Berlin", `${engine}: Duplicate… preserves timezone`);
  assert.deepEqual(JSON.parse(await page.locator("#f-inputs").inputValue()), { channel: "beta" }, `${engine}: Duplicate… copies inputs`);
  await Promise.all([
    page.waitForResponse((r) => new URL(r.url()).pathname === "/api/schedules" && r.request().method() === "POST" && r.status() === 201),
    page.locator("#editor-submit").click(),
  ]);
  await editor.waitFor({ state: "hidden" });
  const afterDup = (await h.call("GET", "/api/schedules")).body.schedules;
  const original = afterDup.find((/** @type {any} */ s) => s.id === duplicateSource.id);
  const copy = afterDup.find((/** @type {any} */ s) => s.name === "Release Sync copy");
  assert(original && copy && copy.id !== original.id, `${engine}: Duplicate… saves a new schedule beside the original`);
  assert.deepEqual(
    { repository: copy.repository, workflow: copy.workflow, ref: copy.ref, cron: copy.cron, timezone: copy.timezone, inputs: copy.inputs },
    { repository: "example-org/api", workflow: "release.yml", ref: "v1.4.0", cron: "15 4 * * 1", timezone: "Europe/Berlin", inputs: { channel: "beta" } },
    `${engine}: duplicated schedule matches all copied fields`,
  );

  // 5. Unknown repository, unknown workflow, and markup values open safely with the rest filled in.
  await page.goto(`${origin}/?new&repository=ghost-org%2Fmissing-repo&workflow=nightly.yml&ref=main`);
  await editor.waitFor();
  await page.locator("#e-workflow", { hasText: "not installed" }).waitFor();
  await assertPlainSchedulesUrl(page, "unknown repository prefill");
  assert.equal(await page.locator("#f-repository").inputValue(), "ghost-org/missing-repo", `${engine}: uninstalled repository shows as the editor shows one today`);
  await page.locator("#f-repository option", { hasText: "not found" }).waitFor({ state: "attached" });
  await page.locator("#editor .dialog-head button").click();
  await editor.waitFor({ state: "hidden" });

  await page.goto(`${origin}/?new&repository=example-org%2Fapi&workflow=${encodeURIComponent("<img src=x onerror=window.__xss=1>")}&ref=develop`);
  await waitEditorLoaded();
  assert.equal(await page.evaluate(() => /** @type {any} */ (window).__xss), undefined, `${engine}: markup in workflow does not execute`);
  assert.equal(await page.locator("#f-repository").inputValue(), "example-org/api", `${engine}: markup workflow still fills repository`);
  assert.equal(await page.locator("#v-workflow").inputValue(), "", `${engine}: markup workflow is left blank`);
  assert.equal(await page.locator("#v-ref").inputValue(), "develop", `${engine}: markup workflow still fills valid ref`);
  await page.locator("#editor .dialog-head button").click();
  await editor.waitFor({ state: "hidden" });

  await page.goto(`${origin}/?new&repository=${encodeURIComponent("<script>window.__xss=2</script>")}&workflow=nightly.yml&ref=${encodeURIComponent("<svg onload=window.__xss=3>")}`);
  await editor.waitFor();
  assert.equal(await page.evaluate(() => /** @type {any} */ (window).__xss), undefined, `${engine}: markup in repository and ref does not execute`);
  assert.equal(await page.locator("#f-repository").inputValue(), "", `${engine}: malformed repository is left blank`);
  await page.locator("#editor .dialog-head button").click();
  await editor.waitFor({ state: "hidden" });

  // 6. SSO preserves the prefilled editor address; manual token sign-in goes to plain Schedules.
  const ssoContext = await browser.newContext({ colorScheme: "dark" });
  try {
    const ssoPage = await ssoContext.newPage();
    await ssoPage.setViewportSize({ width: 1440, height: 900 });
    idp.signInAs = { sub: "user-ada", name: "Ada", groups: ["admins"] };
    try {
      await ssoPage.goto(`${origin}/?new&repository=example-org%2Fapi&workflow=nightly.yml&ref=develop`);
      await waitEditorLoaded(ssoPage);
      await assertPlainSchedulesUrl(ssoPage, "SSO prefill");
      assert.equal(await ssoPage.locator("#f-repository").inputValue(), "example-org/api", `${engine}: SSO restores prefilled repository`);
      assert.equal(await ssoPage.locator("#v-workflow").inputValue(), "nightly.yml", `${engine}: SSO restores prefilled workflow`);
      assert.equal(await ssoPage.locator("#v-ref").inputValue(), "develop", `${engine}: SSO restores prefilled ref`);
    } finally {
      idp.signInAs = undefined;
    }

    // Manual token sign-in goes to plain Schedules without opening the editor.
    await ssoContext.clearCookies();
    await ssoContext.addCookies([{ name: "gs_sso", value: "0", url: origin }]);
    await ssoPage.goto(`${origin}/?new&repository=example-org%2Fapi&workflow=nightly.yml&ref=develop`);
    await ssoPage.locator('form[action="/login"]').waitFor();
    await ssoPage.fill("#token", h.env.OPERATOR_TOKEN);
    await Promise.all([
      ssoPage.waitForURL((url) => url.pathname === "/"),
      ssoPage.click('button[type="submit"]'),
    ]);
    await ssoPage.locator("#schedule-list a").first().waitFor();
    assert.equal(await ssoPage.locator("#editor[open]").count(), 0, `${engine}: manual token sign-in goes to plain Schedules`);
  } finally {
    await ssoContext.close();
  }

  // 7. Works at 382 px, where the editor is a sheet, with no horizontal overflow.
  await page.setViewportSize({ width: 382, height: 580 });
  await page.goto(`${origin}/?new&repository=example-org%2Fapi&workflow=nightly.yml&ref=develop`);
  await waitEditorLoaded();
  await assertPlainSchedulesUrl(page, "382px sheet prefill");
  assert.equal(await page.locator("#f-repository").inputValue(), "example-org/api", `${engine}: 382px sheet prefills repository`);
  assert.equal(await page.locator("#v-workflow").inputValue(), "nightly.yml", `${engine}: 382px sheet prefills workflow`);
  assert.equal(await page.locator("#v-ref").inputValue(), "develop", `${engine}: 382px sheet prefills ref`);
  const overflow = await page.evaluate(() => {
    const dialog = document.getElementById("editor");
    return {
      doc: document.documentElement.scrollWidth - window.innerWidth,
      dialog: dialog ? dialog.scrollWidth - dialog.clientWidth : 0,
      rect: dialog?.getBoundingClientRect().toJSON() ?? null,
    };
  });
  assert(overflow.doc <= 1 && overflow.dialog <= 1, `${engine}: 382px prefilled editor sheet has no horizontal overflow (${JSON.stringify(overflow)})`);
  await page.locator("#editor .dialog-head button").click();
  await editor.waitFor({ state: "hidden" });
  await assertPlainSchedulesUrl(page, "382px after closing sheet");
}

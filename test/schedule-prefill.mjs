import assert from "node:assert/strict";
import { chooseFrom, required } from "./browser-helpers.mjs";

/**
 * An address with `?new` opens the schedule editor filled in, once: the address is plain Schedules from then on. What
 * is unknown or markup stays blank, and single sign-on brings the address back. Which links lead here, and with what,
 * is `test/actions.test.ts`'s.
 * @param {import("./browser-helpers.mjs").Demo} demo
 */
export async function checkSchedulePrefill({ origin, browser, page, h, idp }) {
  await page.setViewportSize({ width: 1440, height: 900 });
  const DEVELOP = "/?new&repository=example-org%2Fapi&workflow=nightly.yml&ref=develop";
  const filled = ["example-org/api", "nightly.yml", "develop"];

  /** What the editor was filled with, once its pickers have loaded. @param {import("playwright-core").Page} tab */
  const editor = async (tab) => {
    await tab.locator("#editor[open]").waitFor();
    await tab.locator("#f-workflow:not([disabled])").waitFor();
    await tab.locator("#f-ref:not([disabled])").waitFor();
    return Promise.all(["#f-repository", "#v-workflow", "#v-ref"].map((field) => tab.locator(field).inputValue()));
  };
  /** @param {import("playwright-core").Page} tab */
  const plain = async (tab) => assert.deepEqual(
    [new URL(tab.url()).pathname, new URL(tab.url()).search.match(/new|repository|workflow|ref/), await tab.locator(".filter-chips .chip").count()], ["/", null, 0], "the address is plain Schedules");
  const close = async () => {
    await page.locator("#editor .dialog-head button").click();
    await page.locator("#editor:not([open])").waitFor({ state: "attached" });
  };

  const push = h.fake.addRun({ repository: "example-org/api", workflow: "nightly.yml", event: "push", ref: "develop", status: "completed", conclusion: "success", createdAt: h.clock.now() - 5_000 });
  await page.goto(origin + "/runs");
  await chooseFrom(page.locator(`#run-list a.run-row[href*="run=${push.id}"]`), "Schedule this workflow…");
  assert.deepEqual(await editor(page), filled);
  assert.equal(await page.locator("#f-name").inputValue(), "Nightly", "the workflow names the schedule");
  await plain(page);
  await close();
  // Neither a reload nor Back and Forward opens it again.
  await page.reload();
  await page.locator("#schedule-list a").first().waitFor();
  assert.equal(await page.locator("#editor[open]").count(), 0, "a reload opens no editor");
  await page.goBack();
  await page.locator("#run-list a.run-row").first().waitFor();
  await page.goForward();
  await page.locator("#schedule-list a").first().waitFor();
  assert.equal(await page.locator("#editor[open]").count(), 0, "Forward opens no editor");

  for (const [query, expected, error] of /** @type {const} */ ([
    // A repository alone takes its default branch.
    ["repository=acme-labs%2Fcli", ["acme-labs/cli", "", "main"], ""],
    ["repository=acme-labs%2Fsite&workflow=ci.yml", ["acme-labs/site", "", "main"], "workflow_dispatch"],
    ["repository=example-org%2Fapi&workflow=%3Cimg+src%3Dx+onerror%3Dwindow.__xss%3D1%3E&ref=develop", ["example-org/api", "", "develop"], ""],
  ])) {
    await page.goto(`${origin}/?new&${query}`);
    assert.deepEqual(await editor(page), expected, query);
    await page.locator("#e-workflow", { hasText: error }).waitFor({ state: "attached" });
  }
  await page.goto(`${origin}/?new&repository=ghost-org%2Fmissing-repo&workflow=nightly.yml&ref=main`);
  await page.locator("#e-workflow", { hasText: "not installed" }).waitFor();
  await page.locator("#f-repository option:checked", { hasText: "not found" }).waitFor({ state: "attached" });
  assert.equal(await page.locator("#f-repository").inputValue(), "ghost-org/missing-repo");
  await page.goto(`${origin}/?new&repository=%3Cscript%3Ewindow.__xss%3D2%3C%2Fscript%3E&workflow=nightly.yml&ref=%3Csvg+onload%3Dwindow.__xss%3D3%3E`);
  await page.locator("#editor[open]").waitFor();
  assert.equal(await page.locator("#f-repository").inputValue(), "", "a repository that is no name stays blank");
  assert.equal(await page.evaluate(() => "__xss" in window), false, "markup in the address does not run");
  await close();

  // A duplicate carries everything over and is saved beside the first.
  const copied = { repository: "example-org/api", workflow: "release.yml", ref: "v1.4.0", cron: "15 4 * * 1", timezone: "Europe/Berlin", inputs: { channel: "beta" } };
  const source = await h.createSchedule({ name: "Release Sync", ...copied });
  await page.goto(origin + "/");
  await chooseFrom(page.locator(`#schedule-list a[href*="schedule=${source.id}"]`), "Duplicate…");
  await editor(page);
  assert.deepEqual([await page.locator("#editor-heading").textContent(), await page.locator("#f-name").inputValue()], ["New schedule", "Release Sync copy"]);
  await page.locator("#editor-submit").click();
  await page.locator("#editor:not([open])").waitFor({ state: "attached" });
  const { schedules } = (await h.call("GET", "/api/schedules")).body;
  const duplicate = required(schedules.find((/** @type {any} */ s) => s.name === "Release Sync copy"));
  assert.notEqual(duplicate.id, source.id);
  assert.partialDeepStrictEqual(duplicate, copied);

  // Single sign-on brings the address back; the operator token leads to plain Schedules.
  const signedOut = await browser.newContext({ colorScheme: "dark", viewport: { width: 1440, height: 900 } });
  try {
    const tab = await signedOut.newPage();
    idp.signInAs = { sub: "user-ada", name: "Ada", groups: ["admins"] };
    await tab.goto(origin + DEVELOP);
    assert.deepEqual(await editor(tab), filled, "single sign-on keeps what the address said");
    await plain(tab);
    idp.signInAs = undefined;
    await signedOut.clearCookies();
    await signedOut.addCookies([{ name: "gs_sso", value: "0", url: origin }]);
    await tab.goto(origin + DEVELOP);
    await tab.locator("#token").fill(required(h.env.OPERATOR_TOKEN));
    await tab.locator('button[type="submit"]').click();
    await tab.locator("#schedule-list a").first().waitFor();
    assert.equal(await tab.locator("#editor[open]").count(), 0, "signing in with the token opens no editor");
  } finally {
    await signedOut.close();
  }
}

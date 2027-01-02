import assert from "node:assert/strict";
import { chooseFrom, installPausedClock, openMenuOn, required, setVisibility } from "./browser-helpers.mjs";
import { readsFinished, trackReads } from "./browser-reads.mjs";
import { deliver } from "./harness";

/**
 * The menus of Releases act on the repository, commit or version they were opened on, whichever repository is open:
 * starting something opens its repository and follows the run; Cancel, a setting or a removal leaves the open one be.
 * What each menu offers, in what order and when, is `test/actions.test.ts`'s.
 * @param {import("./browser-helpers.mjs").Demo} demo
 */
export async function checkReleaseMenu({ origin, page, h, webhookSecret, atRest }) {
  await page.setViewportSize({ width: 1440, height: 900 });
  await installPausedClock(page, h.clock.now() - 5_000, 5_000);
  await trackReads(page);
  const poll = async () => {
    await readsFinished(page);
    h.clock.advance(11_000);
    await page.clock.fastForward(11_000);
  };
  const release = async (/** @type {string} */ repository) => (await h.call("GET", `/api/releases?repository=${repository}`)).body;
  const row = (/** @type {string} */ repository) => page.locator(`#release-list a[href*="repository=${encodeURIComponent(repository)}"]`);
  const openRepository = () => new URL(page.url()).searchParams.get("repository");
  const cut = page.locator("#cut-button");
  const facts = page.locator("#ask .facts dd");
  const asks = (/** @type {string} */ question) => page.locator("#ask[open]").getByRole("heading", { name: question, exact: true }).waitFor();
  const waits = (/** @type {string} */ tag) => page.locator("#d-runs", { hasText: `Waiting for GitHub to start ${tag}'s runs…` }).waitFor();

  await page.goto(origin + "/releases?repository=example-org/api");
  await page.locator("#cut-button:not([disabled])", { hasText: "Cut v1.5.0" }).waitFor();
  await readsFinished(page);
  // The latest release's version, and the open repository's own name.
  await (await openMenuOn(page.locator("#d-hero .big a"))).getByRole("menuitem", { name: "Copy version" }).waitFor();
  await page.keyboard.press("Escape");
  await (await openMenuOn(page.locator("#d-head .detail-title h2"))).getByRole("menuitem", { name: "Remove from Releases" }).waitFor();
  await page.keyboard.press("Escape");

  await page.locator(".versions label", { hasText: "Major" }).click();
  await chooseFrom(row("example-org/web"), "Cut v2.0.1 · Patch · suggested");
  await asks("Cut v2.0.1?");
  assert.equal(await facts.first().textContent(), "example-org/web", "the question names the repository of the menu");
  await page.locator("#ask .actions button", { hasText: "Cancel" }).click();
  await page.locator("#ask").waitFor({ state: "detached" });
  assert.deepEqual([openRepository(), await page.locator("#d-head h2").textContent(), await cut.textContent(), h.fake.taggedCommit("example-org/web", "v2.0.1")],
    ["example-org/api", "api", "Cut v2.0.0", null], "Cancel changes nothing");

  // A push moves the head while the question is open: what is released is the commit that it named.
  const named = (await release("acme-labs/cli")).head.sha;
  await chooseFrom(row("acme-labs/cli"), "Retry v0.5.0");
  await asks("Cut v0.5.0?");
  assert.match(required(await facts.nth(1).textContent()), new RegExp(named.slice(0, 7)));
  h.fake.commit("acme-labs/cli", "chore: pushed while the question was open");
  await deliver(h, await webhookSecret(), "push", h.fake.refPayload("push", "acme-labs/cli", "branch", "main"));
  await setVisibility(page);
  await readsFinished(page);
  await page.locator("#ask-submit", { hasText: "Cut v0.5.0" }).click();
  await waits("v0.5.0");
  assert.equal(openRepository(), "acme-labs/cli");
  assert.deepEqual(h.fake.dispatchRequests.at(-1), { repository: "acme-labs/cli", workflow: "release.yml", ref: "main", inputs: { tag: "v0.5.0", sha: named } });
  await poll();
  await page.locator("#d-runs h3", { hasText: "Releasing v0.5.0" }).waitFor();
  h.fake.completeRun(required(h.fake.runs.findLast((r) => r.repository === "acme-labs/cli")).id, "failure");
  await poll();
  await page.locator("#d-runs h3", { hasText: "v0.5.0 failed" }).waitFor();

  // A commit's menu releases the version the form has chosen, at that commit.
  const commit = (await release("acme-labs/cli")).commits[1];
  await page.locator(".versions label", { hasText: "Major" }).click();
  await chooseFrom(page.locator("#d-commits li", { hasText: commit.message }).locator(".label"), `Release v1.0.0 at ${commit.sha.slice(0, 7)}`);
  await asks("Cut v1.0.0?");
  await page.locator("#ask-submit", { hasText: "Cut v1.0.0" }).click();
  await waits("v1.0.0");
  assert.deepEqual(h.fake.dispatchRequests.at(-1)?.inputs, { tag: "v1.0.0", sha: commit.sha });
  await poll();
  h.fake.completeRun(required(h.fake.runs.findLast((r) => r.repository === "acme-labs/cli")).id, "failure");
  await poll();

  for (const { name, question, answer, awaited, workflow, inputs } of [
    { name: "Submit v0.4.0 for review", question: "Submit v0.4.0 for Beta App Review?", answer: "Submit for review", awaited: "Waiting for GitHub to start v0.4.0…", workflow: "testflight-public.yml", inputs: { tag: "v0.4.0" } },
    { name: "Publish new build", question: "Publish another build of v0.4.0?", answer: "Publish new build", awaited: "Waiting for GitHub to start v0.4.0's runs…", workflow: "release.yml", inputs: { tag: "v0.4.0", sha: (await release("acme-labs/cli")).head.sha, rebuild: "true" } },
  ]) {
    await row("acme-labs/site").click();
    await page.locator("#d-head h2", { hasText: "site" }).waitFor();
    await readsFinished(page);
    await chooseFrom(row("acme-labs/cli"), name);
    await asks(question);
    await page.locator("#ask-submit", { hasText: answer }).click();
    await page.locator("#detail", { hasText: awaited }).waitFor();
    assert.equal(openRepository(), "acme-labs/cli", `${name} opens its repository`);
    assert.deepEqual(h.fake.dispatchRequests.at(-1), { repository: "acme-labs/cli", workflow, ref: "main", inputs });
    await poll();
    h.fake.completeRun(required(h.fake.runs.findLast((r) => r.repository === "acme-labs/cli" && r.workflow === workflow)).id, "success");
    await poll();
  }

  await chooseFrom(row("example-org/web"), "Automatic patch release…");
  await page.locator("#patcher[open]").waitFor();
  await page.locator("#f-patch-days").fill("30");
  await page.locator("#patcher-submit").click();
  await page.locator("#patcher:not([open])").waitFor({ state: "attached" });
  await readsFinished(page);
  assert.deepEqual([(await release("example-org/web")).patch?.afterDays, openRepository()], [30, "acme-labs/cli"], "setting another repository leaves the open one open");
  await chooseFrom(row("example-org/worker"), "Remove from Releases");
  await asks("Remove worker?");
  await page.locator("#ask-submit", { hasText: "Remove" }).click();
  await row("example-org/worker").waitFor({ state: "detached" });
  await readsFinished(page);
  const { repositories } = (await h.call("GET", "/api/release-repositories")).body;
  assert.deepEqual([repositories.includes("example-org/worker"), openRepository(), await page.locator("#d-head h2").textContent()], [false, "acme-labs/cli", "cli"], "removing another repository leaves the open one open");
  await atRest();
}

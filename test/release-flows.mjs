import assert from "node:assert/strict";
import { required } from "./browser-helpers.mjs";
import { readsFinished, trackReads } from "./browser-reads.mjs";
import { deliver } from "./harness";

/** @param {import("./browser-helpers.mjs").Demo} demo */
export async function checkReleaseFlows({ engine, origin, out, page, h, webhookSecret, atRest }) {
  await page.setViewportSize({ width: 1440, height: 900 });
  // A row paints before its siblings finish. Advance the poll only after
  // the whole refresh has consumed its responses and scheduled the next read.
  await page.clock.install({ time: new Date(h.clock.now() - 5_000) });
  await page.clock.pauseAt(new Date(h.clock.now()));
  await trackReads(page);
  const poll = async () => {
    await readsFinished(page);
    // A snapshot can be stamped just after its invalidation. Cross the full
    // ten-second lifetime even for writes at the same frozen instant.
    const step = 11_000;
    h.clock.advance(step);
    await page.clock.fastForward(step);
  };
  // A version the person chose stays chosen when a refresh brings a new suggestion: only the line under the choices changes.
  await page.goto(origin + "/releases?repository=example-org/mobile");
  await page.locator("#h-suggested", { hasText: "Patch suggested" }).waitFor();
  await page.locator("#cut-button:not([disabled])", { hasText: "Cut v0.8.1" }).waitFor();
  await page.locator(".versions label", { hasText: "Major" }).click();
  h.fake.commit("example-org/mobile", "feat: a new screen");
  await deliver(h, await webhookSecret(), "push", h.fake.refPayload("push", "example-org/mobile", "branch", "main"));
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await page.locator("#h-suggested", { hasText: "Minor suggested · 1 feature since v0.8.0" }).waitFor();
  assert.equal(await page.locator("#cut-button").textContent(), "Cut v1.0.0", `${engine}: a refresh with a new suggestion keeps the version the person chose`);
  // Add a repository, cut a release and follow the run its tag starts.
  await page.evaluate(() => localStorage.clear());
  await h.call("DELETE", "/api/release-repositories?repository=example-org/web");
  await page.goto(origin + "/releases?repository=example-org/api");
  await page.locator("#add-repository").click();
  await page.locator("#adder-list input[type=search]").fill("web");
  await page.locator("#adder-list label", { hasText: "web" }).click();
  await page.locator("#adder-submit", { hasText: "Add 1" }).click();
  await page.locator("#release-list a", { hasText: "web" }).waitFor();
  await page.locator("#release-list a", { hasText: "api" }).click();
  await page.locator("#d-runs a").first().waitFor();
  // A cut may still be checking the selected commit. Read the whole list from the opened dialog.
  /** @param {"dt" | "dd"} field */
  const confirmationFacts = field => page.locator("#ask[open] .facts").evaluate(
    (facts, selector) => Array.from(facts.querySelectorAll(selector), item => item.textContent), field);
  // The site's own dialog asks first; Cancel changes nothing.
  await page.locator("#cut-button:not([disabled])").click();
  await page.locator("#ask .dialog-head h2", { hasText: "Cut v1.5.0?" }).waitFor();
  await page.locator("#ask .actions button", { hasText: "Cancel" }).click();
  assert.equal(h.fake.taggedCommit("example-org/api", "v1.5.0"), null, "Cancelling the question cuts nothing");
  await page.locator("#cut-button:not([disabled])").click();
  // What is about to be tagged is laid out to check: the repository, then the commit.
  assert.deepEqual(await confirmationFacts("dt"), ["Repository", "Commit"], `${engine}: the question names what it tags`);
  assert.equal(await page.locator("#ask .facts dd").first().textContent(), "example-org/api", `${engine}: the question names the repository`);
  await page.screenshot({ path: `${out}/${engine}-1440-confirm.png` });
  // The demo world's tag list trails a new tag, as GitHub's can. Until it catches up the view is still the
  // release before, whose finished runs must not end the wait: the new tag's run shows without a reload.
  await page.locator("#ask-submit", { hasText: "Cut v1.5.0" }).click();
  await page.locator("#d-runs p", { hasText: "Waiting for GitHub" }).waitFor();
  await poll();
  await page.locator("#d-runs h3", { hasText: "Runs for v1.5.0" }).waitFor();
  await page.locator("#d-runs a", { hasText: "v1.5.0" }).waitFor({ timeout: 25_000 });
  assert.equal(h.fake.taggedCommit("example-org/api", "v1.5.0"), (await h.call("GET", "/api/releases?repository=example-org/api")).body.head.sha);
  await page.screenshot({ path: `${out}/${engine}-1440-release-cut.png`, fullPage: true });
  // A tag-last repository: the page starts its release workflow and creates no tag; the workflow tags when it succeeds.
  await page.goto(origin + "/releases?repository=acme-labs/cli");
  await page.locator("#cut-button:not([disabled])", { hasText: "Cut v0.5.0" }).click();
  await page.locator("#ask p", { hasText: "The tag is created when it succeeds." }).waitFor();
  await page.screenshot({ path: `${out}/${engine}-1440-confirm-dispatch.png` });
  await page.locator("#ask-submit", { hasText: "Cut v0.5.0" }).click();
  await page.locator("#d-runs p", { hasText: "Waiting for GitHub" }).waitFor();
  await poll();
  await page.locator("#d-runs h3", { hasText: "Releasing v0.5.0" }).waitFor();
  await page.locator("#d-runs a", { hasText: "Release v0.5.0" }).waitFor();
  assert.deepEqual(h.fake.dispatchRequests.at(-1)?.inputs, { tag: "v0.5.0", sha: (await h.call("GET", "/api/releases?repository=acme-labs/cli")).body.head.sha });
  assert.equal(h.fake.taggedCommit("acme-labs/cli", "v0.5.0"), null, "Starting a tag-last release creates no tag");
  await page.screenshot({ path: `${out}/${engine}-1440-release-dispatch.png`, fullPage: true });
  h.fake.completeRun(required(h.fake.runs.findLast((r) => r.repository === "acme-labs/cli")).id, "failure");
  // Followed to its failure, the version becomes the choice again: the button retries it, not the next patch.
  await poll();
  await page.locator("#d-runs h3", { hasText: "v0.5.0 failed" }).waitFor({ timeout: 25_000 });
  await page.locator("#cut-button:not([disabled])").waitFor();
  assert.equal(await page.locator("#cut-button").textContent(), "Cut v0.5.0", `${engine}: a release followed to its failure is offered again`);
  // Tag last, any unreleased commit can be the one released: the commit under the head has its own button,
  // the question names that commit, and the workflow is started for it.
  const earlier = (await h.call("GET", "/api/releases?repository=acme-labs/cli")).body.commits[1];
  await page.locator("#d-commits li", { hasText: earlier.message }).getByRole("button", { name: `Release ${earlier.sha.slice(0, 7)}` }).click();
  assert.match(required(await page.locator("#ask .facts dd").nth(1).textContent()), new RegExp(earlier.sha.slice(0, 7)), `${engine}: the question names the commit that was picked`);
  await page.locator("#ask-submit", { hasText: "Cut v0.5.0" }).click();
  await page.locator("#d-runs p", { hasText: "Waiting for GitHub" }).waitFor();
  await poll();
  await page.locator("#d-runs h3", { hasText: "Releasing v0.5.0" }).waitFor();
  assert.deepEqual(h.fake.dispatchRequests.at(-1)?.inputs, { tag: "v0.5.0", sha: earlier.sha }, `${engine}: the picked commit is the one released`);
  h.fake.completeRun(required(h.fake.runs.findLast((r) => r.repository === "acme-labs/cli")).id, "failure");
  await poll();
  await page.locator("#d-runs h3", { hasText: "v0.5.0 failed" }).waitFor({ timeout: 25_000 });
  // Staging, then production: each names its commit before it starts, waits for GitHub to list its run and follows it.
  const hosted = "acme-labs/site";
  const deployment = page.locator("#d-deployment");
  for (const [name, workflow, conclusion] of /** @type {const} */ ([["Deploy staging", "deploy-staging.yml", "success"], ["Promote", "promote-production.yml", "failure"]])) {
    await page.goto(origin + "/releases?repository=" + hosted);
    const { staging } = (await h.call("GET", "/api/releases?repository=" + hosted)).body.deployment;
    await deployment.getByRole("button", { name }).and(page.locator(":enabled")).click();
    assert.deepEqual(await confirmationFacts("dd"), [hosted, staging.deployedSha], `${engine}: the question names the repository and the commit in full`);
    await atRest();
    await page.screenshot({ path: `${out}/${engine}-1440-confirm-${workflow}.png` });
    await page.locator("#ask-submit").click();
    await deployment.getByText(`Waiting for GitHub to start ${staging.deployedSha.slice(0, 7)}…`).waitFor();
    await page.screenshot({ path: `${out}/${engine}-1440-awaited-${workflow}.png` });
    const { id } = required(h.fake.runs.findLast((r) => r.repository === hosted));
    assert.deepEqual(h.fake.dispatchRequests.at(-1), { repository: hosted, workflow, ref: "main", inputs: { sha: staging.deployedSha } });
    await poll();
    await deployment.locator(`.pick-list a[href$="run=${id}"]`).waitFor({ timeout: 25_000 });
    assert.equal(await deployment.getByRole("button", { name }).count(), 0, `${engine}: ${name} is not offered while its run is going`);
    await page.screenshot({ path: `${out}/${engine}-1440-running-${workflow}.png` });
    // Production's fails, so it is offered again as staging is.
    h.fake.completeRun(id, conclusion);
    await poll();
    await deployment.getByRole("button", { name }).and(page.locator(":enabled")).waitFor({ timeout: 25_000 });
  }
  console.log(`${engine}: a repository is added, a release is cut from the page and its run is followed, and a failed tag-last version is started again`);
}

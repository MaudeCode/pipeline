import assert from "node:assert/strict";
import { holdRoute, installPausedClock, required, setVisibility, waitForEvents } from "./browser-helpers.mjs";
import { maxConcurrentReads, readsFinished, trackReads } from "./browser-reads.mjs";
import { deliver } from "./harness";

/** @param {import("./browser-helpers.mjs").Demo} demo */
export async function checkReleaseFlows({ engine, origin, out, context, page, h, webhookSecret, atRest }) {
  // Initial mount skips redundant GET /api/release-repositories, loads the selected repository first,
  // bounds concurrent GET /api/releases fan-out to 4, and aborts an in-flight read when its repo is removed.
  {
    const fanout = await context.newPage();
    const victim = "acme-labs/site";
    let removed = false;
    try {
      await fanout.setViewportSize({ width: 1440, height: 900 });
      await fanout.addInitScript(() => localStorage.removeItem("releases.views"));
      await trackReads(fanout);
      await fanout.route("**/api/events*", () => {});
      let inventoryReads = 0;
      fanout.on("request", (req) => {
        if (req.method() === "GET" && new URL(req.url()).pathname === "/api/release-repositories") inventoryReads++;
      });
      /** @type {string[]} */
      const order = [];
      /** @type {Map<string, { route: import("playwright-core").Route, release: () => Promise<void> }>} */
      const held = new Map();
      /** @type {(() => void)[]} */
      const waiters = [];
      const notify = () => { while (waiters.length) waiters.shift()?.(); };
      const waitUntil = async (/** @type {() => boolean} */ pred) => {
        while (!pred()) await new Promise((resolve) => waiters.push(() => resolve(undefined)));
      };
      fanout.on("requestfailed", (req) => {
        const url = new URL(req.url());
        if (url.pathname === "/api/releases") {
          const repo = url.searchParams.get("repository") ?? "";
          if (held.delete(repo)) notify();
        }
      });
      await fanout.route("**/api/releases?*", (route) => {
        const repo = new URL(route.request().url()).searchParams.get("repository") ?? "";
        order.push(repo);
        let done = false;
        const release = async () => {
          if (done) return;
          done = true;
          held.delete(repo);
          notify();
          await route.continue().catch(() => {});
        };
        held.set(repo, { route, release });
        notify();
      });
      await fanout.goto(origin + "/releases?repository=example-org/mobile", { waitUntil: "domcontentloaded" });
      await waitUntil(() => held.has("example-org/mobile"));
      assert.equal(inventoryReads, 0, `${engine}: initial mount must not redundantly fetch GET /api/release-repositories`);
      assert.equal(order[0], "example-org/mobile", `${engine}: selected repository must be requested first`);
      assert.equal(await maxConcurrentReads(fanout, "/api/releases"), 1, `${engine}: selected repository loads before background fan-out`);
      await required(held.get("example-org/mobile")).release();
      // 6 background demo repositories remain; at most 4 may be in flight at once.
      await waitUntil(() => held.size === 4);
      assert.equal(await maxConcurrentReads(fanout, "/api/releases"), 4, `${engine}: background GET /api/releases fan-out must be bounded to 4`);
      // Make sure the victim is one of the active in-flight requests, then remove it and verify abort.
      while (!held.has(victim)) {
        const other = [...held.keys()].find((r) => r !== victim);
        if (!other) break;
        await required(held.get(other)).release();
        await waitUntil(() => held.has(victim) || held.size === 0);
      }
      assert(held.has(victim), `${engine}: expected ${victim} in flight before removal`);
      const aborted = fanout.waitForEvent("requestfailed", (req) => {
        const url = new URL(req.url());
        return url.pathname === "/api/releases" && url.searchParams.get("repository") === victim;
      });
      await fanout.locator("#release-list a", { hasText: "site" }).click();
      await fanout.getByRole("button", { name: "Remove from Releases" }).click();
      await fanout.locator("#ask-submit", { hasText: "Remove" }).click();
      removed = true;
      await aborted;
      while (held.size > 0) {
        for (const entry of [...held.values()]) await entry.release();
      }
      await fanout.unroute("**/api/releases?*");
      await readsFinished(fanout);
      const peak = await maxConcurrentReads(fanout, "/api/releases");
      assert(peak <= 4, `${engine}: concurrent GET /api/releases must stay <= 4 (saw ${peak})`);
    } finally {
      await fanout.close();
      if (removed) await h.call("POST", "/api/release-repositories", { repository: victim });
    }
  }

  // An inventory change between HTML delivery and the first row read must still trigger SSE catch-up
  // even when initial mount skips GET /api/release-repositories and every row read returns the newer revision.
  {
    const catchup = await context.newPage();
    const addedRepo = "acme-labs/docs";
    let added = false;
    try {
      await catchup.setViewportSize({ width: 1440, height: 900 });
      await catchup.addInitScript(() => localStorage.removeItem("releases.views"));
      await trackReads(catchup);
      const eventsHold = await holdRoute(catchup, "**/api/events*", { holdAll: true });
      const firstRowHold = await holdRoute(catchup, (url) => url.pathname === "/api/releases" && url.searchParams.get("repository") === "example-org/mobile");
      await catchup.goto(origin + "/releases?repository=example-org/mobile", { waitUntil: "domcontentloaded" });
      await firstRowHold.route;
      // Add a release repository AFTER #first-view was embedded but BEFORE any /api/releases request reaches the server.
      await h.call("POST", "/api/release-repositories", { repository: addedRepo });
      added = true;
      await firstRowHold.release();
      await catchup.locator("#cut-button:not([disabled])").waitFor();
      await readsFinished(catchup);
      // Let SSE connect with ?since=<first.revision>; catch-up must fetch /api/release-repositories and show the new repo.
      const connected = waitForEvents(catchup);
      await eventsHold.release();
      await connected;
      // A subsequent `release` (not `releases` inventory) SSE change serves as a causal barrier after sync settles.
      const barrierCommit = `chore: barrier ${engine}`;
      h.fake.commit("example-org/mobile", barrierCommit);
      await deliver(h, await webhookSecret(), "push", h.fake.refPayload("push", "example-org/mobile", "branch", "main"));
      await catchup.locator("#d-commits li", { hasText: barrierCommit }).waitFor();
      await readsFinished(catchup);
      assert.equal(await catchup.locator("#release-list a", { hasText: "docs" }).count(), 1, `${engine}: embedded inventory revision triggers SSE catch-up for added repository`);
    } finally {
      await catchup.close();
      if (added) await h.call("DELETE", `/api/release-repositories?repository=${encodeURIComponent(addedRepo)}`);
    }
  }

  await page.setViewportSize({ width: 1440, height: 900 });
  // A row paints before its siblings finish. Advance the poll only after
  // the whole refresh has consumed its responses and scheduled the next read.
  await installPausedClock(page, h.clock.now() - 5_000, 5_000);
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
  await setVisibility(page);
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
  // Switching repositories while a cut is in flight keeps the other repository's controls, form, errors, and polling
  // isolated, while returning to the cut repository keeps its in-flight state and post-cut run wait.
  const holdCut = async () => {
    const captured = /** @type {PromiseWithResolvers<import("playwright-core").Route>} */ (Promise.withResolvers());
    const gate = /** @type {PromiseWithResolvers<void>} */ (Promise.withResolvers());
    const continued = /** @type {PromiseWithResolvers<void>} */ (Promise.withResolvers());
    let held = false;
    /** @param {import("playwright-core").Route} route */
    const handler = async (route) => {
      if (held || route.request().method() !== "POST") return route.continue();
      held = true;
      captured.resolve(route);
      await gate.promise;
      await route.continue().catch(() => {});
      continued.resolve();
    };
    await page.route("**/api/releases", handler);
    return {
      started: captured.promise,
      release: async () => {
        gate.resolve();
        if (held) await continued.promise;
        await page.unroute("**/api/releases", handler);
      },
    };
  };

  // A field error settling after switching away must not lock B, reset B's choice, or write into B's #e-tag.
  h.fake.commit("example-org/api", "fix: next patch");
  await page.goto(origin + "/releases?repository=example-org/api");
  await page.locator("#cut-button:not([disabled])", { hasText: "Cut v1.5.1" }).waitFor();
  await page.locator("#f-tag").fill("v1.0.0");
  await page.locator("#cut-button:not([disabled])", { hasText: "Cut v1.0.0" }).click();
  await page.locator("#ask .dialog-head h2", { hasText: "Cut v1.0.0?" }).waitFor();
  const invalidCut = await holdCut();
  try {
    await page.locator("#ask-submit", { hasText: "Cut v1.0.0" }).click();
    await invalidCut.started;
    assert.equal(await page.locator("#cut-button").textContent(), "Cutting v1.0.0…", `${engine}: A shows its own in-flight cut`);
    assert.equal(await page.locator("#cut-button").isDisabled(), true, `${engine}: A disables its cut button while in flight`);
    await page.locator("#release-list a", { hasText: "cli" }).click();
    await page.locator("#d-runs h3", { hasText: "v0.5.0 failed" }).waitFor();
    await readsFinished(page);
    assert.equal(await page.locator("#cut-button").textContent(), "Cut v0.5.0", `${engine}: switching away while A is cutting leaves B's cut button unaffected`);
    assert.equal(await page.locator("#cut-button").isDisabled(), false, `${engine}: B's cut button stays enabled while A is cutting`);
    assert.equal(await page.locator("#d-commits button").first().isDisabled(), false, `${engine}: B's per-commit release buttons stay enabled while A is cutting`);
    await page.locator(".versions label", { hasText: "Major" }).click();
    assert.equal(await page.locator("#cut-button").textContent(), "Cut v1.0.0", `${engine}: user picks Major on B while A is cutting`);
  } finally {
    await invalidCut.release();
  }
  await page.locator("#status", { hasText: "example-org/api: Choose a version after v1.5.0" }).waitFor();
  await readsFinished(page);
  assert.equal(await page.locator("#e-tag").textContent(), "", `${engine}: A's field error does not write into B's #e-tag`);
  assert.equal(await page.locator("#cut-button").textContent(), "Cut v1.0.0", `${engine}: A's failed cut does not reset B's form`);

  // A successful cut settling after switching away must not reset B's form or show A's wait / 10-second polling on B,
  // and returning to A within AWAIT_RUNS_MS still shows A's wait and follows until its run appears.
  await page.locator("#release-list a", { hasText: "api" }).click();
  await page.locator("#cut-button:not([disabled])", { hasText: "Cut v1.5.1" }).waitFor();
  await page.locator("#cut-button:not([disabled])").click();
  await page.locator("#ask .dialog-head h2", { hasText: "Cut v1.5.1?" }).waitFor();
  const liveCut = await holdCut();
  try {
    await page.locator("#ask-submit", { hasText: "Cut v1.5.1" }).click();
    await liveCut.started;
    await page.locator("#release-list a", { hasText: "cli" }).click();
    await page.locator("#d-runs h3", { hasText: "v0.5.0 failed" }).waitFor();
    await readsFinished(page);
    assert.equal(await page.locator("#cut-button").isDisabled(), false, `${engine}: B stays cuttable while A's release POST is in flight`);
    await page.locator("#release-list a", { hasText: "api" }).click();
    await page.locator("#cut-button", { hasText: "Cutting v1.5.1…" }).waitFor();
    assert.equal(await page.locator("#cut-button").isDisabled(), true, `${engine}: returning to A while its cut is in flight still shows its cutting state`);
    await page.locator("#release-list a", { hasText: "cli" }).click();
    await page.locator("#d-runs h3", { hasText: "v0.5.0 failed" }).waitFor();
    await readsFinished(page);
    await page.locator(".versions label", { hasText: "Major" }).click();
    assert.equal(await page.locator("#cut-button").textContent(), "Cut v1.0.0");
  } finally {
    await liveCut.release();
  }
  await page.locator("#status", { hasText: "Tagged v1.5.1 in example-org/api" }).waitFor();
  await readsFinished(page);
  assert.equal(await page.locator("#cut-button").textContent(), "Cut v1.0.0", `${engine}: A's settled cut does not reset B's chosen version`);
  assert.equal(await page.locator("#d-runs h3").textContent(), "v0.5.0 failed", `${engine}: B keeps its own runs block instead of showing A's wait`);
  assert.equal(await page.locator("#d-runs", { hasText: "Waiting for GitHub" }).count(), 0, `${engine}: B does not show A's waiting message`);
  let pollsOnB = 0;
  /** @param {import("playwright-core").Request} req */
  const countPoll = (req) => {
    if (req.method() === "GET" && new URL(req.url()).pathname === "/api/releases") pollsOnB++;
  };
  page.on("request", countPoll);
  try {
    // Advance only the browser clock past FOLLOW_MS (10 s) so FakeGitHub's tag/run lag stays active for the return check.
    await page.clock.fastForward(15_000);
    await readsFinished(page);
  } finally {
    page.off("request", countPoll);
  }
  assert.equal(pollsOnB, 0, `${engine}: A's awaited cut does not start 10-second polling while B is selected`);
  await page.locator("#release-list a", { hasText: "api" }).click();
  await page.locator("#d-runs p", { hasText: "Waiting for GitHub to start v1.5.1's runs…" }).waitFor();
  await readsFinished(page);
  assert.equal(await page.locator("#d-runs p").textContent(), "Waiting for GitHub to start v1.5.1's runs…", `${engine}: returning to A still shows its wait after refreshing`);
  await poll();
  await page.locator("#d-runs h3", { hasText: "Runs for v1.5.1" }).waitFor();
  await page.locator("#d-runs a", { hasText: "v1.5.1" }).waitFor({ timeout: 25_000 });
  console.log(`${engine}: a repository is added, a release is cut from the page and its run is followed, and a failed tag-last version is started again`);
}

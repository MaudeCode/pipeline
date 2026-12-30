import assert from "node:assert/strict";
import { firstView, required, setVisibility } from "./browser-helpers.mjs";

/** A desktop browser that has kept nothing, against a GitHub that takes its usual 250 ms and a server that has saved nothing.
 * @param {import("./browser-helpers.mjs").Demo} demo */
async function startSlow({ page, h, nightlyId }) {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.evaluate(() => localStorage.clear());
  h.fake.latencyMs = 250;
  // The demo Nightly would otherwise finish mid-poll and legitimately replace the list.
  h.fake.completeRun(nightlyId);
  await startWithoutSnapshots(h);
}

/** A deployment keeps snapshots. This starts one that has none. @param {import("./harness").Harness} h */
async function startWithoutSnapshots(h) {
  await h.restart();
  await h.sql("DELETE FROM page_snapshots");
}

/** While GitHub is slow, a first visit shows placeholders and never an empty page, and a return visit paints what was last known.
 * @param {import("./browser-helpers.mjs").Demo} demo */
export async function checkSlowVisits(demo) {
  const { engine, origin, out, page, h, retainedAfterRefresh } = demo;
  await startSlow(demo);
  const emptyStates = () => page.evaluate(() => [...document.querySelectorAll("#runs-empty, #releases-empty")].filter((e) => !e.hasAttribute("hidden")).length);
  await page.goto(origin + "/releases?repository=example-org/api", { waitUntil: "commit" });
  await page.locator("#release-list a").first().waitFor();
  assert((await page.locator("#release-list a").count()) > 1 && (await page.locator(".bone").count()) > 3, `${engine}: the first visit lists the repositories with placeholders for what GitHub has yet to say`);
  assert(await page.locator("#cut-button").isDisabled(), `${engine}: nothing is cut before GitHub has answered`);
  assert.equal(await page.locator("#cut-button").evaluate(el => getComputedStyle(el).cursor), "not-allowed", `${engine}: disabled button uses not-allowed cursor`);
  assert.equal(await page.locator("#cut-button").evaluate(el => {
    el.setAttribute("aria-busy", "true");
    const cursor = getComputedStyle(el).cursor;
    el.removeAttribute("aria-busy");
    return cursor;
  }), "progress", `${engine}: busy button uses progress cursor`);
  await page.screenshot({ path: `${out}/${engine}-slow-releases-first-visit.png` });
  await page.locator("#d-runs a").first().waitFor();
  await page.waitForFunction(() => !document.querySelector(".bone"), null, { timeout: 15_000 }).catch(() => assert.fail(`${engine}: placeholders go once everything has arrived`));
  await page.goto(origin + "/runs?repository=example-org/api", { waitUntil: "commit" });
  await page.locator("#run-list .skeleton").first().waitFor();
  assert.equal(await emptyStates(), 0, `${engine}: a loading run list is not an empty one`);
  await page.locator("#run-list a").first().waitFor();
  assert(await page.locator("#detail h2").isVisible(), `${engine}: the newest run shows from the list while its jobs load`);
  await page.locator("#detail .job").first().waitFor();
  // Finish the initial load before testing what a return visit can paint from saved answers.
  const settled = () => page.waitForFunction(() => !document.querySelector(".bone, .skeleton"), null, { timeout: 15_000 });
  await settled();
  // Measure a completed read against the fully loaded list, before the return visit can race it.
  const [response, [retained]] = await Promise.all([
    page.waitForResponse(r => new URL(r.url()).pathname === "/api/runs"),
    retainedAfterRefresh("#run-list a"),
  ]);
  assert(response.ok() && retained, `${engine}: an unchanged list is not rebuilt`);
  const release = h.fake.holdAnswers();
  try {
    for (const [path, content] of /** @type {const} */ ([["/releases?repository=example-org/api", "#d-runs a"], ["/runs?repository=example-org/api", "#run-list a"]])) {
      const answered = h.fake.requests.length;
      await page.goto(origin + path, { waitUntil: "commit" });
      await page.locator(content).first().waitFor();
      assert.equal(h.fake.requests.length, answered, `${engine} ${path}: the return visit painted before GitHub answered`);
    }
  } finally {
    release();
  }
  await page.locator("#detail .job").first().waitFor();
}

/** The page's copy of an answer and the browser's can each be the newer one. Whichever GitHub was asked for later is painted.
 * @param {import("./browser-helpers.mjs").Demo} demo */
export async function checkSavedCopies(demo) {
  const { engine, origin, page } = demo;
  await startSlow(demo);
  await page.goto(origin + "/runs?repository=example-org/api");
  await page.locator("#run-list a").first().waitFor();
  await page.goto(origin + "/releases?repository=example-org/api");
  await page.locator("#d-runs a").first().waitFor();
  // The page's own read stays unanswered: the server would answer it from its saved copy, over what was painted.
  const reads = /\/api\/(releases|runs)\?/;
  await page.route(reads, () => {});
  /** @param {Record<"example-org/api", {latest: object}>} known @param {string} checkedAt */
  const releaseCopy = (known, checkedAt) => {
    const api = known["example-org/api"];
    return { "example-org/api": { ...api, checkedAt, latest: { ...api.latest, tag: "v9.9.9" } } };
  };
  /** @param {{runs: object[]}} known @param {string} checkedAt */
  const runsCopy = (known, checkedAt) => ({
    ...known, repository: "example-org/api", checkedAt, runs: known.runs.map(r => ({ ...r, workflow: "v9.9.9" })),
  });
  for (const [path, key, content, copy] of /** @type {const} */ ([
    ["/releases?repository=example-org/api", "releases.views", "#d-hero .big", releaseCopy],
    ["/runs?repository=example-org/api", "runs.view", "#run-list a .name", runsCopy],
  ])) {
    for (const [age, hours] of /** @type {const} */ ([["newer", 1], ["older", -1]])) {
      // Tokens keeps neither copy, so nothing rewrites the one put there.
      await page.goto(origin + "/tokens");
      const { version, known } = await firstView(page, path);
      const answer = copy(known, new Date(Date.now() + hours * 3_600_000).toISOString());
      await page.evaluate(({ key, value }) => localStorage.setItem(key, value), { key, value: JSON.stringify({ build: String(version), answer }) });
      await page.goto(origin + path, { waitUntil: "commit" });
      const painted = await page.locator(content).first().textContent({ timeout: 3_000 });
      assert.equal(painted === "v9.9.9", age === "newer", `${engine} ${path}: the browser's ${age} copy, painted ${painted}`);
    }
  }
}

/** What the browser kept can go stale: an answer in a shape this build no longer draws, and a list of repositories
 * that has since changed. Both are replaced, and neither leaves the page stuck or showing an error.
 * @param {import("./browser-helpers.mjs").Demo} demo */
export async function checkStaleCopies(demo) {
  const { engine, origin, page, h } = demo;
  await startSlow(demo);
  await page.goto(origin + "/tokens"); // keeps neither, so nothing rewrites what is put there
  const { version: build } = await firstView(page);
  await page.evaluate((build) => {
    localStorage.setItem("releases.views", JSON.stringify({ build, answer: { "example-org/api": { latest: { tag: "v9.9.9" } } } }));
    localStorage.setItem("repositories", JSON.stringify({ build, answer: ["gone-org/gone"] }));
  }, build);
  await startWithoutSnapshots(h);
  await page.goto(origin + "/releases?repository=example-org/api");
  await page.locator("#d-runs a").first().waitFor();
  assert.match(required(await page.locator("#d-hero .big").textContent()), /^v1\.[45]\.\d$/, `${engine}: a kept answer that no longer fits is replaced, not shown`);
  await page.goto(origin + "/runs");
  await page.locator("#run-list a").first().waitFor();
  await page.waitForFunction(() => [...document.querySelectorAll("#run-repository option")].some((o) => o instanceof HTMLOptionElement && o.value === "example-org/api"));
  assert.equal(await page.locator("#status:popover-open").count(), 0, `${engine}: a kept repository list that is out of date is replaced without an error`);
}

/** A page in the background gives up its event stream, so tabs behind the front one hold no connection (a browser
 * allows a site six over HTTP/1.1), and takes one again when it is shown.
 * @param {import("./browser-helpers.mjs").Demo} demo */
export async function checkBackgroundStream({ engine, origin, page }) {
  let streams = 0;
  /** @param {import("playwright-core").Request} request */
  const isStream = request => new URL(request.url()).pathname === "/api/events";
  /** @param {import("playwright-core").Request} request */
  const count = request => void (isStream(request) && streams++);
  page.on("request", count);
  // Navigation can finish before the initial EventSource request reaches Playwright.
  await Promise.all([page.waitForRequest(isStream), page.goto(origin + "/")]);
  assert.equal(streams, 1, `${engine}: opening the page starts one stream`);
  const reopened = page.waitForRequest(isStream);
  await setVisibility(page, false);
  await setVisibility(page, true);
  await reopened;
  assert.equal(streams, 2, `${engine}: a page shown again opens a new event stream, having closed its old one`);
}

/** Coming back to a tab without an event connection refreshes the page and leaves an open editor as it was.
 * @param {import("./browser-helpers.mjs").Demo} demo */
export async function checkReturnToEditor({ engine, origin, page, h, schedule }) {
  await page.goto(origin + "/");
  await page.locator("#new-schedule").click();
  await page.locator("#f-name").fill("Unfinished edit");
  const renamed = `${engine} resumed`;
  await h.call("PUT", `/api/schedules/${schedule.id}`, { ...schedule, name: renamed });
  const refresh = page.waitForResponse(origin + "/api/schedules");
  await setVisibility(page);
  await refresh;
  await page.getByRole("link").filter({ hasText: renamed }).waitFor();
  await h.call("PUT", `/api/schedules/${schedule.id}`, { ...schedule, name: `${renamed} restored` });
  const restore = page.waitForResponse(origin + "/api/schedules");
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })));
  await restore;
  await page.getByRole("link").filter({ hasText: `${renamed} restored` }).waitFor();
  assert.equal(await page.locator("#f-name").inputValue(), "Unfinished edit", "Return must preserve the open editor");
  assert(await page.locator("#editor").isVisible(), "Return must preserve the dialog");
}

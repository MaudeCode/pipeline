import assert from "node:assert/strict";
import { required } from "./browser-helpers.mjs";

/** @param {import("./browser-helpers.mjs").Demo} demo */
export async function checkSlowGithub({ engine, origin, out, page, h, schedule, nightlyId, retainedAfterRefresh }) {
  // GitHub answering like GitHub: nothing may paint empty, and a return visit paints what was last known.
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.evaluate(() => localStorage.clear());
  h.fake.latencyMs = 250;
  // A deployment now keeps snapshots. Exercise both cold starts and browser-only recovery explicitly.
  const startWithoutSnapshots = async () => {
    await h.restart();
    await h.sql("DELETE FROM page_snapshots");
  };
  // The demo Nightly would otherwise finish mid-poll and legitimately replace the list.
  h.fake.completeRun(nightlyId);
  await startWithoutSnapshots();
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
  // The page's copy and the browser's can each be the newer one. Whichever GitHub was asked for later is painted.
  /** @param {string} path */
  const embeddedView = path => page.evaluate(async path => {
    const html = new DOMParser().parseFromString(await (await fetch(path)).text(), "text/html");
    return JSON.parse(html.getElementById("first-view")?.textContent ?? "");
  }, path);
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
      const { version, known } = await embeddedView(path);
      const answer = copy(known, new Date(Date.now() + hours * 3_600_000).toISOString());
      await page.evaluate(({ key, value }) => localStorage.setItem(key, value), { key, value: JSON.stringify({ build: String(version), answer }) });
      await page.goto(origin + path, { waitUntil: "commit" });
      const painted = await page.locator(content).first().textContent({ timeout: 3_000 });
      assert.equal(painted === "v9.9.9", age === "newer", `${engine} ${path}: the browser's ${age} copy, painted ${painted}`);
    }
  }
  await page.unroute(reads);
  // What the browser kept can go stale: an answer in a shape this build no longer draws, and a list of
  // repositories that has since changed. Both are replaced, and neither leaves the page stuck or showing an error.
  await page.evaluate(() => {
    const build = JSON.parse(document.getElementById("first-view")?.textContent ?? "").version;
    localStorage.setItem("releases.views", JSON.stringify({ build, answer: { "example-org/api": { latest: { tag: "v9.9.9" } } } }));
    localStorage.setItem("repositories", JSON.stringify({ build, answer: ["gone-org/gone"] }));
  });
  await startWithoutSnapshots();
  await page.goto(origin + "/releases?repository=example-org/api");
  await page.locator("#d-runs a").first().waitFor();
  assert.match(required(await page.locator("#d-hero .big").textContent()), /^v1\.[45]\.\d$/, `${engine}: a kept answer that no longer fits is replaced, not shown`);
  await page.goto(origin + "/runs");
  await page.locator("#run-list a").first().waitFor();
  await page.waitForFunction(() => [...document.querySelectorAll("#run-repository option")].some((o) => o instanceof HTMLOptionElement && o.value === "example-org/api"));
  assert.equal(await page.locator("#status:popover-open").count(), 0, `${engine}: a kept repository list that is out of date is replaced without an error`);
  h.fake.latencyMs = 0;
  console.log(`${engine}: slow GitHub shows placeholders, then content; return visits paint at once`);
  {
    // A page in the background gives up its event stream, so tabs behind the front one hold no connection
    // (a browser allows a site six over HTTP/1.1), and takes one again when it is shown.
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
    await page.evaluate(() => {
      for (const hidden of [true, false]) {
        Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });
        document.dispatchEvent(new Event("visibilitychange"));
      }
    });
    await reopened;
    assert.equal(streams, 2, `${engine}: a page shown again opens a new event stream, having closed its old one`);
    page.off("request", count);
  }
  await page.locator("#new-schedule").click();
  await page.locator("#f-name").fill("Unfinished edit");
  const renamed = `${engine} resumed`;
  await h.call("PUT", `/api/schedules/${schedule.id}`, { ...schedule, name: renamed });
  const refresh = page.waitForResponse(origin + "/api/schedules");
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await refresh;
  await page.getByRole("link").filter({ hasText: renamed }).waitFor();
  await h.call("PUT", `/api/schedules/${schedule.id}`, { ...schedule, name: `${renamed} restored` });
  const restore = page.waitForResponse(origin + "/api/schedules");
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })));
  await restore;
  await page.getByRole("link").filter({ hasText: `${renamed} restored` }).waitFor();
  assert.equal(await page.locator("#f-name").inputValue(), "Unfinished edit", "Return must preserve the open editor");
  assert(await page.locator("#editor").isVisible(), "Return must preserve the dialog");
  console.log(`${engine}: visible return and page restoration refresh without an event connection`);
  await page.locator("#editor .dialog-head button").first().click();
}

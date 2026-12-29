import assert from "node:assert/strict";
import { holdRoute, required, setVisibility, waitForEvents } from "./browser-helpers.mjs";
import { readsFinished, trackReads } from "./browser-reads.mjs";
import { within } from "./harness";
import { checkLiveRetry } from "./live-retry.mjs";

/** @param {import("./browser-helpers.mjs").Demo} demo */
export async function checkLiveEvents({ engine, origin, context, h, schedule }) {
  await checkLiveRetry(context, origin, () => h.app.endStreams());
  // A second tab uses the real stream. A schedule change is a delivery barrier for the preceding token write.
  const live = await context.newPage();
  try {
    const reads = /** @type {string[]} */ ([]);
    live.on("request", request => {
      if (new URL(request.url()).pathname === "/api/schedules") reads.push(request.url());
    });
    const connected = waitForEvents(live);
    await live.goto(origin + "/");
    await connected;
    const initial = `Connected ${engine}`;
    await h.call("PUT", `/api/schedules/${schedule.id}`, { ...schedule, name: initial });
    await live.getByRole("link").filter({ hasText: initial }).waitFor();
    assert.equal(reads.length, 1, "opening a stream at the first-view revision needs no extra read");
    reads.length = 0;
    const token = await h.issueToken({ name: `Live ${engine}` });
    const name = `Live schedule ${engine}`;
    await h.call("PUT", `/api/schedules/${schedule.id}`, { ...schedule, name });
    await live.getByRole("link").filter({ hasText: name }).waitFor();
    assert.equal(reads.length, 1, "only the schedule write refreshes Schedules");

    // The page reconnects to a restarted server having missed nothing. The later edit is the barrier for a read it should not make.
    reads.length = 0;
    const stopped = h.app;
    await h.restart();
    const again = waitForEvents(live);
    stopped.endStreams();
    await again;
    await h.call("PUT", `/api/schedules/${schedule.id}`, schedule);
    await live.getByRole("link").filter({ hasText: schedule.name }).waitFor();
    assert.equal(reads.length, 1, "a restart that no change was missed over needs no read");

    // A failed read did not apply the revision. Reconnecting at that same revision must retry it.
    await live.route("**/api/schedules", route => route.fulfill({ status: 503, json: { error: "Read interrupted" } }), { times: 1 });
    const missed = `Missed ${engine}`;
    await h.call("PUT", `/api/schedules/${schedule.id}`, { ...schedule, name: missed });
    await live.locator("#status", { hasText: "Read interrupted" }).waitFor();
    const reconnected = waitForEvents(live);
    h.app.endStreams();
    await live.locator("#live-status", { hasText: "Reconnecting" }).waitFor();
    assert.equal(await live.locator("#status").textContent(), "Read interrupted");
    await reconnected;
    await live.getByRole("link").filter({ hasText: missed }).waitFor();
    assert.equal(await live.locator("#status").textContent(), "");
    await live.locator("#live-status").waitFor({ state: "hidden" });
    await h.call("DELETE", `/api/tokens/${token.id}`);
    await h.call("PUT", `/api/schedules/${schedule.id}`, schedule);

    // Abort a pending refresh, then deliver both return signals for the same restored page.
    await live.getByRole("link").filter({ hasText: schedule.name }).waitFor();
    // A one-shot route disables Chromium interception asynchronously just as
    // the restored page asks for the same URL. Keep routing stable across both.
    const held = await holdRoute(live, "**/api/schedules", { keepRouting: true });
    await setVisibility(live);
    const interrupted = await within(held.route, "the schedule refresh before pagehide", 30_000);
    const cancelled = live.waitForEvent("requestfailed", request => request === interrupted.request());
    await live.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true })));
    await interrupted.abort().catch(() => {});
    await cancelled;
    reads.length = 0;
    const restored = live.waitForResponse(origin + "/api/schedules");
    await live.evaluate(() => {
      window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await restored;
    const resumed = `Restored ${engine}`;
    await h.call("PUT", `/api/schedules/${schedule.id}`, { ...schedule, name: resumed });
    await live.getByRole("link").filter({ hasText: resumed }).waitFor();
    assert.equal(reads.length, 2, "one restoration read and one later edit");
    await h.call("PUT", `/api/schedules/${schedule.id}`, schedule);

    // Removing the selected row elsewhere must fetch the new default even if it was read recently.
    await live.setViewportSize({ width: 1440, height: 900 });
    await live.goto(origin + "/releases?repository=acme-labs/site");
    await live.locator("#cut-button:not([disabled])").waitFor();
    await live.locator("#release-list a", { hasText: "v0.4.0" }).waitFor();
    const releasesRead = /** @type {(string | null)[]} */ ([]);
    live.on("request", request => {
      const url = new URL(request.url());
      if (url.pathname === "/api/releases") releasesRead.push(url.searchParams.get("repository"));
    });
    /** @param {number | null} patchAfterDays */
    const patch = patchAfterDays => h.call("PUT", "/api/release-repositories?repository=acme-labs/cli", { patchAfterDays });
    const marker = live.locator('#release-list .mark[title="Automatic patch after 35 days"]');
    await patch(35);
    await marker.waitFor();
    assert.deepEqual(releasesRead, ["acme-labs/cli"], "only the changed background row loads");
    await patch(null);
    await marker.waitFor({ state: "detached" });
    const fallback = live.waitForResponse(r => {
      const url = new URL(r.url());
      return url.pathname === "/api/releases" && url.searchParams.get("repository") === "acme-labs/cli";
    });
    await h.call("DELETE", "/api/release-repositories?repository=acme-labs/site");
    await live.locator("#d-head", { hasText: "cli" }).waitFor();
    assert.equal((await fallback).status(), 200);
    await h.call("POST", "/api/release-repositories", { repository: "acme-labs/site" });

    // Filtered History ignores SSE attempts events for other schedules, and refreshes on its own.
    const other = await h.createSchedule({ name: `Other ${engine}` });
    try {
      const historyConnected = waitForEvents(live);
      await live.goto(`${origin}/history?schedule=${schedule.id}`);
      await historyConnected;
      const beforeRows = await live.locator("#history .timeline li").count();
      const historyReads = /** @type {string[]} */ ([]);
      /** @param {import("playwright-core").Request} request */
      const watchHistory = (request) => {
        if (new URL(request.url()).pathname === "/api/occurrences") historyReads.push(request.url());
      };
      live.on("request", watchHistory);
      try {
        // Trigger the unrelated schedule and let a real SSE event reach the browser, then trigger our schedule
        // and wait for its new occurrence row to appear as the causal barrier.
        await h.call("POST", `/api/schedules/${other.id}/trigger`);
        await h.call("POST", `/api/schedules/${schedule.id}/trigger`);
        await live.waitForFunction((n) => document.querySelectorAll("#history .timeline li").length > n, beforeRows);
        assert.equal(historyReads.length, 1, "filtered History ignores attempts SSE events for unrelated schedules");
      } finally {
        live.off("request", watchHistory);
      }
    } finally {
      await h.call("DELETE", `/api/schedules/${other.id}`);
    }
  } finally {
    await live.close();
  }
}

/** @param {import("./browser-helpers.mjs").Demo} demo */
export async function checkLiveRefreshes({ origin, browser, context, page, h, schedule, retainedAfterRefresh }) {
  // Filtering a list while its selected schedule stays visible leaves the detail intact.
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(origin + "/?schedule=" + schedule.id);
  await page.locator("#detail .timeline li:not(.skeleton)").first().waitFor();
  const detailReads = /** @type {string[]} */ ([]);
  /** @param {import("playwright-core").Request} request */
  const watchDetail = request => {
    const path = new URL(request.url()).pathname;
    if (path === "/api/cron-preview" || path === "/api/occurrences") detailReads.push(path);
  };
  page.on("request", watchDetail);
  await page.locator("#detail h2").first().evaluate(node => node.dataset.kept = "1");
  await page.locator("#schedule-filter-button").click();
  await page.locator("#schedule-q").fill("Talaria");
  await page.locator("#schedule-q").fill("Talaria Nightly");
  await page.keyboard.press("Escape");
  await page.locator("#schedule-list a").first().waitFor();
  page.off("request", watchDetail);
  assert.equal(await page.locator('#detail h2[data-kept="1"]').count(), 1, "filtering preserves the selected detail");
  assert.deepEqual(detailReads, [], "local filtering needs no preview or history reads");
  // Capture actual release cache writes and row identity while a slower repository is outstanding.
  const batch = await browser.newPage({ storageState: { cookies: await context.cookies(), origins: [] } });
  try {
    await trackReads(batch);
    await batch.addInitScript(() => {
      localStorage.removeItem("releases.views");
      const save = Storage.prototype.setItem;
      window.releaseWrites = 0;
      Storage.prototype.setItem = function (key, value) {
        if (key === "releases.views") window.releaseWrites++;
        return save.call(this, key, value);
      };
    });
    await batch.route("**/api/events*", () => {});
    // Revalidate identical input bytes even if a demo run finishes between the two reads.
    const responses = new Map();
    await batch.route("**/api/releases?*", async route => {
      const url = route.request().url();
      if (!responses.has(url)) {
        const response = await route.fetch();
        responses.set(url, { status: response.status(), body: await response.body() });
      }
      await route.fulfill({ contentType: "application/json", ...responses.get(url) });
    });
    const held = await holdRoute(batch, "**/api/releases?repository=example-org%2Fweb");
    await batch.goto(origin + "/releases?repository=example-org/api");
    const slow = await held.route;
    await batch.locator("#cut-button:not([disabled])").waitFor();
    const selected = batch.locator('#release-list [aria-current="true"]');
    await selected.evaluate(a => a.dataset.kept = "1");
    assert.equal(await batch.evaluate(() => window.releaseWrites), 0, "partial batches never overwrite the cache");
    /** @param {number | null} patchAfterDays */
    const patchWeb = patchAfterDays => h.call("PUT", "/api/release-repositories?repository=example-org/web", { patchAfterDays });
    await patchWeb(35);
    await slow.fallback();
    await batch.waitForFunction(() => window.releaseWrites > 0);
    assert.equal(await selected.getAttribute("data-kept"), "1", "a different row changing preserves the selection");
    assert.equal(await batch.evaluate(() => window.releaseWrites), 1);
    await Promise.all([
      batch.waitForResponse(r => new URL(r.url()).pathname === "/api/releases"),
      setVisibility(batch),
    ]);
    await readsFinished(batch);
    assert.equal(await batch.evaluate(() => window.releaseWrites), 1, "identical reads do not rewrite the cache");
  } finally {
    await h.call("PUT", "/api/release-repositories?repository=example-org/web", { patchAfterDays: null });
    await batch.close();
  }
  // A removed schedule uses the server's unfiltered first paint. Local search must retain a failed read.
  await page.goto(origin + "/history?schedule=999999");
  await page.waitForFunction(() => !location.search.includes("schedule="));
  const obsolete = await page.locator("#history .timeline li").count();
  await page.goto(origin + "/history");
  await page.route("**/api/occurrences?*", route => route.fulfill({ status: 502, json: { error: "History interrupted" } }), { times: 1 });
  await page.locator(".page-head .waiting").click();
  await page.locator("#history .error").waitFor();
  await page.locator("#history-filter-button").click();
  await page.locator("#history-q").fill("nightly");
  assert.deepEqual([obsolete > 0, await page.locator("#history .error").count()], [true, 1], "history never leaves a non-pending filter on skeletons");
  await page.keyboard.press("Escape");
  // Wait for the page load promise itself so a late network response cannot mask a redraw.
  for (const [path, selector] of /** @type {const} */ ([["/", "#schedule-list li a"], ["/tokens", "#token-list li a"], ["/history", "#history .timeline li"]])) {
    await page.goto(origin + path);
    await page.locator(selector).first().waitFor();
    const retained = await retainedAfterRefresh(selector);
    assert.deepEqual(retained, [true, true], path + " preserves unchanged rows and filter choices");
  }
  // Renaming a token must preserve the owner's repository grant.
  {
    const { id } = await h.issueToken({ name: "Mobile owner", permissions: { flagOwner: true }, repositories: ["example-org/mobile"] });
    await page.goto(origin + "/tokens?token=" + id);
    await page.getByRole("button", { name: "Edit", exact: true }).click();
    await page.locator("#f-name").fill("Build owner");
    const saved = page.waitForResponse(r => r.request().method() === "PUT" && new URL(r.url()).pathname === "/api/tokens/" + id);
    await page.locator("#editor-submit").click();
    const { token } = await (await saved).json();
    assert.equal(token.permissions.flagOwner, true, "renaming a token preserves owner authority");
    await h.call("DELETE", "/api/tokens/" + id);
  }
  // The count stays exact even when the comparison is too large to list.
  {
    const repository = "acme-labs/docs";
    await h.call("POST", "/api/release-repositories", { repository });
    await page.goto(origin + "/releases?repository=" + repository);
    const block = page.locator("#d-commits");
    await block.getByText("Unreleased · 251", { exact: true }).waitFor();
    const compare = block.getByRole("link", { name: "Compare on GitHub" });
    assert.equal(await compare.getAttribute("href"), (await h.call("GET", "/api/releases?repository=" + repository)).body.compareUrl);
    assert.doesNotMatch(await block.innerText(), /Nothing since/);
    assert.match(await block.innerText(), /too many commits/i);
    await h.call("DELETE", "/api/release-repositories?repository=" + repository);
  }
  // Changing detail inside a current list should never fetch that list again.
  await page.setViewportSize({ width: 382, height: 580 });
  await Promise.all([page.waitForResponse(r => new URL(r.url()).pathname === "/api/runs"), page.goto(origin + "/runs?repository=example-org/api")]);
  const row = page.locator("#run-list a", { hasText: "CI on main" }).first();
  const runPath = "/api/runs/" + new URL(required(await row.getAttribute("href")), origin).searchParams.get("run");
  const runReads = /** @type {string[]} */ ([]);
  /** @param {import("playwright-core").Request} r */
  const record = r => {
    const path = new URL(r.url()).pathname;
    if (path.startsWith("/api/runs")) runReads.push(path);
  };
  page.on("request", record);
  await row.click();
  await page.locator("#detail .job").first().waitFor();
  await page.getByRole("button", { name: "Back to runs", exact: true }).click();
  await row.waitFor();
  page.off("request", record);
  assert.deepEqual(runReads, [runPath], "only the selected run is requested on the round trip");
}

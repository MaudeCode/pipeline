import assert from "node:assert/strict";
import { box, installPausedClock, required, setVisibility, waitForEvents } from "./browser-helpers.mjs";
import { readsFinished, trackReads } from "./browser-reads.mjs";
import { deliver } from "./harness";

/** @param {import("./browser-helpers.mjs").Demo} demo */
export async function checkRunsWebhook({ engine, origin, browser, context, page, h, webhookSecret }) {
  // A transient lookup failure preserves the last successful detail and its expanded log.
  await page.goto(origin + "/runs?repository=example-org/api");
  await page.locator("#run-list a", { hasText: "CI on main" }).first().click();
  await page.locator("#detail .job").first().getByRole("button", { name: "Show log" }).click();
  const log = page.locator("#detail pre.log");
  await log.waitFor();
  await log.evaluate(node => node.dataset.kept = "1");
  const beforeWarning = (await box(log)).y;
  const selectedId = Number(new URL(page.url()).searchParams.get("run"));
  required(h.fake.runs.find(run => run.id === selectedId)).reads = [h.fake.runUnavailable()];
  await setVisibility(page);
  await page.getByText(/Run temporarily unavailable/).first().waitFor();
  assert.equal((await box(log)).y, beforeWarning, "a read warning must not move an expanded log");
  assert.equal(await page.locator('#detail pre.log[data-kept="1"]').count(), 1, "a temporary failure keeps the log");
  await page.getByRole("button", { name: "Retry run details" }).click();
  await page.getByRole("button", { name: "Retry run details" }).waitFor({ state: "detached" });
  assert.equal(await log.getAttribute("data-kept"), "1");
  assert.equal(await page.locator("#status").textContent(), "", "retry clears its own warning");

  // Keyed Runs list/detail: sibling log toggles and detail polls keep open logs (with scrollTop),
  // [data-rail-tool="github"], and unchanged #run-list rows intact without detaching them.
  {
    const buildLog = page.locator("#detail .job", { hasText: "build" }).locator("pre.log");
    const githubTool = page.locator('#detail [data-rail-tool="github"]');
    await githubTool.evaluate(node => node.dataset.kept = "1");
    const scrolled = await buildLog.evaluate(node => {
      node.scrollTop = 120;
      return node.scrollTop;
    });
    assert(scrolled > 0, "expected a scrollable build log");
    const lintJob = page.locator("#detail .job", { hasText: "lint" });
    await lintJob.getByRole("button", { name: "Show log" }).click();
    await lintJob.locator("pre.log").waitFor();
    assert.equal(await buildLog.evaluate(node => node.dataset.kept), "1", "toggling a sibling log keeps the open log node");
    assert.equal(await buildLog.evaluate(node => node.scrollTop), scrolled, "toggling a sibling log preserves open log scrollTop");
    assert.equal(await githubTool.getAttribute("data-kept"), "1", "toggling a log preserves [data-rail-tool=github]");

    // Mark an unchanged non-selected row in #run-list, then mutate the selected run's job state and refresh.
    const unchangedRow = page.locator("#run-list li").nth(1);
    await unchangedRow.evaluate(node => node.dataset.kept = "1");
    const selectedRun = required(h.fake.runs.find(run => run.id === selectedId));
    selectedRun.jobsTrail = true;
    try {
      const refreshedDetail = page.waitForResponse(r => new URL(r.url()).pathname === "/api/runs/" + selectedId);
      await setVisibility(page);
      await refreshedDetail;
      await page.locator("#detail .job", { hasText: "build" }).locator("summary .badge", { hasText: "In progress" }).waitFor();
      assert.equal(await buildLog.evaluate(node => node.dataset.kept), "1", "a detail poll keeps the open log node");
      assert.equal(await buildLog.evaluate(node => node.scrollTop), scrolled, "a detail poll preserves open log scrollTop");
      assert.equal(await githubTool.getAttribute("data-kept"), "1", "a detail poll preserves [data-rail-tool=github]");
      assert.equal(await page.locator('#run-list li[data-kept="1"]').count(), 1, "unchanged #run-list rows survive list refresh");
    } finally {
      selectedRun.jobsTrail = false;
    }
    // Changing selection to a third row (or back) leaves unchanged rows mounted.
    const thirdRow = page.locator("#run-list li").nth(2);
    if (await thirdRow.count()) {
      await thirdRow.evaluate(node => node.dataset.keptThird = "1");
      await unchangedRow.locator("a").click();
      assert.equal(await page.locator('#run-list li[data-kept-third="1"]').count(), 1, "changing selection keeps unchanged #run-list rows mounted");
    }
  }
  // Signed events identify what needs a refresh, even on the aggregate list: a job's its run's detail, a run's the list too.
  const runsTab = await context.newPage();
  try {
    await trackReads(runsTab);
    const repository = "example-org/web";
    const [selected, other] = h.fake.runs.filter(r => r.repository === repository);
    assert(selected && other);
    const connected = waitForEvents(runsTab);
    await runsTab.goto(origin + "/runs?run=" + selected.id);
    await connected;
    await runsTab.locator("#detail .job").first().waitFor();
    await readsFinished(runsTab);
    const reads = /** @type {string[]} */ ([]);
    runsTab.on("request", req => {
      const path = new URL(req.url()).pathname;
      if (path.startsWith("/api/runs")) reads.push(path);
    });
    /** @param {typeof h.fake.runs[number]} run @param {"workflow_run"|"workflow_job"} event */
    const hint = async (run, event = "workflow_run") => deliver(h, await webhookSecret(), event, h.fake.webhookPayload(event, run));
    const listed = runsTab.waitForResponse(r => new URL(r.url()).pathname === "/api/runs");
    await hint(other);
    await listed;
    assert.deepEqual(reads, ["/api/runs"], "a different run needs only the list");
    const detail = runsTab.waitForResponse(r => new URL(r.url()).pathname === "/api/runs/" + selected.id);
    await hint(selected, "workflow_job");
    await detail;
    assert.deepEqual(reads, ["/api/runs", "/api/runs/" + selected.id], "a job of the open run needs only its detail");
    // The old detail can still be in flight when a newer list chooses another run.
    const index = h.fake.runs.indexOf(selected);
    assert.ok(index >= 0);
    h.fake.runs.splice(index, 1);
    try {
      const updated = runsTab.waitForResponse(r => new URL(r.url()).pathname === "/api/runs");
      await hint(selected);
      await updated;
      await runsTab.waitForFunction(old => {
        const id = new URL(location.href).searchParams.get("run");
        return id && id !== old;
      }, String(selected.id));
      const replacement = new URL(runsTab.url()).searchParams.get("run");
      await readsFinished(runsTab);
      assert.equal(reads.filter(path => path === "/api/runs/" + replacement).length, 1,
        "the replacement detail loads once without waiting for a poll");
      await runsTab.locator("#detail .job").first().waitFor();
    } finally {
      h.fake.runs.splice(index, 0, selected);
      await hint(selected);
    }
    // An open Releases page reads a release again for its own runs, and nothing for a job.
    const release = h.fake.runs.find(r => r.repository === repository && r.workflow === "release.yml");
    assert(release);
    const streaming = waitForEvents(runsTab);
    await runsTab.goto(origin + "/releases?repository=" + repository);
    await streaming;
    await runsTab.locator("#d-runs a").first().waitFor();
    // Opened after the page's own stream, so what this one hears the page has heard.
    const heard = await runsTab.evaluateHandle(() => new Promise(open => {
      const stream = new EventSource("/api/events?scoped=1");
      const job = new Promise(done => stream.addEventListener("change", e => JSON.parse(e.data).changes.some((/** @type {{resource: string}} */ c) => c.resource === "run") && (stream.close(), done(undefined))));
      stream.addEventListener("sync", () => open({ job }));
    }));
    const asked = /** @type {string[]} */ ([]);
    runsTab.on("request", req => {
      const url = new URL(req.url());
      if (url.pathname.startsWith("/api/")) asked.push(url.pathname + url.search);
    });
    await hint(release, "workflow_job");
    await heard.evaluate(({ job }) => job);
    const followed = runsTab.waitForResponse(r => new URL(r.url()).pathname === "/api/releases");
    await hint(release);
    await followed;
    assert.deepEqual(asked, ["/api/releases?repository=" + encodeURIComponent(repository)], "a job reads no release, its run reads one");
    // A push is on the open page from its delivery alone.
    const message = `chore: pushed for ${engine}`;
    h.fake.commit(repository, message);
    await deliver(h, await webhookSecret(), "push", h.fake.refPayload("push", repository, "branch", "main"));
    await runsTab.locator("#d-commits li", { hasText: message }).waitFor();
    assert.equal(asked.length, 2, "a push reads the release once");
  } finally {
    await runsTab.close();
  }
  // An installed repository with no active runs must discover a new one even without a webhook.
  const idle = await browser.newPage({ storageState: await context.storageState(), viewport: { width: 382, height: 580 } });
  try {
    const repository = "acme-labs/docs";
    await installPausedClock(idle, Date.now(), 5_000);
    await idle.route("**/api/events*", () => {});
    await idle.addInitScript(() => {
      window.listReads = 0;
      window.fetch = new Proxy(window.fetch, {
        apply(target, receiver, args) {
          if (String(args[0]).startsWith("/api/runs?")) window.listReads++;
          return Reflect.apply(target, receiver, args);
        },
      });
    });
    await idle.goto(origin + "/runs?repository=" + repository);
    await idle.locator("#runs-empty").waitFor();
    const run = h.fake.addRun({ repository, workflow: "ci.yml", event: "push", ref: "main", status: "in_progress", conclusion: null, createdAt: Date.now() });
    // Only the page's clock jumps ahead, so the server is told to read what its saved answer would still stand for.
    const reread = () => h.call("GET", "/api/runs?fresh=1&repository=" + repository);
    await reread();
    try {
      await idle.clock.fastForward(60_000);
      assert.equal(await idle.getByRole("button", { name: "Retry live updates" }).count(), 1, "pending stream offers one retry");
      assert.equal(await idle.evaluate(() => window.listReads), 2, "one idle discovery read");
      await idle.locator(`#run-list a[href*="run=${run.id}"]`).waitFor();
      await idle.clock.fastForward(10_000);
      assert.equal(await idle.evaluate(() => window.listReads), 3, "active following resumes");
      await setVisibility(idle, false);
      await idle.clock.fastForward(300_000);
      assert.equal(await idle.evaluate(() => window.listReads), 3, "no hidden follow-up");
      assert.equal(await idle.locator("#live-status").isVisible(), false);
    } finally {
      h.fake.runs.splice(h.fake.runs.indexOf(run), 1);
      await reread();
    }
  } finally {
    await idle.close();
  }
}

import assert from "node:assert/strict";
import { required, waitForEvents } from "./browser-helpers.mjs";
import { readsFinished, trackReads } from "./browser-reads.mjs";

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Verify re-running and cancelling workflow runs across Runs (all repositories + detail toolbar + context menu),
 * History (linked dispatches reading the live run first), agent live updates, refusals, and the Tokens permission UI.
 * @param {import("./browser-helpers.mjs").Demo} demo
 */
export async function checkRunActions({ engine, origin, context, page, h }) {
  await page.setViewportSize({ width: 1440, height: 900 });
  await trackReads(page);

  const menu = page.locator('[role="menu"]:popover-open');
  const confirmDialog = page.locator("dialog.confirm[open]");
  const menuLabels = async () =>
    (await menu.locator('[role="menuitem"]').allTextContents()).map((t) => t.trim());
  const toolbarLabels = () =>
    page.locator("#detail .detail-bar .toolbar > *").evaluateAll((els) =>
      els.map((el) => el.getAttribute("aria-label") || el.getAttribute("title") || ""),
    );

  // Seed a completed run older than 30 days on example-org/api to verify no re-run action is offered.
  const ancientRun = h.fake.addRun({
    repository: "example-org/api",
    workflow: "ci.yml",
    event: "push",
    ref: "main",
    status: "completed",
    conclusion: "failure",
    createdAt: Date.now() - 31 * DAY_MS,
  });

  // --- 1. Runs page across all repositories: toolbar buttons, context menus, confirmation, re-run, cancel, refusal ---
  await page.goto(origin + "/runs");
  await page.locator("#run-list a.run-row").first().waitFor();
  await readsFinished(page);

  // 1a. Failed run (example-org/api CI failure): both toolbar and menu offer Re-run failed jobs + Re-run all jobs.
  const failedCi = required(h.fake.runs.find((r) => r.repository === "example-org/api" && r.workflow === "ci.yml" && r.conclusion === "failure" && r.id !== ancientRun.id));
  const failedView = (await h.call("GET", `/api/runs/${failedCi.id}?repository=example-org/api`)).body.run;
  const failedRow = page.locator(`#run-list a.run-row[href*="run=${failedCi.id}"]`);
  await failedRow.click();
  await page.locator("#detail .detail-title h2", { hasText: "CI" }).waitFor();
  await readsFinished(page);

  assert.deepEqual(
    await toolbarLabels(),
    ["Re-run failed jobs", "Re-run all jobs", "Open on GitHub"],
    `${engine}: failed run detail toolbar offers Re-run failed jobs, Re-run all jobs, and Open on GitHub`,
  );

  // Confirmation names workflow, repository, branch and commit; closing sends nothing.
  await page.locator('#detail .detail-bar .toolbar button[aria-label="Re-run failed jobs"]').click();
  await confirmDialog.waitFor();
  const rerunText = (await confirmDialog.textContent()) ?? "";
  assert(rerunText.includes("CI"), `${engine}: re-run dialog names workflow`);
  assert(rerunText.includes("example-org/api"), `${engine}: re-run dialog names repository`);
  assert(rerunText.includes("main"), `${engine}: re-run dialog names branch`);
  assert(rerunText.includes(failedView.sha), `${engine}: re-run dialog names commit SHA`);
  assert(rerunText.includes("It runs the same commit again, not the newest one."), `${engine}: re-run dialog carries warning`);
  await confirmDialog.getByRole("button", { name: "Cancel", exact: true }).click();
  await confirmDialog.waitFor({ state: "hidden" });
  assert.equal(h.fake.runActionRequests.length, 0, `${engine}: closing re-run confirmation sends nothing`);

  // Confirming Re-run failed jobs updates detail (attempt 2, queued/in_progress, Cancel run) and list across all repos without reload.
  await page.locator('#detail .detail-bar .toolbar button[aria-label="Re-run failed jobs"]').click();
  await confirmDialog.waitFor();
  await confirmDialog.getByRole("button", { name: "Re-run failed jobs", exact: true }).click();
  await confirmDialog.waitFor({ state: "hidden" });
  await page.locator("#detail .facts", { hasText: "Attempt" }).waitFor();
  await failedRow.locator(".dot.tone-pending").waitFor();
  await readsFinished(page);
  assert.deepEqual(h.fake.runActionRequests.at(-1), { repository: "example-org/api", runId: failedCi.id, action: "rerun-failed-jobs" });
  assert(((await page.locator("#detail .facts").textContent()) ?? "").includes("2"), `${engine}: detail shows Attempt 2 after re-run`);
  assert.deepEqual(
    await toolbarLabels(),
    ["Open on GitHub", "Cancel run"],
    `${engine}: re-run switches detail toolbar to Open on GitHub and Cancel run`,
  );
  assert.equal(
    await page.locator('#detail .detail-bar .toolbar button[aria-label="Cancel run"]').evaluate((el) => el.classList.contains("danger")),
    true,
    `${engine}: Cancel run toolbar button is marked danger`,
  );
  // List row across all repositories reflects the active run (spinning dot / active duration) without a reload.
  assert.equal(await failedRow.locator(".dot.tone-pending").count(), 1, `${engine}: all-repos run list shows re-run as pending without reload`);

  // 1b. Cancel run from the context menu (red and last): confirm dialog names facts and warning; confirming cancels without reload.
  await failedRow.click({ button: "right" });
  await menu.waitFor();
  const activeLabels = await menuLabels();
  assert.equal(activeLabels.at(-1), "Cancel run", `${engine}: Cancel run is last in the context menu`);
  assert.equal(
    await menu.getByRole("menuitem", { name: "Cancel run", exact: true }).evaluate((el) => el.classList.contains("danger")),
    true,
    `${engine}: Cancel run menu item is marked danger`,
  );
  await menu.getByRole("menuitem", { name: "Cancel run", exact: true }).click();
  await menu.waitFor({ state: "hidden" });
  await confirmDialog.waitFor();
  const cancelText = (await confirmDialog.textContent()) ?? "";
  assert(cancelText.includes("Steps that already ran are not undone."), `${engine}: cancel dialog carries warning`);
  assert(cancelText.includes(failedView.sha), `${engine}: cancel dialog names commit SHA`);
  assert.equal(
    await confirmDialog.getByRole("button", { name: "Cancel run", exact: true }).evaluate((el) => el.classList.contains("danger-fill")),
    true,
    `${engine}: cancel confirmation submit button uses danger-fill`,
  );
  await confirmDialog.getByRole("button", { name: "Cancel run", exact: true }).click();
  await confirmDialog.waitFor({ state: "hidden" });
  await page.locator("#detail .detail-title .badge", { hasText: "Cancelled" }).waitFor();
  await failedRow.locator(".dot.tone-error").waitFor();
  await readsFinished(page);
  assert.equal(await failedRow.locator(".dot.tone-error").count(), 1, `${engine}: all-repos run list updates to cancelled without reload`);

  // 1c. Stale run (>30 days old) offers neither re-run nor cancel in toolbar or context menu.
  await page.goto(`${origin}/runs?repository=example-org/api&run=${ancientRun.id}`);
  await page.locator("#detail .detail-title h2", { hasText: "CI" }).waitFor();
  await readsFinished(page);
  assert.deepEqual(
    await toolbarLabels(),
    ["Open on GitHub"],
    `${engine}: run older than 30 days offers no re-run or cancel in toolbar`,
  );
  await page.locator("#detail .detail-title h2").click({ button: "right" });
  await menu.waitFor();
  const ancientLabels = await menuLabels();
  assert(!ancientLabels.includes("Re-run all jobs") && !ancientLabels.includes("Re-run failed jobs") && !ancientLabels.includes("Cancel run"), `${engine}: run older than 30 days omits rerun and cancel from menu`);
  await page.keyboard.press("Escape");
  await menu.waitFor({ state: "hidden" });

  // 1d. Refusal on a run that just finished on GitHub shows GitHub's own reason and reads the run again.
  const webRunning = required(h.fake.runs.find((r) => r.repository === "example-org/web" && r.status === "in_progress"));
  await page.goto(`${origin}/runs?repository=example-org/web&run=${webRunning.id}`);
  await page.locator('#detail .detail-bar .toolbar button[aria-label="Cancel run"]').waitFor();
  await readsFinished(page);
  // Complete the run on GitHub before the operator confirms Cancel run.
  h.fake.completeRun(webRunning.id, "success");
  await page.locator('#detail .detail-bar .toolbar button[aria-label="Cancel run"]').click();
  await confirmDialog.waitFor();
  await confirmDialog.getByRole("button", { name: "Cancel run", exact: true }).click();
  await confirmDialog.waitFor({ state: "hidden" });
  await page.locator("#status:popover-open", { hasText: "Cannot cancel a workflow run that is completed." }).waitFor();
  // The page re-read the run so it now shows Success instead of In progress.
  await page.locator("#detail .detail-title .badge", { hasText: "Success" }).waitFor();
  await readsFinished(page);

  // 1e. Agent re-run updates an open Runs (all repositories) page live via SSE without reload.
  const sitePr = required(h.fake.runs.find((r) => r.repository === "acme-labs/site" && r.event === "pull_request"));
  const live = await context.newPage();
  try {
    await live.setViewportSize({ width: 1440, height: 900 });
    await trackReads(live);
    const connected = waitForEvents(live);
    await live.goto(origin + "/runs");
    await connected;
    const siteRow = live.locator(`#run-list a.run-row[href*="run=${sitePr.id}"]`);
    await siteRow.click();
    await live.locator("#detail .detail-title h2", { hasText: "CI" }).waitFor();
    await readsFinished(live);
    const { headers: agentHeaders } = await h.issueToken({ name: "ci-bot", permissions: { manageRuns: true }, repositories: ["acme-labs/site"] });
    const agentRes = await h.call("POST", `/api/runs/${sitePr.id}/rerun`, { repository: "acme-labs/site" }, agentHeaders);
    assert.equal(agentRes.status, 202, `${engine}: agent token with manageRuns can re-run`);
    await live.locator("#detail .facts", { hasText: "Attempt" }).waitFor();
    await siteRow.locator(".dot.tone-pending").waitFor();
    await readsFinished(live);
    assert.equal(await siteRow.locator(".dot.tone-pending").count(), 1, `${engine}: agent re-run updates all-repos list live`);
  } finally {
    await live.close();
  }

  // --- 2. History: linked failed dispatch reads live run first (showing commit SHA) and reopens on confirm ---
  await page.goto(origin + "/history");
  const failedHistoryRow = page.locator("#history .timeline li", { hasText: "API nightly" }).filter({ hasText: "Failure" }).first();
  await failedHistoryRow.waitFor();
  await failedHistoryRow.locator(".t").click({ button: "right" });
  await menu.waitFor();
  const historyLabels = await menuLabels();
  assert(historyLabels.includes("Re-run failed jobs") && historyLabels.includes("Re-run all jobs"), `${engine}: failed History dispatch offers Re-run failed jobs and Re-run all jobs`);
  const runRead = page.waitForResponse((r) => /\/api\/runs\/\d+/.test(new URL(r.url()).pathname) && r.request().method() === "GET");
  await menu.getByRole("menuitem", { name: "Re-run failed jobs", exact: true }).click();
  await menu.waitFor({ state: "hidden" });
  const liveRunRes = await runRead;
  const liveRun = (await liveRunRes.json()).run;
  await confirmDialog.waitFor();
  const historyConfirmText = (await confirmDialog.textContent()) ?? "";
  assert(historyConfirmText.includes(liveRun.sha), `${engine}: History re-run dialog shows the live run's commit SHA`);
  await confirmDialog.getByRole("button", { name: "Re-run failed jobs", exact: true }).click();
  await confirmDialog.waitFor({ state: "hidden" });
  await page.locator(`#history .timeline li a[href*="run=${liveRun.id}"]`, { hasText: "Queued" }).waitFor();

  // --- 3. Tokens page: grants manageRuns, shows release/deployment scope note, displays it in Access ---
  await page.goto(origin + "/tokens");
  await page.locator("#new-token").click();
  const editor = page.locator("dialog#editor[open]");
  await editor.waitFor();
  assert(
    ((await editor.textContent()) ?? "").includes("release and deployment runs included"),
    `${engine}: Tokens editor explains manageRuns covers release and deployment runs`,
  );
  await editor.locator("#f-name").fill("ops-rerun-bot");
  await editor.locator('input[name="manageRuns"]').check();
  await editor.getByRole("button", { name: "Save token", exact: true }).click();
  await editor.waitFor({ state: "hidden" });
  const secretDialog = page.locator("dialog#secret[open]");
  await secretDialog.waitFor();
  await page.keyboard.press("Escape");
  await secretDialog.waitFor({ state: "hidden" });
  await page.locator("#detail", { hasText: "Re-run and cancel workflow runs" }).waitFor();
}

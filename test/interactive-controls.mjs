import assert from "node:assert/strict";
import { holdRoute, required } from "./browser-helpers.mjs";
import { readsFinished, trackReads } from "./browser-reads.mjs";

/** Verify every visible `section.block` in `scope` links `aria-labelledby` to its own `<h3>` with unique IDs.
 * @param {import("playwright-core").Page} page @param {string} scope @param {string} label */
async function assertBlocksLabelled(page, scope, label) {
  const result = await page.evaluate((selector) => {
    const sections = [...document.querySelectorAll(`${selector} section.block`)].filter((el) => el.checkVisibility());
    const ids = [];
    const problems = [];
    for (const section of sections) {
      const ref = section.getAttribute("aria-labelledby");
      if (!ref) {
        problems.push(`missing aria-labelledby on section (${section.id || section.querySelector("h3")?.textContent || "unnamed"})`);
        continue;
      }
      const heading = document.getElementById(ref);
      if (!heading || heading.tagName !== "H3" || !section.contains(heading)) {
        problems.push(`aria-labelledby="${ref}" does not point to an <h3> inside its section`);
        continue;
      }
      ids.push(ref);
    }
    return { count: sections.length, unique: new Set(ids).size === ids.length, problems };
  }, scope);
  assert(result.count > 0, `${label}: expected at least one visible section.block`);
  assert.deepEqual(result.problems, [], `${label}: every visible section.block must link aria-labelledby to its <h3>`);
  assert(result.unique, `${label}: section.block heading IDs must be unique`);
}

/** Verify nested-control isolation in `<details>` (Runs jobs and repositoryPicker), valid `.versions` Custom radio
 * keyboard/pointer behavior, and table/landmark ARIA across Tokens, History, Runs, and Releases.
 * @param {import("./browser-helpers.mjs").Demo} demo */
export async function checkInteractiveControls({ engine, origin, page, h, atRest }) {
  await page.setViewportSize({ width: 1440, height: 900 });
  await trackReads(page);

  // 1. Runs jobSection: Show log / Hide log sits outside <summary> and keeps <details> open across fetches, failures, and hides.
  await page.goto(origin + "/runs?repository=example-org/api");
  await page.locator("#run-list a", { hasText: "CI on main" }).first().click();
  await page.locator("#detail .job").first().waitFor();
  await readsFinished(page);
  await assertBlocksLabelled(page, "#detail", `${engine} /runs`);

  const buildJob = page.locator("#detail .job", { hasText: "build" });
  const lintJob = page.locator("#detail .job", { hasText: "lint" });
  /** @param {import("playwright-core").Locator} job */
  const jobOpen = (job) => job.evaluate((node) => (node instanceof HTMLDetailsElement ? node : node.querySelector("details"))?.open ?? false);

  assert.equal(await jobOpen(buildJob), true, `${engine}: failed build job starts open`);
  assert.equal(await jobOpen(lintJob), false, `${engine}: passing lint job starts closed`);
  assert.equal(await page.locator("#detail .job summary button").count(), 0, `${engine}: log buttons must not be nested inside <summary>`);

  const logHold = await holdRoute(page, "**/api/jobs/*/log*");
  await buildJob.getByRole("button", { name: "Show log" }).click();
  const logRoute = await logHold.route;
  assert.equal(await jobOpen(buildJob), true, `${engine}: clicking Show log on an open job must not collapse <details> while fetching`);
  await logRoute.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: "Log unavailable" }) });
  await page.locator("#status:popover-open", { hasText: "Log unavailable" }).waitFor();
  assert.equal(await jobOpen(buildJob), true, `${engine}: failed log fetch must leave open job open`);
  await page.locator("#status").click();
  await page.locator("#status:not(:popover-open)").waitFor({ state: "attached" });

  await buildJob.getByRole("button", { name: "Show log" }).click();
  await page.locator("#detail pre.log").waitFor();
  assert.equal(await jobOpen(buildJob), true, `${engine}: build job remains open once log loads`);
  assert.equal(await page.locator("#detail .job summary button").count(), 0, `${engine}: Hide log button must not be nested inside <summary>`);
  await buildJob.getByRole("button", { name: "Hide log" }).click();
  await page.locator("#detail pre.log").waitFor({ state: "detached" });
  assert.equal(await jobOpen(buildJob), true, `${engine}: clicking Hide log must leave job open`);

  // 2. Tokens #scoped-permissions ARIA, block() ARIA, and repositoryPicker org checkbox outside <summary>.
  await page.goto(origin + "/tokens");
  await page.locator("#token-list a").first().waitFor();
  await page.locator("#detail section.block").first().waitFor();
  await assertBlocksLabelled(page, "#detail", `${engine} /tokens`);

  await page.locator("#new-token").click();
  await page.locator("#editor[open]").waitFor();
  await atRest();

  const tableAria = await page.evaluate(() => {
    const table = document.getElementById("scoped-permissions");
    const ref = table?.getAttribute("aria-labelledby") ?? null;
    const legend = ref ? document.getElementById(ref) : null;
    const rowHeaders = [...(table?.querySelectorAll("tbody th") ?? [])];
    return {
      labelledBy: ref,
      legendTag: legend?.tagName ?? null,
      legendText: legend?.textContent?.trim() ?? null,
      rowHeaderCount: rowHeaders.length,
      allRowScoped: rowHeaders.length > 0 && rowHeaders.every((th) => th.getAttribute("scope") === "row"),
    };
  });
  assert.equal(tableAria.legendTag, "LEGEND", `${engine}: #scoped-permissions aria-labelledby must point to its <legend>`);
  assert.equal(tableAria.legendText, "On schedules", `${engine}: #scoped-permissions legend text`);
  assert.equal(tableAria.rowHeaderCount, 6, `${engine}: #scoped-permissions has 6 scoped permission rows`);
  assert.equal(tableAria.allRowScoped, true, `${engine}: every #scoped-permissions tbody <th> must carry scope="row"`);

  await page.locator('input[name="scope"][value="selected"]').check();
  await page.locator('#repository-list input[aria-label^="All repositories in "]').first().waitFor();
  assert.equal(await page.locator("#repository-list summary input").count(), 0, `${engine}: org checkbox must not be nested inside <summary>`);

  const firstOrg = page.locator('#repository-list input[aria-label^="All repositories in "]').first();
  const firstDetails = page.locator("#repository-list details").first();
  assert.equal(await firstDetails.evaluate((d) => d instanceof HTMLDetailsElement && d.open), false, `${engine}: org group starts closed when unselected`);

  await firstOrg.click();
  assert.equal(await firstOrg.isChecked(), true, `${engine}: org checkbox checks`);
  assert.equal(await firstDetails.evaluate((d) => d instanceof HTMLDetailsElement && d.open), false, `${engine}: checking org checkbox must not open <details>`);
  assert.equal(await firstDetails.locator('input[name="repositories"]:not(:checked)').count(), 0, `${engine}: checking org checkbox checks all repositories in that org`);

  await firstOrg.click();
  assert.equal(await firstOrg.isChecked(), false, `${engine}: org checkbox unchecks`);
  assert.equal(await firstDetails.evaluate((d) => d instanceof HTMLDetailsElement && d.open), false, `${engine}: unchecking org checkbox must not open <details>`);
  assert.equal(await firstDetails.locator('input[name="repositories"]:checked').count(), 0, `${engine}: unchecking org checkbox unchecks all repositories in that org`);

  await firstDetails.locator("summary").click();
  assert.equal(await firstDetails.evaluate((d) => d instanceof HTMLDetailsElement && d.open), true, `${engine}: clicking <summary> opens org <details>`);
  await firstOrg.click();
  assert.equal(await firstDetails.evaluate((d) => d instanceof HTMLDetailsElement && d.open), true, `${engine}: checking org checkbox while open must not collapse <details>`);

  await page.locator('#repository-list input[type="search"]').fill("cli");
  assert.equal(await page.locator('#repository-list input[aria-label="All repositories in example-org"]').isVisible(), false, `${engine}: filtering hides non-matching org checkbox`);
  assert.equal(await page.locator('#repository-list input[aria-label="All repositories in acme-labs"]').isVisible(), true, `${engine}: filtering keeps matching org checkbox visible`);
  await page.locator("#editor .dialog-head button").first().click();

  // 3. Releases .versions Custom choice: valid HTML, no keyboard arrow focus trap, pointer click & focus select Custom.
  await page.goto(origin + "/releases?repository=example-org/api");
  await page.locator("#cut-button:not([disabled])").waitFor();
  await readsFinished(page);
  await assertBlocksLabelled(page, "#release", `${engine} /releases`);

  const versionsHtml = await page.evaluate(() => {
    const customInput = document.getElementById("f-tag");
    const labels = [...document.querySelectorAll(".versions label")];
    const customRadio = document.getElementById("f-bump-custom");
    const customLabel = document.querySelector('.versions label[for="f-bump-custom"]');
    return {
      tagInsideLabel: Boolean(customInput?.closest("label")),
      maxInputsPerLabel: Math.max(0, ...labels.map((l) => l.querySelectorAll("input").length)),
      hasCustomRadio: customRadio instanceof HTMLInputElement && customRadio.type === "radio",
      customLabelText: customLabel?.textContent?.trim() ?? null,
    };
  });
  assert.equal(versionsHtml.tagInsideLabel, false, `${engine}: #f-tag must not be nested inside a <label>`);
  assert(versionsHtml.maxInputsPerLabel <= 1, `${engine}: each .versions <label> may wrap at most one <input>`);
  assert.equal(versionsHtml.hasCustomRadio, true, `${engine}: Custom radio uses #f-bump-custom`);
  assert.equal(versionsHtml.customLabelText, "Custom", `${engine}: label[for=f-bump-custom] labels Custom radio`);

  const majorRadio = page.locator('.versions input[name="bump"][value="major"]');
  const customRadio = page.locator('.versions input[name="bump"][value="custom"]');
  await page.locator(".versions label", { hasText: "Major" }).click();
  await majorRadio.focus();
  await page.keyboard.press("ArrowRight");
  assert.equal(await customRadio.isChecked(), true, `${engine}: ArrowRight from Major selects Custom`);
  assert.equal(await page.evaluate(() => document.activeElement?.id), "f-bump-custom", `${engine}: ArrowRight onto Custom must keep focus on the radio instead of trapping in #f-tag`);
  await page.keyboard.press("ArrowLeft");
  assert.equal(await majorRadio.isChecked(), true, `${engine}: ArrowLeft from Custom moves back to Major`);
  assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("value")), "major", `${engine}: ArrowLeft returns focus to Major radio`);

  await page.locator('.versions label[for="f-bump-custom"]').click();
  assert.equal(await customRadio.isChecked(), true, `${engine}: clicking Custom label selects Custom`);
  assert.equal(await page.evaluate(() => document.activeElement?.id), "f-tag", `${engine}: clicking Custom label focuses #f-tag for immediate typing`);
  await page.keyboard.type("v1.5.0-rc.2");
  assert.equal(await page.locator("#cut-button").textContent(), "Cut v1.5.0-rc.2", `${engine}: typing after clicking Custom updates the cut button`);

  await page.locator(".versions label", { hasText: "Patch" }).click();
  await page.locator("#f-tag").focus();
  assert.equal(await customRadio.isChecked(), true, `${engine}: focusing #f-tag selects Custom`);

  // 4. History landmark & .filter-chips role="group".
  await page.goto(origin + "/history");
  await page.locator("#history .timeline li").first().waitFor();
  const historyAria = await page.evaluate(() => {
    const history = document.getElementById("history");
    const chips = document.querySelector(".filter-chips");
    return {
      historyTag: history?.tagName ?? null,
      historyLabelledBy: history?.getAttribute("aria-labelledby") ?? null,
      chipsRole: chips?.getAttribute("role") ?? null,
      chipsLabel: chips?.getAttribute("aria-label") ?? null,
    };
  });
  assert.equal(historyAria.historyTag, "SECTION", `${engine}: #history must be a <section> landmark`);
  assert.equal(historyAria.historyLabelledBy, "history-heading", `${engine}: #history must keep aria-labelledby="history-heading"`);
  assert.equal(historyAria.chipsRole, "group", `${engine}: .filter-chips must carry role="group"`);
  assert.equal(historyAria.chipsLabel, "Active filters", `${engine}: .filter-chips must keep aria-label="Active filters"`);

  // 5. Sidebar nav badge SR text (no aria-label hiding .nav-count) and rail .brand accessible name + h1.
  const navCheck = await page.evaluate(() => {
    const links = [...document.querySelectorAll(".side nav a")];
    const historyLink = document.querySelector('.side nav a[href="/history"]');
    const badge = historyLink?.querySelector(".nav-count");
    const sr = badge?.querySelector(".sr-only");
    return {
      anyAriaLabel: links.some((a) => a.hasAttribute("aria-label")),
      allTitled: links.length > 0 && links.every((a) => Boolean(a.getAttribute("title")?.trim())),
      srText: sr?.textContent ?? null,
      historyText: historyLink?.textContent ?? "",
    };
  });
  assert.equal(navCheck.anyAriaLabel, false, `${engine}: .side nav a must not set redundant aria-label that hides .nav-count`);
  assert.equal(navCheck.allTitled, true, `${engine}: .side nav a must keep title for Duo rail and tooltips`);
  assert.equal(navCheck.srText, " waiting for review", `${engine}: .nav-count must include sr-only review label`);
  assert.match(navCheck.historyText, /History\s+\d+\s+waiting for review/, `${engine}: History nav link text must announce link name and live review count cleanly`);

  await page.setViewportSize({ width: 951, height: 585 });
  await page.goto(origin + "/");
  await page.locator("#schedule-list a").first().waitFor();
  const railBrand = await page.evaluate(() => {
    const brand = document.querySelector(".side .brand");
    const h1 = brand?.querySelector("h1");
    return {
      side: document.documentElement.dataset.side,
      title: brand?.getAttribute("title") ?? null,
      h1Display: h1 ? getComputedStyle(h1).display : null,
    };
  });
  assert.equal(railBrand.side, "rail", `${engine}: 951px viewport renders sidebar as rail`);
  assert.equal(railBrand.title, "Pipeline", `${engine}: .brand carries title="Pipeline"`);
  assert.notEqual(railBrand.h1Display, "none", `${engine}: rail .brand h1 must use sr-only clipping, not display: none`);
  assert.equal(await page.getByRole("link", { name: "Pipeline" }).count(), 1, `${engine}: rail .brand exposes accessible link name "Pipeline"`);
  assert.equal(await page.getByRole("heading", { level: 1, name: "Pipeline" }).count(), 1, `${engine}: rail page retains an accessible <h1>`);
  await page.setViewportSize({ width: 1440, height: 900 });

  // 6. Schedules: no aria-live on #detail, skeleton aria-busy, tooltips, and active vs revoked creator token links.
  const cronHold = await holdRoute(page, (url) => url.pathname === "/api/cron-preview");
  const occHold = await holdRoute(page, (url) => url.pathname === "/api/occurrences");
  await page.goto(origin + "/");
  await page.locator("#detail .block ol.rows").waitFor();
  await Promise.all([cronHold.route, occHold.route]);
  assert.equal(await page.locator("#detail").getAttribute("aria-live"), null, `${engine}: Schedules #detail must not set aria-live`);
  assert.equal(await page.locator("#detail .block ol.rows").getAttribute("aria-busy"), "true", `${engine}: Schedules upcomingList sets aria-busy="true" while loading`);
  assert.equal(await page.locator("#detail ol.timeline").getAttribute("aria-busy"), "true", `${engine}: Schedules timeline sets aria-busy="true" while loading`);
  await Promise.all([cronHold.release(), occHold.release()]);
  await page.locator('#detail .block ol.rows[aria-busy="false"]').waitFor();
  await page.locator('#detail ol.timeline[aria-busy="false"]').waitFor();

  const scheduleTitles = await page.evaluate(() => {
    const row = [...document.querySelectorAll("#schedule-list a")].find((a) => a.textContent?.includes("API nightly"));
    const h2 = document.querySelector("#detail .detail-title h2");
    const sub = document.querySelector("#detail .detail-title .sub");
    return {
      rowTitle: row?.getAttribute("title") ?? "",
      h2Text: h2?.textContent?.trim() ?? "",
      h2Title: h2?.getAttribute("title") ?? "",
      subText: sub?.textContent?.trim() ?? "",
      subTitle: sub?.getAttribute("title") ?? "",
    };
  });
  assert(scheduleTitles.rowTitle.includes("API nightly") && scheduleTitles.rowTitle.includes("example-org/api"), `${engine}: Schedule row title includes full row identity`);
  assert.equal(scheduleTitles.h2Title, scheduleTitles.h2Text, `${engine}: Schedules detailHead h2 sets full text in title`);
  assert.equal(scheduleTitles.subTitle, scheduleTitles.subText, `${engine}: Schedules detailHead .sub sets full text in title`);

  await page.locator("#schedule-list a", { hasText: "Web smoke test" }).click();
  await page.locator("#detail .detail-title h2", { hasText: "Web smoke test" }).waitFor();
  const activeCreatorHref = required(await page.locator('#detail dl.facts div:has(> dt:text-is("Created by")) dd a').getAttribute("href"));
  assert.match(activeCreatorHref, /^\/tokens\?token=\d+$/, `${engine}: Active creator token links directly via /tokens?token=<id>`);
  await page.locator('#detail dl.facts div:has(> dt:text-is("Created by")) dd a').click();
  await page.locator("#detail .detail-title h2", { hasText: "nightly-bot" }).waitFor();
  const tokenTitles = await page.evaluate(() => {
    const row = [...document.querySelectorAll("#token-list a")].find((a) => a.textContent?.includes("nightly-bot"));
    const h2 = document.querySelector("#detail .detail-title h2");
    const sub = document.querySelector("#detail .detail-title .sub");
    return {
      rowTitle: row?.getAttribute("title") ?? "",
      h2Title: h2?.getAttribute("title") ?? "",
      subTitle: sub?.getAttribute("title") ?? "",
    };
  });
  assert(tokenTitles.rowTitle.includes("nightly-bot") && tokenTitles.rowTitle.includes("permission"), `${engine}: Token row title includes full row identity`);
  assert.equal(tokenTitles.h2Title, "nightly-bot", `${engine}: Tokens detailHead h2 sets title`);
  assert(tokenTitles.subTitle.startsWith("Created "), `${engine}: Tokens detailHead .sub sets title`);

  const createdTok = await h.call("POST", "/api/tokens", { name: "ephemeral-creator", permissions: { create: true }, repositories: null, limits: {} });
  const tempSched = await h.call("POST", "/api/schedules", {
    name: "Revoked creator check", repository: "example-org/api", workflow: "nightly.yml", ref: "main", inputs: {}, cron: "0 4 * * *", timezone: "UTC",
  }, { authorization: `Bearer ${createdTok.body.secret}` });
  try {
    await h.call("DELETE", `/api/tokens/${createdTok.body.token.id}`);
    await page.goto(`${origin}/?schedule=${tempSched.body.schedule.id}`);
    await page.locator("#detail .detail-title h2", { hasText: "Revoked creator check" }).waitFor();
    const revokedCreator = await page.locator('#detail dl.facts div:has(> dt:text-is("Created by")) dd').evaluate((dd) => ({
      text: dd.textContent?.trim() ?? "",
      links: dd.querySelectorAll("a").length,
    }));
    assert.equal(revokedCreator.links, 0, `${engine}: Revoked creator token must render plain text without a dead link`);
    assert.equal(revokedCreator.text, "Token ephemeral-creator (revoked)", `${engine}: Revoked creator token text`);
  } finally {
    await h.call("DELETE", `/api/schedules/${tempSched.body.schedule.id}`);
  }

  // 7. Runs: no aria-live on #detail, loading detailHead aria-busy + heading, decorative job dot, tooltips, .sr-only spacing, and Commit link.
  const webRun = required(h.fake.runs.find((r) => r.repository === "example-org/web"));
  await page.evaluate(() => localStorage.removeItem("runs.view"));
  const runsListHold = await holdRoute(page, (url) => url.pathname === "/api/runs" && url.searchParams.get("repository") === "example-org/web");
  const runDetailHold = await holdRoute(page, (url) => url.pathname === `/api/runs/${webRun.id}`);
  await page.goto(`${origin}/runs?repository=example-org/web&run=${webRun.id}`);
  await page.locator("#detail .detail-head").waitFor();
  assert.equal(await page.locator("#detail").getAttribute("aria-live"), null, `${engine}: Runs #detail must not set aria-live`);
  const loadingHead = await page.locator("#detail .detail-head").evaluate((head) => ({
    ariaBusy: head.getAttribute("aria-busy"),
    h2Text: head.querySelector("h2")?.textContent?.trim() ?? "",
  }));
  assert.equal(loadingHead.ariaBusy, "true", `${engine}: Runs loading detailHead sets aria-busy="true"`);
  assert(loadingHead.h2Text.length > 0, `${engine}: Runs loading detailHead h2 has non-empty accessible loading text`);
  await Promise.all([runsListHold.release(), runDetailHold.release()]);
  await page.locator("#detail .job").first().waitFor();
  await readsFinished(page);
  const loadedRun = (await h.call("GET", `/api/runs/${webRun.id}?repository=example-org/web`)).body.run;

  const runsA11y = await page.evaluate(() => {
    const head = document.querySelector("#detail .detail-head");
    const h2 = head?.querySelector("h2");
    const sub = head?.querySelector(".sub");
    const row = document.querySelector("#run-list a");
    const jobSummary = document.querySelector("#detail .job summary");
    const jobDot = jobSummary?.querySelector(".dot");
    const jobStrong = jobSummary?.querySelector("strong");
    const stepRow = document.querySelector("#detail .job .rows li");
    const stepSr = stepRow?.querySelector(".sr-only");
    const stepLabel = stepRow?.querySelector(".label");
    const commitLink = document.querySelector('#detail dl.facts div:has(> dt) dd a[target="_blank"]');
    return {
      headBusy: head?.getAttribute("aria-busy"),
      h2Title: h2?.getAttribute("title") ?? "",
      subTitle: sub?.getAttribute("title") ?? "",
      rowTitle: row?.getAttribute("title") ?? "",
      jobSummarySrCount: jobSummary?.querySelectorAll(".sr-only").length ?? -1,
      jobDotHidden: jobDot?.getAttribute("aria-hidden"),
      jobStrongTitle: jobStrong?.getAttribute("title") ?? "",
      stepSrText: stepSr?.textContent ?? "",
      stepLabelText: stepLabel?.textContent?.trim() ?? "",
      stepLabelTitle: stepLabel?.getAttribute("title") ?? "",
      commitHref: commitLink?.getAttribute("href") ?? "",
      commitRel: commitLink?.getAttribute("rel") ?? "",
    };
  });
  assert.equal(runsA11y.headBusy, "false", `${engine}: Runs detailHead sets aria-busy="false" once loaded`);
  assert(runsA11y.h2Title.length > 0, `${engine}: Runs detailHead h2 sets title`);
  assert(runsA11y.subTitle.includes(" · "), `${engine}: Runs detailHead .sub sets separated full text in title`);
  assert(runsA11y.rowTitle.includes("example-org/web"), `${engine}: runItem title includes workflow and repository`);
  assert.equal(runsA11y.jobSummarySrCount, 0, `${engine}: jobSection decorative dot must not duplicate badge status in .sr-only`);
  assert.equal(runsA11y.jobDotHidden, "true", `${engine}: jobSection decorative dot is aria-hidden`);
  assert(runsA11y.jobStrongTitle.length > 0, `${engine}: jobSection job name sets title`);
  assert(runsA11y.stepSrText.endsWith(" "), `${engine}: toneDot .sr-only includes trailing whitespace separator`);
  assert.equal(runsA11y.stepLabelTitle, runsA11y.stepLabelText, `${engine}: job step .label sets full text in title`);
  assert(runsA11y.commitHref.endsWith(`/example-org/web/commit/${loadedRun.sha}`), `${engine}: Runs Commit fact links to GitHub commit (${runsA11y.commitHref})`);
  assert.equal(runsA11y.commitRel, "noopener noreferrer", `${engine}: Runs Commit link uses externalLink rel`);

  // 8. Releases: #d-hero aria-busy, !tag All runs link, row/commit/header tooltips, markEl spacing, and remove settling.
  await page.evaluate(() => localStorage.removeItem("releases.views"));
  const releaseHold = await holdRoute(page, (url) => url.pathname === "/api/releases" && url.searchParams.get("repository") === "acme-labs/docs");
  await page.goto(origin + "/releases?repository=acme-labs/docs");
  await releaseHold.route;
  assert.equal(await page.locator("#d-hero").getAttribute("aria-busy"), "true", `${engine}: Releases #d-hero sets aria-busy="true" while loading`);
  await releaseHold.release();
  await page.locator('#d-hero[aria-busy="false"]').waitFor();
  await readsFinished(page);

  await page.goto(origin + "/releases?repository=acme-labs/site");
  await page.locator("#d-runs a").first().waitFor();
  await readsFinished(page);

  const releasesCheck = await page.evaluate(() => {
    const siteRow = [...document.querySelectorAll("#release-list a")].find((a) => a.textContent?.includes("site"));
    const mobileName = [...document.querySelectorAll("#release-list a .name")].find((n) => n.textContent?.includes("mobile"));
    const allRuns = document.querySelector('#d-runs a[href="/runs?repository=acme-labs%2Fsite"]');
    const commitLabel = document.querySelector("#d-commits .rows .label");
    const h2 = document.querySelector("#d-head h2");
    const sub = document.querySelector("#d-head .sub");
    return {
      siteRowTitle: siteRow?.getAttribute("title") ?? "",
      mobileMarkSr: mobileName?.querySelector(".mark .sr-only")?.textContent ?? "",
      hasAllRunsWhenUntagged: Boolean(allRuns?.checkVisibility()),
      commitLabelText: commitLabel?.textContent?.trim() ?? "",
      commitLabelTitle: commitLabel?.getAttribute("title") ?? "",
      h2Title: h2?.getAttribute("title") ?? "",
      subTitle: sub?.getAttribute("title") ?? "",
    };
  });
  assert(releasesCheck.siteRowTitle.includes("site") && releasesCheck.siteRowTitle.includes("acme-labs"), `${engine}: Release row title includes repository name and owner`);
  assert(releasesCheck.mobileMarkSr.startsWith(" "), `${engine}: markEl .sr-only includes leading whitespace separator`);
  assert.equal(releasesCheck.hasAllRunsWhenUntagged, true, `${engine}: Releases keeps "All runs" link visible when !tag`);
  assert.equal(releasesCheck.commitLabelTitle, releasesCheck.commitLabelText, `${engine}: Unreleased commit .label sets full text in title`);
  assert.equal(releasesCheck.h2Title, "site", `${engine}: Releases detailHead h2 sets title`);
  assert(releasesCheck.subTitle.includes("acme-labs"), `${engine}: Releases detailHead .sub sets title`);

  // Removing a repository on a wide screen settles immediately onto the next remaining repository.
  await page.getByRole("button", { name: "Remove from Releases" }).click();
  await page.locator("#ask[open]").waitFor();
  await page.locator("#ask-submit", { hasText: "Remove" }).click();
  await page.waitForFunction(() => {
    const repo = new URL(location.href).searchParams.get("repository");
    return Boolean(repo && repo !== "acme-labs/site");
  });
  await readsFinished(page);
  assert.equal(await page.locator("#detail").evaluate((el) => el.classList.contains("idle")), false, `${engine}: Removing a release repository settles wide pane onto the next repository instead of idle`);
  assert.equal(await page.locator("#release").isVisible(), true, `${engine}: Next repository detail is visible after removal`);
}

import { afterEach, expect, test } from "bun:test";
import { flagMenu, flagRepositoryMenu, jobActions, scheduleActions, tokenActions } from "../public/ui/actions.js";
import type { Action } from "../public/ui/elements.js";
import { runMenuGroups } from "../public/ui/list.js";
import type { ActionGroup } from "../public/ui/menu.js";
import { commitMenuActions, releaseRepositoryActions, versionMenuActions } from "../public/ui/release-actions.js";
import { repositoryActions } from "../public/ui/repositories.js";
import { dispatchMenuGroups, reviewActions } from "../public/ui/timeline.js";
import { harness, withGlobals } from "./harness";

// What every menu offers in each state of the demo world. How a menu opens, closes and is drawn is `context-menu` in
// the browser checks, and so are the link actions it puts first.

let h: Awaited<ReturnType<typeof harness>> | undefined;
afterEach(async () => {
  await h?.cleanup();
  h = undefined;
});

/** The views a demo server's pages draw. */
async function demo() {
  const demo = h = await harness({ demo: true });
  const get = async (path: string) => (await demo.call("GET", path)).body;
  return {
    get,
    release: (repository: string) => get(`/api/releases?${new URLSearchParams({ repository, fresh: "1" })}`),
    runs: async (repository: string) => (await get(`/api/runs?${new URLSearchParams({ repository })}`)).runs as any[],
  };
}

const actions = (groups: ActionGroup[]) => groups.flat().filter((a): a is Action => Boolean(a));
/** An action as a line: its label, how it stands, and where it leads. */
const line = ({ label, danger, disabled, active, href }: Action) =>
  [label, danger && "(red)", disabled && "(off)", active && "(on)", href && `→ ${href}`].filter(Boolean).join(" ");
/** The groups a person sees. */
const menu = (groups: ActionGroup[]) => groups.map((g) => actions([g]).map(line)).filter((g) => g.length);

/** Handlers that note their name, and what running every action of a menu called. */
function recorded<K extends string>(...names: K[]) {
  const called: string[] = [];
  const on = Object.fromEntries(names.map((name) => [name, () => void called.push(name)])) as Record<K, () => void>;
  return { on, called };
}
async function runAll(groups: ActionGroup[]) {
  for (const action of actions(groups)) await action.run?.();
}

/** What each of a menu's Copy actions puts on the clipboard, with just enough of a page for the notice each shows. */
async function copies(groups: ActionGroup[]) {
  const written: Record<string, string> = {};
  let label = "";
  const node = () => ({ setAttribute() {}, addEventListener() {}, matches: () => false, showPopover() {} });
  await withGlobals({
    navigator: { clipboard: { writeText: async (text: string) => void (written[label] = text) } },
    document: { createElement: node, querySelectorAll: () => [], body: { append() {} } },
    MutationObserver: class { observe() {} disconnect() {} },
    setTimeout: () => 0,
  }, async () => {
    for (const action of actions(groups)) {
      if (!action.label.startsWith("Copy")) continue;
      label = action.label;
      await action.run?.();
    }
  });
  return written;
}

test("a repository's name offers its runs, a schedule, GitHub and its name", async () => {
  const groups = [repositoryActions("example-org/api")];
  expect(menu(groups)).toEqual([[
    "Runs in this repository → /runs?repository=example-org%2Fapi",
    "New schedule in this repository… → /?new&repository=example-org%2Fapi",
    "Open on GitHub → https://github.com/example-org/api",
    "Copy name",
  ]]);
  expect(await copies(groups)).toEqual({ "Copy name": "example-org/api" });
});

test("a schedule offers Pause or Resume by its state, and every action calls its own handler", async () => {
  const { get } = await demo();
  const { schedules } = await get("/api/schedules");
  const names = ["trigger", "toggle", "edit", "duplicate", "copyCron", "remove"] as const;
  const { on, called } = recorded(...names);
  const active = scheduleActions(schedules.find((s: any) => s.name === "API nightly"), on);
  expect(active.bar.map(line)).toEqual(["Run now", "Pause", "Edit", "Delete (red)"]);
  expect(menu(active.menu)).toEqual([
    ["Run now", "Pause", "Edit…", "Duplicate…"],
    ["History of this schedule → /history?schedule=1", "Runs in this repository → /runs?repository=example-org%2Fapi"],
    ["Copy cron expression"],
    ["Delete… (red)"],
  ]);
  const paused = scheduleActions(schedules.find((s: any) => s.name === "Site link check"), on);
  expect(paused.bar.map(line)).toEqual(["Run now", "Resume", "Edit", "Delete (red)"]);
  expect(menu(paused.menu)[0]).toEqual(["Run now", "Resume", "Edit…", "Duplicate…"]);
  await runAll(active.menu);
  expect(called.splice(0)).toEqual([...names]);
  await runAll([active.bar]);
  expect(called).toEqual(["trigger", "toggle", "edit", "remove"]);
});

test("a token offers its four actions, each calling its own handler", async () => {
  const names = ["edit", "copyName", "regenerate", "revoke"] as const;
  const { on, called } = recorded(...names);
  const token = tokenActions(on);
  expect(token.bar.map(line)).toEqual(["Edit", "Regenerate", "Revoke (red)"]);
  expect(menu(token.menu)).toEqual([["Edit…"], ["Copy name"], ["Regenerate… (red)", "Revoke… (red)"]]);
  await runAll(token.menu);
  expect(called.splice(0)).toEqual([...names]);
  await runAll([token.bar]);
  expect(called).toEqual(["edit", "regenerate", "revoke"]);
});

test("a job offers its log once it has finished, and GitHub when there is a link", async () => {
  const { get, runs } = await demo();
  const job = async (repository: string, pick: (run: any) => boolean) =>
    (await get(`/api/runs/${(await runs(repository)).find(pick).id}?repository=${repository}`)).jobs[0];
  const finished = await job("example-org/api", (r) => r.badge.label === "Failure");
  const running = await job("example-org/web", (r) => r.active);
  const names = ["showLog", "hideLog", "copyLog"] as const;
  const { on, called } = recorded(...names);
  const github = `Open job on GitHub → ${finished.htmlUrl}`;
  const closed = jobActions(finished, false, on);
  expect(menu(closed.menu)).toEqual([["Show log"], [github]]);
  const open = jobActions(finished, true, on);
  expect(menu(open.menu)).toEqual([["Hide log (on)", "Copy log"], [github]]);
  expect(menu(jobActions(running, false, on).menu)).toEqual([[`Open job on GitHub → ${running.htmlUrl}`]]);
  expect(jobActions(running, false, on).log).toBeNull();
  expect(menu(jobActions({ ...finished, htmlUrl: null }, false, on).menu)).toEqual([["Show log"]]);
  expect(menu(jobActions({ ...running, htmlUrl: null }, false, on).menu)).toEqual([]);
  await runAll([...closed.menu, ...open.menu]);
  expect(called).toEqual([...names]);
});

test("a run offers what GitHub allows of it, names its ref, and schedules only a workflow file", async () => {
  const { get, runs } = await demo();
  const all = [...await runs("example-org/api"), ...await runs("example-org/web"), ...await runs("acme-labs/site")];
  const run = (repository: string, pick: (r: any) => boolean) => all.find((r) => r.repository === repository && pick(r));
  /** The menu without the two lines every run has, which the first case below checks. */
  const offers = (r: any, here?: () => ActionGroup) => menu(runMenuGroups(r, here)).map((g) => g.filter((l) => !/^(Open on GitHub|Copy commit)/.test(l)));

  const failed = run("example-org/api", (r) => r.workflowPath.endsWith("/ci.yml"));
  expect(menu(runMenuGroups(failed))).toEqual([
    ["Re-run failed jobs", "Re-run all jobs"],
    [`Open on GitHub → ${failed.htmlUrl}`, "Copy commit SHA", "Copy branch or tag"],
    ["Schedule this workflow… → /?new&repository=example-org%2Fapi&workflow=ci.yml&ref=main", "Runs in this repository → /runs?repository=example-org%2Fapi"],
  ]);
  expect(await copies(runMenuGroups(failed))).toEqual({ "Copy commit SHA": failed.sha, "Copy branch or tag": "main" });
  // Runs, which is where "Runs in this repository" leads, offers its own filter in that place, or nothing.
  expect(offers(failed, () => [{ label: "Only this repository", icon: "list-filter" }]).at(-1)?.at(-1)).toBe("Only this repository");
  expect(offers(failed, () => []).at(-1)).toHaveLength(1);

  expect(offers(run("example-org/web", (r) => r.active)).at(-1)).toEqual(["Cancel run (red)"]);
  expect(offers(run("example-org/web", (r) => r.active))[0]).toEqual(["Copy branch or tag"]);
  // A pull request's branch is gone by the time a schedule would run on it.
  expect(offers(run("acme-labs/site", (r) => r.event === "pull_request"))).toEqual([
    ["Re-run all jobs"],
    ["Copy branch"],
    ["Schedule this workflow… → /?new&repository=acme-labs%2Fsite&workflow=ci.yml", "Runs in this repository → /runs?repository=acme-labs%2Fsite"],
  ]);
  // GitHub runs this one itself: there is no file to dispatch.
  expect(offers(run("acme-labs/site", (r) => r.event === "dynamic")).at(-1)).toEqual(["Runs in this repository → /runs?repository=acme-labs%2Fsite"]);
  // Only Releases knows that a run's ref is a tag.
  const tagged = (await get("/api/releases?repository=example-org/api&fresh=1")).runs[0];
  expect(offers(tagged)).toEqual([
    ["Re-run all jobs"],
    ["Copy tag"],
    ["Schedule this workflow… → /?new&repository=example-org%2Fapi&workflow=release.yml", "Runs in this repository → /runs?repository=example-org%2Fapi"],
  ]);
  expect(await copies(runMenuGroups(tagged))).toMatchObject({ "Copy tag": "v1.4.0" });
  const deployed = (await get("/api/releases?repository=acme-labs/site&fresh=1")).deployment.staging.latestRun;
  expect(await copies(runMenuGroups(deployed))).toMatchObject({ "Copy branch": "main" });
});

test("a dispatch offers its run, what reviews it, its schedule and its error, as far as it has them", async () => {
  const { get } = await demo();
  const { occurrences } = await get("/api/occurrences?limit=100");
  const here = () => [{ label: "Only this schedule", icon: "list-filter" }];
  const offers = (o: any, options: Parameters<typeof dispatchMenuGroups>[2] = { scheduleActions: here }) => menu(dispatchMenuGroups(o, reviewActions(o.latestAttempt), options));
  const find = (schedule: string, label: string) => occurrences.find((o: any) => o.scheduleName === schedule && (o.latestAttempt?.workflow ?? o.summary).label === label);

  const ran = find("API nightly", "Success");
  const run = ran.latestAttempt.run;
  const links = [`Open run → /runs?repository=example-org%2Fapi&run=${run.id}`, `Open run on GitHub → ${run.url}`];
  expect(offers(ran)).toEqual([links, ["Re-run all jobs"], ["Open schedule → /?schedule=1", "Only this schedule"]]);
  // A schedule's own list leaves out what leads to the schedule.
  expect(offers(ran, { compact: true })).toEqual([links, ["Re-run all jobs"]]);
  expect(offers(find("Web smoke test", "In progress")).slice(1)).toEqual([["Open schedule → /?schedule=2", "Only this schedule"], ["Cancel run (red)"]]);

  const skipped = find("API nightly", "Skipped");
  expect(offers(skipped)).toEqual([["Open schedule → /?schedule=1", "Only this schedule"]]);
  expect(offers(skipped, { compact: true })).toEqual([]);

  const rejected = find("Mobile weekly build", "Rejected");
  expect(offers(rejected)).toEqual([["Open schedule → /?schedule=3", "Only this schedule"], ["Copy error"]]);
  expect(await copies(dispatchMenuGroups(rejected, []))).toEqual({ "Copy error": "Workflow does not have 'workflow_dispatch' trigger" });

  const unknown = find("Web smoke test", "Needs review");
  expect(offers(unknown)).toEqual([
    ["Check GitHub", "Link run…", "Mark not dispatched…"],
    ["Open schedule → /?schedule=2", "Only this schedule"],
    ["Copy error"],
  ]);
  // GitHub took the dispatch and has not said which run: only asking it again can help.
  const { latestAttempt } = ran;
  expect(reviewActions({ ...latestAttempt, run: null }).map(line)).toEqual(["Check GitHub"]);
});

test("a repository on Feature Flags and a flag offer a hold's release and an import only when there is one", async () => {
  const { get } = await demo();
  const mobile = await get("/api/feature-flags?repository=example-org/mobile");
  const docs = await get("/api/feature-flags?repository=acme-labs/docs");
  const { on, called } = recorded("releaseHold", "importFlags", "copyId");
  const flag = (answer: any, id: string) => ({ ...answer.flags.find((f: any) => f.id === id), status: answer.status, repository: answer.repository });
  const plain = ["Copy flag ID", "Releases → /releases?repository=example-org%2Fmobile"];

  expect(menu(flagMenu(flag(mobile, "reader"), on))).toEqual([plain]);
  const held = flag(mobile, "sync");
  expect(menu(flagMenu(held, on))).toEqual([["Release hold"], plain]);
  expect(menu(flagMenu({ ...held, retired: true }, on))).toEqual([plain]);
  expect(menu(flagMenu({ ...held, stale: "Catalog unavailable" }, on))).toEqual([plain]);
  const changed = flagMenu(flag(docs, "versions"), on);
  expect(menu(changed)[0]).toEqual(["Import declarations"]);
  await runAll([...flagMenu(held, on), ...changed]);
  expect(called.splice(0)).toEqual(["releaseHold", "copyId", "importFlags", "copyId"]);

  const repository = flagRepositoryMenu("acme-labs/docs", docs.status, on);
  const names = repositoryActions("acme-labs/docs").map(line);
  expect(menu(repository)).toEqual([["Import declarations"], ["Releases → /releases?repository=acme-labs%2Fdocs"], names]);
  await runAll([repository[0] ?? []]);
  expect(called).toEqual(["importFlags"]);
  expect(menu(flagRepositoryMenu("example-org/mobile", mobile.status, on))[0]).toEqual(["Releases → /releases?repository=example-org%2Fmobile"]);
});

const IDLE = {
  fresh: true, cutting: false, submitting: false, deployingStaging: false, deployingProduction: false,
  waitingRelease: false, waitingPublic: false, stagingActive: false, waitingProduction: false, linked: false,
};

test("a repository on Releases offers the versions, builds and deployments its state allows", async () => {
  const { release } = await demo();
  const calls: unknown[][] = [];
  const note = (name: string) => async (...args: unknown[]) => void calls.push([name, ...args]);
  const on = { cut: note("cut"), makePublic: note("makePublic"), deploy: note("deploy"), openPatcher: note("openPatcher"), remove: note("remove") };
  const of = (repository: string, view: any, state = {}) => releaseRepositoryActions(repository, { ...IDLE, view, ...state }, on).menu;
  const rest = (repository: string, patch = "Automatic patch release…") => {
    const [runs, schedule, github, name] = repositoryActions(repository).map(line) as [string, string, string, string];
    return [[patch, schedule, runs], [github, name], ["Remove from Releases (red)"]];
  };

  const api = await release("example-org/api");
  expect(menu(of("example-org/api", api))).toEqual([
    ["Cut v1.5.0 · Minor · suggested", "Cut v1.4.1 · Patch", "Cut v2.0.0 · Major"],
    ["Resubmit v1.4.0 for review"],
    ...rest("example-org/api"),
  ]);
  // An automatic patch release already set is marked.
  expect(menu(of("example-org/mobile", await release("example-org/mobile"))).slice(2)).toEqual(rest("example-org/mobile", "Automatic patch release… (on)"));
  // The pane's own button says how it is set.
  const { patchButton } = releaseRepositoryActions("example-org/mobile", { ...IDLE, view: { patch: { afterDays: 30 } } }, on);
  expect(patchButton && line(patchButton)).toBe("Automatic patch after 30 days (on)");
  // Too many commits to read: none is suggested.
  expect(menu(of("acme-labs/docs", await release("acme-labs/docs")))[0]).toEqual(["Cut v1.0.1 · Patch", "Cut v1.1.0 · Minor", "Cut v2.0.0 · Major"]);
  const site = await release("acme-labs/site");
  const sha = site.deployment.staging.deployedSha;
  expect(menu(of("acme-labs/site", site)).slice(0, 2)).toEqual([
    ["Cut v0.1.0 · Minor · suggested", "Cut v0.0.1 · Patch", "Cut v1.0.0 · Major"],
    ["Deploy staging", `Promote ${sha.slice(0, 7)}`],
  ]);

  // A failed version is offered once, as Retry.
  const cli = await release("acme-labs/cli");
  const versions = ["Retry v0.5.0", "Cut v0.4.1 · Patch", "Cut v1.0.0 · Major"];
  const builds = ["Publish new build", "Submit v0.4.0 for review", "Deploy staging"];
  expect(menu(of("acme-labs/cli", cli))).toEqual([versions, builds, ...rest("acme-labs/cli")]);
  const off = (lines: string[], ...which: string[]) => lines.map((l) => (which.includes(l) ? `${l} (off)` : l));
  for (const [state, blocked] of [
    [{ cutting: true }, [...versions, "Publish new build"]],
    [{ submitting: true }, ["Submit v0.4.0 for review"]],
    [{ deployingStaging: true }, ["Deploy staging"]],
    [{ fresh: false }, [...versions, ...builds]],
  ] as const) {
    expect(menu(of("acme-labs/cli", cli, state)).slice(0, 2)).toEqual([off(versions, ...blocked), off(builds, ...blocked)]);
  }
  expect(menu(of("acme-labs/site", site, { deployingProduction: true }))[1]).toEqual(["Deploy staging", `Promote ${sha.slice(0, 7)} (off)`]);
  // What GitHub has been asked to start is not offered again until it has.
  expect(menu(of("acme-labs/cli", cli, { waitingRelease: true }))[1]).toEqual(["Deploy staging"]);
  expect(menu(of("acme-labs/cli", cli, { waitingPublic: true }))[1]).toEqual(["Publish new build", "Deploy staging"]);
  expect(menu(of("acme-labs/site", site, { stagingActive: true, waitingProduction: true }))).toHaveLength(4);

  // GitHub never answered for this one, and a repository opened from a link is not on the page.
  expect(menu(of("example-org/worker", null))).toEqual([["Cut release (off)"], ...rest("example-org/worker", "Automatic patch release… (off)")]);
  const [, schedule, runs] = rest("acme-labs/docs")[0] as [string, string, string];
  expect(menu(of("acme-labs/docs", null, { linked: true }))).toEqual([["Cut release (off)"], [schedule, runs], rest("acme-labs/docs")[1] ?? []]);

  const own = (groups: ActionGroup[]) => actions(groups).filter((a) => a.run && !a.label.startsWith("Copy"));
  await runAll([own(of("acme-labs/cli", cli))]);
  await runAll([own(of("acme-labs/site", site)).filter((a) => a.label.startsWith("Promote"))]);
  const cut = (tag: string) => ["cut", { repository: "acme-labs/cli", tag, at: cli.head }];
  expect(calls).toEqual([
    cut("v0.5.0"), cut("v0.4.1"), cut("v1.0.0"),
    ["cut", { repository: "acme-labs/cli", tag: "v0.4.0", at: cli.head, rebuild: true }],
    ["makePublic", "acme-labs/cli", "v0.4.0"],
    ["deploy", "acme-labs/cli", "staging", cli.head.sha],
    ["openPatcher", "acme-labs/cli"],
    ["remove", "acme-labs/cli"],
    ["deploy", "acme-labs/site", "production", sha],
  ]);
});

test("a commit offers the chosen version where a release can start anywhere, and a version its page and name", async () => {
  const { release } = await demo();
  const cli = await release("acme-labs/cli");
  const api = await release("example-org/api");
  const commit = cli.commits[0];
  const short = commit.sha.slice(0, 7);
  const cuts: unknown[] = [];
  const of = (view: any, state = {}) =>
    commitMenuActions("acme-labs/cli", { view, commit, tag: "v0.4.1", fresh: true, cutting: false, ...state }, { cut: async (options) => void cuts.push(options) });
  const rest = [`Open on GitHub → ${commit.url}`, "Copy SHA", "Copy message"];

  expect(menu(of(cli))).toEqual([[`Release v0.4.1 at ${short}`], rest]);
  expect(menu(of(cli, { fresh: false }))[0]).toEqual([`Release v0.4.1 at ${short} (off)`]);
  expect(menu(of(cli, { cutting: true }))[0]).toEqual([`Release v0.4.1 at ${short} (off)`]);
  expect(menu(of(cli, { tag: "" }))[0]).toEqual([`Release at ${short} (off)`]);
  // A tag release starts at the head, so no commit offers one.
  expect(menu(of(api))).toEqual([rest]);
  await runAll([of(cli)[0] ?? []]);
  expect(cuts).toEqual([{ repository: "acme-labs/cli", tag: "v0.4.1", at: commit }]);
  expect(await copies(of(cli))).toEqual({ "Copy SHA": commit.sha, "Copy message": commit.message });

  const version = versionMenuActions(api.latest);
  expect(menu(version)).toEqual([[`Open on GitHub → ${api.latest.url}`, "Copy version"]]);
  expect(await copies(version)).toEqual({ "Copy version": "v1.4.0" });
});

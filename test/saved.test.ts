import { afterEach, expect, jest, test } from "bun:test";
import { DEPLOY_STAGING, PROMOTE_PRODUCTION, TAG_LAST_RELEASE, TESTFLIGHT_PUBLIC } from "../src/fake-github";
import { MINUTE, REPOS, deliver, firstView, harness, requestsDuring, tickAndDrain, type Harness } from "./harness";

let h: Harness;
afterEach(async () => {
  jest.useRealTimers();
  await h?.cleanup();
});

const repository = REPOS[0];
const RELEASE = `/api/releases?repository=${repository}`;
const RUNS = `/api/runs?repository=${repository}`;
const get = async (path: string) => (await h.call("GET", path)).body;
/** What a page arrives with. */
const embedded = async (path: string) => firstView((await h.call("GET", path)).text).known;
const latest = async () => (await embedded("/releases"))[repository]?.latest.tag;
const addRun = (status = "completed", name: string = repository) =>
  h.fake.addRun({ repository: name, workflow: "ci.yml", event: "push", ref: "main", status, conclusion: status === "completed" ? "success" : null, createdAt: h.clock.now() });
const ids = (answer: { runs: { id: number }[] }) => answer.runs.map((r) => r.id);
const listReads = (from = 0) => h.fake.requests.slice(from).filter((r) => r === `GET /repos/${repository}/actions/runs`).length;
/** What GitHub was asked while `work` ran. */
const asked = (work: () => Promise<unknown>) => requestsDuring(h.fake, work);

/** v1.0.0 and a commit since, on the Releases page, with the webhook set up. Returns a delivery about a run. */
async function listed(workflows = [TAG_LAST_RELEASE, TESTFLIGHT_PUBLIC, DEPLOY_STAGING, PROMOTE_PRODUCTION]) {
  h = await harness();
  h.fake.setRefs(repository, { defaultBranch: "main", branches: ["main"], tags: ["v1.0.0"] });
  h.fake.commit(repository, "feat: something new");
  h.fake.setWorkflows(repository, workflows);
  await h.call("POST", "/api/release-repositories", { repository });
  const { secret } = (await h.call("POST", "/api/webhook")).body;
  return (id = 1, name: string = repository) => deliver(h, secret, "workflow_run", { repository: { full_name: name }, workflow_run: { id, status: "completed", event: "workflow_dispatch" } });
}
const cut = async (tag = "v1.1.0") => (await h.call("POST", "/api/releases", { repository, tag, sha: h.fake.head(repository).sha })).body.release;

test("a release that ships with no page open is on the next Releases page, which asks GitHub nothing", async () => {
  const deliverRun = await listed();
  const { run } = await cut();
  await get(RELEASE); // somebody looked while it ran
  expect(await latest()).toBe("v1.0.0");

  // GitHub's tag list trails the run that made the tag, and no delivery follows to say it caught up.
  h.fake.tagListLagMs = 3000;
  h.fake.completeRun(run.id);
  await deliverRun(run.id);
  await h.app.drain();
  h.clock.advance(15_000);
  await tickAndDrain(h);
  expect(await asked(async () => expect(await latest()).toBe("v1.1.0"))).toEqual([]);
});

test("a run that starts with no page open is on the next Runs page, for all repositories and for its own", async () => {
  const deliverRun = await listed();
  const other = addRun("completed", REPOS[1]);
  await get("/api/runs");
  await get(RUNS);
  h.clock.advance(1000);
  const run = addRun();
  await deliverRun(run.id);
  await h.app.drain();
  const requests = await asked(async () => {
    expect(ids(await embedded("/runs"))).toEqual([run.id, other.id]);
    expect(ids(await embedded(`/runs?repository=${repository}`))).toEqual([run.id]);
  });
  expect(requests).toEqual([]);
});

test("a delivery the server had no time to act on is acted on after a restart", async () => {
  const deliverRun = await listed();
  await get(RUNS);
  const run = addRun();
  await deliverRun(run.id);
  await h.app.close();
  await h.restart();
  expect(ids(await embedded(`/runs?repository=${repository}`))).toEqual([]);
  await tickAndDrain(h);
  expect(ids(await embedded(`/runs?repository=${repository}`))).toEqual([run.id]);
});

test("opening Releases again within a minute asks GitHub nothing while installed repositories are current, and refreshes only installation membership once they expire", async () => {
  await listed();
  await get("/api/meta");
  const first = await get(RELEASE);
  const { headers } = await h.issueToken({ permissions: { release: true }, repositories: [repository] });
  h.clock.advance(MINUTE - 1);
  const requests = await asked(async () => {
    await h.call("GET", "/releases");
    expect(await get(RELEASE)).toEqual(first);
    expect((await h.call("GET", RELEASE, undefined, headers)).body).toEqual(first);
  });
  expect(requests).toEqual([]);

  // Once the 1-hour installed-repository cache expires, verification refreshes installation membership
  // before reusing a still-current snapshot, without re-reading repository endpoints.
  h.clock.advance(59 * MINUTE - 30_000);
  const refreshed = await get(RELEASE);
  h.clock.advance(MINUTE - 1);
  const afterExpiry = await asked(async () => {
    expect(await get(RELEASE)).toEqual(refreshed);
    expect((await h.call("GET", RELEASE, undefined, headers)).body).toEqual(refreshed);
  });
  expect(afterExpiry.some((r) => r.startsWith("GET /repos/"))).toBe(false);
  expect(afterExpiry).toContain("GET /installation/repositories");
});

test("a read that ends between looking for a saved answer and joining it is not made again", async () => {
  h = await harness();
  const hold = h.fake.holdNext(`/repos/${repository}/actions/runs`);
  const first = get(RUNS);
  await hold.captured;
  const { store } = h.app;
  const look = store.currentAnswer.bind(store);
  const looked = Promise.withResolvers<void>();
  store.currentAnswer = async (...about) => {
    const saved = await look(...about);
    if (about[2] === repository) looked.resolve();
    await first;
    return saved;
  };
  // The runs of all repositories look for this one's once.
  const all = get("/api/runs");
  await looked.promise;
  hold.release();
  await all;
  expect(listReads()).toBe(1);
});

test("a token never gets a saved answer about a repository outside its list", async () => {
  await listed();
  await get(RELEASE);
  await get(RUNS);
  const { headers } = await h.issueToken({ name: "elsewhere", permissions: { release: true, runs: true }, repositories: [REPOS[1]] });
  for (const path of [RELEASE, RUNS]) expect([path, (await h.call("GET", path, undefined, headers)).status]).toEqual([path, 404]);
});

test("without a webhook an answer is at most a minute old, or ten seconds while something runs", async () => {
  await listed();
  // The change each answer has to show, and what it says.
  const kinds = [
    { path: RUNS, change: () => addRun("queued"), told: (a: any) => a.runs.length },
    { path: "/api/runs", change: () => addRun("queued"), told: (a: any) => a.runs.length },
    { path: RELEASE, change: () => h.fake.commit(repository, "fix: more"), told: (a: any) => a.unreleased },
  ];
  for (const { path, change, told } of kinds) {
    for (const [state, lifetime] of [["idle", MINUTE], ["running", 10_000]] as const) {
      h.fake.runs.length = 0;
      if (state === "running") {
        addRun("in_progress");
        h.fake.addRun({ repository, workflow: "deploy-staging.yml", event: "workflow_run", ref: "main", inputs: { sha: h.fake.head(repository).sha }, status: "in_progress", conclusion: null, createdAt: h.clock.now() });
      }
      h.clock.advance(MINUTE);
      const before = told(await get(path));
      change();
      h.clock.advance(lifetime - 1);
      expect([path, state, told(await get(path))]).toEqual([path, state, before]);
      h.clock.advance(1);
      expect([path, state, told(await get(path))]).toEqual([path, state, before + 1]);
    }
  }
});

test("a burst of deliveries about a repository is one re-read a second after it goes quiet, or five after it began", async () => {
  const deliverRun = await listed();
  await get(RUNS);
  jest.useFakeTimers();
  const before = h.fake.requests.length;
  for (let i = 0; i < 10; i++) {
    await deliverRun(i + 1);
    jest.advanceTimersByTime(90);
  }
  jest.advanceTimersByTime(909);
  expect(h.fake.requests).toHaveLength(before);
  jest.advanceTimersByTime(1);
  await h.app.drain();
  expect(listReads(before)).toBe(1);

  // Deliveries that never pause are read about after five seconds.
  const held = h.fake.holdNext(`/repos/${repository}/actions/runs`);
  for (let ms = 0; ms < 5000; ms += 500) {
    expect(listReads(before)).toBe(1);
    await deliverRun();
    jest.advanceTimersByTime(500);
  }
  await held.captured;
  // One more arrives during that re-read, which may have missed what it is about.
  const run = addRun();
  await deliverRun(run.id);
  held.release();
  await h.app.drain();
  expect(listReads(before)).toBe(3);
  expect(ids(await embedded(`/runs?repository=${repository}`))).toEqual([run.id]);
});

test("an open page is told once per re-read, when the new copy is there to read", async () => {
  const deliverRun = await listed();
  await get(RUNS);
  await get(RELEASE);
  const stream = await h.openEvents();
  await stream.next();
  const runs = [addRun(), addRun()];
  for (const { id } of runs) await deliverRun(id);
  await h.app.drain();
  await h.createSchedule(); // the last thing told

  const told: { resource: string; id?: number }[][] = [];
  while (!told.at(-1)?.some((c) => c.resource === "schedules")) {
    told.push((await stream.nextJson()).changes);
  }
  const about = told.filter((changes) => changes.some((c) => c.resource === "runs"));
  const [first, second] = runs.map(({ id }) => ({ resource: "runs", repository, id }));
  // These deliveries name no workflow file, so they may be about the release too.
  expect(about).toMatchObject([[first, { resource: "release", repository }, second]]);
  expect(await asked(async () => expect(ids(await get(RUNS))).toEqual(runs.map((r) => r.id).reverse()))).toEqual([]);
});

test("an answer read before a start on GitHub is not given after it", async () => {
  await listed();
  const head = h.fake.head(repository).sha;
  h.fake.ranCi(repository, head);
  h.fake.addRun({ repository, workflow: "deploy-staging.yml", event: "workflow_run", ref: "main", inputs: { sha: head }, status: "completed", conclusion: "success", createdAt: h.clock.now() });
  const starts: [string, object, (view: any) => unknown][] = [
    ["/api/releases/public", { tag: "v1.0.0" }, (v) => v.public.runs[0]?.run.id],
    ["/api/releases/promote", { sha: head }, (v) => v.deployment.production.latestRun?.id],
    ["/api/releases", { tag: "v1.1.0", sha: head }, (v) => v.attempt?.run.id],
  ];
  for (const [path, body, shown] of starts) {
    expect([path, shown(await get(RELEASE))]).toEqual([path, undefined]);
    const started = await h.call("POST", path, { repository, ...body });
    const { run } = Object.values<any>(started.body)[0];
    expect([path, started.status, shown(await get(RELEASE))]).toEqual([path, 202, run.id]);
    expect([path, ids(await get(RUNS))[0]]).toEqual([path, run.id]);
  }
});

test("a re-read GitHub refuses keeps the saved copy, waits out a rate limit, and is made at the next tick", async () => {
  const deliverRun = await listed();
  await get("/api/runs");
  const run = addRun();
  h.clock.advance(61 * MINUTE); // past the list of installed repositories, whose read is refused
  h.fake.faults.repositories.push({ kind: "status", status: 429, headers: { "retry-after": "60" }, body: { message: "API rate limit exceeded" } });
  await deliverRun(run.id);
  await h.app.drain();
  const pass = () => tickAndDrain(h);
  expect(await asked(pass)).toEqual([]);
  expect(ids(await embedded("/runs"))).toEqual([]);
  h.clock.advance(MINUTE);
  await pass();
  expect(ids(await embedded("/runs"))).toEqual([run.id]);
});

test("a person asking for fresh data gets GitHub's answer, however young the saved one", async () => {
  await listed();
  for (const path of [RUNS, "/api/runs?", RELEASE]) {
    await get(path);
    expect([path, await asked(() => get(path))]).toEqual([path, []]);
    expect([path, (await asked(() => get(`${path}&fresh=1`))).length > 0]).toEqual([path, true]);
  }
});

test("releases are decided on what GitHub says, not on the saved copy", async () => {
  await listed([]);
  const seen = (await get(RELEASE)).head.sha;
  h.fake.commit(repository, "fix: landed since");
  const cutRequests = await asked(async () => expect((await h.call("POST", "/api/releases", { repository, tag: "v1.1.0", sha: seen })).status).toBe(409));
  expect(cutRequests).toContain(`GET /repos/${repository}/commits/main`);

  // The saved copy says v1.0.0 is due a patch. GitHub has a newer release.
  await h.call("PUT", `/api/release-repositories?repository=${repository}`, { patchAfterDays: 1 });
  h.clock.advance(2 * 24 * 60 * MINUTE);
  await get(RELEASE);
  h.fake.commit(repository, "fix: and shipped");
  h.fake.setRefs(repository, { defaultBranch: "main", branches: ["main"], tags: ["v1.0.0", "v1.0.1"] });
  const patchRequests = await asked(() => h.tick());
  expect(patchRequests).toContain(`GET /repos/${repository}/git/matching-refs/tags/v`);
  expect(h.fake.taggedCommit(repository, "v1.0.2")).toBeNull();
});

test("removing a failing repository from Releases clears its re-read failure backoff", async () => {
  const deliverRun = await listed();
  await get(RUNS);
  // First failure records the repository in `failing` with an immediate retry (`now()`).
  h.fake.refusedReads.add(`/repos/${repository}/actions/runs`);
  await deliverRun(1);
  await h.app.drain();

  // Removing from Releases must clear `failing` so a later failure starts fresh rather than backing off a full minute.
  expect((await h.call("DELETE", `/api/release-repositories?repository=${repository}`)).status).toBe(200);
  await tickAndDrain(h);

  // With `failing` cleared before the tick above, that failure was treated as a first failure (`now()`), so the very
  // next tick (without advancing the clock by a minute) retries immediately instead of waiting out the minute backoff.
  h.fake.refusedReads.delete(`/repos/${repository}/actions/runs`);
  const retried = await asked(() => tickAndDrain(h));
  expect(retried).toContain(`GET /repos/${repository}/actions/runs`);
});

test("a push webhook that adds release, deploy, and public workflows updates the saved release view immediately within the listing TTL", async () => {
  h = await harness();
  h.fake.setRefs(repository, { defaultBranch: "main", branches: ["main"], tags: ["v1.0.0"] });
  h.fake.commit(repository, "feat: initial");
  h.fake.setWorkflows(repository, []);
  await h.call("POST", "/api/release-repositories", { repository });
  const { secret } = (await h.call("POST", "/api/webhook")).body;

  const before = await get(RELEASE);
  expect(before.mode).toBe("tag");
  expect(before.workflow).toBeNull();
  expect(before.public).toBeNull();
  expect(before.deployment).toBeNull();

  // Within the 60s listing TTL, push the contract workflows and deliver the GitHub push webhook.
  h.clock.advance(5_000);
  h.fake.setWorkflows(repository, [TAG_LAST_RELEASE, TESTFLIGHT_PUBLIC, DEPLOY_STAGING, PROMOTE_PRODUCTION]);
  h.fake.commit(repository, "ci: add release and deploy workflows");
  await deliver(h, secret, "push", { repository: { full_name: repository, default_branch: "main" }, ref: "refs/heads/main" });
  await h.app.drain();

  let after: any;
  expect(await asked(async () => { after = await get(RELEASE); })).toEqual([]);
  expect(after.mode).toBe("dispatch");
  expect(after.workflow).toBe("release.yml");
  expect(after.public?.workflow).toBe("testflight-public.yml");
  expect(after.deployment?.staging.workflow).toBe("deploy-staging.yml");
  expect(after.deployment?.production.workflow).toBe("promote-production.yml");
});

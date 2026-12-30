import { prepareEdition } from "./release-notes";
import { importFlags } from "./feature-flags";
import type { App } from "./app";
import { nextOccurrence, parseCron } from "./cron";
import { blobSha, DEMO_REPOSITORIES, type FakeGitHub } from "./fake-github";
import { WORKFLOWS } from "./github";
import { randomBytes } from "node:crypto";
import { RUN_TITLES, buildReleaseView, buildView, flagView } from "./projection";
import { DAY_MS, HOUR_MS, MINUTE_MS, NO_PERMISSIONS, type Permissions, type TokenLimits } from "./store";
import { nextReleases, repositoryKey, suggestRelease } from "./validation";

// A display identity only. Demo mode never starts an Apple client.
export const demoObserver = { repository: DEMO_REPOSITORIES[2]!, appId: "100", platform: "IOS" as const,
  bundleId: "org.example.mobile", storefront: "us", groupId: "public", scope: "demo-mobile" };

/** Apple and Kanvil as the demo's Connections page finds them, as slow as its GitHub. Anything else is the real network. */
export const demoPeer = (fake: FakeGitHub) => (async (input, init) => {
  const { host, pathname } = new URL(input instanceof Request ? input.url : input);
  const apple = host === "api.appstoreconnect.apple.com";
  if (!apple && host !== DEMO_KANVIL) return fetch(input, init);
  await Bun.sleep(fake.latencyMs);
  if (apple) return Response.json({ data: { id: pathname.split("/").at(-1), attributes: { bundleId: demoObserver.bundleId } } });
  return new Headers(init?.headers).get("authorization") === "Bearer wrong" ? new Response(null, { status: 401 }) : Response.json(DEMO_PROJECTS);
}) as typeof fetch;
const DEMO_KANVIL = "kanvil.example.com";
const DEMO_PROJECTS = [{ id: "00000000-0000-4000-8000-000000000001", name: "Mobile" }, { id: "00000000-0000-4000-8000-000000000002", name: "Website" }];

/**
 * The demo world's side of the database, for a database with no schedules yet: schedules with a dispatch history,
 * and the Releases list. Together with `FakeGitHub.demo()` it gives every page each state it has to draw:
 * - Schedules: one daily, one hourly, one weekly, and one paused.
 * - History: dispatches that succeeded, one whose workflow failed, one running now, one GitHub rejected, one whose
 *   outcome is unknown and waits for review, and a skipped occurrence.
 * - Releases: six of the seven demo repositories, one of them releasing tag last, one with an automatic patch release,
 *   three that deploy to staging and production (`web`, `site`, `cli`), and one whose saved view is three hours old
 *   and cannot be refreshed.
 *   The mobile app has more builds than its history lists at first.
 * - Tokens: three, with narrow, release and read-only reach; one of them created a schedule.
 * - Feature Flags: the mobile app, with every state a flag has, and `docs`, whose declarations changed since the import.
 * - Connections: App Store Connect reads the mobile app and Kanvil takes its cleanup tickets.
 * - Webhook: set up, its last delivery a job starting moments ago, with three of the events it needs missing in the App
 *   until five minutes in. Its first catch-up finds the one delivery that failed since the last.
 */
export async function seedDemo({ store, source, connect }: Pick<App, "store" | "source" | "connect">, fake: FakeGitHub, now: number): Promise<void> {
  const [api, web, mobile, site, docs, cli, worker] = DEMO_REPOSITORIES as [string, string, string, string, string, string, string];
  if ((await store.listSchedules()).length) {
    // Each start is a new fake GitHub, which what was saved from the last one does not stand for.
    await saveStale();
    // The database outlives the fake GitHub, which starts empty of what it was asked to run before. The runs the
    // history points at are put back, so a link from History still opens its run after a restart.
    for (const a of await store.attemptsWithRuns()) {
      const { repository, workflow, ref } = a.request;
      fake.restoreRun({ id: a.runId!, repository, workflow, event: "workflow_dispatch", ref, inputs: a.request.inputs, status: "completed", conclusion: a.workflowConclusion ?? "success", createdAt: a.createdAt });
    }
    return;
  }
  for (const r of [api, web, mobile, site, cli, worker]) await store.addReleaseRepository(r, now);
  await store.setPatchAfterDays(mobile, 80); // an app whose TestFlight builds expire after 90 days

  const sha = fake.head(mobile).sha;
  const contents = fake.flagManifests.get(sha)!;
  const { catalog } = importFlags(null, { sha, contents, blob: blobSha(contents) });
  if (!catalog) throw new Error("Invalid demo feature flags");
  catalog.flags[0]!.availability = "internal";
  catalog.flags[2]!.hold = "Owner review before the next beta";
  catalog.flags[4]!.shipped = true; // A shipment remains visible after a rollback.
  catalog.flags.push({ ...catalog.flags[0]!, id: "legacy", name: "Classic layout", rationale: "Keep the previous layout during migration", activationTicket: "APP-8", retired: true });
  await store.appendFlags(mobile, catalog, { action: "import", sha, expectedRevision: 0, requestId: "demo", reason: "Enroll mobile",
    actor: "demo", authority: "operator", at: new Date(now - 26 * HOUR_MS).toISOString(), before: null, after: sha });

  // A second app, whose declarations have changed in Git since the import.
  const docsSha = fake.head(docs).sha;
  const earlier = JSON.parse(fake.flagManifests.get(docsSha)!);
  earlier.features.pop();
  const imported = JSON.stringify(earlier);
  const { catalog: pages } = importFlags(null, { sha: docsSha, contents: imported, blob: blobSha(imported) });
  if (!pages) throw new Error("Invalid demo feature flags");
  pages.flags[0]!.availability = "distribution";
  await store.appendFlags(docs, pages, { action: "import", sha: docsSha, expectedRevision: 0, requestId: "demo-docs", reason: "Enroll docs",
    actor: "demo", authority: "operator", at: new Date(now - 50 * HOUR_MS).toISOString(), before: null, after: docsSha });

  // The newest internal archive has a matching source record. The public and Store build was manual.
  const { appId, platform, bundleId } = demoObserver;
  const verifiedAt = now - 5 * MINUTE_MS;
  const reservedAt = new Date(now - HOUR_MS).toISOString();
  // One verified internal product and one distribution reservation awaiting its receipt.
  const samples = [
    { number: "43", workflow: "nightly.yml", variant: "internalOnly", note: {
      sourceId: "offline-launch", featureId: "offline", testing: "Open a saved article in airplane mode.",
      summary: "Keep reading without a connection.", approved: false,
    } },
    { number: "44", workflow: WORKFLOWS.ci, variant: "distribution", note: {
      sourceId: "links", summary: "Open saved links faster.", approved: true,
    } },
  ] as const;
  for (const { number, workflow, variant, note } of samples) {
    const runId = String(fake.runs.find(r => r.repository === mobile && r.workflow === workflow)!.id);
    const frozen = buildView(catalog.flags.map(flagView), variant, new Map(), now);
    const identity = { appId, platform, bundleId, version: "0.8.1", number, sha, variant, included: frozen.included };
    const snapshotId = "00000000-0000-4000-8000-0000000000" + number;
    const snapshot = { ...identity, id: snapshotId, repository: mobile, repositoryId: "123", dispatchSha: sha, runId, workflow,
      approvedNotes: variant === "internalOnly" ? "Offline reading improvements" : null, reservedAt,
      revision: 1, flags: frozen.flags, declared: frozen.declared };
    await store.reserveBuild(snapshot);
    if (variant === "internalOnly") await store.recordProduct(mobile, runId, { ...identity, snapshotId, exportMethod: "app-store-connect-internal",
      archiveSha256: "a".repeat(64), verifiedAt: new Date(verifiedAt).toISOString() });
    const edits = await store.noteEdits(demoObserver.scope);
    const edition = prepareEdition(snapshot, { snapshotId, runId, expectedRevision: edits.length, requestId: "demo-" + number,
      reason: "Review launch", entries: [{ ...note, highlights: [] }] }, edits, "demo", reservedAt);
    if (!edition) throw new Error("Invalid demo notes");
    await store.appendEdition(demoObserver, edition);
  }
  const old = { version: "0.8.0", number: "41", id: "mobile-41" };
  // Uploaded before the repository was enrolled, so their source is unknown.
  const earlierBuilds = ["0.7.1", "0.7.0", "0.6.0", "0.5.0"].map((version, i) => ({ version, number: String(40 - i), id: "mobile-" + (40 - i) }));
  const current = { version: "0.8.1", number: "43", id: "mobile-43" };
  const valid = { processing: "VALID", expired: false, expiresAt: now + 80 * DAY_MS, internal: "IN_BETA_TESTING", internalActive: true };
  const state = "READY_FOR_DISTRIBUTION";
  await store.beginApple(demoObserver, "demo", "demo", now);
  await store.finishApple(demoObserver, "demo", now + DAY_MS, () => ({
    verifiedAt, groupEnabled: true,
    builds: [
      { ...old, ...valid, external: "IN_BETA_TESTING", inGroup: true, publicActive: true, storeActive: true, storeState: state },
      { ...current, ...valid, external: null, inGroup: false, publicActive: false, storeActive: false, storeState: null },
    ],
    selections: [{ ...old, state, live: true, uncertainty: null }],
    history: [
      { ...old, valid: true, internalAt: now - 5 * DAY_MS, publicAt: now - 4 * DAY_MS, storeAt: now - 2 * DAY_MS },
      { ...current, valid: true, internalAt: verifiedAt, mapping: { ...current, sha, source: "Mobile archive log" } },
      ...earlierBuilds.map((build, i) => ({ ...build, valid: true, internalAt: now - (20 + i * 10) * DAY_MS })),
    ],
  }));

  // Tokens with different reach. Their secrets are random and kept nowhere, so they show on the Tokens page but sign nothing in.
  const token = async (name: string, permissions: Partial<Permissions>, repositories: string[] | null, limits: TokenLimits, usedAgo: number | null) => {
    const token = await store.insertToken({ name, permissions: { ...NO_PERMISSIONS, ...permissions }, repositories, limits }, randomBytes(32).toString("hex"), now - 9 * DAY_MS);
    if (usedAgo !== null) await store.touchToken(token, now - usedAgo, 0);
    return token.id;
  };
  const bot = await token("nightly-bot", { read: "own", create: true, edit: "own", pause: "own", trigger: "own" }, [api, web], { minIntervalMinutes: 30, maxSchedules: 5 }, 12 * MINUTE_MS);
  await token("release-agent", { runs: true, release: true }, [api, web, mobile], {}, 2 * DAY_MS);
  await token("dashboard", { read: "all", runs: true }, null, {}, null);

  const schedule = (name: string, repository: string, workflow: string, cron: string, inputs: Record<string, string> = {}, createdBy: number | null = null) =>
    store.insertSchedule({ name, repository, workflow, ref: "main", inputs, cron, timezone: "UTC" }, now, nextOccurrence(parseCron(cron), "UTC", now), now, createdBy);

  /** One past occurrence and what became of it. A conclusion means GitHub accepted the dispatch and the run ended that way; null means it is still running. */
  const dispatch = async (id: number, ago: number, outcome: "success" | "failure" | null | "rejected" | "unknown" | "skipped", kind: "scheduled" | "manual" = "scheduled") => {
    const at = now - ago;
    if (outcome === "skipped") return void await store.insertOccurrence(id, kind, at, "skipped", at);
    const claim = (await store.beginAttempt((await store.insertOccurrence(id, kind, at, "claimed", at))!, at))!;
    if (outcome === "rejected") return store.finishAttempt(claim.attemptId, { state: "rejected", httpStatus: 422, error: "Workflow does not have 'workflow_dispatch' trigger" }, at);
    if (outcome === "unknown") return store.finishAttempt(claim.attemptId, { state: "unknown", error: "Dispatch request timed out; GitHub may have created a run" }, at);
    const { repository, workflow } = claim.request;
    const run = fake.addRun({ repository, workflow, event: "workflow_dispatch", ref: "main", status: outcome ? "completed" : "in_progress", conclusion: outcome, createdAt: at });
    const path = `${repository}/actions/runs/${run.id}`;
    await store.finishAttempt(claim.attemptId, { state: "accepted", httpStatus: 200, runId: run.id, runUrl: `${fake.url}/repos/${path}`, htmlUrl: `${fake.htmlBase ?? fake.url}/${path}` }, at);
    await store.recordWorkflowStatus(claim.attemptId, outcome ? "completed" : "in_progress", outcome, at);
  };

  await connect(() => ({
    apple: { issuerId: "demo", keyId: "DEMO123456", privateKey: "demo" }, kanvil: { url: "https://" + DEMO_KANVIL, token: "demo-kanvil-token" },
    tickets: { [repositoryKey(mobile)]: DEMO_PROJECTS[0]! },
  }));
  const secret = randomBytes(32).toString("base64url");
  await store.setWebhookSecret(secret, now - 9 * DAY_MS);
  await store.recordDelivery("workflow_job", web, now - 20_000);
  const seen = fake.deliveries.findLast((d) => d.status === 204 && d.event === "workflow_run")!;
  await store.recordCatchUp(secret, { at: now - 15 * MINUTE_MS, error: null, failed: 0, everything: null, seen: `${new Date(seen.at).toISOString()} ${seen.guid}`, reachedAt: now - 15 * MINUTE_MS });

  const nightly = await schedule("API nightly", api, "nightly.yml", "0 3 * * *", { suite: "full" });
  for (const [days, outcome] of [[1, "success"], [2, "failure"], [3, "success"], [4, "skipped"], [5, "success"]] as const) await dispatch(nightly, days * DAY_MS - 9 * HOUR_MS, outcome);

  const smoke = await schedule("Web smoke test", web, "nightly.yml", "15 * * * *", {}, bot);
  await dispatch(smoke, 20_000, null, "manual");
  for (const [hours, outcome] of [[1, "success"], [2, "unknown"], [3, "success"], [4, "success"]] as const) await dispatch(smoke, hours * HOUR_MS, outcome);

  await dispatch(await schedule("Mobile weekly build", mobile, WORKFLOWS.ci, "0 9 * * 1"), 6 * DAY_MS, "rejected");

  const paused = await schedule("Site link check", site, "nightly.yml", "30 6 * * *");
  await dispatch(paused, 10 * DAY_MS, "success");
  await store.setEnabled(paused, false, now, null, now);
  await saveStale();

  /** The release view of the repository GitHub no longer answers for, from when it still did. */
  async function saveStale() {
    const [checkedAt, releasedAt, tag] = [now - 3 * HOUR_MS, now - 6 * DAY_MS, "v2.3.0"];
    const htmlUrl = `${fake.htmlBase ?? fake.url}/${worker}`;
    const { sha, message } = fake.head(worker);
    const id = fake.runs.find((r) => r.repository === worker && r.ref === tag)?.id ?? 0;
    const run = { id, name: RUN_TITLES.release, path: `.github/workflows/${WORKFLOWS.release}`, title: `${RUN_TITLES.release} on ${tag}`, event: "push", url: "", htmlUrl: `${htmlUrl}/actions/runs/${id}`, status: "completed", conclusion: "success", createdAt: releasedAt, updatedAt: releasedAt + 3 * MINUTE_MS, headBranch: tag, headSha: sha, attempt: 1 };
    const view = buildReleaseView({
      repository: worker,
      checkedAt: new Date(checkedAt).toISOString(),
      htmlUrl,
      defaultBranch: "main",
      head: { sha, message, committedAt: new Date(releasedAt).toISOString(), url: `${htmlUrl}/commit/${sha}` },
      latest: { tag, releasedAt },
      comparison: { unreleased: 0, commits: [], compareUrl: `${htmlUrl}/compare/${tag}...${sha}`, next: nextReleases(tag), suggested: suggestRelease(tag, []) },
      runs: [run],
    });
    await store.remember(source, "release", worker, view, { active: false, outdated: false });
  }
}

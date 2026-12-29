import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { Answer } from "./answers";
import type { RateLimiter } from "./auth";
import type { AppleApp, AppleObserver, BuildApp } from "./config";
import { connectedApps, unseal } from "./connections";
import type { GitHubClient } from "./github";
import { HttpError, json } from "./http";
import type { Logger } from "./log";
import { runPool } from "./pool";
import { webhookEventsView } from "./projection";
import type { Scheduler } from "./scheduler";
import { DELIVERIES_KEPT_MS, MINUTE_MS, SAVED_KINDS, type CatchUp, type Change, type SavedKind, type Store, type WebhookRow } from "./store";
import { repositoryKey } from "./validation";
import { APPLE_PATH, madeStale, WEBHOOK_PATH, webhookLimit, type Delivery, type SavedRelease } from "./webhook";

/** How often GitHub's list of deliveries is looked through for those that failed. */
const DELIVERIES_EVERY_MS = 15 * MINUTE_MS;
/** How many pages of 100 are read to get back to the last delivery seen. */
const DELIVERY_PAGES = 10;
/** Saved answers are read again once deliveries about their repository pause for this long, or this long after the first at most. */
const SETTLE_MS = 1_000;
const SETTLE_LIMIT_MS = 5_000;
const CONCURRENCY = 4;

/** A repository whose saved answers are to be read again, and what pages are told of then: the changes, each once, and `seen` as in `Change`. */
type Reread = { repository: string; changes: Map<string, Change>; seen?: string };
/** `mark` is the newest change's own. */
type Settling = Reread & { since: number; timer?: ReturnType<typeof setTimeout>; mark?: object };

type WebhookWorkerDeps = {
  store: Store;
  source: string;
  github: GitHubClient;
  scheduler: Scheduler;
  log: Logger;
  now: () => number;
  operatorToken: string;
  givenApple: AppleApp[];
  trustedApps: BuildApp[];
  serverApp: (app: Pick<AppleObserver, "appId" | "repository">) => AppleApp | undefined;
  detach: (kind?: SavedKind, repository?: string) => void;
  answerAbout: (kind: SavedKind, repository: string, fresh?: boolean) => Promise<Answer>;
  publish: (extra?: Change[], upTo?: number) => Promise<void>;
  installedChanged: () => Promise<void>;
  revision: () => string;
  webhookLimiter: RateLimiter;
  isLeaving: () => boolean;
};

export function createWebhookWorker({
  store, source, github, scheduler, log, now, operatorToken, givenApple, trustedApps, serverApp,
  detach, answerAbout, publish, installedChanged, revision, webhookLimiter, isLeaving,
}: WebhookWorkerDeps) {
  // Deliveries are hints. One worker acts on them: it checks linked runs, keeping at most one follow-up per run, and
  // then reads the saved answers again, one repository at a time. A burst of runs larger than the queue falls back to
  // the normal poll. Marks are stored, so a repository this process never gets to is found by a later tick. A copy that
  // does not do the background work leaves the marked answers to the one that does, and tells pages, which ask for them.
  const pendingRuns = new Map<number, string>();
  /** Repositories still being heard of, each until it goes quiet. */
  const settling = new Map<string, Settling>();
  /** Repositories whose turn it is. */
  const due = new Map<string, Reread>();
  /** Repositories whose last re-read failed, and when a tick may try again: at once after one failure, then each minute. */
  const failing = new Map<string, number>();
  let checking: Promise<void> | undefined;
  let catching: Promise<void> | undefined;

  const work = () => void (checking ??= Promise.resolve().then(() => github.countAs("webhook", checkDeliveries)));

  async function queueRun(repository: string, runId: number): Promise<void> {
    if (isLeaving() || pendingRuns.size >= 100 || pendingRuns.has(runId) || !((await store.openRun(repository, runId)) ?? (await store.openDeployment(repository, runId)))) return;
    pendingRuns.set(runId, repository);
    work();
  }

  /** Detach older reads and persist the marks that survive a restart. */
  async function markChanged(repository: string, changes: Change[]) {
    const kinds = SAVED_KINDS.filter((kind) => changes.some((c) => c.resource === kind));
    for (const kind of kinds) detach(kind, repository);
    await store.markSaved(source, kinds, repository, now());
  }

  /** Start the local reread only when the durable marks have committed. */
  function scheduleReread(repository: string, changes: Change[]): (seen: string) => void {
    if (isLeaving()) return () => {};
    const key = repositoryKey(repository);
    const entry: Settling = settling.get(key) ?? { repository, changes: new Map(), since: performance.now() };
    settling.set(key, entry);
    for (const change of changes) entry.changes.set(JSON.stringify(change), change);
    entry.seen = undefined;
    const mark = (entry.mark = {});
    clearTimeout(entry.timer);
    entry.timer = setTimeout(() => settled(key), Math.max(0, Math.min(SETTLE_MS, entry.since + SETTLE_LIMIT_MS - performance.now())));
    // Another change that came before then is not in what this one's revision shows.
    return (seen) => void (entry.mark === mark && (entry.seen = seen));
  }

  /** Anything may have changed in a repository. */
  async function markEverything(repository: string): Promise<void> {
    await markEverythingMany([repository]);
  }

  /** Anything may have changed across many repositories, marked in one transaction. */
  async function markEverythingMany(repositories: string[]): Promise<void> {
    if (!repositories.length) return;
    const kinds = [...SAVED_KINDS];
    for (const repository of repositories) {
      for (const kind of kinds) detach(kind, repository);
    }
    await store.markSavedMany(source, kinds, repositories, now());
    for (const repository of repositories) {
      scheduleReread(repository, kinds.map((resource) => ({ resource, repository })));
    }
  }

  /** A repository went quiet, or was heard of for long enough. */
  function settled(key: string): void {
    const { timer, repository, changes, seen } = settling.get(key)!;
    clearTimeout(timer);
    settling.delete(key);
    due.set(key, { repository, changes: new Map([...(due.get(key)?.changes ?? []), ...changes]), seen });
    work();
  }

  /** Queue what is still marked: by a process that stopped, or after a re-read that failed. */
  async function rereadMarked(): Promise<void> {
    if (isLeaving()) return;
    const marked = await store.markedAnswers(source);
    if (isLeaving()) return;
    const active = new Set(marked.map((m) => repositoryKey(m.repository)));
    for (const key of failing.keys()) if (!active.has(key)) failing.delete(key);
    for (const { repository } of marked) {
      const key = repositoryKey(repository);
      if (settling.has(key) || due.has(key) || now() < (failing.get(key) ?? 0) || github.limited(repository)) continue;
      due.set(key, { repository, changes: new Map() });
    }
    if (due.size) work();
  }

  async function checkDeliveries(): Promise<void> {
    try {
      while (!isLeaving() && (pendingRuns.size || due.size)) {
        if (pendingRuns.size) await checkPendingRuns();
        if (isLeaving() || !due.size) continue;
        const batch = [...due.entries()];
        due.clear();
        await runPool(batch, CONCURRENCY, async ([key, next]) => {
          if (isLeaving()) return false;
          try {
            await reread(key, next);
          } catch (err) {
            log.error("Acting on deliveries failed", { repository: next.repository, error: err });
          }
        });
      }
    } catch (err) {
      log.error("Acting on deliveries failed", { error: err });
    } finally {
      checking = undefined;
    }
  }

  async function checkPendingRuns(): Promise<void> {
    const batch = [...pendingRuns.entries()];
    pendingRuns.clear();
    let checked = false;
    await runPool(batch, CONCURRENCY, async ([id, repository]) => {
      if (isLeaving()) return false;
      try {
        const attempt = await store.openRun(repository, id);
        const deployment = attempt ? null : await store.openDeployment(repository, id);
        if (!attempt && !deployment) return;
        await (attempt ? scheduler.checkRun(attempt) : scheduler.checkDeployment(deployment!));
        checked = true;
      } catch (err) {
        log.error("Checking pending run failed", { repository, runId: id, error: err });
      }
    });
    if (checked) await publish();
  }

  /**
   * Read a repository's marked answers again, then tell open pages there is something new to read. Another caller may
   * have read some of them since; pages are told all the same. One that fails stays marked, for a later tick to read and tell of.
   */
  async function reread(key: string, { repository, changes, seen }: Reread): Promise<void> {
    if (isLeaving()) return;
    const leads = await store.leads();
    if (isLeaving()) return;
    if (leads && github.limited(repository)) return;
    // One the App has left can't be read, and its mark would have it tried for good.
    if (leads && (await github.canonicalRepository(repository).catch(() => repository)) === null) {
      failing.delete(key);
      return store.unmark(repository);
    }
    if (isLeaving()) return;
    const marked = leads ? await store.markedAnswersFor(source, repository) : [];
    const results = await Promise.allSettled(marked.map((m) => answerAbout(m.kind, m.repository)));
    const failed = marked.filter((_, i) => results[i]!.status === "rejected").map((m): string => m.kind);
    if (failed.length) failing.set(key, failing.has(key) ? now() + MINUTE_MS : now());
    else failing.delete(key);
    const told = [...changes.values()];
    // One marked by an earlier change, which could not be read then, is news too.
    for (const { kind } of marked) if (!told.some((c) => c.resource === kind)) told.push({ resource: kind, repository });
    const readable = told.filter((c) => !failed.includes(c.resource));
    if (readable.length) await publish(readable.map((c) => ({ ...c, ...(seen && { seen }) })));
  }

  /** The events the App sends, as GitHub says now. */
  async function readEvents() {
    const view = webhookEventsView(await github.appEvents());
    await store.recordEveryEvent(view.events.every((e) => e.late === null));
    return view;
  }

  /**
   * GitHub sends a delivery once, so one that failed, as each does while Pipeline restarts, is found in GitHub's list
   * of them: when a copy takes on the background work, then every `DELIVERIES_EVERY_MS` while the webhook is on, or
   * after a minute when the last catch-up failed.
   */
  async function catchUp(): Promise<void> {
    if (isLeaving()) return;
    const hook = await store.getWebhook();
    const interval = hook?.catchUp?.error ? MINUTE_MS : DELIVERIES_EVERY_MS;
    const isDue = hook && (!hook.caughtUp || !hook.catchUp || Math.abs(now() - hook.catchUp.at) >= interval);
    // What it finds can be about any repository, so it waits while any is limited.
    if (!isDue || catching || github.limited() || isLeaving()) return;
    try {
      await (catching = github.countAs("webhook", () => findMissed(hook)));
    } catch (err) {
      log.error("Catching up on webhook deliveries failed", { error: err });
    } finally {
      catching = undefined;
      await publish();
    }
  }

  /**
   * Have what the deliveries failed since the last look were about read again. When they can't all be known, that is
   * every repository, once: a list that still can't be read a look later says nothing new.
   */
  async function findMissed({ secret, catchUp: last }: WebhookRow): Promise<void> {
    if (isLeaving()) return;
    const found: CatchUp = { at: now(), copy: store.copy, error: null, failed: 0, everything: null, seen: last?.seen ?? null, reachedAt: last?.reachedAt ?? null };
    let missed: string[] | null = null;
    try {
      const { deliveries, newest, reached } = await github.deliveriesSince(found.seen, found.reachedAt === null ? 1 : DELIVERY_PAGES);
      if (isLeaving()) return;
      await readEvents();
      if (isLeaving()) return;
      const failed = deliveries.filter((d) => !d.received);
      // Read to its end, the list holds all there was since a look no older than what GitHub keeps.
      const gap = reached === "limit" || (reached === "end" && found.at - (found.reachedAt ?? 0) >= DELIVERIES_KEPT_MS);
      if (gap || failed.some((d) => madeStale(d.event, null, null, null).length)) {
        await installedChanged();
        await publish();
      }
      if (isLeaving()) return;
      const about = await Promise.all([...new Set(failed.flatMap((d) => d.repositoryId ?? []))].map((id) => github.repositoryById(id)));
      const known = about.filter((r) => r !== null);
      found.failed = failed.length;
      found.everything = found.reachedAt === null ? "first" : gap ? "gap" : known.length < about.length ? "unknown" : null;
      if (!found.everything) missed = known;
      Object.assign(found, { seen: newest, reachedAt: found.at });
    } catch (err) {
      found.error = (err as Error).message;
      log.warn("Catching up on webhook deliveries failed", { error: err });
      if (last?.error) missed = [];
    }
    // Turned off or given a new secret meanwhile, it is a webhook this says nothing of. After a pause another copy may have looked.
    if (isLeaving() || (await store.getWebhook())?.secret !== secret || !(await store.leads())) return;
    await markEverythingMany(missed ?? (await store.knownRepositories(source)));
    await store.recordCatchUp(secret, found);
    if (found.failed) log.info("Found failed webhook deliveries", { failed: found.failed, repositories: missed });
  }

  /** Check the exact bytes before decoding any field, including on a replay. */
  async function signedBody(req: Request, secrets: string[], apple: boolean, expectedId?: string, clientKey?: string) {
    const limit = webhookLimit(apple);
    if (Number(req.headers.get("content-length")) > limit) throw new HttpError(413, { error: "Payload too large" });
    const body = Buffer.from(await req.arrayBuffer());
    if (body.length > limit) throw new HttpError(413, { error: "Payload too large" });
    const given = Buffer.from(req.headers.get(apple ? "x-apple-signature" : "x-hub-signature-256") ?? "");
    const valid = secrets.some(secret => {
      const mac = createHmac("sha256", secret).update(body).digest("hex");
      const expected = Buffer.from((apple ? "hmacsha256=" : "sha256=") + mac);
      return given.length === expected.length && timingSafeEqual(given, expected);
    });
    if (!valid) {
      if (!apple && clientKey !== undefined) {
        const retry = webhookLimiter.take(clientKey);
        if (retry !== null) throw new HttpError(429, { error: "Too many requests" }, { "Retry-After": String(retry) });
      }
      log.warn("Webhook delivery rejected", { reason: "signature" });
      throw new HttpError(401, { error: "Invalid signature" });
    }
    const digest = createHash("sha256").update(body).digest("hex");
    const identity = apple ? digest : req.headers.get("x-github-delivery");
    const id = identity && createHash("sha256").update(new URL(req.url).pathname + "\0" + identity).digest("hex");
    if (expectedId !== undefined && id !== expectedId) throw new HttpError(400, { error: "Wrong delivery identity" });
    let payload;
    try {
      payload = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));
    } catch {
      throw new HttpError(400, { error: apple ? "Invalid Apple event" : "Payload is not JSON; set the webhook's content type to application/json" });
    }
    return { payload, digest, id };
  }

  /** Both transports use the same receipt. Never commit it separately from the work it covers. */
  async function acceptDelivery({ id, digest }: { id: string | null; digest: string }, apply: () => Promise<void>) {
    return store.locked(async () => {
      // Legacy direct callers without a GitHub delivery ID can still send distinct, identical events.
      if (id) {
        const state = await store.receiveWebhook(id, digest);
        if (state === "conflict") throw new HttpError(409, { error: "Delivery body changed" });
        if (state === "duplicate") return false;
      }
      await apply();
      return true;
    });
  }

  async function appleDelivery(req: Request, appId: string, expectedId?: string) {
    // A signing change may have committed before this copy heard its notification.
    const fixed = givenApple.find(a => a.appId === appId);
    if (!fixed && !trustedApps.some(a => a.appId === appId && !serverApp(a))) return json({ error: "Unknown app" }, 404);
    const saved = fixed ? null : await store.getConnections();
    const app = fixed ?? (saved && connectedApps(unseal(saved, operatorToken) ?? {}, trustedApps)
      .find(a => a.appId === appId));
    if (!app || !app.webhookSecrets.length) return json({ error: "Unknown app" }, 404);
    for (const secret of app.webhookSecrets) log.addSecret(secret);
    const signed = await signedBody(req, app.webhookSecrets, true, expectedId);
    const wake = madeStale({ apple: signed.payload?.data }, app.repository).length > 0;
    const fresh = await acceptDelivery(signed, async () => {
      if (!fixed && await store.getConnections() !== saved) throw new HttpError(409, { error: "Connections changed, retry" });
      if (wake) await store.wakeApple(app, signed.digest);
    });
    if (fresh && wake) await publish();
    return new Response(null, { status: wake ? 202 : 204 });
  }

  async function delivery(req: Request, expectedId?: string, clientKey?: string): Promise<Response> {
    const hook = await store.getWebhook();
    if (!hook) return json({ error: "The webhook is not set up" }, 404);
    log.addSecret(hook.secret);
    const signed = await signedBody(req, [hook.secret], false, expectedId, clientKey);
    const payload: Delivery = signed.payload;
    const name = payload?.repository?.full_name;
    const repository = typeof name === "string" ? name : null;
    const event = req.headers.get("x-github-event") ?? "unknown";
    let changes: Change[] = [];
    const fresh = await acceptDelivery(signed, async () => {
      const current = await store.getWebhook();
      if (current?.secret) log.addSecret(current.secret);
      if (current?.secret !== hook.secret) throw new HttpError(401, { error: "Invalid signature" });
      changes = madeStale(event, repository, payload, repository ? ((await store.savedRelease(source, repository)) as SavedRelease | null) : null);
      if (repository) {
        github.invalidateReads(repository);
        if (changes.length) await markChanged(repository, changes);
      }
      await store.recordDelivery(event, repository, now());
      if (changes.some(c => c.resource === "installed")) await installedChanged();
    });
    if (fresh) {
      const seen = repository && changes.length ? scheduleReread(repository, changes) : undefined;
      const run = changes.find(c => c.id)?.id;
      if (repository && run) await queueRun(repository, run);
      await publish();
      seen?.(revision());
    }
    return new Response(null, { status: 204 });
  }

  function receive(req: Request, path: string, expectedId?: string, clientKey?: string) {
    return path === WEBHOOK_PATH ? github.countAs("webhook", () => delivery(req, expectedId, clientKey))
      : appleDelivery(req, path.slice(APPLE_PATH.length), expectedId);
  }

  function cancelSettling(): void {
    for (const { timer } of settling.values()) clearTimeout(timer);
    settling.clear();
    due.clear();
    pendingRuns.clear();
  }

  async function drain(): Promise<void> {
    if (isLeaving()) {
      cancelSettling();
    } else {
      for (const key of settling.keys()) settled(key);
    }
    await checking;
  }

  function clearFailure(repository: string): void {
    failing.delete(repositoryKey(repository));
  }

  function close(): void {
    cancelSettling();
  }

  return {
    markEverything,
    rereadMarked,
    readEvents,
    catchUp,
    receive,
    clearFailure,
    cancelSettling,
    drain,
    close,
  };
}

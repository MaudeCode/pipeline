// @ts-check
// Page lifecycle: SSE live updates, review-count sync, connection status banner, visibility/bfcache recovery, and adaptive polling.
import { tick } from "../ui/elements.js";
import { notify } from "../ui/notify.js";
import { firstView } from "./cache.js";
import { startRail } from "./duo.js";
import { sameName } from "./format.js";
import { abortDeparture, api, currentDeparture, resetDeparture } from "./http.js";

/** @typedef {{ resource: string, repository?: string, id?: number, seen?: string }} Change `seen` is a revision: an answer at least that new shows the change already. */
/** @typedef {import("./http.js").FullRead} FullRead */

let revision = "";
let pageName = "";

/** The newest full read. Its revisions are those its requests arrived at, "" for one that failed and may yet succeed. */
let full = /** @type {FullRead | null} */ (null);

/** Whether everything a full read got is at least as new as `wanted`. Revisions count the changes to one database, so those of two cannot be compared.
 * @param {FullRead | null} read @param {string} wanted */
function asNewAs(read, wanted) {
  const [database, count] = wanted.split(":");
  return Boolean(read?.revisions.length) && read?.revisions.every((r) => r.startsWith(`${database}:`) && Number(r.split(":")[1]) >= Number(count));
}

/** @param {Change} change */
function relevant({ resource, repository, id }) {
  if (resource === "attempts") {
    if (pageName === "schedules") return true;
    if (pageName !== "history") return false;
    const selected = new URLSearchParams(location.search).get("schedule");
    return !selected || id === undefined || String(id) === selected;
  }
  if (resource === "schedules") return pageName === "schedules" || pageName === "history";
  if (resource === "feature-flags") return pageName === "releases" || pageName === "feature-flags";
  if (resource === "release") return pageName === "releases";
  if (resource === "distribution") return pageName === "releases" || pageName === "connections";
  if (resource === "runs" || resource === "run") {
    const selected = new URLSearchParams(location.search).get("repository");
    return pageName === "runs" && (!selected || !repository || sameName(selected, repository));
  }
  return pageName === resource;
}

/** @type {((count: number) => void) | undefined} */
let onReview;

/** Keep the shared sidebar, the Duo rail that reads it and the History shortcut in step.
 * @param {{ reviewCount?: number, reviewTitle?: string }} data */
function updateReview({ reviewCount, reviewTitle }) {
  if (reviewCount === undefined) return;
  const link = document.querySelector('.side nav a[href="/history"]');
  if (!link) return;
  const badge = /** @type {HTMLElement | null} */ (link.querySelector(".nav-count"));
  if (!reviewCount) badge?.remove();
  else {
    const count = String(reviewCount);
    const srText = " waiting for review";
    const title = reviewTitle ?? "";
    if (badge?.dataset.count !== count || badge?.textContent !== `${count}${srText}` || badge?.getAttribute("title") !== title) {
      const node = badge ?? document.createElement("b");
      node.className = "nav-count";
      node.dataset.count = count;
      node.setAttribute("title", title);
      const sr = document.createElement("span");
      sr.className = "sr-only";
      sr.textContent = srText;
      node.replaceChildren(count, sr);
      if (!badge) {
        if (link.lastChild?.nodeType !== Node.TEXT_NODE || !link.lastChild.textContent?.endsWith(" ")) link.append(" ");
        link.append(node);
      }
    }
  }
  onReview?.(reviewCount);
}

/** @type {ReturnType<typeof setTimeout> | undefined} */
let pendingNotice;
const RECONNECT_MIN_MS = 5_000;
const RECONNECT_MAX_MS = 30_000;
/** @type {ReturnType<typeof setTimeout> | undefined} */
let reconnectTimer;
let reconnectDelay = RECONNECT_MIN_MS;
let synced = false;
/** Whether the server says webhooks are working. While they are, and the stream is connected, it tells of every change. */
let webhooks = false;
let onTold = () => {};

/** @param {boolean} connected @param {boolean} [working] What the server last said when left out. */
function hearing(connected, working = webhooks) {
  synced = connected;
  webhooks = working;
  onTold();
}

function connection(/** @type {string} */ message) {
  clearTimeout(pendingNotice);
  notify(document.hidden || leaving ? "" : message, false, retryLive);
}

async function retryLive() {
  if (document.hidden || leaving) return;
  if (!synced) {
    clearTimeout(reconnectTimer);
    reconnectTimer = undefined;
    reconnectDelay = RECONNECT_MIN_MS;
    events?.close();
    events = null;
    connection("Reconnecting…");
    listen();
  }
  await refresh(undefined, true);
}

function stopListening() {
  clearTimeout(reconnectTimer);
  reconnectTimer = undefined;
  events?.close();
  events = null;
  hearing(false);
  connection("");
}

/** The stream opens by saying what changed since `revision`, across a restart too, or not saying when that is too long ago: then everything is read. */
function listen() {
  if (events || document.hidden || leaving) return;
  clearTimeout(reconnectTimer);
  reconnectTimer = undefined;
  synced = false;
  if (!document.getElementById("live-status")) pendingNotice = setTimeout(() => connection("Live updates delayed"), 5_000);
  const stream = (events = new EventSource(`/api/events?scoped=1&since=${encodeURIComponent(revision)}`));
  stream.addEventListener("sync", (event) => {
    if (events !== stream) return;
    reconnectDelay = RECONNECT_MIN_MS;
    const sync = JSON.parse(/** @type {MessageEvent} */ (event).data);
    updateReview(sync);
    const current = sync.revision;
    const changes = /** @type {Change[] | undefined} */ (sync.changes?.filter(relevant));
    const known = changes?.length === 0;
    const read = full;
    revision = current;
    hearing(true, sync.webhooks);
    const missed = () => !known && !asNewAs(read, current);
    if (refreshError || missed()) connection("Catching up…");
    else if (!refreshing) connection("");
    // The read on return began before the stream connected, and may turn out to be as new. So may what it left loading in the pane.
    void Promise.resolve(refreshing).then(async () => {
      // A matching revision may have reached the stream while its HTTP read failed. A read that fails after this one is not retried here.
      const failed = refreshError;
      if (!failed && !known) await paneRead?.();
      // A full read that began since then covers this.
      if (events !== stream || full !== read || !(failed || missed())) return;
      connection("Catching up…");
      // What that read failed to get may be none of what changed.
      void refresh(failed || read?.revisions.includes("") ? undefined : changes);
    });
  });
  stream.addEventListener("change", (event) => {
    if (events !== stream) return;
    const data = JSON.parse(/** @type {MessageEvent} */ (event).data);
    updateReview(data);
    hearing(synced, data.webhooks);
    if (!Array.isArray(data.changes) || data.previous !== revision) {
      revision = data.revision;
      void refresh();
      return;
    }
    revision = data.revision;
    const changes = data.changes.filter(relevant);
    if (changes.length) void refresh(changes);
  });
  stream.addEventListener("error", () => {
    // The browser retries a dropped stream by itself. It gives up on an error response
    // (signed out, or the proxy's 503 during a rollout): refresh() shows why, then listen again.
    if (events !== stream) return;
    hearing(false);
    connection("Reconnecting…");
    if (stream.readyState !== EventSource.CLOSED) return;
    if (events === stream) events = null;
    if (document.hidden || leaving) return;
    void refresh();
    const base = reconnectDelay;
    reconnectDelay = Math.min(reconnectDelay * 2, RECONNECT_MAX_MS);
    clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = undefined;
      listen();
    }, Math.round(base * (0.8 + Math.random() * 0.2)));
  });
}

/**
 * The page's one event stream. Only a visible page holds it: a browser allows a site a handful of connections
 * over HTTP/1.1, so a stream kept by every background tab would leave none for the tab in front.
 * @type {EventSource | null}
 */
let events = null;

/**
 * Leaving the page ends its requests in flight here, before the browser cuts them off and reports each as a
 * failure. `leaving` tells such an ending from a fault.
 */
let leaving = false;
addEventListener("pagehide", () => {
  leaving = true;
  stopListening();
  abortDeparture();
  // Fetches cut off on departure deliberately never resolve. A restored page needs a new refresh slot.
  refreshing = null;
  full = null;
  resuming = null;
  refreshAgain = freshAgain = false;
  queued.clear();
});
addEventListener("pageshow", () => {
  leaving = false;
  resetDeparture();
});

/** @type {(changes?: Change[], fresh?: boolean, read?: FullRead | null) => Promise<void>} */
let loadPage;
/** @type {(() => Promise<unknown> | undefined) | undefined} */
let paneRead;

let refreshing = /** @type {Promise<void> | null} */ (null);

/** A full read subsumes queued changes. Otherwise retain every affected resource until the next read. */
let refreshAgain = false;
/** Whether that full read is one a person asked for. */
let freshAgain = false;
/** @type {Map<string, Change>} */
const queued = new Map();

let refreshError = "";

/** Reload the page's lists; calls during a reload run once after it. An error stays shown until a later reload succeeds.
 * @param {Change[]} [changes]
 * @param {boolean} [fresh] A person asked: have the server read GitHub rather than answer with what it saved. */
export async function refresh(changes, fresh = false) {
  if (refreshing) {
    if (fresh) freshAgain = true;
    if (!changes) refreshAgain = true;
    else if (!refreshAgain) for (const change of changes) queued.set(JSON.stringify(change), change);
    return;
  }
  // Someone who came back to the page read this before the server told of it.
  if (!refreshError) changes = changes?.filter((c) => !c.seen || !asNewAs(full, c.seen));
  if (changes && !changes.length) return;
  const generation = currentDeparture();
  const read = changes ? null : (full = { revisions: [] });
  const pending = loadPage(changes, fresh, read).then(
    () => {
      if (generation.signal.aborted) return;
      if (refreshError && document.getElementById("status")?.textContent === refreshError) notify("");
      refreshError = "";
      if (synced && !refreshAgain && !queued.size) connection("");
    },
    (err) => {
      if (generation.signal.aborted) return;
      refreshError = err.message;
      if (synced) connection("Updates delayed");
      notify(refreshError, true);
    },
  );
  refreshing = pending;
  await pending;
  if (pending !== refreshing) return;
  refreshing = null;
  if (refreshAgain || queued.size) {
    const next = refreshAgain ? undefined : [...queued.values()];
    const asked = freshAgain;
    refreshAgain = freshAgain = false;
    queued.clear();
    void refresh(next, asked);
  }
}

/** Retry only writes with a server-side receipt. Never rebase an operator's decision onto a newer revision.
 * @param {string} path @param {object} change */
export async function saveRevision(path, change) {
  const body = { ...change, requestId: crypto.randomUUID() };
  try {
    try {
      return await api("POST", path, body);
    } catch (error) {
      if (!/** @type {any} */ (error).uncertain) throw error;
      return await api("POST", path, body);
    }
  } finally {
    await refresh();
  }
}

/** A restored page can report both pageshow and visibilitychange while the same read is pending. */
let resuming = /** @type {Promise<void> | null} */ (null);
function resume() {
  if (leaving || document.hidden || resuming) return;
  listen();
  const pending = refresh();
  resuming = pending;
  void pending.finally(() => {
    if (resuming === pending) resuming = null;
  });
}

/**
 * Fill in the shared shell and keep the page live with its own load function. Returns the data the
 * page arrived with, so its first paint needs no request.
 * @param {(changes?: Change[], fresh?: boolean, read?: FullRead | null) => Promise<void>} load
 * @param {(count: number) => void} [review]
 * @param {() => Promise<unknown> | undefined} [detailRead] Independent pane work started by the page loader.
 * @returns {any}
 */
export function start(load, review, detailRead) {
  onReview = review;
  const navCount = /** @type {HTMLElement | null} */ (document.querySelector('.side nav a[href="/history"] .nav-count'));
  review?.(Number.parseInt(navCount?.dataset.count ?? navCount?.textContent ?? "", 10) || 0);
  loadPage = load;
  paneRead = detailRead;
  startRail(async () => {
    // Join an existing read and its queued full refresh before ending the native indicator.
    const previous = detailRead?.();
    const pending = refreshing;
    await refresh(undefined, true);
    if (pending) {
      await pending;
      await refreshing;
    }
    // Keep the indicator up for new pane work without blocking later live or resume reads.
    const detail = detailRead?.();
    if (detail !== previous) await detail;
  });
  const first = firstView();
  revision = first.revision;
  pageName = first.page;
  clearTimeout(reconnectTimer);
  reconnectTimer = undefined;
  reconnectDelay = RECONNECT_MIN_MS;
  // A profile picture that will not load gives way to the person's initials.
  const picture = /** @type {HTMLImageElement | null} */ (document.querySelector(".avatar img"));
  const lost = () => picture?.replaceWith(picture.dataset.initials ?? "");
  if (picture?.complete && !picture.naturalWidth) lost();
  else picture?.addEventListener("error", lost);
  listen();
  // A suspended home-screen app can return before its event stream reconnects.
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) {
      stopListening();
      resuming = null;
    } else resume();
  });
  window.addEventListener("pageshow", (event) => {
    if (event.persisted) resume();
  });
  tick();
  return first;
}

/** Runs still queued or in progress are read again this often while the page is visible. */
const FOLLOW_MS = 10_000;

const IDLE_MS = 60_000;
const MAX_IDLE_MS = 4 * IDLE_MS;

/** One timer for active steps and idle discovery. An unrelated event cannot postpone a pending poll. Idle discovery
 * stops while the server tells of every change, unless something on the page could not be read.
 * @param {(changes?: Change[], fresh?: boolean, read?: FullRead | null) => Promise<boolean>} read
 * @param {() => boolean} [incomplete] Whether what the last read got is missing something GitHub or the server failed to give.
 */
export function following(read, incomplete = () => false) {
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer;
  let active = false;
  let failed = false;
  let delay = IDLE_MS;

  function stop() {
    clearTimeout(timer);
    timer = undefined;
    delay = IDLE_MS;
  }
  document.addEventListener("visibilitychange", () => { if (document.hidden) stop(); });
  window.addEventListener("pagehide", stop);

  function schedule() {
    if (synced && webhooks && !active && !failed && !incomplete()) return stop();
    if (timer !== undefined || document.hidden || leaving) return;
    timer = setTimeout(() => {
      timer = undefined;
      if (document.hidden || leaving) return;
      if (!active) delay = Math.min(delay * 2, MAX_IDLE_MS);
      void refresh([{ resource: "poll" }]);
    }, active ? FOLLOW_MS : delay);
  }

  onTold = schedule;
  return async (/** @type {Change[] | undefined} */ changes = undefined, fresh = false, /** @type {FullRead | null} */ fullRead = null) => {
    const generation = currentDeparture();
    failed = true;
    try {
      const next = await read(changes, fresh, fullRead);
      if (generation.signal.aborted) return;
      if (next !== active) stop();
      active = next;
      failed = false;
    } finally {
      if (!generation.signal.aborted) schedule();
    }
  };
}

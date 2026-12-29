// @ts-check
// HTTP client for API requests and selection-scoped read cancellation.

/**
 * Revisions observed by an in-flight full read; "" marks a request that failed and may yet succeed.
 * @typedef {{ revisions: string[] }} FullRead
 * @typedef {AbortSignal | { signal?: AbortSignal, read?: FullRead | null }} ReadOptions
 */

let departure = new AbortController();

/** The AbortController for requests belonging to the current page visit. */
export const currentDeparture = () => departure;

/** Abort in-flight requests as the page hides. */
export const abortDeparture = () => {
  departure.abort();
};

/** Start a fresh request lifetime when a page is restored from bfcache. */
export const resetDeparture = () => {
  if (departure.signal.aborted) departure = new AbortController();
};

/**
 * @param {string} method
 * @param {string} path
 * @param {unknown} [body]
 * @param {ReadOptions} [obsolete] Only GET requests can be superseded or tracked as a full read.
 */
export async function api(method, path, body, obsolete) {
  const isSignal = obsolete instanceof AbortSignal;
  const signalOpt = isSignal ? obsolete : obsolete?.signal;
  const read = method === "GET" && !isSignal ? (obsolete?.read ?? null) : null;
  const lifetime = departure.signal;
  const signal = method === "GET" && signalOpt ? AbortSignal.any([lifetime, signalOpt]) : lifetime;
  try {
    const result = await request(method, path, body, signal, read);
    return signal.aborted ? cancelled() : result;
  } catch (err) {
    if (signal.aborted) return cancelled();
    // Pages show some failures in place, so the load that asked may still succeed.
    if (/** @type {any} */ (err).retryable !== false) read?.revisions.push("");
    throw err;
  }

  // A restored page starts its own refresh. Superseded reads in this document must release their slot.
  function cancelled() {
    return lifetime.aborted ? new Promise(() => {}) : null;
  }
}

/** @param {string} method @param {string} path @param {unknown} body @param {AbortSignal} signal @param {FullRead | null} read */
async function request(method, path, body, signal, read) {
  const answered = () => read?.revisions.push(res.headers.get("X-Scheduler-Revision") ?? "");
  const unavailable = (/** @type {string} */ why) => Object.assign(new Error(`Pipeline is unavailable (${why}), probably restarting. Try again in a moment.`), { uncertain: true, retryable: method === "GET" });
  /** @type {Response} */
  let res;
  try {
    res = await fetch(path, {
      method,
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal,
    });
  } catch {
    throw unavailable("no connection");
  }
  if (signal.aborted) return null;
  if (res.status === 401) {
    location.reload();
    throw new Error("Signed out");
  }
  if (!res.ok) {
    // During a rollout the proxy answers with an empty or plain-text body, not the API's JSON.
    const data = await res.json().catch(() => null);
    if (!data && res.status >= 502) throw unavailable(`HTTP ${res.status}`);
    const retryable = method === "GET" && data?.retryable !== false && (res.status >= 500 || res.status === 408 || res.status === 429);
    // A refusal that would only be repeated, such as a run that is gone, is an answer.
    if (!retryable) answered();
    throw Object.assign(new Error(data?.error ?? `HTTP ${res.status}`), { data, status: res.status, retryable, uncertain: res.status >= 500 });
  }
  answered();
  if (res.status === 204) return {};
  // A job log is the one plain-text answer.
  if (res.headers.get("content-type")?.startsWith("text/plain")) return res.text();
  // Headers can arrive before the connection drops. The server may already have committed the write.
  const result = await res.json().catch(() => { throw unavailable("incomplete response"); });
  // GitHub did not answer for some repositories, so the list may be missing what changed.
  if (result.unavailable?.length) read?.revisions.push("");
  return result;
}

/** Reads for one selection share a lifetime, independently of writes and other panes. */
export function readGroup() {
  let controller = new AbortController();
  return {
    /** @param {string} path @param {FullRead | null} [read] */
    get: (path, read = null) => api("GET", path, undefined, { signal: controller.signal, read }),
    cancel() {
      controller.abort();
      controller = new AbortController();
    },
  };
}

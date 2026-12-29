// Wait for the app to consume responses, including any row requests an inventory
// starts. Use after an action-specific signal, never as evidence the action ran.
// EventSource, the browser cache and unrelated traffic need no quiet period.
/** @param {import("playwright-core").Page} page */
export async function trackReads(page) {
  await page.addInitScript(() => {
    window.pendingReads = 0;
    window.readConcurrency = {};
    // A body reader resolves before the app can start dependent reads or arm
    // its next poll. Let those promise continuations run, even on a paused clock.
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = () => window.pendingReads--;
    window.fetch = new Proxy(window.fetch, {
      async apply(target, receiver, args) {
        const init = args[1];
        const rawUrl = String(args[0]);
        if (init?.method !== "GET" || !/^\/api\/(?:release-repositories|releases|runs)(?:[/?]|$)/.test(rawUrl)) {
          return Reflect.apply(target, receiver, args);
        }
        const pathname = rawUrl.split("?")[0] ?? rawUrl;
        const stats = (window.readConcurrency[pathname] ??= { active: 0, max: 0 });
        window.pendingReads++;
        stats.active++;
        if (stats.active > stats.max) stats.max = stats.active;
        let done = false;
        const finish = () => {
          if (!done) {
            // Decrement synchronous concurrency immediately on abort or response end
            // so a worker starting the next queued request is never double-counted.
            stats.active--;
            port2.postMessage(null);
          }
          done = true;
          init.signal?.removeEventListener("abort", finish);
        };
        if (init.signal?.aborted) finish();
        else init.signal?.addEventListener("abort", finish);
        try {
          const response = await Reflect.apply(target, receiver, args);
          if (response.status === 401 || response.status === 204) finish();
          else {
            for (const method of ["json", "text"]) {
              const read = response[method].bind(response);
              response[method] = () => read().finally(finish);
            }
          }
          return response;
        } catch (error) {
          finish();
          throw error;
        }
      },
    });
  });
}

/** @param {import("playwright-core").Page} page */
export async function readsFinished(page) {
  await page.waitForFunction(() => window.pendingReads === 0);
}

/** Peak synchronous in-flight GET concurrency recorded by `trackReads` for `pathname`.
 * @param {import("playwright-core").Page} page @param {string} pathname */
export function maxConcurrentReads(page, pathname) {
  return page.evaluate((path) => window.readConcurrency[path]?.max ?? 0, pathname);
}

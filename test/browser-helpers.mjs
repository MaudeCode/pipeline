import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { OPERATOR_TOKEN, within } from "./harness";

export const SCHEDULER_RAIL_SCRIPT = readFileSync(new URL("../ios/Scheduler/SchedulerRail.js", import.meta.url), "utf8");

/**
 * @typedef {object} Demo
 * @property {string} engine
 * @property {string} origin
 * @property {string} out
 * @property {[number, number][]} sizes
 * @property {import("playwright-core").Browser} browser
 * @property {import("playwright-core").BrowserContext} context
 * @property {import("playwright-core").Page} page
 * @property {import("./harness").Harness} h
 * @property {import("./fake-oidc").FakeOidc} idp
 * @property {() => Promise<string>} webhookSecret
 * @property {() => Promise<unknown>} atRest
 * @property {(selector: string) => Promise<boolean[]>} retainedAfterRefresh
 * @property {{id: number, name: string}} schedule
 * @property {number} nightlyId
 */

/** @template T @param {T | undefined | null} value */
export function required(value) {
  assert(value != null, "Expected a value from the demo world or page");
  return value;
}

/** @param {import("playwright-core").Locator} locator */
export async function box(locator) {
  const bounds = await locator.boundingBox();
  assert(bounds, `Expected ${locator} to be visible`);
  return bounds;
}

/** Everything that moves into place has arrived: no animation is left but those that run for as long as something loads or runs.
 * @param {import("playwright-core").Page} page */
export function atRest(page) {
  return page.waitForFunction(() => document.getAnimations().every((a) => a.effect?.getComputedTiming().iterations === Infinity));
}

/** Resize the viewport and wait until the page has heard of it: `reveal.js`'s sidebar state, any motion it starts, and a frame more for
 * what listens for the resize. Playwright counts the frames, as a page whose clock is paused gets none.
 * @param {import("playwright-core").Page} page @param {number} width @param {number} height */
export async function setViewport(page, width, height) {
  await page.setViewportSize({ width, height });
  await page.waitForFunction(({ width: w, height: h, seen }) => {
    const settled = () => {
      if (window.innerWidth !== w || window.innerHeight !== h) return false;
      if (document.getAnimations().some((a) => a.effect?.getComputedTiming().iterations !== Infinity)) return false;
      const side = document.querySelector(".side");
      if (!(side instanceof HTMLElement) || !side.checkVisibility()) return true;
      const tabBar = w <= 640 || h <= 480;
      if (!tabBar) {
        let stored = null;
        try { stored = localStorage.getItem("side"); } catch {}
        const expectedMode = stored ?? (w <= 1100 ? "rail" : "full");
        if (document.documentElement.dataset.side !== expectedMode) return false;
      }
      const expectedWidth = tabBar ? w : document.documentElement.dataset.side === "rail" ? 64 : 224;
      return Math.abs(side.getBoundingClientRect().width - expectedWidth) <= 1;
    };
    return settled() && seen.frames++ > 0;
  }, { width, height, seen: await page.evaluateHandle(() => ({ frames: 0 })) });
}

/** Resize the page as it stands through every size, narrow to wide, have `look` measure it and take its picture, unless `state` is null.
 * @param {Pick<Demo, "page" | "engine" | "out" | "sizes">} demo @param {string | null} state
 * @param {(width: number, height: number, at: string) => unknown} [look] `at` says where a failure was. */
export async function atEverySize({ page, engine, out, sizes }, state, look) {
  for (const [width, height] of sizes) {
    await setViewport(page, width, height);
    await look?.(width, height, [engine, width, state].filter(Boolean).join(" "));
    if (state) await page.screenshot({ path: `${out}/${engine}-${width}-${state}.png` });
  }
}

/** @param {import("playwright-core").Page} page @param {string} selector */
export function retainedAfterRefresh(page, selector) {
  return page.evaluate(async selector => {
    const script = document.querySelector('script[type="module"]');
    if (!(script instanceof HTMLScriptElement)) throw new Error("Missing page module");
    const { refresh } = await import(new URL("./lib/api.js", script.src).href);
    const row = document.querySelector(selector);
    const option = document.querySelector(".popover-panel select option");
    await refresh();
    return [row === document.querySelector(selector), option === document.querySelector(".popover-panel select option")];
  }, selector);
}

/** Submit the operator token on `/login` and wait for the redirect to `/`.
 * @param {import("playwright-core").Page} page @param {string} origin @param {string} [token] */
export async function signInPage(page, origin, token = OPERATOR_TOKEN) {
  // With Pocket ID configured a fresh browser goes to the provider; the manual-login URL keeps the operator token.
  await page.goto(`${origin}/login`);
  await page.locator("#token").fill(token);
  await Promise.all([page.waitForURL(`${origin}/`), page.getByRole("button", { name: "Sign in", exact: true }).click()]);
}

/** A blank page with the operator's session and its real event stream held pending. The case opens the page it is about, so none pays for another.
 * @param {import("playwright-core").BrowserContext} context @param {Promise<import("./harness").Harness>} serving @param {string} origin */
export async function openSignedInPage(context, serving, origin) {
  const [page] = await Promise.all([
    context.newPage(),
    serving.then(h => h.signIn()).then(({ cookie }) => {
      const [name = "", value = ""] = cookie.split("=");
      return context.addCookies([{ name, value, url: origin }]);
    }),
  ]);
  await page.route("**/api/events*", () => {});
  return page;
}

/** The context menu that is open. @param {import("playwright-core").Page} page */
export const openMenu = page => page.locator('[role="menu"]:popover-open');

/** Right-click `target`, which opens its menu. @param {import("playwright-core").Locator} target */
export async function openMenuOn(target) {
  await target.click({ button: "right" });
  const menu = openMenu(target.page());
  await menu.waitFor();
  return menu;
}

/** Choose an action from the menu of `target`. @param {import("playwright-core").Locator} target @param {string} name */
export async function chooseFrom(target, name) {
  const menu = await openMenuOn(target);
  await menu.getByRole("menuitem", { name, exact: true }).click();
  await menu.waitFor({ state: "hidden" });
}

/** Keep what the page copies, as reading the clipboard needs a permission WebKit has not. Call it after every load.
 * @param {import("playwright-core").Page} page */
export async function captureCopies(page) {
  const copied = await page.evaluateHandle(() => {
    const copied = /** @type {string[]} */ ([]);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (/** @type {string} */ text) => void copied.push(text) } });
    return copied;
  });
  return () => copied.evaluate(texts => texts.at(-1));
}

/** Wait for the page's `/api/events` EventSource response.
 * @param {import("playwright-core").Page} page */
export function waitForEvents(page) {
  return page.waitForResponse(r => new URL(r.url()).pathname === "/api/events");
}

/** Toggle `document.hidden` (when `visible` is given) and dispatch `visibilitychange`.
 * @param {import("playwright-core").Page} page @param {boolean} [visible] */
export function setVisibility(page, visible) {
  return page.evaluate((shown) => {
    if (shown !== undefined) {
      Object.defineProperty(document, "hidden", { configurable: true, get: () => !shown });
    }
    document.dispatchEvent(new Event("visibilitychange"));
  }, visible);
}

/** Install Playwright's fake clock starting at `startMs` and pause it `pauseAfterMs` later.
 * @param {import("playwright-core").Page} page @param {number} [startMs] @param {number} [pauseAfterMs] */
export async function installPausedClock(page, startMs = Date.now(), pauseAfterMs = 1_000) {
  await page.clock.install({ time: new Date(startMs) });
  await page.clock.pauseAt(new Date(startMs + pauseAfterMs));
}

/** Intercept matching requests with a deterministic promise gate (no wall-clock waits).
 * `route` is the first intercepted `Route`, and fails naming `url` when no such request comes. With `{ holdAll: true }`, pauses all matching requests
 * until `release()` is called, then continues them.
 * @param {import("playwright-core").Page} page
 * @param {string | RegExp | ((url: URL) => boolean)} url
 * @param {{ keepRouting?: boolean, holdAll?: boolean }} [opts] */
export async function holdRoute(page, url, opts = {}) {
  const captured = /** @type {PromiseWithResolvers<import("playwright-core").Route>} */ (Promise.withResolvers());
  const gate = /** @type {PromiseWithResolvers<void>} */ (Promise.withResolvers());
  let seen = false;
  let released = false;
  /** @type {import("playwright-core").Route | undefined} */
  let currentRoute;
  if (opts.holdAll) {
    await page.route(url, async route => {
      if (!seen) {
        seen = true;
        captured.resolve(route);
      }
      await gate.promise;
      await route.continue().catch(() => {});
    });
  } else if (opts.keepRouting) {
    await page.route(url, route => {
      if (seen || released) return route.continue();
      seen = true;
      currentRoute = route;
      captured.resolve(route);
    });
  } else {
    await page.route(url, route => {
      seen = true;
      if (released) return route.continue();
      currentRoute = route;
      captured.resolve(route);
    }, { times: 1 });
  }
  const release = async () => {
    released = true;
    gate.resolve();
    if (!opts.holdAll && currentRoute) {
      const route = currentRoute;
      currentRoute = undefined;
      await route.continue().catch(() => {});
    }
  };
  return {
    get route() {
      const route = within(captured.promise, `a request to ${url}`, 30_000);
      route.catch(() => {}); // a caller that never awaits it has not failed
      return route;
    },
    release,
  };
}

/** Read and parse the embedded `<script id="first-view">` JSON from the current page or a fetched `path`.
 * @param {import("playwright-core").Page} page @param {string} [path] */
export function firstView(page, path) {
  return page.evaluate(async (target) => {
    const doc = target
      ? new DOMParser().parseFromString(await (await fetch(target)).text(), "text/html")
      : document;
    const text = doc.getElementById("first-view")?.textContent;
    if (!text) throw new Error("Missing #first-view script");
    return JSON.parse(text);
  }, path);
}

/** Install the real `SchedulerRail.js` bridge inside a Playwright page with a mocked WebKit message handler.
 * @param {import("playwright-core").Page} page @param {RailPosition | null} [position] */
export async function installRailPage(page, position = null) {
  await page.addInitScript({ content: `
    window.webkit = { messageHandlers: { schedulerRail: { postMessage(state) {
      if (state.position) {
        window.railPosition = state.position;
        window.railPositionCount = (window.railPositionCount || 0) + 1;
      } else if (typeof state.refreshing === "boolean") window.refreshing = state.refreshing;
      else window.railState = state;
    } } } };
    ${SCHEDULER_RAIL_SCRIPT}
    window.schedulerDuo.activate(1, ${JSON.stringify(position)});
  ` });
}

/** Evaluate the real `SchedulerRail.js` bridge in-process against a mocked WebKit message handler. */
export function createRailBridge() {
  /** @type {unknown[]} */
  const messages = [];
  const win = { webkit: { messageHandlers: { schedulerRail: { postMessage: (/** @type {unknown} */ message) => void messages.push(message) } } } };
  const bridge = new Function("window", `${SCHEDULER_RAIL_SCRIPT}\nreturn window.schedulerDuo;`)(win);
  return { bridge, messages };
}

/** Track recent navigations and page errors on a page so failures report where the page stopped.
 * @param {import("playwright-core").Page} page */
export function trackPageDiagnostics(page) {
  const trail = /** @type {string[]} */ ([]);
  /** @param {string} line */
  const went = line => void (trail.push(line) > 12 && trail.shift());
  page.on("response", response => response.request().isNavigationRequest() && went(`${response.status()} ${response.url()}`));
  page.on("requestfailed", request => request.isNavigationRequest() && went(`failed ${request.url()}: ${request.failure()?.errorText}`));
  const errors = /** @type {string[]} */ ([]);
  // WebKit reports a request that navigation cut off as a page error ("… due to access control checks"). The
  // app ends its own requests on leaving, but the browser can get there first; that is not a fault in the page.
  const cutOff = /due to access control checks/;
  page.on("pageerror", error => cutOff.test(error.message) || errors.push(`${new URL(page.url()).pathname}: ${error.message}`));
  return {
    assertClean: () => assert.deepEqual(errors, [], "No browser errors"),
    /** @param {Error} error @param {string} engine @param {string} group @param {string} out */
    annotateFailure: async (error, engine, group, out) => {
      await page.screenshot({ path: `${out}/${engine}-${group}-failed.png` }).catch(() => {});
      const shows = await page.locator("body").innerText({ timeout: 2_000 }).catch(() => "");
      error.message += `\n${engine} ${group} stopped at ${page.url()}\nshowing: ${shows.replace(/\s+/g, " ").slice(0, 200)}\nlast navigations:\n  ${trail.join("\n  ")}`;
    },
  };
}

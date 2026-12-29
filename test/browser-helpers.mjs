import assert from "node:assert/strict";
import { OPERATOR_TOKEN } from "./harness";

/**
 * @typedef {object} Demo
 * @property {string} engine
 * @property {string} origin
 * @property {string} out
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

/** Sign in with the operator token on a page whose real event stream is held pending.
 * @param {import("playwright-core").Page} page @param {string} origin */
export async function signInDemoPage(page, origin) {
  // Hold the real event stream pending: return must refresh even before it reconnects.
  await page.route("**/api/events*", () => {});
  // With Pocket ID configured a fresh browser goes to the provider; the manual-login URL keeps the operator token.
  await page.goto(origin + "/login");
  await page.locator("#token").fill(OPERATOR_TOKEN);
  await Promise.all([page.waitForURL(origin + "/"), page.getByRole("button", { name: "Sign in", exact: true }).click()]);
  // WebKit can still be selecting the default schedule and loading its detail after the login redirect.
  await page.waitForFunction(() => document.querySelector("#schedule-list a[aria-current]") && !document.querySelector("#detail .skeleton"));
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

import { trackReads, readsFinished } from "./browser-reads.mjs";
import assert from "node:assert/strict";
import { DEMO_REPOSITORIES, tagList } from "../src/fake-github";
import { deliver, harness, OPERATOR_TOKEN, within } from "./harness";

const MINUTE = 60_000;
const WORKER = /** @type {string} */ (DEMO_REPOSITORIES.at(-1));
const UNREADABLE = tagList(WORKER);

/**
 * What webhooks that are working change in the browser: the Webhook page says whether they are, and why not, and an
 * idle page stops asking while it is told of every change. It has a server of its own, whose scheduler loop it runs.
 * @param {import("playwright-core").Browser} browser @param {number[][]} sizes @param {(state: string, width: number) => string} shot Where a screenshot goes. */
export async function checkWebhooksWorking(browser, sizes, shot) {
  const h = await harness({ realTime: true, demo: true, env: { DISPATCH_TIMEOUT_SECONDS: "10" } });
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (req) => h.app.fetch(req) });
  const origin = `http://localhost:${server.port}`;
  const context = await browser.newContext({ colorScheme: "dark" });
  const loop = async () => {
    await h.tick();
    await h.app.drain();
  };
  try {
    const page = await context.newPage();
    await page.goto(`${origin}/login`);
    await page.locator("#token").fill(OPERATOR_TOKEN);
    await Promise.all([page.waitForURL(`${origin}/`), page.getByRole("button", { name: "Sign in", exact: true }).click()]);

    /** The page says this, at every size. @param {string} state @param {string} badge @param {string | null} found */
    const says = async (state, badge, found) => {
      await page.locator("#w-facts .badge", { hasText: badge }).waitFor();
      if (found) await page.locator("#w-facts .sub", { hasText: found }).waitFor();
      else assert.equal(await page.locator("#w-facts dt", { hasText: "Last catch-up" }).count(), 0, `${state}: there has been no catch-up`);
      await page.locator("#w-events .badge").first().waitFor();
      for (const [width, height] of /** @type {[number, number][]} */ (sizes)) {
        await page.setViewportSize({ width, height });
        assert(await page.locator("#w-facts dd, .page-head button").evaluateAll((all) => all.every((e) => !e.checkVisibility() || e.getBoundingClientRect().right <= innerWidth)), `${state} ${width}: the webhook's facts run off the screen`);
        await page.screenshot({ path: shot(state, width), animations: "disabled" });
      }
    };
    await loop();
    await page.goto(`${origin}/webhook`);
    await says("events-missing", "Events missing", "1 failed delivery. What it was about was read again.");
    const secretInput = page.locator('#w-facts input[aria-label="Secret"]');
    assert.equal(await secretInput.getAttribute("type"), "password", "webhook secret renders masked by default");
    assert.equal(await secretInput.inputValue(), (await h.app.store.getWebhook())?.secret ?? "", "masked secret input holds the real secret");
    await page.getByRole("button", { name: "Show secret" }).click();
    assert.equal(await secretInput.getAttribute("type"), "text", "Show secret reveals the webhook secret");
    await page.getByRole("button", { name: "Hide secret" }).click();
    assert.equal(await secretInput.getAttribute("type"), "password", "Hide secret masks the webhook secret again");
    h.fake.allEventsAt = 0;
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange"))); // back from the App's settings
    await says("working", "Working", "1 failed delivery");

    // Idle pages. Their clock stands still, so what they ask for is what a timer had them ask.
    h.fake.refusedReads.delete(UNREADABLE);
    /** @param {string} path @param {string} read @param {(tab: import("playwright-core").Page, asked: (ms: number, expectRead?: true | string) => Promise<number>) => Promise<void>} check */
    const idle = async (path, read, check) => {
      const tab = await context.newPage();
      try {
        await trackReads(tab);
        const now = Date.now();
        await tab.clock.install({ time: new Date(now) });
        await tab.clock.pauseAt(new Date(now + 1_000));
        await Promise.all([tab.waitForResponse((r) => new URL(r.url()).pathname === "/api/events"), tab.goto(origin + path)]);
        await tab.locator(".checked", { hasText: "Checked" }).waitFor();
        await readsFinished(tab);
        let reads = 0;
        tab.on("request", request => {
          const path = new URL(request.url()).pathname;
          if (path === read || path === "/api/release-repositories") reads++;
        });
        await check(tab, async (ms, expectRead) => {
          reads = 0;
          // Releases can await its inventory before reading rows. Pin the expected row before advancing.
          const expected = expectRead && tab.waitForRequest(request => {
            const url = new URL(request.url());
            return url.pathname === read && (expectRead === true || url.searchParams.get("repository") === expectRead);
          });
          await tab.clock.fastForward(ms);
          await expected;
          await readsFinished(tab);
          return reads;
        });
      } finally {
        await tab.close();
      }
    };
    for (const [path, read] of /** @type {const} */ ([["/releases?repository=example-org/api", "/api/releases"], ["/runs?repository=acme-labs/docs", "/api/runs"]])) {
      await idle(path, read, async (tab, asked) => {
        assert.equal(await asked(10 * MINUTE), 0, `${path}: an idle page that is told of every change asks nothing`);
        const retry = /** @type {PromiseWithResolvers<import("playwright-core").Route>} */ (Promise.withResolvers());
        await tab.route("**/api/events*", (route) => retry.resolve(route), { times: 1 });
        h.app.endStreams();
        await tab.locator("#live-status", { hasText: "Reconnecting" }).waitFor({ state: "attached" });
        assert(await asked(MINUTE, true) > 0, `${path}: without its stream it asks within a minute`);
        const route = await within(retry.promise, `${path} to retry its event stream`, 30_000);
        await route.continue();
        await tab.locator("#live-status").waitFor({ state: "detached" });
        await readsFinished(tab);
        assert.equal(await asked(10 * MINUTE), 0, `${path}: it stops asking once the stream is back`);
      });
    }
    h.fake.refusedReads.add(UNREADABLE);
    await h.call("GET", `/api/releases?repository=${WORKER}&fresh=1`);
    await h.sql("UPDATE page_snapshots SET checked_at = 1 WHERE kind = 'release'");
    await idle("/releases?repository=example-org/api", "/api/releases", async (tab, asked) => {
      await tab.locator("#release-list a", { hasText: WORKER.split("/")[1] }).locator(".lead .mark").waitFor({ state: "attached" });
      assert(await asked(MINUTE, WORKER) > 0, "a page with a row that could not be read keeps asking");
    });

    await h.restart();
    h.fake.faults.deliveries.push({ kind: "status", status: 500, body: { message: "Server Error" } });
    await loop();
    await page.goto(`${origin}/webhook`);
    await says("failed", "Catch-up failed", "Listing webhook deliveries failed: HTTP 500 Server Error");
    await page.locator("#turn-off").click();
    await page.locator("#ask .actions button", { hasText: "Cancel" }).click();
    assert.notEqual(await h.app.store.getWebhook(), null, "cancelling the question keeps the webhook on");
    await page.locator("#turn-off").click();
    await page.locator("#ask-submit").waitFor();
    await page.screenshot({ path: shot("turn-off", page.viewportSize()?.width ?? 0), animations: "disabled" });
    await page.locator("#ask-submit").click();
    await page.getByText("No webhook yet").waitFor();
    assert.equal(await page.locator("#turn-off:visible").count(), 0, "a webhook that is off can't be turned off");
    await page.getByRole("button", { name: "Make a secret" }).click();
    await says("unheard", "No delivery yet", null);
    await deliver(h, (await h.app.store.getWebhook())?.secret ?? "", "ping", {});
    await says("catching-up", "Catching up", null);

    // Signing out clears cached private repository data while keeping layout preferences.
    await page.evaluate(() => {
      localStorage.setItem("side", "rail");
      localStorage.setItem("list.width", "320");
      localStorage.setItem("repositories", JSON.stringify({ build: "0.0.0-dev", answer: ["example-org/api"] }));
      if (!localStorage.getItem("runs.view")) localStorage.setItem("runs.view", JSON.stringify({ build: "0.0.0-dev", answer: { runs: [] } }));
      if (!localStorage.getItem("releases.views")) localStorage.setItem("releases.views", JSON.stringify({ build: "0.0.0-dev", answer: {} }));
    });
    const beforeLogout = await page.evaluate(() => ({
      runs: localStorage.getItem("runs.view"),
      releases: localStorage.getItem("releases.views"),
      repositories: localStorage.getItem("repositories"),
    }));
    assert(beforeLogout.runs && beforeLogout.releases && beforeLogout.repositories, "cached repo keys exist before sign-out");
    await page.setViewportSize({ width: 1440, height: 900 });
    await Promise.all([
      page.waitForURL(`${origin}/`, { waitUntil: "load" }),
      page.locator('aside.side form[action="/logout"] button').click(),
    ]);
    await page.locator('form[action="/login"]').waitFor();
    assert.deepEqual(
      await page.evaluate(() => ({
        runs: localStorage.getItem("runs.view"),
        releases: localStorage.getItem("releases.views"),
        repositories: localStorage.getItem("repositories"),
        side: localStorage.getItem("side"),
        listWidth: localStorage.getItem("list.width"),
      })),
      { runs: null, releases: null, repositories: null, side: "rail", listWidth: "320" },
      "sign-out purges private cached data while preserving layout preferences",
    );
  } finally {
    await context.close();
    server.stop(true);
    await h.cleanup();
  }
}

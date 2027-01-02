# Writing and fixing tests

Every added or changed test passes the `test-audit` skill's authoring gate and its defect rules. This page lists the helpers that satisfy each rule here, the two checks that hold tests to them, and what to do with a test that fails now and then.

## Helpers by rule

| Rule | Use |
|---|---|
| clock | Server: `harness()` (`test/harness.ts`) gives the app and the fake GitHub one clock. Move it with `h.clock`, and take fixture times from `h.now()`. Browser: `installPausedClock(page)`, then `page.clock.fastForward()`. |
| snapshot | Browser: wait for the state only this action creates (`locator.waitFor`, `page.waitForFunction`), then assert on it. Something that follows a scroll or a resize has not moved until that event has been delivered. |
| unheld | `holdRoute(page, url)` (`test/browser-helpers.mjs`) holds a request until the test releases it. Its `route` fails by name when no such request comes. `within(promise, "what", ms)` puts a limit on any other promise. |
| ready | `atRest(page)` once animations matter, `setViewport(page, width, height)` for a resize, which also lets the page hear of it. Pages ask for reduced motion, except in the cases of `MOVING` (`scripts/check-web-app.mjs`): add one there when it checks how something moves. `trackReads(page)` and `readsFinished(page)` around the reads of Runs and Releases. |
| leak | Each browser case has its own browser, server, database and fake GitHub. Server tests get a database each and call `h.cleanup()`. |
| fake | `FakeGitHub` answers for GitHub and `FakeOidc` for Pocket ID. Teach them a new answer; do not stub one inside a test. |
| oversized | One behaviour per case. A case opens on a blank signed-in page: start in the state just before the behaviour, and add it to `cases` in `scripts/check-web-app.mjs` under its own name. |
| heavy | A browser case is for layout, focus, scrolling, navigation, history and live connections. HTML the server sends is checked in `test/page-markup.test.ts`, client logic in a Bun test. What a menu offers, in what order and when is `test/actions.test.ts`, over the states of the demo world; what the release form offers is `test/release-waits.test.ts`. In the browser a page opens its menu once and runs one action (`openMenuOn`, `chooseFrom`, `captureCopies`). |
| sizes | `atEverySize(demo, state, look)` resizes the page as it stands through all six sizes, measures it and takes its picture. Open a state once and check there only what the size changes: overflow, reach, scrolling, navigation. |

## Limits

A browser case that has not finished after 60 seconds fails by name, with a screenshot and the page it stopped on. Playwright's own waits give up after 30 seconds and say what they waited for, so the case limit only ends what Playwright cannot: a promise in the page or in Bun that nothing settles. The other cases still run, and the run lists every failure at the end.

## Checks

`bun run check` runs both, and so does CI.

**Test rules.** `bun run test:rules` scans the server tests, the browser cases and the iOS tests. Its config, `scripts/ci/test-rules.json`, extends the rules every MaudeCode repository shares (fixed sleeps, elapsed time, a faked `Date.now` beside real timers, retries, deleted built-ins) and adds two for browser cases: no sleeping, and no waiting for a quiet network. `scripts/ci/test-rules-baseline.json` holds the exceptions, each with its reason.

**Run-time budget.** `bun run test:durations REPORT...` fails a test that took more than 30 seconds. The reports are `data/test-reports/sqlite.xml`, `data/test-reports/postgres.xml` and `junit.xml` beside the browser screenshots. Split a test that is over, or prove it at a cheaper layer.

## Fixing a test that fails now and then

1. Reproduce it: run it alone, then repeatedly on Linux, where CI runs it.
2. Name the rule it broke in the pull request. If the test was right and the product raced, fix the product.
3. Keep the next test from repeating it. Change the shared helper if that can, otherwise add a pattern to `scripts/ci/test-rules.json`, otherwise write a lesson in the `test-audit` skill.

Never retry, skip, loosen an assertion or raise a limit to get green.

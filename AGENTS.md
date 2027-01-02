# Working in this repository

Pipeline is one Bun process: API, web UI and scheduler loop over SQLite, or Postgres when `DATABASE_URL` is set. No framework and no build step; the browser runs the files in `public/` as ES modules under a `default-src 'self'` CSP.

## Validate every change

Run `bun run check` before calling anything done. It runs the checks below together, lets each finish its cleanup and fails if any fails, then fails any test that took more than 30 seconds. CI runs the same checks on every pull request and blocks merge. `main` skips the browser checks. To isolate a failure, select just the affected test or browser case.

```sh
bun run test:rules         # no fixed sleeps, elapsed time or retries in tests
bun run typecheck
bun test
scripts/with-postgres.sh bun test   # the same tests on a disposable Postgres 17 (Docker)
bun run check:web          # every page, six viewports, Chromium and (where engines differ) WebKit, against a slow fake GitHub
```

### Keep the checks fast

- Read `docs/testing.md` before writing or fixing a test: the helper for each `test-audit` rule, the limits, and what to do with a test that fails now and then.
- Give each behavior an owner. Use Bun for server and pure client logic. Reserve Playwright for browser behavior such as layout, focus, history, navigation, live connections and the native bridge. Put geometry in `test/viewport-matrix.mjs`: open a state once and measure it with `atEverySize`, which also takes its pictures. What is the same at every size is checked once, at one size. What a menu or the release form offers is a Bun test (`test/actions.test.ts`, `test/release-waits.test.ts`); a page's browser case opens its menu once and runs one action. Add a journey once to `cases` in `scripts/check-web-app.mjs`. Chromium runs it. Add its name to `BOTH_ENGINES` only if the engines can differ on it: size, touch, focus, scrolling, page restoration, sign-in or the Duo app. Use the supplied `Demo` fixture. A case covers one behaviour and must work alone and alongside the others. It has its own browser, and fails by name after 60 seconds.
- Seed the starting state through the harness. Drain pending fixture writes before counting live events. Wait for the result of the action, including a changed URL before Back. For runs and releases, install `trackReads(page)` before navigation and use `readsFinished(page)` after the action-specific signal to finish the batch. For polling, pause the browser clock and advance it with the harness clock after the previous batch. `bun run test:rules` rejects sleeps and network-idle waits.
- Share only immutable fixture keys and the empty migrated schema. Keep databases, revision identities, tokens, fake requests and clocks private. Use `emptyDatabase()` for cold migrations and imports. Run the two database suites in parallel with each other. Keep tests within a suite serial because concurrent database creation can starve the multi-copy checks.
- Compare full runs on the same host with the same Bun and Playwright versions. Inspect `data/browser-checks/timings.json` or the CI job summary for the slowest cases. Check engine and viewport coverage and compare screenshot names before claiming a speedup. A focused run such as `bun run check:web /tmp/pipeline-focus webkit list-sizes` or `bun run check:web /tmp/pipeline-focus chromium releases` leaves the full timing report intact. For a server failure use `bun test test/file.test.ts -t 'name'` with the same database wrapper as the failed run.

To look at the app, use the fake GitHub engine. It needs no credentials and reaches nothing real:

```sh
bun run dev                # http://localhost:8080, token demo-operator-token, restarts on edits
```

`bun run dev` serves the **demo world** (`FakeGitHub.demo()` in `src/fake-github.ts`): seven repositories that between them hold every state the UI draws, with each GitHub answer delayed 250 ms so loading shows as it does in production. Set `FAKE_GITHUB_LATENCY_MS` to change the delay. Tests reach the same engine through `harness()` in `test/harness.ts` (`harness({ demo: true })` for the demo world). When a change needs GitHub to behave a new way, teach `FakeGitHub` that behaviour and its `seedDemo()` that state; a fixture built inside one test or script is a state the next change will not see.

**Slow is the default.** A page that looks right against an instant GitHub has not been looked at. Judge loading, empty and error states at the 250 ms delay.

### Native test layers

- Start with `bun run test:ios` on macOS. Put logic in `ios/Scheduler/Core` and tests in `ios/Tests/SchedulerCoreTests`. SwiftPM and the app compile the same sources. Keep shipping code under `ios/Scheduler` so release input detection includes it.
- Put UIKit, WebKit and controller wiring in `ios/HostedTests`, synchronized into SchedulerTests. Use the loopback runner with a Simlock lease and the selector `SchedulerTests`. For a failure, pass just `Target/Suite/testMethod` after `--test`.
- Reserve `ios/SchedulerUITests` for the two real system journeys. Each method needs a boundary and reason in `.github/ui-tests.json`. Remove the entry when moving a test down. Run `bun scripts/check-ios-tests.ts` before pushing. Keep PRs simulator-free and reserve the `ios.yml: build` result for the full Duo run.

## Web UI: compose, then build

`DESIGN.md` is the specification. Its **Component map** names the module and function for every piece of UI. Before writing markup, find the piece there and call it.

- **Shared UI comes from `public/ui/`**, data and lifecycle from `public/lib/`. A page file (`public/<page>.js`) holds what only that page knows. When two pages need the same thing, it moves to `ui/` or `lib/` in that change, and `DESIGN.md` gains its line.
- **A list-and-detail page is a `splitPage`** (`ui/split.js`): it owns the choice, the URL, history, the phone's back button, the wide-screen default and the edge that resizes the list. Rows are `pickItem`, two lines whatever they hold. A detail pane starts with `detailHead`, whose bar keeps the actions on screen, and leads with what the pane is opened for.
- **The window is a frame**: `body` never scrolls, a pane does. Put nothing fixed inside a scrolling pane, and check a new page by scrolling it to its end at 382 px and 951 px: the navigation has not moved and the last line is clear of the tab bar.
- **Every list has filters**, made by `listFilters` (`ui/filters.js`): a repository field wherever rows belong to a repository, a facet for the states people ask about, and search. The page's markup holds only a mount point for the button.
- **Actions are defined once**, as `{ label, icon, run | href, danger?, disabled?, active? }`, and passed to their buttons (`actionButton`, `ui/elements.js`) and to `contextMenu` (`ui/menu.js`). No page listens for `contextmenu` itself.
- **Things link to each other**: a repository name is a `repositoryLink`, a run is its `runItem` or the badge of how it went, a schedule's name links to the schedule, and a link opens the very thing, not the page it is on. Someone looking at one thing reaches the related ones in one click.
- **Every state is drawn**: loading is a skeleton in the shape of the content (`skeletonItems`, `skeletonList`, `bone`), empty is one line and the action, an error names the cause. "Empty" is shown only after a load says so.
- **Paint what is known first**: the server embeds what it has in the page (`data` in `PAGES`, `src/pages.ts`), the browser keeps its last answer (`recall`/`keep`), and fresh data replaces it through `show()`, which leaves the DOM alone when nothing changed.
- **Messages go through `notify()`**; it floats, so nothing below it moves.
- **Questions go through `confirmAction()` and `askFor()`** (`ui/confirm.js`), the site's own dialog. The browser's `confirm()`, `prompt()` and `alert()` are not used.
- **Icons are sprite symbols** (`public/icons.svg`, used with `svgIcon(name)` or `<use href="/icons.svg#name">` in a page fragment). The server inlines the sprite.
- **Status colours and labels come from the server** (`src/projection.ts`); the browser renders the `{ label, tone }` it is given.

### Adding a page

1. `public/pages/<name>.html`: the `<main>` and any `<dialog>`s, content only. The server supplies the document, sidebar, sprite and first-view data.
2. `public/<name>.js`: imports from `lib/` and `ui/`, calls `start(load)` once.
3. One entry in `PAGES` in `src/pages.ts` (`name`, `label`, `icon`, `data`). The sidebar, title, script tag and the browser check pick it up from there.
4. A section in `DESIGN.md`, and the page's states in the demo world.

Done when `bun run check:web` passes with the new page in its output and you have looked at its screenshots at 382 px, 951 px (a foldable's inner display, where the sidebar is a rail) and 1440 px, one at a time and at full size, for every state the page draws.

## Server

- Routes live in `api()` in `src/app.ts`. A route an API token may call is listed in `TOKEN_ROUTES`; a route for the operator alone calls `operatorOnly()`. A route about one repository starts with `repositoryFor(principal, permission, url)`.
- GitHub is reached only through `GitHubClient` (`src/github.ts`), and its failures become responses through `fromGitHub()`.
- **More than one copy may run on a Postgres database.** What one keeps in memory and another must know of goes in the change log as an entry with `by`, which `hear()` in `src/events.ts` acts on and pages never see.
- What a webhook delivery makes out of date is decided by `madeStale` in `src/webhook.ts`, and nowhere else.
- Validation of request bodies lives in `src/validation.ts`; presentation state in `src/projection.ts`; SQL in `src/store*.ts`, with schema changes appended to `MIGRATIONS` in `src/migrations.ts`.
- **SQL is written once, for SQLite and Postgres.** Quote an alias with a capital in it (`AS "createdAt"`), name the table of a column read in `ON CONFLICT DO UPDATE`, and declare numbers `BIGINT`. What the two can't share goes in the `Database` object of `src/database.ts`, never in a branch in a query.
- **A migration only adds.** The release before it goes on using the database while an update rolls out, so a migration does not remove, rename or retype what that release reads or writes, and a column it adds is nullable or has a default. What nothing uses any more is dropped a release later. A table it adds is named in `COPIED` or `LEFT_OUT` in `src/import-sqlite.ts`.
- An MCP tool is a row in `TOOLS` (`src/mcp.ts`) naming its API route; it holds no logic.
- A behaviour change comes with a test in `test/` that fails without it. `README.md` documents every route, permission, tool and setting, and changes in the same commit.

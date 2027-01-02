# Pipeline

A single-container service that runs your GitHub Actions from one place: it triggers workflows on cron schedules through `workflow_dispatch`, follows their runs, cuts releases, and deploys to staging and production. It owns timing and dispatch history; GitHub Actions still runs the workflows. One process serves the API, the web UI, and the scheduler loop, with SQLite on a persistent volume.

It keeps everything in one SQLite file, or in [Postgres](#postgres). Run exactly one instance on an SQLite file. On Postgres, [two copies](#two-copies) behind one address stay up through an update and the loss of either.

## Run locally

Requires [Bun](https://bun.sh) 1.4.4.

```sh
bun install
bun run dev           # fake GitHub that answers like the real one, operator token "demo-operator-token", data in ./data
```

Open http://localhost:8080 and sign in with `demo-operator-token`. Nothing reaches GitHub: `FAKE_GITHUB=1` starts an in-process fake of the GitHub endpoints with a generated App key, holding a **demo world** of seven synthetic repositories (`example-org/api`, `web`, `mobile` and `worker`, `acme-labs/site`, `cli` and `docs`) that between them show every state the UI draws: released with commits waiting, a release in progress, a failed release, no release yet, a failed run with a long log, TestFlight builds made public, failed to be, and not yet, hosted deployments with staging ahead of production and with a failed one, and releases (`worker`'s) that GitHub refuses to read again. `bun run dev` restarts on edits and delays each GitHub answer by 250 ms (`FAKE_GITHUB_LATENCY_MS`), so loading looks as it does in production; `bun run demo` is the same world answering at once. Its App misses three webhook events until five minutes after the start, and one delivery to it failed, so the Webhook page goes from Events missing to Working. The fake rejects missing workflows and workflows without a `workflow_dispatch` trigger. It paginates filtered run lists and creates an annotated tag when a tag-last release succeeds. Runs the fake is asked to start move to `in_progress` after 5 seconds and complete after 60. A tag just cut stays out of its tag list for 3 seconds, as GitHub's list can trail a new tag. The fake keeps them in memory; on a restart it puts back the runs the dispatch history points at, so their links still open. `AGENTS.md` has the rules for changing the code and `DESIGN.md` the UI's components.

Against real GitHub:

```sh
OPERATOR_TOKEN_FILE=./secrets/operator-token \
GITHUB_APP_ID=123456 \
GITHUB_APP_PRIVATE_KEY_FILE=./secrets/app.pem \
COOKIE_SECURE=false \
bun start
```

Run `bun run check` for local validation. It runs `bun run test:rules` (the test rules in `docs/testing.md`), `bun run typecheck`, `bun run test` (SQLite), `bun run test:postgres` (the same tests on disposable Postgres 17 in Docker) and `bun run check:web` concurrently, then `bun run test:durations`, which fails any test that took more than 30 seconds. The disposable Postgres server keeps its files in memory. The harness migrates an empty template once, then gives each test a separate database with a fresh change-log identity. Migration and import tests still request blank databases. The container restart checks retain disk storage. CI runs them all, builds native amd64 and arm64 images, and runs `scripts/container-smoke.sh` against each, with a mounted data directory and on Postgres. On Postgres it also runs `scripts/two-copies.ts` against isolated databases on that same disposable server. Each scenario puts two containers behind a round-robin proxy. The rolling update from the last published image and the mid-dispatch kill run in parallel. Once both finish, the outage scenario stops Postgres and checks that both copies recover with one leader. The `Checks` job requires all of them. To run one of those scenarios (`update`, `kill` or `outage`) on an image you built: `scripts/with-postgres.sh bun scripts/two-copies.ts pipeline update`.

Server tests use the harness clock for GitHub request deadlines. To exercise a timeout, start the request, await `fake.waitForHang()` (or pass the number of hung requests expected), advance the clock by the configured timeout, then await the result. The service and tests that select `realTime` use the system clock.

### Installed web app

Use Safari's Share → Add to Home Screen to install Pipeline. Its manifest launches `/` in a standalone window, and every entry page, including sign-in, supplies the same install metadata. The layout supports Duo's outer display, inner display, and split view. Safari supplies the safe content viewport with `viewport-fit=contain`; the shell does not add system insets a second time, and returning to the app refreshes the current page without discarding an open editor.

The favicon, installed-app icons, sign-in heading and sidebar use the same obsidian and indigo glass trigger-and-chevron mark. Its editable Icon Composer document is `design/Scheduler.icon`; `design/icon.png` is the 1024 px render. Render the source with Icon Composer's `ictool`, using platform `iOS`, rendition `Default`, scale `1` and design generation `26`. The public exports are `favicon.png` at 64 px, `apple-touch-icon.png` at 180 px, `icon-192.png` at 192 px and `icon-512.png` at 512 px.

The sign-in heading and sidebar reuse the 64 px favicon. Release pages link it, the stylesheet and scripts under `/v/<version>/` so browsers can keep them for a year. Unversioned files and development builds revalidate with ETags. A copy serving a different version sends `no-store` during a rolling update. Scripts, stylesheets, SVGs and the manifest support gzip.

Install the pinned browsers once with `bunx playwright-core install --only-shell chromium webkit`. Run `bun run check:web [directory] [engine] [case]` for Playwright alone. Chromium runs every case. WebKit runs those in `BOTH_ENGINES` (`scripts/check-web-app.mjs`), where the engines can differ, and any other when you name it. Four to eight cases run at once, depending on the host. Each case owns its demo world and its browser, and fails by name if it has not finished after 60 seconds. Screenshots default to `data/browser-checks/` in this checkout.

Every run writes `junit.xml` beside the screenshots. A full run also writes `timings.json` and lists the slowest cases first in the GitHub Actions summary. The total includes launch and cleanup. Case durations overlap. Use the engine and case from the report to reproduce one failure, for example `bun run check:web /tmp/pipeline-focus webkit touch-menu` or `bun run check:web /tmp/pipeline-focus chromium list-sizes`. For per-file server timings, append `--timings=/tmp/pipeline-sqlite.json --update-timings` to `bun test` and use a separate file for `scripts/with-postgres.sh bun test`.

Set `CHROME` to a Chromium executable if it is outside Playwright's usual cache. The check takes its pages from the sidebar, so a new page is covered when it is added. For each it covers the five Duo viewport sizes plus desktop, navigation that fits its bar, no sideways scrolling, a window whose panes scroll while its navigation stays put, two-line rows, short-screen editor actions and changes in reported safe-area insets. At the inner display's size it folds and opens the sidebar and resizes the list; at the outer display's it checks a detail's actions stay on screen and that a tap outside closes a question. A separate case slows the fake GitHub down and checks that a first visit shows placeholders rather than an empty page, that a return visit paints before GitHub answers, and that an unchanged poll leaves the page alone. Other cases add a repository and cut a release from the page, check that coming back to a tab after a delivery reads once, and again only for what that read missed, draw every state of the webhook, check that idle pages stop asking while it works and ask again while their event stream is down, and check visibility and page restoration with a pending event stream and the SSO flows. It saves screenshots for visual inspection. Native installed-app backgrounding and folding still need a device check.

## Container

Released images are `ghcr.io/maudecode/pipeline:X.Y.Z` (and `latest`) for linux/amd64 and linux/arm64. The package is public, so pulls need no credentials. Before 2.0.0 this was GitHub Scheduler, published as `ghcr.io/maudecode/github-scheduler`; to upgrade, change the image name and keep the same data directory and settings. To build locally instead, run `docker build -t pipeline .`.

```sh
docker run -d --name pipeline -p 8080:8080 \
  -v /srv/pipeline:/data \
  -v /srv/pipeline-secrets:/run/secrets:ro \
  -e OPERATOR_TOKEN_FILE=/run/secrets/operator-token \
  -e GITHUB_APP_ID=123456 \
  -e GITHUB_APP_PRIVATE_KEY_FILE=/run/secrets/app.pem \
  ghcr.io/maudecode/pipeline:X.Y.Z
```

The image runs as the `bun` user (uid 1000); the mounted data directory must be writable by it. The database is `/data/scheduler.sqlite`. `/readyz` and the startup log report the image's version.

## Releases

This repository releases [tag last](#tag-last-releases): the `Release` workflow is dispatched on `main`, publishes, and creates the `vX.Y.Z` tag as its last step. A release that fails leaves no tag.

1. Merge the intended changes to `main` through a PR with green `Checks`.
2. Start the release from the Releases page (`/releases`), the `cut_release` tool, or `gh workflow run release.yml --ref main -f tag=vX.Y.Z -f sha=<commit>`. The commit is the head of `main` or any commit on it since the last release, and the release stays on it whatever is merged afterwards. The run is titled `Release vX.Y.Z`.
3. `Check the release` (the shared `release-preflight` action) refuses a run that is not a dispatch on `main`, a `sha` that is not on `main` after the last release or whose workflow files differ from `main`'s, a malformed or existing tag, and a version that does not come after every `vX.Y.Z` tag. Every other job reads the version and commit from it.
4. The typecheck and tests run on that commit unless they already passed there in `main`'s CI, in which case they are not run again; the release waits on no other run. Browser checks run on pull requests only, never on `main` or in a release. amd64 and arm64 images are always built with that version and smoke-tested. Those exact images are pushed as `X.Y.Z-amd64` and `X.Y.Z-arm64`, then joined under `X.Y.Z`; `latest` moves to them unless the version is a prerelease such as `v1.2.0-rc.1`.
   When the packaged iOS client changes, the release requires a passing Duo simulator test on the release commit before archiving and uploading to TestFlight. It reuses a passing `Pipeline iOS` check on that commit or runs the test itself. The [native CI rules](#native-ci) determine when the same check runs ahead of release.
5. While the release runs, open pull requests that change a workflow file carry a failing `release-freeze` status, which turns green when the release ends. GitHub refuses a workflow's own token when it tags a commit whose workflow files differ from `main`'s, so such a change must not merge mid-release. `release-freeze` is a required status check on `main`.
6. Last, `release-tag` creates the annotated tag at the commit, and the GitHub release is created with generated notes and the image digest.
7. Verify with `docker buildx imagetools inspect ghcr.io/maudecode/pipeline:X.Y.Z`, and confirm an anonymous `docker pull` works.

Publishing runs again safely: a publisher keeps an image already pushed from the same commit and fails rather than replace one built from another commit; tagging the same commit again succeeds; an existing GitHub release is left alone. After a failure:

- **Nothing published yet** (a failing test or build): fix it on `main`, then release the same version from the new commit.
- **A flaky step:** re-run the failed jobs of the same run. This is also the way through when the tag exists but the GitHub release does not, since a new dispatch refuses an existing tag.
- **Images published, and the fix needs a new commit:** `X.Y.Z` is taken by the old commit's images, so release the next version.

Publishing never deploys; roll out by changing the image reference (preferably the digest from the release notes) where the service runs.

Dependabot proposes weekly updates for Bun packages, the base image (pinned by digest in the `Dockerfile`), and the SHA-pinned GitHub Actions.

## Configuration

Every secret can be given directly or as `<NAME>_FILE` pointing at a file.

| Variable | Default | Meaning |
|---|---|---|
| `OPERATOR_TOKEN` / `_FILE` | required | Administrator credential for the UI and API, at least 16 characters. Generate one with `openssl rand -base64 32`. |
| `GITHUB_APP_ID` | required | Numeric GitHub App ID. |
| `GITHUB_APP_PRIVATE_KEY` / `_FILE` | required | The App's PEM private key. |
| `RELAY_HOST` | unset | Private DNS name of the [Relay gateway](#relay-gateway), without scheme, port or path. Required with RELAY_CA and RELAY_TOKEN. |
| `RELAY_CA` / `_FILE` | unset | PEM root certificate of the gateway's private Caddy CA. |
| `RELAY_TOKEN` / `_FILE` | unset | This replica's bearer token for both listeners. Provision a separate token per replica. |
| `RELAY_PUBLIC_URL` | unset | Optional HTTPS origin of the public gateway, without a path or credentials. Required to verify website readiness. HTTP is allowed only on loopback. |
| `APPLE_APPS` / `_FILE` | unset | Private JSON array of [Apple observers](#observing-apple-distribution), including per-app webhook secrets. |
| `APPLE_ACCOUNTS` / `_FILE` | unset | Private JSON map of team API keys for those observers. |
| `TAG_SIGNING_KEY` / `_FILE` | unset | OpenSSH ed25519 private key, without a passphrase, that signs the release tags Pipeline cuts. Unset, tags are unsigned. See [Signed release tags](#signed-release-tags). |
| `TAG_SIGNER_NAME` / `TAG_SIGNER_EMAIL` | — | The tagger written into signed tags. Required with `TAG_SIGNING_KEY`. |
| `GITHUB_API_URL` | `https://api.github.com` | API base, for GitHub Enterprise Server. Must be HTTPS (or loopback HTTP; `http://host.docker.internal` is also allowed when `COOKIE_SECURE=false`). |
| `DATA_DIR` | `./data` (`/data` in the image) | Directory holding `scheduler.sqlite`. Not used with `DATABASE_URL`. |
| `DATABASE_URL` / `_FILE` | unset | A `postgres://` URL. Set, everything is kept in that [Postgres](#postgres) database and none of it in `DATA_DIR`. |
| `PIPELINE_VERSION` | `0.0.0-dev` | Version shown in the UI and reported by `/readyz`, `GET /api/meta` and MCP. The image sets it from the `VERSION` build argument. |
| `PORT` / `HOST` | `8080` / `0.0.0.0` | Listen address. Docker checks `/healthz` on the configured port every 60 seconds. |
| `COOKIE_SECURE` | `true` | Set `false` only when serving plain HTTP outside localhost. |
| `TICK_SECONDS` | `15` | Scheduler loop interval. Occurrences fire within one tick of their time. Above 15, a [copy](#copies) that died is noticed after three ticks. |
| `STOP_DELAY_SECONDS` | `5` with `DATABASE_URL`, `0` on SQLite | After a `SIGTERM`, how long Pipeline goes on serving while `/readyz` answers `503`, so a load balancer [sends requests elsewhere](#updating-without-downtime) before it stops. |
| `SESSION_DAYS` | `30` | How long an operator-token session lasts unused. Every request from the signed-in browser starts the count again. Pocket ID sessions have a separate fixed lifetime. |
| `DISPATCH_TIMEOUT_SECONDS` | `15` | Per-request GitHub timeout. A dispatch that times out becomes `unknown`. |
| `FAKE_GITHUB` | unset | `1` uses the in-process fake GitHub API (demo and tests). |
| `FAKE_GITHUB_LATENCY_MS` | `0` | With `FAKE_GITHUB=1`, how long each fake GitHub answer takes. |
| `OIDC_ISSUER_URL` | unset | OIDC issuer, e.g. `https://sso.example.com`. Setting it enables "Sign in with Pocket ID"; the other `OIDC_*` variables and `PUBLIC_URL` then become required. |
| `OIDC_CLIENT_ID` | — | Client ID registered with the provider. |
| `OIDC_CLIENT_SECRET` / `_FILE` | — | Client secret (confidential client). |
| `OIDC_ALLOWED_GROUPS` | — | Comma-separated groups. Only users whose `groups` claim contains one of them can sign in. |
| `PUBLIC_URL` | — | External base URL, e.g. `https://pipeline.example.com`. The redirect URI is `PUBLIC_URL/auth/oidc/callback`, Cowtail notifications link back to it, and `POST /login` and `POST /logout` accept it as their browser `Origin`. |
| `IOS_APPLE_TEAM_ID` | unset | Optional 10-character uppercase Apple Developer Team ID. When set, Pipeline serves `/.well-known/apple-app-site-association` unauthenticated (`application/json`, `Cache-Control: no-store`) authorizing `/auth/native/callback` (`applinks`) and `webcredentials` for `<TEAM_ID>.house.thezoo.githubscheduler`. |
| `BUILD_WORKFLOWS` / `_FILE` | unset | JSON trust settings for [frozen builds](#frozen-builds-v1). |
| `KANVIL_URL` | unset | Kanvil base URL for [cleanup tickets](#retiring-shipped-flags), HTTPS or loopback HTTP. Set both Kanvil settings or neither. |
| `KANVIL_TOKEN` / `_FILE` | — | Read-only bearer credential limited to the configured cleanup projects. |
| `KANVIL_CLEANUP_TOKEN` / `_FILE` | unset | Separate ticket creation credential for [live cleanup](#retiring-shipped-flags). Limit it to the configured projects. |
| `COWTAIL_URL` | unset | Cowtail's base URL, e.g. `https://cowtail.example.com`. With `COWTAIL_TOKEN`, it turns on [notifications](#notifications). Set both or neither. |
| `COWTAIL_TOKEN` / `_FILE` | — | The Cowtail source token Pipeline posts with (`cowtail sources add pipeline`). Required with `COWTAIL_URL`. |

Logs are JSON lines on stdout. Registered secrets (operator token, private key, App JWTs, installation tokens, OIDC client secret, Kanvil tokens, Cowtail token), anything shaped like an API token secret, and credential-named fields are redacted before writing.

### Notifications

With `COWTAIL_URL` and `COWTAIL_TOKEN` set, Pipeline posts an item to Cowtail (`POST /api/items`) when a scheduled workflow or a deployment it started goes wrong:

| When | Kind | Urgency | Title |
| --- | --- | --- | --- |
| GitHub rejects a dispatch, or it is never sent | `failure` | `today` | `<schedule> did not start`, with the error |
| A dispatch's outcome is unknown and waits for review on History | `question` | `today` | `<schedule> needs review` |
| An occurrence passes its 30-minute catch-up window without a dispatch, including runs due while the service was down | `fyi` | `whenever` | `<schedule> missed a run`, or `missed N runs` for several at once |
| A dispatched run completes with a conclusion other than `success`, `skipped` or `neutral` | `failure` | `today` | `<schedule> <conclusion>` |
| A [staging deployment or promotion](#staging-and-production) started through Pipeline completes the same way | `failure` | `today` | `<repo>: Deploy Staging <short sha> <conclusion>`, or `Promote Production` |

Each item links to the GitHub run when there is one, and to the schedule (or, for a review, its History, and for a deployment, its repository on Releases) when `PUBLIC_URL` is set. Its context names the repository, workflow and, for a scheduled one, the schedule, and its `dedupeKey` (`pipeline:<type>:<id>`) folds the retries of one occurrence into one item. Successful runs, rate-limited dispatches and the runs a paused schedule skips post nothing. Posting never holds up or fails the scheduler: a request that Cowtail refuses or that takes over 10 seconds is logged, without the token, and dropped.

## Signing in

The UI offers up to two ways to sign in, and both create the same session cookie (HttpOnly, SameSite=Lax, Secure unless `COOKIE_SECURE=false`). Every dynamic response sends `Cache-Control: no-store`. `POST /login` and `POST /logout` reject browser requests whose `Sec-Fetch-Site` is neither `same-origin` nor `none` or whose `Origin` matches neither the request origin nor `PUBLIC_URL`, and `POST /logout` sends `Clear-Site-Data: "cache"`; the sign-in page also clears cached repository views (`runs.view`, `releases.views`, `repositories`) from `localStorage` while keeping layout preferences (`side`, `list.width`). Unauthenticated auth entry points are rate-limited per connecting socket peer, ignoring forwarding headers (`POST /login` at 10/min; `GET /auth/oidc/login`, automatic SSO redirects, and `POST /auth/native/exchange` at 20/min, returning `429` with `Retry-After`). Clients behind the same reverse proxy or load balancer share that peer allowance; enforce client-aware rate limits at the proxy when serving multiple external users behind one. An operator-token session lasts while it is used: it ends after `SESSION_DAYS` (30 by default) without a request from that browser, and every request, a page load or the ones an open page makes, starts that count again (recorded at most once a day, or by half the session's length when that is shorter). A refreshable Pocket ID session lasts up to 30 days from sign-in. Pipeline refreshes its provider tokens on the server and checks current groups through UserInfo on authenticated requests, caching successful checks for up to one minute. If Pocket ID refuses the refresh or the account loses all allowed groups, Pipeline revokes the local session. Unsetting `OIDC_ISSUER_URL` rejects existing OIDC sessions immediately, including non-refreshable ones. A transient provider failure blocks the request and preserves the session for retry. Open operator event streams (`GET /api/events`) close when their session signs out or is revoked (including across copies sharing Postgres), or on their one-minute liveness check once the session expires or is refused. Sessions are stored in the database (only a hash of the cookie value), so restarts and image updates keep you signed in, and so does any [copy](#copies) of Pipeline that shares the database: a load balancer needs no sticky sessions. Closing the page and returning through a link also keeps you signed in until the session expires or you sign out.

- **Operator token.** Always available. It also works as an API credential (`Authorization: Bearer`), and is the break-glass sign-in when the identity provider is down.
- **Pocket ID (OIDC).** Shown when `OIDC_ISSUER_URL` is set. The service uses the authorization code flow with PKCE (S256), state and nonce, and verifies the ID token's signature against the provider's JWKS, plus its issuer, audience and expiry. Login state is single-use and expires after 10 minutes. It is kept in the database under a hash of the browser's cookie, so a sign-in may start on one copy of Pipeline and finish on another. At most 1,000 can wait; once 1,000 are waiting, further attempts are refused with `429` (`Retry-After: 60`) instead of evicting pending sign-ins. A user outside `OIDC_ALLOWED_GROUPS` is refused. Pipeline requests `offline_access` and stores access and refresh tokens in the session's database record when the provider supplies a refresh token and UserInfo endpoint. Protect the database and its backups as credentials. One copy at a time renews a session's tokens, since the provider takes each refresh token once; the others wait up to 5 seconds for the new ones, then answer `503`. If that copy stops, another can renew after 30 seconds. Provider tokens stay on the server and cannot authenticate to the Pipeline API. Sign-out ends the local session only.

With Pocket ID configured, a browser without a session that opens a page goes to Pocket ID without a click and comes back to that page and its query. Pipeline first asks with `prompt=none`, so an active provider session signs in without showing anything; fresh ID-token and group checks still apply. If the provider answers that login is required, Pipeline starts one interactive sign-in. If that is cancelled or refused, fails validation, or the provider is unavailable, Pipeline shows the sign-in page and stops starting single sign-on in that browser until the next successful Pocket ID sign-in. A separate HttpOnly cookie records that choice: an SSO sign-in turns automatic sign-in on, and sign-out, operator-token sign-in or a failed attempt turn it off. The cookie lasts up to a year, grants no access by itself, and does not extend either the local session or the provider's session. Existing sessions and new sessions without refresh support retain the 12-hour lifetime and use this path when they expire.

`/login` is the manual-login URL: it shows the operator-token form and "Sign in with Pocket ID" without starting single sign-on. Without `OIDC_ISSUER_URL`, every page shows the operator-token form as before. The Pipeline app for iPhone Duo, API requests, MCP and webhooks never redirect to the provider.

[API tokens](#api-tokens) can't sign in: they are refused at the sign-in form and get the sign-in page.

If the provider is unreachable, "Sign in with Pocket ID" shows an error while token sign-in and `/readyz` keep working.

### Pocket ID client

1. Create an OIDC client with callback URL `https://pipeline.example.com/auth/oidc/callback` (your `PUBLIC_URL` plus `/auth/oidc/callback`). Leave it confidential and enable PKCE.
2. Restrict it to the group you list in `OIDC_ALLOWED_GROUPS`. The service enforces that group itself as well.
3. Put the client ID and secret in `OIDC_CLIENT_ID` and `OIDC_CLIENT_SECRET` (or `OIDC_CLIENT_SECRET_FILE`).

The service must reach the issuer over HTTPS from where it runs; inside a cluster that may need DNS and network-policy changes.

## Repositories

The repositories you can schedule are the ones the GitHub App is installed on. There is no separate allowlist. To add a repository, add it to the App's installation in GitHub ("Only select repositories"); the API accepts it by name immediately. Pipeline lists the installed repositories once an hour, and again as soon as the [webhook](#webhook) reports that they changed, so with the webhook the schedule form has it the next time it loads, and without one within an hour. The service reuses one metadata-only token and one `actions: read` token per installation. Dispatching workflows and re-running or cancelling workflow runs use a separate token limited to the one repository and `actions: write`. Listing workflow files, branches and tags uses a token limited to the one repository and `contents: read`, only when the App has that permission. A repository's workflow and ref lists are reused for a minute, so a new workflow or branch shows up in the form within a minute.

Release and schedule discovery share a repository’s workflow directory for a minute and read each distinct workflow file once per process by its blob SHA.

Pipeline shares in-flight token refreshes and identical repository JSON reads, including pages of jobs. Webhooks and writes detach older reads so later callers get fresh data. Every repository JSON read whose last answer had an ETag sends it, so GitHub answers `304` without a body when nothing has changed; job logs do not. A `304` is free of GitHub's primary rate limit, but it is still a request. The answers are kept per installation, permission set and page, so they outlive an access token, and a webhook or write leaves them in place because GitHub is always asked whether they still hold. Pipeline keeps the 512 most recently used, up to 32 MB together and 256 KB each; any other read is made in full. Pipeline limits GitHub API traffic to eight simultaneous requests across all callers. If GitHub throttles a request, every call for that installation is held back until the time GitHub gave, those already queued included, while other installations go on. That time is kept in the database, so it also holds after a restart and for every copy that shares a [Postgres](#postgres) database. The log records the affected endpoint, GitHub's request ID and the retry time.

If you remove a repository from the installation, its schedules stay, but each dispatch is recorded as rejected with "GitHub App is not installed on owner/repo" and nothing is sent. Without the webhook, the first dispatch after that can be recorded as `not_sent` instead: GitHub's refusal is how Pipeline finds out, and the retry is rejected. If GitHub cannot be reached, the last loaded list keeps working; a freshly started service that has never loaded the list refuses new schedules with a 503 until it can.

The old `GITHUB_REPOSITORIES` allowlist is no longer supported. If it is still set, the service refuses to start rather than silently allowing every installed repository; restrict repositories in the App's installation and remove the variable.

## Scheduling rules

- Cron expressions use the standard five fields (minute precision) and are evaluated in the schedule's IANA time zone.
- **Daylight saving.** A wall-clock time that repeats when clocks fall back runs once, at its first instant. A wall-clock time skipped when clocks spring forward does not run that day.
- **Missed occurrences.** Each enabled schedule stores a cursor and its next run. Ticks skip cron evaluation until that run is due, while pending dispatch retries follow their own deadlines. After downtime, only the most recent missed occurrence runs, and only if it is at most 30 minutes late. Every other missed occurrence is recorded as `skipped`, as is a rate-limited scheduled occurrence still waiting for its retry when a paused schedule resumes. Recovery looks back at most 7 days and records at most 50 skipped occurrences per schedule; older gaps are only logged as a count.
- **Pause and resume.** Paused schedules never dispatch. Resuming starts at the next future occurrence; nothing from the paused period runs.
- **Edits.** Changing the cron or time zone restarts timing from the moment of the edit. Other edits (ref, inputs, workflow) apply to the next dispatch.
- **Manual trigger.** "Run now" uses the same dispatch path as scheduled occurrences and works on paused schedules.

## Dispatch outcomes

Every occurrence is identified by schedule, trigger kind, and UTC instant, enforced by a uniqueness constraint. Claiming an occurrence and recording the outbound attempt happen in one database transaction before any HTTP request, so a restart, an overlapping tick or another [copy](#copies) cannot create a second attempt for a claimed occurrence.

| Dispatch state | Meaning | What happens next |
|---|---|---|
| `pending` | Request in flight. | — |
| `accepted` | GitHub returned 2xx. The run ID and URLs from the 2026-03-10 response are stored. | Workflow status is polled (below). Accepting a dispatch says nothing about whether the workflow succeeds. |
| `rejected` | GitHub refused the request (4xx), e.g. the workflow has no `workflow_dispatch` trigger. | Not retried. GitHub's message is shown. |
| `rate_limited` | 429, or 403 with rate-limit headers. | Retried after `Retry-After` / `X-RateLimit-Reset`, if still within 30 minutes of the scheduled time; otherwise `missed`. |
| `not_sent` | The request provably never reached the dispatch endpoint (token request failed, token revoked). | Retried like a rate limit. |
| `unknown` | Timeout, disconnect, 5xx, or the [copy](#copies) that sent it stopped mid-request. GitHub may or may not have created a run. | **Never replayed.** Reconciliation lists `workflow_dispatch` runs of that workflow created within a minute before to 10 minutes after the attempt. If exactly one run on the dispatched ref is not linked to another attempt, it is linked. Checks repeat each minute, up to 10 times. Otherwise it waits for the operator. |
| `abandoned` | An operator confirmed an unknown attempt created no run. | Use "Run now" to dispatch again deliberately. |

A slow status check, reconciliation or automatic patch check can overlap the next due dispatch pass. Each pass has only one active instance. Dispatches have priority within the shared GitHub limit, with a turn reserved for a waiting read after three priority handoffs.

A signed workflow run or job delivery queues an immediate GitHub status check for the linked run in that repository. History and Schedules update after the result is stored. A job finishing alone cannot complete its workflow. Missed deliveries and queue overflow fall back to polling.

Workflow status is separate from dispatch state. For accepted runs, the scheduler polls the run (at most 20 per tick, each at most once a minute, for 48 hours) and stores `status` and `conclusion`.

Exactly-once delivery across the database and GitHub is not guaranteed. The service guarantees that it never silently sends a second request for an occurrence whose first request may have reached GitHub.

### Resolving unknown attempts

On the History page (`/history`), an unknown attempt shows as "Needs review", is counted on the History entry and in the page's bar ("1 to review", which filters to it), and offers:

- **Check GitHub**: run reconciliation now.
- **Link run…**: enter the run ID you found in GitHub. The run is read back before linking.
- **Mark not dispatched**: record that no run exists. The occurrence is not retried automatically.

## API

All `/api` routes need `Authorization: Bearer <operator token>` (or the UI's session cookie with `Content-Type: application/json`), or an [API token](#api-tokens) where its permissions allow. Responses are JSON, except `/api/events`. Every answer to an authenticated `GET` carries `X-Scheduler-Revision`, the revision `GET /api/events?scoped=1` reports, as it stood when the request arrived, so what it returns is at least that new. It says nothing of the repositories an answer lists as `unavailable`. Compare revisions only for equality or, when the part before `:` matches, by the number after it. That part names the database, and the number counts the entries of its [change log](#change-log), so revisions go on after a restart. Validation errors return `400` with `{"error", "fields": {"<field>": "<message>"}}`.

Signed-in pages embed their first view so the browser can show it before making another request.

- `/` includes the schedules. Opening `/?new&repository=…&workflow=…&ref=…` opens the new-schedule editor with those fields filled in, leaving missing or unknown parts for the person, then replaces the address with plain Schedules so reload and Back do not reopen it. Through single sign-on, the address returns to the filled-in editor after sign-in; manual token sign-in returns to `/`.
- `/history` includes schedules and dispatch history, limited to one schedule when `?schedule=<id>` names a valid one.
- `/runs` sets `known` to the saved runs for the repository named by `?repository=`, or across all repositories if omitted. Without saved runs, `known` is `null`.
- `/releases` includes the list of `repositories` and their saved release views in `known`.
- `/tokens` includes the API tokens without their secrets.
- `/webhook` includes the [webhook](#webhook) and its secret.

| Method and path | Purpose |
|---|---|
| `GET /api/meta` | Pipeline `version`, repositories visible to the caller, time zones, catch-up window and who is calling (`session`). If GitHub cannot list repositories, `repositories` is empty and `repositoriesError` explains why. |
| `GET /api/workflows?repository=` | The repository's active workflows, for a schedule's `workflow`. Returns `{workflows, filtered}`. Each workflow has `id`, `name`, `file`, `dispatchable`, and `value`, the reference to store in a schedule: its file name, or its ID as a string when the file name can't be scheduled. `filtered` is `true` when the list was narrowed to workflows that can be triggered manually, and `false` when the App can't read workflow files, so the list may include workflows that can't be dispatched and `dispatchable` is `null`. |
| `GET /api/refs?repository=` | The repository's branches and tags, for a schedule's `ref`. Returns `{defaultBranch, branches, tags, available, truncated}`, with the default branch first in `branches`. `available` is `false` when the App can't read branches and tags, so only the default branch is listed. `truncated` is `true` when a list stopped at the limit of 10 pages from GitHub. |
| `GET /api/cron-preview?cron=&timezone=` | The next three run times, as `{next: ["<ISO 8601 time>", ...]}`. An invalid value returns `400` with field errors for `cron` and `timezone`. |
| `GET /api/schedules` | Schedules with next run, state, and last occurrence. Pass `?fields=summary` for lightweight `{ id, name, repository }` choices. |
| `POST /api/schedules` | Create. Body: `name`, `repository`, `workflow` (file name or ID), `ref`, `cron`, `timezone`, `inputs` (object of string/number/boolean, at most 25). An API token's create [is safe to retry](#api-tokens). |
| `GET /api/schedules/:id` | One schedule and its last 50 occurrences. |
| `PUT /api/schedules/:id` | Replace the editable fields (same body as create). |
| `POST /api/schedules/:id/pause` / `resume` | Pause or resume. |
| `POST /api/schedules/:id/trigger` | Dispatch now. Returns `201` with the occurrence and its attempt, or `409` if a manual trigger for this schedule is already in progress. An API token can get `429` from its [trigger limit](#api-tokens). |
| `DELETE /api/schedules/:id` | Delete the schedule and its history. |
| `GET /api/occurrences?scheduleId=&repository=&outcome=&limit=` | History, newest first (default 100, max 500), optionally of one schedule, of the schedules in one repository, and with one `outcome`: `attention` (rejected, missed, unknown, or the workflow failed), `pending` (still going) or `ok`. Each occurrence carries its `repository` and `outcome`. An outcome filter looks through the newest 500 dispatches. |
| `GET /api/events` | Server-sent events: a `change` event after anything is written (an API write, a scheduler tick that changed state, or a [webhook delivery](#webhook)). The operator UI requests `?scoped=1&since=<revision>` for a `sync` event with the current `revision` and the `changes` after `since`, then `change` events with `previous`, `revision` and `changes`, both with `webhooks`, whether the webhook is [working](#how-old-an-answer-can-be). Each entry names a resource (for GitHub's, `runs` is a repository's run list, `run` one run's jobs and `release` a repository's release view) and may specify its repository or record ID, and as `seen` a revision: an answer whose `X-Scheduler-Revision` is at least that new shows the change already. Operator sync and schedule or attempt changes include the global review count for the sidebar, History shortcut and Duo tabs. Each of these events has its revision as its `id`, and a `Last-Event-ID` header counts before `since`. Without `changes`, the [change log](#change-log) no longer has them all, or never had that revision, and a page reads everything. Otherwise it reads what the changes name, and nothing when it missed none, also after a restart. Returning to a visible page still refreshes immediately, even with the stream pending. When the stream then connects, the page reads again only if that refresh failed, or if the stream names a change the page shows and a repository was `unavailable` in the refresh or an answer's `X-Scheduler-Revision` is older than the stream's. API tokens and default streams receive only the number of the log's newest entry, without identifiers. |
| `POST /api/attempts/:id/reconcile` | Look for the run of an unknown or unlinked accepted attempt. |
| `POST /api/attempts/:id/resolve` | Body `{"outcome":"not_dispatched"}` or `{"outcome":"dispatched","runId":123}`. |
| `GET /api/runs?repository=&workflow=&branch=&event=&limit=` | Recent [workflow runs](#following-runs) of every workflow in the repository, newest first (default 30, max 100). `workflow` is a file name or ID. With no `repository`: the newest runs across every repository the caller can reach (default 50, max 100; the other filters do not apply), with `unavailable` naming any repository GitHub did not answer for. Every run carries its `repository`, `workflowPath` (GitHub's `path` without any `@ref` suffix, or `null`), and `can: { rerun, rerunFailed, cancel }` (what GitHub allows on that run, not the caller's permission; `rerun` and `rerunFailed` are false once the run was first started more than 30 days ago), and the list its `checkedAt`: when its read of GitHub started, the oldest of them across repositories. A list without `workflow`, `branch`, `event` or `limit`, and each repository's part of the list across all of them, may be a [saved answer](#saved-answers); `fresh=1` always reads GitHub. |
| `GET /api/runs/:id?repository=` | One run (with `workflowPath` and `can: { rerun, rerunFailed, cancel }`) and the jobs of its latest attempt, with their steps. |
| `POST /api/runs/:id/rerun` | Re-run a finished workflow run on its original commit. Body `{repository, failedOnly?}` (`failedOnly` defaults to `false`). Sends one request to GitHub with a single-repository `actions: write` token, never retried automatically. Returns `202` with `{repository, runId, failedOnly}`, `409` with GitHub's reason on a refusal (invalidating saved answers), `404` when missing or outside the token's repositories, or `502` on a timeout or upstream error (GitHub may have started it; check `GET /api/runs/:id` before trying again). Reopens a linked dispatch in History and re-follows a deployment Pipeline started. Needs `manageRuns`. |
| `POST /api/runs/:id/cancel` | Cancel a queued, waiting or running workflow run. Body `{repository}`. Sends one request to GitHub with a single-repository `actions: write` token, never retried automatically. Returns `202` with `{repository, runId}`, `409` with GitHub's reason on a refusal, `404` when missing or outside the token's repositories, or `502` on a timeout or upstream error (GitHub may have cancelled it; check `GET /api/runs/:id` before trying again). Needs `manageRuns`. |
| `GET /api/jobs/:id/log?repository=` | A finished job's log as `text/plain`, at most its last 512 KB. `409` while the job is still running; `503` with `Retry-After` while four other logs are downloading. |
| `GET /api/release-notes?repository=&runId=` | Preview [release notes](#release-notes-and-public-changelogs) for one snapshot. Requires `release` or `flagOwner`. |
| `POST /api/release-notes` | Replace the edition for a snapshot. Requires `flagOwner` or the operator. |
| `GET /api/release-notes/history?repository=` | Editorial and publication history. Requires `release` or `flagOwner`. |
| `GET /api/distribution?repository=` | [Apple distribution](#observing-apple-distribution) for one repository. Requires release permission. |
| `POST /api/distribution/compare?repository=` | Compare historical evidence without importing it. Requires release permission. |
| `POST /api/distribution/import?repository=` | Import historical build evidence atomically. Operator only. |
| `GET /api/releases/builds?repository=&build=` | [Build history](#build-history-and-release-decisions) and optional exact build detail. Requires release permission. |
| `GET /api/releases?repository=` | What a [release](#cutting-releases) would start from: `checkedAt` (when its read of GitHub started), `defaultBranch`, `head` (`sha`, first line of `message`, `committedAt`, `url`), `latest` release (`tag`, `url`, and `releasedAt`, its tag's date), `unreleased` commit count with the newest 20 `commits` (`sha`, `message`, `author`, `committedAt`, `url`) and `compareUrl`, the `next` `patch`, `minor` and `major` tags, `suggested` as `{bump, reason}` (`bump` null when the commits could not all be read) naming [the one the commits call for](#suggested-version), and the latest release's `runs`. `patch` is the repository's [automatic patch release](#automatic-patch-releases) as `{afterDays, dueAt}` (`dueAt` null until there is a release), or `null` when off. `mode` is `"tag"` or `"dispatch"` (see [tag-last releases](#tag-last-releases)), and `workflow` the file of the workflow a dispatch repository releases with, else `null`; for a dispatch repository, `runs` includes `Release <latest tag>` and `Rebuild <latest tag>`, and `attempt` is the newest release run for a later version as `{tag, state: "running" \| "failed", badge, run}`, or `null`. `rebuild` is `null` unless the workflow supports [new TestFlight builds](#publish-new-build) and a stable release exists. Otherwise it gives the stable `tag`, the version for public testing (`publicTag`), whether a build can start (`available`) and the latest rebuild `run` or `null`. `public` is `null` unless the repository can [make a release public on TestFlight](#making-a-release-public-on-testflight); then it is `{workflow, runs}`, `runs` holding the newest TestFlight Public run for `rebuild.publicTag` (otherwise the latest release) as `{tag, state: "queued" \| "running" \| "succeeded" \| "failed", run}`, or empty when it has none. `deployment` is `null` unless the repository has a [staging or production workflow](#staging-and-production); then it is `{staging, production, aheadOfProduction, canPromote, promoteBlocked}`, with each environment as `{workflow, deployedSha, latestRun, badge}`: the workflow's file (`null` without one), the commit that runs there (`null` when none was found), its newest run and how that went. `canPromote` is true when staging runs another commit than production, CI passed on it and no promotion is queued or running. `promoteBlocked` is `{ci: "running" \| "failed" \| "missing", reason}` when only CI stands in the way, else `null`. For a repository on the Releases page it may be a [saved answer](#saved-answers); `fresh=1` always reads GitHub. |
| `GET /api/builds/v1/preview` | [Workflow only](#frozen-builds-v1). Resolve flags for the selected `sha` or retrieve the reservation. |
| `POST /api/builds/v1/reserve` | Workflow only. Freeze one numbered build for the authenticated run. |
| `GET /api/builds/v1/snapshot` | Workflow only. Read this run’s reservation and receipt. |
| `GET /api/builds/v1/notes` | Workflow only. Preview this run’s [release notes](#release-notes-and-public-changelogs). |
| `POST /api/builds/v1/notes` | Workflow only. Save the edition for this run’s reservation. |
| `GET /api/builds/v1/notes/history` | Workflow only. The app’s editions and publications. |
| `POST /api/builds/v1/receipt` | Workflow only. Record the inspected product for this snapshot. |
| `GET /api/feature-flags/repositories` | Enrolled repositories, including those outside the Releases list. A token with `release` or `flagOwner` sees its own. |
| `GET /api/feature-flags` | [Build flags](#build-feature-flags) for `repository`, optionally `featureId` or `revision`. `badge` says what the repository's flags still need. Requires `release` or `flagOwner`. |
| `GET /api/feature-flags/import` | What an import of `repository` would do now, writing nothing. Requires `flagOwner` or the operator. |
| `POST /api/feature-flags/import` | Import declarations from the default branch. Requires `flagOwner` or the operator. |
| `POST /api/feature-flags/decision` | Choose where a flag ships. Requires `flagOwner` or the operator. |
| `GET /api/release-repositories` | The repositories on the Releases page. An API token needs `release` and gets only those in its repositories. |
| `POST /api/release-repositories` | Add one. Body `{repository, patchAfterDays?}`: `repository` must be installed (and, for a token, one of its repositories); `patchAfterDays` sets its [automatic patch release](#automatic-patch-releases) as `PUT` does, and left out keeps the current setting. Adding one already there changes nothing else, so a retry is safe. `201` with the list as the caller sees it. An API token needs `release`. |
| `PUT /api/release-repositories?repository=` | Set its [automatic patch release](#automatic-patch-releases). Body `{patchAfterDays}`: whole days from 1 to 3650, or `null` for off. Returns `{repository, patchAfterDays}`; `404` when it is not on the list. Operator only. |
| `DELETE /api/release-repositories?repository=` | Take one off. Returns the list. Operator only. |
| `POST /api/releases` | Cut a release. Body `{repository, tag, sha}`: `sha` must be the current head, and `tag` a version after the latest. `201` with `{release: {repository, tag, sha, tagUrl}}`; a retry of a release that exists returns `200`. For a dispatch repository it starts the release workflow instead: `202` with the `release` and its `run` (`id`, `htmlUrl`, or `null` when GitHub did not say), or `200` with the run already going for that version. When it starts a workflow, as the four below do, it [waits its turn](#starting-a-workflow-once), and is a `503` after 30 seconds. |
| `POST /api/releases/rebuild` | Publish another TestFlight build using `{repository, tag, sha}` with release permission. Returns the release and run, or rejects an unsupported workflow or stale head. |
| `POST /api/releases/public` | [Make a shipped version public on TestFlight](#making-a-release-public-on-testflight). Body `{repository, tag}`: the repository must be on the Releases page and have the TestFlight Public workflow, and `tag` an existing `vX.Y.Z` release tag of it; otherwise `422` (`404` when it is not on the page). `202` with `{promotion: {repository, tag, run}}` (`run` is `{id, htmlUrl}`, or `null` when GitHub did not say), or `200` with the run already queued or running for that version. An API token needs `release`. |
| `POST /api/releases/staging` | [Deploy a commit to staging](#staging-and-production). Body `{repository, sha?}`: `sha` is a full commit SHA on the default branch, its head when left out. `202` with `{deployment: {repository, environment, sha, run}}` (`run` is `{id, htmlUrl}`, or `null` when GitHub did not say), or `200` with the run already queued or running for that commit; `422` without the workflow or for a commit that is not on the branch. An API token needs `release`. |
| `POST /api/releases/promote` | [Promote a commit from staging to production](#staging-and-production). Body `{repository, sha?}`: `sha` is a commit staging has deployed, the one it runs when left out. `202` as above; `409` when staging has not deployed it, when CI has not passed on it (the `error` says whether it is running, failed or never ran), or while a promotion is queued or running, with that `run`; `422` as above. An API token needs `release`. |
| `GET /api/tokens` | Unrevoked API tokens. Operator only, like every `/api/tokens` route. |
| `POST /api/tokens` | Issue a token. Returns `{token, secret}`. |
| `PUT /api/tokens/:id` | Replace `name`, `permissions`, `repositories` and `limits`. Leaving `limits` out keeps the current ones. |
| `POST /api/tokens/:id/regenerate` | Replace the secret. Returns `{token, secret}`. |
| `DELETE /api/tokens/:id` | Revoke. |
| `GET /api/webhook` | The [webhook](#webhook): `badge` (`Off`, `No delivery yet`, `Catching up`, `Catch-up failed`, `Events missing` or `Working`), whether it is `working`, the `events` to subscribe the App to, its `secret` (`null` while off), the last `delivery` (`at`, `event`, `repository`), and the last `catchUp` (`at`, and `found`, a sentence on what it found or why it failed). Operator only, like the next three. |
| `GET /api/relay?repository=&after=` | [Relay delivery health](#relay-delivery-health). Requires `relay` and an installed repository in scope. The operator can omit the repository. |
| `POST /api/relay/replay` | Requeue a retained failure with `repository`, `deliveryId` and `generation`. Same permission and scope as the read. |
| `GET /api/webhook/events` | Asks GitHub (`GET /app`) which of those events the App is subscribed to: `events`, each with its `name`, `badge` (`On` or `Missing`) and, for a missing one, what is `late` without it; and `settingsUrl`, the page of the App's settings where they are turned on. `502` when GitHub can't be asked. |
| `POST /api/webhook` | Make a new secret, which turns the webhook on or replaces the old secret at once. `201` with the same shape. |
| `GET /api/connections` | What is [connected](#connecting-apple-and-kanvil): `apple` (`keyId`) and `kanvil` (`url`, and `fixed` when the server's settings decide it), each `null` while off, `unreadable` when they were saved under another operator token, and `apps`, each with its `repository`, `badge`, `checkedAt` and the `project` its cleanup tickets go to. No key or token is returned. Operator only, like the next five. |
| `GET /api/connections/projects` | Asks Kanvil for the `projects` (`id`, `name`) its token can add tickets to. |
| `PUT /api/connections/apple` | Connect App Store Connect with `issuerId`, `keyId` and `privateKey`. Apple is asked first, and a refusal is `422` naming the field. This and the next three answer with the shape of `GET /api/connections`. |
| `PUT /api/connections/apple-webhook` | Operator only. Replace a connected app’s [signing secrets](#connecting-apple-and-kanvil) with `{"appId":"123456789","secrets":["…"]}`. Returns no secrets. Unknown app IDs get 404, disconnected or file-managed apps 409 and invalid or reused secrets 422. |
| `PUT /api/connections/kanvil` | Connect Kanvil with `url` and `token`, checked the same way. |
| `PUT /api/connections/tickets` | Send the cleanup tickets of `repository` to `projectId`, or to nowhere with `null`. |
| `DELETE /api/connections/apple`, `DELETE /api/connections/kanvil` | Disconnect it and delete its credentials. |
| `DELETE /api/webhook` | Turn the webhook off: its secret is deleted and GitHub is [checked every minute](#how-old-an-answer-can-be) again. `200` with the same shape. |
| `POST /webhooks/github` | Where the GitHub App delivers. No auth: a delivery must carry `X-Hub-Signature-256` made with the secret. `204` when accepted, `401` for a bad signature, `429` after 30 bad signatures per minute from one client, `404` while the webhook is off, `409` for a reused delivery ID with a different body, `400` for a body that isn't JSON, `413` over 1 MB. |
| `GET /api/github-usage?hours=` | How many requests Pipeline made to GitHub and what for, in the current hour and those before it (default 24, max 720). Returns `{usage, installations}`. Each `usage` row is `{hour, cause, answer, n}`: `cause` is `page` (a signed-in browser), `api` (a bearer token, MCP included), `webhook` (checking what a delivery is about, [looking for missed ones](#missed-deliveries), and reading [saved answers](#saved-answers) again), `scheduler` (dispatches and run checks) or `patch` (automatic patch checks), and `answer` is `ok`, `unchanged` (a `304`, which costs no rate limit), `limited` (refused by a rate limit) or `failed` (any other error, or no answer). A read several callers share counts for the one that started it. Counts are saved once per tick and kept for 30 days. `installations` is each installation's newest rate limit since startup: `{installation, remaining, resetAt}`. Operator only. |
| `GET /healthz` | Liveness, no auth. |
| `GET /readyz` | `200` when requests may be sent here: the database is reachable and this copy is not stopping. `503` otherwise, with `status` `not_ready` or `stopping`. Also the version, last completed dispatch pass time, and whether this copy does the [background work](#copies) (`backgroundWork`; `null` when the database does not answer); no auth. |

`/api/workflows`, `/api/refs`, `/api/runs`, `/api/jobs` and `/api/releases` return `404` when the App is not installed on the repository, which is also the answer when `repository` is missing or outside an API token's list. They return `503` when the installed repositories can't be loaded, and `502` when GitHub can't answer.

```sh
curl -H "Authorization: Bearer $OPERATOR_TOKEN" -H "Content-Type: application/json" \
  -d '{"name":"Nightly","repository":"example-org/api","workflow":"nightly.yml","ref":"main","cron":"0 3 * * *","timezone":"Europe/Berlin","inputs":{"suite":"full"}}' \
  http://localhost:8080/api/schedules
```

## API tokens

The operator can issue any number of API tokens, so an agent gets its own credential with only the access it needs. The Tokens page (**Settings → Tokens**, `/tokens`) creates, edits, regenerates and revokes them; the API below does the same. Use one as `Authorization: Bearer gsch_...`. A token works on `/api` and [`/mcp`](#mcp) only: it can't open a UI session or load a page, and it can't manage tokens. `/api/tokens` always returns `403` to an API token, since one that could manage tokens could grant itself anything.

```sh
curl -H "Authorization: Bearer $OPERATOR_TOKEN" -H "Content-Type: application/json" \
  -d '{"name":"release-agent","permissions":{"read":"own","create":true,"trigger":"own"},"repositories":["example-org/api"]}' \
  http://localhost:8080/api/tokens
```

The secret appears only in the response to `POST /api/tokens` and `POST /api/tokens/:id/regenerate`. Only its SHA-256 hash is stored, so a lost secret can't be recovered, only regenerated. Regenerating stops the old secret at once and keeps the token's ID, settings and schedules. Changes to a token apply from its next request, and end any event stream it has open. `lastUsedAt` is updated at most once a minute per token, and an open Tokens page shows it after the next scheduler tick.

**Permissions.** A permission left out means none, so a new token can do nothing until granted.

| Permission | Values | Grants |
|---|---|---|
| `read` | `none`, `own`, `all` | Schedules, occurrences, and the event stream. |
| `create` | `true`, `false` | Creating schedules. |
| `edit` | `none`, `own`, `all` | Changing a schedule's fields. |
| `pause` | `none`, `own`, `all` | Pause and resume. |
| `trigger` | `none`, `own`, `all` | Manual dispatch. |
| `delete` | `none`, `own`, `all` | Deleting a schedule and its history. |
| `attempts` | `none`, `own`, `all` | Reconciling and resolving attempts. |
| `runs` | `true`, `false` | Reading workflow runs, their jobs and logs, in its repositories. |
| `manageRuns` | `true`, `false` | Re-running and cancelling workflow runs in its repositories. Covers every run in those repositories, release and deployment runs included, also for a token without `release`. Off by default (existing tokens stay off until granted). |
| `relay` | `true`, `false` | Inspect Relay health and requeue failed webhooks for its repositories. Off by default. |
| `flagOwner` | `true`, `false` | Read, import and change feature flags and edit release notes for its repositories. |
| `release` | `true`, `false` | Reading and comparing Apple observations, reading release notes, build flags and a repository's release state, including the latest tag's runs, cutting releases, making them public on TestFlight, and [deploying to staging and production](#staging-and-production), in its repositories; reading the [Releases page's list](#cutting-releases) and adding its repositories to it, with their automatic patch release. |

`own` means schedules this token created; `createdByToken` on a schedule names its creator and is `null` when the operator created it. The workflow and ref lists need `create` or `edit` to be granted. `GET /api/meta` and `GET /api/cron-preview` work for any token.

**Repositories.** `repositories` is required: `null` means every repository the GitHub App is installed on, and otherwise it is a non-empty list of installed repositories. The list bounds everything. A schedule in another repository is out of reach whatever the permissions say, and that repository can't be chosen for a new or edited schedule or listed in `GET /api/meta`, `/api/workflows` or `/api/refs`.

**Refusals.** A permission that isn't granted returns `403` naming it. A schedule the token can't read (outside its repositories, or not covered by `read`) returns the same `404` as a missing one, whatever the action. A schedule it can read but can't act on returns `403`. So `read` also limits every other permission: `edit: "all"` with `read: "own"` reaches only the token's own schedules.

**Limits.** `limits` is optional. Each field is a positive whole number, and one left out means no limit. The operator sets them per token; there are no defaults, and the operator's own requests are never limited.

| Limit | What it does | Refusal |
|---|---|---|
| `minIntervalMinutes` | The shortest gap allowed between a schedule's runs, checked against its next 200 runs when this token creates or edits it. | `400` with a `cron` field error |
| `maxSchedules` | How many undeleted schedules this token may have created. Paused schedules count. | `409` |
| `triggerCooldownMinutes` | The shortest time between manual dispatches of one schedule through this token, counted from that schedule's latest manual dispatch by anyone. | `429` with `Retry-After` in seconds |

Lowering a limit doesn't change existing schedules, which keep running. It applies to the token's next create, edit or trigger, so an edit that leaves a too-frequent cron in place is refused.

**Retrying a create.** A name is unique among the schedules one token created, so a token can safely repeat `POST /api/schedules`. If it already has a schedule with that name and all the other fields match after validation, the response is that schedule with `200`, and nothing is created or counted against `maxSchedules`. If any field differs, the response is `409` with `{"error", "scheduleId"}` and the schedule stays as it was. Renaming a schedule with `PUT` to a name its creating token already used returns `409` with a `name` field error, for the operator too. A deleted schedule frees its name. Other tokens and the operator can use the same name, and the operator can repeat a name. On upgrade, a token's repeated names get ` (<id>)` appended, until the name is free, on all but the oldest. Those schedules keep running.

**Revoking.** `DELETE /api/tokens/:id` stops the secret at once and frees the name. Schedules don't depend on any token, so narrowing or revoking one leaves its schedules running. They keep showing its name, with `revoked: true` in `createdByToken`, and the operator can still manage them.

## MCP

`POST /mcp` serves the API as typed tools to MCP clients, on protocol `2026-07-28` and on earlier revisions that use the `initialize` handshake. The endpoint keeps no sessions, so clients don't need to reconnect after a restart.

```json
{
  "mcpServers": {
    "pipeline": {
      "type": "http",
      "url": "https://pipeline.example.com/mcp",
      "headers": { "Authorization": "Bearer <your API token>" }
    }
  }
}
```

**Access.** Send an [API token](#api-tokens) or the operator token as a bearer token. No credential, a bad one, or only a session cookie gets `401`. Any request with an `Origin` header gets `403`, because browsers have no reason to reach this endpoint. `GET` and `DELETE` get `405`.

**Tools.** Each tool makes the API call shown with the caller's own token, so its [permissions, repositories and limits](#api-tokens) apply as they do on `/api`, and a change to the token applies from its next call. Every token sees all the tools. A refused call returns `isError: true` with the API's JSON body as text, so the agent sees field errors and the name of any missing permission.

| Tool | API call |
|---|---|
| `list_repositories` | `GET /api/meta`, returning `repositories` and `repositoriesError` only |
| `list_workflows(repository)` | `GET /api/workflows` |
| `list_refs(repository)` | `GET /api/refs` |
| `preview_cron(cron, timezone)` | `GET /api/cron-preview` |
| `list_schedules` | `GET /api/schedules` |
| `get_schedule(id)` | `GET /api/schedules/:id` |
| `create_schedule(name, repository, workflow, ref, cron, timezone, inputs?)` | `POST /api/schedules` |
| `update_schedule(id, name, repository, workflow, ref, cron, timezone, inputs?)` | `PUT /api/schedules/:id` |
| `pause_schedule(id)` | `POST /api/schedules/:id/pause` |
| `resume_schedule(id)` | `POST /api/schedules/:id/resume` |
| `trigger_schedule(id)` | `POST /api/schedules/:id/trigger` |
| `delete_schedule(id)` | `DELETE /api/schedules/:id` |
| `list_occurrences(scheduleId?, repository?, outcome?, limit?)` | `GET /api/occurrences` |
| `reconcile_attempt(id)` | `POST /api/attempts/:id/reconcile` |
| `resolve_attempt(id, outcome, runId?)` | `POST /api/attempts/:id/resolve` |
| `get_relay_health(repository, after?)` | `GET /api/relay` |
| `replay_webhook(repository, deliveryId, generation)` | `POST /api/relay/replay` |
| `list_runs(repository?, workflow?, branch?, event?, limit?)` | `GET /api/runs` |
| `get_run(id, repository)` | `GET /api/runs/:id` |
| `rerun_run(id, repository, failedOnly?)` | `POST /api/runs/:id/rerun` |
| `cancel_run(id, repository)` | `POST /api/runs/:id/cancel` |
| `get_job_log(id, repository)` | `GET /api/jobs/:id/log` |
| `preview_release_notes(repository, runId)` | `GET /api/release-notes` |
| `edit_release_notes(repository, runId, snapshotId, entries, expectedRevision, reason, requestId)` | `POST /api/release-notes` |
| `release_note_history(repository)` | `GET /api/release-notes/history` |
| `list_flag_repositories()` | `GET /api/feature-flags/repositories` |
| `list_feature_flags(repository, revision?)` | `GET /api/feature-flags` |
| `get_feature_flag(repository, featureId)` | `GET /api/feature-flags` with `featureId` |
| `decide_feature_flag(repository, featureId, action, reason?, expectedRevision?, requestId?)` | `POST /api/feature-flags/decision` |
| `preview_flag_import(repository)` | `GET /api/feature-flags/import` |
| `import_feature_flags(repository, sha, reason?, expectedRevision?, requestId?)` | `POST /api/feature-flags/import` |
| `get_build_history(repository, build?)` | `GET /api/releases/builds` |
| `get_release(repository, sha?, variant?, fresh?, build?)` | `GET /api/releases` |
| `cut_release(repository, tag, sha, expectedRevision?)` | `POST /api/releases` |
| `rebuild_release(repository, tag, sha, expectedRevision?)` | `POST /api/releases/rebuild` |
| `make_release_public(repository, tag)` | `POST /api/releases/public` |
| `deploy_staging(repository, sha?)` | `POST /api/releases/staging` |
| `promote_release(repository, sha?)` | `POST /api/releases/promote` |
| `list_release_repositories` | `GET /api/release-repositories` |
| `add_release_repository(repository, patchAfterDays?)` | `POST /api/release-repositories` |

`/api/events` and `/api/tokens` have no tools. There are no MCP resources, prompts or subscriptions, and no MCP OAuth.

## Finding things

Every list (Schedules, History, Runs, Releases) has a filter button beside its heading. It holds a repository picker wherever the rows belong to repositories, a picker for the states people look for (a schedule that is paused or whose last dispatch needs attention; a dispatch that needs attention, is in progress or went fine; a run that is running, failed or succeeded; a repository with unreleased commits or a failed release), and a search box. Active filters show as chips under the heading, each removing its filter, and they are part of the page's address, so a link or a reload keeps them. Repository names link to that repository's runs, and the History link in the navigation counts the dispatches waiting for review.

## Following runs

The Runs page (`/runs`) follows workflow runs without leaving Pipeline: every workflow and event in every repository the GitHub App is installed on, newest first, not only the runs Pipeline dispatched. Its filter button narrows the list to one repository, to a status, or by search. Choose a run to see its status, event, branch or tag, commit and duration, and each job of its latest attempt with its steps. "Show log" loads a finished job's log, scrolled to its end. Each run reports `can: { rerun, rerunFailed, cancel }` from the server: finished runs within 30 days of first starting offer **Re-run all jobs** (plus **Re-run failed jobs** when they failed, timed out or were cancelled), and unfinished runs offer **Cancel run**, from both the detail head toolbar and the right-click menu on Runs, Releases and linked dispatches in History. Each action asks first with the workflow, repository, branch and commit, sends one request to GitHub with a single-repository `actions: write` token (never retrying automatically), and refreshes the run; re-running a linked dispatch reopens it in History (restarting its 48-hour polling window and ignoring late reads of earlier attempts) and re-running a deployment Pipeline started follows it again so a failed re-run is reported once. While anything shown is queued or in progress, the page reads it again every 10 seconds. When work finishes it goes back to the [idle checks](#how-old-an-answer-can-be), which stop while the webhook is working. Hidden pages do not poll. Running times (a run's, each job's and step's, and a running run's in the list) count up every second between reads. With the [webhook](#webhook) set up, a run or job starting or finishing shows within moments instead of at the next read; GitHub sends no event per step, so steps still move on the 10-second read. Run links on History and the schedule detail open here; "Open on GitHub" is one click away. `?repository=&run=` keeps the choice in the URL.

If a refresh temporarily fails, the selected run keeps its last successful jobs and open logs with a warning and a retry action. Missing runs and denied access clear those details. In the demo, open the failed `retry-demo` run under `acme-labs/site`, then return to the page to see the retry state.

Concurrent requests for the same runs or jobs share a GitHub read while it is in progress. Logs are downloaded separately. These reads use Actions read access, so the App needs no extra permission. GitHub hands a log out as a redirect to short-lived storage; Pipeline fetches it without its token and streams it through a 512 KB tail buffer, so a long log costs no more memory than a short one. At most four logs download at once. GitHub's REST API has no log for a job still running.

### Saved answers

Pipeline saves its last answer from GitHub for each repository on the Releases page and for each repository's plain Runs list, in its database. `/releases` and `/runs` embed them, so a page opens on them at once, also after a restart or upgrade. The list across all repositories is put together from the lists of each.

- **Kept current.** A [webhook](#webhook) delivery marks what [it can have changed](#what-a-delivery-refreshes) of its repository's saved answers as out of date, and a tag or workflow started through Pipeline marks them all. They are read again one second after the last delivery about that repository, or five seconds after the first when deliveries keep coming, one repository at a time. Then open pages are told, once. This happens with no page open, so the next page to open is current. The mark is stored, so a change that arrives just before a restart is acted on after it. A read that fails keeps the saved answer and its mark and is made again at the next tick, then at most once a minute, and not before a rate limit ends.
- **When one answers a request.** `GET /api/releases` and `GET /api/runs` give the saved answer when nothing marked it and it is young enough. While something in it is queued or running, or was started through Pipeline in the last two minutes, that is under 10 seconds since its read started. Idle, it is under 10 minutes while the webhook is [working](#how-old-an-answer-can-be), and under 60 seconds otherwise. When none stands they read GitHub and save what it says; callers at the same moment share that read. Someone pulling to refresh, or pressing the retry button, sends `fresh=1`, which always reads GitHub.
- **When one never does.** Cutting, rebuilding, promoting, deploying and automatic patch releases read GitHub themselves. The release view of a repository that is not on the Releases page is not saved. Neither are filtered run lists, runs or logs.

Each answer carries `checkedAt`, when its read of GitHub started. The Releases and Runs pages show how long ago that was, or "Checking…" until this visit's first read answers; a repository on Releases whose last read failed keeps its version under a warning. An answer is saved only over one whose read started earlier, so a slow read never replaces a newer one. A browser also keeps its own last answers and paints whichever copy is newer. Removing a repository from Releases deletes its saved view.

Some answers cannot change. For a repository on the Releases page they are saved, and while one is kept GitHub is not asked for it again: not after a restart, nor by a `fresh=1` read or an automatic patch release.

- the commits between two commits, by both SHAs
- the commit a release tag is of and its date, by the SHA the tag points at, so a tag that was moved is read again
- whether a finished staging or production run deployed, by run and attempt, once all its jobs have finished, so a re-run is read again

The newest 20 of each are kept per repository. Removing the repository from Releases deletes them.

## Webhook

With the webhook, the GitHub App tells Pipeline the moment a workflow run or job is queued, starts, waits for approval or finishes, a commit is pushed to the default branch, or a version tag is made or deleted, and the Runs and Releases pages can refresh the affected repository without reloading unrelated pages. A delivery has the [saved answers](#saved-answers) it can have changed read again, and open pages are told when the new ones are there, so many tabs cost one read. That refreshes the affected release row even when it is unselected or the phone is showing only the list.

For Relay, use the [public gateway addresses](#relay-gateway). The **Payload URL** in
**Settings → Webhook** (`/webhook`) uses the browser’s origin and is for direct delivery.

1. Keep the current secret when moving an existing App. For a new App, choose **Make a secret**.
   Provision that same secret on both Relay copies before switching the App.
2. In the GitHub App’s **Webhook** settings, enable **Active**, enter the gateway’s GitHub URL
   and matching secret, and select `application/json`. A direct-only installation uses the URL
   from the Webhook page instead.
3. Under **Permissions & events → Subscribe to events**, tick the five events below. GitHub offers an event once the App has its permission. It also reports which repositories the App is installed on; that needs no subscription.

   | Event | Permission it needs | Without it |
   |---|---|---|
   | **Workflow runs** | Actions: read | New and finished runs show late |
   | **Workflow jobs** | Actions: read | A run's jobs show late |
   | **Pushes** | Contents: read | New commits and version tags can show late |
   | **Branch or tag creation** | Contents: read | New version tags can show late |
   | **Branch or tag deletion** | Contents: read | Deleted version tags can show late |

   Late means at the page's next check of GitHub, and GitHub is then checked [as often as without a webhook](#how-old-an-answer-can-be). An App without some of them works otherwise. The Webhook page asks GitHub which are on, each time it is opened or returned to, and marks the others **Missing** with a link to the App's settings.
4. Check **Recent Deliveries** in GitHub for a signed delivery. Relay returns 202 after
   durable acceptance. Confirm [processing in Pipeline](#relay-delivery-health) separately.
   The GitHub event badge can show **Events missing** even when all four Relay links are healthy.

Before turning off delivery, disable the subscription and drain any queued work. **Turn off**
deletes Pipeline’s secret immediately. Rotating it also invalidates the previous value. Coordinate
rotation across the GitHub App, both gateway copies and Pipeline, then check for retained failures.

### Relay gateway

The hosted gateway uses `https://relay.maudeco.de`. Keep operator pages, credentials,
health checks and replay on the private Pipeline origin. Other installations substitute
their own gateway origin.

| Caller | Public destination |
| --- | --- |
| Pipeline GitHub App | POST `https://relay.maudeco.de/webhooks/github` |
| Xenon Apple distribution | POST `https://relay.maudeco.de/webhooks/apple/6841615652` |
| Trusted Actions workflows | [Build operations](#live-builds-and-the-public-cache) under `https://relay.maudeco.de/api/builds/v1/` |
| Xenon changelog consumers | GET `https://relay.maudeco.de/changelog/v1/xenon` |

Use the gateway origin for `RELAY_PUBLIC_URL` and the `origin` field of Xenon’s
`PIPELINE_BUILDS`. Preserve the Actions audience and app ID. Set `XENON_PUBLIC_FEED`
to the full changelog URL in both the protected workflow environment and Vercel production.
Keep the separate Apple feedback subscription and device registration service unchanged.

Leave all Relay settings unset for direct delivery only. To use the v1 gateway, give every Pipeline copy the same `RELAY_HOST` and `RELAY_CA_FILE`. Mount its own `RELAY_TOKEN_FILE` matching the gateway’s `peer-a` or `peer-b` (32 random bytes encoded as hex). Each copy connects outbound over Tailscale to **both** `wss://<host>:11443/v1/pipeline` and `wss://<host>:12443/v1/pipeline`, including when another copy leads the scheduler. Pipeline checks the certificate and hostname and sends its bearer token on the HTTP upgrade. The gateway needs no Pipeline listener or provider API credentials.

Provision matching provider signing secrets on both gateways and in Pipeline. Keep the
gateway’s durable queue and verified cache on local storage separate from device
subscriptions. Share Postgres and its receipts across Pipeline replicas. SQLite is for
single-copy Pipeline installations.

#### Operating checks and rollback

- In **Settings → Webhook**, confirm both Pipeline peers are connected to each Relay copy.
  Check queue depth, oldest arrival, failures and last success. For a retained event, correct
  the cause first, then [replay its current generation](#relay-delivery-health) once. Confirm
  the queue drains and the success timestamp advances. Do not trigger a new release to test delivery.
- Check that the feed matches the last confirmed public history. An unchanged quoted ETag
  sent in `If-None-Match` should return 304. Check the [website refresh](#xenon-website-refresh)
  in History and confirm the deployed manifest, earlier pages and note anchors. Run Xenon’s
  **TestFlight Internal** workflow on `main` with `preview_only=true` to verify the trusted
  caller. Both build preparation and upload must be skipped.
- During a switch, keep the previous ingress until delivery, runner, cache and failover checks pass.
  To roll back after retirement, restore the previous route and filter through the protected
  deployment workflow. Verify the direct endpoints before restoring the GitHub App, runner
  origin and both feed consumers. Redeploy the site and verify the live history again.
- Keep Apple distribution on a working signed receiver. The former Xenon website receiver
  returns 410 in Pipeline mode. If Relay must be disabled and no other receiver is available,
  pause only the distribution subscription, keep reconciliation enabled and verify fresh
  observations. Drain accepted events before disconnecting the peers. Preserve the gateway
  database, its WAL and Pipeline’s receipts across rollback.

#### Signed delivery protocol

The [v1 fixtures](test/relay-v1.json) preserve the original bytes. Each delivery connection has one request outstanding. Pipeline sends `{"v":1,"type":"next"}`, backs off with jitter on `empty`, and accepts only a v1 `delivery` with a UUID lease. The text limit is 2 MiB per delivery and 1 KiB per control message. Only these JSON POSTs are reconstructed in process.

| Route | Headers | Base64-decoded limit | Identity |
|---|---|---|---|
| `/webhooks/github` | `x-hub-signature-256`, `x-github-event`, `x-github-delivery` | 1 MiB | GitHub delivery ID |
| `/webhooks/apple/<numeric appId>` | `x-apple-signature` | 64 KiB | SHA-256 hex of the body |

Both paths verify the original signature even on retries. The delivery ID is lowercase SHA-256 hex of the UTF-8 route, a zero byte and the identity. Legacy direct GitHub calls without an ID still work but cannot be deduplicated. The database retains just the ID and body hash in each receipt, committed with the corresponding invalidation or observer wake. Replays with the same bytes succeed without repeating the work. A conflicting body gets 409.

Pipeline replies with `ack` only after commit, or `retry` on failure, echoing the ID and lease. It waits for `ok` or `stale` before pulling again. A disconnect leaves the lease for Relay to reclaim. Ping/pong runs every 15 seconds, reconnects use jittered exponential backoff capped at 30 seconds, and shutdown stops pulling and drains active work. Existing catch-up and provider rate limits still apply.

#### Live builds and the public cache

Each replica also opens a separate v1 `live` socket to each listener. Relay replies with `ready`, the app name, revision and ETag. A webhook backlog does not queue builds. Under `/api/builds/v1/` the only operations are GET `preview` (optional `?sha=` with 40 lowercase hex digits), `snapshot`, `notes`, `notes/history`, and POST `reserve`, `receipt`, `notes` (wire operation `writeNotes`). Each UUID identifies one request and response on that socket, with at most eight in flight. Relay carries only the original authorization and content type, with canonical base64 bodies up to 1 MiB. Pipeline applies the [same workflow trust and frozen build rules](#frozen-builds-v1) as on a direct request. Responses preserve status and JSON, with `Cache-Control: no-store`. A 503 or dropped reply can follow a committed write. Retry from the original run with identical inputs and note request ID. Read `snapshot` to recover the reservation and receipt.

Only the [public Xenon feed](#release-notes-and-public-changelogs) goes to the cache. Each scheduler tick and live reconnect checks the last complete, fresh Apple observation against the persisted public history. Private builds, empty feeds and failed or pending observations cannot replace cached content. A change to the anonymous bytes, including beta eligibility or expiry, gets a new revision under the shared database lock. The revision belongs to one app scope. Relay receives the full response and its strong ETag when behind. A lost acknowledgement is safe to retry. A conflicting or newer gateway revision stops that update. Keep both databases when recovering, restore missing history before resuming, and never reset the revision to force a write.

Read `GET /changelog/v1/xenon` on the public gateway without credentials. It returns 503 before the first seed, then the last good JSON even when Pipeline is offline. Send its quoted ETag in `If-None-Match` to get 304 while unchanged. Keep the last response on failure. Relay has no public event stream. Set `RELAY_PUBLIC_URL` on every copy to the gateway’s public origin. After a matching acknowledgement or reconnect, Pipeline requires a 304 with that exact ETag from this origin before marking the revision verified in `relay_changelogs`. It follows no redirects and sends no token. Failed verification retries on a later tick. Without this setting, feeds can be cached but website readiness stays unconfirmed.

#### Xenon website refresh

Keep one matching schedule in **Schedules** for `xenonbrowser/browser`, with workflow `distribution.yml`, ref `main` and exactly `{"dry_run":false}` as inputs. Leave it enabled. Its name and ID can vary. A missing, paused or ambiguous target leaves the latest refresh pending and logs a warning. Correct the schedule to resume. The daily reconciliation keeps its own timing.

An Apple notification wakes the observer for a fresh read. The periodic read also catches missed events. Only a change to the public feed, including public notes, Store availability or TestFlight installability, can trigger a refresh. Approval alone, private builds and stale reads cannot. Pipeline checks the current feed again after Relay confirms the public ETag. If a receipt arrives late or publication is interrupted, subsequent ticks pick up the latest verified content.

Look for `Refreshing the Xenon website` in the log. Its revision and occurrence ID link the publication to a manual occurrence in the schedule’s **History**. Pipeline records the ETag and attempt together across copies and restarts. Rate limits and definitely unsent requests retry against the latest verified feed and matching schedule after their retry deadline, even beyond the ordinary catch-up window. Check [dispatch outcomes](#dispatch-outcomes) and the linked workflow’s conclusion separately. An unknown dispatch goes through run reconciliation and is never replayed automatically. Resolve it in History before using **Run now**.

#### Relay delivery health

Use a gateway with private v1 `health` and `replay` support. Settings → Webhook
keeps GitHub delivery and catch-up visible independently. Relay reads both
listeners on separate authenticated sockets, including when pulls have stopped.
A and B are the configured listeners in port order. Pipeline A and B correspond
to their delivery credentials, `peer-a` and `peer-b`. Only sockets that pulled
work count. One missing link degrades the pair. An unreachable listener is
disconnected. A listener that opens but supplies no valid snapshot is stale.
If neither answers, counts are unknown. A new queue can have no success yet.

Both listeners share one durable queue. Depth includes leased, retrying and
retained deliveries. Oldest is the earliest known arrival still outstanding.
Legacy entries can have unknown age and source. Last success is an acknowledgement
within the last seven days. Each page lists up to 50 failures. To continue,
pass the last `deliveryId` as `after` when `more` is true. The page filters loaded
failures by source and search text. Only the operator can request the global
view, including storage pressure and unassigned failures. Token reads and writes
require the **relay** permission and are limited to the named GitHub repository
and its configured Apple app. The MCP tools use the same routes.

For a refusal, check the provider's signing settings, route and processing logs.
For an expired lease, check connectivity and worker capacity. Restore space or
drain the backlog before retrying a full queue. Confirm replay on the failed row,
or submit its exact ID and generation. A 202 queues the original event through
the usual signature and receipt checks. A 409 means the failure no longer
matches. After a 503 read again before retrying. The gateway compares the
generation atomically even across both copies and restarts. Pipeline records
the actor, ID, generation, time and result for 30 days. An interrupted request
stays unknown. No payloads or credentials are recorded in this audit.

With Cowtail configured, the Pipeline leader probes Relay on scheduler ticks,
independently of the gateway delivery loop. A link missing on two checks in a
row, admission pressure, retained failures or an outstanding event at least five
minutes old opens an incident. Repeated samples share a durable notification
key. Fresh evidence of recovery sends an informational item. A lost read never clears a queue
incident. Cowtail items have no approval action. Monitoring requires a running
Pipeline copy and its database. Monitor Pipeline readiness separately during
rollout. To roll back, restore the previous Pipeline image before downgrading
the gateway and keep both databases.


### Missed deliveries

GitHub sends a delivery once. One that finds Pipeline restarting or out of reach has failed, and GitHub does not send it again by itself. So when Pipeline starts, when another [copy](#copies) takes over the background work, and every 15 minutes while the webhook is on, it reads the App's list of deliveries (`GET /app/hook/deliveries`) back to the newest one it saw the last time, and marks the saved answers of each repository a failed one was about, to be read again as [any mark](#saved-answers) is. It does not ask GitHub to send anything again.

Every repository with a saved answer or on the Releases page is marked instead, once, when what was missed can't be known: at the first catch-up of a new webhook, when the list can't be read, when a failed delivery's repository isn't among the installed ones, and when the list does not reach back far enough. GitHub keeps three days of it, and Pipeline reads at most 1,000 deliveries at a time. Later catch-ups do not repeat that for the same gap. While a rate limit is on, the catch-up waits for it to end. A failed catch-up retries after a minute.

The Webhook page shows when the last catch-up ran and what it found. A catch-up costs about two requests, one for the list and one for the App's events, counted under `webhook` in `GET /api/github-usage`.

### How old an answer can be

The webhook is **working** when a signed delivery has arrived, GitHub reports all five events on, and the last catch-up, which must have run since Pipeline started or another [copy](#copies) took over, succeeded. Pipeline then waits to be told of changes. Otherwise it goes and looks.

| | Working | Not working, or no webhook |
|---|---|---|
| An idle saved answer stands for | 10 minutes | 60 seconds |
| An open, idle Runs or Releases page checks | when told of a change | after 1 minute, then 2, then every 4 |
| A change GitHub delivered shows | within seconds | within seconds, for the events that are on |
| A change GitHub failed to deliver shows | after the next catch-up, within 15 minutes; opening or returning to the page shows it once the answer is 10 minutes old | at the page's next check, within 5 minutes; opening or returning to the page shows it once the answer is 60 seconds old |

In both, a page with something queued or running checks every 10 seconds, and pulling to refresh or the retry button always reads GitHub. An open page that lost its event stream, or that holds something it could not read, checks as if the webhook were not working until that is over. Each interval starts after the previous read finishes. Returning to a page refreshes it at once. When the event stream drops or a live read fails, the page shows connection status and a retry icon. Retrying refreshes data without repeating an action or reloading an open editor.

### What a delivery refreshes

| Delivery | Run list | The run's detail, where it is open | Release view |
|---|---|---|---|
| `workflow_run` | yes | yes | when the run can change it (below) |
| `workflow_job` | no | yes | no |
| `push` | no | no | when it is to the default branch or of a version tag, deleting one included |
| `create`, `delete` | no | no | when it is of a version tag |
| Any other event | yes | yes | yes |

An `installation` or `installation_repositories` delivery is about no repository. It has the list of installed repositories read again. Open Runs pages are told, since the list across all repositories then covers others.

A run can change its repository's release view when:

- its workflow file is the release, TestFlight Public, staging or promotion workflow the saved view names;
- its workflow file is `ci.yml` and the saved view says CI keeps staging's commit from production;
- the repository releases by tag and a push of a tag starting with `v` started it, whatever its workflow;
- a push to the default branch started it, and its commit is not the head the saved view shows.

A version tag is a `vX.Y.Z` tag, with or without a prerelease. A delivery that lacks a field these need counts as one that can. While a repository on the Releases page has no saved view, any delivery about it has one read. So CI for pull requests costs no release reads.

## Build feature flags

Trusted build repositories appear automatically. Opening a catalog or preparing a build syncs its default-branch declaration. New IDs start in Dev and edits preserve existing choices. An invalid declaration, changed identity or unverified removal requires review. A verified public cleanup is picked up after merge. Manual import remains available for other repositories.

Open **Flags** at `/feature-flags` and choose a repository to see its flags, each with its toggle. A flag's name opens its hold, cleanup, builds and history. Filter by where a flag ships, or search. Retired records show only with **Retired** chosen. `/feature-flags?repository=example-org/mobile` links to one repository and `/feature-flags?flag=example-org/mobile/offline` to one flag. Each repository's row counts its flags, and says how many are not public and how many shipped ones wait for cleanup.

Each flag has one toggle with three states. **Dev** ships in Dev builds only. **Internal** adds internal TestFlight. **Public** adds public TestFlight and the App Store. A touch saves it for the next build. It changes neither Git nor any existing build and never dispatches a workflow. On a lost reply the page repeats the same request ID once. On a conflict the toggle returns to the current state.

Each verified inclusion links to the exact build on Releases, even for a repository outside the saved list. Open an archive with an Apple observer to review internal, public beta and Store copy. The pencil edits a feature’s launch in that edition. Testing instructions stay internal. Check the public summary and enter only approved highlight IDs. Saving preserves the other entries and can publish eligible notes automatically on Apple confirmation. Published public editions are read-only. Build decisions link back to the current flag.

Flags are compile-time inputs. Git describes the code a repository understands. Pipeline keeps availability, owner decisions and history. Neither reading nor changing a flag dispatches a build, changes Git or requires the app to contact Pipeline at runtime. The API previews audiences. It does not certify a build, freeze an archive or publish a release.

### Enrolling a repository

Commit `.github/feature-flags.json` to the default branch of a repository the GitHub App can read (Contents read). For example,

```json
{
  "version": 1,
  "features": [
    {
      "id": "offline",
      "name": "Offline reading",
      "rationale": "Read saved articles without a connection",
      "owner": "Mobile",
      "activationTicket": "APP-17",
      "prerequisites": ["APP-12", "LIB-42"]
    }
  ]
}
```

Use exactly those fields. IDs start with a lower-case ASCII letter and contain up to 100 lower-case letters, digits, dots, underscores or hyphens. Use ticket keys such as `APP-17`, unique prerequisites and a separate activation ticket. Tickets are references for people. Pipeline never reads them, and their status changes no decision or build. Each file holds at most 100 features and 256,000 characters, each feature up to 50 prerequisites. An empty features array is valid.

Then choose **Import feature flags** (the plus icon) on the Flags page and pick the repository. The page names the commit and what the import adds, changes and retires before it records anything. When the file changes later, the repository reads **Changed in Git** and offers the same import above its flags. Enrolling holds back releases of the repository from Pipeline until its [build workflow is trusted](#frozen-builds-v1).

Over the API, `GET /api/feature-flags/import?repository=owner/repo` returns the `sha`, `revision` and `changes` to review, or the refusal the import would give. The operator or a `flagOwner` token then calls `POST /api/feature-flags/import` with `{repository, sha}`, the `sha` being the full current default-branch SHA the review named. `reason`, `expectedRevision` (zero for the first import) and `requestId` are optional. Pipeline resolves the head and reads that exact commit. The first successful import enrolls the repository. Reimport after changing the file. Existing IDs retain their decisions. A new ID starts Dev only. An ID stays bound to its activation ticket. Omitting an ID on import retires it permanently. Repositories configured for [cleanup](#retiring-shipped-flags) also require a verified shipment, linked ticket and current Distribution decision. A held ID cannot be removed. A missing or malformed file never retires anything.

`GET /api/feature-flags?repository=owner/repo` returns the repository revision and status. An `unregistered` repository has revision zero. An enrolled repository has an imported `sha` and the current `head`. Even when those differ, an identical declaration blob is `current`. A `missing` file or an `inconsistent` blob leaves the saved flags visible with `builds: null`. A GitHub read failure returns 502. Only an unregistered repository can follow an unenrolled build path.

Add `featureId=offline` for one flag and its decision history, newest first. Its `activity` also includes imports from first appearance through retirement. Its `included` array lists verified receipts by run, version, build number, variant and verification date. Add `revision=N` to retrieve the immutable catalog and audit record at a positive revision. Every import or decision advances the repository revision by one. Changes publish a `feature-flags` event for the repository.

### Audiences and decisions

| Availability | Dev | Verified internal-only | Promotable (public testing and App Store) |
|---|---|---|---|
| `dev` | Yes | No | No |
| `internal` | Yes | Yes | No |
| `distribution` | Yes | Yes | Yes |

The three lists in `builds` are `dev`, `internalOnly` and `distribution`. Retired IDs appear in none. Use the internal preview only for a verified internal-only build that cannot be promoted. There is no separate App Store switch.

The operator may delegate decisions by issuing an API token with `permissions: {"flagOwner":true}`, for all repositories or a list. In the token editor, choose **Change feature flags**. Replacing permissions without it removes the grant. A release token can read flags in its repositories. It cannot import declarations, grant itself authority or change a flag.

Call `POST /api/feature-flags/decision` with a body such as

```json
{"repository":"example-org/mobile","featureId":"offline","action":"hold","reason":"Wait for owner review","expectedRevision":1,"requestId":"offline-hold-1"}
```

- `dev`, `internal` and `public` choose where it ships. `public` is stored as the availability `distribution`, which is accepted too. Only an owner widens availability, and it requires current declarations.
- `hold` records the reason and limits builds to Dev. It persists across imports, time, versions and completion. A delegated token must send `release_hold` first, which leaves the feature Dev only. The operator's next choice of builds lifts it.
- `shipped` records the owner's report of shipment for a Distribution feature. It does not verify Apple history. Shipment remains recorded after a rollback.

Each flag reports one `state`: `dev`, `internal`, `public` or `retired`. `hold` and `shipped` are separate fields.

A hold requires a reason, and every other write may carry one (up to 2,000 characters). Send `expectedRevision` to refuse a change when the repository's flags moved since you read them. Without it the write applies to the current revision. Send a repository-unique `requestId` (1–100 ASCII letters, digits, underscores or hyphens) to make a retry safe. An identical retry by the same actor returns the original receipt even after later changes. A competing revision or changed request under the same ID returns 409. Read again before making a new decision. The audit records actor, authority, time, reason, expected revision and prior and resulting decisions or import SHAs.

### Frozen builds v1

[Example trust settings, reservation and product](docs/build-v1.json) use a synthetic app. The contract runs in the build workflow, before archive and again before upload. Installing Pipeline alone cannot enforce a check inside a workflow. Adopt the calls below on every path, including schedules, direct dispatches, automatic patches, retries and reused CI products. An app with neither a registry nor workflow trust keeps its existing release behavior. An incomplete enrollment blocks new releases.

**Trust.** Set `BUILD_WORKFLOWS` to the fixture’s `trust` object. Use one audience unique to this Pipeline installation. Each app binds the exact repository name and immutable GitHub repository ID, default branch, app ID, bundle ID and platform to a map of workflow filenames and their permitted variants. Use a dedicated trusted file for each variant. Protect changes to those workflows and grant `id-token: write` only to trusted jobs. Request a fresh [GitHub Actions identity token](https://docs.github.com/en/actions/reference/security/oidc) with that audience and send it as `Authorization: Bearer <token>`. Pipeline checks the signature against GitHub's keys, issuer, audience, expiry, repository, ref, workflow, commit, run ID and event. Only `workflow_dispatch` and `schedule` qualify. Operator sessions, API keys and release grants have no access to these routes. A caller cannot select another run.

**Review.** Add an optional string `build_intent` input to the tag-last workflow alongside `tag`, `sha` and optional `rebuild`. In `get_release` or `GET /api/releases`, pass an optional full `sha` to review a selected commit. The default is the reported head. For enrolled repositories, `build` contains the dispatch and selected SHAs, revision, app identity, variant, declared and included IDs, individual decisions with reasons, and a `blocked` list. Use `fresh=1` for a fresh GitHub view. The confirmation shows exclusions and owner holds. Send `expectedRevision` on a cut or rebuild to reject a changed review. Both paths recheck at dispatch, including automatic cuts. A new dispatch returns its preflight under `release.build`. Reusing an active or successful run reports its frozen decision when available.

The selected commit must belong to the dispatch history. Both commits must carry the reviewed declaration. Dev only features and explicit holds stay out of internal and distribution builds without blocking them. Only a changed set of included distribution IDs compared with a verified product permits replacing the same source. A new reservation needs a higher number. Never move the release tag or reinterpret a previous archive.

**Workflow sequence.** Stop before publishing on an unavailable service, a non-success response, a mismatch or missing proof. Never fall back to a fresh resolution for an already uploaded build.

1. On a retry, fetch `GET /api/builds/v1/snapshot`. A 404 means this run has no reservation. Otherwise reuse the original snapshot, including its number and approved notes. A receipt of `null` means there is no verified product yet.
2. For a Pipeline dispatch parse `build_intent` as JSON and check its version against the tag without the leading v, its `dispatchSha` against the original GitHub SHA and its `sha` against the selected checkout. For a new run outside Pipeline call `GET /api/builds/v1/preview?sha=<selected SHA>` (defaulting to the dispatch SHA). Use the same fields from `build`, adding the version. A reserved run returns its existing snapshot instead. Stop on any `blocked` entry. Compare the IDs declared by the checkout with `declared`. Keep the shared release workflow's version, ancestry and tag checks.
3. Send exactly the fields in the fixture’s `reserve` object to `POST /api/builds/v1/reserve`. Use a positive decimal string of up to 15 digits for `number`, increasing within the app, platform and version across all variants. Supply the approved notes or their immutable revision as `approvedNotes` (string up to 32,000 characters or null). Approval and content selection belong to the trusted publisher. ID arrays are unordered and duplicate-free. Pipeline validates the candidate against the current revision, declarations and policy. A successful response includes `snapshot.id`, run identity, frozen inputs, decisions and reservation time. Compile only its `included` set.
4. Independently inspect the built product, including resources and dependencies. Send the observed fields in the fixture’s `receipt` to `POST /api/builds/v1/receipt`, replacing the example snapshot ID and digest. Use the lowercase SHA-256 of the archive. The normalized export values are `development` for Dev, `app-store-connect-internal` for a verified internal-only export, and `app-store-connect` for Distribution. Never copy expected values in place of measurements. Pipeline compares the workflow's evidence with the reservation and returns the snapshot and timestamped receipt. A receipt records product contents only. Apple availability is tracked separately.

Invalid input returns 400, missing or invalid identity 401, forbidden scope 403, and conflicting or stale evidence 409. An identical reservation or receipt returns the stored result even after later flag changes. Restart a changed build as a new run. Disabling workflow trust stops new requests and leaves stored history intact.

## Cutting releases

A repository releases by tag or [tag last](#tag-last-releases). By tag, a release is a `vX.Y.Z` tag pushed on a default-branch commit, and a workflow triggered by `push: tags: v*` builds and publishes it; the Releases page (`/releases`) does that push. Tag last, the page starts the release workflow, which tags when it succeeds.

The page lists the repositories you add to it ("Add", which offers every repository the GitHub App is installed on; the bin icon on a repository takes it off again, and changes nothing on GitHub). Each row shows the latest release tag, how many commits are unreleased, and a dot for how its latest release run went. Choosing one shows the latest version and when it was released, how its release run went, the release controls, the unreleased commits themselves, and the runs the latest tag started. Pick Patch, Minor or Major, each showing the tag it would cut, or Custom for any `vX.Y.Z` with an optional prerelease such as `v1.5.0-rc.1`, then "Cut". The bump [the commits call for](#suggested-version) is already chosen. After a confirmation, Pipeline creates an annotated tag at the head (message `<repo> X.Y.Z`) and then its ref. GitHub treats that like a pushed tag, so the release workflow starts. The page then follows the runs the tag started, each opening in the [run view](#following-runs), and reads again every 10 seconds until they finish, or for up to two minutes while GitHub has started none yet.

The list is what the page shows, kept in the database. A release cut by anyone, an API token or an [automatic patch](#automatic-patch-releases) included, puts its repository on it, so what an agent releases shows on the page; a retry that writes nothing, and a refused cut, add nothing. An API token with `release` can also add one of its repositories and set its automatic patch release (`POST /api/release-repositories`, the `add_release_repository` tool); changing the days from the page and taking a repository off are the operator's. The list is not a limit: what an API token may release is its `release` permission and its repositories.

The rules, checked against GitHub at the moment of the cut:

- **The head that was shown is the head that is tagged.** The request carries the commit SHA; if the default branch has moved since, it is refused with `409` and the new head, so nothing is released unseen. A [tag-last](#tag-last-releases) repository is not held to the head: see there.
- **Versions only go up.** A release tag is `v` plus a [semantic version](https://semver.org) without build metadata. It must come after the highest such tag in the repository, by semantic-version precedence (`v1.2.0-rc.1` comes before `v1.2.0`). Other tags (`nightly`, `app-v1.0.0`) are ignored.
- **A retry is the same release.** If the tag already points at that commit, the answer is `200` with the release and nothing is written. The same tag at another commit is a `409`.
- GitHub refusing the tag (a ruleset, a missing permission) is a `409` with GitHub's message. A timeout or GitHub error is a `502`; retrying is safe.

Each cut is logged with the repository, tag, commit and who cut it. Tags are unsigned unless a signing key is set.

### Suggested version

The page chooses a bump from the commits since the latest release, read as [Conventional Commits](https://www.conventionalcommits.org): a breaking change (`type!:` or a `BREAKING CHANGE:` footer) or a `feat:` suggests a minor, and anything else a patch. A major is never suggested, since going to one is a decision: the line under the choices counts the breaking changes, and you choose the major yourself. A repository with no release yet is offered `v0.1.0`, and a prerelease its final version. It is only the default: any version can be chosen, and an [automatic patch release](#automatic-patch-releases) is always a patch. Past the 250 commits GitHub lists in one comparison nothing is suggested (`bump` is `null`) and the page shows the exact count with a link to the full comparison on GitHub. Add `acme-labs/docs` to Releases in the demo to see this case. A version you chose yourself stays chosen when a refresh changes the suggestion.

### Tag-last releases

A repository can instead follow the tag-last contract (`RELEASES.md` in the public `MaudeCode/.github` repository): its release workflow is dispatched with the version and commit, and creates the tag itself as its last step, so a release that fails leaves no tag and the same version is released again. Pipeline tells the two kinds apart from the default branch's workflow files, with nothing to configure: a repository releases by dispatch when `.github/workflows/release.yml` has a `workflow_dispatch` trigger with inputs `tag` and `sha`, or, when there is no `release.yml`, when a workflow whose `name` is `Release` does. Any other repository releases by tag as above.

For such a repository the version checks apply (a version tag, after the latest), and the commit is the head or any commit since the latest release: on the page, each unreleased commit has a "Release" button beside it. The release stays on that commit whatever is merged afterwards, and the workflow's preflight is what refuses a commit that cannot be released. Pipeline then dispatches the release workflow on the default branch with inputs `{tag, sha}`, with the same `actions: write` token schedules use. It never creates the tag. A version's runs are the release workflow's runs titled exactly `Release <tag>`, which the contract's `run-name` gives them. While one of them is queued or running, cutting that version again returns it and starts nothing; after it failed, cutting it again starts a new run. The page shows a version in progress or failed with its run, and offers a failed version first ("Retry"), beside the usual next versions.

### Starting a workflow once

GitHub accepts a second dispatch of the same release without complaint, so Pipeline sees to it that a release, a rebuild, a public release, a staging deployment or a promotion is started once, however many requests ask for it and whichever [copy](#copies) they reach.

- **One start at a time per repository.** Another one waits up to 30 seconds, then gets a `503`; retrying is safe. Repositories do not wait for each other.
- **A start is saved before GitHub is asked,** with its commit and the runs GitHub already lists, and GitHub's answer after. For 30 seconds from then it stands, even when the answer was lost and its run is not listed yet: asking again starts nothing. Once its run is listed, that run is the answer. A start GitHub refused or never received is forgotten at once.
- **After a restart or a crash** all of this still holds. When a copy dies in the middle of a start, another ends its turn within 60 seconds, and the 30 seconds count from there. So a start GitHub never got can be made again within 90 seconds, or within 30 of a restart on SQLite.

Starts are kept for 90 days, to tell which commit a run is for: GitHub shows a run on the head of the branch, whatever commit it releases.

### Publish new build

A dispatch release workflow opts in with a boolean `rebuild` input defaulting to false. The Releases page offers **Publish new build** for the latest stable release with a newer default branch head. Confirm the version and commit before upload. The workflow receives the existing tag, the full head SHA and `rebuild=true`. It checks Apple still accepts builds and records the processed build without moving the tag. Public testing is separate.

`get_release` reports `rebuild.tag`, `rebuild.available` and the latest `rebuild.run` for supported stable releases. Runs titled `Rebuild <tag>` appear alongside ordinary release runs. An active run or a successful rebuild of the same commit is reused, except for a verified change in [distribution flags](#frozen-builds-v1) after the run succeeds. Once a replacement succeeds, the previous build's promotion no longer counts. `rebuild.publicTag` identifies the version offered for public testing, including when a newer prerelease exists.

### Making a release public on TestFlight

A repository whose release ships a TestFlight build can send that build to public testers from the page. It needs the TestFlight Public workflow of the same contract (`RELEASES.md` in `MaudeCode/.github`): `.github/workflows/testflight-public.yml` on the default branch, with a `workflow_dispatch` trigger taking input `tag` and `run-name: TestFlight Public ${{ inputs.tag }}`. On the Releases page, choose **Submit <tag> for review** under **Public testing**. Confirm the repository and version to start the workflow with `{tag}` on the default branch. It adds the existing build to the external group and requests Beta App Review. **Submission run** links to the GitHub run and follows it until it finishes. You can run the workflow again after it finishes. The API (`POST /api/releases/public`) and the `make_release_public` tool take any shipped `vX.Y.Z` tag.

A version's promotion runs are the workflow's runs titled exactly `TestFlight Public <tag>`; a `Release <tag>` run is never one, and a promotion never counts as a release run. While one is queued or running, asking again returns it and starts nothing; once it finished, asking again starts a new run. The submission run reports GitHub’s result. The optional Apple observer reports Beta App Review and availability separately.

### Release notes and public changelogs

An app owns its words and highlight approvals. Use the same repository, app ID, bundle and platform for its [frozen builds](#frozen-builds-v1) and [Apple observer](#observing-apple-distribution). The observer alone publishes nothing. Supplying an edition for a build opts it into automatic publication on confirmed availability. This does not write to Apple or GitHub.

1. Read `GET /api/release-notes?repository=example-org/api&runId=37`. Use the original GitHub run ID as a decimal string. The response gives the app's current editorial `revision` (initially 0), the frozen `snapshotId`, whether a product receipt is `verified`, and the latest `edit` for this build. The `internal`, `beta` and `store` previews are null without an edition or when the variant excludes that audience. A published channel returns its saved result. A preview never records a launch.
2. With the operator or a `flagOwner` token scoped to this repository, send a complete edition to `POST /api/release-notes`. Use a fresh request ID for each change. For example,

```json
{
  "repository": "example-org/api", "runId": "37",
  "snapshotId": "b39cbab9-814a-4991-90ac-3022e8f6e070",
  "expectedRevision": 0, "requestId": "books-37-1", "reason": "Approve the offline introduction",
  "entries": [
    {"sourceId":"offline-intro","featureId":"reader","testing":"Try airplane mode","summary":"Read offline","approved":true,"highlights":["offline"]},
    {"sourceId":"search-speed","summary":"Faster search","approved":true}
  ]
}
```

   A build can save its own instead, with no API token and nobody waiting on it. After reserving, its workflow sends the same body to `POST /api/builds/v1/notes` with its GitHub identity. `repository` and `runId` come from that identity, whatever the body says, so a run reaches only its own reservation. `GET /api/builds/v1/notes` and `/notes/history` answer as the two reads here do. The actor is `workflow:<run ID>`. Without an Apple observer all three return 404.
3. The response contains the new `revision` and its `audit` including the actor, time, reason, entries and frozen launches. Retry the same request as the same actor for the original receipt. A different use of the ID, stale revision, different snapshot, unknown feature, reassigned source or edit after public confirmation returns 409. A malformed edition returns 400. Reads require `release`, `flagOwner` or the operator. A missing permission returns 403 and an inaccessible app or build returns 404.
4. Read `GET /api/release-notes/history?repository=example-org/api` for `revision`, all `edits` and immutable `publications`. Each publication identifies its snapshot, editorial revision, version, build number, channel and confirmed date. Use `delta` for build-specific tester changes, `versionNotes` for the eligible changes across rebuilds of the installed version and `storeNotes` for changes since the previous Store selection across skipped versions.

Keep the serialized JSON request within 128,000 characters, including the repository and run ID. There is no separate entry count limit. Keep each private `sourceId` stable across builds, unique within the edition and bound to the same optional `featureId`. Give ordinary fixes their own IDs even when the same commit changed a flagged feature. `testing` is internal. Only set `approved: true` for a reviewed public `summary` and include only separately approved public highlight IDs in `highlights`. Both text fields are plain text, up to 4,000 characters each. Testing alone requires `approved: false`. Raw build notes, Git messages and private IDs never supply fallback copy.

Provide one launch summary per feature. An approved introduction carries forward to a later edition whose frozen flags include the feature, even with `entries: []` and no new commits. A later unapproved summary withholds that pending launch. Testing instructions never carry forward. The internal audience and the public audience each receive an introduction once. Public TestFlight and the Store share that introduction. New internal testing changes can still have their own IDs. Removing a flag filters its notes from the new build without rewriting history.

Publication requires the matching verified product and an unambiguous valid Apple build with the exact version and number. A conflicting source mapping blocks publication. A Dev build never publishes. An internal-only archive cannot publish to beta or the Store. Approval, submission, uploaded metadata and imported dates alone never count. The first Apple confirmations survive expiry, replacement and observer outages.

#### Website feed v1

Xenon connected through Settings serves `/changelog/v1/xenon`. The selected beta’s `active` field is true only while the latest fresh Apple observation confirms availability. A Store entry uses cumulative notes since the last Store release.

To opt in, set `"changelog":"books"` on an `APPLE_APPS` entry on every copy. Choose a unique lowercase name starting with a letter, then letters, digits or hyphens, at most 63 characters. Omit the field to keep the feed off. Both endpoints are public and take no credentials.

- `GET /changelog/v1/books` returns `{"schema":1,"versions":[]}` before the first public release. Versions are newest first. Each has `version`, selected build `number`, `channel` (`beta` or `store`), ISO `releasedAt`, `notes` and `history`. The Store selection wins for that version, otherwise the highest confirmed public beta wins. A date is the first verified public beta observation or the confirmed Store release date. It describes publication, not a guarantee the build is still installable. History contains only confirmed public transitions with `number`, `channel`, `releasedAt` and `delta`. Every note has an opaque stable source `anchor`, approved `text` and public `highlights`. Render text as text.
- `GET /changelog/v1/books/events` streams server-sent `refresh` events with empty JSON data on connection and public changes. Revalidate the feed on each event, including reconnects. Send its strong `ETag` in `If-None-Match` for 304 when unchanged. On interruption or 503 (`Unavailable`), keep the last verified response and retry. Unknown feeds return 404 (`Not found`). Never substitute an upload or a private history response.

Each Pipeline process accepts up to 32 public event streams across all changelogs, with up to 4 per connecting IP address. Pipeline uses the socket peer and ignores forwarding headers. Clients behind the same reverse proxy share its allowance. Connections without a known peer share one allowance too. These limits leave authenticated `/api/events` streams and ordinary feed reads independent.

A full allowance returns `429` with `Cache-Control: no-store` and `Retry-After: 30`. Keep the cached feed and wait at least 30 seconds before trying again. Each accepted public stream closes after five minutes even when heartbeats or changes are arriving. Reconnect as on any interruption and revalidate with the saved ETag on the opening `refresh`.

### Build history and release decisions

`get_release` and `GET /api/releases` include `history` when the repository has an Apple observer or recorded builds. The release permission and repository grant also cover `get_build_history` and `GET /api/releases/builds`. The latter pair reads the saved observations and archives independently of the release workflow. No Apple credentials are returned.

- `observer` carries the app, platform, storefront, verification time, freshness, read problems and Store selections. `channels` shows the newest active internal, public beta and Store build separately. A stale read can retain a last verified link with an Unverified badge and `available: false`. Only confirmed Apple availability counts. The GitHub submission outcome remains under `public.runs`.
- `builds` lists exact version and number, variant, source and verification status. Open a row’s `href` on Releases or pass its `key` as `build` to read `detail`. A missing key gets 404 on the history route. The page can filter by variant and search versions, build numbers, commits and workflow names.
- `detail.apple` and `milestones` distinguish Apple confirmations from imported evidence, including manual builds. `detail.archive.snapshot` freezes the selected source, workflow run, flag decisions and approved notes. Only `archive.receipt` proves observed inclusion. A reservation can exist without a product. Linking Apple to a verified product requires matching repository, app, bundle, platform, version and number, and no source mapping with another commit. Conflicting evidence stays separate.
- For preflight, pass `sha` and `variant` to `get_release` or the release GET. The default is `distribution`. The other previews are `internalOnly` and `dev`. Cuts and rebuilds always use distribution. The page requests `fresh=1` with the selected commit before confirmation and sends the reviewed revision on dispatch. This refreshes GitHub without forcing an Apple read. Each flag has its decision and reason. Excluded work unchanged since a declaration review or flag decision at least a day ago shows `unchangedSince`. Age never blocks a build or sets a deadline.

### Connecting Apple and Kanvil

**Settings → Connections** turns on Apple tracking and cleanup tickets, with no server setting beyond the [build trust](#frozen-builds-v1) that names each app.

1. **App Store Connect** takes the issuer ID, key ID and `.p8` file of a team API key. Pipeline then reads every iOS app in `BUILD_WORKFLOWS` every 15 minutes: its builds, the external groups that have a public link, and the US App Store. The sections below say what it records.
2. **Kanvil** takes its address and one token with the read and write scopes, limited to the projects that should get tickets.
3. **Cleanup tickets** picks the Kanvil project for each app, or Off. When `KANVIL_URL` is set on the server, it needs `KANVIL_CLEANUP_TOKEN` too. [Tickets](#retiring-shipped-flags) open live, with the scope `app`.

The credentials are kept in the database, encrypted with a key made from the operator token (scrypt with a random salt). After the operator token changes they cannot be read, and the page asks for them again. Every copy uses a change at once. A ticket that has not opened yet follows a changed project, unless Kanvil was already asked for it and never answered. That one is settled in its first project. `APPLE_APPS` and `KANVIL_*` still work and win over the page, for another storefront, one particular beta group, Apple's webhook or a separate reader token. The page lists what they set and offers no change to it.

For a connected app, set the webhook signing secret separately using `PUT /api/connections/apple-webhook`. Use one unique secret per numeric App Store ID (16–256 visible ASCII characters, no spaces). The operator supplies the full list on each write. To rotate, send both the current and new secret, switch the provider and gateway, drain outstanding deliveries, then send only the new secret. Send `[]` to disable the hook without stopping polling. The secrets are sealed with the connection, never returned, and removed when Apple is disconnected or the issuer changes. File-managed observers keep their own settings.

### Observing Apple distribution

Observation is optional and read-only towards Apple and GitHub. It can run alongside an existing publisher before cutover. It never promotes a build, changes flags or sends external notifications. Opening cleanup tickets requires [separate enrollment](#retiring-shipped-flags). Confirmations can publish [release notes](#release-notes-and-public-changelogs) for builds with editorial revisions. The demo ignores Apple settings. Connect it from [the page](#connecting-apple-and-kanvil), or configure all server copies alike using two server-only JSON files.

- `APPLE_APPS_FILE` holds an array with one entry per repository. For example, `[{"repository":"example-org/mobile","appId":"123456789","bundleId":"org.example.mobile","platform":"IOS","account":"mobile","groupId":"external-group-id","publicLink":"https://testflight.apple.com/join/Example1","storefront":"gb","webhookSecret":"replace-with-a-unique-random-secret"}]`. Use the numeric App Store ID as a string, the external beta group's ID and exact invite link, a lowercase two-letter storefront and a different secret of at least 16 characters per app. This observer supports iOS. Xenon requires `us`. App IDs and repository names must be unique. Changing the app, platform, bundle, group, link or storefront starts a separate observation history.
- `APPLE_ACCOUNTS_FILE` maps those account names to App Store Connect team API credentials, for example `{"mobile":{"issuerId":"issuer","keyId":"key","privateKey":"PEM contents with escaped newlines"}}`. Grant read access to the configured apps, builds, groups and Store versions. Pipeline signs short-lived tokens on the server. The public storefront lookup receives no token.
- In App Store Connect, point the app's [webhook](https://developer.apple.com/documentation/appstoreconnectapi/configuring-webhook-notifications/) at the [Relay gateway](#relay-gateway) path `/webhooks/apple/<appId>` with that app’s secret. Xenon subscribes to external build state and App Store version state changes. Pipeline also supports build upload state changes. Pipeline verifies the HMAC-SHA256 signature in `x-apple-signature` over the original bytes (64 KiB maximum). An invalid signature gets 401. Relay returns 202 for a queued notification. Pipeline schedules a fresh read for a supported event. For direct delivery, Pipeline returns 202 for a supported event and 204 for other signed events. No event field sets availability. The [delivery receipt](#relay-gateway) suppresses replays across restarts and both transports.

The background leader also checks at startup when due and every 15 minutes. An expiring database lease protects each read across failover. A notification during a read leaves another read due. Failures keep the previous complete answer and retry after a minute. A 429 pauses the account according to Retry-After, with a one-minute fallback. No webhook can shorten that pause.

`GET /api/distribution?repository=owner/name` returns the configured identity, `verifiedAt`, `nextReadAt`, `reading`, `fresh`, `problem` (null, `unavailable` or `rate_limited`), `groupEnabled`, Store `selections` and `builds`. An unconfigured or unreachable repository gets 404. Wait for `fresh` before using current state. While stale, active booleans are false and `lastVerified` and `lastVerifiedLive` retain the prior observations. Dates are ISO 8601, or null when unknown.

- Each build has Apple's `id`, marketing `version`, build `number`, processing state, internal and external beta states, expiry and group membership. A valid unexpired build in testing can be `internalActive`. For `publicActive`, it must be in external testing and in the configured external group with its matching public link enabled. Approval alone never qualifies.
- `storeState` reports the selected build's review or release state. Only a distribution-ready selection matching a valid Apple build by ID, version and number can become `storeActive`. The storefront must also return the app ID, bundle and version with a release date that has arrived. Selection `uncertainty` distinguishes a missing or inconsistent build from a pending storefront match. TestFlight expiry does not remove an app from the Store.
- `internalAt` and `publicAt` record first confirmation. `storeAt` records the confirmed storefront date. They survive removal, expiry and replacement. A build absent from the latest answer has `present: false`. A live build with neither a verified product nor a `mapping` proves nothing about a commit or its flags.

To compare historical evidence, send this JSON to `POST /api/distribution/compare?repository=owner/name`. The operator can send the same body to `POST /api/distribution/import?repository=owner/name` to apply it.

```json
{"appId":"123456789","platform":"IOS","records":[
  {"id":"apple-build-id","version":"1.2.0","number":"34","sha":"0123456789abcdef0123456789abcdef01234567","source":"release-ledger/34","tag":"v1.2.0","publicAt":"2026-01-12T12:00:00Z"}
]}
```

Supply 1–500 records, each with the exact observed build identity, full commit SHA and a non-secret provenance reference. Only `tag`, `publicAt` and `storeAt` are optional. Imported evidence stays under `mapping`, separate from Apple confirmations and current availability. Both routes return proposed `additions` by ID and `conflicts` with reasons. Repeating identical evidence adds nothing. Unknown or conflicting identities, contradictory Store evidence or a changed mapping prevent the entire import (409). Malformed input gets 400. Comparison writes no evidence.

### Retiring shipped flags

To opt in, choose a project under [Connections](#connecting-apple-and-kanvil), or add a `cleanup` object to one entry in `APPLE_APPS`, for example `{"mode":"shadow","projectId":"01234567-89ab-4cde-8012-0123456789ab","scope":"ios"}`. Use the destination Kanvil project UUID and its owner scope (a lowercase letter followed by up to 39 lowercase letters, digits, underscores or hyphens). Configure matching [build trust](#frozen-builds-v1) and give the Kanvil reader access to that project. Use the same configuration on every copy. Keep the same Kanvil writer identity across retries and failover because request receipts belong to that actor.

- `shadow` records a preview locally. Switching to `live` skips every previewed snapshot, even if an earlier one becomes available again. A later qualifying build can open the ticket.
- `live` also requires `KANVIL_CLEANUP_TOKEN` with permission to create tickets. Pipeline opens one To do chore per app, platform and permanent feature ID. It sets medium difficulty, the owner scope and matching labels, disables automation and requires owner review. It never removes code, dispatches work or merges.

The ticket opens when a feature first reaches people outside the team: its build is installable from the configured public TestFlight group, or on the App Store in the configured country. Only a fresh Apple read confirming that can qualify a build. Pipeline joins the Apple app, platform, version and build number to the trusted repository, bundle, frozen Distribution snapshot and inspected product receipt. The feature must be included in both. The receipt proves the commit. No source mapping is needed, but an imported one that names another commit stops the ticket. A matching commit alone, a release workflow, internal TestFlight, approval, an owner's shipment report and historical imports cannot create work.

Read `GET /api/feature-flags` or `list_feature_flags` for each flag's `cleanup`. With `featureId` or `get_feature_flag`, it appears beside the decision history. The existing repository grant applies. A null value means no candidate. Otherwise inspect `state`, `evidence`, `ticket` (key and URL when linked) and `problem`. In `evidence`, `channel` is `testflight` or `store`, whichever people could install first, and `availableAt` is since when.

- For `quarantined`, reconcile the exact Apple identity and source. Supply a missing receipt through the original trusted run. A fresh observation can accept corrected proof or a subsequent unambiguous shipment. Never edit the database or infer inclusion from another build.
- For `pending` or `failed`, check tracker access and project configuration. A ticket that has not opened follows the app to a new Kanvil URL or project. The leader retries after a minute with the saved request UUID and payload. After failover it can reclaim an expired attempt. The project search includes archived tickets. To link an existing ticket, keep the exact line `Pipeline cleanup IOS/123/reader` in its description, substituting the app ID and flag ID. If several tickets match, keep that line only on the intended ticket. A timeout needs no manual duplicate.
- For `outstanding`, check the current revision, Distribution decision, shipment and ticket before editing and again before merging the cleanup PR. Use a hold or reduce availability to roll back future builds. This suspends removal, including when a ticket is already linked. Leave the guard in place or restore it if necessary. Resume only after a fresh Distribution decision.
- After the reviewed PR lands, import the current default-branch SHA with the declaration removed and the latest expected revision. A rollback, hold, stale revision or missing ticket blocks retirement. A feature that never reached people outside the team needs no ticket. `archived` keeps the ID reserved, the ticket and evidence visible, and the original approvals, build receipts and historical revisions intact.

### Staging and production

A repository that hosts a web app or a backend can deploy commits to staging and promote them to production from the page. It needs the hosted deployment workflows of the same contract (`RELEASES.md` in `MaudeCode/.github`) on the default branch, each with a `workflow_dispatch` trigger taking input `sha`: `.github/workflows/deploy-staging.yml`, whose runs are titled `Deploy Staging <sha>`, and `.github/workflows/promote-production.yml`, whose runs are titled `Promote Production <sha>`, with the full 40-character SHA. There is nothing to configure, and deployments are apart from releases: neither needs or makes a tag, and a repository can have either alone.

The **Deployment** section shows the commit each environment runs and how its newest run went, naming that run's commit when it is another one, with the two runs under them. An environment runs the commit of the successful run that finished last, and a run counts only when its job named `Deploy Staging` or `Promote Production` succeeded: without credentials that job is skipped and the run still ends in success, which shows as "Nothing deployed". Only runs on the default branch started by CI's success (`workflow_run`), by dispatch or, for staging, by Vercel (`repository_dispatch`) are read, so a pull request cannot pose as a deployment. Staging mostly deploys by itself, after CI passes or, where Vercel deploys from Git, at each merge; the rocket deploys the head of the default branch. While staging runs another commit than production, **Promote &lt;short sha&gt;** sends it there, or the section says what CI keeps it from. Both ask first, naming the repository and the commit.

- **Staging** takes any commit of the default branch. While that commit's run is queued or running, asking again returns it and starts nothing.
- **Vercel** announces every deployment of every project connected to the repository, and the staging workflow skips those that are not staging's. A run it started therefore counts only once it has finished without skipping its `Deploy Staging` job.
- **Production** takes only a commit that staging has deployed, among its newest 100 runs, and that has a successful run of `ci.yml` on the default branch triggered by `push`, `workflow_dispatch` or `schedule`; anything else is refused with `409`. One promotion goes at a time: while any is queued or running (waiting for an approval included), another is refused with `409`, which names that run. An earlier commit that staging deployed can be promoted through the API, to go back to it.

A run Pipeline started is followed for 48 hours, longer where a webhook delivery reports it, and its failure is sent to [Cowtail](#notifications). When GitHub's answer to the start is lost or names no run, Pipeline looks for it by its title, up to ten times. Runs that started otherwise are shown and post nothing. An API token needs `release` for both, and starting either puts the repository on the page.

### Automatic patch releases

A repository on the page can be given a number of days it may go without a release: the calendar icon in its header, "Days without a release", empty for off, or an API token's `add_release_repository` with `patchAfterDays`. Once its latest release is that old, Pipeline cuts the next patch (`v1.4.0` → `v1.4.1`) from the head of the default branch, even when nothing has changed since. It is for builds that expire, such as TestFlight's, which last 90 days: set it below that, say 80. The page shows when the next one is due.

A release's age is its annotated tag's date, which both Pipeline's tags and the tag-last `release-tag` action carry; a lightweight tag counts from its commit's date, so its patch only comes sooner. A patch Pipeline cut itself counts from the cut once its tag is the latest release, so a release workflow that makes lightweight tags is not patched again the next day. Each repository is checked once a day, which is also how soon a failed attempt is tried again. The cut follows the same rules and log line as one from the page, with `by: "automatic patch"`. A repository with no release yet is left alone: its first release is cut by hand. A repository whose latest release is a prerelease or has neither a tagger date nor a commit date is also skipped with a warning log, so an automatic patch never promotes a prerelease to stable or cuts immediately from an unknown age. Taking a repository off the page ends its automatic patches.

### Signed release tags

Some release workflows accept only a tag GitHub marks verified. GitHub signs nothing for a GitHub App's tags, and an App can't register a key, so the signature is checked against a signing key on a user account, and the tag shows as signed by that account:

1. Create a GitHub user account for the purpose. It needs no organization membership, repository access or token; it only owns the key.
2. Generate a key with `ssh-keygen -t ed25519 -N '' -C release-tags -f tag-signing-key`, and add `tag-signing-key.pub` to that account under **Settings → SSH and GPG keys** as a **Signing key**.
3. Set `TAG_SIGNING_KEY_FILE` to the private key, `TAG_SIGNER_NAME` to the account's name, and `TAG_SIGNER_EMAIL` to a verified email address of the account (its `ID+login@users.noreply.github.com` address works).

The App still creates the tag, so tag rulesets still name the App. A setup with only some of the three settings does not start.

## Persistence and backup

### Change log

Whatever open pages show enters the database's `changes` table in the transaction that writes it, so a change that is undone is never told of and one that is kept is told of once, after it is committed. What pages are told of without such a write, such as a webhook delivery or a run's progress, is logged too. The newest 10,000 entries are kept. A page that comes back after more than that reads everything.

On Postgres the log also carries news from one [copy](#copies) of Pipeline to another: each reads what the others logged, tells its own open pages, and drops what it was reading from GitHub about a repository that changed. A page can therefore reconnect to any copy and hears of each change once. `NOTIFY` tells the copies at once that there is something to read. The log is what they read, so nothing is lost when a notification is: a copy also looks when its listening connection comes back, at every tick, and before it answers a `GET` under `/api`.

### Postgres

`DATABASE_URL` keeps everything in a Postgres database instead of `DATA_DIR`, which then needs no volume. Postgres 16 and later are supported, built with ICU as the official images are. Give Pipeline a database of its own and a user who owns it; the tables are made at the first start:

```sql
CREATE USER pipeline PASSWORD '…';
CREATE DATABASE pipeline OWNER pipeline;
```

```sh
-e DATABASE_URL_FILE=/run/secrets/database-url   # postgres://pipeline:…@db.example.com:5432/pipeline?sslmode=require
```

- **What is in SQLite is not copied over by itself.** Pipeline starts empty on a new Postgres database, and says at start that it is not using `DATA_DIR`. To bring everything along, [move the SQLite database](#moving-from-sqlite-to-postgres) before the first start.
- **Connections:** each running [copy](#two-copies) opens at most 4, one of which only listens, and so does a new one while an update rolls out.
- **Poolers:** connect to Postgres directly or through a pooler in session mode (PgBouncer's `pool_mode = session`). Pipeline uses `LISTEN`, and a pooler in transaction or statement mode accepts it and then delivers nothing. Pipeline tries it at start, and exits with `LISTEN gets no notifications over this connection` when none arrives within 5 seconds.
- **When Postgres can't be reached at start,** the process says why and exits. When it goes away later, `/readyz` and every request that needs it answer `503`, and Pipeline carries on by itself once it is back. A request waits at most 5 seconds for a connection and 15 for an answer. The outcome of a dispatch made meanwhile is recorded then.
- **Updates and going back:** a release may be started while the one before it still runs, and the one before may be started again on a database a newer one has updated.

### Copies

Several copies of Pipeline can use one Postgres database together: [two that share the work](#two-copies), or the new one and the old one while an update rolls out. Each has a random ID and a row in the `copies` table, which it renews at every tick. One that has not for 45 seconds (three ticks, when `TICK_SECONDS` is above 15) is taken to be dead. The database's clock decides, not a copy's own.

- **Every copy** serves requests, takes webhook deliveries and dispatches what is due. Claiming an occurrence is one transaction, so it is dispatched once, and on time when another copy has died.
- **One copy does the background work:** checking the runs it follows and the attempts without a run, reading saved answers again, catching up on missed deliveries, and automatic patch releases. It keeps that work for as long as it renews, and asks the database before each piece, so one that was paused or cut off starts nothing more. When it stops, another takes over at that one's next tick, and when it dies, within 60 seconds. The log says `This copy does the background work` or `Another copy does the background work` whenever that changes, and `/readyz` has it as `backgroundWork`.
- **A delivery that reaches another copy** has its run checked and open pages told by that copy. The saved answers it makes out of date are read again when a page asks, or at the next tick of the copy with the background work.
- **A dead copy's dispatches:** an attempt names the copy that made it. Once that copy is dead, what it left `pending` becomes `unknown` and [waits for review](#resolving-unknown-attempts). Should the copy turn out to be alive and finish the dispatch after all, the result is logged and the attempt stays as it is.
- **Releases, promotions and deployments** are [started once](#starting-a-workflow-once), whichever copies are asked.

On SQLite there is one copy. It has the background work from the start, and takes any copy before it to be dead.

### Two copies

Run two copies on one Postgres database, behind one address, and Pipeline stays up while it is updated and when either copy is lost.

**What is needed**

- One [Postgres](#postgres) database. Coming from SQLite, [move the database](#moving-from-sqlite-to-postgres) first, with one copy or none running, and start the second copy after it.
- The same settings and secrets for both copies: the operator token, the GitHub App, OIDC, Cowtail and tag signing. Neither needs a volume.
- A load balancer that sends requests only to copies whose `/readyz` answers `200`. Requests can go to either in turn, without sticky sessions: sessions, sign-ins under way and what open pages have been told are in the database. It must pass `/api/events` through as it comes, without buffering; the stream sends something every 5 seconds.
- Room for 4 connections per copy. That is 8 for two, and 12 while an update that starts the new copy first has a third running.

**Probes and stopping** (the names are Kubernetes')

| Setting | Value | Why |
|---|---|---|
| Readiness probe | `/readyz`, at most every 2 seconds, out after 1 failure | A copy that is stopping or has lost the database gets no more requests. With `STOP_DELAY_SECONDS` at 5, slower probes notice too late. |
| Liveness probe | `/healthz` | It does not ask the database. With `/readyz` here, a database outage would restart every copy. |
| `STOP_DELAY_SECONDS` | `5` | Longer than the load balancer takes to leave a copy out: its probe interval times the failures it waits for, and its timeout. |
| `terminationGracePeriodSeconds`, or `docker stop --time` | `60` | The wait, then requests and dispatches to GitHub under way. Docker's own 10 seconds can cut a dispatch off, which then [waits for review](#resolving-unknown-attempts). |

#### Updating without downtime

Replace the copies one at a time, each once the one before it is ready. With Kubernetes that is a `RollingUpdate` with `maxUnavailable: 1`, or `0` to start the new copy first.

1. The copy gets `SIGTERM`. `/readyz` answers `503` with `"status":"stopping"`, and everything else is answered as before for `STOP_DELAY_SECONDS`. `SIGINT` (Ctrl-C) or a second signal skips the wait.
2. It ends its event streams. Open pages reconnect after 3 seconds, to the other copy, and are told what they missed.
3. It finishes the requests and dispatches under way, gives up the background work and stops. The other copy has that work at its next tick.

While two versions run, a page from one copy may get a script from the other. A copy asked for another version's file answers with its own and `Cache-Control: no-store`, so the browser keeps nothing under the wrong version. A page opened in that time can mix scripts of both versions; if it misbehaves, reload it once the update is done. A page opened before the update goes on with the version it has until it is next loaded. Nothing reloads by itself.

A release can take the place of the one before it this way, and go back to it. Both copies must be from a release after 2.1.0, the last one that needs SQLite.

#### When something is lost

- **A copy dies without warning.** Requests sent to it fail until the load balancer's next probe, and the other copy answers from then on. It dispatches what is due on time, and has the background work within 60 seconds. A dispatch that was under way becomes `unknown` and is [never repeated](#dispatch-outcomes): when GitHub did create the run, it is found and linked, and otherwise it waits for review. A release that was under way is [not started twice](#starting-a-workflow-once).
- **Postgres is out of reach.** Both copies answer `503` on `/readyz` and to every request that needs the database, and stay up. The load balancer then has nowhere to send requests. Both recover by themselves once Postgres is back. Occurrences missed meanwhile follow the [scheduling rules](#scheduling-rules). Two copies do not make the database itself redundant.

### Moving from SQLite to Postgres

One command in the image copies schedules, history, API tokens, sessions, the webhook and the Releases page's repositories into an empty Postgres database, with their IDs. API tokens keep working and browsers stay signed in.

1. Update to the release you will import with and let it start once on the SQLite file. The import accepts only a file its own release has opened.
2. Stop the service, and leave it stopped until step 4. What it writes after the copy is not in Postgres, and two running copies on two databases would each dispatch every schedule.
3. Import, with the data directory mounted writable, as the service has it:

   ```sh
   docker run --rm -v /srv/pipeline:/data -v /srv/pipeline-secrets:/run/secrets:ro \
     -e DATABASE_URL_FILE=/run/secrets/database-url \
     ghcr.io/maudecode/pipeline:X.Y.Z bun src/import-sqlite.ts /data/scheduler.sqlite
   ```

   It prints how many rows of each table it copied, and no values. It opens the file read-only, checks that it is undamaged, and refuses a Postgres database that holds any data. Everything is copied in one transaction, so when it fails, it says why and Postgres is as it was. Fix the cause and run it again.
4. Start the service with `DATABASE_URL` set. It logs `"database":"Postgres"`. Keep `scheduler.sqlite` until you are sure you will not go back.

The [change log](#change-log) starts anew, so pages left open read everything once. A sign-in that was under way has to be started again.

**To go back to the SQLite file,** stop the service, remove `DATABASE_URL`, mount the data directory again and start it. Pipeline continues from the moment of the import, without anything that happened on Postgres since:

- An API token revoked or a browser signed out since then has access again, and a schedule deleted or paused since then runs again. Repeat those changes at once.
- Postgres may have dispatched an occurrence the file does not know of, and the [missed-occurrence rule](#scheduling-rules) runs a schedule's latest one again if it is at most 30 minutes old. To avoid that, leave the service stopped for 30 minutes before you start it on the file.

To move to Postgres again later, import into a new, empty database.

### Backup

Back up Postgres as any other database, for example `pg_dump --format=custom "$DATABASE_URL" > pipeline.dump` while the service runs. To restore, stop the service, load the dump into an empty database with `pg_restore --no-owner --dbname "$DATABASE_URL" pipeline.dump`, and start it.

SQLite runs in WAL mode in `DATA_DIR`. Back up with SQLite's online backup while the service runs:

```sh
sqlite3 /srv/pipeline/scheduler.sqlite ".backup '/backups/scheduler-$(date +%F).sqlite'"
```

Copying the files directly is only safe while the service is stopped, and must include any `-wal` and `-shm` files. To restore, stop the service, replace `scheduler.sqlite` (removing stale `-wal`/`-shm`), and start it. On start, attempts left `pending` become `unknown`, and the missed-occurrence rules above apply.

## Live provisioning (not done by this repository)

1. Create a GitHub App with repository permission **Actions: Read and write** (Metadata read is implied). Optionally add **Contents**: with **Read-only**, the schedule form lists only workflows with a `workflow_dispatch` trigger and offers branches and tags for the ref; without it, the form lists every active workflow and the ref is typed. **Read and write** also lets Pipeline [cut releases](#cutting-releases) by tag; only that uses write, with a token limited to the one repository. A [tag-last](#tag-last-releases) repository needs only Read-only, to find its release workflow; it is started like any dispatch. Dispatch never uses Contents. Webhooks are optional; to have pages update the moment a run, a job or what can be released changes, set up the [webhook](#webhook) once the App exists.
   If a repository restricts who may create `v*` tags with a ruleset, add the App as a bypass actor on that ruleset, or cutting a release there is refused.
2. Install it with **Only select repositories** and pick the repositories you want to schedule, then download a private key.
3. Ensure each target workflow has an `on: workflow_dispatch` trigger with the inputs your schedules send.
4. Store the operator token and App private key as secrets mounted as files. Behind TLS, deploy one replica with a persistent volume at `/data`, or [two on Postgres](#two-copies).
5. Create schedules, confirm a manual "Run now" reaches the workflow, and only then remove or disable the workflow's native `schedule:` trigger.

## iPhone Duo

The UIKit client in `ios/Scheduler.xcodeproj` hosts one web view. Tabs stay mounted across signed-in pages. Each committed page supplies its own actions, and the client ignores messages from older documents. Its system tabs open Schedules, History, Runs, Releases and Settings. Releases and Feature Flags share a tab with links to both pages. Filter opens a native sheet with the current page’s pickers and search field. Edits immediately update the page, its filter chips and its URL. Earlier clients use the web filter panel. Pull down from the top of a list or detail to refresh the current view in place. A native spinner follows the read. Sheets and scrolled panes keep their ordinary gestures. Long-pressing a row, detail head, or repository link opens the same context menu as right-click on desktop (a bottom sheet on the outer display, and at the finger on the inner display). While a menu is open, Back closes it, rail tools step aside, and pull to refresh does not start. Creation tools open the site’s existing dialogs. On run and repository details, Open on GitHub opens the current record. Settings keeps token and webhook management and sign-out. Retry on the connection screen opens a page with a GET. After a WebKit process loss the client reopens the signed-in page with its selection and filters, then restores the two pane offsets as content arrives. Positions stay in memory and are discarded on sign-out, which also clears `WKWebsiteDataStore.default()` disk cache, memory cache, and local storage. Actions and sign-in callbacks are never replayed.

Pocket ID sign-in opens the system authentication sheet. `GET /auth/oidc/login?native_challenge=...` binds the validated provider result to the phone's S256 challenge. On HTTPS origins, the client also sends `native_callback=https` and uses `ASWebAuthenticationSession.Callback.https` for `${PUBLIC_URL}/auth/native/callback` (backed by Associated Domains and `/.well-known/apple-app-site-association` when `IOS_APPLE_TEAM_ID` is set, or a public split-DNS responder on private networks); `DEBUG` loopback HTTP simulator runs and older installed clients omit `native_callback` and keep the `house.thezoo.githubscheduler://sign-in` fallback during rolling upgrades. The callback carries a single-use code, which the database keeps only as a hash. `POST /auth/native/exchange` accepts JSON with the code and verifier for one minute and sets the normal operator session cookie in WebKit. The operator-token form also works in the app.

### Native tests

Run `bun run test:ios` on macOS for the fast test loop. It runs `swift test --package-path ios` without a simulator. Use `swift test --package-path ios --filter FilterSheetTests` to select one suite. Xcode compiles the same sources from `ios/Scheduler/Core` into the app.

Use the loopback site for tests that require iOS. On a local Mac, use a leased Simlock Duo and its device set. With `SCHEDULER_TEST_DEVICE` set to the leased UDID and the lease environment exported, run one of these commands.

```sh
bun ios/simulator-site.ts --test SchedulerTests     # one app launch for UIKit and WebKit
bun ios/simulator-site.ts --test SchedulerUITests   # system sign-in, app switching and real touch
bun ios/simulator-site.ts --test                    # both bundles
```

A selector can also name a single test, such as `SchedulerTests/RailControlsTests/testReviewBadgesKeepTheSelectedController`. For a manual build, start `bun ios/simulator-site.ts` and set `SCHEDULER_HOST=localhost:<printed port>`. The site serves sample repositories and a test identity provider. Each UI journey starts with a fresh database.

### Native CI

Pull requests that touch `ios/`, `design/Scheduler.icon/`, `public/lib/duo.js` or the iOS workflow run the Swift package tests on macOS and compile the app and both test bundles for a generic simulator destination. This path boots no simulator. Changes to shared web controls, server sign-in, fixtures or Bun dependencies alone run the regular PR checks.

On the existing broader set of pushes to `main`, manual runs and release calls, the `build` job runs the Swift package and both bundles on a fresh Duo. That Duo boots without the iOS services these tests never use, such as widgets, Siri, search and iCloud (`ios/ci-services-off.plist`). Their first start would otherwise starve the tests on the hosted Mac. Only the full job can provide the simulator result used by TestFlight. Linux checks the UI test inventory before either Mac job starts. Enable the same check before pushing with `git config core.hooksPath .githooks`.

A release compares packaged app, project and icon inputs with the preceding release. When they change, the protected `testflight` job archives the release commit with the site's hostname from `SCHEDULER_IOS_HOST` and publishes through the shared Apple signing actions before tagging. Web-only releases ship to installed clients through the site.

# Design system

The rules behind `public/style.css`. Every page uses the tokens and components below and nothing else. A new element starts by finding its sibling here; a new component is added to this file and to the stylesheet in the same change.

## Component map

Every piece of shared UI has one implementation. Find it here and call it; if what you need is missing, add it to the module it belongs in and add its line here in the same change. Pages (`public/<page>.js`) compose these and hold only what that page alone knows.

| Piece | Call | Module |
|---|---|---|
| Find an element by ID, create an element, icon, button or checkbox | `$`, `el`, `svgIcon`, `button`, `checkbox` | `ui/elements.js` |
| Shared action drawn as an icon button or link on the page | `actionButton` | `ui/elements.js` |
| Count beside a heading, hidden when zero | `showCount` | `ui/elements.js` |
| Settings tabs over each settings page, ending in the version and sign-out where the navigation is a tab bar | `subnav` (from `settings: true` in `PAGES`) | `src/pages.ts` |
| The sidebar open or folded to a rail, and its toggle | `SIDE_TOGGLE` in `src/pages.ts`, state in `public/reveal.js` | both |
| Connect the page's navigation and actions to the native Duo rail | `startRail` | `lib/duo.js` |
| App brand image, sign-in and sidebar | `BRAND_ICON` | `src/pages.ts` |
| Status badge, linked run-status badge, tone dot (a turning ring while something runs) | `badge`, `runBadge`, `toneDot` | `ui/elements.js` |
| Link that leaves the site, "Open on GitHub" | `externalLink`, `githubLink` | `ui/elements.js` |
| Relative time that stays current; the same in a few characters, past ("11m") and to come ("in 12h"); a running time that counts up each second | `relativeEl`, `agoEl`, `untilEl`, `durationEl` | `ui/elements.js` |
| Keep relative times and running durations current on the page | `tick` | `ui/elements.js` |
| How old the answer on screen is ("Checking…", "Checked 4 minutes ago"), and the warning on a row that could not be read again | `showChecked`, `staleMark` | `ui/checked.js` |
| A small icon in a row that says something about it, in the accent or a tone | `markEl` | `ui/elements.js` |
| Read-only field with a copy button and optional mask/reveal toggle; copy a field's value or arbitrary text to the clipboard | `copyField`, `copyValue`, `copyText` | `ui/elements.js` |
| Stable list membership and per-row updates | `keyedList`, `updateRows` | `ui/list.js` |
| Placeholder bar while loading | `bone` | `ui/elements.js` |
| Grouped options of a select | `choiceOptions` | `ui/elements.js` |
| Fill a node only when its data changed | `show` | `ui/elements.js` |
| Change the page inside a transition, sliding into an item and back out where one pane shows at a time | `transition` | `ui/elements.js` |
| Notification (single `#status` and `#live-status` popovers, created lazily on demand) | `notify` (action and connection messages) | `ui/notify.js` |
| List-and-detail page: choice, URL, history, back, wide default, the edge that resizes the list | `splitPage`, `backButton` | `ui/split.js` |
| Row of a pick list; a run as one, with its shared re-run/cancel actions, context menu and GitHub action | `pickItem`, `runItem`, `runActions`, `runMenuGroups`, `runGitHubAction` | `ui/list.js` |
| Placeholder rows, a whole placeholder list | `skeletonItems`, `skeletonList` | `ui/list.js` |
| Detail pane: bar with the way back and the actions over the title, hero, properties, titled block | `detailHead`, `hero`, `factList`, `block` | `ui/detail.js` |
| Dialog frame, dialog holding a form | `dialogChrome`, `formDialog` | `ui/dialog.js` |
| A question before an action, a request for one value, a request for one repository | `confirmAction`, `askFor`, `askRepository` | `ui/confirm.js` |
| One choice of a few, all in view, saved as it is touched | `segmented` | `ui/elements.js` |
| Searchable dropdown | `Combobox` | `ui/combobox.js` |
| A list's filters: the button, its panel of fields, the chips, the URL | `listFilters` | `ui/filters.js` |
| A panel opened below its button or above it near the bottom edge | `attachPopover`, `markFilter` | `ui/popover.js` |
| Shared right-click, long-press and keyboard context menu | `contextMenu` | `ui/menu.js` |
| What a schedule, token, job, flag and a repository on Feature Flags offer, in their bars and menus; the page supplies the handlers | `scheduleActions`, `tokenActions`, `jobActions`, `flagMenu`, `flagRepositoryMenu` | `ui/actions.js` |
| Repositories as filter choices, cached and fresh installed repositories with `/api/meta` metadata, the organization and repository selects that pick one, a checkbox picker for several, repository menu actions and a repository name linking to its runs | `repositoryChoices`, `installedRepositories`, `repositorySelects`, `repositoryPicker`, `repositoryActions`, `repositoryLink` | `ui/repositories.js` |
| Feature and verified inclusion links | `flagLink`, `releaseLink` | `ui/flags.js` |
| Build notes previews, pending launches and editor | `readEdition`, `renderEdition` | `ui/edition.js` |
| Schedule editor modal: organization/repository selects, workflow/ref/time zone pickers, repeat builder, cron preview and save | `scheduleEditor` | `ui/schedule-editor.js` |
| Release cut-version form, shared repository/commit/version actions, repository-scoped post-action waits, cut/public/deploy confirmations and add/patch dialogs | `releaseActions`, `releaseForm`, `releaseRepositoryActions`, `commitMenuActions`, `versionMenuActions`, `releaseWaits`, `waitMessage`, `publicTag`, `promotion` | `ui/release-actions.js` |
| One dispatch on a timeline, what its menu offers | `dispatchItem`, `reviewActions`, `dispatchMenuGroups` | `ui/timeline.js` |
| API calls and selection-scoped read cancellation (re-exported by `lib/api.js`) | `api`, `readGroup` | `lib/http.js` |
| What the page showed last visit, current-build server answers, safe first-paint fallback and fresher-copy comparison (re-exported by `lib/api.js`) | `recall`, `keep`, `recallAnswer`, `keepAnswer`, `newer`, `paintKept` | `lib/cache.js` |
| Page start, SSE live reload (`refresh(undefined, true)` skips saved answers), confirmed revision writes with one retry using the same receipt, and adaptive GitHub polling (re-exported by `lib/api.js`) | `start`, `refresh`, `following`, `saveRevision` | `lib/live.js` |
| Date and time, zoned date and time, time of day, timeline day heading | `when`, `formatZoned`, `TIME`, `dayLabel` | `lib/format.js` |
| Relative time, short past and future times, elapsed time | `relative`, `ago`, `until`, `duration` | `lib/format.js` |
| Cron builder shape parsing and cron sentences | `parseCronShape`, `describeCron` | `lib/format.js` |
| Compare names ignoring case, split repository names and group repositories by owner | `sameName`, `repositoryName`, `repositoryOwner`, `groupRepositories` | `lib/format.js` |
| Link to a run in Pipeline, link to the prefilled schedule editor, plural forms, browser tab title | `runHref`, `newScheduleHref`, `plural`, `pageTitle` | `lib/format.js` |

The server owns the document: `public/layout.html` is the one shell, `public/pages/<name>.html` holds a page's `<main>` and dialogs, and `PAGES` in `src/pages.ts` lists the pages (the sidebar, titles and script tags come from it). Scripts and the stylesheet are linked under `/v/<version>/`, cached for good in a release.

## Principles

- **When is the product.** A schedule's next run is the biggest thing on the screen, as a relative time. The cron is shown as a sentence first and an expression second.
- **Rows, not cards.** Repeated content is rows with hairline separators. No boxed items, no tiles, no grids of panels. Dialogs, menus and listboxes are the only enclosed surfaces.
- **A row is two lines.** A list row never grows with what it holds: its name and a short value on the first line, where it is and a second value on the next, each cut short at the end. A long reason is one line with the whole of it in its tooltip, and a tap opens it in place.
- **What matters is first.** A detail pane leads with what it was opened for: a run with its jobs, a schedule with its next run and its recent dispatches. Settings and identifiers come after, as properties.
- **Actions stay in reach.** The bar at the top of a pane holds its actions and stays while the pane scrolls.
- **One accent.** Indigo is for primary actions, links and focus. The current page and the chosen row are a grey fill, not the accent. Status uses the five tones and nothing else.
- **Buttons are icons.** Every action on the page is an icon button with a tooltip and an accessible name: the accent "+" that adds to a list (in an empty state too), the filter, run now, edit, delete, show log, "Open on GitHub". Words go in a button only when they are information the icon cannot carry: the version a release button will cut ("Cut v1.4.1"), and a dialog's Cancel and submit. Context menus are the exception: every menu item shows an icon followed by words.
- **Nothing decorative.** No eyebrow labels, no subtitles that repeat the heading, no empty-state prose beyond the fact and the action.
- **System fonts.** The CSP is `default-src 'self'`, so nothing is loaded from elsewhere. Inter is used where the device has it.
- **Never blank, never jumping.** What is known paints first: the server embeds what it has, which it reads again whenever GitHub reports a change, the browser keeps its last answer, and fresh data replaces it in place. What is not known yet is a skeleton in the shape of the content. Nothing that appears later moves what is already on screen.
- **The window is a frame.** The page never scrolls as a whole; a pane inside it does. The sidebar and the tab bar are parts of the frame, so nothing a finger does, in a browser or an installed app, moves them.

## Tokens

Defined on `:root`, redefined under `prefers-color-scheme: dark`.

| Token | Light | Dark | Use |
|---|---|---|---|
| `--bg` | `#ffffff` | `#08090a` | page, bars |
| `--bg-raised` | `#ffffff` | `#131416` | dialogs, popovers, listboxes |
| `--bg-sunken` | `#f4f5f7` | `#0e0f11` | logs, read-only and disabled fields |
| `--bg-side` | `#fbfbfc` | `#08090a` | sidebar |
| `--bg-hover` `--bg-selected` `--bg-field` | 5 %, 8 %, 3 % of `--fg` | 6 %, 10 %, 4 % | under the pointer or a finger; the current page and the chosen row; inside an input or a default button |
| `--fg` | `#1b1c1f` | `#f7f8f8` | text |
| `--fg-muted` | `#686c74` | `#8a8f98` | secondary text, labels, icons, nav |
| `--fg-faint` | `#6c7078` | `#7c818a` | counts, placeholders, values that are off |
| `--line` | `#ececef` | `#1c1d20` | separators |
| `--line-strong` | `#dcdde2` | `#2a2c31` | input, button and dialog borders |
| `--accent` | `#5e6ad2` | `#5e6ad2` | filled primary button, focus ring |
| `--accent-hover` | `#4f5ac4` | `#4f5ac4` | filled primary button on hover |
| `--accent-text` | `#4f5bd5` | `#8b95f0` | the accent as text or an icon: links, the tinted "+" |
| `--accent-fg` | `#ffffff` | `#ffffff` | text on accent |
| `--accent-soft` | 14 % accent | 22 % accent | the tinted primary icon button, an icon button whose setting is on, the chosen version |
| `--shadow-pop` | 4 px offset, 24 px blur, 12% opacity | 8 px offset, 32 px blur, 60% opacity | popovers, listboxes and notifications, with a 1 px outline |
| `--gutter` | `--space-5` (24 px), `--space-4` (16 px) at 900 px and below | same | horizontal page and pane padding |
| `--side` | 224 px | same | expanded sidebar width |
| `--rail` | 64 px | same | folded sidebar width |
| `--list` | 300 px | same | initial list pane width |
| `--ok` `--pending` `--warn` `--error` `--neutral` | `#126636`, `#785500`, `#914500`, `#a82323`, `#595d64` | `#4cb782`, `#f2c94c`, `#f2994a`, `#f26b6b`, `#9499a2` | status only |
| `--error-fill` `--error-fill-hover` `--error-fg` | `#c42b2b`, `#a62222`, `#ffffff` | `#c93030`, `#b02626`, `#ffffff` | filled danger button and rail/tab-bar alert count |

Type: `--font` (Inter where installed, else system sans) for everything, `--mono` for cron expressions, inputs JSON and secrets. Six sizes, each a step larger where a finger does the pointing (`pointer: coarse`): `--text-xs` 11 / 12 px, `--text-sm` 12 / 13 px, `--text-md` 13 / 15 px (body), `--text-lg` 15 / 17 px (headings), `--text-xl` 20 / 22 px (a detail's name on a phone, sign-in), `--text-hero` 26 / 28 px. Numbers are tabular everywhere.

Space: `--space-1` 4 px to `--space-7` 48 px, doubling-ish. Radius: `--radius-sm` 4, `--radius` 6, `--radius-lg` 12 (dialogs and popovers). Controls are `--control` tall: 30 px, 44 px on touch. A line of a list (`--row`) is 32 px, 40 px on touch; the bar at the top of a pane (`--head`) is 52 px, 56 px on touch.

A plain page is at most 1040 px wide and what a detail pane holds at most 760 px, left aligned.

## Shell

- **Frame**: `body` is exactly as tall as the window and never scrolls. `main` scrolls on a plain page; on a split page each pane does. Nothing fixed lives inside a scrolling pane, since iOS clips such an element to its scroller.
- **Sidebar** `.side`: 224 px on `--bg-side` behind a hairline. Brand on top, the six entries (Schedules, History, Runs, Releases, Flags, Settings) as icon-and-label links with the current one on a grey fill, and at the bottom the session (picture, name, how they signed in), sign-out, the version, and the toggle. The toggle (`#side-toggle`) folds it to a 64 px **rail**: the brand mark, each entry as its icon over its name (a finger has no tooltip to ask), then the toggle, the picture and sign-out. The toggle draws and names what pressing it does (`panel-left-close` and "Collapse sidebar" while open, `panel-left-open` and "Expand sidebar" as a rail), the width eases over 200 ms, and the choice is kept by the browser (`localStorage.side`), so each device has its own. With no choice made it is a rail up to 1100 px wide (a foldable's inner display either way up) and open beyond. `reveal.js` sets `data-side` on the root before the body exists, so a page never paints the other way first. Open or folded it holds exactly what fits: it never scrolls, either way.
- **Tab bar**: where the window is too narrow or too short for a sidebar (640 px wide and under, or 480 px tall and under: a phone, a foldable's outer display, two windows side by side) the entries are a bar along the bottom edge: six equal tabs, a 24 px icon over its 12 px label shown whole, the current one in `--fg`. The tabs sit in the bar's upper 56 px and 14 px below them is left clear, because an installed app draws the system's home indicator over the bar's lowest strip. The bar is a row of the frame under the pane that scrolls, so it stays put and covers nothing, and the notification sits above it. The shared viewport uses `viewport-fit=contain`, so Safari owns the safe content rectangle and the shell adds no insets. Sign-out and the version are at the end of the Settings tabs (`.subnav-session`), not in the bar, where a thumb would hit them.
- **Widths that must work**: 382 px wide and 368 px tall are the floor (a foldable's outer display), 385 px is a foldable split-view column, and 951 × 585 is an unfolded foldable in landscape. Every phone layout is checked at those before it ships.
- **Plain page** `.page`: the bar `.page-head` (an `h2` with an optional `.count`, then the filter and the page's one primary action as icon buttons), then content. The bar stays at the top while the page scrolls, on solid `--bg`. History.
- **Split page** `.split`: a 300 px `.list-pane` beside a `.detail-pane`, run by `splitPage`. Schedules, Runs, Releases, Feature Flags and Tokens. Each pane scrolls on its own, the list under its bar and the detail under its own, and the two bars share one height so their hairlines meet. The panes sit side by side above 900 px in the browser and from 701 px in the native Duo web view (`[data-duo]`), where the tabs sit outside the measured width. The first item shows until one is chosen. Dragging the edge (`.grip`) resizes the list, keeping at least 220 px for the list and 360 px for the detail. The browser remembers the width (`list.width`). A double tap resets it. Below the two-pane threshold, only one pane shows at a time. `.has-selection` on the split picks the detail, which slides in over the list and back out (`transition(update, "forward" | "back")`), and the detail's bar holds a `.back` button. A page that opens something inside the pane gives `up`, the way back to the chosen item. The choice lives in the URL.
- **Filters**: every list has one small filter button (`listFilters`) beside its heading, against the page's primary action when it has one. It opens a panel (`.popover-panel`) of fields, a select per facet and a search box last, and opening it moves nothing. While a filter is on, the button is tinted and a row of `.filter-chips` under the heading names each one; a chip removes its filter. Filters live in the URL, so a link or a reload keeps them. A list is filtered by repository wherever its rows belong to one. The server narrows what it alone can (History by schedule, repository and outcome; Runs by repository); the rest narrows what is already on the page.
- **Settings** is one entry in the navigation for the pages that set Pipeline up (Tokens, Webhook, Connections): a page marked `settings: true` in `PAGES` leaves the sidebar, and Settings opens the first of them and is current on each. Every settings page starts with `.subnav`, a bar of text tabs for all of them over a hairline, the current one on a grey fill; on a split page it spans both panes.
- **Counts in the navigation**: `.nav-count` on a page's link says how many things there wait for a person (History: dispatches needing review). In the rail and the tab bar it is a mark on the icon's corner. On History the same count is a `.waiting` badge in the bar ("1 to review") that filters to what needs attention.
- **Notification** `#status`, created lazily by `notify()`: a popover at the bottom centre of the screen, above the page and any open dialog, so nothing under it moves. While it shows, a connection message moves under the page's bar, clear of the line that says how old the page is. A dot in the accent for confirmations, which go after six seconds; a red dot for errors, which stay until replaced or clicked.
- **Loading**: `.bone` bars and `.skeleton` rows stand where content will be, at its size, and pulse gently. A region still loading is `aria-busy`. An empty state shows only once a load has said there is nothing.
- **Transitions**: pages cross-fade over 140 ms with the sidebar held still (`@view-transition`); choosing from a pick list fades the panes, or slides the detail in and out where one pane shows at a time (`transition()`); a dialog rises into place and falls away; the sidebar eases between its widths. All are off under `prefers-reduced-motion`, and a browser without view transitions swaps at once.
- **Relative times** are rendered by `relativeEl()` and re-rendered every minute by `tick()`, so "in 10 minutes" never goes stale between server changes. A moment that has happened never reads as still to come, whatever this device's clock says; only a time expected ahead, such as a next run, is drawn with `relativeEl(iso, true)`.

- **How old an answer is** `.checked`, by `showChecked()`: one muted line of a fixed height, in the detail bar on Releases and beside the heading on Runs. It says "Checking…" while an answer from before this visit is on screen and nothing has confirmed it, then "Checked 4 minutes ago", counted from when GitHub was asked; the moment itself is its tooltip. An answer that could not be read again keeps its true age. Nothing around the line moves when it changes, it is cut short before anything else in its bar, and it is not a live region.

## Schedules page

- **Pick list** `.pick-list`: one link per schedule, sorted by next run with paused ones last. Every row is two lines (`pickItem`): a dot in the tone of the last dispatch (or the state when there is none), the name with the next run in a few characters at its end ("in 12h", `untilEl`; "Paused" in faint), and under them the repository and cron sentence. The moment itself is the row's tooltip. The chosen one is on a grey fill and carries `aria-current`. The URL's `?schedule=` holds the choice, so reloads and shared links keep it; on a wide screen the soonest schedule shows until one is chosen.
- **Detail pane**: `detailHead` (name, repository · workflow @ ref, and the actions Run now, Pause or Resume, Edit, Delete), then the `.hero` (the label "Next run", the relative time at `--text-hero`, and the absolute time in the schedule's zone and the browser's), then the `.block`s **Recent dispatches** (a compact timeline with a link to the full history), **Upcoming** (the next three runs from the cron preview API) and **Details** (`.facts`: Runs, Time zone, Repository, State, Created by, linking to that token, and Inputs).
- **Context menu**: right-clicking a schedule row or the detail pane's head opens the shared `contextMenu` for that schedule (`scheduleActions` in `public/schedules.js`), with Run now, Pause or Resume, Edit…, Duplicate…, History of this schedule, Runs in this repository, Copy cron expression, and Delete… in red (list rows prepend Open in new tab and Copy link). Duplicate… opens the editor as a new schedule with all the schedule's fields (including branch or tag, cron, time zone and inputs) and the name `<name> copy`. Actions act on the clicked schedule without changing the open one, except saving an edit or duplicate opens the saved schedule and deleting the open schedule returns to the list (or the first remaining schedule beside the list). Each action reads the schedule's live state when chosen, avoiding duplicate pauses and reporting schedules deleted meanwhile.
- **Prefilled editor address**: `/?new&repository=…&workflow=…&ref=…` (`newScheduleHref`) opens Schedules with the New schedule editor open and those fields filled in, then replaces the address with plain Schedules so filters do not adopt the prefill and reload or Back does not reopen it. Missing, unknown or non-dispatchable workflows and unknown or tag refs are left for the person (a repository the App is not installed on shows as `(not found)`, as in the editor today). Opening the address unauthenticated with single sign-on returns to the filled-in editor after sign-in.

## Runs page

A split page. The list pane uses `listFilters` for repository, status and search. The URL’s `?repository=` selects the repository to load. Without it, the server returns the newest runs across all repositories. Status and search narrow that list in the browser. The `.pick-list` shows runs newest first, each a `.run-row` (`runItem`): on the first line a dot in the run's tone (a turning ring while it runs), the workflow name with all the room there is, and how long ago it started in a few characters ("11m", "2h", "3d", the full time as its tooltip); on the second, across the whole row, where it ran (the repository, or the run title, then the branch or tag), cut short at the end. The detail pane: `detailHead` (workflow name; its badge, the run title and the branch or tag under it; the run's `runActions` icon buttons alongside "Open on GitHub", with "Cancel run" red and last when active), then the **Jobs** block, which is what a run is opened for, then **Details** (`.facts`: Repository, Event, Branch or tag, Commit, Started, Took or Running for, Attempt when retried). The Jobs block says how they stand beside its title ("3 of 8 done · 1 failed · 2 running"). Each `.job` wraps a `details` folded to one line: a dot in its tone, its name with the step it is on while it runs, its badge, duration, and a sibling log button outside the summary. Every running time (the run's, a job's, a step's, and a running run's in the list in place of its age) is a `durationEl` and counts up each second between reads of GitHub. Opened, it lists its steps as `.rows` with a dot each, and its `pre.log` once asked for. A failed job opens by itself; what someone opens or closes stays that way while the run is followed. `?repository=&run=` holds the choice; on a wide screen the newest run shows until one is chosen.

Each run row (`runItem`, on Runs and under Releases and Deployment) and a run's `detailHead` share one set of actions (`runActions`, decided from the server's `can: { rerun, rerunFailed, cancel }` and omitted on runs kept from before `can` existed or older than 30 days) and one `contextMenu` (`runMenuGroups`): **Re-run failed jobs** (finished runs that failed, timed out or were cancelled) and **Re-run all jobs** (any finished run within 30 days), then **Open on GitHub** (shared with the detail toolbar icon), **Copy commit SHA**, and **Copy tag**, **Copy branch** or **Copy branch or tag** according to whether the server knows the ref's kind (`refType`), followed by **Schedule this workflow…** (linking to `newScheduleHref` with the run's repository, workflow file from `workflowPath` under `.github/workflows/`, and branch — omitted for dynamic workflows outside `.github/workflows/`, and omitting `ref` for tag or pull-request runs), **Only this repository** on Runs when listing all repositories (narrowing the repository filter, omitted once narrowed) or **Runs in this repository** elsewhere, and **Cancel run** (red and last) while the run has not finished. On the site each re-run or cancel asks first through `confirmAction`, naming the workflow, repository, branch (or tag) and commit, warning that a re-run runs the same commit again (not the newest one) or that a cancel does not undo steps that already ran; both a success and a refusal or upstream error read the run again. Each `.job` in the Jobs block registers a `contextMenu` sharing its **Show log** / **Hide log** action with the sibling icon button for finished jobs, **Copy log** once the log is loaded, and **Open job on GitHub** when GitHub gave a link; running jobs offer neither log action, right-clicking a job leaves it folded or open as it was, and selected text in an open log keeps the browser's menu.

## Feature Flags page

The list holds the enrolled repositories, one app per row: its name and owner, how many flags it has, and what they still need ("5 not public", "1 for cleanup", "Changed in Git" or "All public"). A repository that could not be read keeps its row, marked, and its last known flags. Choosing one opens its flags in the pane (`.flag-rows`): the name, one line about it (the hold, the cleanup or the rationale) and its toggle at the end of the row, or under it on a phone. Each toggle works in place.

A flag's name opens that flag over its repository's, one step of history further. The way back is `splitPage`'s `up`, a back arrow before the title that shows at every width, because the list beside it only holds repositories. The URL holds `repository` and `flag` (`owner/repository/id`), and a link with `flag` alone is enough. Where a flag ships and search are the filters: a repository without a match drops out of the list, and retired flags show only when asked for.

The primary action in the list bar, repeated in the empty state, imports a repository's declarations: `askRepository` picks the organization and then the repository, and `confirmAction` lists the commit and the features it adds, changes and retires. A repository whose declarations changed in Git offers the same import beside **Declarations**, above its flags and on each of them.

A flag leads with its toggle, a `segmented` control with those three states. A touch saves it, with no reason or confirmation, because it affects only the next build and a release lists what it includes before it starts. A refused save puts it back and says why. Under it come a hold's reason with a button that releases it (Dev is already chosen, so the toggle cannot), changed declarations or a cleanup when there is one, the verified builds and the history. Retired flags have no toggle.

Each enrolled repository row and its detail head register a `contextMenu` with **Import declarations** when changed in Git, **Releases**, and `repositoryActions`. Each flag row and flag detail head register a `contextMenu` with **Release hold** when held, **Import declarations** when changed in Git, **Copy flag ID**, and **Releases**.

## Releases page

A split page. The list pane holds the repositories the operator added (the primary action "Add" opens the `repositoryPicker` in a dialog) as a `.pick-list`: a dot in the tone of the latest release run, or of a tag-last version being released or failed, the repository name (followed by an accent calendar icon while an automatic patch release is set) with the latest version at the end of its line, and under them its owner with "n unreleased", "Up to date", or that version's state ("Releasing v1.2.3", "v1.2.3 failed") at the end. A row whose last refresh failed keeps its version, with a `--warn` triangle before it (`staleMark`) whose tooltip names the cause and how old the row is; the next good read removes it. Its filters are Status, Automatic patch and search.

The detail pane has the order of a schedule's, top to bottom:

- `detailHead`: name, owner and default branch, "Open on GitHub", a calendar icon for the automatic patch release (`.active` while one is set), and a Remove icon. The calendar icon opens a small dialog with one `.limit-field`, Days without a release, empty for off.
- A build link opens its exact detail under the bar. `factList` shows the source and workflow links, frozen flags, observed inclusion, notes and dated Apple milestones. Missing evidence stays explicit. Each frozen flag links to its current record. An observed app’s archive shows audience previews, publication dates and pending entries. The pencil opens a launch editor for testing copy, public approval and highlights. Confirmation identifies the exact build.
- The `hero`: Latest release, the tag at hero size linking to it on GitHub, and under it how long ago it was released and how many commits are waiting.
- **Apple distribution** uses `factList` for the three channels with server badges, exact build links, storefront, verification time and uncertainty. Cached views omit these facts.
- `.facts`: **Release run** (the badge of the latest release's run, or of a tag-last version on its way or failed, linking to that run), **Automatic patch** (the version and when it is due, or Off in muted), **TestFlight build** for repositories that support rebuilding a stable release (the stable tag, a link to the latest rebuild run if any, and the **Publish new build** icon when available), **Public testing** when the existing build can be submitted (“Submit <tag> for review”, or “Resubmit” after a completed run), **Submission run** for the tag and linked GitHub badge while or after the workflow runs (waiting text until GitHub lists it), and **Head of main** (the short SHA and its age).
- **Build flags** shows the target variant, selected source, revision, inclusion and hold reasons, older unchanged decisions and blocking actions from preflight.
- **Next release**, placed here so its controls stay where they are from one repository to the next. `.versions` is one control: a row of compact choices (two across where the pane is under 440 px wide), each the bump's name over the tag it would cut in mono, with Custom holding its field where the others hold their tag. The radio is not drawn; the chosen one has the accent border and `--accent-soft`. A tag-last repository whose last version failed has Retry with that version first, and chosen. Under the choices one muted line says which bump the commits call for and why ("Minor suggested · 1 feature since v1.4.0"); that bump is the choice until the person makes one, and a refresh that changes the suggestion changes only the line. Then the one primary button naming the tag, and beside it which commit it tags or, tag last, that it starts the release workflow. The button is disabled until this visit has had the server's answer about the repository, which is at most a minute old, or ten while the webhook is working.
- **Build history** uses `pickItem` links and `listFilters` in the block heading for variant and search. It lists the five newest matches, with a “Show older builds” icon under them for the rest; filters search every build. Switching repositories drops the selected build and hides the older ones again.
- **Deployment**, only for a repository with a staging or production workflow: `.facts` with **Staging** and **Production**, each the short SHA it runs (linking to the commit, "—" for none) and the server's badge for its newest run, which names the run's commit when that is not the one running ("e969ac0 failure"). Staging ends with a quiet rocket icon, "Deploy staging", for the head of the default branch; Production with "Promote <short sha>" while staging is ahead and no promotion is going, or the server's muted reason in its place when CI has not passed on that commit. Either gives way to its run's badge while one is, and to "Waiting for GitHub to start <short sha>…" until GitHub lists it. Under the facts, each environment's newest run as a `runItem`. Both actions ask first, with the repository and the full SHA as facts.
- **Unreleased**: the commits since the latest release as `.rows` (message on two lines at most, short SHA, age, and for a tag-last repository a quiet tag icon `button` that cuts the chosen version at that commit) with "Compare on GitHub".
- **Runs for vX.Y.Z**: the latest release's runs, as `runItem`s. A tag-last repository releasing a later version, or whose later version failed, shows that version's run here instead, titled with its state from the server ("Releasing v1.2.3", "v1.2.3 failed").

Cutting asks first. For tag-last releases the question says the workflow starts and the tag is created when it succeeds. For enrolled builds the same confirmation lists included and excluded flags with the server’s reasons. A blocking action appears through `notify()` before confirmation. While the repository loads, the hero and the facts are bones at their size.

Right-clicking a repository's list row or its detail head opens the shared `contextMenu` built from the same actions as the pane's buttons: release cuts (Retry for a failed tag-last version first without duplicating it, then Patch, Minor and Major with the suggested bump first), available build and deployment actions (Publish new build, Submit/Resubmit for review, Deploy staging, Promote), Automatic patch release…, New schedule in this repository… and Runs in this repository, Open on GitHub and Copy name, and Remove from Releases in red. Starting an action on a non-open row confirms the exact repository, version and commit first and opens that repository once confirmed so its start is followed; Cancel leaves the open repository, form and URL untouched, and removing another row leaves the open repository open. Repositories still loading or that could not be read keep starting actions disabled while still allowing New schedule in this repository…, Open on GitHub and Remove. Right-clicking an unreleased commit offers Release `<chosen version>` at `<short sha>` in tag-last repositories, Open on GitHub, Copy SHA and Copy message; right-clicking the latest release version in the hero offers Open on GitHub and Copy version.

## Tokens page

A split page. The list is a `.pick-list` of tokens: a dot (green once used), the name with when it was last used in a few characters at its end, and "n permissions · n repositories" under it. The detail pane: `detailHead` (name, when it was created, and Edit, Regenerate and Revoke), the `hero` (Last used), then three blocks of `.rows`: **Access** (each granted permission and its reach), **Repositories** (each a `repositoryLink`, or that it reaches all of them) and **Limits**. The editor is a dialog in two columns so it fits one screen: the permission matrix on the left, the unscoped permissions and the limits (`.limit-field`, a label with a short number box) on the right, and the repository scope under both.

Each token row and its `detailHead` register a `contextMenu` sharing the detail bar's actions: **Edit…**, **Copy name**, and in red **Regenerate…** and **Revoke…** (with link actions prepended on list rows). Acting on a row that is not open leaves the open token open, except saving an edit, which opens the edited token; revoking the open token returns to the list. The menu never copies or shows an existing secret.

## Webhook page

With Relay configured, the page leads with `relayPanel` in `public/webhook.js`.
It uses `factList` and server badges for listener and worker health and a single
shared queue. `listFilters` narrows failed delivery rows by repository or app
and search. The replay icon opens `confirmAction` with the full delivery ID.
The GitHub controls below keep working when Relay disconnects.

A plain page under Settings. Off, it is the empty state: "No webhook yet" and the accent "+" that makes a secret. On: the `hero` (Last delivery, its relative time at hero size, the event and its repository as a `repositoryLink` under it; "None yet" in faint until one arrives), then `.facts`: Status (the server's badge: No delivery yet, Catching up, Catch-up failed, Events missing or Working), Last catch-up once there has been one (when, and in muted text what it found or why it failed), Content type, and each under its own name the Payload URL and the Secret as `.copy-field`s (a read-only mono input and a copy icon button, with the secret masked by default behind a quiet reveal/hide toggle). Under them the block **Events**: `.rows`, one per event the App should send, by the name GitHub's settings give it, with the server's badge, On or Missing. GitHub is asked when the page opens and on each return to it; until it answers each badge is a bone. A missing event has what is late without it as a muted second line, and while any is missing the block's heading links to the App's settings on GitHub, "Turn on in the App's settings". When GitHub cannot be asked, one muted line says so and why in place of the badges. The heading's icon buttons turn the webhook off, which goes back to the empty state, and make a new secret, each after a danger confirmation. The payload URL is this page's origin plus the path the server gives.

While a webhook is set up, its content (`#webhook`, covering Last delivery, the facts and Events) registers a `contextMenu` with **Copy payload URL**, **Copy secret** and, in red, **Make a new secret…**; right-clicking inside the two copy text fields keeps the browser's menu, and `repositoryLink` keeps its own. With no webhook set up, there is no menu. Each failed Relay delivery row registers a `contextMenu` sharing its **Replay delivery…** action alongside **Copy delivery ID**.

## Connections page

A plain page under Settings, one `block` per service. **App Store Connect** and **Kanvil** each say "Not connected" in muted text with the accent "+" in their heading, or show what they are connected to with two quiet icon buttons: replace the key or token, and disconnect after a danger confirmation. Each non-fixed service block registers a `contextMenu` sharing those actions (with Disconnect in red, plus **Copy address** on a connected Kanvil), while each `repositoryLink` keeps its own menu. Connected, App Store Connect lists its apps in `.rows`, each a `repositoryLink` over when Apple was last read, with the server's tracking badge at the end; Kanvil shows its address. What the server's settings decide has no buttons, and an app they name says "Set on the server" or "Off" where the select would be. With both connected, **Cleanup tickets** follows: one muted line saying when a ticket opens, then one row per app ending in a select of Kanvil's projects, Off first, saved as it is chosen and disabled until Kanvil has answered. A Kanvil that cannot be asked says why above the rows. Each "+" opens a `formDialog`; the service is asked before anything is saved, and a refusal shows under its field. When the operator token has changed, one line at the top asks for both again.

## Timeline

`.timeline` is an `ol` of dispatches, newest first, one row each with a hairline under it, built by `dispatchItem()`. A row is two lines at most: a dot in its tone (a ring while it is in progress); the schedule's name, linking to its detail, over one muted line of where it ran, how it was started and anything that went wrong (the reason is cut short, whole in its tooltip, and a tap opens it in place); one badge for how it went, which is the run's result once GitHub has a run and the dispatch's own state until then, and which opens that run; the review actions an unresolved attempt needs, as icon buttons; and the time of day. On a phone the muted line has the row's whole width and the review actions go under it, so only a dispatch waiting for a person is taller than two lines. History groups rows under `.day` headings (Today, Yesterday, then the date) that stick under the page's bar, and offers "Show older" while the page is full.

`{ compact: true }`, for a schedule's own dispatches, drops the name and the dot: the badge leads the line, then how it was started and why, the actions, and how long ago.

Each dispatch row registers one `contextMenu` on the whole `li`, sharing its review action definitions and conditions with the row's icon buttons: **Open run** and **Open run on GitHub** when there is a run, plus the run's `runActions` (**Re-run failed jobs**, **Re-run all jobs**, or **Cancel run** red and last, reading the live run through `GET /api/runs/:id` before confirming so it checks current state and shows the commit); **Check GitHub**, **Link run…** and **Mark not dispatched…** under the same conditions as the buttons; **Open schedule** and caller-supplied schedule actions (History passes **Only this schedule**, which sets its schedule filter) when not compact; and **Copy error** when the latest attempt recorded an error, copying the full error text. Right-clicking the schedule link or run badge prepends the shared menu's link actions. A compact row with no run, no error and no review actions leaves the browser's menu alone.

## Components

### Rows
`ol.rows`: one line per item with a hairline under it, text on the left (two lines at most, then cut short) and a muted aside (`span:last-child`) on the right. An optional `.dot` in a tone leads the line. Upcoming runs on a schedule, unreleased commits, a token's grants and a job's steps.

### Log
`pre.log`: monospace, unwrapped, scrolling inside a sunken box at most 60 % of the viewport tall, so a long line never widens the page.

### Properties
`dl.facts` (`factList`): one property to a line, its name in a quiet column and its value beside it. A `.wide` property (a copy field, inputs JSON) puts its value under its name.

### Badge
`.badge.tone-*`: dot, label, tinted pill, one line: a long label is cut short at the end. The tone comes from the server (`ok`, `pending`, `warn`, `error`, `neutral`). A badge inside a link gets no underline and darkens on hover; a `button.badge` is a count that is also the way to those things.

### Chip
`.filter-chips > .chip`: one active filter, which a press removes. `<b>` inside a chip is the filter's name.

### Buttons
- `button.primary` the one main action with words: a dialog's submit, "Cut v1.4.1". Filled accent.
- `button.primary.icon` the page's one primary action as an icon (the "+"): an accent tint, so it does not outweigh what the page is about.
- `button` (default) hairline border on `--bg-field`, for secondary actions.
- `button.quiet` borderless and muted; `button.icon` square. Every icon in a `.page-head`, a `.toolbar`, a job's line and a timeline row is quiet. `button.icon.active` is tinted: its setting is on.
- `button.danger` red text; `button.quiet.danger` stays as quiet as its neighbours in a `.toolbar` and turns red under the pointer. It asks before it acts.
- Disabled is 50 % opacity with a not-allowed cursor; `aria-busy="true"` uses a progress cursor while an async action runs.

### Forms
`.field` wraps one label, control and its `.field-hint` or `.field-error`. `.form-columns` is two columns on wide screens, one on phones. `.form-section` has a hairline above and an `h3`. `fieldset` and `legend` group checkboxes, radios and limit fields. `label.check` is a checkbox or radio with its text. `.check-row` lays those out inline.

Selects use a drawn chevron, so they look the same in every browser. `.combobox` is a text input with a filtered `[role=listbox]` below, following the WAI-ARIA 1.2 pattern. `.repository-list` is the scrolling tree of organizations and repositories in the token editor.

### Permission matrix
`.matrix`: a compact table with one row per permission and a radio per scope (None, Own, All). Every grant is visible at once and changes in one click. Booleans that are not scoped (Create schedules, Read workflow runs, Re-run and cancel workflow runs, Cut releases and deploy, Change feature flags, Read Relay health and replay webhooks) are checkboxes under it, from one table in `tokens.js`, with a hint noting that re-run and cancel covers release and deployment runs in the token's repositories.

### Repository scope
Radios for "All installed repositories (n)" or "Selected (n)", with the counts live. Selected opens the `.repository-list` (`repositoryPicker`): a filter box, then one group per organization with a sibling tri-state checkbox beside its `details` disclosure (owner and tally in the summary, a checkbox per repository inside).

### Context menu
One shared `.context-menu` popover (`contextMenu` in `ui/menu.js`, `role=menu` and `menuitem`) served by a single document listener set and a `WeakMap` of targets, so rebuilt rows need no cleanup and a live refresh behind an open menu leaves it open and in place. It opens on right-click, on the Menu key or Shift+F10, or on touch by holding a finger for 500 ms without moving more than 10 px. Moving further, scrolling, a second finger, or lifting earlier cancels the press; where a touch browser sends `contextmenu` itself, that event is used and the menu opens once. Lifting the finger after the menu opens activates nothing underneath and leaves no text selection; the next tap outside only closes the menu. Targets carrying a menu (`data-context-menu`) disable iOS link previews (`-webkit-touch-callout: none`) while text fields, logs (`pre`, `.log`), and plain text elsewhere keep their native long press and selection.

Above 640 px wide it opens at the pointer or finger (or at the focused element from the keyboard), kept 8 px inside the window and scrolling when taller. At 640 px wide and under it rises as a full-width sheet on the bottom edge, as dialogs do, with 44 px lines, staying clear of the browser's bottom tab bar (and resting on the bottom edge of the web view in the Duo app) and scrolling when taller than the remaining height. Each line holds an icon followed by words, groups split by a hairline, dangerous actions red and last, with no submenus. The item under the pointer or keyboard focus takes the list grey fill (`--bg-hover`), and opening has no motion under `prefers-reduced-motion`. When opened on a link, the menu starts with Open in new tab and Copy link. The browser's own menu still opens on text fields, selected text, Shift+right-click, and anywhere without actions. Arrows, Home, End and first letters move, Enter runs, Escape and Tab close it and return focus to the same element even when a refresh rebuilt it meanwhile. Only one menu opens at a time; an outside click closes it without doing anything else, and scrolling, going Back or opening a dialog close it. In the Duo app it counts as an `activePanel` in `lib/duo.js`, so Back closes it, pull to refresh does not start under it, and the rail's tools step aside. Failed actions report through `notify()`, and a running action stays disabled until it settles.

### Dialog
Built by `dialogChrome` from a `<dialog data-title data-submit>` that holds only its content: `.dialog-head` (title, close icon), `.dialog-body` (scrolls), `.actions` (Cancel, then the primary action, right aligned). Width 680 px, `--radius-lg`, `--shadow-modal`. On a phone (640 px wide and under) it is a sheet: as wide as the screen, on the bottom edge, its two actions sharing the width. It rises into place and falls away. A tap outside closes it, as Cancel does, unless something has been typed into it since it opened. Opened, focus goes to the field marked `autofocus`, or to the title when there is none, never to Close.

The header and actions do not shrink. The body scrolls within the dynamic safe content viewport. Touch inputs are at least 16 px to prevent focus zoom; permission radios use a 44 px label target.

### Confirmation
`confirmAction`, `askFor` and `askRepository` open `dialog.confirm`, the dialog frame at 420 px: the action as a question for its title ("Delete Nightly?"), what exactly it acts on as a `.facts` list when there is something to check (`facts`: a release names its repository and commit), what follows from it as one muted sentence, Cancel, and a submit that names the action, filled red (`.danger-fill`) when it destroys something. Submitting without a choice it needs keeps it open, with "Required" under that field. The browser's own `confirm()` and `prompt()` are never used.

### Schedule editor
Name, then a **Workflow** section (organization, repository, workflow, branch or tag, inputs) and a **Timing** section (repeat builder and cron on the left, time zone and the next three runs on the right). The cron expression is read-only unless Repeat is Custom. `describeCron()` turns the four builder shapes into a sentence; anything else shows as code.

## Icons
The app mark is the obsidian and indigo glass trigger-and-chevron mark in `design/Scheduler.icon`, with its 1024 px render in `design/icon.png`. `BRAND_ICON` in `src/pages.ts` supplies the same decorative 24 px image to the sign-in heading and sidebar. The favicon, Apple touch icon and manifest icons in `public/` are rendered from that source.

`public/icons.svg` sprite (Lucide). In a page fragment, `<svg><use href="/icons.svg#name"/></svg>`; in script, `svgIcon("name")`. The server inlines the sprite into every page, so icons are there at first paint. Size and stroke come from the button or brand style. Add an icon to the sprite, never inline a path.

## Accessibility floor
Focus ring 2 px accent on every control. Icon buttons have `aria-label` and `title`. A row cut short says itself in full in its `title`. Tables have `aria-labelledby`. Status line is `role=status` and `aria-live`. Dialogs are native `<dialog>` with `aria-labelledby`. `prefers-reduced-motion` disables transitions. Touch targets are 44 px.

## Native Duo rail

Releases and Feature Flags share one system tab, with a subnav between them to keep all five tabs visible. `lib/duo.js` projects the sidebar and the current page's available controls into UIKit after a version 1 bridge connects. `listFilters` supplies Filter and its active count. A capable Duo client presents the live fields in a native sheet. Each edit goes through the same input or change event as the web panel. Dismissing the sheet keeps the current filters. The primary list button opens its existing dialog, and `githubLink` supplies the detail destination. Row selection stays in `splitPage`. The bridge checks the current page, selection and open panel again on each tap. A confirmation and its submit action stay with the web control that owns the change.

// @ts-check
// The repositories the operator added, each with its latest release and what is unreleased. The chosen one shows
// its unreleased commits, cuts a release from the default branch head (tag last, from any of them) and follows its runs. A repository releases by
// tag (the page creates the tag, which starts its workflow) or tag last (the page starts its release workflow, which
// tags when it succeeds, and a failed version is offered again).
import { flagLink } from "./ui/flags.js";
import { readEdition, renderEdition } from "./ui/edition.js";
import { showChecked, staleMark } from "./ui/checked.js";
import { confirmAction } from "./ui/confirm.js";
import { listFilters } from "./ui/filters.js";
import { splitPage } from "./ui/split.js";
import { block, detailHead, factList, hero } from "./ui/detail.js";
import { api, following, keepAnswer, newer, paintKept, recallAnswer, refresh, start } from "./lib/api.js";
import { pageTitle, plural, repositoryName, repositoryOwner, runHref, sameName, when } from "./lib/format.js";
import { $, actionButton, badge, bone, button, el, externalLink, relativeEl, runBadge, show, showCount } from "./ui/elements.js";
import { contextMenu } from "./ui/menu.js";
import { keyedList, pickItem, runItem, skeletonList } from "./ui/list.js";
import { promotion, publicTag, releaseActions, waitMessage } from "./ui/release-actions.js";

/** @typedef {import("./ui/release-actions.js").Environment} Environment */

/** Each repository's last answer, so the next visit paints at once. */
const KEPT = "releases.views";
/** Rows other than the chosen one are read again at most this often. */
const ROW_FRESH_MS = 60_000;
/** Bound concurrent background GET /api/releases requests so the browser connection pool and DB stay responsive. */
const MAX_CONCURRENT_ROWS = 4;
/** Build history shows this many builds until the older ones are asked for. */
const RECENT_BUILDS = 5;

/** The repositories on the page. @type {string[]} */
let repositories = [];
let inventoryAt = 0;
let inventoryFromFirstView = false;
/** Whether the server could not even say which repositories are on the page, so none of them is being read. */
let unanswered = false;
/** GET /api/releases per repository; ones kept from the last visit until this visit has read them. @type {Record<string, any>} */
let views = recallAnswer(KEPT) ?? {};
/** When this visit read each repository, or why it couldn't. @type {Map<string, { at: number, error?: string }>} */
const read = new Map();
/** In-flight request controller per repository; superseding or removing a repository aborts its read. @type {Map<string, AbortController>} */
const loading = new Map();

/** How a repository's release stands: a tag-last attempt running or failed, else its latest release run. @param {any} v */
const releaseStatus = (v) => v?.attempt?.badge ?? v?.runs[0]?.badge;

/** What the Status filter's choices mean for a repository's release state. @type {Record<string, (v: any) => boolean>} */
const STATUSES = {
  unreleased: (v) => Boolean(v?.latest && v.unreleased),
  failing: (v) => releaseStatus(v)?.tone === "error",
  none: (v) => Boolean(v && !v.latest),
};

const filters = listFilters({
  name: "release",
  label: "Filter repositories",
  mount: $("release-filter-mount"),
  fields: [
    {
      key: "status",
      label: "Status",
      kind: "select",
      any: "Any status",
      options: [
        { value: "unreleased", label: "Has unreleased commits" },
        { value: "failing", label: "Last release failed" },
        { value: "none", label: "No release yet" },
      ],
    },
    {
      key: "patch",
      label: "Automatic patch",
      kind: "select",
      any: "On or off",
      options: [
        { value: "on", label: "On" },
        { value: "off", label: "Off" },
      ],
    },
    { key: "q", label: "Search", kind: "search", placeholder: "Repository or organization" },
  ],
  sync: () => split.syncUrl(),
  onChange: () => {
    settle();
    split.render();
  },
});

/** Keep the choice among what is shown. A status or automatic patch can only be judged once a repository has been read, so until then a choice is kept. */
const settle = () => split.settle(shown(), (!filters.values.status && !filters.values.patch) || repositories.every((r) => views[r]));

/** Whether a repository's automatic patch release is as the filter asks. @param {any} v */
const patchMatches = (v) => !filters.values.patch || Boolean(v && (filters.values.patch === "on") === Boolean(v.patch));

/** The listed repositories with the chosen status and automatic patch whose name contains the search text. */
const shown = () => repositories.filter((r) => (!filters.values.status || STATUSES[filters.values.status]?.(views[r])) && patchMatches(views[r]) && filters.matches(r));

const split = splitPage({
  param: "repository",
  params: (repository) => {
    const build = selectedBuild(repository);
    return { ...filters.params(), ...buildFilters.params(), ...(build ? { build } : {}) };
  },
  back: "Back to releases",
  render,
  changed(id) {
    actions.resetSelection();
    if (id !== null) void refresh();
  },
});

/** @param {string | null} [repository] */
const view = (repository = split.selected) => (repository ? views[repository] : null);
/** Only what this visit has read is cut from: a kept answer may name an old head. @param {string | null} [repository] */
const fresh = (repository = split.selected) => Boolean(repository && read.has(repository) && !read.get(repository)?.error && view(repository));

/** How old the chosen repository's view is, in the pane's bar. Kept when the bar is redrawn. */
const checked = el("span", undefined, "checked");

/** Mounted release rows, keyed by canonical repository name. @type {Map<string, HTMLLIElement>} */
let rows = new Map();

/** Redraw a row only when its visible fields or link change. @param {string} r */
function renderRow(r) {
  const row = rows.get(r);
  if (!row) return;
  const v = views[r];
  const error = read.get(r)?.error;
  const status = releaseStatus(v) ?? { label: error ?? "", tone: error && !v ? "error" : "neutral" };
  show(row, [status, Boolean(v), v?.latest?.tag, v?.unreleased, v?.attempt?.badge.label, v?.patch?.afterDays, v && error, error && v?.checkedAt, split.selected === r, filters.params(), buildFilters.params()], () => {
    const { a } = pickItem({
      status,
      name: repositoryName(r),
      sub: repositoryOwner(r),
      lead: v ? [...(error ? [staleMark(error, v.checkedAt)] : []), v.latest?.tag ?? "No release"] : error ? "Unavailable" : bone("w2"),
      trail: v?.attempt?.badge.label ?? (v?.latest ? (v.unreleased ? `${v.unreleased} unreleased` : "Up to date") : ""),
      off: Boolean(v && !v.latest),
      mark: v?.patch ? { icon: "calendar-sync", label: `Automatic patch after ${plural(v.patch.afterDays, "day")}` } : undefined,
    });
    split.link(a, r);
    a.dataset.menuKey = r;
    contextMenu(a, () => actions.actionsFor(r).menu);
    return [a];
  });
}

function renderList() {
  $("releases-empty").hidden = repositories.length > 0;
  showCount("releases-count", repositories.length);
  const listed = shown();
  $("releases-none").hidden = !repositories.length || listed.length > 0;
  rows = keyedList($("release-list"), listed, () => el("li"));
  listed.forEach(renderRow);
}

const buildFilters = listFilters({
  name: "build",
  label: "Filter builds",
  mount: $("build-filter-mount"),
  fields: [
    { key: "variant", label: "Variant", kind: "select", any: "All variants", options: [
      { value: "distribution", label: "Distribution" }, { value: "internalOnly", label: "Internal only" },
      { value: "dev", label: "Development" }, { value: "unknown", label: "Unknown" },
    ] },
    { key: "find", label: "Search", kind: "search", placeholder: "Version, build, commit or workflow" },
  ],
  onChange: () => { renderList(); renderBuilds(view()); },
});

/** The repository whose older builds are listed too, until another choice is drawn. @type {string | null} */
let olderBuildsOf = null;
$("build-more").append(button("Show older builds", "chevrons-down", async () => {
  olderBuildsOf = split.selected;
  renderBuilds(view());
  // The button is gone, so the keyboard goes on from the first build it revealed.
  $("build-list").querySelectorAll("a")[RECENT_BUILDS]?.focus();
}));

/** A build link belongs to the repository it was opened with. @param {string | null} repository */
function selectedBuild(repository) {
  const query = new URLSearchParams(location.search);
  return query.get("repository") === repository ? query.get("build") : null;
}

/** @param {any} row */
const buildName = row => `${row.version} (${row.number})`;

/** @param {any} flag @param {string} [repository] */
function flagDetail(flag, repository = split.selected ?? "") {
  const value = el("span");
  value.append(flagLink(repository, flag.id));
  const reasons = [flag.reason];
  if (flag.unchangedSince) reasons.push("Unchanged since " + when(flag.unchangedSince));
  value.append(el("span", reasons.join(" · "), "sub"));
  return value;
}

/** @param {any} build */
function renderPreflight(build) {
  $("d-preflight").hidden = !build;
  show($("d-preflight"), build, () => {
    if (!build) return [];
    const { facts, fact } = factList();
    for (const flag of build.flags) fact(flag.decision, [flagDetail(flag, build.repository)]);
    return [...block(`Build flags · ${build.variant} · ${build.sha.slice(0, 7)} · revision ${build.revision}`, flagLink(build.repository)).children, facts,
      ...build.blocked.map((/** @type {string} */ reason) => el("p", reason, "field-error"))];
  });
}

/** Remove a repository from the Releases list without switching away from another open repository. @param {string} repository */
async function removeRepository(repository) {
  if (!(await confirmAction({ title: `Remove ${repositoryName(repository)}?`, body: `${repository} leaves this page. Its tags and releases on GitHub stay as they are.`, action: "Remove", danger: true }))) return;
  ({ repositories } = await api("DELETE", `/api/release-repositories?${new URLSearchParams({ repository })}`));
  includeLinked();
  pruneRemoved();
  if (split.selected === repository) split.choose(null);
  else renderList();
  await refresh();
}

const actions = releaseActions({
  selected: () => split.selected,
  view,
  fresh,
  isLinked: (repository) => repository === first.linked,
  repositories: () => repositories,
  setRepositories: (next) => { repositories = next; },
  choose: (repository, push) => split.choose(repository, push),
  renderPreflight,
  flagDetail,
  remove: removeRepository,
  onStateChange: (repository) => {
    if (split.selected && sameName(split.selected, repository)) renderDetail();
  },
});

contextMenu($("d-head"), () => (split.selected ? actions.actionsFor(split.selected).menu : []));

/** @param {any} v */
function renderBuilds(v) {
  // A failed refresh must never leave an old availability badge on screen.
  const history = fresh() ? v.history : null;
  const observer = history?.observer;
  const key = selectedBuild(split.selected);
  $("d-availability").hidden = !observer;
  show($("d-availability"), [observer, history?.channels], () => {
    if (!observer) return [];
    const { facts, fact } = factList();
    for (const channel of history.channels) {
      const parts = [badge(channel.badge)];
      if (channel.build) {
        const link = el("a", buildName(channel.build));
        link.href = channel.build.href;
        parts.unshift(link);
      }
      fact(channel.label, parts);
    }
    const checked = observer.verifiedAt ? `Verified ${when(observer.verifiedAt)}` : "Awaiting verification";
    const note = [checked, observer.reading && "Refreshing", observer.problem, ...observer.selections
      .filter((/** @type {any} */ s) => s.uncertainty)
      .map((/** @type {any} */ s) => `${s.version} · Check Store ${s.uncertainty}`)].filter(Boolean).join(" · ");
    return [...block(`Apple distribution · ${observer.storefront.toUpperCase()}`, el("span", note, "muted small")).children, facts];
  });

  const detail = history?.detail;
  renderEdition(detail);
  $("d-build").hidden = !key || !!read.get(split.selected ?? "")?.error;
  show($("d-build"), [key, detail, v?.htmlUrl], () => {
    if (!key) return [];
    if (detail === undefined) return [bone("w3")];
    if (!detail) return [el("p", "Build unavailable for this repository", "error")];
    const { facts, fact } = factList();
    const { apple, archive, sha } = detail;
    fact("Source", [sha ? externalLink(`${v.htmlUrl}/commit/${sha}`, sha.slice(0, 7)) : badge(detail.status)]);
    /** @param {string} label @param {...(string | null)} values */
    const fields = (label, ...values) => fact(label, [values.filter(Boolean).join(" · ")]);
    if (apple) {
      fields("Apple build", apple.id, apple.processing, apple.expired ? "Expired" : "");
      if (apple.mapping) fields("Evidence", apple.mapping.source, apple.mapping.tag);
      for (const { label, first, imported, state } of detail.milestones) {
        if (first || imported || state) fields(label, state, first && "First seen " + when(first),
          imported && "Imported " + when(imported));
      }
    }
    if (archive) {
      const { snapshot, receipt } = archive;
      const run = el("a", snapshot.workflow + " #" + snapshot.runId);
      run.href = runHref(v.repository, snapshot.runId);
      fact("Workflow", [run, snapshot.variant]);
      fields("Frozen", "Revision " + snapshot.revision, when(snapshot.reservedAt));
      for (const flag of snapshot.flags) fact(flag.decision, [flagDetail(flag)]);
      if (receipt) fields("Observed", receipt.included.join(", ") || "No flags", when(receipt.verifiedAt));
      else fact("Observed", ["Awaiting receipt"]);
      if (snapshot.approvedNotes) fact("Notes", [snapshot.approvedNotes], "wide");
    } else fact("Archive", ["No verified product linked"]);
    return [...block(buildName(detail)).children, facts];
  });

  $("d-history").hidden = !history;
  /** @type {any[]} */
  const matching = (history?.builds ?? []).filter((/** @type {any} */ row) =>
    (!buildFilters.values.variant || (row.variant ?? "unknown") === buildFilters.values.variant) &&
    buildFilters.matches([row.version, row.number, row.sha, row.workflow].join(" "), "find"));
  const listed = olderBuildsOf ? matching : matching.slice(0, RECENT_BUILDS);
  $("build-more").hidden = listed.length === matching.length;
  show($("build-list"), [history?.builds.length, listed], () => {
    if (!history) return [];
    const items = listed.map(row => {
      const { a, li } = pickItem({ name: buildName(row), status: row.status, lead: row.status.label,
        sub: row.workflow ?? "Apple build " + row.appleId, trail: row.sha?.slice(0, 7) });
      a.href = row.href;
      return li;
    });
    return items.length ? items : [el("li", history.builds.length ? "No matching builds" : "No builds recorded", "muted small")];
  });
}

/** @param {string} repository @param {any} v @param {string | undefined} error @param {ReturnType<typeof actions.actionsFor>} repoActions */
function renderFacts(repository, v, error, repoActions) {
  const waitingRelease = actions.waiting("release", v, repository);
  const waitingPublic = actions.waiting("public", v, repository);
  const isFresh = fresh(repository);
  show($("d-facts"), [repository, Boolean(v), error, releaseStatus(v), v?.attempt?.run.id ?? v?.runs[0]?.id, v?.patch, v?.next?.patch, v?.head, v?.defaultBranch, v?.public, v?.rebuild, actions.cuttingTag(repository), actions.isSubmitting(repository), isFresh, waitingRelease, waitingPublic], () => {
    if (!v && error) return [];
    const { facts, fact } = factList();
    if (!v) {
      facts.ariaBusy = "true";
      for (const term of ["Release run", "Automatic patch", "Head"]) fact(term, [bone("w2")]);
      return [facts];
    }
    // How the latest release went, or a tag-last version on its way or failed; the badge opens that run.
    const run = v.attempt?.run ?? v.runs[0];
    fact("Release run", [run ? runBadge(repository, run.id, releaseStatus(v)) : "—"]);
    const patch = !v.patch ? "Off" : v.patch.dueAt ? [el("code", v.next.patch), " ", relativeEl(v.patch.dueAt, true)] : `After ${plural(v.patch.afterDays, "day")}, from the first release`;
    fact("Automatic patch", [patch].flat(), v.patch ? "" : "muted");
    if (v.rebuild && v.latest) {
      const parts = /** @type {(Node | string)[]} */ ([el("code", v.rebuild.tag)]);
      const build = v.rebuild.run;
      if (build) parts.push(" ", runBadge(repository, build.id, build.badge));
      if (repoActions.publish) parts.push(" ", actionButton(repoActions.publish));
      fact("TestFlight build", parts);
    }
    if (v.public && v.latest) {
      // GitHub reports submission runs. Only Apple knows whether external testers have access.
      const tag = publicTag(v);
      const submission = promotion(v);
      if (waitingPublic) {
        fact("Submission run", [waitMessage(waitingPublic)], "muted");
      } else {
        if (submission) fact("Submission run", [el("code", tag), " ", runBadge(repository, submission.run.id, submission.run.badge)]);
        if (repoActions.submit) {
          const submitAction = repoActions.submit;
          const submit = button(submitAction.label, null, async () => { await submitAction.run?.(); }, "submit-build");
          submit.disabled = Boolean(submitAction.disabled);
          fact("Public testing", [submit]);
        }
      }
    }
    fact(`Head of ${v.defaultBranch}`, [v.head.url ? externalLink(v.head.url, v.head.sha.slice(0, 7)) : el("code", v.head.sha.slice(0, 7)), ...(v.head.committedAt ? [" · ", relativeEl(v.head.committedAt)] : [])]);
    return [facts];
  });
}

/** @param {string} repository @param {any} v */
function renderCommits(repository, v) {
  const isFresh = fresh(repository);
  const activeCut = actions.cuttingTag(repository);
  show($("d-commits"), [repository, v?.commits, v?.unreleased, v?.compareUrl, v?.latest, v?.head, v?.mode, activeCut, isFresh], () => {
    if (!v) return [...block("Unreleased").children, skeletonList("rows", 3)];
    const rows = el("ol", undefined, "rows");
    // With no release yet there is nothing to compare with, so the head stands for what a first release would hold.
    const commits = v.latest ? v.commits : [{ ...v.head, author: null }];
    rows.append(
      ...commits.map((/** @type {any} */ c) => {
        const li = el("li");
        li.dataset.menuKey = `${repository}:commit:${c.sha}`;
        const aside = el("span");
        aside.append(c.url ? externalLink(c.url, c.sha.slice(0, 7)) : el("code", c.sha.slice(0, 7)), ...(c.committedAt ? [" · ", relativeEl(c.committedAt)] : []));
        // Tag last, a release stays on the commit it was started for, so any unreleased commit can be the one.
        if (v.mode === "dispatch") {
          const release = button(`Release ${c.sha.slice(0, 7)}`, "tag", () => actions.cut({ repository, at: c }), "quiet");
          // Like the main button: nothing is released from a view this visit has not had from the server.
          release.disabled = Boolean(activeCut) || !isFresh;
          aside.append(release);
        }
        const label = el("span", c.message, "label");
        label.title = c.message;
        li.append(label, aside);
        contextMenu(li, () => actions.commitMenu(repository, c));
        return li;
      }),
    );
    const more = v.unreleased - v.commits.length;
    const aside = v.latest && v.unreleased ? externalLink(v.compareUrl, "Compare on GitHub") : undefined;
    const title = v.latest ? (v.unreleased ? `Unreleased · ${v.unreleased}` : "Unreleased") : `Head of ${v.defaultBranch}`;
    return [
      ...block(title, aside).children,
      ...(commits.length ? [rows] : [el("p", v.unreleased ? "Too many commits to list here." : `Nothing since ${v.latest.tag}`, "muted small")]),
      ...(v.latest && more > 0 && commits.length ? [el("p", `and ${plural(more, "older commit")}`, "muted small")] : []),
    ];
  });
}

function renderDetail() {
  const repository = split.selected;
  if (repository !== olderBuildsOf) olderBuildsOf = null;
  $("detail").className = repository ? "detail-pane" : "detail-pane idle";
  $("release").hidden = !repository;
  $("detail-idle").hidden = Boolean(repository);
  $("detail-idle").textContent = repositories.length ? "Choose a repository" : "";
  document.title = repository ? pageTitle(repositoryName(repository), "Releases") : pageTitle("Releases");
  if (!repository) return;
  const v = view();
  const error = read.get(repository)?.error;
  const repoActions = actions.actionsFor(repository);

  $("d-head").dataset.menuKey = repository;
  show($("d-head"), [repository, v?.htmlUrl, v?.defaultBranch, Boolean(v), v?.patch?.afterDays], () => {
    const headButtons = [actionButton(repoActions.github)];
    if (repoActions.patchButton) headButtons.push(actionButton(repoActions.patchButton));
    if (repoActions.remove) headButtons.push(actionButton(repoActions.remove));
    return [...detailHead(repositoryName(repository), `${repositoryOwner(repository)}${v ? ` · ${v.defaultBranch}` : ""}`, checked, ...headButtons).children];
  });
  showChecked(checked, v?.checkedAt, !unanswered && !read.has(repository));

  const heroNode = $("d-hero");
  heroNode.ariaBusy = String(!v && !error);
  show(heroNode, [repository, v?.latest, v?.unreleased, v?.defaultBranch, error], () => {
    if (!v && error) return [el("p", error, "error")];
    if (!v) return hero("Latest release", bone("w1"), [bone("w3")]);
    const since = v.unreleased ? `${plural(v.unreleased, "commit")} on ${v.defaultBranch} since` : `${v.defaultBranch} is released`;
    const sub = !v.latest ? `Nothing has been released from ${v.defaultBranch}` : v.latest.releasedAt ? [relativeEl(v.latest.releasedAt), ` · ${since}`] : since;
    /** @type {Node | string} */
    let version = "None yet";
    if (v.latest) {
      const link = externalLink(v.latest.url, v.latest.tag);
      link.dataset.menuKey = `${repository}:version:${v.latest.tag}`;
      contextMenu(link, () => actions.versionMenu(v.latest));
      version = link;
    }
    return [...hero("Latest release", version, sub, { off: !v.latest }), ...(error ? [el("p", error, "error small")] : [])];
  });

  const waitingRelease = actions.waiting("release", v, repository);
  renderFacts(repository, v, error, repoActions);

  renderBuilds(v);
  renderPreflight(fresh(repository) ? v.build : null);

  const deployment = v?.deployment;
  $("d-deployment").hidden = !deployment;
  const waits = deployment && [actions.waiting("staging", v, repository), actions.waiting("production", v, repository)];
  const deploying = deployment && [actions.isDeploying(repository, "staging"), actions.isDeploying(repository, "production")];
  show($("d-deployment"), [repository, deployment, v?.head.sha, v?.htmlUrl, waits, deploying, fresh(repository)], () => {
    if (!deployment) return [];
    const { facts, fact } = factList();
    const list = el("ul", undefined, "pick-list flush");
    for (const environment of /** @type {Environment[]} */ (["staging", "production"])) {
      const { deployedSha, latestRun, badge: status } = deployment[environment];
      const waiting = actions.waiting(environment, v, repository);
      const parts = /** @type {(Node | string)[]} */ ([deployedSha ? externalLink(`${v.htmlUrl}/commit/${deployedSha}`, deployedSha.slice(0, 7)) : "—"]);
      parts.push(waiting ? el("span", waitMessage(waiting), "muted") : badge(status));
      const action = environment === "staging" ? repoActions.deployStaging : repoActions.promote;
      if (action) {
        if (environment === "staging") {
          parts.push(actionButton(action));
        } else {
          const start = button(action.label, null, async () => { await action.run?.(); });
          start.disabled = Boolean(action.disabled);
          parts.push(start);
        }
      } else if (environment === "production" && deployment.promoteBlocked && !waiting) {
        parts.push(el("span", deployment.promoteBlocked.reason, "muted"));
      }
      fact(environment === "staging" ? "Staging" : "Production", parts);
      if (latestRun) list.append(runItem(latestRun).li);
    }
    return [...block("Deployment").children, facts, ...(list.childElementCount ? [list] : [])];
  });

  renderCommits(repository, v);

  actions.syncForm();

  show($("d-runs"), [repository, v?.runs, v?.latest, v?.attempt, waitingRelease], () => {
    if (!v) return [...block("Runs").children, skeletonList("pick-list flush", 1)];
    // While the tag just cut is awaited, the release before it is not what was asked about. A tag-last version
    // running or failed comes before the latest release.
    const attempt = waitingRelease ? null : v.attempt;
    const tag = waitingRelease ? waitingRelease.tag : (attempt?.tag ?? v.latest?.tag);
    const all = el("a", "All runs");
    all.href = `/runs?${new URLSearchParams({ repository })}`;
    if (!tag) return [...block("Runs", all).children, el("p", "No release runs yet", "muted small")];
    const runs = attempt ? [attempt.run] : waitingRelease ? [] : v.runs;
    const list = el("ul", undefined, "pick-list flush");
    list.append(...runs.map((/** @type {any} */ run) => runItem(run).li));
    const note = waitingRelease ? waitMessage(waitingRelease) : runs.length ? "" : `${tag} started no runs`;
    return [...block(attempt ? attempt.badge.label : `Runs for ${tag}`, all).children, note ? el("p", note, "muted small") : list];
  });
}

function render() {
  renderList();
  renderDetail();
}

/** Whether something in a release view is still on its way. @param {any} v */
function moving(v) {
  if (!v) return false;
  const releasing = v.rebuild?.run?.active || v.runs.some((/** @type {any} */ r) => r.active) || v.attempt?.state === "running";
  return Boolean(releasing || actions.awaitingAny(v) || v.deployment?.promoteBlocked?.ci === "running" || promotion(v)?.run.active || v.deployment?.staging.latestRun?.active || v.deployment?.production.latestRun?.active);
}

/** Drop cached state and abort in-flight reads for repositories no longer listed on the page. */
function pruneRemoved() {
  const listed = new Set(repositories);
  for (const r of [...Object.keys(views), ...loading.keys(), ...read.keys()]) {
    if (listed.has(r)) continue;
    delete views[r];
    loading.get(r)?.abort();
    loading.delete(r);
    read.delete(r);
  }
}

/** Read one repository's release state and show it. @param {string} repository @param {boolean} [asked] As in `readAll`. @param {import("./lib/api.js").FullRead | null} [fullRead] */
async function load(repository, asked, fullRead = null) {
  loading.get(repository)?.abort();
  const controller = new AbortController();
  loading.set(repository, controller);
  const current = () => loading.get(repository) === controller && repositories.includes(repository);
  try {
    const query = new URLSearchParams({ repository });
    const key = selectedBuild(repository);
    if (key) query.set("build", key);
    if (asked) query.set("fresh", "1");
    const result = await api("GET", `/api/releases?${query}`, undefined, { signal: controller.signal, read: fullRead });
    if (!result || !current()) return;
    const detail = result.history?.detail;
    if (detail?.archive && result.history.observer) {
      detail.edition = await readEdition(repository, detail.archive.snapshot, fullRead, controller.signal);
      if (!detail.edition || !current()) return;
    }
    views[repository] = result;
    read.set(repository, { at: Date.now() });
  } catch (err) {
    if (controller.signal.aborted || !current()) return;
    read.set(repository, { at: Date.now(), error: /** @type {Error} */ (err).message });
  } finally {
    if (loading.get(repository) === controller) loading.delete(repository);
  }
  if (filters.values.status || filters.values.patch) renderList();
  else renderRow(repository);
  if (repository === split.selected) renderDetail();
}

/** Read every repository; after a named change or for a poll, only the chosen one and the rows that need it. True while the chosen one's runs can still change, or a new tag's runs are awaited.
 * @param {import("./lib/api.js").Change[]} [changes]
 * @param {boolean} [asked] A person asked for this: have the server read GitHub rather than answer with what it saved.
 * @param {import("./lib/api.js").FullRead | null} [fullRead] */
async function readAll(changes, asked, fullRead = null) {
  const previous = split.selected;
  const poll = changes?.every((c) => c.resource === "poll");
  const skipInitialInventory = inventoryFromFirstView && !changes && !asked;
  inventoryFromFirstView = false;
  // Reusing the embedded inventory means this full read's freshness is bounded by the HTML delivery's revision.
  if (skipInitialInventory && fullRead && first.revision) fullRead.revisions.push(first.revision);
  if ((!changes && !skipInitialInventory) || changes?.some((c) => c.resource === "releases") || (poll && Date.now() - inventoryAt >= ROW_FRESH_MS)) {
    try {
      ({ repositories } = await api("GET", "/api/release-repositories", undefined, { read: fullRead }));
      includeLinked();
      unanswered = false;
    } catch (err) {
      unanswered = true;
      renderDetail();
      throw err;
    }
    inventoryAt = Date.now();
    pruneRemoved();
    if (settle()) actions.resetSelection();
    split.render();
  }
  const due = repositories.filter((r) => {
    // A full read leaves no row out, so what it saw can stand for any of them. The server answers for those with nothing new from what it saved.
    if (!changes || (r === split.selected && r !== previous)) return true;
    // A targeted invalidation supersedes the normal row lifetime, including in list-only mode.
    if (changes.some((c) => c.repository && sameName(c.repository, r))) return true;
    if (!changes.some((c) => !c.repository)) return false;
    return r === split.selected || Boolean(read.get(r)?.error) || Date.now() - (read.get(r)?.at ?? 0) >= ROW_FRESH_MS;
  });
  // What a person asks to have read again is what they are looking at: the chosen repository, else the list.
  const runLoad = (/** @type {string} */ r) => load(r, asked && (!split.selected || r === split.selected), fullRead);
  const prioritized = split.selected && due.includes(split.selected) ? split.selected : null;
  if (prioritized) await runLoad(prioritized);
  const pending = new Set(due.filter((r) => r !== prioritized));
  const takeNext = () => {
    if (split.selected && pending.has(split.selected)) {
      pending.delete(split.selected);
      return split.selected;
    }
    const next = pending.values().next().value;
    if (next !== undefined) pending.delete(next);
    return next;
  };
  await Promise.all(
    Array.from({ length: Math.min(MAX_CONCURRENT_ROWS, pending.size) }, async () => {
      for (let r; (r = takeNext()) !== undefined;) {
        if (repositories.includes(r)) await runLoad(r);
      }
    }),
  );
  if (settle()) {
    actions.resetSelection();
    split.render();
    if (split.selected && !due.includes(split.selected)) await load(split.selected, asked, fullRead);
  }
  // Publish one complete snapshot, including when the last repository was removed.
  keepAnswer(KEPT, Object.fromEntries(repositories.filter((r) => views[r]).map((r) => {
    const { history, build, ...kept } = views[r];
    return [r, kept];
  })));
  return moving(view());
}

// Flag decisions and Apple expiry can occur without a GitHub delivery.
const first = start(following(readAll, () => Boolean(view()?.build || view()?.history?.observer) || [...read.values()].some((r) => r.error)));
function includeLinked() {
  if (first.linked && !repositories.includes(first.linked)) repositories.push(first.linked);
}
repositories = first.repositories;
inventoryAt = Date.now();
inventoryFromFirstView = true;
includeLinked();
for (const [r, embedded] of Object.entries(first.known)) views[r] = newer(views[r], embedded);
settle();
paintKept(split.render, () => {
  views = {};
  keepAnswer(KEPT, {});
});
// Not left to the event stream's first connection, which a proxy can hold up.
void refresh();
for (const b of document.querySelectorAll("#add-repository, [data-add-repository]")) b.addEventListener("click", actions.openAdder);

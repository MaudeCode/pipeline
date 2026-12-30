// @ts-check
// Feature flags, one app at a time: the enrolled repositories, the chosen one's flags with a toggle each, and inside
// that a single flag with its builds and history.
import { api, following, readGroup, refresh, saveRevision, start } from "./lib/api.js";
import { pageTitle, repositoryName, repositoryOwner, when } from "./lib/format.js";
import { askRepository, confirmAction } from "./ui/confirm.js";
import { block, detailHead, factList } from "./ui/detail.js";
import { $, badge, bone, button, copyText, el, segmented, show, showCount, transition } from "./ui/elements.js";
import { listFilters } from "./ui/filters.js";
import { releaseLink } from "./ui/flags.js";
import { pickItem, skeletonList } from "./ui/list.js";
import { contextMenu } from "./ui/menu.js";
import { notify } from "./ui/notify.js";
import { installedRepositories, repositoryActions, repositoryLink } from "./ui/repositories.js";
import { splitPage } from "./ui/split.js";

const path = "/api/feature-flags";
const audiences = { dev: "Dev", internal: "Internal", distribution: "Public" };
const reach = /** @type {Record<string, string>} */ ({
  dev: "Dev builds only", internal: "Dev builds and internal TestFlight", distribution: "Every build, including public TestFlight and the App Store",
});
const actions = /** @type {Record<string, string>} */ ({ ...audiences, hold: "Hold", release_hold: "Release hold", shipped: "Shipped", import: "Import",
});
const variants = /** @type {Record<string, string>} */ ({ dev: "Dev", internalOnly: "Internal", distribution: "Public" });
/** The enrolled repositories, their flags null until read. `stale` says why the last read failed.
 * @typedef {{ repository: string, flags: any[] | null, status?: string, badge?: { label: string, tone: string }, stale?: string }} Enrolled */
let enrolled = /** @type {Enrolled[]} */ ([]);
let loaded = false;
const reads = readGroup();
let reading = "";
/** @type {{key: string, data: any} | undefined} */
let lastDetail;
/** The flag open inside its repository, as `owner/repository/id`. */
let flag = "";
/** Follow the URL, where links that name only a flag are complete too. */
function readFlag() {
  const url = new URL(location.href);
  flag = url.searchParams.get("flag") ?? "";
  if (!flag) return;
  url.searchParams.set("repository", flag.split("/").slice(0, 2).join("/"));
  history.replaceState(history.state, "", url);
}
readFlag();
const filters = listFilters({
  name: "flag", label: "Filter feature flags", mount: $("flag-filter-mount"),
  fields: [
    { key: "state", label: "Ships in", kind: "select", any: "Active flags" },
    { key: "q", label: "Search", kind: "search", placeholder: "Feature" },
  ],
  sync: () => split.syncUrl(),
  onChange(_values, _key, fromHistory) {
    if (fromHistory) return;
    flag = "";
    split.syncUrl();
    settle();
  },
});
const split = splitPage({
  param: "repository", back: "Back to repositories", render,
  params: () => ({ ...filters.params(), ...(flag && { flag }) }),
  changed(_id, fromHistory) {
    if (!fromHistory) flag = "";
    else {
      const left = flag;
      readFlag();
      if (left && !flag) refocus = `[data-flag="${CSS.escape(left)}"] a`;
      settle(false);
    }
  },
  up: () => flag ? { label: "Back to " + repositoryName(split.selected ?? ""), go: closeFlag } : null,
});

/** The repository's flags that pass the filters. @param {Enrolled} e */
function matching({ flags }) {
  const { state } = filters.values;
  return (flags ?? []).filter(f => (state ? f.state === state : !f.retired) && filters.matches([f.id, f.name, f.owner, f.rationale].join(" ")));
}

/** While a filter is on, only repositories with something to show are listed. */
function shown() {
  return enrolled.filter(e => !loaded || e.stale || !Object.keys(filters.params()).length || matching(e).length || (flag && e.repository === split.selected));
}

function settle(redraw = true) {
  split.settle(shown().map(e => e.repository), loaded);
  if (redraw) split.render();
}

function render() {
  const list = shown();
  showCount("flags-count", list.reduce((n, e) => n + matching(e).length, 0));
  const empty = $("flag-empty");
  empty.hidden = !!list.length || !$("flag-error").hidden;
  show(empty, !enrolled.length, () => enrolled.length ? [el("p", "No matching flags")] : [el("p", "No features enrolled"), importButton()]);
  show($("flag-list"), [loaded, list, split.selected, filters.params()], () => list.map(e => {
    const status = e.stale ? { label: "Not up to date", tone: "warn" } : e.badge ?? { label: "Loading", tone: "neutral" };
    const { li, a } = pickItem({ name: repositoryName(e.repository), sub: repositoryOwner(e.repository), status, trail: e.flags ? status.label : "",
      mark: e.stale ? { icon: "triangle-alert", label: e.stale } : undefined, lead: e.flags ? String(matching(e).length) : undefined });
    split.link(a, e.repository);
    // The row leads to all of the repository's flags, also while one is open.
    const url = new URL(a.href);
    url.searchParams.delete("flag");
    a.href = url.href;
    contextMenu(a, () => repositoryMenuGroups(e.repository));
    return li;
  }));
  const chosen = enrolled.find(e => e.repository === split.selected);
  const selected = chosen?.flags?.find(f => f.key === flag);
  document.title = pageTitle(...(selected ? [selected.name] : chosen ? [repositoryName(chosen.repository)] : []), "Feature Flags");
  const detail = $("detail");
  if (selected) return renderFlag(selected);
  reads.cancel();
  reading = "";
  delete detail.dataset.key;
  show(detail, [chosen, chosen && matching(chosen), split.selected, flag], () => chosen ? drawRepository(chosen) : []);
  focusAgain();
}

/** One flag, first as the list has it and then with its builds and history. @param {any} selected */
function renderFlag(selected) {
  const { key } = selected;
  if (reading === key) return;
  reads.cancel();
  reading = key;
  const detail = $("detail");
  const saved = () => (lastDetail && lastDetail.key === key ? lastDetail.data : null);
  /** @param {string} problem */
  const stale = problem => show(detail, [selected, problem, saved()], () => saved() ? draw({ ...selected, stale: problem }, saved()) :
    [head(selected), el("p", problem, "field-error")]);
  if (selected.stale) return stale(selected.stale);
  if (detail.dataset.key !== key) show(detail, [key, "loading"], () => [head(selected), bone("w3")]);
  detail.dataset.key = key;
  void reads.get(path + "?" + new URLSearchParams({ repository: selected.repository, featureId: selected.id })).then(data => {
    if (!data || key !== reading) return;
    if (data.revision !== selected.revision) {
      reading = "";
      void refresh();
      return;
    }
    lastDetail = { key, data };
    show(detail, [selected, data], () => draw({ ...selected, ...data.flag, cleanup: data.cleanup, status: data.status }, data));
    focusAgain();
  }).catch(error => {
    if (key !== reading) return;
    reading = "";
    if (!error.retryable) lastDetail = undefined;
    stale(error.message);
  });
}

/** What to focus in the detail once it is drawn again, so the keyboard stays with what was used. */
let refocus = "";
function focusAgain() {
  const at = refocus && /** @type {HTMLElement | null} */ ($("detail").querySelector(refocus));
  if (!at) return;
  refocus = "";
  at.focus();
}

/** Open a flag over its repository's, one step of history further. @param {string} key */
function openFlag(key) {
  flag = key;
  split.syncUrl(true);
  history.replaceState({ ...history.state, within: true }, "");
  refocus = ".back";
  $("detail").scrollTo(0, 0);
  transition(split.render, "forward");
}

/** Back to the repository's flags: the step of history before, or for a link straight to the flag, in its place. */
function closeFlag() {
  if (history.state?.within) return history.back();
  refocus = `[data-flag="${CSS.escape(flag)}"] a`;
  flag = "";
  split.syncUrl();
  transition(split.render, "back");
}

/** Declarations that no longer match what was imported. @param {{ repository: string, status?: string }} e */
function declarations({ repository, status }) {
  if (!status || status === "current") return [];
  const { fact, facts } = factList();
  fact("Declarations", [status === "missing" ? "Missing from Git" : "Changed in Git", status === "inconsistent" ? button("Import declarations", "refresh-cw", () => importFrom(repository), "quiet") : ""], "held");
  return [facts];
}

/** Context menu groups for an enrolled repository row or detail head. @param {string} repository @returns {import("./ui/menu.js").ActionGroup[]} */
function repositoryMenuGroups(repository) {
  const current = enrolled.find(item => item.repository === repository);
  return [
    [current?.status === "inconsistent" ? { label: "Import declarations", icon: "refresh-cw", run: () => importFrom(repository) } : null],
    [{ label: "Releases", icon: "tag", href: "/releases?" + new URLSearchParams({ repository }) }],
    repositoryActions(repository),
  ];
}

/** Context menu groups for a feature flag row or detail head. @param {string} repository @param {string} id @returns {import("./ui/menu.js").ActionGroup[]} */
function flagMenuGroups(repository, id) {
  const current = enrolled.find(item => item.repository === repository)?.flags?.find(item => item.id === id);
  if (!current) return [];
  return [
    [
      current.hold && !current.retired && !current.stale ? { label: "Release hold", icon: "x", run: () => decide(current, "release_hold") } : null,
      current.status === "inconsistent" ? { label: "Import declarations", icon: "refresh-cw", run: () => importFrom(current.repository) } : null,
    ],
    [
      {
        label: "Copy flag ID",
        icon: "copy",
        run: async () => {
          if (!(await copyText(current.id))) throw new Error("Could not copy flag ID");
          notify(`Copied ${current.id}`);
        },
      },
      { label: "Releases", icon: "tag", href: "/releases?" + new URLSearchParams({ repository: current.repository }) },
    ],
  ];
}

/** A repository's flags, each with where it ships. @param {Enrolled} e */
function drawRepository(e) {
  const { repository, flags, stale } = e;
  const listed = matching(e);
  const list = el("ul", undefined, "rows flag-rows");
  for (const f of listed) {
    const li = el("li");
    li.dataset.flag = f.key;
    const what = el("div", undefined, "what");
    const name = el("a", f.name);
    name.href = "/feature-flags?" + new URLSearchParams({ flag: f.key });
    name.onclick = event => {
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.button) return;
      event.preventDefault();
      openFlag(f.key);
    };
    const { cleanup } = f;
    what.append(name, el("span", f.hold ? "On hold · " + f.hold : cleanup ? ["Cleanup " + cleanup.state, cleanup.ticket?.key].filter(Boolean).join(" · ") : f.rationale, "sub"));
    li.append(what, f.retired || f.stale ? badge(f) : audience(f, f.name + " ships in"));
    contextMenu(li, () => flagMenuGroups(repository, f.id));
    list.append(li);
  }
  return [contextMenu(detailHead(repositoryName(repository), [repositoryLink(repository)], releaseLink(repository)), () => repositoryMenuGroups(repository)),
    ...(stale ? [el("p", stale, "field-error")] : []),
    ...declarations(e),
    listed.length ? list : !flags && !stale ? skeletonList("rows", 4) : stale ? "" : el("p", flags?.length ? "No matching flags" : "No features declared", "muted")];
}

/** @param {any} f */
function head(f) {
  return contextMenu(detailHead(f.name, [repositoryLink(f.repository), " · ", f.id], releaseLink(f.repository)), () => flagMenuGroups(f.repository, f.id));
}

/** Review what the default branch declares, then record exactly that commit. @param {string} repository */
async function importFrom(repository) {
  const { sha, revision, status, changes } = await api("GET", path + "/import?" + new URLSearchParams({ repository }));
  if (status === "current") return notify(repository + " is up to date");
  const named = Object.entries({ added: "Adds", changed: "Changes", retired: "Retires" }).flatMap(([change, term]) => {
    const names = changes.filter((/** @type {any} */ c) => c.change === change).map((/** @type {any} */ c) => c.name).join(", ");
    return names ? [/** @type {[string, string[]]} */ ([term, [names]])] : [];
  });
  if (!await confirmAction({ title: "Import feature flags?", action: "Import", facts: [
    ["Repository", [repository]], ["Commit", [sha.slice(0, 7)]], ...(named.length ? named : [/** @type {[string, string[]]} */ (["Features", ["No changes"]])]),
  ], body: [
    changes.some((/** @type {any} */ c) => c.change === "added") ? "New features start Dev only." : "",
    changes.some((/** @type {any} */ c) => c.change === "retired") ? "A retired ID can never be used again." : "",
    revision ? "" : "Releases of this repository will need a trusted build workflow.",
  ].filter(Boolean).join(" ") || "Existing decisions stay unchanged." })) return;
  await saveRevision(path + "/import", { repository, sha, expectedRevision: revision });
  notify("Flags imported");
  if (split.selected !== repository && enrolled.some(e => e.repository === repository)) split.choose(repository, true);
}

function importButton() {
  return button("Import feature flags", "plus", async () => {
    /** @type {string[]} */
    let installed = [];
    await installedRepositories(listed => { installed = listed; });
    if (!installed.length) throw new Error("No repositories to choose from");
    const repository = await askRepository({ title: "Import feature flags", action: "Review", repositories: installed });
    if (repository) await importFrom(repository);
  }, "primary");
}

/** @param {any} f @param {string} action */
const decide = (f, action) => saveRevision(path + "/decision", { repository: f.repository, featureId: f.id, action, expectedRevision: f.revision });

/** Where a feature ships: one toggle with three states, saved as it is touched. @param {any} f @param {string} [label] one of several on screen needs its own */
function audience(f, label = "Ships in") {
  const { node, set } = segmented(label, audiences, async action => {
    set(action, true);
    refocus = `[role=radiogroup][aria-label="${CSS.escape(label)}"] :checked`;
    try {
      await decide(f, action);
    } catch (error) {
      refocus = "";
      reset();
      notify(/** @type {Error} */ (error).message, true);
    }
  });
  const order = Object.keys(audiences);
  // Only what the default branch declares now can be added to more builds.
  const reset = () => set(f.availability, value => f.status !== "current" && order.indexOf(value) > order.indexOf(f.availability));
  reset();
  return node;
}

/** @param {any} f @param {any} data */
function draw(f, data) {
  const { fact, facts } = factList();
  if (f.stale) fact("Last known", [el("span", f.stale, "field-error")]);
  if (f.hold) fact("On hold", [f.hold, button("Release hold", "x", () => decide(f, "release_hold"), "quiet")], "held");
  const cleanup = f.cleanup;
  if (cleanup) {
    const link = el("a", cleanup.ticket?.key);
    if (cleanup.ticket && /^https?:\/\//.test(cleanup.ticket.url)) link.href = cleanup.ticket.url;
    fact("Cleanup", [cleanup.state, link, cleanup.problem ?? ""]);
  }
  const builds = factList();
  for (const b of data.included) builds.fact(variants[b.variant] ?? b.variant, [releaseLink(f.repository, b), when(b.verifiedAt)]);
  const history = factList();
  for (const a of data.activity) history.fact(actions[a.action] ?? a.action, [when(a.at), el("span", [a.actor, a.reason].filter(Boolean).join(" · "), "sub")]);
  return [head(f), el("p", f.rationale, "flag-rationale"),
    f.retired || f.stale ? badge(f) : block("Ships in", undefined, audience(f), el("p", reach[f.availability], "field-hint")),
    ...(facts.childElementCount ? [facts] : []), ...declarations(f),
    ...(data.included.length ? [block("Builds", undefined, builds.facts)] : []),
    block("History", undefined, history.facts)];
}

/** @param {import("./lib/api.js").Change[]} [_changes] @param {boolean} [_fresh] @param {import("./lib/api.js").FullRead | null} [read] */
async function load(_changes, _fresh, read = null) {
  const { repositories } = await api("GET", path + "/repositories", undefined, { read }).catch(error => {
    enrolled = error.retryable ? enrolled.map(e => ({ ...e, stale: error.message, flags: e.flags?.map(f => ({ ...f, stale: error.message })) ?? null })) : [];
    if (!error.retryable) lastDetail = undefined;
    reading = "";
    $("flag-error").hidden = false;
    $("flag-error").textContent = error.message;
    split.render();
    throw error;
  });
  enrolled = await Promise.all(repositories.map(async (/** @type {string} */ repository) => {
    try {
      const { flags, revision, status, badge } = await api("GET", path + "?" + new URLSearchParams({ repository }), undefined, { read });
      return { repository, status, badge, flags: flags.map((/** @type {any} */ f) => ({ ...f, repository, key: repository + "/" + f.id, revision, status })) };
    } catch (error) {
      const { message: stale, retryable } = /** @type {any} */ (error);
      const last = retryable ? enrolled.find(e => e.repository === repository) : undefined;
      return { repository, status: last?.status, stale, flags: last?.flags?.map(f => ({ ...f, stale })) ?? null };
    }
  }));
  const saved = lastDetail;
  if (saved && !enrolled.some(e => e.flags?.some(f => f.key === saved.key && f.revision === saved.data.revision))) lastDetail = undefined;
  $("flag-error").hidden = true;
  loaded = true;
  reading = ""; // A new receipt can arrive without advancing the flag revision.
  // A flag that is gone gives way to its repository's others.
  const chosen = enrolled.find(e => e.repository === split.selected);
  if (!chosen || !chosen.stale && !chosen.flags?.some(f => f.key === flag)) flag = "";
  settle();
  split.syncUrl();
  return false;
}

const importer = importButton();
importer.dataset.railTool = "add";
$("flag-import-mount").append(importer);
const first = start(following(load, () => true));
enrolled = first.repositories.map((/** @type {string} */ repository) => ({ repository, flags: null }));
filters.setOptions("state", Object.entries(first.states).map(([value, state]) => ({ value, label: /** @type {any} */ (state).label })));
settle();
void refresh();

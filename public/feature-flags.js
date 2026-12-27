// @ts-check
import { api, following, readGroup, refresh, saveRevision, start } from "./lib/api.js";
import { pageTitle, sameName, when } from "./lib/format.js";
import { askRepository, confirmAction } from "./ui/confirm.js";
import { block, detailHead, factList } from "./ui/detail.js";
import { $, badge, bone, button, el, segmented, show, showCount } from "./ui/elements.js";
import { listFilters } from "./ui/filters.js";
import { releaseLink } from "./ui/flags.js";
import { pickItem, skeletonItems } from "./ui/list.js";
import { notify } from "./ui/notify.js";
import { installedRepositories, repositoryChoices, repositoryLink } from "./ui/repositories.js";
import { splitPage } from "./ui/split.js";

const path = "/api/feature-flags";
const audiences = { dev: "Dev", internal: "Internal", distribution: "Public" };
const reach = /** @type {Record<string, string>} */ ({
  dev: "Dev builds only", internal: "Dev builds and internal TestFlight", distribution: "Every build, including public TestFlight and the App Store",
});
const actions = /** @type {Record<string, string>} */ ({ ...audiences, hold: "Hold", release_hold: "Release hold", shipped: "Shipped", import: "Import",
});
const variants = /** @type {Record<string, string>} */ ({ dev: "Dev", internalOnly: "Internal", distribution: "Public" });
/** @type {any[]} */
let rows = [];
let loaded = false;
const reads = readGroup();
let reading = "";
/** @type {{key: string, data: any} | undefined} */
let lastDetail;
/** @type {Map<string, string>} */
let unavailable = new Map();
const filters = listFilters({
  name: "flag", label: "Filter feature flags", mount: $("flag-filter-mount"),
  fields: [
    { key: "repository", label: "Repository", kind: "select", any: "All repositories" },
    { key: "state", label: "Ships in", kind: "select", any: "Active flags" },
    { key: "q", label: "Search", kind: "search", placeholder: "Feature or repository" },
  ],
  sync: () => split.syncUrl(),
  onChange(_values, _key, fromHistory) {
    if (!fromHistory) settle();
  },
});
const split = splitPage({
  param: "flag", back: "Back to flags", render, params: () => filters.params(),
  changed(_id, fromHistory) {
    // The filters restore first. Wait for the destination selection before choosing a fallback.
    if (fromHistory) settle(false);
  },
});

function shown() {
  const { repository, state } = filters.values;
  return rows.filter(f => (state ? f.state === state : !f.retired) && (!repository || sameName(repository, f.repository)) &&
    filters.matches([f.key, f.name, f.owner, f.rationale].join(" ")));
}

function selectionError() {
  return unavailable.get(split.selected?.split("/").slice(0, 2).join("/") ?? "");
}

function settle(redraw = true) {
  split.settle(shown().map(f => f.key), loaded && !selectionError());
  if (redraw) split.render();
}

function render() {
  const list = shown();
  showCount("flags-count", list.length);
  const empty = $("flag-empty");
  empty.hidden = !loaded || !!list.length || !$("flag-error").hidden;
  show(empty, !rows.length, () => rows.length ? [el("p", "No matching flags")] : [el("p", "No features enrolled"), importButton()]);
  show($("flag-list"), [loaded, list, split.selected, filters.params()], () => !loaded ? skeletonItems(4) : list.map(f => {
    const { li, a } = pickItem({ name: f.name, sub: f.repository, status: f,
      mark: f.stale ? { icon: "triangle-alert", label: f.stale } : undefined,
      lead: f.label });
    split.link(a, f.key);
    return li;
  }));
  const selected = rows.find(f => f.key === split.selected);
  document.title = selected ? pageTitle(selected.name, "Feature Flags") : pageTitle("Feature Flags");
  const key = selected?.key ?? "";
  if (key && reading === key) return;
  reads.cancel();
  reading = key;
  const detail = $("detail");
  if (!selected) {
    delete detail.dataset.key;
    const problem = selectionError() ?? ($("flag-error").hidden ? null : $("flag-error").textContent);
    show(detail, [split.selected, problem], () => split.selected ?
      [detailHead("Feature Flags", problem ?? [bone("w3")])] : []);
    return;
  }
  if (selected.stale) {
    const saved = lastDetail && lastDetail.key === key ? lastDetail.data : null;
    show(detail, [selected, saved], () => saved ? draw(selected, saved) :
      [head(selected), el("p", selected.stale, "field-error")]);
    return;
  }
  if (detail.dataset.key !== selected.key) show(detail, [key, "loading"], () => [head(selected), bone("w3")]);
  detail.dataset.key = selected.key;
  void reads.get(path + "?" + new URLSearchParams({ repository: selected.repository, featureId: selected.id })).then(data => {
    if (!data || key !== reading) return;
    if (data.revision !== selected.revision) {
      reading = "";
      void refresh();
      return;
    }
    lastDetail = { key, data };
    show(detail, [selected, data], () => draw({ ...selected, ...data.flag, cleanup: data.cleanup, status: data.status }, data));
    if (refocus) /** @type {HTMLElement | null} */ (detail.querySelector(".segmented :checked"))?.focus();
    refocus = false;
  }).catch(error => {
    if (key !== reading) return;
    reading = "";
    if (!error.retryable) lastDetail = undefined;
    const saved = lastDetail && lastDetail.key === key ? lastDetail.data : null;
    show(detail, [key, error.message, saved], () => saved ? draw({ ...selected, stale: error.message }, saved) :
      [head(selected), el("p", error.message, "field-error")]);
  });
}

/** @param {any} f */
function head(f) {
  return detailHead(f.name, [repositoryLink(f.repository), " · ", f.id], releaseLink(f.repository));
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

/** True while the choice just saved is redrawn, so the keyboard stays on it. */
let refocus = false;

/** @param {any} f @param {string} action */
const decide = (f, action) => saveRevision(path + "/decision", { repository: f.repository, featureId: f.id, action, expectedRevision: f.revision });

/** Where a feature ships: one toggle with three states, saved as it is touched. @param {any} f */
function audience(f) {
  const { node, set } = segmented("Ships in", audiences, async action => {
    set(action, true);
    refocus = true;
    try {
      await decide(f, action);
    } catch (error) {
      refocus = false;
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
  if (f.status !== "current") fact("Declarations", [f.status, f.status === "inconsistent" ? button("Import declarations", "refresh-cw", () => importFrom(f.repository), "quiet") : ""]);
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
    ...(facts.childElementCount ? [facts] : []),
    ...(data.included.length ? [block("Builds", undefined, builds.facts)] : []),
    block("History", undefined, history.facts)];
}

async function load() {
  const { repositories } = await api("GET", path + "/repositories").catch(error => {
    if (!error.retryable) {
      rows = [];
      lastDetail = undefined;
    }
    unavailable = new Map(rows.map(f => [f.repository, error.message]));
    rows = rows.map(f => ({ ...f, stale: error.message }));
    reading = "";
    loaded = true;
    $("flag-counts").hidden = true;
    $("flag-error").hidden = false;
    $("flag-error").textContent = error.message;
    split.render();
    throw error;
  });
  filters.setOptions("repository", repositoryChoices(repositories));
  const failures = /** @type {string[]} */ ([]);
  const transient = new Map();
  rows = (await Promise.all(repositories.map(async (/** @type {string} */ repository) => {
    try {
      const data = await api("GET", path + "?" + new URLSearchParams({ repository }));
      return data.flags.map((/** @type {any} */ f) => ({ ...f, repository, key: repository + "/" + f.id, revision: data.revision, status: data.status }));
    } catch (error) {
      const { message, retryable } = /** @type {any} */ (error);
      failures.push(repository + " · " + message);
      if (!retryable) return [];
      transient.set(repository, message);
      return rows.filter(f => f.repository === repository).map(f => ({ ...f, stale: message }));
    }
  }))).flat();
  unavailable = transient;
  const saved = lastDetail;
  if (saved && !rows.some(f => f.key === saved.key && f.revision === saved.data.revision)) lastDetail = undefined;
  $("flag-error").hidden = !failures.length;
  $("flag-error").textContent = failures.join(" · ");
  const unreleased = rows.filter(f => !f.retired && f.availability !== "distribution").length;
  const cleanup = rows.filter(f => !f.retired && (f.cleanup ? ["pending", "failed", "outstanding"].includes(f.cleanup.state) : f.shipped && f.availability === "distribution")).length;
  $("flag-counts").hidden = !!failures.length;
  $("flag-counts").textContent = [unreleased + " not public", cleanup && cleanup + " for cleanup"].filter(Boolean).join(" · ");
  loaded = true;
  reading = ""; // A new receipt can arrive without advancing the flag revision.
  const selected = rows.find(f => f.key === split.selected);
  if (selected?.retired && !filters.values.state) filters.set("state", "retired");
  settle();
  return false;
}

const importer = importButton();
importer.dataset.railTool = "add";
$("flag-import-mount").append(importer);
const first = start(following(load, () => true));
filters.setOptions("repository", repositoryChoices(first.repositories));
filters.setOptions("state", Object.entries(first.states).map(([value, state]) => ({ value, label: /** @type {any} */ (state).label })));
split.render();
void refresh();

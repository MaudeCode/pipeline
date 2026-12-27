// @ts-check
import { api, following, readGroup, refresh, saveRevision, start } from "./lib/api.js";
import { pageTitle, plural, sameName, when } from "./lib/format.js";
import { askFor, confirmAction } from "./ui/confirm.js";
import { block, detailHead, factList } from "./ui/detail.js";
import { $, badge, bone, button, el, show, showCount } from "./ui/elements.js";
import { listFilters } from "./ui/filters.js";
import { releaseLink } from "./ui/flags.js";
import { pickItem, skeletonItems } from "./ui/list.js";
import { notify } from "./ui/notify.js";
import { installedRepositories, repositoryChoices, repositoryLink } from "./ui/repositories.js";
import { splitPage } from "./ui/split.js";

const path = "/api/feature-flags";
const availability = /** @type {Record<string, string>} */ ({ dev: "Dev only", internal: "Internal only", distribution: "Distribution" });
const actions = /** @type {Record<string, string>} */ ({ ...availability, hold: "Place hold", release_hold: "Release hold", shipped: "Record shipment", import: "Import" });
const effects = /** @type {Record<string, string>} */ ({
  dev: "Future Dev builds only", internal: "Future Dev and verified internal-only builds",
  distribution: "All future builds, including public beta and App Store", shipped: "Owner report only. Build availability stays the same",
});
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
    { key: "availability", label: "Availability", kind: "select", options: Object.entries(availability).map(([value, label]) => ({ value, label })) },
    { key: "state", label: "State", kind: "select", any: "Active flags" },
    { key: "q", label: "Search", kind: "search", placeholder: "Feature, owner or ticket" },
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
  const { repository, state, availability } = filters.values;
  return rows.filter(f => (state ? f.state === state : !f.retired) && (!repository || sameName(repository, f.repository)) &&
    (!availability || availability === f.availability) && filters.matches([f.key, f.name, f.owner, f.activationTicket, f.rationale, ...f.prerequisites].join(" ")));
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
      lead: f.retired ? f.label : availability[f.availability], trail: f.retired ? "" : f.label });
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

/** @param {string} title */
async function askReason(title) {
  const reason = await askFor({ title, label: "Reason", action: "Review" });
  if (reason && reason.length > 2000) throw new Error("Use a reason of up to 2,000 characters.");
  return reason;
}

/** Review what the default branch declares, then record exactly that commit. @param {string} repository */
async function importFrom(repository) {
  const { sha, revision, status, changes } = await api("GET", path + "/import?" + new URLSearchParams({ repository }));
  if (status === "current") return notify(repository + " is up to date");
  const reason = await askReason("Import · " + repository);
  if (!reason) return;
  const named = Object.entries({ added: "Adds", changed: "Changes", retired: "Retires" }).flatMap(([change, term]) => {
    const names = changes.filter((/** @type {any} */ c) => c.change === change).map((/** @type {any} */ c) => c.name).join(", ");
    return names ? [/** @type {[string, string[]]} */ ([term, [names]])] : [];
  });
  if (!await confirmAction({ title: "Import feature flags?", action: "Import", facts: [
    ["Repository", [repository]], ["Commit", [sha.slice(0, 7)]], ...(named.length ? named : [/** @type {[string, string[]]} */ (["Features", ["No changes"]])]), ["Reason", [reason]],
  ], body: [
    changes.some((/** @type {any} */ c) => c.change === "added") ? "New features start Dev only." : "",
    changes.some((/** @type {any} */ c) => c.change === "retired") ? "A retired ID can never be used again." : "",
    revision ? "" : "Releases of this repository will need a trusted build workflow.",
  ].filter(Boolean).join(" ") || "Existing decisions stay unchanged." })) return;
  await saveRevision(path + "/import", { repository, sha, reason, expectedRevision: revision });
  notify("Flags imported");
}

function importButton() {
  return button("Import feature flags", "plus", async () => {
    /** @type {string[]} */
    let installed = [];
    await installedRepositories(listed => { installed = listed; });
    if (!installed.length) throw new Error("No repositories to choose from");
    const repository = await askFor({ title: "Import feature flags", label: "Repository", action: "Review", choices: repositoryChoices(installed) });
    if (repository) await importFrom(repository);
  }, "primary");
}

/** @param {any} f @param {string} action */
async function decide(f, action) {
  const reason = await askReason(actions[action] + " · " + f.name);
  if (!reason) return;
  if (!await confirmAction({ title: actions[action] + "?", action: "Confirm", facts: [
    ["Feature", [f.key]], ["Revision", [String(f.revision)]], ["Reason", [reason]],
  ], body: (effects[action] ?? effects.dev) + ". Existing builds stay unchanged. No commit or build will start." })) return;
  await saveRevision(path + "/decision", { repository: f.repository, featureId: f.id, action, reason, expectedRevision: f.revision });
  notify("Decision saved");
}

/** @param {any} f */
function controls(f) {
  const tools = el("div", undefined, "flag-tools");
  if (f.hold) {
    tools.append(button("Release hold", "play", () => decide(f, "release_hold")), el("span", "Dev only until a separate approval", "muted small"));
    return tools;
  }
  const select = el("select");
  select.setAttribute("aria-label", "Availability");
  for (const [value, label] of Object.entries(availability)) {
    const option = new Option(label, value);
    const widening = value === "distribution" || (value === "internal" && f.availability === "dev");
    option.disabled = value !== f.availability && widening && (!f.readiness.ready || f.status !== "current");
    select.add(option);
  }
  select.value = f.availability;
  const effect = el("p", effects[select.value], "muted small");
  select.onchange = () => { effect.textContent = effects[select.value] ?? ""; };
  tools.append(select, button("Save decision", "save", () => decide(f, select.value), "primary"),
    button("Place hold", "pause", () => decide(f, "hold")));
  if (!f.shipped && f.availability === "distribution") tools.append(button("Record shipment", "rocket", () => decide(f, "shipped")));
  tools.append(effect);
  return tools;
}

/** @param {any} f @param {any} data */
function draw(f, data) {
  const { fact, facts } = factList();
  if (f.stale) fact("Last known", [el("span", f.stale, "field-error")]);
  fact("State", [badge(f), f.retired ? "" : availability[f.availability] ?? f.availability]);
  if (f.hold) fact("Owner hold", [f.hold]);
  if (f.status !== "current") fact("Declarations", [f.status, f.status === "inconsistent" ? button("Import declarations", "refresh-cw", () => importFrom(f.repository), "quiet") : ""]);
  fact("Owner", [f.owner]);
  fact("Activation", [f.activationTicket]);
  if (f.readiness) {
    const { outstanding, unknown, ready } = f.readiness;
    if (ready) fact("Prerequisites", ["Complete"]);
    if (outstanding.length) fact("Waiting for", [outstanding.join(", ")]);
    if (unknown.length) fact("Unverified", [unknown.join(", ")]);
  }
  const cleanup = f.cleanup;
  if (cleanup) {
    const link = el("a", cleanup.ticket?.key);
    if (cleanup.ticket && /^https?:\/\//.test(cleanup.ticket.url)) link.href = cleanup.ticket.url;
    fact("Cleanup", [cleanup.state, link, cleanup.problem ?? ""]);
  }
  fact("First seen", [when(data.activity.at(-1)?.at)]);
  fact("Last activity", [when(data.activity[0]?.at)]);
  const builds = factList();
  for (const b of data.included) builds.fact(b.variant === "internalOnly" ? "Internal only" : availability[b.variant] ?? b.variant, [releaseLink(f.repository, b), when(b.verifiedAt)]);
  const audit = factList();
  for (const a of data.activity) audit.fact("#" + (a.expectedRevision + 1), [actions[a.action] + " · " + a.reason,
    el("span", `${a.actor} · ${when(a.at)}`, "sub")]);
  return [head(f), el("p", f.rationale, "flag-rationale"), facts,
    ...(f.retired || f.stale ? [] : [block("Future builds", undefined, controls(f))]),
    block("Verified inclusion", undefined, data.included.length ? builds.facts : el("p", "No verified builds", "muted small")),
    block("Audit trail", undefined, audit.facts)];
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
  const decisions = rows.filter(f => f.decisionRequired && f.status === "current").length;
  const cleanup = rows.filter(f => !f.retired && (f.cleanup ? ["pending", "failed", "outstanding"].includes(f.cleanup.state) : f.shipped && f.availability === "distribution")).length;
  $("flag-counts").hidden = !!failures.length;
  $("flag-counts").textContent = plural(decisions, "decision") + " · " + cleanup + " for cleanup";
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

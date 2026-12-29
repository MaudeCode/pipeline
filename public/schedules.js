// @ts-check
import { confirmAction } from "./ui/confirm.js";
import { repositoryChoices, repositoryLink } from "./ui/repositories.js";
import { listFilters } from "./ui/filters.js";
import { splitPage } from "./ui/split.js";
import { updateRows, pickItem, skeletonItems } from "./ui/list.js";
import { api, readGroup, refresh, start } from "./lib/api.js";
import { describeCron, formatZoned, pageTitle, sameName, when } from "./lib/format.js";
import { block, detailHead, factList, hero } from "./ui/detail.js";
import { $, badge, button, el, relativeEl, show, showCount, untilEl } from "./ui/elements.js";
import { notify } from "./ui/notify.js";
import { scheduleEditor } from "./ui/schedule-editor.js";
import { dispatchItem } from "./ui/timeline.js";

/** @type {any[]} */
let schedules = [];

const detailReads = readGroup();

const filters = listFilters({
  name: "schedule",
  label: "Filter schedules",
  mount: $("schedule-filter-mount"),
  fields: [
    { key: "repository", label: "Repository", kind: "select", any: "All repositories" },
    {
      key: "state",
      label: "State",
      kind: "select",
      any: "Any state",
      options: [
        { value: "active", label: "Active" },
        { value: "paused", label: "Paused" },
        { value: "attention", label: "Last dispatch needs attention" },
      ],
    },
    { key: "q", label: "Search", kind: "search", placeholder: "Name or workflow" },
  ],
  sync: () => split.syncUrl(),
  onChange: () => renderSchedules(),
});
const split = splitPage({ param: "schedule", back: "Back to schedules", render: renderPanes, params: () => filters.params() });
const editor = scheduleEditor({ onSaved: (schedule) => split.choose(schedule.id) });
/** The schedule shown in the detail pane. */
const chosen = () => schedules.find((s) => String(s.id) === split.selected);
/** Refresh only the mounted schedule. Full refreshes also recheck its upcoming times after suspension.
 * @type {((full: boolean, read?: import("./lib/api.js").FullRead | null) => void) | undefined} */
let reloadDetail;
/** Full-refresh handle active synchronously while `renderSchedules()` mounts a detail pane.
 * @type {import("./lib/api.js").FullRead | null} */
let detailFullRead = null;
/** Includes the first reads if rendering the list replaces the mounted detail.
 * @type {Promise<void[]> | undefined} */
let detailReady;

/** @param {any} s */
function scheduleActions(s) {
  return [
    button("Run now", "zap", async () => {
      const { occurrence } = await api("POST", `/api/schedules/${s.id}/trigger`);
      notify(`${s.name}: ${occurrence.summary.label}`, occurrence.summary.tone === "error");
      await refresh();
    }, "quiet"),
    button(s.enabled ? "Pause" : "Resume", s.enabled ? "pause" : "play", async () => {
      await api("POST", `/api/schedules/${s.id}/${s.enabled ? "pause" : "resume"}`);
      await refresh();
    }, "quiet"),
    button("Edit", "pencil", async () => editor.open(s), "quiet"),
    button(
      "Delete",
      "trash-2",
      async () => {
        if (!(await confirmAction({ title: `Delete ${s.name}?`, body: "The schedule and its dispatch history are removed. Runs it started stay on GitHub.", action: "Delete", danger: true }))) return;
        await api("DELETE", `/api/schedules/${s.id}`);
        notify(`Deleted ${s.name}`);
        split.choose(null);
        await refresh();
      },
      "quiet danger",
    ),
  ];
}

/** Schedules by next run, soonest first; paused ones last. */
const byNextRun = (/** @type {any} */ a, /** @type {any} */ b) => Number(!a.nextRunAt) - Number(!b.nextRunAt) || (a.nextRunAt ?? "").localeCompare(b.nextRunAt ?? "") || a.name.localeCompare(b.name);
const sorted = () => [...schedules].sort(byNextRun);

/** What the State filter's choices mean for a schedule. @type {Record<string, (s: any) => boolean>} */
const STATES = {
  active: (s) => s.enabled,
  paused: (s) => !s.enabled,
  attention: (s) => s.lastOccurrence?.outcome === "attention",
};

/** The schedules in the chosen repository and state whose name, repository or workflow contains the search text. */
function filtered() {
  const { repository, state } = filters.values;
  return sorted().filter((s) => (!repository || sameName(s.repository, repository)) && (!state || STATES[state]?.(s)) && filters.matches(`${s.name} ${s.repository} ${s.workflow}`));
}

function renderList() {
  $("schedules-empty").hidden = schedules.length > 0;
  showCount("schedules-count", schedules.length);
  const shown = filtered();
  $("schedule-none").hidden = !schedules.length || shown.length > 0;
  const params = filters.params();
  updateRows($("schedule-list"), shown, (s) => [s.name, s.repository, s.cron, s.state, s.enabled, s.nextRunAt, s.lastOccurrence?.summary, split.selected === String(s.id), params], (s) => {
    const last = s.lastOccurrence;
    const { li, a } = pickItem({
      status: last ? { label: `Last dispatch: ${last.summary.label}`, tone: last.summary.tone } : s.state,
      name: s.name,
      sub: `${s.repository} · ${describeCron(s.cron) ?? s.cron}`,
      lead: s.enabled && s.nextRunAt ? untilEl(s.nextRunAt) : "Paused",
      off: !s.enabled,
      title: [last ? `Last dispatch: ${last.summary.label}` : s.state.label, s.enabled && s.nextRunAt ? `Next run ${when(s.nextRunAt)}` : ""].filter(Boolean).join(" · "),
    });
    split.link(a, s.id);
    return li;
  });
}

function renderPanes() {
  renderList();
  renderDetail();
}

function renderDetail() {
  const pane = $("detail");
  const s = chosen();
  document.title = s ? pageTitle(s.name) : pageTitle();
  pane.className = s ? "detail-pane" : "detail-pane idle";
  // Attempts update the timeline independently. A local filter that retains the choice changes neither.
  const { lastOccurrence, ...fields } = s ?? {};
  show(pane, s ? fields : [null, Boolean(schedules.length)], () => {
    detailReads.cancel();
    reloadDetail = undefined;
    detailReady = undefined;
    return s ? buildDetail(s, detailFullRead) : [el("p", schedules.length ? "Choose a schedule" : "")];
  });
}

/** @param {any} s @param {import("./lib/api.js").FullRead | null} [initialRead] */
function buildDetail(s, initialRead = null) {
  const head = detailHead(s.name, `${s.repository} · ${s.workflow} @ ${s.ref}`, ...scheduleActions(s));
  const heroEl = el("div", undefined, "hero");
  heroEl.append(
    ...(s.enabled && s.nextRunAt
      ? hero("Next run", relativeEl(s.nextRunAt, true), `${s.nextRunLocal} · ${when(s.nextRunAt)} local`)
      : hero("Next run", "Paused", "Resume to schedule the next run.", { off: true })),
  );

  const { facts, fact } = factList();
  const phrase = describeCron(s.cron);
  const cronSub = el("span", undefined, "sub");
  cronSub.append(el("code", s.cron));
  fact("Runs", phrase ? [phrase, cronSub] : [el("code", s.cron)]);
  fact("Time zone", [s.timezone]);
  fact("Repository", [repositoryLink(s.repository)]);
  fact("State", [badge(s.state)]);
  if (s.createdByToken) {
    if (s.createdByToken.revoked) {
      fact("Created by", [`Token ${s.createdByToken.name} (revoked)`]);
    } else {
      const tokenLink = el("a", s.createdByToken.name);
      tokenLink.href = `/tokens?${new URLSearchParams({ token: String(s.createdByToken.id) })}`;
      fact("Created by", ["Token ", tokenLink]);
    }
  }
  if (Object.keys(s.inputs ?? {}).length) fact("Inputs", [el("pre", JSON.stringify(s.inputs, null, 2))], "wide");

  const upcoming = block("Upcoming");
  const upcomingList = el("ol", undefined, "rows");
  upcomingList.ariaBusy = "true";
  upcomingList.append(...skeletonItems(3));
  upcoming.append(upcomingList);

  const all = el("a", "All history");
  all.href = `/history?schedule=${s.id}`;
  const recent = block("Recent dispatches", all);
  const timeline = el("ol", undefined, "timeline compact");
  timeline.ariaBusy = "true";
  timeline.append(...skeletonItems(3));
  const empty = el("p", "No dispatches yet", "muted small");
  empty.hidden = true;
  recent.append(timeline, empty);

  let previewRead = 0;
  let historyRead = 0;
  let validUntil = 0;
  /** @param {import("./lib/api.js").FullRead | null} [fullRead] */
  async function preview(fullRead = null) {
    const version = ++previewRead;
    validUntil = Infinity;
    try {
      const result = await detailReads.get(`/api/cron-preview?${new URLSearchParams({ cron: s.cron, timezone: s.timezone })}`, fullRead);
      if (!result) return;
      const { next } = result;
      if (version !== previewRead || reloadDetail !== reload) return;
      validUntil = next.length ? Date.parse(next[0]) : Infinity;
      upcomingList.ariaBusy = "false";
      show(upcomingList, next, () => next.map((/** @type {string} */ t) => {
        const li = el("li");
        li.append(el("span", formatZoned(t, s.timezone)), relativeEl(t, true));
        return li;
      }));
    } catch (err) {
      if (version !== previewRead || reloadDetail !== reload) return;
      validUntil = 0;
      upcomingList.ariaBusy = "false";
      show(upcomingList, String(err), () => [el("li", /** @type {Error} */ (err).message, "error")]);
    }
  }

  /** @param {import("./lib/api.js").FullRead | null} [fullRead] */
  async function history(fullRead = null) {
    const version = ++historyRead;
    try {
      const result = await detailReads.get(`/api/occurrences?scheduleId=${s.id}&limit=8`, fullRead);
      if (!result) return;
      const { occurrences } = result;
      if (version !== historyRead || reloadDetail !== reload) return;
      empty.hidden = occurrences.length > 0;
      timeline.ariaBusy = "false";
      show(timeline, occurrences, () => occurrences.map((/** @type {any} */ o) => dispatchItem(o, { compact: true })));
    } catch (err) {
      if (version !== historyRead || reloadDetail !== reload) return;
      empty.hidden = true;
      timeline.ariaBusy = "false";
      show(timeline, String(err), () => [el("li", /** @type {Error} */ (err).message, "error")]);
    }
  }

  function reload(/** @type {boolean} */ full, /** @type {import("./lib/api.js").FullRead | null} */ fullRead = null) {
    const reads = [history(fullRead)];
    if (s.enabled && (full || Date.now() >= validUntil)) reads.push(preview(fullRead));
    detailReady = Promise.all(reads);
  }
  reloadDetail = reload;
  reload(true, initialRead);
  return [head, heroEl, recent, ...(s.enabled ? [upcoming] : []), block("Details", undefined, facts)];
}

function renderSchedules() {
  filters.setOptions("repository", repositoryChoices([...new Set(schedules.map((s) => s.repository))]));
  // A schedule deleted elsewhere, or filtered out, falls back to the list; beside the list the soonest shown is chosen.
  split.settle(filtered().map((s) => s.id));
  split.render();
}

/** @param {import("./lib/api.js").Change[]} [changes] @param {boolean} [_fresh] @param {import("./lib/api.js").FullRead | null} [read] */
async function load(changes, _fresh, read = null) {
  ({ schedules } = await api("GET", "/api/schedules", undefined, { read }));
  const previous = reloadDetail;
  detailFullRead = read;
  try {
    renderSchedules();
  } finally {
    detailFullRead = null;
  }
  if (reloadDetail && previous === reloadDetail) {
    if (!changes) reloadDetail(true, read);
    else if (changes.some((c) => c.resource === "attempts" && (!c.id || c.id === chosen()?.id))) reloadDetail(false);
  }
}

function init() {
  schedules = start(load, undefined, () => detailReady).schedules;
  renderSchedules();
  for (const b of document.querySelectorAll("#new-schedule, [data-new-schedule]")) b.addEventListener("click", () => editor.open());
  void editor.loadOptions().catch((err) => notify(err.message, true));
}

init();

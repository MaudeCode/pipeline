// @ts-check
// Workflow runs of one repository, and the chosen run's jobs, steps and logs, read from GitHub through /api.
import { installedRepositories, repositoryChoices, repositoryLink } from "./ui/repositories.js";
import { showChecked } from "./ui/checked.js";
import { listFilters } from "./ui/filters.js";
import { readGroup, following, keepAnswer, newer, paintKept, recallAnswer, refresh, start } from "./lib/api.js";
import { pageTitle, plural, sameName, when } from "./lib/format.js";
import { block, detailHead, factList } from "./ui/detail.js";
import { $, actionButton, badge, bone, button, copyText, durationEl, el, externalLink, relativeEl, show, toneDot } from "./ui/elements.js";
import { keyedList, runActions, runGitHubAction, runItem, runMenuGroups, skeletonItems, skeletonList, updateRows } from "./ui/list.js";
import { contextMenu } from "./ui/menu.js";
import { notify } from "./ui/notify.js";
import { splitPage } from "./ui/split.js";

/** Start the chosen detail alongside the list, then follow the selection the new list actually kept.
 * @param {string | null} initial @param {(id: string, replacement: boolean) => Promise<void>} read */
export function selectedRead(initial, read) {
  const pending = initial ? read(initial, false) : null;
  return (/** @type {string | null} */ current) => current === initial ? pending : current ? read(current, true) : null;
}

if (typeof document !== "undefined" && document.getElementById?.("run-filter-mount")) startPage();

function startPage() {
/** The last list each visit showed, so the next one paints at once. */
const KEPT = "runs.view";
const listReads = readGroup();
const detailReads = readGroup();

/** The repository whose runs are listed; "" lists the newest across every repository. */
let repository = "";
/** Repositories GitHub would not answer for, in the list across all of them. @type {string[]} */
let unavailable = [];
/** The listed runs; null until a read, or the list kept from the last visit, says what they are. @type {any[] | null} */
let runs = null;
// A kept first paint cannot substitute for this visit's list read.
let listCurrent = false;
/** When the listed runs were read from GitHub, and whether this visit has yet to hear if that still stands. @type {string | undefined} */
let checkedAt;
let checking = true;
/** The chosen run, or why it could not be read. Its jobs are null until they arrive. @type {{ run: any, jobs: any[] | null } | { error: string } | null} */
let detail = null;
let retryReason = "";
/** Runs read this visit, so choosing one again shows its jobs at once while they are read again (LRU, capped at 20). @type {Map<string, { run: any, jobs: any[] }>} */
const seen = new Map();
const SEEN_MAX = 20;
/** @param {string} id @param {{ run: any, jobs: any[] }} entry */
function rememberSeen(id, entry) {
  seen.delete(id);
  seen.set(id, entry);
  while (seen.size > SEEN_MAX) {
    const oldest = seen.keys().next().value;
    if (oldest === undefined) break;
    seen.delete(oldest);
  }
}
/** @param {string | null} id */
function touchSeen(id) {
  if (id === null) return null;
  const entry = seen.get(id);
  if (!entry) return null;
  seen.delete(id);
  seen.set(id, entry);
  return entry;
}
/** Open logs by job ID. The element is kept across reloads, so its scroll position survives them. @type {Map<number, HTMLPreElement>} */
const logs = new Map();

const filters = listFilters({
  name: "run",
  label: "Filter runs",
  mount: $("run-filter-mount"),
  fields: [
    { key: "repository", label: "Repository", kind: "select", any: "All repositories" },
    {
      key: "status",
      label: "Status",
      kind: "select",
      any: "Any status",
      options: [
        { value: "pending", label: "Running" },
        { value: "error", label: "Failed" },
        { value: "ok", label: "Succeeded" },
      ],
    },
    { key: "q", label: "Search", kind: "search", placeholder: "Workflow, branch or event" },
  ],
  // The repository is asked of the server; status and search narrow what it sent.
  sync: () => split.syncUrl(),
  onChange(values, key, fromHistory) {
    if (key === "repository") setRepository(values.repository ?? "");
    // From Back or Forward the entry says which run, and the split restores it; a change made here starts the list afresh.
    if (fromHistory) return;
    if (key === "repository") split.choose(null, false, false);
    else split.render();
  },
});

const split = splitPage({
  param: "run",
  back: "Back to runs",
  params: () => filters.params(),
  render,
  changed(id) {
    known(id);
    void refresh([{ resource: "selection" }]);
  },
});

/** Show what is already known of a run: what was read this visit, else its line in the list. Only its jobs then have to be read. @param {string | null} id */
function known(id) {
  detailReads.cancel();
  retryReason = "";
  logs.clear();
  opened.clear();
  const listed = runs?.find((r) => String(r.id) === id);
  detail = touchSeen(id) || (listed ? { run: listed, jobs: null } : null);
}

/** The listed runs with the chosen status whose workflow, title, repository, branch or event contains the search text. */
function filtered() {
  const { status } = filters.values;
  return (runs ?? []).filter((r) => (!status || r.badge.tone === status) && filters.matches(`${r.workflow} ${r.title} ${r.repository} ${r.branch} ${r.event} ${r.badge.label}`));
}

/** Page-owned repository filter action for Runs menus: offered only while listing all repositories. @param {any} r @returns {import("./ui/menu.js").ActionGroup} */
const runRepositoryActions = (r) =>
  !repository && r?.repository
    ? [{ label: "Only this repository", icon: "list-filter", run: () => filters.set("repository", r.repository) }]
    : [];

function render() {
  const shown = filtered();
  $("runs-empty").hidden = !runs || runs.length > 0;
  $("runs-none").hidden = !runs?.length || shown.length > 0;
  showChecked($("runs-checked"), checkedAt, checking);
  $("runs-unavailable").hidden = !unavailable.length;
  $("runs-unavailable").textContent = `GitHub did not answer for ${plural(unavailable.length, "repository", "repositories")}`;
  const list = $("run-list");
  list.ariaBusy = String(!runs);
  if (!runs) {
    if (!list.firstElementChild?.classList.contains("skeleton")) {
      keyedList(list, [], () => el("li"));
      list.replaceChildren(...skeletonItems(6));
    }
  } else {
    const params = filters.params();
    updateRows(
      list,
      shown,
      (r) => [!repository, r.workflow, r.workflowPath, r.title, r.repository, r.branch, r.refType, r.sha, r.htmlUrl, r.event, r.badge, r.active, r.can, r.attempt, r.createdAt, split.selected === String(r.id), params],
      (r) => {
        const { li, a } = runItem(r, !repository, () => runRepositoryActions(r));
        split.link(a, r.id);
        return li;
      },
    );
  }
  renderDetail();
}

/** Jobs opened or closed by hand, by job ID. The rest follow `opensByItself`. @type {Map<number, boolean>} */
const opened = new Map();
/** A job shows its steps without being asked when it failed, since that is what someone came to see. @param {any} job */
const opensByItself = (job) => job.badge.tone === "error";

/** @typedef {{ job: any, section: HTMLDetailsElement, summary: HTMLElement, steps: HTMLOListElement, note: HTMLParagraphElement, lastOpen: boolean, logButton: HTMLButtonElement | null, logMode: string }} JobShellState */

/** Per-job mounted state keyed by `.job` container, keeping `<details>` and open `<pre class="log">` in place.
 * @type {WeakMap<HTMLElement, JobShellState>} */
const jobState = new WeakMap();

/**
 * "Show log" or "Hide log" action for a finished job, defined once so the row's icon button and its context menu
 * share the same condition and behavior. Null while the job is still running or queued.
 * @param {JobShellState} state
 * @returns {import("./ui/elements.js").Action | null}
 */
function jobLogAction(state) {
  const job = state.job;
  if (!job || job.active) return null;
  if (logs.has(job.id)) {
    return {
      label: "Hide log",
      icon: "file-text",
      active: true,
      run: async () => {
        logs.delete(job.id);
        renderDetail();
      },
    };
  }
  return {
    label: "Show log",
    icon: "file-text",
    run: async () => {
      const repo = home(split.selected) ?? (detail && "run" in detail ? detail.run.repository : "");
      const text = await detailReads.get(`/api/jobs/${job.id}/log?${new URLSearchParams({ repository: repo })}`);
      if (text === null) return;
      const pre = el("pre", text, "log");
      pre.tabIndex = 0;
      pre.setAttribute("aria-label", `Log of ${state.job?.name ?? job.name}`);
      logs.set(job.id, pre);
      opened.set(job.id, true);
      renderDetail();
      pre.scrollTop = pre.scrollHeight; // A failure is at the end.
    },
  };
}

/** Context menu groups for a job in the Jobs block. @param {JobShellState} state @returns {import("./ui/menu.js").ActionGroup[]} */
function jobMenuGroups(state) {
  const job = state.job;
  if (!job) return [];
  const logAction = jobLogAction(state);
  const loadedLog = !job.active ? logs.get(job.id) : undefined;
  const loadedText = loadedLog?.textContent ?? "";
  return [
    [
      logAction,
      loadedLog ? {
        label: "Copy log",
        icon: "copy",
        run: async () => {
          const text = logs.get(job.id)?.textContent ?? loadedText;
          if (!(await copyText(text))) throw new Error("Could not copy log");
          notify("Copied log");
        },
      } : null,
    ],
    [
      job.htmlUrl ? { label: "Open job on GitHub", icon: "github", href: job.htmlUrl, newTab: true } : null,
    ],
  ];
}

/** Create one `.job` shell whose `<details>` and open log stay mounted across polls and sibling toggles. @param {number} jobId */
function createJobShell(jobId) {
  const wrap = el("div", undefined, "job");
  const section = el("details");
  const summary = el("summary", undefined, "block-head");
  const steps = el("ol", undefined, "rows");
  const note = el("p", undefined, "muted small");
  section.append(summary);
  wrap.append(section);
  const state = {
    job: /** @type {any} */ (null),
    section,
    summary,
    steps,
    note,
    lastOpen: false,
    logButton: /** @type {HTMLButtonElement | null} */ (null),
    logMode: "",
  };
  section.addEventListener("toggle", () => {
    if (section.open === state.lastOpen) return;
    state.lastOpen = section.open;
    opened.set(jobId, section.open);
  });
  jobState.set(wrap, state);
  return contextMenu(wrap, () => jobMenuGroups(state));
}

/** Update a mounted `.job` shell in place without detaching `<details>` or an open `<pre class="log">`. @param {HTMLElement} wrap @param {any} job */
function updateJobShell(wrap, job) {
  const state = jobState.get(wrap);
  if (!state) return;
  state.job = job;
  const { section, summary, steps, note } = state;
  const wantOpen = opened.get(job.id) ?? (opensByItself(job) || logs.has(job.id));
  if (section.open !== wantOpen) {
    state.lastOpen = wantOpen;
    section.open = wantOpen;
  }
  // While a job runs, the step it is on says more than "in progress".
  const current = job.active ? job.steps.find((/** @type {any} */ s) => s.running) : null;
  show(summary, [job.name, job.badge, job.running, current?.name ?? null, job.startedAt, job.completedAt], () => {
    const name = el("strong", job.name);
    name.title = current ? `${job.name} · ${current.name}` : job.name;
    if (current) {
      const step = el("span", current.name, "sub");
      step.title = current.name;
      name.append(step);
    }
    return [...toneDot(job.badge, job.running, { decorative: true }), name, badge(job.badge), durationEl(job.startedAt, job.completedAt, "muted small")];
  });
  if (job.steps.length) {
    note.remove();
    if (steps.parentElement !== section) summary.after(steps);
    show(steps, job.steps, () =>
      job.steps.map((/** @type {any} */ s) => {
        const li = el("li");
        const label = el("span", s.name, "label");
        label.title = s.name;
        li.append(...toneDot(s.badge, s.running), label, durationEl(s.startedAt, s.completedAt));
        return li;
      }),
    );
  } else {
    steps.remove();
    if (note.textContent !== job.badge.label) note.textContent = job.badge.label;
    if (note.parentElement !== section) summary.after(note);
  }
  const log = logs.get(job.id);
  if (log) {
    if (log.parentElement !== section) section.append(log);
  } else {
    section.querySelector(":scope > pre.log")?.remove();
  }
  const logAction = jobLogAction(state);
  const wantMode = !logAction ? "" : logAction.active ? "hide" : "show";
  if (state.logMode !== wantMode) {
    state.logButton?.remove();
    state.logButton = null;
    state.logMode = wantMode;
    if (logAction) {
      state.logButton = /** @type {HTMLButtonElement} */ (actionButton(logAction, "quiet"));
      wrap.append(state.logButton);
    }
  }
}

/** How the jobs stand, in a line: "3 of 8 done · 1 failed · 2 running". @param {any[]} jobs */
function tally(jobs) {
  const count = (/** @type {string} */ tone) => jobs.filter((j) => j.badge.tone === tone).length;
  const done = jobs.filter((j) => !j.active).length;
  const parts = [`${done} of ${jobs.length} done`];
  if (count("error")) parts.push(`${count("error")} failed`);
  const running = jobs.filter((j) => j.running).length;
  if (running) parts.push(`${running} running`);
  return parts.join(" · ");
}

let warning = "";
const retry = button("Retry run details", "refresh-cw", () => refresh([{ resource: "selection" }]), "quiet");
/** Mounted run detail shell, reused across updates so header tools and open logs stay intact.
 * @type {{ head: HTMLElement, jobsBlock: HTMLElement, jobsHead: HTMLElement, tally: HTMLElement, jobsBody: HTMLElement, jobsMode: string, factsBlock: HTMLElement, factsList: HTMLElement } | null} */
let detailShell = null;

function createDetailShell() {
  const head = contextMenu(el("div", undefined, "detail-head"), () => {
    const run = detail && "run" in detail ? detail.run : null;
    return run ? runMenuGroups(run, () => runRepositoryActions(run)) : [];
  });
  head.ariaBusy = "false";
  const jobsBody = el("div");
  const jobsBlock = block("Jobs", undefined, jobsBody);
  const jobsHead = /** @type {HTMLElement} */ (jobsBlock.querySelector(".block-head"));
  const tallyEl = el("span", undefined, "muted small");
  const factsList = el("dl", undefined, "facts");
  const factsBlock = block("Details", undefined, factsList);
  return { head, jobsBlock, jobsHead, tally: tallyEl, jobsBody, jobsMode: "", factsBlock, factsList };
}

function renderDetail() {
  const pane = $("detail");
  const idle = split.selected === null;
  pane.className = idle ? "detail-pane idle" : "detail-pane";
  if (idle) {
    document.title = pageTitle("Runs");
    detailShell = null;
    show(pane, ["idle", Boolean(runs?.length)], () => [el("p", runs?.length ? "Choose a run" : "")]);
  } else if (!detail) {
    detailShell = null;
    show(pane, ["loading"], () => {
      const head = detailHead([el("span", "Loading run", "sr-only"), bone("w2")], "");
      head.ariaBusy = "true";
      return [head, block("Jobs", undefined, skeletonList("rows", 3))];
    });
  } else if ("error" in detail) {
    const errorMessage = detail.error;
    detailShell = null;
    show(pane, ["error", errorMessage], () => {
      const head = detailHead("Run", "");
      head.ariaBusy = "false";
      return [head, el("p", errorMessage, "error")];
    });
  } else {
    const { run, jobs } = detail;
    document.title = pageTitle(`${run.workflow ?? "Run"} #${run.id}`);
    show(pane, ["run"], () => {
      detailShell = createDetailShell();
      // The jobs come first: how it went, and where it failed, is what a run is opened for.
      return [detailShell.head, detailShell.jobsBlock, detailShell.factsBlock];
    });
    const shell = /** @type {NonNullable<typeof detailShell>} */ (detailShell);
    show(shell.head, [run.id, run.workflow, run.badge, run.title, run.branch, run.htmlUrl, run.can], () => {
      const actions = runActions(run);
      const gh = runGitHubAction(run);
      const buttons = [
        ...actions.filter((a) => !a.danger),
        ...(gh ? [gh] : []),
        ...actions.filter((a) => a.danger),
      ].map((a) => actionButton(a));
      return [
        ...detailHead(run.workflow ?? `Run ${run.id}`, [badge(run.badge), [run.title, run.branch].filter(Boolean).join(" · ")], ...buttons).children,
      ];
    });
    const tallyText = jobs?.length ? tally(jobs) : "";
    if (tallyText) {
      if (shell.tally.textContent !== tallyText) shell.tally.textContent = tallyText;
      if (!shell.tally.isConnected) shell.jobsHead.append(shell.tally);
    } else shell.tally.remove();
    if (!jobs) {
      if (shell.jobsMode !== "loading") {
        keyedList(shell.jobsBody, [], () => el("div"));
        shell.jobsBody.replaceChildren(skeletonList("rows", 3));
        shell.jobsMode = "loading";
      }
    } else if (!jobs.length) {
      if (shell.jobsMode !== "empty") {
        keyedList(shell.jobsBody, [], () => el("div"));
        shell.jobsBody.replaceChildren(el("p", "No jobs yet", "muted small"));
        shell.jobsMode = "empty";
      }
    } else {
      shell.jobsMode = "list";
      const keys = jobs.map((/** @type {any} */ j) => `${run.id}:${j.id}`);
      const nodes = keyedList(shell.jobsBody, keys, (key) => createJobShell(Number(key.split(":")[1])));
      for (let i = 0; i < jobs.length; i++) {
        const key = keys[i];
        const node = key ? nodes.get(key) : undefined;
        if (node) updateJobShell(node, jobs[i]);
      }
    }
    show(shell.factsList, [run.repository, run.event, run.branch, run.sha, run.htmlUrl, run.createdAt, run.active, run.active ? null : run.updatedAt, run.attempt], () => {
      const { facts, fact } = factList();
      fact("Repository", [repositoryLink(run.repository)]);
      fact("Event", [run.event]);
      if (run.branch) fact("Branch or tag", [run.branch]);
      let commitUrl = "";
      if (run.sha && run.htmlUrl) {
        try {
          commitUrl = new URL(`/${run.repository}/commit/${run.sha}`, run.htmlUrl).href;
        } catch {}
      }
      const commitNode = commitUrl ? Object.assign(externalLink(commitUrl, run.sha.slice(0, 7)), { className: "mono" }) : el("code", run.sha.slice(0, 7));
      fact("Commit", [commitNode]);
      fact("Started", [relativeEl(run.createdAt), el("span", when(run.createdAt), "sub")]);
      fact(run.active ? "Running for" : "Took", [durationEl(run.createdAt, run.active ? null : run.updatedAt)]);
      if (run.attempt > 1) fact("Attempt", [String(run.attempt)]);
      return [...facts.children];
    });
  }
  // Keep the jobs and open log nodes intact when only the read status changed.
  if (!idle && retryReason) {
    if (!retry.isConnected) pane.querySelector(".detail-bar .toolbar")?.prepend(retry);
  } else retry.remove();
  const message = retryReason && !idle && detail && "run" in detail ? `Showing the last update. ${retryReason}` : "";
  if (message !== warning) {
    if (message) notify(message, true);
    else if (document.getElementById("status")?.textContent === warning) notify("");
    warning = message;
  }
}

/** The repository a run is in: the one listed, else what the list or an earlier read says of that run. @param {string | null} id */
function home(id) {
  return repository || runs?.find((r) => String(r.id) === id)?.repository || (id !== null && seen.get(id)?.run.repository) || null;
}

/** Beside the list the newest run shows until one is chosen; a chosen run shows what is known of it at once. Across all repositories a run that is not listed can't be placed, so it is let go. */
function settle() {
  if (runs && split.settle(filtered().map((r) => r.id), !repository)) known(split.selected);
}

/** Read the list again, and the chosen run. True while anything shown can still change.
 * @param {import("./lib/api.js").Change[]} [changes]
 * @param {boolean} [fresh] Have the server read GitHub rather than answer with what it saved.
 * @param {import("./lib/api.js").FullRead | null} [fullRead] */
async function read(changes, fresh, fullRead = null) {
  const listed = repository;
  const current = () => listed === repository;
  const one = async (/** @type {string} */ id, replacement = false) => {
    const from = home(id);
    if (!from) return;
    // A change named for another run is not about the jobs already on screen.
    if (!replacement && detail && "run" in detail && detail.jobs && String(detail.run.id) === id && changes?.every((c) =>
      (c.resource === "runs" || c.resource === "run") && ((c.id && String(c.id) !== id) || (c.repository && !sameName(c.repository, from)))
    )) return;
    const next = await detailReads.get(`/api/runs/${id}?${new URLSearchParams({ repository: from })}`, fullRead)
      .catch((err) => ({ error: err.message, retryable: err.retryable }));
    if (!next || !current() || id !== split.selected) return;
    retryReason = "";
    if ("run" in next) {
      rememberSeen(id, next);
      detail = next;
    } else {
      if (next.retryable) retryReason = next.error;
      else {
        seen.delete(id);
        logs.clear();
        opened.clear();
      }
      const kept = seen.get(id);
      detail = kept?.run.repository === from ? kept : next;
    }
    renderDetail();
  };
  // A run's jobs change nothing in the list.
  const detailOnly = listCurrent && changes?.every((c) => c.resource === "selection" || c.resource === "run");
  const initial = split.selected;
  const chosen = selectedRead(initial && home(initial) ? initial : null, one);
  if (!detailOnly) {
    // A failure for a repository the page has since left is not this page's news; that happens when the remembered
    // repository is gone and the fresh list picks another.
    const list = await listReads.get(`/api/runs?${new URLSearchParams({ ...(listed && { repository: listed }), ...(fresh && { fresh: "1" }) })}`, fullRead).catch((err) => {
      if (!current()) return null;
      checking = false;
      showChecked($("runs-checked"), checkedAt, checking);
      throw err;
    });
    if (!list || !current()) return false; // Another repository was chosen while loading; that choice reloads.
    runs = list.runs;
    unavailable = list.unavailable ?? [];
    keepAnswer(KEPT, { ...list, repository });
    listCurrent = true;
    ({ checkedAt } = list);
    checking = false;
  }
  // A manual change already queued its own read. An automatic fallback does not.
  const moved = initial !== split.selected;
  settle();
  // The list is ready before a run's jobs are.
  split.render();
  if (!moved) await chosen(split.selected);
  if (!current()) return false;
  return Boolean(runs?.some((/** @type {any} */ r) => r.active)) || Boolean(detail && "run" in detail && detail.run.active);
}

/** @param {string} value "" for every repository */
function setRepository(value) {
  listReads.cancel();
  detailReads.cancel();
  repository = value;
  listCurrent = false;
  // Both the page and this browser hold one list, perhaps of another repository.
  const listed = (/** @type {any} */ k) => (k && (k.repository ?? "") === value ? k : null);
  const kept = newer(listed(recallAnswer(KEPT)), listed(first.known));
  runs = kept?.runs ?? null;
  checkedAt = kept?.checkedAt;
  checking = true;
  unavailable = kept?.unavailable ?? [];
}

const first = start(following(read, () => unavailable.length > 0 || retryReason !== ""));
// "All repositories" needs no list of them, so the page starts at once on what its link says.
setRepository(filters.values.repository ?? "");
settle();
known(split.selected);
paintKept(split.render, () => {
  runs = null;
  checkedAt = undefined;
  keepAnswer(KEPT, null);
});
void refresh();
void installedRepositories((listed) => filters.setOptions("repository", repositoryChoices(listed))).catch((err) => notify(err.message, true));
}

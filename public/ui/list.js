// @ts-check
// Pick lists: the rows of a list pane, and their placeholders.
<<<<<<< HEAD
import { newScheduleHref, runHref } from "../lib/format.js";
||||||| parent of 74c3121 (feat: re-run and cancel workflow runs from the UI, API and MCP (PIPE-113))
import { runHref } from "../lib/format.js";
=======
import { api, refresh } from "../lib/api.js";
import { runHref } from "../lib/format.js";
import { confirmAction } from "./confirm.js";
>>>>>>> 74c3121 (feat: re-run and cancel workflow runs from the UI, API and MCP (PIPE-113))
import { agoEl, bone, copyText, durationEl, el, markEl, show, toneDot } from "./elements.js";
import { contextMenu, transferContextMenu } from "./menu.js";
import { notify } from "./notify.js";

const mounted = new WeakMap();

/** Reconcile membership and order without detaching unchanged nodes. The caller owns each row's contents.
 * @template {string | number} K
 * @template {HTMLElement} T
 * @param {HTMLElement} parent @param {K[]} keys @param {(key: K) => T} create
 * @returns {Map<K, T>}
 */
export function keyedList(parent, keys, create) {
  const previous = mounted.get(parent);
  const next = new Map(keys.map(key => [key, previous?.get(key) ?? create(key)]));
  const keep = new Set(next.values());
  for (const child of Array.from(parent.children)) if (!keep.has(child)) child.remove();
  let index = 0;
  for (const node of next.values()) {
    const before = parent.children.item(index++);
    if (node !== before) parent.insertBefore(node, before);
  }
  mounted.set(parent, next);
  return next;
}

/** @template {{ id: number }} T
 * @param {HTMLElement} list @param {T[]} items @param {(item: T) => unknown} signature @param {(item: T) => HTMLLIElement} build
 */
export function updateRows(list, items, signature, build) {
  const nodes = keyedList(list, items.map(item => item.id), () => el("li"));
  for (const item of items) {
    const li = nodes.get(item.id);
    if (li) {
      show(li, signature(item), () => {
        const built = build(item);
        transferContextMenu(built, li);
        return Array.from(built.childNodes);
      });
    }
  }
}

/** Placeholder items for a `.pick-list` or `.rows` list still loading, shaped like the real ones. @param {number} n */
export function skeletonItems(n) {
  return Array.from({ length: n }, (_, i) => {
    const li = el("li", undefined, "skeleton");
    li.ariaHidden = "true";
    li.append(el("span", undefined, "dot bone"), bone(i % 2 ? "w2 name" : "w3 name"), bone("w1 sub"), bone("w1 next"));
    return li;
  });
}

/** Join distinct non-empty text parts for row tooltips. @param {...(string | null | undefined)} values */
function rowTitle(...values) {
  /** @type {string[]} */
  const parts = [];
  for (const raw of values) {
    const value = raw?.trim();
    if (value && !parts.includes(value)) parts.push(value);
  }
  return parts.join(" · ");
}

/**
 * One row of a `.pick-list`, two lines whatever it holds: a dot, the name with a short value at its end, and under
 * them where it is with a second value. Each is cut short at the end; `title` says the row in full.
 * Returns the row and its link; a split page makes the link choose the item with `split.link(a, id)`.
 * @param {object} row
 * @param {{ label: string, tone: string }} row.status the dot's tone, and what it means for screen readers and the tooltip
 * @param {string} row.name
 * @param {string} row.sub
 * @param {Node | string | (Node | string)[]} [row.lead] the value at the end of the first line, such as a short time or a version, with a warning about it before it
 * @param {string} [row.trail] the value at the end of the second line
 * @param {boolean} [row.off] the lead is not a live value (paused, no release)
 * @param {{ icon: string, label: string }} [row.mark] a setting in effect, as an accent icon after the name, such as an automatic patch release
 * @param {string} [row.title] the tooltip, when there is more to say than the status
 */
export function pickItem({ status, name, sub, lead, trail = "", off = false, mark, title }) {
  const a = el("a");
  const nameEl = el("span", name, "name");
  if (mark) nameEl.append(markEl(mark.icon, mark.label));
  a.append(...toneDot(status), nameEl, el("span", sub, "sub"));
  let leadText = "";
  if (lead !== undefined) {
    const strong = el("strong", undefined, off ? "lead off" : "lead");
    strong.append(...[lead].flat());
    leadText = strong.textContent ?? "";
    a.append(strong);
  }
  if (trail) a.append(el("span", trail, "trail"));
  a.title = rowTitle(name, sub, leadText, trail, title ?? status.label);
  const li = el("li");
  li.append(a);
  return { li, a };
}

/**
 * Confirm and execute a re-run or cancel action on a workflow run.
 * When `load` is supplied (as from History), reads the live run first so confirmation names its commit and checks live state.
 * @param {any} run
 * @param {"rerunFailed" | "rerun" | "cancel"} kind
 * @param {(() => Promise<any>) | undefined} load
 */
async function actOnRun(run, kind, load) {
  const target = load ? await load() : run;
  if (!target) return;
  if (!target.can?.[kind]) {
    notify(
      kind === "cancel"
        ? `Run #${target.id} is already ${target.badge?.label?.toLowerCase() ?? "completed"}`
        : `Run #${target.id} can no longer be re-run`,
      true,
    );
    await refresh(undefined, true);
    return;
  }
  const name = target.workflow || target.title || `Run #${target.id}`;
  const refLabel = target.refType === "tag" ? "Tag" : "Branch";
  /** @type {[string, (Node | string)[]][]} */
  const facts = [
    ["Workflow", [name]],
    ["Repository", [target.repository]],
  ];
  if (target.branch) facts.push([refLabel, [target.branch]]);
  if (target.sha) facts.push(["Commit", [el("code", target.sha)]]);
  const cancel = kind === "cancel";
  const failedOnly = kind === "rerunFailed";
  const confirmed = await confirmAction({
    title: cancel ? `Cancel ${name}?` : failedOnly ? `Re-run failed jobs of ${name}?` : `Re-run all jobs of ${name}?`,
    facts,
    body: cancel ? "Steps that already ran are not undone." : "It runs the same commit again, not the newest one.",
    action: cancel ? "Cancel run" : failedOnly ? "Re-run failed jobs" : "Re-run all jobs",
    danger: cancel,
  });
  if (!confirmed) return;
  try {
    if (cancel) {
      await api("POST", `/api/runs/${target.id}/cancel`, { repository: target.repository });
      notify(`Requested cancel for ${name}`);
    } else {
      await api("POST", `/api/runs/${target.id}/rerun`, { repository: target.repository, failedOnly });
      notify(failedOnly ? `Re-running failed jobs of ${name}` : `Re-running ${name}`);
    }
  } catch (err) {
    notify(err instanceof Error ? err.message : String(err), true);
  } finally {
    await refresh(undefined, true);
  }
}

/**
 * Re-run and cancel actions for a workflow run, decided solely from the server's `run.can` flags.
 * Shared across the Runs detail toolbar, run context menus (Runs and Releases), and linked dispatches in History.
 * @param {any} run a run view (or stub `{ id, repository, can }` paired with `options.load`)
 * @param {{ load?: () => Promise<any> }} [options]
 * @returns {import("./elements.js").Action[]}
 */
export function runActions(run, { load } = {}) {
  const can = run?.can;
  if (!can) return [];
  /** @type {import("./elements.js").Action[]} */
  const list = [];
  if (can.rerunFailed) list.push({ label: "Re-run failed jobs", icon: "rotate-ccw", run: () => actOnRun(run, "rerunFailed", load) });
  if (can.rerun) list.push({ label: "Re-run all jobs", icon: "refresh-cw", run: () => actOnRun(run, "rerun", load) });
  if (can.cancel) list.push({ label: "Cancel run", icon: "ban", danger: true, run: () => actOnRun(run, "cancel", load) });
  return list;
}

/**
 * "Open on GitHub" action for a workflow run, shared between the detail toolbar button and run context menus.
 * @param {any} r a run view
 * @returns {import("./elements.js").Action | null}
 */
export function runGitHubAction(r) {
  return r?.htmlUrl ? { label: "Open on GitHub", icon: "github", href: r.htmlUrl, newTab: true } : null;
}

/** Workflow run events whose branch is ephemeral or a tag, so scheduling should not prefill it. */
const NO_SCHEDULE_REF_EVENTS = new Set(["pull_request", "pull_request_target", "merge_group", "release"]);
const WORKFLOWS_DIR = ".github/workflows/";

/**
 * "Schedule this workflow…" action for a workflow run under `.github/workflows/`.
 * Returns null for dynamic workflows GitHub runs on its own. Omits `ref` for tags and pull requests.
 * @param {any} r a run view
 * @returns {import("./elements.js").Action | null}
 */
function runScheduleAction(r) {
  if (!r?.repository || typeof r.workflowPath !== "string" || !r.workflowPath.startsWith(WORKFLOWS_DIR)) return null;
  const workflow = r.workflowPath.slice(WORKFLOWS_DIR.length);
  if (!workflow || workflow.includes("/")) return null;
  const ref = r.branch && r.refType !== "tag" && !NO_SCHEDULE_REF_EVENTS.has(r.event) ? r.branch : null;
  return { label: "Schedule this workflow…", icon: "calendar-sync", href: newScheduleHref({ repository: r.repository, workflow, ref }) };
}

/**
 * Context menu action groups for a workflow run, shared between `runItem` and the Runs detail head.
 * When `repositoryActions` is omitted, offers "Runs in this repository" (for pages outside Runs).
 * @param {any} r a run view
 * @param {() => import("./menu.js").ActionGroup} [repositoryActions]
 * @returns {import("./menu.js").ActionGroup[]}
 */
export function runMenuGroups(r, repositoryActions) {
  const actions = runActions(r);
  const rerun = actions.filter((a) => !a.danger);
  const cancel = actions.filter((a) => a.danger);
  const refWord = r.refType === "tag" ? "tag" : r.refType === "branch" ? "branch" : "branch or tag";
  /** @type {import("./menu.js").ActionGroup} */
  const primary = [
    runGitHubAction(r),
    r.sha ? {
      label: "Copy commit SHA",
      icon: "copy",
      run: async () => {
        if (!(await copyText(r.sha))) throw new Error("Could not copy commit SHA");
        notify("Copied commit SHA");
      },
    } : null,
    r.branch ? {
      label: `Copy ${refWord}`,
      icon: "copy",
      run: async () => {
        if (!(await copyText(r.branch))) throw new Error(`Could not copy ${refWord}`);
        notify(`Copied ${refWord}`);
      },
    } : null,
  ];
  /** @type {import("./menu.js").ActionGroup} */
  const secondary = [
    runScheduleAction(r),
    ...(repositoryActions
      ? repositoryActions()
      : (r.repository ? [{ label: "Runs in this repository", icon: "activity", href: `/runs?${new URLSearchParams({ repository: r.repository })}` }] : [])),
  ];
  return [rerun, primary, secondary, cancel];
}

/**
 * A run as a row of a `.pick-list`, laid out for runs: the first line is its dot, its workflow with all the room
 * there is, and how long ago it started in a few characters, or while it runs, how long it has been running, counting
 * up; the second, across the whole row, is where it ran
 * (its repository in a list across several, else its title, then its branch or tag), cut short at the end.
 * @param {any} r a run view @param {boolean} [withRepository] @param {() => import("./menu.js").ActionGroup} [repositoryActions]
 */
export function runItem(r, withRepository = false, repositoryActions) {
  const a = el("a", undefined, "run-row");
  a.href = runHref(r.repository, r.id);
  // Some workflows have no name of their own; the run's title, or its number, stands in.
  const name = r.workflow || r.title || `Run ${r.id}`;
  const where = [withRepository ? r.repository : r.title, r.branch].filter(Boolean).join(" · ") || r.event;
  a.title = rowTitle(name, r.repository, r.title, r.branch, r.event, r.badge.label);
  a.append(...toneDot(r.badge, r.active), el("span", name, "name"), r.active ? durationEl(r.createdAt, null, "ago") : agoEl(r.createdAt, "ago"), el("span", where, "sub"));
  const li = el("li");
  li.append(a);
  contextMenu(li, () => runMenuGroups(r, repositoryActions));
  return { li, a };
}

/** A list still loading: placeholder rows in an `ol.rows` or a flush `ul.pick-list`. @param {"rows" | "pick-list flush"} kind @param {number} n */
export function skeletonList(kind, n) {
  const list = el(kind === "rows" ? "ol" : "ul", undefined, kind);
  list.ariaBusy = "true";
  list.append(...skeletonItems(n));
  return list;
}

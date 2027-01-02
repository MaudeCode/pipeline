// @ts-check
// One dispatch on a timeline.
import { askFor, confirmAction } from "./confirm.js";
import { api, refresh } from "../lib/api.js";
import { runHref, TIME, when } from "../lib/format.js";
import { actionButton, agoEl, badge, copyText, el, runBadge, toneDot } from "./elements.js";
import { runActions } from "./list.js";
import { contextMenu } from "./menu.js";
import { notify } from "./notify.js";

/** @typedef {import("./elements.js").Action} Action */

/**
 * The review actions an unresolved attempt needs, defined once so the row's icon buttons and its context menu share
 * the same conditions, questions and API calls.
 * @param {any} a an attempt view or null
 * @returns {Action[]}
 */
export function reviewActions(a) {
  /** @type {Action[]} */
  const list = [];
  if (a && (a.needsReview || (a.dispatch.state === "accepted" && !a.run))) {
    list.push({
      label: "Check GitHub",
      icon: "refresh-cw",
      run: async () => {
        const { occurrence } = await api("POST", `/api/attempts/${a.id}/reconcile`);
        notify(occurrence.latestAttempt.run ? `Linked run #${occurrence.latestAttempt.run.id}` : "No unique matching run found", !occurrence.latestAttempt.run);
        await refresh();
      },
    });
  }
  if (a?.needsReview) {
    list.push(
      {
        label: "Link run…",
        icon: "link",
        run: async () => {
          const value = await askFor({ title: "Link a run", label: "ID of the GitHub run this dispatch created", action: "Link run", inputMode: "numeric" });
          if (!value) return;
          await api("POST", `/api/attempts/${a.id}/resolve`, { outcome: "dispatched", runId: Number(value) });
          await refresh();
        },
      },
      {
        label: "Mark not dispatched…",
        icon: "ban",
        run: async () => {
          if (!(await confirmAction({ title: "Mark as not dispatched?", body: "This records that GitHub has no run for this dispatch. It is not retried by itself.", action: "Mark not dispatched" }))) return;
          await api("POST", `/api/attempts/${a.id}/resolve`, { outcome: "not_dispatched" });
          await refresh();
        },
      },
    );
  }
  return list;
}

/**
 * All action groups offered on a dispatch row's context menu.
 * @param {any} o an occurrence view
 * @param {Action[]} review
 * @param {{ compact?: boolean, scheduleActions?: () => (Action | null | undefined | false)[] }} [options]
 * @returns {import("./menu.js").ActionGroup[]}
 */
export function dispatchMenuGroups(o, review, { compact = false, scheduleActions } = {}) {
  const a = o.latestAttempt;
  const runUrl = a?.run
    ? (a.run.url || `https://github.com/${a.request.repository.split("/").map(encodeURIComponent).join("/")}/actions/runs/${a.run.id}`)
    : null;
  const linkedRun = a?.run ? { id: a.run.id, repository: a.request.repository, can: a.run.can } : null;
  const actions = linkedRun
    ? runActions(linkedRun, {
        load: async () => (await api("GET", `/api/runs/${linkedRun.id}?${new URLSearchParams({ repository: linkedRun.repository })}`)).run,
      })
    : [];
  const rerun = actions.filter((action) => !action.danger);
  const cancel = actions.filter((action) => action.danger);
  const error = a?.dispatch.error;
  return [
    a?.run ? [
      { label: "Open run", icon: "activity", href: runHref(a.request.repository, a.run.id) },
      { label: "Open run on GitHub", icon: "github", href: runUrl, newTab: true },
    ] : [],
    rerun,
    review,
    !compact ? [
      { label: "Open schedule", icon: "calendar-sync", href: `/?schedule=${o.scheduleId}` },
      ...(scheduleActions ? scheduleActions() : []),
    ] : [],
    error ? [
      {
        label: "Copy error",
        icon: "copy",
        run: async () => {
          if (!(await copyText(error))) throw new Error("Could not copy error");
          notify("Copied error");
        },
      },
    ] : [],
    cancel,
  ];
}

/**
 * One dispatch on a timeline, two lines at most: a dot in its tone; which schedule, over where it ran, how it was
 * started and anything that went wrong; how it went, as one badge that opens the run when there is one; the review
 * actions an unresolved attempt needs; and when. `compact` leaves out the schedule name (the pane already says it)
 * and leads with how it went.
 * @param {any} o an occurrence view
 * @param {{ compact?: boolean, scheduleActions?: () => (Action | null | undefined | false)[] }} [options]
 */
export function dispatchItem(o, { compact = false, scheduleActions } = {}) {
  const a = o.latestAttempt;
  const li = el("li");
  // Once GitHub has a run, how that run went is what a person wants; until then, how the dispatch itself stands.
  const went = a?.workflow ?? o.summary;
  const state = el("span", undefined, "state");
  if (a?.run) state.append(runBadge(a.request.repository, a.run.id, went));
  else {
    const mark = badge(went);
    mark.title = went.label;
    state.append(mark);
  }
  // Why it stands as it does, in one line: the whole of it is the tooltip, and a tap opens it in place.
  const why = [
    ...(compact ? [] : [o.repository]),
    o.trigger === "manual" ? "Manual" : "Scheduled",
    ...(a?.workflow && o.summary.tone !== "ok" ? [o.summary.label] : []),
    ...(a?.dispatch.error ? [a.dispatch.error] : []),
    ...(o.retryAt ? [`Retry after ${when(o.retryAt)}`] : []),
    ...(o.attempts.length > 1 ? [`${o.attempts.length} attempts`] : []),
  ].join(" · ");
  const sub = el("button", why, "sub");
  sub.type = "button";
  sub.title = why;
  sub.setAttribute("aria-expanded", "false");
  sub.addEventListener("click", () => {
    const open = sub.classList.toggle("open");
    sub.setAttribute("aria-expanded", String(open));
  });
  const who = el("span", undefined, "who");
  if (!compact) {
    const name = el("a", o.scheduleName, "name");
    name.href = `/?schedule=${o.scheduleId}`;
    who.append(name);
  }
  who.append(sub);
  const review = reviewActions(a);
  const actions = el("span", undefined, "row-action-group");
  actions.append(...review.map((action) => actionButton(action)));
  // Under a day's heading the time of day is enough; in a schedule's own list, how long ago.
  const t = compact ? agoEl(o.scheduledAt, "t") : el("span", TIME.format(new Date(o.scheduledAt)), "t");
  t.title = when(o.scheduledAt);
  // In a schedule's own list the badge leads the line and carries the tone itself.
  li.append(...(compact ? [state, who] : [...toneDot(went, went.tone === "pending"), who, state]), actions, t);
  return contextMenu(li, () => dispatchMenuGroups(o, review, { compact, scheduleActions }));
}

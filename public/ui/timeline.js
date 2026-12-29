// @ts-check
// One dispatch on a timeline.
import { askFor, confirmAction } from "./confirm.js";
import { api, refresh } from "../lib/api.js";
import { TIME, when } from "../lib/format.js";
import { agoEl, badge, button, el, runBadge, toneDot } from "./elements.js";
import { notify } from "./notify.js";

/**
 * One dispatch on a timeline, two lines at most: a dot in its tone; which schedule, over where it ran, how it was
 * started and anything that went wrong; how it went, as one badge that opens the run when there is one; the review
 * actions an unresolved attempt needs; and when. `compact` leaves out the schedule name (the pane already says it)
 * and leads with how it went.
 * @param {any} o an occurrence view @param {{ compact?: boolean }} [options]
 */
export function dispatchItem(o, { compact = false } = {}) {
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
  const actions = el("span", undefined, "row-action-group");
  if (a && (a.needsReview || (a.dispatch.state === "accepted" && !a.run))) {
    actions.append(
      button("Check GitHub", "refresh-cw", async () => {
        const { occurrence } = await api("POST", `/api/attempts/${a.id}/reconcile`);
        notify(occurrence.latestAttempt.run ? `Linked run #${occurrence.latestAttempt.run.id}` : "No unique matching run found", !occurrence.latestAttempt.run);
        await refresh();
      }, "quiet"),
    );
  }
  if (a?.needsReview) {
    actions.append(
      button("Link run…", "link", async () => {
        const value = await askFor({ title: "Link a run", label: "ID of the GitHub run this dispatch created", action: "Link run", inputMode: "numeric" });
        if (!value) return;
        await api("POST", `/api/attempts/${a.id}/resolve`, { outcome: "dispatched", runId: Number(value) });
        await refresh();
      }, "quiet"),
      button("Mark not dispatched", "ban", async () => {
        if (!(await confirmAction({ title: "Mark as not dispatched?", body: "This records that GitHub has no run for this dispatch. It is not retried by itself.", action: "Mark not dispatched" }))) return;
        await api("POST", `/api/attempts/${a.id}/resolve`, { outcome: "not_dispatched" });
        await refresh();
      }, "quiet"),
    );
  }
  // Under a day's heading the time of day is enough; in a schedule's own list, how long ago.
  const t = compact ? agoEl(o.scheduledAt, "t") : el("span", TIME.format(new Date(o.scheduledAt)), "t");
  t.title = when(o.scheduledAt);
  // In a schedule's own list the badge leads the line and carries the tone itself.
  li.append(...(compact ? [state, who] : [...toneDot(went, went.tone === "pending"), who, state]), actions, t);
  return li;
}

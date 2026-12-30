// @ts-check
// Every dispatch, newest first, by day. The server narrows it by schedule, repository and outcome; the search box narrows what was read.
import { api, readGroup, refresh, start } from "./lib/api.js";
import { dayLabel } from "./lib/format.js";
import { $, badge, button, el } from "./ui/elements.js";
import { keyedList, skeletonList, updateRows } from "./ui/list.js";
import { listFilters } from "./ui/filters.js";
import { repositoryChoices } from "./ui/repositories.js";
import { dispatchItem } from "./ui/timeline.js";

/**
 * Read dispatch history after resolving any changes to the schedule choices.
 * @param {Record<string, string>} values Mutable filter values, including a schedule that may have disappeared.
 * @param {number} limit
 * @param {(rows: any[]) => void} choices
 * @param {import("./lib/api.js").Change[]} [changes]
 * @param {ReturnType<typeof readGroup>} [reads]
 * @param {import("./lib/api.js").FullRead | null} [read]
 */
export async function historyPage(values, limit, choices, changes, reads = readGroup(), read = null) {
  if (!changes || changes.some((c) => c.resource === "schedules")) {
    const { schedules } = await api("GET", "/api/schedules?fields=summary", undefined, { read });
    choices(schedules);
  }
  const { schedule, repository, outcome } = values;
  const query = new URLSearchParams({ limit: String(limit), ...(schedule && { scheduleId: schedule }), ...(repository && { repository }), ...(outcome && { outcome }) });
  const result = await reads.get(`/api/occurrences?${query}`, read);
  if (!result) return null;
  return schedule === values.schedule && repository === values.repository && outcome === values.outcome ? result.occurrences : null;
}

if (typeof document !== "undefined" && document.getElementById?.("history-filter-mount")) {
  const PAGE = 100;
  const MAX_LIMIT = 500; // The API's ceiling.
  let limit = PAGE;
  /** Higher limit requested by "Show older dispatches", committed only once the read succeeds. @type {number | null} */
  let requestedLimit = null;
  /** The dispatches last read, which the search box narrows without asking again. @type {any[]} */
  let occurrences = [];

  const reads = readGroup();
  let updatingChoices = false;
  let changingFilter = false;
  let filterError = "";
  const filters = listFilters({
    name: "history",
    label: "Filter history",
    mount: $("history-filter-mount"),
    fields: [
      { key: "repository", label: "Repository", kind: "select", any: "All repositories" },
      { key: "schedule", label: "Schedule", kind: "select", any: "All schedules" },
      {
        key: "outcome",
        label: "Outcome",
        kind: "select",
        any: "Any outcome",
        options: [
          { value: "attention", label: "Needs attention" },
          { value: "pending", label: "In progress" },
          { value: "ok", label: "Went fine" },
        ],
      },
      { key: "q", label: "Search", kind: "search", placeholder: "Schedule, status or error" },
    ],
    onChange(_, key) {
      if (updatingChoices) return;
      if (key === "q") return renderHistory();
      reads.cancel();
      limit = PAGE;
      requestedLimit = null;
      filterError = "";
      changingFilter = true;
      renderHistory();
      void refresh([{ resource: "history" }]);
    },
  });

  /** The schedule and repository choices are what the schedules are. @param {any[]} schedules */
  const renderChoices = (schedules) => {
    filters.setOptions("repository", repositoryChoices([...new Set(schedules.map((s) => s.repository))]));
    filters.setOptions("schedule", schedules.map((s) => ({ value: String(s.id), label: s.name })));
    // A schedule deleted elsewhere is no longer something to filter by.
    if (filters.values.schedule && !schedules.some((s) => String(s.id) === filters.values.schedule)) {
      updatingChoices = true;
      try { filters.set("schedule", ""); } finally { updatingChoices = false; }
    }
  };

  /** Display fields rendered by `dispatchItem`, excluding nested attempts and request inputs. @param {any} o */
  const occurrenceSignature = (o) => {
    const a = o.latestAttempt;
    return [
      o.scheduleId,
      o.scheduleName,
      o.repository,
      o.trigger,
      o.scheduledAt,
      o.retryAt,
      o.summary.label,
      o.summary.tone,
      o.attempts.length,
      a ? [a.id, a.needsReview, a.dispatch.state, a.dispatch.error, a.workflow?.label, a.workflow?.tone, a.run?.id, a.run?.url, a.run?.can, a.request.repository] : null,
    ];
  };

  /** Dispatches as a timeline, grouped by the day they were scheduled for. */
  const renderHistory = () => {
    showReview();
    if (changingFilter || filterError) {
      $("history-empty").hidden = $("history-none").hidden = $("history-more").hidden = true;
      $("history").replaceChildren(filterError ? el("p", filterError, "error") : skeletonList("rows", 3));
      return;
    }
    const text = (/** @type {any} */ o) => `${o.scheduleName} ${o.repository} ${o.trigger} ${o.summary.label} ${o.latestAttempt?.dispatch.error ?? ""} ${o.latestAttempt?.workflow?.label ?? ""}`;
    const matching = occurrences.filter((o) => filters.matches(text(o)));
    const root = $("history");
    const narrowed = Object.values(filters.values).some(Boolean);
    $("history-empty").hidden = occurrences.length > 0 || narrowed;
    $("history-none").hidden = matching.length > 0 || (!occurrences.length && !narrowed);
    // As many as were asked for means there may be older ones.
    $("history-more").hidden = occurrences.length < limit || limit >= MAX_LIMIT;
    const days = Map.groupBy(matching, (o) => new Date(o.scheduledAt).toDateString());
    const sections = keyedList(root, [...days.keys()], () => {
      const section = el("section", undefined, "day");
      section.append(el("h3"), el("ol", undefined, "timeline"));
      return section;
    });
    for (const [date, rows] of days) {
      const section = sections.get(date);
      const title = section?.querySelector("h3");
      const list = section?.querySelector("ol");
      const label = dayLabel(rows[0].scheduledAt);
      if (title && title.textContent !== label) title.textContent = label;
      if (list) {
        updateRows(list, rows, occurrenceSignature, (o) =>
          dispatchItem(o, {
            scheduleActions: () => [
              {
                label: "Only this schedule",
                icon: "list-filter",
                active: filters.values.schedule === String(o.scheduleId),
                run: () => filters.set("schedule", String(o.scheduleId)),
              },
            ],
          }),
        );
      }
    }
  };

  /** @param {import("./lib/api.js").Change[]} [changes] @param {boolean} [_fresh] @param {import("./lib/api.js").FullRead | null} [read] */
  const load = async (changes, _fresh, read = null) => {
    const targetLimit = requestedLimit ?? limit;
    requestedLimit = null;
    const next = await historyPage(filters.values, targetLimit, renderChoices, changes, reads, read).catch((error) => {
      if (changingFilter || filterError) {
        changingFilter = false;
        filterError = error.message;
        renderHistory();
      }
      throw error;
    });
    if (!next) return;
    limit = targetLimit;
    changingFilter = false;
    filterError = "";
    occurrences = next;
    renderHistory();
  };

  let waiting = 0;
  const review = badge({ label: "", tone: "error" }, { tag: "button", className: "waiting" });
  review.title = "Show the dispatches that need attention";
  review.addEventListener("click", () => filters.set("outcome", "attention"));
  $("history-filter-mount").before(review);
  const showReview = (count = waiting) => {
    waiting = count;
    review.hidden = !waiting || filters.values.outcome === "attention";
    const label = `${waiting} to review`;
    if (review.textContent !== label) review.textContent = label;
  };
  const first = start(load, showReview);
  occurrences = first.occurrences;
  renderChoices(first.schedules);
  renderHistory();
  $("history-more").append(
    button("Show older dispatches", "chevrons-down", async () => {
      requestedLimit = Math.min(limit + 200, MAX_LIMIT);
      await refresh([{ resource: "history" }]);
    }),
  );
}

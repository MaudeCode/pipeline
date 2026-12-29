// @ts-check
// The list-and-detail page: which item is chosen, the URL that holds the choice, history, and what a phone shows.
// Schedules, Runs and Releases each make one of these; none of them keeps a selection of its own.
import { keep, recall } from "../lib/api.js";
import { $, button, transition } from "./elements.js";

/** Whether the detail pane sits beside the list, so something should always be showing in it. */
const wide = () => getComputedStyle(document.documentElement).getPropertyValue("--single-pane").trim() !== "1";

/** The page's split, for the parts of a pane that need it without being handed it. @type {{ back: string, up?: () => Up | null, canPop(): boolean, choose(id: null): void } | null} */
let page = null;

/** The way out of something opened inside a detail pane, back to that pane. @typedef {{ label: string, go: () => void }} Up */

/** The button that returns one level: to the detail pane from something opened inside it, else to the list. The list is on screen beside a wide pane, so there only the first of these shows. */
export const backButton = () => {
  const up = page?.up?.();
  return button(
    up?.label ?? page?.back ?? "Back",
    "arrow-left",
    async () => {
      if (up) up.go();
      else if (page?.canPop()) history.back();
      else page?.choose(null);
    },
    up ? "quiet back up" : "quiet back",
  );
};

/** The narrowest list, and the least room its detail keeps beside it. */
const LIST_MIN = 220;
const DETAIL_MIN = 360;

/** Remembered list width cached in memory so resize events skip localStorage reads and JSON parsing. @type {number | null} */
let rememberedWidth = null;

/**
 * Let the edge between the panes be dragged to resize the list. The width is kept by this browser, so each device
 * has its own; a double tap on the edge returns to the stylesheet's width.
 * @param {HTMLElement} split
 */
function resizable(split) {
  const list = /** @type {HTMLElement} */ (split.querySelector(".list-pane"));
  if (!list.id) list.id = "list-pane";
  const grip = document.createElement("div");
  grip.className = "grip";
  grip.tabIndex = 0;
  grip.setAttribute("role", "separator");
  grip.setAttribute("aria-orientation", "vertical");
  grip.setAttribute("aria-label", "Resize the list");
  grip.setAttribute("aria-controls", list.id);
  grip.title = "Drag or use arrow keys to resize, double tap or Enter to reset";
  list.after(grip);
  /** @param {number} [containerWidth] */
  const maxWidth = (containerWidth = split.clientWidth) => Math.max(LIST_MIN, Math.round(containerWidth - DETAIL_MIN));
  const defaultWidth = () => Math.round(list.getBoundingClientRect().width) || Number.parseInt(getComputedStyle(split).getPropertyValue("--list"), 10) || 300;
  /** @param {number | null} width @param {number} [containerWidth] */
  const set = (width, containerWidth = split.clientWidth) => {
    const max = maxWidth(containerWidth);
    /** @type {number} */
    let current;
    if (width === null) {
      split.style.removeProperty("--list");
      current = Math.min(Math.max(defaultWidth(), LIST_MIN), max);
    } else {
      current = Math.round(Math.min(Math.max(width, LIST_MIN), max));
      split.style.setProperty("--list", `${current}px`);
    }
    grip.setAttribute("aria-valuemin", String(LIST_MIN));
    grip.setAttribute("aria-valuemax", String(max));
    grip.setAttribute("aria-valuenow", String(current));
  };
  /** @param {number | null} width */
  const save = (width) => {
    rememberedWidth = width;
    keep("list.width", width);
  };
  const recalled = recall("list.width");
  rememberedWidth = typeof recalled === "number" && Number.isFinite(recalled) ? recalled : null;
  set(rememberedWidth);
  // A width chosen on a wide window still leaves the detail its room on a narrower one.
  addEventListener("resize", () => set(rememberedWidth));
  document.body.addEventListener("transitionend", (e) => {
    if (e.target === document.body && e.propertyName === "grid-template-columns") set(rememberedWidth);
  });
  grip.addEventListener("keydown", (e) => {
    const containerWidth = split.clientWidth;
    if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
      e.preventDefault();
      const step = e.shiftKey ? 60 : 20;
      const next = Math.round(Math.min(Math.max(list.getBoundingClientRect().width + (e.key === "ArrowRight" ? step : -step), LIST_MIN), maxWidth(containerWidth)));
      set(next, containerWidth);
      save(next);
    } else if (e.key === "Home") {
      e.preventDefault();
      set(LIST_MIN, containerWidth);
      save(LIST_MIN);
    } else if (e.key === "End") {
      e.preventDefault();
      const max = maxWidth(containerWidth);
      set(max, containerWidth);
      save(max);
    } else if (e.key === "Enter") {
      e.preventDefault();
      save(null);
      set(null, containerWidth);
    }
  });
  grip.addEventListener("pointerdown", (down) => {
    down.preventDefault();
    grip.setPointerCapture(down.pointerId);
    grip.classList.add("dragging");
    // The edge keeps its place under the finger: the list grows by as far as the pointer has moved.
    const containerWidth = split.clientWidth;
    const from = list.getBoundingClientRect().width - down.clientX;
    let moved = false;
    /** @type {number | null} */
    let pending = null;
    let frame = 0;
    const flush = () => {
      if (frame) {
        cancelAnimationFrame(frame);
        frame = 0;
      }
      if (pending !== null) {
        set(pending, containerWidth);
        pending = null;
      }
    };
    const move = (/** @type {PointerEvent} */ e) => {
      moved = true;
      pending = from + e.clientX;
      if (!frame) {
        frame = requestAnimationFrame(() => {
          frame = 0;
          if (pending !== null) {
            set(pending, containerWidth);
            pending = null;
          }
        });
      }
    };
    const up = () => {
      flush();
      grip.classList.remove("dragging");
      grip.removeEventListener("pointermove", move);
      grip.removeEventListener("pointerup", up);
      grip.removeEventListener("pointercancel", up);
      // A tap that dragged nothing chose no width, so the stylesheet's stays in charge.
      if (moved) save(list.getBoundingClientRect().width);
    };
    grip.addEventListener("pointermove", move);
    grip.addEventListener("pointerup", up);
    grip.addEventListener("pointercancel", up);
  });
  grip.addEventListener("dblclick", () => (save(null), set(null)));
}

/**
 * @param {object} options
 * @param {string} options.param the URL parameter holding the choice, such as `schedule`
 * @param {string} options.back the back button's name on a phone, such as "Back to schedules"
 * @param {() => void} options.render draws the list and the detail for the current choice
 * @param {(id: string | null, fromHistory: boolean) => void} [options.changed] the choice changed (clicked, or Back and Forward): reset what belonged to the old one, start loading the new. From history the URL's other parameters may have changed too.
 * @param {(id: string | null) => Record<string, string>} [options.params] other parameters the page keeps in its URL
 * @param {() => Up | null} [options.up] the way back to the chosen item while the page shows something inside it
 */
export function splitPage({ param, back, render, changed, params, up }) {
  /** @type {string | null} */
  let selected = new URLSearchParams(location.search).get(param);

  /** List entry URLs seen in this document, keyed by their `railList` token, so Back only pops when the previous entry still holds this list's URL. @type {Map<string, string>} */
  const listUrls = new Map();

  /** Remove detail-navigation flags when updating a list entry in place so a list entry never claims to be a pushed detail. @param {any} state */
  function listState(state) {
    if (!state || (!("railDetail" in state) && !("railFrom" in state))) return state;
    const { railDetail: _, railFrom: __, ...rest } = state;
    return Object.keys(rest).length ? rest : null;
  }

  /** The URL of the list view for the current filters. */
  function listUrl() {
    const url = new URL(location.href);
    url.search = new URLSearchParams(params?.(null)).toString();
    return url.href;
  }

  /** Keep the URL on the choice, so a reload or shared link opens it. @param {boolean} [push] add a history entry, so Back returns to the list on a phone @param {string} [railFrom] */
  function syncUrl(push = false, railFrom) {
    const url = new URL(location.href);
    url.search = new URLSearchParams({ ...params?.(selected), ...(selected ? { [param]: selected } : {}) }).toString();
    if (push && selected !== null) {
      const { railList: _, railFrom: __, ...base } = history.state ?? {};
      const state = railFrom ? { ...base, railDetail: true, railFrom } : { ...base, railDetail: true };
      if (url.href !== location.href) history.pushState(state, "", url);
      return;
    }
    const state = selected === null ? listState(history.state) : history.state;
    if (url.href !== location.href || state !== history.state) history.replaceState(state, "", url);
    if (selected === null && state?.railList) listUrls.set(state.railList, url.href);
  }

  const split = $("split");
  const pane = /** @type {HTMLElement} */ (split.querySelector(".list-pane"));
  const detail = /** @type {HTMLElement} */ (split.querySelector(".detail-pane"));

  /** A newly chosen item starts at its top; beside the list the detail pane scrolls on its own, and it is the same element from one item to the next. */
  const toTop = () => detail.scrollTo(0, 0);

  /** Focus a pane's heading when single-pane navigation moves into it, so focus never drops to `document.body`. @param {HTMLElement} container */
  function focusHeading(container) {
    const heading = /** @type {HTMLElement | null} */ (container.querySelector(".detail-title h2, .page-head h2, h2"));
    if (!heading || !heading.checkVisibility()) return;
    if (!heading.hasAttribute("tabindex")) heading.tabIndex = -1;
    heading.focus({ preventScroll: true });
  }

  /** The activated row and its position before a narrow detail covered the list.
   * @type {{href: string, offset: number, scroll: number} | null} */
  let anchor = null;
  /** Which pane should receive focus after the next single-pane draw. @type {"detail" | "list" | null} */
  let pendingFocus = null;
  function restoreList() {
    if (!anchor || !pane.checkVisibility()) return null;
    const row = Array.from(pane.querySelectorAll("a")).find(a => a.href === anchor?.href) ?? null;
    pane.scrollTop = row ? pane.scrollTop + row.getBoundingClientRect().top - pane.getBoundingClientRect().top - anchor.offset : anchor.scroll;
    anchor = null;
    return row;
  }
  function draw() {
    split.classList.toggle("has-selection", selected !== null);
    render();
    const focusTarget = pendingFocus;
    pendingFocus = null;
    if (selected === null) {
      const row = restoreList();
      if (focusTarget === "list" && !wide()) {
        if (row && row.checkVisibility()) row.focus({ preventScroll: true });
        else focusHeading(pane);
      }
    } else if (focusTarget === "detail" && !wide()) {
      focusHeading(detail);
    }
  }

  /** @param {string | number | null} id @param {boolean} [push] @param {boolean} [animate] false when the list itself is changing under an open control, such as its filter */
  function choose(id, push = false, animate = true) {
    const before = selected;
    /** @type {string | undefined} */
    let railFrom;
    if (push && id !== null && before === null) {
      const from = String(history.state?.railList ?? crypto.randomUUID());
      railFrom = from;
      if (history.state?.railList !== from) history.replaceState({ ...history.state, railList: from }, "");
      listUrls.set(from, location.href);
    }
    selected = id === null ? null : String(id);
    if (!wide()) {
      if (before === null && selected !== null) pendingFocus = "detail";
      else if (before !== null && selected === null) pendingFocus = "list";
    }
    if (selected !== before) toTop();
    changed?.(selected, false);
    syncUrl(push, railFrom);
    // Into an item from the list, or back out to it, is a slide where one pane shows at a time; between items, a fade.
    if (animate) transition(draw, selected === null ? "back" : before === null ? "forward" : undefined);
    else draw();
  }

  page = {
    back,
    up,
    canPop: () => Boolean(history.state?.railDetail && history.state?.railFrom && listUrls.get(history.state.railFrom) === listUrl()),
    choose,
  };
  resizable(split);

  /** The items the page last settled against, in list order. @type {(string | number)[]} */
  let listed = [];
  // A window that becomes wide with nothing chosen (a foldable opened on the list) shows the first item, as a wide one does from the start.
  let wasWide = wide();
  const resized = () => {
    const isWide = wide();
    if (isWide && !wasWide && selected === null && listed.length) choose(listed[0] ?? null, false, false);
    if (isWide && !wasWide) restoreList();
    wasWide = isWide;
  };
  addEventListener("resize", resized);
  addEventListener("scheduler-rail-ready", resized);

  window.addEventListener("popstate", () => {
    const before = selected;
    selected = new URLSearchParams(location.search).get(param);
    if (!wide()) {
      if (before === null && selected !== null) pendingFocus = "detail";
      else if (before !== null && selected === null) pendingFocus = "list";
    }
    if (selected !== before) toTop();
    changed?.(selected, true);
    draw();
  });

  return {
    /** The chosen item's ID, as the URL spells it. */
    get selected() {
      return selected;
    },
    choose,
    syncUrl,
    /** Draw the page for the current choice. */
    render: draw,
    /**
     * Settle the choice against the items that exist: one that is gone falls back to the list, and beside the list
     * the first item shows until one is chosen. True when the choice changed. A phone shows the list alone.
     * @param {(string | number)[]} ids in list order @param {boolean} [complete] false while the list is still loading, so a choice is kept
     */
    settle(ids, complete = true) {
      const before = selected;
      listed = ids;
      if (complete && selected !== null && !ids.some((id) => String(id) === selected)) selected = null;
      if (selected === null && ids.length && wide()) selected = String(ids[0]);
      if (selected !== before) syncUrl();
      return selected !== before;
    },
    /** Make a list row's link choose its item: current when chosen, a plain link when opened in a new tab. @param {HTMLAnchorElement} a @param {string | number} id */
    link(a, id) {
      const url = new URL(location.href);
      url.search = new URLSearchParams({ ...params?.(String(id)), [param]: String(id) }).toString();
      a.href = url.pathname + url.search;
      if (String(id) === selected) a.setAttribute("aria-current", "true");
      a.addEventListener("click", (e) => {
        if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
        e.preventDefault();
        if (!wide()) anchor = { href: a.href, offset: a.getBoundingClientRect().top - pane.getBoundingClientRect().top, scroll: pane.scrollTop };
        choose(id, true);
      });
      return a;
    },
  };
}

// The native rail projects the controls on this document. The web page still owns each action.
const actionSymbols = new Map([["filter", "line.3.horizontal.decrease"], ["add", "plus"], ["github", "arrow.up.right.square"]]);
/** Session storage keys shared with `public/reveal.js` to reset native rail state on sign-in. */
export const REVEAL_KEYS = Object.freeze({ tabs: "scheduler.duo.tabs", related: "scheduler.duo.related" });

/** @typedef {{ url: string, scroll: number, detail: number }} Position */
/** @param {() => Promise<void>} refresh */
export function startRail(refresh) {
  const shell = /** @type {Window & {schedulerDuo?: {version: number, nativeFilters?: boolean, pull?(): Promise<void>, stopPull?(): void, onRefresh?: () => Promise<void>, savePosition?(position: Position): void, onRestore?: (position: Position) => void, publish(state: object): void}, schedulerRail?: (action: string, path: string, context: string, value?: string, revision?: number) => void}} */ (window);
  const bridge = shell.schedulerDuo;
  if (bridge?.version !== 1 || typeof bridge.publish !== "function") return;
  const tabs = Array.from(document.querySelectorAll(".side nav a"), node => /** @type {HTMLAnchorElement} */ (node));
  const current = tabs.find(link => link.hasAttribute("aria-current"));
  if (!current) return;
  // Compact UIKit shows five destinations. Keep both release pages reachable without a More controller.
  const destinations = tabs.filter(a => a.pathname !== "/feature-flags");
  const releases = tabs.filter(a => a.pathname === "/releases" || a.pathname === "/feature-flags");
  if (releases.includes(current)) {
    const nav = document.createElement("nav");
    nav.className = "subnav";
    nav.setAttribute("aria-label", "Releases");
    for (const link of releases) {
      const a = /** @type {HTMLAnchorElement} */ (link.cloneNode(false));
      a.textContent = link.title;
      nav.append(a);
    }
    document.querySelector("main")?.prepend(nav);
  }
  const documentId = crypto.randomUUID();
  const activePanel = () => document.querySelector(".context-menu:popover-open, .popover-panel:popover-open") ?? document.querySelector("dialog[open]");
  const detailOnly = () => !!document.querySelector(".split.has-selection") && !document.querySelector(".list-pane")?.checkVisibility();
  function controls() {
    if (activePanel()) return [];
    return Array.from(document.querySelectorAll("[data-rail-tool]"), node => /** @type {HTMLElement} */ (node)).filter(node =>
      !node.matches(":disabled") && (!node.closest(".page-head") || !detailOnly()) &&
      (!node.closest(".detail-pane") || node.closest(".detail-pane")?.checkVisibility()) &&
      (!(node instanceof HTMLAnchorElement) || /^https?:$/.test(node.protocol)));
  }
  /** @type {{id: string, button: HTMLButtonElement, revision: number} | null} */
  let editor = null;
  if (bridge.pull) {
    bridge.onRefresh = refresh;
    // WebKit scrolls individual panes. Observe the touched pane without consuming taps or pans.
    /** @type {{ pane: Element, x: number, y: number, url: string } | null} */
    let start = null;
    const eligible = () => !document.hidden && !editor && !activePanel();
    const options = { passive: true, capture: true };
    document.addEventListener("touchstart", event => {
      start = null;
      const target = event.target;
      const finger = event.touches[0];
      if (!finger || event.touches.length !== 1 || !(target instanceof Element) ||
          target.closest("pre, .log, button, input, select, textarea, [role=separator]") || !eligible()) return;
      const pane = target.closest(".list-pane, .detail-pane, main");
      if (pane && pane.scrollTop <= 0) start = { pane, x: finger.clientX, y: finger.clientY, url: location.href };
    }, options);
    document.addEventListener("touchend", event => {
      const from = start;
      start = null;
      const finger = event.changedTouches[0];
      if (!from || !finger || event.touches.length || from.url !== location.href || !eligible() ||
          !from.pane.checkVisibility() || from.pane.scrollTop > 0) return;
      const down = finger.clientY - from.y;
      if (down >= 72 && down > 1.5 * Math.abs(finger.clientX - from.x)) void bridge.pull?.();
    }, options);
    document.addEventListener("touchcancel", () => { start = null; }, options);
    const leave = () => { start = null; bridge.stopPull?.(); };
    addEventListener("pagehide", leave);
    document.addEventListener("visibilitychange", () => { if (document.hidden) leave(); });
  }
  // Read the live select elements: their grouped choices can arrive from GitHub after the sheet opens.
  const fields = () => Array.from(editor?.button.popoverTargetElement?.querySelectorAll("input[name], select[name]") ?? [],
    node => /** @type {HTMLInputElement | HTMLSelectElement} */ (node));
  function filterState() {
    if (!editor) return null;
    return { id: editor.id, revision: editor.revision, title: editor.button.dataset.label ?? editor.button.title, fields: fields().map(field => ({
      key: field.name, label: field.labels?.[0]?.textContent ?? field.name, value: field.value,
      placeholder: field instanceof HTMLInputElement ? field.placeholder : null,
      options: field instanceof HTMLSelectElement ? Array.from(field.options, option => ({
        value: option.value, label: option.label,
        group: option.parentElement instanceof HTMLOptGroupElement ? option.parentElement.label : null,
      })) : null,
    })) };
  }
  function state() {
    const panel = activePanel();
    const tools = controls();
    if (editor && !tools.includes(editor.button)) editor = null;
    const actions = tools.map(node => ({
      path: node.dataset.railTool, name: node.dataset.label || node.title,
      symbol: actionSymbols.get(node.dataset.railTool ?? ""), badge: Number(node.dataset.filterCount) || 0,
      ...(node instanceof HTMLAnchorElement && /^https?:$/.test(node.protocol) ? { url: node.href } : {}),
      ...(node.dataset.filterSummary ? { accessibilityValue: node.dataset.filterSummary } : {}),
    }));
    const navBadge = (/** @type {HTMLAnchorElement} */ a) => {
      const node = /** @type {HTMLElement | null} */ (a.querySelector(".nav-count"));
      return Number.parseInt(node?.dataset.count ?? node?.textContent ?? "", 10) || 0;
    };
    const back = !!panel || detailOnly() || !!history.state?.railRelated;
    const detailBack = detailOnly() ? /** @type {HTMLElement | null} */ (document.querySelector(".detail-bar .back")) : null;
    const backLabel = !back ? null : panel ? "Close" : (detailBack?.getAttribute("aria-label") || detailBack?.title || "Back");
    const actionTokens = actions.map(a => `${a.path ?? ""}:${a.badge}:${a.url ?? ""}`).join("\n");
    return {
      tab: current?.pathname === "/feature-flags" ? "/releases" : current?.pathname,
      tabs: destinations.map(a => ({ path: a.pathname, name: a.title, symbol: a.dataset.symbol || undefined, badge: navBadge(a) })),
      filters: filterState(), actions, modal: !!panel, back, backLabel,
      context: `${documentId}\0${location.href}\0${panel?.id ?? ""}\0${actionTokens}`,
    };
  }
  let sent = "";
  let observedURL = "";
  let scheduled = false;
  const publish = () => {
    scheduled = false;
    observedURL = location.href;
    const next = state();
    const json = JSON.stringify(next);
    if (sent === json) return;
    bridge.publish(next);
    savePosition();
    sent = json;
    if (!document.documentElement.dataset.duo) {
      document.documentElement.dataset.duo = "1";
      dispatchEvent(new Event("scheduler-rail-ready"));
    }
  };
  // Save a tab's place only for this web view's signed-in session.
  const places = () => {
    try {
      const parsed = JSON.parse(sessionStorage.getItem(REVEAL_KEYS.tabs) ?? "{}");
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  };
  /** @type {Element | null} */
  let cachedListPane = null;
  /** @type {Element | null} */
  let cachedDetailPane = null;
  const scroller = () => {
    if (cachedListPane && cachedListPane.isConnected !== false) return cachedListPane;
    return (cachedListPane = document.querySelector(".list-pane") ?? document.querySelector("main"));
  };
  let listScroll = places()[current.pathname]?.scroll ?? 0;
  const address = () => location.pathname + location.search;
  const detailPane = () => {
    if (cachedDetailPane && cachedDetailPane.isConnected !== false) return cachedDetailPane;
    return (cachedDetailPane = document.querySelector(".detail-pane"));
  };
  const saved = places()[current.pathname];
  /** @type {Position | null} */
  let restore = saved?.url === address() ? saved : null;
  let pendingList = restore?.scroll ?? 0;
  function position() {
    const pane = scroller();
    const detail = detailPane();
    return { url: address(), scroll: pendingList || (pane?.checkVisibility() ? pane.scrollTop : listScroll),
      detail: detail?.checkVisibility() ? detail.scrollTop : 0 };
  }
  const SCROLL_SAVE_DEBOUNCE_MS = 150;
  /** @type {ReturnType<typeof setTimeout> | null} */
  let scrollTimer = null;
  function cancelScrollSave() {
    if (scrollTimer !== null) {
      clearTimeout(scrollTimer);
      scrollTimer = null;
    }
  }
  function savePosition() {
    cancelScrollSave();
    if (restore && restore.url !== address()) restore = null;
    bridge?.savePosition?.(restore ?? position());
  }
  function flushScrollSave() {
    if (scrollTimer === null) return;
    savePosition();
  }
  document.addEventListener("scroll", event => {
    const pane = scroller();
    if (pane && event.target === pane) listScroll = pane.scrollTop;
    else {
      const detail = cachedDetailPane && cachedDetailPane.isConnected !== false
        ? cachedDetailPane
        : (event.target instanceof Element && event.target.matches(".detail-pane") ? detailPane() : null);
      if (!detail || event.target !== detail) return;
    }
    cancelScrollSave();
    scrollTimer = setTimeout(() => {
      scrollTimer = null;
      savePosition();
    }, SCROLL_SAVE_DEBOUNCE_MS);
  }, { passive: true, capture: true });
  const remember = () => {
    const all = places();
    all[current.pathname] = position();
    try {
      sessionStorage.setItem(REVEAL_KEYS.tabs, JSON.stringify(all));
    } catch {}
  };
  /** Whether a scrollable pane has rendered content rather than an idle, empty, or skeleton placeholder.
   * @param {Element} pane */
  function paneReady(pane) {
    if (pane.clientHeight <= 0 || pane.matches(".idle") || pane.querySelector(".skeleton, [aria-busy='true']:not(button)")) return false;
    if (pane.matches(".list-pane")) {
      return Boolean(pane.querySelector("ul.pick-list > li, .empty:not([hidden]), .field-error:not([hidden]), .error:not([hidden])"));
    }
    if (pane.matches(".detail-pane")) {
      const release = pane.querySelector("#release");
      return release ? !release.hasAttribute("hidden") : pane.childElementCount > 0;
    }
    return Boolean(pane.querySelector(
      "li, .empty:not([hidden]), .error:not([hidden]), .block:not([hidden]), #webhook:not([hidden]), #w-relay:not([hidden]), #c-apple > *, #c-kanvil > *"
    ));
  }
  /** Restore a pane's scroll offset; returns true once settled at `target` or clamped at the end of rendered content.
   * @param {Element} pane @param {number} target */
  function applyScroll(pane, target) {
    pane.scrollTop = target;
    if (Math.abs(pane.scrollTop - target) < 1) return true;
    return paneReady(pane) && pane.scrollTop >= Math.max(0, pane.scrollHeight - pane.clientHeight) - 1;
  }
  function restoreScroll() {
    // On a phone the list becomes visible only after Back removes the detail from the URL.
    let settled = false;
    const list = scroller();
    if (pendingList && list?.checkVisibility() && applyScroll(list, pendingList)) {
      pendingList = 0;
      listScroll = list.scrollTop;
      settled = true;
    }
    if (restore && restore.url === address()) {
      const detail = detailPane();
      if (!restore.detail) {
        restore = null;
        settled = true;
      } else if (detail?.checkVisibility() && applyScroll(detail, restore.detail)) {
        restore = null;
        settled = true;
      }
    }
    if (settled) savePosition();
  }
  if (bridge.savePosition) bridge.onRestore = saved => {
    if (saved.url !== address()) return;
    pendingList = listScroll = saved.scroll;
    restore = saved;
    restoreScroll();
  };
  document.addEventListener("pointerdown", () => {
    if (scroller()?.checkVisibility()) pendingList = 0;
    restore = null;
  });
  try {
    if (sessionStorage.getItem(REVEAL_KEYS.related) === location.pathname + location.search) {
      history.replaceState({ ...history.state, railRelated: true }, "");
    }
    sessionStorage.removeItem(REVEAL_KEYS.related);
  } catch {}
  document.addEventListener("click", event => {
    const a = event.target instanceof Element ? event.target.closest("a") : null;
    if (!event.defaultPrevented && !event.metaKey && !event.ctrlKey && !event.shiftKey && a?.origin === location.origin &&
        a.pathname !== location.pathname && !a.target && !a.closest(".side, .subnav")) {
      try {
        sessionStorage.setItem(REVEAL_KEYS.related, a.pathname + a.search);
      } catch {}
    }
  });
  addEventListener("pagehide", () => { flushScrollSave(); cancelScrollSave(); remember(); editor = null; });
  document.addEventListener("visibilitychange", () => { if (document.hidden) flushScrollSave(); });
  addEventListener("popstate", () => { editor = null; publish(); });
  shell.schedulerRail = (action, path, context, value, revision = 0) => {
    // Filter changes rewrite the URL. Bind edits to this opening of the sheet across those URL changes.
    if (action === "setFilter" || action === "closeFilters") {
      if (!editor || editor.id !== context) return;
      if (action === "closeFilters") editor = null;
      else if (typeof value === "string" && Number.isSafeInteger(revision) && revision > editor.revision) {
        editor.revision = revision;
        const field = fields().find(f => f.name === path);
        if (field && (!(field instanceof HTMLSelectElement) || Array.from(field.options).some(o => o.value === value))) {
          field.value = value;
          field.dispatchEvent(new Event(field instanceof HTMLSelectElement ? "change" : "input", { bubbles: true }));
        }
      }
      publish();
      return;
    }
    const next = state();
    if (context !== next.context) { publish(); return; }
    if (action === "back" && next.back) {
      const panel = activePanel();
      if (panel instanceof HTMLDialogElement) panel.requestClose();
      else if (panel instanceof HTMLElement) panel.hidePopover();
      else if (history.state?.railDetail || history.state?.railRelated) history.back();
      else /** @type {HTMLButtonElement | null} */ (document.querySelector(".detail-bar .back"))?.click();
    } else if (action === "navigate" && !next.modal && path !== current.pathname) {
      const target = tabs.find(a => a.pathname === path);
      if (!target) return;
      const allowed = new Set([target.pathname, ...(target.dataset.settingsRoot?.split(/\s+/).filter(Boolean) ?? [])]);
      const url = new URL(places()[path]?.url ?? path, location.origin);
      if (url.origin === location.origin && allowed.has(url.pathname)) location.assign(url);
    } else if (action === "openAction") {
      const control = controls().find(node => node.dataset.railTool === path);
      if (path === "filter" && bridge.nativeFilters && control instanceof HTMLButtonElement && control.popoverTargetElement) {
        editor = { id: crypto.randomUUID(), button: control, revision: 0 };
        sent = "";
        publish();
      } else control?.click();
    }
  };
  publish();
  function schedule() {
    if (scheduled) return;
    scheduled = true;
    // Rail actions must be current before the next input task, even between frames.
    queueMicrotask(() => { if (scheduled) publish(); });
  }
  /** Only controls, tab badges, open panels and changes to the active filter sheet affect the rail.
   * @param {MutationRecord} mutation */
  function relevant(mutation) {
    const target = mutation.target;
    if (!(target instanceof Element)) return false;
    if (target.closest(".side nav") || editor?.button.popoverTargetElement?.contains(target)) return true;
    if (mutation.type === "attributes") {
      return mutation.attributeName === "open" || target.matches(".split, .detail-pane, [data-rail-tool], .detail-bar .back");
    }
    if (target.closest("[data-rail-tool]")) return true;
    // Text updates, including every duration tick, cannot add or remove a tool.
    for (const nodes of [mutation.addedNodes, mutation.removedNodes]) {
      for (const node of nodes) {
        if (!(node instanceof Element)) continue;
        const selector = "[data-rail-tool], dialog[open], .detail-bar .back";
        if (node.matches(selector) || (node.childElementCount && node.querySelector(selector))) return true;
      }
    }
    return false;
  }
  new MutationObserver(records => {
    if (restore || pendingList) restoreScroll();
    if (observedURL !== location.href || records.some(relevant)) schedule();
  }).observe(document.body, {
    childList: true, subtree: true, attributes: true,
    attributeFilter: ["open", "hidden", "aria-busy", "class", "href", "disabled", "data-filter-count", "data-filter-summary", "data-rail-tool", "title", "data-label", "aria-label"],
  });
  document.addEventListener("toggle", publish, true);
  addEventListener("resize", () => { restoreScroll(); schedule(); });
  addEventListener("pageshow", () => { sent = ""; publish(); restoreScroll(); });
}

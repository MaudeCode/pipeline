// @ts-check
// One shared right-click, long-press and keyboard context menu across the site.
import { copyText, el, externalLink, safeUrl, svgIcon } from "./elements.js";
import { notify } from "./notify.js";

/** @typedef {import("./elements.js").Action} Action */
/** @typedef {(Action | null | undefined | false)[]} ActionGroup */
/** @typedef {() => ActionGroup[]} ActionGroups */

/** Registered context menu providers, keyed by DOM element so rebuilt rows clean up automatically. @type {WeakMap<Element, ActionGroups>} */
const menus = new WeakMap();

/** Currently running menu actions, keyed by stable owner + label so an in-flight action cannot be started again. @type {Set<string>} */
const inFlight = new Set();

const EDGE = 8;
const SHEET_WIDTH = 640;
const LONG_PRESS_MS = 500;
const MOVE_LIMIT = 10;
const SWALLOW_CLICK_MS = 500;
const SUPPRESS_CONTEXT_MENU_MS = 1000;
const NON_TEXT_INPUTS = new Set(["checkbox", "radio", "button", "submit", "reset", "range", "color", "file", "image"]);

/** @type {HTMLDivElement | null} */
let menu = null;
let listenersInstalled = false;
let suppressContextMenu = false;
let suppressTouchContextMenu = false;
/** @type {ReturnType<typeof setTimeout> | null} */
let touchContextMenuTimer = null;
let swallowClick = false;
/** @type {ReturnType<typeof setTimeout> | null} */
let swallowClickTimer = null;
let swallowTouchEnd = false;
let openedByKeyboard = false;
/** Active touch pointer IDs, so a second finger cancels a pending long press. @type {Set<number>} */
const activeTouchPointers = new Set();
/** @type {{ pointerId: number, target: EventTarget | null, owner: Element, provider: ActionGroups, x: number, y: number, timer: ReturnType<typeof setTimeout> } | null} */
let pendingPress = null;
/** Pointer ID of the touch press that opened the current menu, whose lift must not activate anything. @type {number | null} */
let longPressPointerId = null;
/** macOS WebKit auto-selects the word under the pointer between pointerdown and contextmenu; sample selection before that happens. */
let rightClickTracked = false;
let rightClickHadSelection = false;
/** @type {{ x: number, y: number, anchor?: DOMRect } | null} */
let openAnchor = null;

/**
 * Snapshot of the focused element before the menu opened, so focus returns to it even when a live refresh
 * replaces its DOM node meanwhile.
 * @typedef {object} FocusBookmark
 * @property {HTMLElement} el
 * @property {string | null} id
 * @property {string} tag
 * @property {string | null} href
 * @property {string | null} ariaLabel
 * @property {string} text
 * @property {string | null} containerId
 * @property {number} index
 */
/** @type {FocusBookmark | null} */
let focusBookmark = null;
/** Scroll positions of `owner`'s ancestors at the instant the menu opened, so a queued browser `scroll` from scrolling the target into view just before right-click does not immediately dismiss the new menu. @type {Map<EventTarget, { top: number, left: number }>} */
let openScrollPositions = new Map();

/** Whether `target` is an editable text field where the browser's own context menu must open. @param {EventTarget | null} target */
function isEditable(target) {
  if (!(target instanceof Element)) return false;
  if (target instanceof HTMLElement && target.isContentEditable) return true;
  const field = target.closest("input, textarea, [contenteditable]");
  if (!field) return false;
  if (field instanceof HTMLInputElement) return !NON_TEXT_INPUTS.has(field.type);
  if (field instanceof HTMLTextAreaElement) return true;
  return field instanceof HTMLElement && field.isContentEditable;
}

/** Whether `target` is a log block whose native long-press selection must be preserved on touch. @param {EventTarget | null} target */
function isLog(target) {
  return target instanceof Element && Boolean(target.closest("pre, .log"));
}

/** Whether `target` is a split-pane resize handle that owns touch dragging. @param {EventTarget | null} target */
function isGrip(target) {
  return target instanceof Element && Boolean(target.closest(".grip, [role='separator']"));
}

/** Whether `target` sits inside a non-empty text selection where the browser's own menu must open. @param {EventTarget | null} target */
function hasSelectedText(target) {
  const sel = window.getSelection?.();
  if (!sel || sel.isCollapsed || !sel.toString().length) return false;
  if (target instanceof Node) return sel.containsNode(target, true);
  return true;
}

/** Nearest registered `contextMenu` owner starting at `node`. @param {EventTarget | null} node */
function findOwner(node) {
  /** @type {Element | null} */
  let cur = node instanceof Element ? node : node instanceof Node ? node.parentElement : null;
  while (cur) {
    const provider = menus.get(cur);
    if (provider) return { owner: cur, provider };
    cur = cur.parentElement;
  }
  return null;
}

/** Nearest link with a valid http(s) URL at the pointer or on the owner itself. @param {EventTarget | null} target @param {Element} owner */
function findLink(target, owner) {
  const origin = target instanceof Element ? target : target instanceof Node ? target.parentElement : null;
  const found = origin?.closest("a[href]") ?? (owner instanceof HTMLAnchorElement && owner.hasAttribute("href") ? owner : null);
  if (!(found instanceof HTMLAnchorElement)) return null;
  const parsed = safeUrl(found.getAttribute("href") ?? "");
  return parsed ? parsed.href : null;
}

/** Stable identity for an owner + action so reopening the menu while an async action runs keeps it disabled. @param {Element} owner @param {Action} action */
function actionKey(owner, action) {
  const ownerId = (owner instanceof HTMLElement && owner.dataset.menuKey)
    || owner.id
    || (owner instanceof HTMLAnchorElement ? owner.getAttribute("href") : null)
    || owner.getAttribute("aria-label")
    || owner.textContent?.trim().slice(0, 80)
    || owner.tagName;
  return `${ownerId}::${action.label}`;
}

/** Capture enough identity about `target` to focus its rebuilt replacement after a live refresh. @param {HTMLElement} target @returns {FocusBookmark} */
function captureFocus(target) {
  const id = target.id || null;
  const tag = target.tagName;
  const href = target instanceof HTMLAnchorElement ? target.getAttribute("href") : null;
  const ariaLabel = target.getAttribute("aria-label");
  const text = target.textContent?.trim() ?? "";
  const container = target.parentElement?.closest("[id]") ?? null;
  const containerId = container?.id || null;
  const root = container ?? document.body;
  const matches = matchingCandidates(root, { tag, href, ariaLabel, text });
  const index = Math.max(0, matches.indexOf(target));
  return { el: target, id, tag, href, ariaLabel, text, containerId, index };
}

/** Candidate elements in `root` matching a captured focus bookmark. @param {ParentNode} root @param {{ tag: string, href: string | null, ariaLabel: string | null, text: string }} spec */
function matchingCandidates(root, spec) {
  return Array.from(root.querySelectorAll(spec.tag.toLowerCase())).filter((node) => {
    if (!(node instanceof HTMLElement)) return false;
    if (spec.href !== null) return node.getAttribute("href") === spec.href;
    if (spec.ariaLabel !== null) return node.getAttribute("aria-label") === spec.ariaLabel;
    return (node.textContent?.trim() ?? "") === spec.text;
  });
}

/** Whether `node` can visibly accept focus. @param {HTMLElement | null} node */
function canFocus(node) {
  if (!node || !node.isConnected) return false;
  if ("disabled" in node && /** @type {HTMLButtonElement} */ (node).disabled) return false;
  return typeof node.checkVisibility !== "function" || node.checkVisibility({ visibilityProperty: true });
}

/** Restore focus to the captured trigger, or to its rebuilt equivalent if a live refresh replaced it. @param {FocusBookmark | null} saved */
function restoreFocus(saved) {
  if (!saved) return;
  if (canFocus(saved.el)) {
    saved.el.focus({ preventScroll: true });
    return;
  }
  if (saved.id) {
    const byId = document.getElementById(saved.id);
    if (canFocus(byId)) {
      /** @type {HTMLElement} */ (byId).focus({ preventScroll: true });
      return;
    }
  }
  const container = saved.containerId ? document.getElementById(saved.containerId) : null;
  for (const root of container ? [container, document.body] : [document.body]) {
    const candidates = matchingCandidates(root, saved);
    const picked = candidates[saved.index] ?? candidates[0] ?? null;
    if (picked instanceof HTMLElement && canFocus(picked)) {
      picked.focus({ preventScroll: true });
      return;
    }
  }
}

/** Enabled menu items inside the shared menu. @returns {HTMLElement[]} */
function enabledItems() {
  if (!menu) return [];
  return Array.from(menu.querySelectorAll('[role="menuitem"]:not([aria-disabled="true"])')).filter(
    (node) => node instanceof HTMLElement,
  );
}

/** Normalize groups: drop empty entries/groups, prepend link actions, and place dangerous actions last. @param {ActionGroup[]} rawGroups @param {string | null} linkHref @returns {Action[][]} */
function normalizeGroups(rawGroups, linkHref) {
  /** @type {Action[][]} */
  const normal = [];
  /** @type {Action[]} */
  const dangerous = [];
  for (const group of rawGroups) {
    if (!Array.isArray(group)) continue;
    /** @type {Action[]} */
    const safe = [];
    for (const action of group) {
      if (!action) continue;
      if (action.danger) dangerous.push(action);
      else safe.push(action);
    }
    if (safe.length) normal.push(safe);
  }
  if (!normal.length && !dangerous.length) return [];
  if (linkHref) {
    normal.unshift([
      { label: "Open in new tab", icon: "external-link", href: linkHref, newTab: true },
      {
        label: "Copy link",
        icon: "link",
        run: async () => {
          if (!(await copyText(linkHref))) throw new Error("Could not copy link");
          notify("Copied link");
        },
      },
    ]);
  }
  if (dangerous.length) normal.push(dangerous);
  return normal;
}

/** Update any open menu item bound to `key` when its in-flight action finishes. @param {string} key */
function refreshRunningItem(key) {
  if (!menu || !menu.matches(":popover-open")) return;
  for (const node of menu.querySelectorAll('[role="menuitem"]')) {
    if (!(node instanceof HTMLElement) || node.dataset.actionKey !== key) continue;
    node.removeAttribute("aria-busy");
    if (node.dataset.staticDisabled !== "true") node.removeAttribute("aria-disabled");
  }
}

/** Build one `menuitem` node for `action`. @param {Element} owner @param {Action} action */
function buildItem(owner, action) {
  const key = actionKey(owner, action);
  const running = inFlight.has(key);
  const disabled = Boolean(action.disabled) || running;
  /** @type {HTMLButtonElement | HTMLAnchorElement} */
  let item;
  if (action.href !== undefined) {
    const parsed = safeUrl(action.href);
    const external = Boolean(action.newTab || (parsed && parsed.origin !== location.origin));
    const a = external ? externalLink(action.href, "") : el("a");
    if (!external && parsed) a.href = action.href;
    if (disabled || !parsed) a.removeAttribute("href");
    if (!parsed) a.setAttribute("aria-disabled", "true");
    a.addEventListener("click", (event) => {
      if (a.getAttribute("aria-disabled") === "true") {
        event.preventDefault();
        return;
      }
      // Close after allowing the browser to follow the link or open the new tab.
      closeMenu({ restoreFocus: external && openedByKeyboard });
    });
    item = a;
  } else {
    const b = el("button");
    b.type = "button";
    b.addEventListener("click", () => {
      if (b.getAttribute("aria-disabled") === "true" || inFlight.has(key)) return;
      inFlight.add(key);
      closeMenu({ restoreFocus: openedByKeyboard });
      void (async () => {
        try {
          await action.run?.();
        } catch (err) {
          notify(err instanceof Error && err.message ? err.message : String(err), true);
        } finally {
          inFlight.delete(key);
          refreshRunningItem(key);
        }
      })();
    });
    item = b;
  }
  item.setAttribute("role", "menuitem");
  item.tabIndex = -1;
  item.dataset.actionKey = key;
  if (action.disabled) item.dataset.staticDisabled = "true";
  if (action.danger) item.classList.add("danger");
  if (action.active) item.classList.add("active");
  if (disabled) item.setAttribute("aria-disabled", "true");
  if (running) item.setAttribute("aria-busy", "true");
  item.append(svgIcon(action.icon), el("span", action.label));
  return item;
}

/** Ensure the shared menu popover element exists and sits inside the active modal dialog or body. */
function ensureMenu() {
  if (!menu) {
    menu = el("div", undefined, "context-menu");
    menu.id = "context-menu";
    menu.popover = "manual";
    menu.setAttribute("role", "menu");
    menu.tabIndex = -1;
    menu.addEventListener("toggle", (event) => {
      if (/** @type {ToggleEvent} */ (event).newState === "closed" && !isOpen() && (openAnchor || dialogObserver)) {
        closeMenu({ restoreFocus: false });
      }
    });
    menu.addEventListener("pointermove", (event) => {
      if (event.pointerType !== "mouse" || !menu) return;
      const item = event.target instanceof Element ? event.target.closest('[role="menuitem"]') : null;
      if (item instanceof HTMLElement && item.getAttribute("aria-disabled") !== "true" && document.activeElement !== item) {
        item.focus({ preventScroll: true });
      }
    });
    menu.addEventListener("pointerleave", (event) => {
      if (event.pointerType !== "mouse" || !menu) return;
      if (document.activeElement !== menu && menu.contains(document.activeElement)) {
        menu.focus({ preventScroll: true });
      }
    });
  }
  const parent = Array.from(document.querySelectorAll("dialog:modal")).at(-1) ?? document.body;
  if (menu.parentElement !== parent) parent.append(menu);
  return menu;
}

/** Height reserved at the bottom edge by the browser's bottom tab bar, or 0 when absent or in the Duo app. */
function bottomInset() {
  if (document.documentElement.dataset.duo) return 0;
  const side = document.querySelector(".side");
  if (!(side instanceof HTMLElement)) return 0;
  const rect = side.getBoundingClientRect();
  if (rect.height > 0 && rect.width > rect.height && rect.top >= window.innerHeight - rect.height - 2) {
    return Math.max(0, Math.round(window.innerHeight - rect.top));
  }
  return 0;
}

/** Place the open menu as a bottom sheet under 640 px wide, or anchored inside the viewport when wider. */
function positionMenu() {
  if (!menu || !openAnchor || !menu.matches(":popover-open")) return;
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const insetBottom = bottomInset();
  const sheet = vw <= SHEET_WIDTH;
  menu.classList.toggle("sheet", sheet);
  if (sheet) {
    const topGap = vh <= 480 ? EDGE : 24;
    const maxH = Math.max(0, vh - insetBottom - topGap);
    menu.style.removeProperty("left");
    menu.style.removeProperty("top");
    menu.style.removeProperty("transform-origin");
    menu.style.setProperty("--menu-bottom", `${insetBottom}px`);
    menu.style.setProperty("--menu-max", `${Math.floor(maxH)}px`);
    return;
  }
  menu.style.removeProperty("--menu-bottom");
  const usableBottom = vh - insetBottom;
  const maxH = Math.max(0, usableBottom - 2 * EDGE);
  menu.style.setProperty("--menu-max", `${Math.floor(maxH)}px`);
  const width = menu.offsetWidth;
  const height = menu.offsetHeight;
  let left;
  let top;
  let flippedX = false;
  let flippedY = false;

  if (openAnchor.anchor) {
    const r = openAnchor.anchor;
    left = r.left + width <= vw - EDGE ? r.left : vw - EDGE - width;
    if (r.bottom + 4 + height <= usableBottom - EDGE) {
      top = r.bottom + 4;
    } else if (r.top - 4 - height >= EDGE) {
      top = r.top - 4 - height;
      flippedY = true;
    } else {
      top = Math.max(EDGE, usableBottom - EDGE - height);
    }
  } else {
    const { x, y } = openAnchor;
    if (x + width <= vw - EDGE) {
      left = x;
    } else {
      left = x - width;
      flippedX = true;
    }
    if (y + height <= usableBottom - EDGE) {
      top = y;
    } else if (y - height >= EDGE) {
      top = y - height;
      flippedY = true;
    } else {
      top = Math.max(EDGE, Math.min(y, usableBottom - EDGE - height));
    }
  }

  left = Math.max(EDGE, Math.min(left, vw - width - EDGE));
  top = Math.max(EDGE, Math.min(top, usableBottom - height - EDGE));
  menu.style.left = `${Math.round(left)}px`;
  menu.style.top = `${Math.round(top)}px`;
  menu.style.transformOrigin = `${flippedX ? "right" : "left"} ${flippedY ? "bottom" : "top"}`;
}

/** Whether the shared menu is currently open. */
function isOpen() {
  return Boolean(menu && menu.matches(":popover-open"));
}

/** Whether `event` landed inside the open menu box (excluding its backdrop). @param {Event} event */
function isInsideMenu(event) {
  if (!menu) return false;
  const target = event.target instanceof Node ? event.target : null;
  if (!target || !menu.contains(target)) return false;
  if (target === menu && "clientX" in event && "clientY" in event) {
    const ptr = /** @type {PointerEvent | MouseEvent} */ (event);
    if (Number.isFinite(ptr.clientX) && Number.isFinite(ptr.clientY)) {
      const r = menu.getBoundingClientRect();
      return ptr.clientX >= r.left && ptr.clientX <= r.right && ptr.clientY >= r.top && ptr.clientY <= r.bottom;
    }
  }
  return true;
}

function clearSwallowClick() {
  swallowClick = false;
  if (swallowClickTimer !== null) {
    clearTimeout(swallowClickTimer);
    swallowClickTimer = null;
  }
}

function armSwallowClick() {
  clearSwallowClick();
  swallowClick = true;
  swallowClickTimer = setTimeout(() => {
    swallowClick = false;
    swallowClickTimer = null;
  }, SWALLOW_CLICK_MS);
}

function clearSuppressTouchContextMenu() {
  suppressTouchContextMenu = false;
  if (touchContextMenuTimer !== null) {
    clearTimeout(touchContextMenuTimer);
    touchContextMenuTimer = null;
  }
}

function armSuppressTouchContextMenu() {
  clearSuppressTouchContextMenu();
  suppressTouchContextMenu = true;
  touchContextMenuTimer = setTimeout(() => {
    suppressTouchContextMenu = false;
    touchContextMenuTimer = null;
  }, SUPPRESS_CONTEXT_MENU_MS);
}

function cancelPendingPress() {
  if (!pendingPress) return;
  clearTimeout(pendingPress.timer);
  pendingPress.owner.removeAttribute("data-long-pressing");
  pendingPress = null;
  window.removeEventListener("scroll", onPendingPressScroll, { capture: true });
}

function onPendingPressScroll() {
  cancelPendingPress();
}

function hasTouchPressActive() {
  return activeTouchPointers.size > 0 || pendingPress !== null || longPressPointerId !== null;
}

/** @param {PointerEvent} event */
function onPointerDown(event) {
  clearSwallowClick();
  swallowTouchEnd = false;
  clearSuppressTouchContextMenu();
  const isTouch = event.pointerType === "touch";
  if (isTouch) {
    activeTouchPointers.add(event.pointerId);
    if (activeTouchPointers.size > 1) cancelPendingPress();
  }
  const secondary = !isTouch && (event.button === 2 || (event.button === 0 && event.ctrlKey));
  if (secondary) {
    rightClickTracked = true;
    rightClickHadSelection = hasSelectedText(event.target);
    return;
  }
  rightClickTracked = false;
  rightClickHadSelection = false;
  if (isOpen() && menu) {
    if (isInsideMenu(event)) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    armSwallowClick();
    if (isTouch) swallowTouchEnd = true;
    closeMenu({ restoreFocus: false });
    return;
  }
  if (!isTouch || activeTouchPointers.size !== 1) return;
  if (isEditable(event.target) || isLog(event.target) || isGrip(event.target) || hasSelectedText(event.target)) return;
  const match = findOwner(event.target);
  if (!match) return;
  cancelPendingPress();
  const { pointerId, clientX: x, clientY: y, target } = event;
  match.owner.setAttribute("data-long-pressing", "");
  window.addEventListener("scroll", onPendingPressScroll, { capture: true, passive: true });
  pendingPress = {
    pointerId,
    target,
    owner: match.owner,
    provider: match.provider,
    x,
    y,
    timer: setTimeout(() => {
      const press = pendingPress;
      cancelPendingPress();
      if (!press || activeTouchPointers.size !== 1 || !activeTouchPointers.has(press.pointerId)) return;
      if (!press.owner.isConnected || hasSelectedText(press.target)) return;
      if (openMenu(press.owner, press.provider, press.target, { x: press.x, y: press.y }, false)) {
        window.getSelection?.()?.removeAllRanges();
        longPressPointerId = press.pointerId;
        swallowTouchEnd = true;
        armSwallowClick();
        armSuppressTouchContextMenu();
      }
    }, LONG_PRESS_MS),
  };
}

/** @param {PointerEvent} event */
function onPointerMove(event) {
  if (!pendingPress || event.pointerType !== "touch" || event.pointerId !== pendingPress.pointerId) return;
  if (Math.hypot(event.clientX - pendingPress.x, event.clientY - pendingPress.y) > MOVE_LIMIT) {
    cancelPendingPress();
  }
}

/** @param {Event} event */
function onOutsideMouseOrPointerUp(event) {
  if (event.type === "pointerup" || event.type === "pointercancel") {
    const ptr = /** @type {PointerEvent} */ (event);
    if (ptr.pointerType === "touch") {
      activeTouchPointers.delete(ptr.pointerId);
      if (pendingPress && pendingPress.pointerId === ptr.pointerId) cancelPendingPress();
      if (longPressPointerId !== null && ptr.pointerId === longPressPointerId) {
        longPressPointerId = null;
        event.preventDefault();
        event.stopImmediatePropagation();
        return;
      }
    }
  }
  if (!swallowClick) return;
  event.preventDefault();
  event.stopImmediatePropagation();
}

/** @param {TouchEvent} event */
function onTouchStart(event) {
  if (event.touches.length > 1) cancelPendingPress();
}

/** @param {TouchEvent} event */
function onTouchEnd(event) {
  if (swallowTouchEnd || longPressPointerId !== null) {
    if (event.type === "touchend" && event.cancelable) event.preventDefault();
    if (event.touches.length === 0) swallowTouchEnd = false;
  }
  if (event.touches.length === 0) {
    cancelPendingPress();
    activeTouchPointers.clear();
    longPressPointerId = null;
  }
}

/** @param {Event} event */
function onOutsideClick(event) {
  if (swallowClick) {
    clearSwallowClick();
    event.preventDefault();
    event.stopImmediatePropagation();
    return;
  }
  if (!isOpen() || !menu) return;
  if (isInsideMenu(event)) return;
  event.preventDefault();
  event.stopImmediatePropagation();
  closeMenu({ restoreFocus: false });
}

/** @type {MutationObserver | null} */
let dialogObserver = null;

/** @param {Event} event */
function onScroll(event) {
  if (!isOpen() || !menu) return;
  if (event.target === menu || (event.target instanceof Node && menu.contains(event.target))) return;
  if (event.isTrusted && event.target instanceof Element) {
    const prev = openScrollPositions.get(event.target);
    if (prev && event.target.scrollTop === prev.top && event.target.scrollLeft === prev.left) {
      openScrollPositions.delete(event.target);
      return;
    }
  }
  closeMenu({ restoreFocus: false });
}

function onHistoryOrLeave() {
  cancelPendingPress();
  activeTouchPointers.clear();
  longPressPointerId = null;
  if (isOpen()) closeMenu({ restoreFocus: false });
}

function onResize() {
  if (isOpen()) positionMenu();
}

function attachOpenWatchers() {
  window.addEventListener("scroll", onScroll, { capture: true, passive: true });
  window.addEventListener("popstate", onHistoryOrLeave);
  window.addEventListener("hashchange", onHistoryOrLeave);
  window.addEventListener("pagehide", onHistoryOrLeave);
  window.addEventListener("resize", onResize);
  if (!dialogObserver) {
    dialogObserver = new MutationObserver((records) => {
      if (!isOpen()) return;
      if (records.some((r) => r.target instanceof HTMLDialogElement && r.target.open)) {
        closeMenu({ restoreFocus: false });
      }
    });
    dialogObserver.observe(document.body, { subtree: true, attributeFilter: ["open"] });
  }
}

function detachOpenWatchers() {
  window.removeEventListener("scroll", onScroll, { capture: true });
  window.removeEventListener("popstate", onHistoryOrLeave);
  window.removeEventListener("hashchange", onHistoryOrLeave);
  window.removeEventListener("pagehide", onHistoryOrLeave);
  window.removeEventListener("resize", onResize);
  dialogObserver?.disconnect();
  dialogObserver = null;
}

/** Close the shared context menu if open. @param {{ restoreFocus?: boolean }} [options] */
function closeMenu({ restoreFocus: shouldRestore = false } = {}) {
  const saved = focusBookmark;
  focusBookmark = null;
  openAnchor = null;
  openedByKeyboard = false;
  openScrollPositions = new Map();
  detachOpenWatchers();
  menu?.classList.remove("sheet");
  menu?.style.removeProperty("--menu-bottom");
  if (menu?.matches(":popover-open")) menu.hidePopover();
  if (shouldRestore) restoreFocus(saved);
}

/**
 * Open the shared menu for `owner` at `anchor`. Returns true when opened.
 * @param {Element} owner
 * @param {ActionGroups} provider
 * @param {EventTarget | null} originTarget
 * @param {{ x: number, y: number, anchor?: DOMRect }} anchor
 * @param {boolean} keyboard
 */
function openMenu(owner, provider, originTarget, anchor, keyboard) {
  cancelPendingPress();
  const linkHref = findLink(originTarget, owner);
  const groups = normalizeGroups(provider(), linkHref);
  if (!groups.length) {
    closeMenu({ restoreFocus: false });
    return false;
  }

  const returnTarget = keyboard
    ? (document.activeElement instanceof HTMLElement && document.activeElement !== document.body
        ? document.activeElement
        : owner instanceof HTMLElement
          ? owner
          : null)
    : (document.activeElement instanceof HTMLElement && document.activeElement !== document.body ? document.activeElement : null);

  if (isOpen()) closeMenu({ restoreFocus: false });

  const node = ensureMenu();
  /** @type {Node[]} */
  const children = [];
  for (let i = 0; i < groups.length; i++) {
    if (i > 0) {
      const sep = el("hr");
      sep.setAttribute("role", "separator");
      children.push(sep);
    }
    for (const action of groups[i] ?? []) children.push(buildItem(owner, action));
  }
  node.replaceChildren(...children);
  node.scrollTop = 0;

  focusBookmark = returnTarget ? captureFocus(returnTarget) : null;
  openedByKeyboard = keyboard;
  openAnchor = anchor;
  openScrollPositions = new Map();
  for (let cur = owner.parentElement; cur; cur = cur.parentElement) {
    openScrollPositions.set(cur, { top: cur.scrollTop, left: cur.scrollLeft });
  }
  for (const pane of document.querySelectorAll("main, .list-pane, .detail-pane")) {
    if (!openScrollPositions.has(pane)) openScrollPositions.set(pane, { top: pane.scrollTop, left: pane.scrollLeft });
  }

  node.showPopover();
  positionMenu();
  attachOpenWatchers();

  if (keyboard) {
    const first = enabledItems()[0];
    if (first) focusMenuItem(first);
    else node.focus({ preventScroll: true });
  } else {
    node.focus({ preventScroll: true });
  }
  return true;
}

/** Focus `item` without scrolling the page, revealing it within `menu` when the menu overflows. @param {HTMLElement | undefined} item */
function focusMenuItem(item) {
  if (!item || !menu) return;
  item.focus({ preventScroll: true });
  if (menu.scrollHeight <= menu.clientHeight) return;
  const itemRect = item.getBoundingClientRect();
  const menuRect = menu.getBoundingClientRect();
  const pad = menu.clientTop + 4;
  if (itemRect.top < menuRect.top + pad) {
    menu.scrollTop -= menuRect.top + pad - itemRect.top;
  } else if (itemRect.bottom > menuRect.bottom - pad) {
    menu.scrollTop += itemRect.bottom - (menuRect.bottom - pad);
  }
}

/** Move focus among enabled menu items by `delta`, or jump to an index. @param {number} index */
function focusItemAt(index) {
  const items = enabledItems();
  if (!items.length) return;
  const target = items[((index % items.length) + items.length) % items.length];
  focusMenuItem(target);
}

/** @param {KeyboardEvent} event */
function onKeyDown(event) {
  if (isOpen() && menu) {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      closeMenu({ restoreFocus: true });
      return;
    }
    if (event.key === "Tab") {
      event.preventDefault();
      closeMenu({ restoreFocus: true });
      return;
    }
    const items = enabledItems();
    const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const currentIndex = active ? items.indexOf(active) : -1;

    if (event.key === "ArrowDown") {
      event.preventDefault();
      focusItemAt(currentIndex < 0 ? 0 : currentIndex + 1);
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      focusItemAt(currentIndex < 0 ? items.length - 1 : currentIndex - 1);
      return;
    }
    if (event.key === "Home") {
      event.preventDefault();
      focusItemAt(0);
      return;
    }
    if (event.key === "End") {
      event.preventDefault();
      focusItemAt(items.length - 1);
      return;
    }
    if (event.key === " " && active && menu.contains(active) && active.getAttribute("role") === "menuitem") {
      event.preventDefault();
      if (active.getAttribute("aria-disabled") !== "true") active.click();
      return;
    }
    if (event.key === "Enter" && active && menu.contains(active) && active.getAttribute("role") === "menuitem") {
      if (active.getAttribute("aria-disabled") === "true") {
        event.preventDefault();
      }
      return;
    }
    if (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey && event.key.trim()) {
      event.preventDefault();
      const needle = event.key.toLowerCase();
      for (let offset = 1; offset <= items.length; offset++) {
        const candidate = items[(currentIndex + offset) % items.length];
        if (candidate?.textContent?.trim().toLowerCase().startsWith(needle)) {
          focusMenuItem(candidate);
          break;
        }
      }
      return;
    }
    return;
  }

  // Open the context menu from the keyboard via Menu key or Shift+F10.
  const openShortcut = event.key === "ContextMenu" || (event.key === "F10" && event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey);
  if (!openShortcut) return;
  const target = document.activeElement instanceof Element && document.activeElement !== document.body
    ? document.activeElement
    : event.target instanceof Element
      ? event.target
      : null;
  if (!target || isEditable(target) || hasSelectedText(target)) return;
  const match = findOwner(target);
  if (!match) return;
  const rect = target.getBoundingClientRect();
  if (openMenu(match.owner, match.provider, target, { x: rect.left, y: rect.bottom, anchor: rect }, true)) {
    event.preventDefault();
    suppressContextMenu = true;
    requestAnimationFrame(() => {
      suppressContextMenu = false;
    });
  }
}

/** @param {MouseEvent} event */
function onContextMenu(event) {
  const tracked = rightClickTracked;
  const selected = tracked ? rightClickHadSelection : hasSelectedText(event.target);
  const fromTouch = /** @type {MouseEvent & { pointerType?: string }} */ (event).pointerType === "touch" || hasTouchPressActive();
  const press = pendingPress;
  cancelPendingPress();
  rightClickTracked = false;
  rightClickHadSelection = false;
  if (suppressTouchContextMenu && (fromTouch || !tracked)) {
    clearSuppressTouchContextMenu();
    event.preventDefault();
    return;
  }
  if (suppressContextMenu) {
    suppressContextMenu = false;
    event.preventDefault();
    return;
  }
  if (event.shiftKey || isEditable(event.target) || selected || (fromTouch && (isLog(event.target) || isGrip(event.target)))) {
    closeMenu({ restoreFocus: false });
    return;
  }
  const match = findOwner(event.target);
  if (!match) {
    closeMenu({ restoreFocus: false });
    return;
  }
  // Clear Safari/WebKit's accidental word selection created between pointerdown and contextmenu.
  if ((tracked || fromTouch) && !selected && hasSelectedText(event.target)) {
    window.getSelection()?.removeAllRanges();
  }
  const hasCoords = Number.isFinite(event.clientX) && Number.isFinite(event.clientY);
  const zeroCoords = event.button === 0 && event.clientX === 0 && event.clientY === 0;
  const keyboardLike = !fromTouch && (!hasCoords || zeroCoords);
  const anchor = keyboardLike && event.target instanceof Element
    ? (() => {
        const rect = event.target.getBoundingClientRect();
        return { x: rect.left, y: rect.bottom, anchor: rect };
      })()
    : fromTouch && (!hasCoords || zeroCoords) && press
      ? { x: press.x, y: press.y }
      : { x: hasCoords ? event.clientX : EDGE, y: hasCoords ? event.clientY : EDGE };
  if (openMenu(match.owner, match.provider, event.target, anchor, keyboardLike)) {
    event.preventDefault();
    if (fromTouch) {
      if (press) longPressPointerId = press.pointerId;
      swallowTouchEnd = true;
      armSwallowClick();
    }
  }
}

function installListeners() {
  if (listenersInstalled) return;
  listenersInstalled = true;
  document.addEventListener("contextmenu", onContextMenu);
  document.addEventListener("keydown", onKeyDown, true);
  window.addEventListener("pointerdown", onPointerDown, true);
  window.addEventListener("pointermove", onPointerMove, { capture: true, passive: true });
  window.addEventListener("mousedown", onOutsideMouseOrPointerUp, true);
  window.addEventListener("pointerup", onOutsideMouseOrPointerUp, true);
  window.addEventListener("pointercancel", onOutsideMouseOrPointerUp, true);
  window.addEventListener("mouseup", onOutsideMouseOrPointerUp, true);
  window.addEventListener("touchstart", onTouchStart, { capture: true, passive: true });
  window.addEventListener("touchend", onTouchEnd, { capture: true, passive: false });
  window.addEventListener("touchcancel", onTouchEnd, { capture: true, passive: false });
  window.addEventListener("click", onOutsideClick, true);
  window.addEventListener("blur", cancelPendingPress);
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) cancelPendingPress();
  });
}

/**
 * Attach a shared right-click, long-press and keyboard context menu to `node`.
 * `actions` is called when the menu opens and returns groups of actions.
 * @template {Element} T
 * @param {T} node @param {ActionGroups} actions
 * @returns {T}
 */
export function contextMenu(node, actions) {
  menus.set(node, actions);
  node.setAttribute("data-context-menu", "");
  installListeners();
  return node;
}

/**
 * Move any context menu registration from `from` onto `to`, clearing `to` when `from` has none.
 * Used by row reconcilers (`updateRows`) that adopt a rebuilt row's children into an existing `<li>`.
 * @param {Element} from @param {Element} to
 */
export function transferContextMenu(from, to) {
  const provider = menus.get(from);
  if (provider) {
    menus.set(to, provider);
    to.setAttribute("data-context-menu", "");
    installListeners();
  } else {
    menus.delete(to);
    to.removeAttribute("data-context-menu");
  }
}

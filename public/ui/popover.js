// @ts-check
// A panel that opens under the button that owns it, such as a list's filters.

const FOCUSABLE = 'a[href], button:not(:disabled), input:not(:disabled):not([type="hidden"]), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])';

/** Visible focusable controls inside `panel`. @param {HTMLElement} panel @returns {HTMLElement[]} */
function focusable(panel) {
  return /** @type {HTMLElement[]} */ (
    Array.from(panel.querySelectorAll(FOCUSABLE)).filter(
      (node) => node instanceof HTMLElement && (typeof node.checkVisibility === "function" ? node.checkVisibility({ visibilityProperty: true }) : !node.hidden),
    )
  );
}

/** @param {HTMLButtonElement} button */
function restoreFocus(button) {
  if (button.isConnected && !button.disabled && (typeof button.checkVisibility !== "function" || button.checkVisibility({ visibilityProperty: true }))) {
    button.focus({ preventScroll: true });
  }
}

/**
 * Make `button` open `panel` as a popover just under it, kept inside the screen. It closes on Escape or a click
 * elsewhere, and opening it moves nothing on the page.
 * @param {HTMLButtonElement} button @param {HTMLElement} panel a `.popover-panel`
 */
export function attachPopover(button, panel) {
  if (!button.dataset.label) button.dataset.label = button.title;
  panel.popover = "auto";
  button.popoverTargetElement = panel;
  if (panel.id) button.setAttribute("aria-controls", panel.id);
  button.setAttribute("aria-expanded", String(panel.matches(":popover-open")));

  function position() {
    if (!panel.matches(":popover-open")) return;
    panel.style.removeProperty("--pop-max");
    const anchor = button.getBoundingClientRect();
    const edge = 8;
    const tabBar = !document.documentElement.dataset.duo && (innerWidth <= 640 || innerHeight <= 480) ? 70 : 0;
    const limit = innerHeight - tabBar - edge;
    const below = anchor.bottom + 6;
    const spaceBelow = Math.max(0, limit - below);
    const aboveBottom = Math.min(anchor.top - 6, limit);
    const spaceAbove = Math.max(0, aboveBottom - edge);
    const natural = panel.offsetHeight;
    let top;
    let maxHeight;
    if (natural <= spaceBelow) {
      top = below;
      maxHeight = spaceBelow;
    } else if (spaceAbove > spaceBelow) {
      maxHeight = spaceAbove;
      top = Math.max(edge, aboveBottom - Math.min(natural, maxHeight));
    } else {
      top = Math.max(edge, Math.min(below, limit));
      maxHeight = Math.max(0, limit - top);
    }
    panel.style.top = `${top}px`;
    panel.style.setProperty("--pop-max", `${Math.floor(maxHeight)}px`);
    // Its right edge under the button's, as far as the bar the button is in and the screen allow: it opens over its
    // own pane, not over the navigation beside it.
    const bar = button.closest(".page-head")?.getBoundingClientRect().left ?? 0;
    panel.style.left = `${Math.min(Math.max(anchor.right - panel.offsetWidth, bar + edge, edge), innerWidth - panel.offsetWidth - edge)}px`;
  }

  panel.addEventListener("keydown", (event) => {
    if (event.key !== "Tab" || !panel.matches(":popover-open")) return;
    const items = focusable(panel);
    if (!items.length) return;
    if (event.shiftKey && document.activeElement === items[0]) {
      event.preventDefault();
      panel.hidePopover();
      restoreFocus(button);
    } else if (!event.shiftKey && document.activeElement === items.at(-1)) {
      panel.hidePopover();
      restoreFocus(button);
    }
  });

  panel.addEventListener("beforetoggle", (event) => {
    const open = /** @type {ToggleEvent} */ (event).newState === "open";
    button.setAttribute("aria-expanded", String(open));
  });

  panel.addEventListener("toggle", (event) => {
    const open = /** @type {ToggleEvent} */ (event).newState === "open";
    button.setAttribute("aria-expanded", String(open));
    if (open) {
      position();
      window.addEventListener("resize", position);
      focusable(panel)[0]?.focus({ preventScroll: true });
    } else {
      window.removeEventListener("resize", position);
      const active = document.activeElement;
      if (!active || active === document.body || panel.contains(active)) restoreFocus(button);
    }
  });
}

/**
 * Show on a filter button whether its filters are narrowing the list, and by what: it is tinted, and its tooltip
 * and accessible name list them.
 * @param {HTMLButtonElement} button one given to `attachPopover` @param {string[]} narrowing what each active filter is set to
 */
export function markFilter(button, narrowing) {
  const summary = narrowing.join(", ");
  const label = summary ? `${button.dataset.label}: ${summary}` : (button.dataset.label ?? "");
  button.classList.toggle("active", narrowing.length > 0);
  if (summary) button.dataset.filterSummary = summary;
  else delete button.dataset.filterSummary;
  button.title = label;
  button.setAttribute("aria-label", label);
}

// @ts-check
import { button, el } from "./elements.js";

/** @type {ReturnType<typeof setTimeout> | undefined} */
let notifyTimer;
/** @type {HTMLElement | undefined} */
let notice;
/** @type {boolean} */
let noticeMounted = false;
let noticeSeq = 0;
/** @type {HTMLElement | undefined} */
let status;

// Only descendants of an open modal can receive clicks, even in the top layer.
/** @param {HTMLElement} node */
function place(node) {
  const parent = Array.from(document.querySelectorAll("dialog:modal")).at(-1) ?? document.body;
  if (parent !== node.parentElement) parent.append(node);
  if (!node.matches(":popover-open")) node.showPopover();
}

function placeOpen() {
  if (notice) place(notice);
  if (status?.textContent) place(status);
}

/** @type {MutationObserver | undefined} */
let dialogs;

function watchDialogs() {
  if (dialogs) return;
  dialogs = new MutationObserver((records) => {
    if (records.some((r) => r.target instanceof HTMLDialogElement)) placeOpen();
  });
  dialogs.observe(document.body, { subtree: true, attributeFilter: ["open"] });
}

function stopDialogsIfIdle() {
  if (!notice && !status?.textContent) {
    dialogs?.disconnect();
    dialogs = undefined;
  }
}

/**
 * Show a popover above any open dialog. A retry action selects the persistent connection
 * channel, independent of dismissible errors and temporary confirmations.
 * @param {string} message @param {boolean} [error] @param {() => Promise<void>} [retry]
 */
export function notify(message, error = false, retry) {
  if (retry) {
    if (!message) {
      noticeSeq++;
      noticeMounted = false;
      notice?.remove();
      notice = undefined;
      stopDialogsIfIdle();
      return;
    }
    if (!notice) {
      notice = el("div");
      notice.id = "live-status";
      notice.popover = "manual";
      const text = el("span");
      text.setAttribute("role", "status");
      notice.append(text, button("Retry live updates", "refresh-cw", retry, "quiet"));
      noticeMounted = false;
    }
    watchDialogs();
    place(notice);
    if (!noticeMounted) {
      const seq = ++noticeSeq;
      const current = notice;
      queueMicrotask(() => {
        if (notice !== current || seq !== noticeSeq) return;
        noticeMounted = true;
        const label = /** @type {HTMLElement} */ (current.firstElementChild);
        if (label.textContent !== message) label.textContent = message;
      });
    } else {
      const label = /** @type {HTMLElement} */ (notice.firstElementChild);
      if (label.textContent !== message) label.textContent = message;
    }
    return;
  }
  if (!message) {
    clearTimeout(notifyTimer);
    if (!status) return;
    status.textContent = "";
    status.className = "";
    if (status.matches(":popover-open")) status.hidePopover();
    if (status.parentElement !== document.body) document.body.append(status);
    stopDialogsIfIdle();
    return;
  }
  if (!status) {
    status = el("p");
    status.id = "status";
    status.popover = "manual";
    status.setAttribute("role", "status");
    status.setAttribute("aria-live", "polite");
    status.title = "Dismiss";
    status.addEventListener("click", () => notify(""));
  }
  status.textContent = message;
  status.className = error ? "error" : "";
  clearTimeout(notifyTimer);
  if (status.matches(":popover-open")) status.hidePopover();
  watchDialogs();
  place(status);
  if (!error) notifyTimer = setTimeout(() => status?.textContent === message && notify(""), 6_000);
}

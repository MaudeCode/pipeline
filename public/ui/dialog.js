// @ts-check
// Dialogs holding a form.
import { $, button, el } from "./elements.js";
import { notify } from "./notify.js";

/**
 * Give a `<dialog>` its frame, so every dialog has the same one: a head with the title from `data-title` (ID
 * `<id>-heading`) and a close button, its own content as the scrolling body, and, when it holds a form with
 * `data-submit`, the actions Cancel and that submit button (ID `<id>-submit`). Markup holds only the content.
 * A tap outside closes it while nothing has been typed.
 * @param {HTMLDialogElement} dialog
 */
export function dialogChrome(dialog) {
  if (dialog.querySelector(".dialog-head")) return;
  const form = dialog.querySelector("form");
  const frame = form ?? el("div", undefined, "dialog-body-wrap");
  const body = el("div", undefined, "dialog-body");
  body.append(...(form ?? dialog).childNodes);
  const heading = el("h2", dialog.dataset.title ?? "");
  heading.id = `${dialog.id}-heading`;
  // Opened, a dialog with no field asking for focus puts it on its title, which a screen reader then reads, not on
  // Close, where it would draw a ring around a button nobody chose.
  // The content is in `body` by now, which is not yet back in the dialog.
  if (!body.querySelector("[autofocus]")) {
    heading.tabIndex = -1;
    heading.autofocus = true;
  }
  dialog.setAttribute("aria-labelledby", heading.id);
  const close = button("Close", "x", async () => dialog.close(), "quiet");
  const head = el("div", undefined, "dialog-head");
  head.append(heading, close);
  frame.append(head, body);
  if (form && dialog.dataset.submit) {
    const cancel = el("button", "Cancel", "quiet");
    cancel.type = "button";
    cancel.addEventListener("click", () => dialog.close());
    const submit = el("button", dialog.dataset.submit, "primary");
    submit.type = "submit";
    submit.id = `${dialog.id}-submit`;
    const actions = el("div", undefined, "actions");
    actions.append(cancel, submit);
    frame.append(actions);
  }
  if (!form) dialog.append(frame);
  // A tap outside the dialog closes it, as Cancel does, unless something has been typed into it since it opened.
  let typed = false;
  let outside = false;
  dialog.addEventListener("input", () => (typed = true));
  dialog.addEventListener("close", () => (typed = false));
  // Only the backdrop is the dialog itself; a press that began inside (dragging to select) is not a tap outside.
  dialog.addEventListener("pointerdown", (e) => (outside = e.target === dialog));
  dialog.addEventListener("click", (e) => {
    if (e.target === dialog && outside && !typed) dialog.close();
  });
}

/** Append `id` to `control`'s `aria-describedby` list without clobbering existing references. @param {HTMLElement} control @param {string} id */
function linkDescribedBy(control, id) {
  if (!id) return;
  const ids = (control.getAttribute("aria-describedby") ?? "").split(/\s+/).filter(Boolean);
  if (!ids.includes(id)) control.setAttribute("aria-describedby", [...ids, id].join(" "));
}

/**
 * A form in a `<dialog>`, framed by `dialogChrome`, with an `e-<field>` element per field the API can report.
 * `submit` closes the dialog once done; an error it throws shows on its field, or on the page when it names none.
 * @param {string} id the dialog @param {string[]} fields @param {(form: HTMLFormElement) => Promise<void>} submit
 */
export function formDialog(id, fields, submit) {
  const dialog = /** @type {HTMLDialogElement} */ ($(id));
  const form = /** @type {HTMLFormElement} */ (dialog.querySelector("form"));
  /** @param {string} field */
  const errorNode = (field) => {
    const node = document.getElementById(`e-${field}`);
    return node && dialog.contains(node) ? node : null;
  };
  /** @param {string} field @param {HTMLElement} errNode */
  const controlFor = (field, errNode) => {
    const byId = document.getElementById(`f-${field}`);
    if (byId instanceof HTMLElement && form.contains(byId)) return byId;
    const named = form.elements.namedItem(field);
    if (named instanceof HTMLElement && (!("type" in named) || named.type !== "hidden")) return named;
    const container = errNode.closest(".field, fieldset") ?? errNode.parentElement;
    const fallback = container?.querySelector('input:not([type="hidden"]):not(:disabled), select:not(:disabled), textarea:not(:disabled)');
    return fallback instanceof HTMLElement ? fallback : null;
  };
  const clearErrors = () => {
    for (const f of fields) {
      const node = errorNode(f);
      if (node) node.textContent = "";
    }
    for (const node of dialog.querySelectorAll(".field-error")) node.textContent = "";
    for (const invalid of form.querySelectorAll("[aria-invalid]")) invalid.removeAttribute("aria-invalid");
  };
  dialogChrome(dialog);
  for (const node of dialog.querySelectorAll(".field-error")) node.setAttribute("role", "alert");
  form.addEventListener("reset", clearErrors);
  const submitButton = /** @type {HTMLButtonElement | null} */ (document.getElementById(`${id}-submit`));
  let submission = 0;
  let submitting = false;
  const resetSubmitting = () => {
    if (!submitting) return;
    submission++;
    submitting = false;
    if (submitButton) submitButton.disabled = false;
  };
  window.addEventListener("pagehide", resetSubmitting);
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (submitting) return;
    const run = ++submission;
    submitting = true;
    if (submitButton) submitButton.disabled = true;
    clearErrors();
    try {
      await submit(form);
    } catch (err) {
      if (run !== submission) return;
      const errors = /** @type {any} */ (err).data?.fields;
      const entries = errors && typeof errors === "object" ? Object.entries(errors) : [];
      if (entries.length) {
        /** @type {HTMLElement | null} */
        let firstInvalid = null;
        /** @type {string[]} */
        const unmatched = [];
        for (const [f, message] of entries) {
          const text = String(message);
          const errNode = errorNode(f);
          if (!errNode) {
            unmatched.push(text);
            continue;
          }
          errNode.setAttribute("role", "alert");
          errNode.textContent = text;
          const control = controlFor(f, errNode);
          if (control) {
            control.setAttribute("aria-invalid", "true");
            linkDescribedBy(control, errNode.id);
            if (!control.matches(":disabled")) firstInvalid ??= control;
          }
        }
        if (unmatched.length) notify(unmatched.join(" "), true);
        firstInvalid?.focus();
      } else {
        notify(/** @type {Error} */ (err).message, true);
      }
    } finally {
      if (run === submission) resetSubmitting();
    }
  });
  return {
    /** Open it empty, or filled in by `fill`. @param {(form: HTMLFormElement) => void} [fill] */
    open(fill) {
      form.reset();
      clearErrors();
      fill?.(form);
      dialog.showModal();
    },
    close: () => dialog.close(),
  };
}

// @ts-check
// Asking before doing: the site's own dialog in place of the browser's confirm() and prompt().
import { dialogChrome } from "./dialog.js";
import { factList } from "./detail.js";
import { el } from "./elements.js";
import { repositorySelects } from "./repositories.js";

/**
 * Open a small dialog with a title, some content and the usual Cancel and submit. Resolves with what `result`
 * returns on submit, or null when it was cancelled or closed.
 * @template T
 * @param {{ title: string, action: string, danger?: boolean }} options action: the submit button's words, naming what will happen
 * @param {(Node | string)[]} content @param {() => T} result
 * @returns {Promise<T | null>}
 */
function ask({ title, action, danger = false }, content, result) {
  const dialog = el("dialog", undefined, "confirm");
  dialog.id = "ask";
  dialog.dataset.title = title;
  dialog.dataset.submit = action;
  const form = el("form");
  form.noValidate = true;
  form.append(...content);
  dialog.append(form);
  dialogChrome(dialog);
  if (danger) dialog.querySelector("#ask-submit")?.classList.add("danger-fill");
  document.body.append(dialog);
  return new Promise((resolve) => {
    /** @type {T | null} */
    let answer = null;
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      for (const error of form.querySelectorAll(".field-error")) error.textContent = "";
      for (const invalid of form.querySelectorAll("[aria-invalid]")) invalid.removeAttribute("aria-invalid");
      const missing = /** @type {HTMLSelectElement | null} */ (form.querySelector("select:invalid"));
      if (missing) {
        missing.setAttribute("aria-invalid", "true");
        /** @type {Element} */ (missing.nextElementSibling).textContent = "Required";
        missing.focus();
        return;
      }
      answer = result();
      dialog.close();
    });
    dialog.addEventListener("close", () => {
      dialog.remove();
      resolve(answer);
    });
    dialog.showModal();
  });
}

/**
 * Ask before an action that can't be taken back or that reaches outside the site. Resolves true when confirmed.
 * @param {{ title: string, body: string, action: string, danger?: boolean, facts?: [string, (Node | string)[]][] }} options
 * title: the action as a question ("Delete Nightly?"); facts: what exactly it acts on, as labelled values to check,
 * above the body; body: what follows from it, in a sentence; action: the confirm button's words; danger: it destroys something
 */
export async function confirmAction({ body, facts = [], ...options }) {
  const list = factList();
  for (const [term, value] of facts) list.fact(term, value);
  return (await ask(options, [...(facts.length ? [list.facts] : []), el("p", body)], () => true)) === true;
}

/** A control under its label, with room for an error below. @param {string} label @param {HTMLElement} control @param {string} id */
function field(label, control, id) {
  control.id = id;
  const name = el("label", label);
  name.htmlFor = id;
  const box = el("div", undefined, "field");
  const error = el("p", undefined, "field-error");
  error.id = `${id}-error`;
  error.setAttribute("role", "alert");
  control.setAttribute("aria-describedby", error.id);
  box.append(name, control, error);
  return box;
}

/**
 * Ask for one value. Resolves with the trimmed text, or null when cancelled or left empty.
 * @param {{ title: string, label: string, action: string, inputMode?: string }} options
 */
export async function askFor({ label, inputMode = "text", ...options }) {
  const input = el("input");
  input.inputMode = inputMode;
  input.autocomplete = "off";
  input.autofocus = true;
  input.setAttribute("data-1p-ignore", "");
  return (await ask(options, [field(label, input, "ask-value")], () => input.value.trim())) || null;
}

/**
 * Ask for one of `repositories`: its organization, then the repository. Resolves with its full name, or null when cancelled.
 * @param {{ title: string, action: string, repositories: string[] }} options
 */
export async function askRepository({ repositories, ...options }) {
  const org = el("select");
  const repository = el("select");
  org.required = repository.required = true;
  repositorySelects(org, repository).list(repositories);
  return ask(options, [field("Organization", org, "ask-org"), field("Repository", repository, "ask-repository")], () => repository.value);
}

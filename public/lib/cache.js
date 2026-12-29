// @ts-check
// Browser-side storage for page choices and the last server answer from the current build.

/** A choice this browser made earlier, such as the repository a page was on. Null when there is none, or the browser keeps nothing. @param {string} key @returns {any} */
export function recall(key) {
  try {
    return JSON.parse(localStorage.getItem(key) ?? "null");
  } catch {
    return null;
  }
}

/** @param {string} key @param {unknown} value */
export function keep(key, value) {
  try {
    const encoded = JSON.stringify(value);
    if (localStorage.getItem(key) !== encoded) localStorage.setItem(key, encoded);
  } catch {}
}

/** The build serving this page. An answer kept by another build may have another shape, so it is not used. @type {WeakMap<object, any>} */
const embedded = new WeakMap();
export function firstView() {
  if (!embedded.has(document)) embedded.set(document, JSON.parse(document.getElementById("first-view")?.textContent ?? "{}"));
  return embedded.get(document);
}
const build = () => String(firstView().version);

/**
 * An answer from the server that a page kept on its last visit, so the next one paints at once. Null when there
 * is none, or when another build of the app kept it.
 * @param {string} key @returns {any}
 */
export function recallAnswer(key) {
  const kept = recall(key);
  return kept?.build === build() ? kept.answer : null;
}

/** @param {string} key @param {unknown} answer */
export const keepAnswer = (key, answer) => keep(key, { build: build(), answer });

/**
 * The copy of an answer whose GitHub read started later; one without `checkedAt` is the oldest.
 * @param {any} kept @param {any} embedded The one to take when neither is newer.
 */
export const newer = (kept, embedded) => (!embedded || (kept?.checkedAt ?? "") > (embedded.checkedAt ?? "") ? kept : embedded);

/**
 * Paint a page from what it kept. If that no longer fits (the same build, but what it describes has changed
 * shape or gone), the kept answer is dropped and the page painted without it, rather than left broken.
 * @param {() => void} paint @param {() => void} forget
 */
export function paintKept(paint, forget) {
  try {
    paint();
  } catch {
    forget();
    paint();
  }
}

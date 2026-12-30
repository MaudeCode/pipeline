// @ts-check
// The smallest pieces every component is made of: elements, icons buttons, badges, placeholders, and updating without churn.
import { ago, duration, relative, runHref, until, when } from "../lib/format.js";
import { notify } from "./notify.js";

/** @param {string} id */
export const $ = (id) => /** @type {HTMLElement} */ (document.getElementById(id));

/**
 * @template {keyof HTMLElementTagNameMap} K
 * @param {K} tag @param {string} [text] @param {string} [className]
 * @returns {HTMLElementTagNameMap[K]}
 */
export function el(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

/** An icon from the sprite in the page. @param {string} name a symbol in icons.svg */
export function svgIcon(name) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("aria-hidden", "true");
  const use = document.createElementNS("http://www.w3.org/2000/svg", "use");
  use.setAttribute("href", `#i-${name}`);
  svg.append(use);
  return svg;
}

/** Parse an http(s) URL, returning null for unsafe or malformed strings. @param {string} href */
export function safeUrl(href) {
  if (!href || !href.trim()) return null;
  try {
    const parsed = new URL(href, location.origin);
    return parsed.protocol === "https:" || parsed.protocol === "http:" ? parsed : null;
  } catch {
    return null;
  }
}

/** A link that leaves the site, in a new tab. @param {string} href @param {string} text */
export function externalLink(href, text) {
  const a = el("a", text);
  const parsed = safeUrl(href);
  if (parsed) a.href = parsed.href;
  a.target = "_blank";
  a.rel = "noopener noreferrer";
  return a;
}

/** @param {{label: string, tone: string}} b @param {{ tag?: "span" | "button", className?: string }} [options] */
export function badge(b, { tag = "span", className = "" } = {}) {
  const node = el(tag, b.label, className ? `badge tone-${b.tone} ${className}` : `badge tone-${b.tone}`);
  if (tag === "button") /** @type {HTMLButtonElement} */ (node).type = "button";
  return node;
}

/** A status badge that opens a workflow run in Pipeline, with its label and run ID for hover and screen readers. @param {string} repository @param {number} runId @param {{label: string, tone: string}} status */
export function runBadge(repository, runId, status) {
  const link = el("a");
  link.href = runHref(repository, runId);
  link.title = `${status.label} · run #${runId}`;
  link.append(badge(status), el("span", `, run #${runId}`, "sr-only"));
  return link;
}

/**
 * A small icon in a row that says something about it, with its label for screen readers and as its tooltip, which
 * `tick()` keeps current with any time in it. In the accent, or in a tone.
 * @param {string} icon a symbol in icons.svg @param {string | (Node | string)[]} label @param {string} [tone]
 */
export function markEl(icon, label, tone) {
  const mark = el("span", undefined, tone ? `mark tone-${tone}` : "mark");
  const svg = svgIcon(icon);
  svg.classList.add("i");
  const text = el("span", undefined, "sr-only");
  text.append(" ", ...[label].flat(), " ");
  mark.append(svg, text);
  mark.title = (text.textContent ?? "").trim();
  return mark;
}

/**
 * An element showing how far `iso` is from now, kept current by `tick()`. A moment that has happened never reads as
 * still to come; pass `upcoming` for one that is expected ahead, such as a next run.
 * @param {string} iso @param {boolean} [upcoming]
 */
export function relativeEl(iso, upcoming = false) {
  const node = el("span", relative(iso, upcoming));
  node.dataset.rel = iso;
  if (upcoming) node.dataset.upcoming = "";
  return node;
}

/** The same in a few characters ("11m"), for a narrow column; the full moment is its tooltip. @param {string} iso @param {string} [className] */
export function agoEl(iso, className) {
  const node = el("span", ago(iso), className);
  node.dataset.ago = iso;
  node.title = when(iso);
  return node;
}

/** How long until `iso` in a few characters ("in 12h"), for the end of a row, kept current by `tick()`; the full moment is its tooltip. @param {string} iso */
export function untilEl(iso) {
  const node = el("span", until(iso));
  node.dataset.until = iso;
  node.title = when(iso);
  return node;
}

/**
 * How long something took, or while `to` is null, how long it has been going: "3m 05s", counting up every second by
 * `tick()`, so a running job's time moves between reads of GitHub.
 * @param {string | null} from @param {string | null} [to] @param {string} [className]
 */
export function durationEl(from, to = null, className) {
  const node = el("span", duration(from, to), className);
  if (from && !to) node.dataset.since = from;
  return node;
}

/** Update a leaf element's text in place when it holds a single Text node, avoiding childList mutations. @param {Element} node @param {string} value */
function setText(node, value) {
  if (node.textContent === value) return;
  if (node.firstChild?.nodeType === 3 && node.childNodes.length === 1) {
    /** @type {Text} */ (node.firstChild).data = value;
  } else {
    node.textContent = value;
  }
}

/**
 * Keep every time on the page current: running durations each second, relative times each minute, so neither
 * waits for the next change to move.
 */
export function tick() {
  /** @type {Set<HTMLElement>} */
  const running = new Set();
  /** @type {ReturnType<typeof setInterval> | undefined} */
  let seconds;
  /** @type {ReturnType<typeof setInterval> | undefined} */
  let minutes;

  function followDurations() {
    if (running.size && seconds === undefined) seconds = setInterval(updateDurations, 1000);
  }

  function updateDurations() {
    for (const node of running) {
      if (!node.isConnected || !node.dataset.since) running.delete(node);
      else setText(node, duration(node.dataset.since));
    }
    if (!running.size) {
      clearInterval(seconds);
      seconds = undefined;
    }
  }

  function updateRelative() {
    for (const node of document.querySelectorAll("[data-rel]")) setText(node, relative(/** @type {HTMLElement} */ (node).dataset.rel ?? null, "upcoming" in /** @type {HTMLElement} */ (node).dataset));
    for (const node of document.querySelectorAll("[data-ago]")) setText(node, ago(/** @type {HTMLElement} */ (node).dataset.ago ?? ""));
    for (const node of document.querySelectorAll("[data-until]")) setText(node, until(/** @type {HTMLElement} */ (node).dataset.until ?? ""));
    for (const node of document.querySelectorAll(".mark")) {
      const mark = /** @type {HTMLElement} */ (node);
      const text = (mark.textContent ?? "").trim();
      if (mark.title !== text) mark.title = text;
    }
  }

  /** @param {ParentNode} root */
  function collect(root) {
    for (const node of root.querySelectorAll("[data-since]")) running.add(/** @type {HTMLElement} */ (node));
  }

  /** @type {MutationObserver | undefined} */
  let observer;
  function stop() {
    observer?.disconnect();
    observer = undefined;
    clearInterval(seconds);
    clearInterval(minutes);
    seconds = minutes = undefined;
    running.clear();
  }

  function resume() {
    if (document.hidden || observer) return;
    collect(document);
    updateDurations();
    followDurations();
    updateRelative();
    minutes = setInterval(updateRelative, 60_000);
    observer = new MutationObserver(records => {
      for (const record of records) {
        for (const node of record.addedNodes) {
          if (!(node instanceof HTMLElement)) continue;
          if (node.dataset.since) running.add(node);
          if (node.childElementCount) collect(node);
        }
      }
      followDurations();
    });
    observer.observe(document.body, { childList: true, subtree: true });
  }
  window.addEventListener("pagehide", stop);
  window.addEventListener("pageshow", resume);
  document.addEventListener("visibilitychange", () => document.hidden ? stop() : resume());
  resume();
}

/**
 * Copy `text` to the clipboard. True when copied.
 * Pass an existing `input` to select and copy from it instead of creating a temporary field.
 * @param {string} text @param {HTMLInputElement} [input]
 */
export async function copyText(text, input) {
  try {
    // The async clipboard exists only on HTTPS and localhost; plain HTTP has the selection command.
    if (navigator.clipboard?.writeText) {
      try {
        input?.select();
        await navigator.clipboard.writeText(text);
        return true;
      } catch {
        // Fall through to execCommand when the async Clipboard API rejects.
      }
    }
    if (input) {
      const masked = input.type === "password";
      if (masked) input.type = "text";
      try {
        input.select();
        return document.execCommand("copy");
      } finally {
        if (masked) input.type = "password";
      }
    }
    const field = el("textarea");
    field.value = text;
    field.readOnly = true;
    field.setAttribute("aria-hidden", "true");
    field.style.cssText = "position:fixed;inset:0;width:1px;height:1px;opacity:0;pointer-events:none";
    const parent = Array.from(document.querySelectorAll?.("dialog:modal") ?? []).at(-1) ?? document.body;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    parent.append(field);
    try {
      field.select();
      return document.execCommand("copy");
    } finally {
      field.remove();
      if (previous?.isConnected) previous.focus({ preventScroll: true });
    }
  } catch {
    return false;
  }
}

/**
 * Copy what a field holds to the clipboard, selecting it first so it can be copied by hand if that fails. True when copied.
 * @param {HTMLInputElement} input
 */
export function copyValue(input) {
  return copyText(input.value, input);
}

/**
 * A read-only mono value with a button that copies it. Pass `status` to report the result inline
 * instead of through `notify()`, and `masked: true` to hide the value behind a quiet reveal toggle.
 * @param {string} label @param {string} value @param {{ id?: string, status?: HTMLElement, masked?: boolean }} [options]
 */
export function copyField(label, value, { id, status, masked = false } = {}) {
  const input = el("input", undefined, "mono");
  if (id) input.id = id;
  if (masked) input.type = "password";
  input.readOnly = true;
  input.value = value;
  input.autocomplete = "off";
  input.spellcheck = false;
  input.setAttribute("aria-label", label);
  input.setAttribute("data-1p-ignore", "");
  const wrap = el("div", undefined, "copy-field");
  const copyError = "Could not copy. Select it and copy it by hand.";
  const controls = [
    button(`Copy ${label.toLowerCase()}`, "copy", async () => {
      const copied = await copyValue(input);
      if (status) status.textContent = copied ? "Copied" : copyError;
      else if (copied) notify(`Copied the ${label.toLowerCase()}`);
      else notify(copyError, true);
    }),
  ];
  if (masked) {
    const toggle = el("button", undefined, "icon quiet");
    toggle.type = "button";
    const update = () => {
      const revealed = input.type !== "password";
      const name = `${revealed ? "Hide" : "Show"} ${label.toLowerCase()}`;
      toggle.title = name;
      toggle.setAttribute("aria-label", name);
      toggle.setAttribute("aria-pressed", String(revealed));
      toggle.replaceChildren(svgIcon(revealed ? "eye-off" : "eye"));
    };
    update();
    toggle.addEventListener("click", () => {
      input.type = input.type === "password" ? "text" : "password";
      update();
    });
    controls.unshift(toggle);
  }
  wrap.append(input, ...controls);
  return wrap;
}

/** A button with an icon, or a visible label for version-specific actions. @param {string} label its accessible name and tooltip @param {string | null} icon a symbol in icons.svg, or null to show the label @param {() => Promise<void>} action @param {string} [className] */
export function button(label, icon, action, className = "") {
  const b = el("button", undefined, icon ? `icon ${className}` : className);
  b.type = "button";
  b.title = label;
  b.setAttribute("aria-label", label);
  b.append(icon ? svgIcon(icon) : label);
  b.addEventListener("click", async () => {
    b.disabled = true;
    b.setAttribute("aria-busy", "true");
    try {
      await action();
    } catch (err) {
      notify(/** @type {Error} */ (err).message, true);
    } finally {
      b.disabled = false;
      b.removeAttribute("aria-busy");
    }
  });
  return b;
}

/** A dot in a badge's tone, with its label for screen readers unless decorative. Something going on now turns. @param {{label: string, tone: string}} b @param {boolean} [live] @param {{ decorative?: boolean }} [options] */
export function toneDot(b, live = false, { decorative = false } = {}) {
  const d = el("span", undefined, `dot tone-${b.tone}${live ? " live" : ""}`);
  if (decorative) {
    d.setAttribute("aria-hidden", "true");
    return [d];
  }
  d.title = b.label;
  return b.label ? [d, el("span", `${b.label} `, "sr-only")] : [d];
}

/** A placeholder bar where text will be. @param {string} [size] w1 (short) to w3 (long) */
export const bone = (size = "w2") => Object.assign(el("span", undefined, `bone ${size}`), { ariaHidden: "true" });

/** An icon button that opens the same thing on GitHub, in a new tab. @param {string} href @param {string} label its accessible name and tooltip */
export function githubLink(href, label = "Open on GitHub") {
  const a = externalLink(href, "");
  a.className = "button icon quiet";
  a.title = label;
  a.dataset.railTool = "github";
  a.setAttribute("aria-label", label);
  a.append(svgIcon("github"));
  return a;
}

/**
 * One description of an action, shared between icon buttons on the page (`actionButton`) and context menus (`contextMenu`).
 * @typedef {object} Action
 * @property {string} label
 * @property {string} icon
 * @property {() => void | Promise<void>} [run]
 * @property {string} [href]
 * @property {boolean} [danger]
 * @property {boolean} [disabled]
 * @property {boolean} [active]
 * @property {boolean} [newTab]
 */

/**
 * Draw an `Action` as an icon button or link on the page, through `button` and `githubLink`.
 * @param {Action} action @param {string} [className]
 * @returns {HTMLButtonElement | HTMLAnchorElement}
 */
export function actionButton(action, className = "quiet") {
  const classes = [className, action.danger ? "danger" : "", action.active ? "active" : ""].filter(Boolean).join(" ");
  if (action.href !== undefined) {
    /** @type {HTMLAnchorElement} */
    let a;
    if (action.icon === "github") {
      a = githubLink(action.href, action.label);
      if (className && className !== "quiet") a.classList.add(...className.split(/\s+/).filter(Boolean));
      if (action.danger) a.classList.add("danger");
      if (action.active) a.classList.add("active");
    } else {
      const parsed = safeUrl(action.href);
      const external = Boolean(action.newTab || (parsed && parsed.origin !== location.origin));
      a = external ? externalLink(action.href, "") : el("a");
      if (!external && parsed) a.href = action.href;
      a.className = `button icon ${classes}`.trim();
      a.title = action.label;
      a.setAttribute("aria-label", action.label);
      a.append(svgIcon(action.icon));
    }
    if (action.disabled) {
      a.removeAttribute("href");
      a.setAttribute("aria-disabled", "true");
    }
    return a;
  }
  const b = button(action.label, action.icon, async () => { await action.run?.(); }, classes);
  b.disabled = Boolean(action.disabled);
  return b;
}

/** "3 schedules" beside a page heading. @param {string} id @param {number} n */
export const showCount = (id, n) => (($(id).textContent = n ? String(n) : ""), undefined);

export function checkbox() {
  const box = el("input");
  box.type = "checkbox";
  box.setAttribute("data-1p-ignore", "");
  return box;
}

/**
 * One choice of a few, all in view, taken as it is touched. `set` marks a value and which of the others can be chosen.
 * @param {string} label @param {Record<string, string>} options value to words @param {(value: string) => void} onChange
 */
export function segmented(label, options, onChange) {
  const node = el("div", undefined, "segmented");
  node.setAttribute("role", "radiogroup");
  node.setAttribute("aria-label", label);
  const inputs = Object.entries(options).map(([value, text]) => {
    const input = el("input");
    input.type = "radio";
    input.name = label;
    input.value = value;
    input.onchange = () => onChange(value);
    const segment = el("label");
    segment.append(input, text);
    node.append(segment);
    return input;
  });
  /** @param {string} value @param {boolean | ((value: string) => boolean)} [off] */
  const set = (value, off = false) => {
    for (const input of inputs) {
      input.checked = input.value === value;
      input.disabled = typeof off === "function" ? off(input.value) : off;
    }
  };
  return { node, set };
}

const shown = new WeakMap();

/**
 * Fill `node` from `data`, unless it already shows exactly that. A poll with nothing new then leaves focus,
 * hover, scroll and any open form alone.
 * @param {Element} node @param {unknown} data @param {() => (Node | string)[]} build
 */
export function show(node, data, build) {
  const signature = JSON.stringify(data);
  if (shown.get(node) === signature) return;
  shown.set(node, signature);
  node.replaceChildren(...build());
  if (node.tagName === "SECTION" && node.classList.contains("block")) {
    const headingId = node.querySelector(":scope > .block-head > h3[id]")?.id;
    if (headingId) node.setAttribute("aria-labelledby", headingId);
    else node.removeAttribute("aria-labelledby");
  }
}

/**
 * Change the page inside a view transition where the browser has them and motion is welcome.
 * @param {() => void} update @param {"forward" | "back"} [nav] into a thing or back out of it, which the stylesheet draws as a slide where one pane shows at a time
 */
export function transition(update, nav) {
  if (!document.startViewTransition || matchMedia("(prefers-reduced-motion: reduce)").matches) return update();
  const root = document.documentElement;
  if (nav) root.dataset.nav = nav;
  else delete root.dataset.nav;
  // A resize or a second transition aborts the animation, not the update; that is not an error.
  const { ready, finished } = document.startViewTransition(update);
  ready.catch(() => {});
  finished.catch(() => {}).then(() => root.dataset.nav === nav && delete root.dataset.nav);
}

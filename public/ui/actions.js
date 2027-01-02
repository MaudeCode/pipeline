// @ts-check
// What each thing's own menu offers, and in what order. The page that draws the thing says what each action does.
import { repositoryActions } from "./repositories.js";

/** @typedef {import("./elements.js").Action} Action */
/** @typedef {import("./menu.js").ActionGroup} ActionGroup */
/** What each action does. @template {string} K @typedef {Record<K, () => void | Promise<void>>} Handlers */

/** @param {string} repository */
const releasesHref = (repository) => "/releases?" + new URLSearchParams({ repository });

/** A schedule's actions: its detail bar, and its menu. @param {any} s @param {Handlers<"trigger" | "toggle" | "edit" | "duplicate" | "copyCron" | "remove">} on */
export function scheduleActions(s, on) {
  /** @type {Action} */
  const run = { label: "Run now", icon: "zap", run: on.trigger };
  /** @type {Action} */
  const toggle = { label: s.enabled ? "Pause" : "Resume", icon: s.enabled ? "pause" : "play", run: on.toggle };
  /** @type {Action} */
  const edit = { label: "Edit", icon: "pencil", run: on.edit };
  /** @type {Action} */
  const remove = { label: "Delete", icon: "trash-2", danger: true, run: on.remove };
  return {
    bar: [run, toggle, edit, remove],
    menu: /** @type {ActionGroup[]} */ ([
      [run, toggle, { ...edit, label: "Edit…" }, { label: "Duplicate…", icon: "copy", run: on.duplicate }],
      [
        { label: "History of this schedule", icon: "history", href: `/history?schedule=${s.id}` },
        { label: "Runs in this repository", icon: "activity", href: `/runs?${new URLSearchParams({ repository: s.repository })}` },
      ],
      [{ label: "Copy cron expression", icon: "copy", run: on.copyCron }],
      [{ ...remove, label: "Delete…" }],
    ]),
  };
}

/** A token's actions: its detail bar, and its menu. @param {Handlers<"edit" | "copyName" | "regenerate" | "revoke">} on */
export function tokenActions(on) {
  /** @type {Action} */
  const edit = { label: "Edit", icon: "pencil", run: on.edit };
  /** @type {Action} */
  const regenerate = { label: "Regenerate", icon: "rotate-ccw", run: on.regenerate };
  /** @type {Action} */
  const revoke = { label: "Revoke", icon: "ban", danger: true, run: on.revoke };
  return {
    bar: [edit, regenerate, revoke],
    menu: /** @type {ActionGroup[]} */ ([
      [{ ...edit, label: "Edit…" }],
      [{ label: "Copy name", icon: "copy", run: on.copyName }],
      [{ ...regenerate, label: "Regenerate…", danger: true }, { ...revoke, label: "Revoke…" }],
    ]),
  };
}

/** A job's log button, null until the job has finished, and its menu. @param {any} job @param {boolean} logShown @param {Handlers<"showLog" | "hideLog" | "copyLog">} on */
export function jobActions(job, logShown, on) {
  const loaded = logShown && !job.active;
  /** @type {Action | null} */
  const log = job.active ? null
    : loaded ? { label: "Hide log", icon: "file-text", active: true, run: on.hideLog }
    : { label: "Show log", icon: "file-text", run: on.showLog };
  return {
    log,
    menu: /** @type {ActionGroup[]} */ ([
      [log, loaded ? { label: "Copy log", icon: "copy", run: on.copyLog } : null],
      [job.htmlUrl ? { label: "Open job on GitHub", icon: "github", href: job.htmlUrl, newTab: true } : null],
    ]),
  };
}

/** @param {string | undefined} status @param {() => void | Promise<void>} run @returns {Action | null} */
const importAction = (status, run) => (status === "inconsistent" ? { label: "Import declarations", icon: "refresh-cw", run } : null);

/** The menu of a repository on Feature Flags. @param {string} repository @param {string | undefined} status how its declarations stand @param {Handlers<"importFlags">} on @returns {ActionGroup[]} */
export function flagRepositoryMenu(repository, status, on) {
  return [
    [importAction(status, on.importFlags)],
    [{ label: "Releases", icon: "tag", href: releasesHref(repository) }],
    repositoryActions(repository),
  ];
}

/** The menu of one feature flag. @param {any} f @param {Handlers<"releaseHold" | "importFlags" | "copyId">} on @returns {ActionGroup[]} */
export function flagMenu(f, on) {
  return [
    [
      f.hold && !f.retired && !f.stale ? { label: "Release hold", icon: "x", run: on.releaseHold } : null,
      importAction(f.status, on.importFlags),
    ],
    [
      { label: "Copy flag ID", icon: "copy", run: on.copyId },
      { label: "Releases", icon: "tag", href: releasesHref(f.repository) },
    ],
  ];
}

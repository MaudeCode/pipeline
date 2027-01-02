// @ts-check
// Release cut-version form state machine, shared repository/commit/version actions, post-action await timers, mutation/confirmation flows, and adder/patcher dialogs.
import { plural, sameName } from "../lib/format.js";
import { api, readGroup } from "../lib/http.js";
import { refresh } from "../lib/live.js";
import { confirmAction } from "./confirm.js";
import { formDialog } from "./dialog.js";
import { $, bone, copyText, el } from "./elements.js";
import { notify } from "./notify.js";
import { installedRepositories, repositoryActions, repositoryPicker } from "./repositories.js";

/** @typedef {"staging" | "production"} Environment */
/** @typedef {"cut" | "rebuild" | "public" | Environment} WaitKind */
/** @typedef {"release" | "public" | Environment} WaitSlot */
/** @typedef {{ repository: string, kind: WaitKind, tag: string, since: number, deadline: number, seen: number | null }} PendingAction */
/** @typedef {import("./elements.js").Action} Action */
/** @typedef {import("./menu.js").ActionGroup} ActionGroup */

const BUMPS = /** @type {Record<string, string>} */ ({ patch: "Patch", minor: "Minor", major: "Major" });
const BUMP_ORDER = /** @type {const} */ (["patch", "minor", "major"]);
/** After a cut, how long to keep reading until GitHub has started the tag's runs. */
const AWAIT_RUNS_MS = 2 * 60_000;

/** The version a failed tag-last attempt left, which the form offers again. @param {any} v */
const failedTag = (v) => (v?.attempt?.state === "failed" ? v.attempt.tag : "");
/** The tag each choice would cut: the next versions, and the failed one to retry. @param {any} v @returns {Record<string, string>} */
const choices = (v) => ({ ...v?.next, retry: failedTag(v) });
/** The tag a choice in the form would cut. @param {any} v @param {string} bump @param {string} custom */
const tagOf = (v, bump, custom) => (bump === "custom" ? custom.trim() : (choices(v)[bump] ?? ""));

/**
 * What the cut form offers for a repository's state, and the version it has chosen.
 * @param {any} v
 * @param {object} now
 * @param {string} now.bump the choice as it stands
 * @param {string} now.custom what was typed as a version
 * @param {boolean} now.chosen whether the person made that choice
 * @param {string} now.offeredRetry the failed version Retry was last made the choice for
 * @param {boolean} now.fresh
 * @param {string} now.cutting the version being cut
 */
export function releaseForm(v, { bump, custom, chosen, offeredRetry, fresh, cutting }) {
  const failed = failedTag(v);
  // The bump the commits call for is the choice until the person makes one, unless a failed version is waiting. A
  // refresh that changes the suggestion changes the line under the choices, never a choice the person made.
  const suggested = failed ? null : v?.suggested;
  if (suggested?.bump && !chosen) bump = suggested.bump;
  // A version that has just failed, here or while being followed, becomes the choice once. After that the choice is
  // the person's, and a refresh leaves it alone.
  else if (failed && failed !== offeredRetry) bump = "retry";
  else if (v && !failed && bump === "retry") bump = "patch";
  const tag = tagOf(v, bump, custom);
  const at = v && `${v.defaultBranch} at ${v.head.sha.slice(0, 7)}`;
  return {
    bump,
    tags: choices(v),
    // The failed version is offered once, as Retry, not again as the bump that happens to equal it.
    hidden: failed ? BUMP_ORDER.filter((b) => v.next[b] === failed) : ["retry"],
    hint: suggested ? (suggested.bump ? `${BUMPS[suggested.bump]} suggested · ${suggested.reason}` : suggested.reason) : failed ? `Retry suggested · ${v.attempt.badge.label}` : "",
    label: cutting ? `Cutting ${cutting}…` : tag ? `Cut ${tag}` : "Cut release",
    disabled: Boolean(cutting) || !fresh || !tag,
    effect: !v ? "" : v.mode === "dispatch" ? `Starts the release workflow on ${at}` : `Tags ${at} and starts the release workflow`,
  };
}

/** The version eligible for public testing. @param {any} v */
export const publicTag = (v) => v?.rebuild?.publicTag ?? v?.latest?.tag;
/** The promotion run the view shows for the latest release, if any. @param {any} v */
export const promotion = (v) => v?.public?.runs.find((/** @type {any} */ p) => p.tag === publicTag(v)) ?? null;

/** @param {WaitKind} kind @returns {WaitSlot} */
const waitSlot = (kind) => (kind === "cut" || kind === "rebuild" ? "release" : kind);

/** Whether GitHub has yet to list the run a dispatched release action waits for. @param {PendingAction} action @param {any} v */
function stillWaiting(action, v) {
  if (action.kind === "cut") {
    return (v?.attempt?.tag !== action.tag || v.attempt.run.id === action.seen) && (v?.latest?.tag !== action.tag || !v.runs.length);
  }
  if (action.kind === "rebuild") return (v?.rebuild?.run?.id ?? null) === action.seen;
  if (action.kind === "public") return action.tag === publicTag(v) && (promotion(v)?.run.id ?? null) === action.seen;
  return (v?.deployment?.[action.kind].latestRun?.id ?? null) === action.seen;
}

/** Pending status line for an awaited post-dispatch release action. @param {PendingAction} action */
export function waitMessage(action) {
  if (action.kind === "cut" || action.kind === "rebuild") return `Waiting for GitHub to start ${action.tag}'s runs…`;
  return `Waiting for GitHub to start ${action.kind === "public" ? action.tag : action.tag.slice(0, 7)}…`;
}

/**
 * Track post-dispatch waits scoped by repository and action slot (cut/rebuild, public submission, staging, production).
 * @param {number} [timeoutMs]
 */
export function releaseWaits(timeoutMs = AWAIT_RUNS_MS) {
  /** @type {Map<string, PendingAction>} */
  const entries = new Map();
  /** @param {string} repository @param {WaitSlot} slot */
  const key = (repository, slot) => `${repository.toLowerCase()}\0${slot}`;

  /** @param {string | null | undefined} repository @param {WaitSlot} slot @param {any} v @param {number} [now] @returns {PendingAction | null} */
  function pending(repository, slot, v, now = Date.now()) {
    if (!repository) return null;
    const k = key(repository, slot);
    const entry = entries.get(k);
    if (!entry) return null;
    if (now >= entry.deadline) {
      entries.delete(k);
      return null;
    }
    return stillWaiting(entry, v) ? entry : null;
  }

  return {
    /** Record a dispatched action whose GitHub run is awaited. @param {string} repository @param {WaitKind} kind @param {string} tag @param {number | null} seen @param {number} [now] */
    start(repository, kind, tag, seen, now = Date.now()) {
      /** @type {PendingAction} */
      const entry = { repository, kind, tag, since: now, deadline: now + timeoutMs, seen };
      entries.set(key(repository, waitSlot(kind)), entry);
      return entry;
    },
    pending,
    /** Whether any dispatched action for `repository` is still waiting on GitHub. @param {string | null | undefined} repository @param {any} v @param {number} [now] */
    any(repository, v, now = Date.now()) {
      if (!repository) return false;
      for (const slot of /** @type {WaitSlot[]} */ (["release", "public", "staging", "production"])) {
        if (pending(repository, slot, v, now)) return true;
      }
      return false;
    },
  };
}

/**
 * Build the single source of truth for a repository's Releases actions, shared by the list row menu,
 * the detail head menu, and the detail pane's own buttons.
 * @param {string} repository
 * @param {object} state
 * @param {any} state.view
 * @param {boolean} state.fresh
 * @param {boolean} state.cutting
 * @param {boolean} state.submitting
 * @param {boolean} state.deployingStaging
 * @param {boolean} state.deployingProduction
 * @param {boolean} state.waitingRelease
 * @param {boolean} state.waitingPublic
 * @param {boolean} state.stagingActive
 * @param {boolean} state.waitingProduction
 * @param {boolean} state.linked
 * @param {object} handlers
 * @param {(options: { repository: string, tag: string, at?: any, rebuild?: boolean }) => Promise<void>} handlers.cut
 * @param {(repository: string, tag: string) => Promise<void>} handlers.makePublic
 * @param {(repository: string, environment: Environment, sha: string) => Promise<void>} handlers.deploy
 * @param {(repository: string) => void} handlers.openPatcher
 * @param {(repository: string) => Promise<void>} handlers.remove
 */
export function releaseRepositoryActions(repository, state, handlers) {
  const { view: v, fresh, cutting, submitting, deployingStaging, deployingProduction, waitingRelease, waitingPublic, stagingActive, waitingProduction, linked } = state;

  /** @type {Action[]} */
  const release = [];
  if (!v) {
    release.push({ label: "Cut release", icon: "tag", disabled: true, run: () => {} });
  } else {
    const disabled = !fresh || cutting;
    const failed = failedTag(v);
    const suggestedBump = failed ? null : (v.suggested?.bump ?? null);
    const head = v.head;
    if (failed) {
      release.push({
        label: `Retry ${failed}`,
        icon: "rotate-ccw",
        disabled,
        run: () => handlers.cut({ repository, tag: failed, at: head }),
      });
    }
    const ordered = suggestedBump ? [suggestedBump, ...BUMP_ORDER.filter((b) => b !== suggestedBump)] : [...BUMP_ORDER];
    for (const bump of ordered) {
      const tag = v.next?.[bump];
      if (!tag || tag === failed) continue;
      const suffix = bump === suggestedBump ? `${BUMPS[bump]} · suggested` : BUMPS[bump];
      release.push({
        label: `Cut ${tag} · ${suffix}`,
        icon: "tag",
        disabled,
        run: () => handlers.cut({ repository, tag, at: head }),
      });
    }
  }

  /** @type {Action | null} */
  const publish = v?.rebuild && v.latest && v.rebuild.available && !waitingRelease
    ? {
        label: "Publish new build",
        icon: "refresh-cw",
        disabled: !fresh || cutting,
        run: () => handlers.cut({ repository, tag: v.rebuild.tag, at: v.head, rebuild: true }),
      }
    : null;

  const pubTag = publicTag(v);
  const submission = promotion(v);
  /** @type {Action | null} */
  const submit = v?.public && v.latest && pubTag && !waitingPublic && !submission?.run.active && !v.rebuild?.run?.active && !waitingRelease
    ? {
        label: `${submission ? "Resubmit" : "Submit"} ${pubTag} for review`,
        icon: "rocket",
        disabled: !fresh || submitting,
        run: () => handlers.makePublic(repository, pubTag),
      }
    : null;

  const stagingSha = v?.head?.sha ?? "";
  /** @type {Action | null} */
  const deployStaging = v?.deployment?.staging.workflow && stagingSha && !stagingActive
    ? {
        label: "Deploy staging",
        icon: "rocket",
        disabled: !fresh || deployingStaging,
        run: () => handlers.deploy(repository, "staging", stagingSha),
      }
    : null;

  const promoteSha = v?.deployment?.staging.deployedSha ?? "";
  /** @type {Action | null} */
  const promote = v?.deployment?.canPromote && promoteSha && !waitingProduction
    ? {
        label: `Promote ${promoteSha.slice(0, 7)}`,
        icon: "rocket",
        disabled: !fresh || deployingProduction,
        run: () => handlers.deploy(repository, "production", promoteSha),
      }
    : null;

  const [runs, newSchedule, defaultGithub, copyName] = /** @type {[Action, Action, Action, Action]} */ (repositoryActions(repository));
  /** @type {Action} */
  const github = v?.htmlUrl ? { ...defaultGithub, href: v.htmlUrl } : defaultGithub;

  /** @type {Action | null} */
  const patch = !linked
    ? {
        label: "Automatic patch release…",
        icon: "calendar-sync",
        active: Boolean(v?.patch),
        disabled: !v,
        run: () => handlers.openPatcher(repository),
      }
    : null;

  /** @type {Action | null} */
  const patchButton = patch
    ? {
        ...patch,
        label: v?.patch ? `Automatic patch after ${plural(v.patch.afterDays, "day")}` : "Automatic patch release",
      }
    : null;

  /** @type {Action | null} */
  const remove = !linked
    ? {
        label: "Remove from Releases",
        icon: "trash-2",
        danger: true,
        run: () => handlers.remove(repository),
      }
    : null;

  /** @type {ActionGroup[]} */
  const menu = [
    release,
    [publish, submit, deployStaging, promote],
    [patch, newSchedule, runs],
    [github, copyName],
    [remove],
  ];

  return { release, publish, submit, deployStaging, promote, patch, patchButton, newSchedule, runs, github, copyName, remove, menu };
}

/**
 * Context menu actions for an unreleased commit row on Releases.
 * @param {string} repository
 * @param {{ view: any, commit: any, tag: string, fresh: boolean, cutting: boolean }} state
 * @param {{ cut: (options: { repository: string, tag: string, at: any }) => Promise<void> }} handlers
 * @returns {ActionGroup[]}
 */
export function commitMenuActions(repository, { view: v, commit, tag, fresh, cutting }, { cut }) {
  const short = commit.sha.slice(0, 7);
  const commitUrl = commit.url || (v?.htmlUrl ? `${v.htmlUrl}/commit/${commit.sha}` : "");
  /** @type {ActionGroup[]} */
  const groups = [];
  if (v?.mode === "dispatch") {
    groups.push([
      {
        label: tag ? `Release ${tag} at ${short}` : `Release at ${short}`,
        icon: "tag",
        disabled: !fresh || cutting || !tag,
        run: () => cut({ repository, tag, at: commit }),
      },
    ]);
  }
  groups.push([
    commitUrl ? { label: "Open on GitHub", icon: "github", href: commitUrl } : null,
    {
      label: "Copy SHA",
      icon: "copy",
      run: async () => {
        if (!(await copyText(commit.sha))) throw new Error("Could not copy commit SHA");
        notify(`Copied ${short}`);
      },
    },
    {
      label: "Copy message",
      icon: "copy",
      run: async () => {
        if (!(await copyText(commit.message))) throw new Error("Could not copy commit message");
        notify("Copied commit message");
      },
    },
  ]);
  return groups;
}

/**
 * Context menu actions for the latest release version in the Releases hero.
 * @param {{ tag: string, url: string }} latest
 * @returns {ActionGroup[]}
 */
export function versionMenuActions(latest) {
  return [
    [
      { label: "Open on GitHub", icon: "github", href: latest.url },
      {
        label: "Copy version",
        icon: "copy",
        run: async () => {
          if (!(await copyText(latest.tag))) throw new Error("Could not copy version");
          notify(`Copied ${latest.tag}`);
        },
      },
    ],
  ];
}

/**
 * Mount the release cut-form, post-action await tracking, mutation flows, and adder/patcher dialogs.
 * @param {object} options
 * @param {() => string | null} options.selected
 * @param {(repository?: string | null) => any} options.view
 * @param {(repository?: string | null) => boolean} options.fresh
 * @param {(repository: string) => boolean} options.isLinked
 * @param {() => string[]} options.repositories
 * @param {(repositories: string[]) => void} options.setRepositories
 * @param {(repository: string | null, push?: boolean) => void} options.choose
 * @param {(build: any) => void} options.renderPreflight
 * @param {(flag: any, repository?: string) => HTMLElement} options.flagDetail
 * @param {(repository: string) => Promise<void>} options.remove
 * @param {(repository: string) => void} [options.onStateChange]
 */
export function releaseActions({ selected, view, fresh, isLinked, repositories, setRepositories, choose, renderPreflight, flagDetail, remove, onStateChange }) {
  const form = /** @type {HTMLFormElement} */ ($("cut-form"));
  const customTag = /** @type {HTMLInputElement} */ ($("f-tag"));
  const customRadio = /** @type {HTMLInputElement} */ ($("f-bump-custom"));
  const customChoice = form.querySelector(".version-choice");
  const cutButton = /** @type {HTMLButtonElement} */ ($("cut-button"));
  const preflight = readGroup();

  /** The failed version Retry was last made the choice for. */
  let offeredRetry = "";
  /** Whether the person has chosen a version themselves since the form was last reset. Until then the suggested bump is the choice. */
  let chosen = false;

  /** Active cut or rebuild tag per repository (lowercased key), and post-dispatch waits scoped by repository and action kind. @type {Map<string, string>} */
  const cutting = new Map();
  /** In-flight public submissions by lowercased repository name. @type {Set<string>} */
  const submittingRepos = new Set();
  /** In-flight deployments by `<lowercased repository>\0<environment>`. @type {Set<string>} */
  const deployingRepos = new Set();
  const waits = releaseWaits();
  /** @param {string | null | undefined} repository */
  const repoKey = (repository) => repository?.toLowerCase() ?? "";
  /** @param {string} repository @param {Environment} environment */
  const deployKey = (repository, environment) => `${repoKey(repository)}\0${environment}`;
  /** @param {string | null | undefined} [repository] */
  const cuttingTag = (repository = selected()) => (repository ? (cutting.get(repoKey(repository)) ?? "") : "");
  /** @param {string | null | undefined} [repository] */
  const isSubmitting = (repository = selected()) => Boolean(repository && submittingRepos.has(repoKey(repository)));
  /** @param {string | null | undefined} repository @param {Environment} environment */
  const isDeploying = (repository, environment) => Boolean(repository && deployingRepos.has(deployKey(repository, environment)));
  /** @param {string} repository */
  const isSelected = (repository) => {
    const current = selected();
    return Boolean(current && sameName(current, repository));
  };
  /** @param {string} repository */
  function syncState(repository) {
    if (!isSelected(repository)) return;
    syncForm();
    onStateChange?.(repository);
  }

  /** @param {WaitSlot} slot @param {any} v @param {string | null | undefined} [repository] */
  const waiting = (slot, v, repository = selected()) => waits.pending(repository, slot, v);
  /** @param {any} v @param {string | null | undefined} [repository] */
  const awaitingAny = (v, repository = selected()) => waits.any(repository, v);
  /** Whether a deployment to an environment is on its way. @param {any} v @param {Environment} environment @param {string | null | undefined} [repository] */
  const deploymentActive = (v, environment, repository = selected()) => Boolean(v?.deployment?.[environment].latestRun?.active || waiting(environment, v, repository));

  /** The choice as it stands. */
  const chosenBump = () => String(new FormData(form).get("bump"));
  /** The tag the form would cut. */
  const chosenTag = () => tagOf(view(), chosenBump(), customTag.value);

  /** Back to no choice of the person's, so the suggestion is made the choice again. */
  function resetForm() {
    form.reset();
    chosen = false;
  }

  function resetSelection() {
    preflight.cancel();
    offeredRetry = "";
    resetForm();
    $("e-tag").textContent = "";
  }

  function syncForm() {
    const v = view();
    const { bump, tags, hidden, hint, label, disabled, effect } = releaseForm(v, {
      bump: chosenBump(), custom: customTag.value, chosen, offeredRetry, fresh: fresh(), cutting: cuttingTag(),
    });
    for (const radio of /** @type {NodeListOf<HTMLInputElement>} */ (form.querySelectorAll('input[name="bump"]'))) {
      if (radio !== customRadio) /** @type {HTMLElement} */ (radio.parentElement).hidden = hidden.includes(radio.value);
      if (radio.value === bump) radio.checked = true;
    }
    if (v) offeredRetry = failedTag(v);
    $("h-suggested").textContent = hint;
    for (const code of form.querySelectorAll("code[data-tag]")) code.textContent = tags[/** @type {HTMLElement} */ (code).dataset.tag ?? ""] ?? "";
    const span = /** @type {HTMLElement} */ (cutButton.querySelector("span"));
    if (span.textContent !== label) span.textContent = label;
    cutButton.disabled = disabled;
    $("h-cut").textContent = effect;
  }

  /**
   * Cut a release (or publish a TestFlight rebuild) for `repository` at `at` (defaulting to its default-branch head).
   * @param {{ repository?: string | null, tag?: string, at?: any, rebuild?: boolean }} [options]
   */
  async function cut({ repository = selected(), tag, at, rebuild = false } = {}) {
    if (!repository) return;
    const v = view(repository);
    if (!v || cuttingTag(repository) || !fresh(repository)) return;
    const fromForm = tag === undefined && !rebuild;
    const resolvedTag = rebuild ? (tag ?? v.rebuild?.tag ?? "") : (tag ?? (isSelected(repository) ? chosenTag() : ""));
    if (isSelected(repository)) $("e-tag").textContent = "";
    if (!resolvedTag) {
      if (isSelected(repository)) $("e-tag").textContent = "Choose a version";
      return;
    }
    const target = at ?? v.head;
    if (!target?.sha) return;
    const commit = el("span");
    commit.append(el("code", target.sha.slice(0, 7)), ` on ${v.defaultBranch}`, el("span", target.message, "sub"));
    const facts = /** @type {[string, (Node | string)[]][]} */ ([["Repository", [repository]], ["Commit", [commit]]]);
    const query = new URLSearchParams({ repository, sha: target.sha, variant: "distribution", fresh: "1" });
    let preview;
    try {
      preflight.cancel();
      preview = await preflight.get(`/api/releases?${query}`);
    } catch (err) {
      notify(isSelected(repository) ? /** @type {Error} */ (err).message : `${repository}: ${/** @type {Error} */ (err).message}`, true);
      return;
    }
    if (!preview || cuttingTag(repository) || !fresh(repository)) return;
    if (fromForm && (!isSelected(repository) || resolvedTag !== chosenTag())) return;
    const { build } = preview;
    if (isSelected(repository)) renderPreflight(build);
    if (build?.blocked.length) return notify(build.blocked[0], true);
    if (preview.mode !== v.mode || (rebuild && (!preview.rebuild?.available || preview.rebuild.tag !== resolvedTag)) ||
        (v.mode !== "dispatch" && target.sha !== preview.head.sha)) {
      notify("Release changed. Refresh and review the selected commit.", true);
      return;
    }
    for (const flag of build?.flags ?? []) facts.push([flag.decision, [flagDetail(flag, repository)]]);
    const dispatch = v.mode === "dispatch";
    const body = rebuild ? "Uploads a new TestFlight build and updates the release notes. The tag stays in place. Public testing is separate." : dispatch ? "Starts the release workflow. The tag is created when it succeeds." : "Starts the release workflow. The tag can't be moved afterwards.";
    const action = rebuild ? "Publish new build" : `Cut ${resolvedTag}`;
    if (!(await confirmAction({ title: rebuild ? `Publish another build of ${resolvedTag}?` : `${action}?`, facts, body, action }))) return;
    if (cuttingTag(repository) || !fresh(repository)) return;
    if (fromForm && !isSelected(repository)) return;
    cutting.set(repoKey(repository), resolvedTag);
    if (!isSelected(repository)) choose(repository, true);
    else syncState(repository);
    const current = view(repository) ?? v;
    try {
      const { release } = await api("POST", rebuild ? "/api/releases/rebuild" : "/api/releases", { repository, tag: resolvedTag, sha: target.sha, expectedRevision: build?.revision });
      notify(rebuild ? `Started a new TestFlight build of ${resolvedTag} in ${repository}` : dispatch ? `Started the release of ${release.tag} in ${repository}` : `Tagged ${release.tag} in ${repository}`);
      waits.start(repository, rebuild ? "rebuild" : "cut", release.tag, rebuild ? (current.rebuild?.run?.id ?? null) : current.attempt?.tag === release.tag ? current.attempt.run.id : null);
      if (isSelected(repository)) {
        resetForm();
        syncState(repository);
      }
    } catch (err) {
      const fields = /** @type {any} */ (err).data?.fields;
      const fieldError = fields?.tag ?? fields?.sha;
      if (fieldError && isSelected(repository)) $("e-tag").textContent = fieldError;
      else notify(isSelected(repository) ? /** @type {Error} */ (err).message : `${repository}: ${fieldError ?? /** @type {Error} */ (err).message}`, true);
    } finally {
      cutting.delete(repoKey(repository));
      await refresh();
      syncState(repository);
    }
  }

  /** Submit a shipped TestFlight build for review by starting the repository's TestFlight Public workflow. @param {string} repository @param {string} tag */
  async function makePublic(repository, tag) {
    if (!fresh(repository) || isSubmitting(repository)) return;
    const facts = /** @type {[string, (Node | string)[]][]} */ ([["Repository", [repository]], ["Version", [el("code", tag)]]]);
    const body = "The workflow adds the existing TestFlight build to the external group and requests Apple’s review. Check App Store Connect for approval.";
    if (!(await confirmAction({ title: `Submit ${tag} for Beta App Review?`, facts, body, action: "Submit for review" }))) return;
    if (!fresh(repository) || isSubmitting(repository)) return;
    submittingRepos.add(repoKey(repository));
    if (!isSelected(repository)) choose(repository, true);
    else syncState(repository);
    const current = view(repository);
    const after = publicTag(current) === tag ? (promotion(current)?.run.id ?? null) : null;
    try {
      await api("POST", "/api/releases/public", { repository, tag });
      notify(`Started the TestFlight submission workflow for ${repository} ${tag}`);
      waits.start(repository, "public", tag, after);
      syncState(repository);
    } finally {
      submittingRepos.delete(repoKey(repository));
      await refresh();
      syncState(repository);
    }
  }

  /** Start a repository's deployment of a commit: its head to staging, or what staging runs to production. @param {string} repository @param {Environment} environment @param {string} sha */
  async function deploy(repository, environment, sha) {
    const v = view(repository);
    if (!v || !fresh(repository) || isDeploying(repository, environment)) return;
    const short = sha.slice(0, 7);
    const facts = /** @type {[string, (Node | string)[]][]} */ ([["Repository", [repository]], ["Commit", [el("code", sha)]]]);
    const staging = environment === "staging";
    const body = staging ? "Starts the staging deployment workflow." : "Starts the production deployment workflow. Production changes when it succeeds.";
    if (!(await confirmAction({ title: staging ? `Deploy ${short} to staging?` : `Promote ${short} to production?`, facts, body, action: staging ? "Deploy" : `Promote ${short}` }))) return;
    const current = view(repository) ?? v;
    if (!fresh(repository) || isDeploying(repository, environment)) return;
    deployingRepos.add(deployKey(repository, environment));
    if (!isSelected(repository)) choose(repository, true);
    else syncState(repository);
    const after = current.deployment?.[environment].latestRun?.id ?? null;
    try {
      const { deployment } = await api("POST", `/api/releases/${staging ? "staging" : "promote"}`, { repository, sha });
      notify(staging ? `Started deploying ${short} of ${repository} to staging` : `Started promoting ${short} of ${repository} to production`);
      // A run already shown, such as one started elsewhere meanwhile, is not waited for.
      if (deployment.run?.id !== after) waits.start(repository, environment, sha, after);
      syncState(repository);
    } finally {
      deployingRepos.delete(deployKey(repository, environment));
      await refresh();
      syncState(repository);
    }
  }

  const adder = formDialog("adder", ["repository"], async (dialogForm) => {
    const picked = new FormData(dialogForm).getAll("repositories").map(String);
    let next = repositories();
    for (const repository of picked) {
      ({ repositories: next } = await api("POST", "/api/release-repositories", { repository }));
      setRepositories(next);
    }
    adder.close();
    if (picked.length) notify(picked.length === 1 ? `Added ${picked[0]}` : `Added ${plural(picked.length, "repository", "repositories")}`);
    if (picked[0]) choose(next.find((r) => sameName(r, picked[0] ?? "")) ?? null, true);
  });

  const patchDays = /** @type {HTMLInputElement} */ ($("f-patch-days"));
  /** The repository the automatic patch dialog is for. */
  let patching = "";
  const patcher = formDialog("patcher", ["patchAfterDays"], async () => {
    const days = patchDays.value.trim();
    await api("PUT", `/api/release-repositories?${new URLSearchParams({ repository: patching })}`, { patchAfterDays: days ? Number(days) : null });
    patcher.close();
    notify(days ? `${patching} gets a patch release after ${plural(Number(days), "day")} without one` : `Turned off automatic patch releases for ${patching}`);
    await refresh([{ resource: "releases", repository: patching }]);
  });

  /** Edit the days a repository may go without a release. @param {string} repository */
  function openPatcher(repository) {
    patching = repository;
    patcher.open(() => {
      $("patcher-heading").textContent = `Automatic patch · ${repository}`;
      patchDays.value = view(repository)?.patch?.afterDays ?? "";
    });
  }

  let adderLoad = 0;

  /** Offer every installed repository not on the page yet. */
  function openAdder() {
    const load = ++adderLoad;
    const list = $("adder-list");
    const submit = /** @type {HTMLButtonElement} */ ($("adder-submit"));
    const fill = (/** @type {string[]} */ installed) => repositoryPicker(list, installed.filter((i) => !repositories().some((r) => sameName(r, i))), []);
    const syncSubmit = () => {
      const n = list.querySelectorAll("input[name=repositories]:checked").length;
      submit.textContent = n ? `Add ${n}` : "Add";
      submit.disabled = !n;
    };
    list.onchange = syncSubmit;
    adder.open(() => {
      list.setAttribute("aria-busy", "true");
      list.replaceChildren(bone("w3"));
      syncSubmit();
    });
    // The kept list shows at once; what GitHub says now replaces it unless something is already ticked.
    void installedRepositories((installed) => {
      if (load !== adderLoad) return;
      if (!list.querySelector("input[name=repositories]:checked")) fill(installed);
      syncSubmit();
    })
      .catch((err) => {
        if (load !== adderLoad) return;
        if (list.querySelector(".bone")) list.replaceChildren();
        $("e-repository").textContent = /** @type {Error} */ (err).message;
        syncSubmit();
      })
      .finally(() => {
        if (load === adderLoad) list.removeAttribute("aria-busy");
      });
  }

  /** Shared repository actions for both the context menu and the detail pane buttons. @param {string} repository */
  function actionsFor(repository) {
    const v = view(repository);
    return releaseRepositoryActions(
      repository,
      {
        view: v,
        fresh: fresh(repository),
        cutting: Boolean(cuttingTag(repository)),
        submitting: isSubmitting(repository),
        deployingStaging: isDeploying(repository, "staging"),
        deployingProduction: isDeploying(repository, "production"),
        waitingRelease: Boolean(waiting("release", v, repository)),
        waitingPublic: Boolean(waiting("public", v, repository)),
        stagingActive: deploymentActive(v, "staging", repository),
        waitingProduction: Boolean(waiting("production", v, repository)),
        linked: isLinked(repository),
      },
      { cut, makePublic, deploy, openPatcher, remove },
    );
  }

  /** Context menu for an unreleased commit row. @param {string} repository @param {any} commit */
  function commitMenu(repository, commit) {
    return commitMenuActions(
      repository,
      {
        view: view(repository),
        commit,
        tag: isSelected(repository) ? chosenTag() : "",
        fresh: fresh(repository),
        cutting: Boolean(cuttingTag(repository)),
      },
      { cut },
    );
  }

  form.addEventListener("change", () => {
    chosen = true;
    syncForm();
  });
  // Clicking the Custom tile or its label focuses the text field directly; keyboard arrow navigation stays in the radio group.
  customChoice?.addEventListener("click", (e) => {
    if (e.target === customTag || e.target === customRadio) return;
    e.preventDefault();
    chosen = true;
    customRadio.checked = true;
    syncForm();
    customTag.focus();
  });
  customTag.addEventListener("input", () => {
    chosen = true;
    syncForm();
  });
  customTag.addEventListener("focus", () => {
    chosen = true;
    customRadio.checked = true;
    syncForm();
  });
  form.addEventListener("submit", (e) => {
    e.preventDefault();
    void cut();
  });

  return {
    get cutting() {
      return cuttingTag();
    },
    cuttingTag,
    isSubmitting,
    isDeploying,
    chosenTag,
    syncForm,
    resetSelection,
    waiting,
    awaitingAny,
    deploymentActive,
    actionsFor,
    commitMenu,
    versionMenu: versionMenuActions,
    cut,
    makePublic,
    deploy,
    openAdder,
    openPatcher,
  };
}

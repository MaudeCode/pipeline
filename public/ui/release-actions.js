// @ts-check
// Release cut-version form state machine, post-action await timers, mutation/confirmation flows, and adder/patcher dialogs.
import { plural, sameName } from "../lib/format.js";
import { api, readGroup } from "../lib/http.js";
import { refresh } from "../lib/live.js";
import { confirmAction } from "./confirm.js";
import { formDialog } from "./dialog.js";
import { $, bone, el } from "./elements.js";
import { notify } from "./notify.js";
import { installedRepositories, repositoryPicker } from "./repositories.js";

/** @typedef {"staging" | "production"} Environment */
/** @typedef {"cut" | "rebuild" | "public" | Environment} WaitKind */
/** @typedef {"release" | "public" | Environment} WaitSlot */
/** @typedef {{ repository: string, kind: WaitKind, tag: string, since: number, deadline: number, seen: number | null }} PendingAction */

const BUMPS = /** @type {Record<string, string>} */ ({ patch: "Patch", minor: "Minor", major: "Major" });
/** After a cut, how long to keep reading until GitHub has started the tag's runs. */
const AWAIT_RUNS_MS = 2 * 60_000;

/** The version a failed tag-last attempt left, which the form offers again. @param {any} v */
const failedTag = (v) => (v?.attempt?.state === "failed" ? v.attempt.tag : "");
/** The tag each choice would cut: the next versions, and the failed one to retry. @param {any} v @returns {Record<string, string>} */
const choices = (v) => ({ ...v?.next, retry: failedTag(v) });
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
 * Mount the release cut-form, post-action await tracking, mutation flows, and adder/patcher dialogs.
 * @param {object} options
 * @param {() => string | null} options.selected
 * @param {(repository?: string | null) => any} options.view
 * @param {() => boolean} options.fresh
 * @param {() => string[]} options.repositories
 * @param {(repositories: string[]) => void} options.setRepositories
 * @param {(repository: string | null, push?: boolean) => void} options.choose
 * @param {(build: any) => void} options.renderPreflight
 * @param {(flag: any) => HTMLElement} options.flagDetail
 * @param {() => void} [options.onCuttingChange]
 */
export function releaseActions({ selected, view, fresh, repositories, setRepositories, choose, renderPreflight, flagDetail, onCuttingChange }) {
  const form = /** @type {HTMLFormElement} */ ($("cut-form"));
  const customTag = /** @type {HTMLInputElement} */ ($("f-tag"));
  const customRadio = /** @type {HTMLInputElement} */ ($("f-bump-custom"));
  const customChoice = form.querySelector(".version-choice");
  const cutButton = /** @type {HTMLButtonElement} */ ($("cut-button"));
  const retry = /** @type {HTMLInputElement} */ (form.querySelector('input[value="retry"]'));
  const preflight = readGroup();

  /** The failed version Retry was last made the choice for. */
  let offeredRetry = "";
  /** Whether the person has chosen a version themselves since the form was last reset. Until then the suggested bump is the choice. */
  let chosen = false;

  /** Active cut or rebuild tag per repository (lowercased key), and post-dispatch waits scoped by repository and action kind. @type {Map<string, string>} */
  const cutting = new Map();
  const waits = releaseWaits();
  /** @param {string | null | undefined} repository */
  const cuttingKey = (repository) => repository?.toLowerCase() ?? "";
  /** @param {string | null | undefined} [repository] */
  const cuttingTag = (repository = selected()) => (repository ? (cutting.get(cuttingKey(repository)) ?? "") : "");
  /** @param {string} repository */
  const isSelected = (repository) => {
    const current = selected();
    return Boolean(current && sameName(current, repository));
  };
  /** @param {string} repository */
  function syncCutting(repository) {
    if (!isSelected(repository)) return;
    syncForm();
    onCuttingChange?.();
  }

  /** @param {WaitSlot} slot @param {any} v */
  const waiting = (slot, v) => waits.pending(selected(), slot, v);
  /** @param {any} v */
  const awaitingAny = (v) => waits.any(selected(), v);
  /** Whether a deployment to an environment is on its way. @param {any} v @param {Environment} environment */
  const deploymentActive = (v, environment) => Boolean(v?.deployment?.[environment].latestRun?.active || waiting(environment, v));

  /** The tag the form would cut. */
  function chosenTag() {
    const bump = new FormData(form).get("bump");
    return bump === "custom" ? customTag.value.trim() : (choices(view())[String(bump)] ?? "");
  }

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
    // Retry comes first and is the default while there is a failed version; otherwise Patch is.
    /** @type {HTMLElement} */ (retry.parentElement).hidden = !failedTag(v);
    // The failed version is offered once, as Retry, not again as the bump that happens to equal it.
    for (const bump of ["patch", "minor", "major"]) {
      const choice = /** @type {HTMLElement} */ (form.querySelector(`input[value="${bump}"]`)?.parentElement);
      choice.hidden = Boolean(failedTag(v)) && v.next[bump] === failedTag(v);
    }
    if (v && !failedTag(v) && retry.checked) /** @type {HTMLInputElement} */ (form.querySelector('input[value="patch"]')).checked = true;
    // A version that has just failed, here or while being followed, becomes the choice once. After that the choice is
    // the person's, and a refresh leaves it alone.
    if (failedTag(v) && failedTag(v) !== offeredRetry) retry.checked = true;
    if (v) offeredRetry = failedTag(v);
    // The bump the commits call for is the choice until the person makes one, unless a failed version is waiting. A
    // refresh that changes the suggestion changes the line under the choices, never a choice the person made.
    const suggested = failedTag(v) ? null : v?.suggested;
    if (suggested?.bump && !chosen) /** @type {HTMLInputElement} */ (form.querySelector(`input[value="${suggested.bump}"]`)).checked = true;
    $("h-suggested").textContent = suggested ? (suggested.bump ? `${BUMPS[suggested.bump]} suggested · ${suggested.reason}` : suggested.reason) : failedTag(v) ? `Retry suggested · ${v.attempt.badge.label}` : "";
    for (const code of form.querySelectorAll("code[data-tag]")) code.textContent = choices(v)[/** @type {HTMLElement} */ (code).dataset.tag ?? ""] ?? "";
    const tag = chosenTag();
    const activeCut = cuttingTag();
    const label = /** @type {HTMLElement} */ (cutButton.querySelector("span"));
    const nextLabel = activeCut ? `Cutting ${activeCut}…` : tag ? `Cut ${tag}` : "Cut release";
    if (label.textContent !== nextLabel) label.textContent = nextLabel;
    cutButton.disabled = Boolean(activeCut) || !fresh() || !tag;
    const at = v && `${v.defaultBranch} at ${v.head.sha.slice(0, 7)}`;
    $("h-cut").textContent = !v ? "" : v.mode === "dispatch" ? `Starts the release workflow on ${at}` : `Tags ${at} and starts the release workflow`;
  }

  /** Cut the chosen version at `at`, one of the unreleased commits; the head when none is given. @param {any} [at] */
  async function cut(at, rebuild = false) {
    const v = view();
    const tag = rebuild ? v?.rebuild?.tag : chosenTag();
    const repository = selected();
    if (!v || !repository || cuttingTag(repository) || !fresh()) return;
    $("e-tag").textContent = "";
    if (!tag) {
      $("e-tag").textContent = "Choose a version";
      return;
    }
    at ??= v.head;
    const commit = el("span");
    commit.append(el("code", at.sha.slice(0, 7)), ` on ${v.defaultBranch}`, el("span", at.message, "sub"));
    const facts = /** @type {[string, (Node | string)[]][]} */ ([["Repository", [repository]], ["Commit", [commit]]]);
    const query = new URLSearchParams({ repository, sha: at.sha, variant: "distribution", fresh: "1" });
    let preview;
    try {
      preflight.cancel();
      preview = await preflight.get(`/api/releases?${query}`);
    } catch (err) {
      if (isSelected(repository)) notify(/** @type {Error} */ (err).message, true);
      return;
    }
    if (!preview || !isSelected(repository) || cuttingTag(repository) || !fresh() || (!rebuild && tag !== chosenTag())) return;
    const { build } = preview;
    renderPreflight(build);
    if (build?.blocked.length) return notify(build.blocked[0], true);
    if (preview.mode !== v.mode || (rebuild && (!preview.rebuild?.available || preview.rebuild.tag !== tag)) ||
        (v.mode !== "dispatch" && at.sha !== preview.head.sha)) {
      notify("Release changed. Refresh and review the selected commit.", true);
      return;
    }
    for (const flag of build?.flags ?? []) facts.push([flag.decision, [flagDetail(flag)]]);
    const dispatch = v.mode === "dispatch";
    const body = rebuild ? "Uploads a new TestFlight build and updates the release notes. The tag stays in place. Public testing is separate." : dispatch ? "Starts the release workflow. The tag is created when it succeeds." : "Starts the release workflow. The tag can't be moved afterwards.";
    const action = rebuild ? "Publish new build" : `Cut ${tag}`;
    if (!(await confirmAction({ title: rebuild ? `Publish another build of ${tag}?` : `${action}?`, facts, body, action }))) return;
    if (!isSelected(repository) || cuttingTag(repository) || !fresh()) return;
    cutting.set(cuttingKey(repository), tag);
    syncCutting(repository);
    try {
      const { release } = await api("POST", rebuild ? "/api/releases/rebuild" : "/api/releases", { repository, tag, sha: at.sha, expectedRevision: build?.revision });
      notify(rebuild ? `Started a new TestFlight build of ${tag} in ${repository}` : dispatch ? `Started the release of ${release.tag} in ${repository}` : `Tagged ${release.tag} in ${repository}`);
      waits.start(repository, rebuild ? "rebuild" : "cut", release.tag, rebuild ? (v.rebuild.run?.id ?? null) : v.attempt?.tag === release.tag ? v.attempt.run.id : null);
      if (isSelected(repository)) resetForm();
    } catch (err) {
      const fields = /** @type {any} */ (err).data?.fields;
      const fieldError = fields?.tag ?? fields?.sha;
      if (fieldError && isSelected(repository)) $("e-tag").textContent = fieldError;
      else notify(isSelected(repository) ? /** @type {Error} */ (err).message : `${repository}: ${fieldError ?? /** @type {Error} */ (err).message}`, true);
    } finally {
      cutting.delete(cuttingKey(repository));
      await refresh();
      syncCutting(repository);
    }
  }

  /** Submit a shipped TestFlight build for review by starting the repository's TestFlight Public workflow. @param {string} repository @param {string} tag */
  async function makePublic(repository, tag) {
    const facts = /** @type {[string, (Node | string)[]][]} */ ([["Repository", [repository]], ["Version", [el("code", tag)]]]);
    const body = "The workflow adds the existing TestFlight build to the external group and requests Apple’s review. Check App Store Connect for approval.";
    if (!(await confirmAction({ title: `Submit ${tag} for Beta App Review?`, facts, body, action: "Submit for review" }))) return;
    const current = view(repository);
    const after = publicTag(current) === tag ? (promotion(current)?.run.id ?? null) : null;
    try {
      await api("POST", "/api/releases/public", { repository, tag });
      notify(`Started the TestFlight submission workflow for ${repository} ${tag}`);
      waits.start(repository, "public", tag, after);
    } finally {
      await refresh();
    }
  }

  /** Start the chosen repository's deployment of a commit: its head to staging, or what staging runs to production. @param {Environment} environment @param {string} sha */
  async function deploy(environment, sha) {
    const v = view();
    const repository = selected();
    if (!v || !repository) return;
    const short = sha.slice(0, 7);
    const facts = /** @type {[string, (Node | string)[]][]} */ ([["Repository", [repository]], ["Commit", [el("code", sha)]]]);
    const staging = environment === "staging";
    const body = staging ? "Starts the staging deployment workflow." : "Starts the production deployment workflow. Production changes when it succeeds.";
    if (!(await confirmAction({ title: staging ? `Deploy ${short} to staging?` : `Promote ${short} to production?`, facts, body, action: staging ? "Deploy" : `Promote ${short}` }))) return;
    const after = v.deployment[environment].latestRun?.id ?? null;
    try {
      const { deployment } = await api("POST", `/api/releases/${staging ? "staging" : "promote"}`, { repository, sha });
      notify(staging ? `Started deploying ${short} of ${repository} to staging` : `Started promoting ${short} of ${repository} to production`);
      // A run already shown, such as one started elsewhere meanwhile, is not waited for.
      if (deployment.run?.id !== after) waits.start(repository, environment, sha, after);
    } finally {
      await refresh();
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
    chosenTag,
    syncForm,
    resetSelection,
    waiting,
    awaitingAny,
    deploymentActive,
    cut,
    makePublic,
    deploy,
    openAdder,
    openPatcher,
  };
}

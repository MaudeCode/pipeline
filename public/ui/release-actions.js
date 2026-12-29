// @ts-check
// Release cut-version form state machine, post-action await timers, mutation/confirmation flows, and adder/patcher dialogs.
import { keepAnswer, recallAnswer } from "../lib/cache.js";
import { plural, sameName } from "../lib/format.js";
import { api, readGroup } from "../lib/http.js";
import { refresh } from "../lib/live.js";
import { confirmAction } from "./confirm.js";
import { formDialog } from "./dialog.js";
import { $, bone, el } from "./elements.js";
import { notify } from "./notify.js";
import { repositoryPicker } from "./repositories.js";

/** @typedef {"staging" | "production"} Environment */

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
 */
export function releaseActions({ selected, view, fresh, repositories, setRepositories, choose, renderPreflight, flagDetail }) {
  const form = /** @type {HTMLFormElement} */ ($("cut-form"));
  const customTag = /** @type {HTMLInputElement} */ ($("f-tag"));
  const cutButton = /** @type {HTMLButtonElement} */ ($("cut-button"));
  const retry = /** @type {HTMLInputElement} */ (form.querySelector('input[value="retry"]'));
  const preflight = readGroup();

  /** The failed version Retry was last made the choice for. */
  let offeredRetry = "";
  /** Whether the person has chosen a version themselves since the form was last reset. Until then the suggested bump is the choice. */
  let chosen = false;

  /** The tag just cut, whose runs are awaited until `until`, and the tag being cut right now.
   * `after` is the failed attempt a retry replaces: still seeing that run is not the new one arriving. */
  let awaited = { tag: "", rebuild: false, until: 0, after: /** @type {number | null} */ (null) };
  let cutting = "";

  /**
   * The version just submitted for public testing, whose run is awaited until `until` as a cut's runs are. `after`
   * is the previous run it replaces: still seeing that run is not the new one arriving.
   */
  let promoted = { repository: "", tag: "", until: 0, after: /** @type {number | null} */ (null) };
  /** The commit just sent to each environment, whose run is awaited in the same way. @type {Record<Environment, typeof promoted>} */
  const deploying = { staging: { ...promoted }, production: { ...promoted } };

  /** Whether GitHub has yet to list the run a start on the chosen repository waits for. @param {typeof promoted} start @param {number | undefined} run the newest run shown */
  const pending = (start, run) => Date.now() < start.until && start.repository === selected() && (run ?? null) === start.after;
  /** The commit on its way to an environment without a run to show yet. @param {any} v @param {Environment} environment */
  const awaitingDeployment = (v, environment) => (pending(deploying[environment], v?.deployment?.[environment].latestRun?.id) ? deploying[environment].tag : "");
  /** Whether a deployment to an environment is on its way. @param {any} v @param {Environment} environment */
  const deploymentActive = (v, environment) => Boolean(v?.deployment?.[environment].latestRun?.active || awaitingDeployment(v, environment));
  /** Whether the submission is still waiting for GitHub to list its run. @param {any} v */
  const awaitingPromotion = (v) => promoted.tag === publicTag(v) && pending(promoted, promotion(v)?.run.id);
  /**
   * Whether the page is still waiting on the tag it cut: GitHub can take a moment to list a new tag and to start its
   * runs, and until both show, the view is still the release before it, whose finished runs must not end the wait.
   * @param {any} v
   */
  const awaiting = (v) => Date.now() < awaited.until && (awaited.rebuild
    ? (v?.rebuild?.run?.id ?? null) === awaited.after
    : (v?.attempt?.tag !== awaited.tag || v.attempt.run.id === awaited.after) && (v?.latest?.tag !== awaited.tag || !v.runs.length));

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
    awaited = { tag: "", rebuild: false, until: 0, after: null };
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
    /** @type {HTMLElement} */ (cutButton.querySelector("span")).textContent = cutting ? `Cutting ${cutting}…` : tag ? `Cut ${tag}` : "Cut release";
    cutButton.disabled = Boolean(cutting) || !fresh() || !tag;
    const at = v && `${v.defaultBranch} at ${v.head.sha.slice(0, 7)}`;
    $("h-cut").textContent = !v ? "" : v.mode === "dispatch" ? `Starts the release workflow on ${at}` : `Tags ${at} and starts the release workflow`;
  }

  /** Cut the chosen version at `at`, one of the unreleased commits; the head when none is given. @param {any} [at] */
  async function cut(at, rebuild = false) {
    $("e-tag").textContent = "";
    const v = view();
    const tag = rebuild ? v?.rebuild?.tag : chosenTag();
    const repository = selected();
    if (!v || !repository || cutting || !fresh()) return;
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
      if (repository === selected()) notify(/** @type {Error} */ (err).message, true);
      return;
    }
    if (!preview || repository !== selected() || cutting || !fresh() || (!rebuild && tag !== chosenTag())) return;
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
    if (repository !== selected() || cutting || !fresh()) return;
    cutting = tag;
    syncForm();
    try {
      const { release } = await api("POST", rebuild ? "/api/releases/rebuild" : "/api/releases", { repository, tag, sha: at.sha, expectedRevision: build?.revision });
      notify(rebuild ? `Started a new TestFlight build of ${tag} in ${repository}` : dispatch ? `Started the release of ${release.tag} in ${repository}` : `Tagged ${release.tag} in ${repository}`);
      awaited = { tag: release.tag, rebuild, until: Date.now() + AWAIT_RUNS_MS, after: rebuild ? (v.rebuild.run?.id ?? null) : v.attempt?.tag === release.tag ? v.attempt.run.id : null };
      resetForm();
    } catch (err) {
      const fields = /** @type {any} */ (err).data?.fields;
      if (fields?.tag || fields?.sha) $("e-tag").textContent = fields.tag ?? fields.sha;
      else notify(/** @type {Error} */ (err).message, true);
    } finally {
      cutting = "";
      await refresh();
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
      promoted = { repository, tag, until: Date.now() + AWAIT_RUNS_MS, after };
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
      if (deployment.run?.id !== after) deploying[environment] = { repository, tag: sha, until: Date.now() + AWAIT_RUNS_MS, after };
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

  /** Offer every installed repository not on the page yet. */
  function openAdder() {
    const list = $("adder-list");
    const submit = /** @type {HTMLButtonElement} */ ($("adder-submit"));
    const fill = (/** @type {string[]} */ installed) => repositoryPicker(list, installed.filter((i) => !repositories().some((r) => sameName(r, i))), []);
    const syncSubmit = () => {
      const n = list.querySelectorAll("input[name=repositories]:checked").length;
      submit.textContent = n ? `Add ${n}` : "Add";
      submit.disabled = !n;
    };
    list.onchange = syncSubmit;
    const kept = recallAnswer("repositories");
    adder.open(() => {
      if (Array.isArray(kept)) fill(kept);
      else list.replaceChildren(bone("w3"));
      syncSubmit();
    });
    // The kept list shows at once; what GitHub says now replaces it unless something is already ticked.
    void api("GET", "/api/meta").then((meta) => {
      if (meta.repositoriesError) return ($("e-repository").textContent = meta.repositoriesError), undefined;
      keepAnswer("repositories", meta.repositories);
      if (!list.querySelector("input[name=repositories]:checked")) fill(meta.repositories);
      syncSubmit();
    });
  }

  form.addEventListener("change", (e) => {
    chosen = true;
    // Choosing Custom is choosing to type one.
    if (/** @type {HTMLInputElement} */ (e.target).value === "custom" && e.target !== customTag) customTag.focus();
    syncForm();
  });
  customTag.addEventListener("input", () => {
    chosen = true;
    syncForm();
  });
  customTag.addEventListener("focus", () => {
    chosen = true;
    /** @type {HTMLInputElement} */ (form.querySelector('input[value="custom"]')).checked = true;
    syncForm();
  });
  form.addEventListener("submit", (e) => {
    e.preventDefault();
    void cut();
  });

  return {
    get cutting() {
      return cutting;
    },
    get awaitedTag() {
      return awaited.tag;
    },
    chosenTag,
    syncForm,
    resetSelection,
    awaiting,
    awaitingPromotion,
    awaitingDeployment,
    deploymentActive,
    cut,
    makePublic,
    deploy,
    openAdder,
    openPatcher,
  };
}

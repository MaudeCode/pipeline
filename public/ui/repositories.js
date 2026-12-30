// @ts-check
// Choosing repositories: the grouped filter, the organization and repository selects, and the checkbox picker.
import { api, keepAnswer, recallAnswer } from "../lib/api.js";
import { groupRepositories, newScheduleHref, repositoryName, repositoryOwner, sameName } from "../lib/format.js";
import { keepCurrent } from "./combobox.js";
import { checkbox, copyText, el } from "./elements.js";
import { contextMenu } from "./menu.js";
import { notify } from "./notify.js";

const REPOSITORIES = "repositories";

/** Repositories as the choices of a filter's select, under their organizations. @param {string[]} listed */
export const repositoryChoices = (listed) => groupRepositories(listed).map(({ owner, repositories }) => ({ group: owner, options: repositories.map((r) => ({ value: r, label: repositoryName(r) })) }));

/**
 * The repositories the GitHub App is installed on, for a picker. `use` is given the list kept from the last visit
 * at once, when there is one, and then the list as GitHub has it now when it differs.
 * @param {(repositories: string[]) => void} use
 * @param {{ onMeta?: (meta: any) => void, onError?: (message: string) => void }} [options]
 * @returns {Promise<{ repositories: string[], meta: any }>}
 */
export async function installedRepositories(use, options) {
  const kept = recallAnswer(REPOSITORIES);
  const usedKept = Array.isArray(kept) && kept.length > 0;
  if (usedKept) use(kept);
  const meta = await api("GET", "/api/meta");
  options?.onMeta?.(meta);
  if (meta.repositoriesError) {
    if (options?.onError) {
      options.onError(meta.repositoriesError);
      return { repositories: [], meta };
    }
    throw new Error(meta.repositoriesError);
  }
  keepAnswer(REPOSITORIES, meta.repositories);
  if (!usedKept || JSON.stringify(meta.repositories) !== JSON.stringify(kept)) use(meta.repositories);
  return { repositories: meta.repositories, meta };
}

/**
 * Two selects that pick one repository: its organization, then the repository, off until there is an organization.
 * `list` takes the repositories to offer. `choose` puts both on a stored one, which stays choosable when it is no
 * longer listed. With none stored a lone organization is chosen and its repository is left to the person.
 * @param {HTMLSelectElement} org @param {HTMLSelectElement} repository @param {() => void} [onChange] the person chose in either
 */
export function repositorySelects(org, repository, onChange = () => {}) {
  /** Null until the repositories are known, when nothing can be called missing. @type {ReturnType<typeof groupRepositories> | null} */
  let groups = null;
  let stored = "";
  let picked = false;

  /** `name` as GitHub currently spells it, if listed. @param {string} name @param {string[]} listed */
  const listedAs = (name, listed) => listed.find((l) => sameName(l, name)) ?? name;

  /** @param {HTMLSelectElement} select @param {string} placeholder @param {import("./combobox.js").ComboOption[]} options @param {string} value */
  const fill = (select, placeholder, options, value) => {
    const first = new Option(placeholder, "", true, true);
    first.disabled = true;
    select.replaceChildren(first, ...options.map((o) => new Option(o.detail && groups ? `${o.label} (${o.detail})` : o.label, o.value)));
    select.value = value;
  };

  /** @param {string} owner @param {string} chosen @param {boolean} [matchOnly] */
  const showRepositories = (owner, chosen, matchOnly = false) => {
    const listed = groups?.find((g) => g.owner === owner)?.repositories ?? [];
    const kept = stored && sameName(repositoryOwner(stored), owner) ? listedAs(stored, listed) : "";
    const options = keepCurrent(listed.map((r) => ({ value: r, label: repositoryName(r) })), kept, repositoryName(kept));
    const value = chosen ? (matchOnly ? (options.find((o) => sameName(o.value, chosen))?.value ?? "") : listedAs(chosen, listed)) : "";
    fill(repository, owner ? "Choose a repository" : "Choose an organization first", options, value);
    repository.disabled = !owner;
  };

  /** @param {string} [currentOrg] @param {string} [currentRepo] */
  const render = (currentOrg, currentRepo) => {
    const owners = (groups ?? []).map((g) => g.owner);
    const kept = stored && listedAs(repositoryOwner(stored), owners);
    const options = keepCurrent(owners.map((o) => ({ value: o, label: o })), kept);
    const owner = currentOrg !== undefined
      ? (options.find((o) => sameName(o.value, currentOrg))?.value ?? "")
      : (kept || (owners.length === 1 ? String(owners[0]) : ""));
    fill(org, "Choose an organization", options, owner);
    showRepositories(owner, currentRepo ?? stored, currentRepo !== undefined);
  };

  org.addEventListener("change", () => {
    picked = true;
    showRepositories(org.value, "");
    onChange();
  });
  repository.addEventListener("change", () => {
    picked = true;
    onChange();
  });

  return {
    /** @param {string[]} repositories */
    list(repositories) {
      const previousOrg = org.value;
      const previousRepo = repository.value;
      groups = groupRepositories(repositories);
      if (picked) render(previousOrg, previousRepo);
      else render();
      if (!sameName(previousRepo, repository.value)) onChange();
    },
    choose(name = "") {
      stored = name;
      picked = false;
      render();
    },
  };
}

/** @typedef {{ group: HTMLDivElement, details: HTMLDetailsElement, boxes: { box: HTMLInputElement, label: HTMLLabelElement, name: string }[] }} RepositoryGroupEntry */

/** One organization: a checkbox and a count for all of it, then a checkbox per repository. @param {ReturnType<typeof groupRepositories>[number]} group @param {string[]} chosen @param {string[] | null} installed @returns {RepositoryGroupEntry} */
function repositoryGroup({ owner, repositories }, chosen, installed) {
  const boxes = repositories.map((r) => {
    const box = checkbox();
    box.name = "repositories";
    box.value = r;
    box.checked = chosen.some((c) => sameName(c, r));
    const label = el("label", undefined, "check");
    const shortName = repositoryName(r);
    label.append(box, installed && !installed.some((i) => sameName(i, r)) ? `${shortName} (not installed)` : shortName);
    return { box, label, name: shortName.toLowerCase() };
  });
  const all = checkbox();
  all.setAttribute("aria-label", `All repositories in ${owner}`);
  const allWrap = el("label", undefined, "repository-group-check");
  allWrap.append(all);
  const tally = el("span", undefined, "tally");
  const sync = () => {
    const checked = boxes.filter(({ box }) => box.checked).length;
    all.checked = checked === boxes.length;
    all.indeterminate = checked > 0 && checked < boxes.length;
    tally.textContent = `${checked} of ${boxes.length}`;
  };
  sync();
  const summary = el("summary");
  summary.append(owner, tally);
  const details = el("details");
  details.append(summary, ...boxes.map(({ label }) => label));
  const group = el("div", undefined, "repository-group");
  group.append(allWrap, details);
  group.addEventListener("change", (e) => {
    if (e.target === all) for (const { box } of boxes) box.checked = all.checked;
    sync();
  });
  return { group, details, boxes };
}

/** Show the repositories whose short name matches and open the groups holding one. An empty query shows them all, with only the groups holding a selection open. @param {RepositoryGroupEntry[]} groups @param {HTMLElement} empty @param {string} query */
function filterRepositories(groups, empty, query) {
  const q = query.trim().toLowerCase();
  let found = false;
  const single = groups.length === 1;
  for (const { group, details, boxes } of groups) {
    let matches = false;
    for (const { label, name } of boxes) {
      const match = name.includes(q);
      label.hidden = !match;
      matches ||= match;
    }
    group.hidden = !matches;
    details.open = q ? matches : boxes.some(({ box }) => box.checked) || single;
    found ||= matches;
  }
  empty.hidden = found;
}

/**
 * A `.repository-list`: a filter box, then `options` as `repositories` checkboxes under their organizations, `chosen` ones checked.
 * @param {HTMLElement} list @param {string[]} options @param {string[]} chosen @param {string[] | null} [installed] marks options outside it as not installed
 */
export function repositoryPicker(list, options, chosen, installed = null) {
  if (!options.length) return list.replaceChildren(el("p", "No repositories to choose from", "field-hint"));
  const filter = el("input");
  filter.type = "search";
  filter.placeholder = "Filter repositories";
  filter.autocomplete = "off";
  filter.setAttribute("aria-label", "Filter repositories");
  filter.setAttribute("data-1p-ignore", "");
  const groups = groupRepositories(options).map((g) => repositoryGroup(g, chosen, installed));
  const empty = el("p", "No matches", "field-hint none");
  filter.addEventListener("input", () => filterRepositories(groups, empty, filter.value));
  filter.addEventListener("keydown", (e) => {
    // Enter would submit the form around it. Escape clears the filter without closing the dialog.
    if (e.key === "Enter") e.preventDefault();
    if (e.key === "Escape" && filter.value) {
      e.preventDefault();
      filter.value = "";
      filterRepositories(groups, empty, "");
    }
  });
  list.replaceChildren(filter, ...groups.map(({ group }) => group), empty);
  filterRepositories(groups, empty, "");
}

/** Actions for a repository name: its runs in Pipeline, creating a schedule, GitHub, and copying its name. @param {string} repository @returns {import("./elements.js").Action[]} */
export function repositoryActions(repository) {
  const runsHref = `/runs?${new URLSearchParams({ repository })}`;
  const scheduleHref = newScheduleHref({ repository });
  const githubHref = `https://github.com/${repository.split("/").map(encodeURIComponent).join("/")}`;
  return [
    { label: "Runs in this repository", icon: "activity", href: runsHref },
    { label: "New schedule in this repository…", icon: "calendar-sync", href: scheduleHref },
    { label: "Open on GitHub", icon: "github", href: githubHref },
    {
      label: "Copy name",
      icon: "copy",
      run: async () => {
        if (!(await copyText(repository))) throw new Error("Could not copy repository name");
        notify(`Copied ${repository}`);
      },
    },
  ];
}

/** A repository's name as a link to its runs, the place to see what it is doing. @param {string} repository */
export function repositoryLink(repository) {
  const a = el("a", repository);
  a.href = `/runs?${new URLSearchParams({ repository })}`;
  a.title = `Runs in ${repository}`;
  return contextMenu(a, () => [repositoryActions(repository)]);
}

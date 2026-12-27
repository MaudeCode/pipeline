// @ts-check
import { el } from "./elements.js";

/** @param {string} repository @param {string} [id] @param {string} [name] */
export function flagLink(repository, id, name = id ?? "Feature Flags") {
  const a = el("a", name);
  a.href = "/feature-flags?" + new URLSearchParams(id ? { flag: repository + "/" + id } : { repository });
  return a;
}

/** @param {string} repository @param {any} [build] */
export function releaseLink(repository, build) {
  const a = el("a", build ? `${build.version} (${build.number})` : "Releases");
  a.href = "/releases?" + new URLSearchParams({ repository, ...(build && { build: "run-" + build.runId }) });
  return a;
}

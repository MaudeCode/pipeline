import { expect, spyOn, test } from "bun:test";
import { groupRepositories } from "../public/lib/format.js";
import { installedRepositories } from "../public/ui/repositories.js";
import { browserGlobals } from "./browser-globals";
import { harness } from "./harness";

test("groupRepositories sorts owners and repositories case-insensitively, merges owners differing only in case, and keeps full names", () => {
  expect(groupRepositories(["zeta/one", "Acme/web", "beta/Zed", "acme/API", "beta/alpha"])).toEqual([
    { owner: "Acme", repositories: ["acme/API", "Acme/web"] },
    { owner: "beta", repositories: ["beta/alpha", "beta/Zed"] },
    { owner: "zeta", repositories: ["zeta/one"] },
  ]);
});

test("installedRepositories delivers cached then fresh repositories, passes meta, and routes repositoriesError", async () => {
  const storage = new Map<string, string>();
  const page = Object.assign(new EventTarget(), {
    getElementById: () => ({ textContent: JSON.stringify({ version: "test" }) }),
  });
  using _browser = browserGlobals(page, {
    localStorage: {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => { storage.set(k, v); },
    },
  });
  const fetch = spyOn(globalThis, "fetch");
  try {
    // First load caches repositories and passes full meta to onMeta.
    fetch.mockResolvedValueOnce(Response.json({ repositories: ["acme/one"], timeZones: ["UTC"] }));
    const seen: string[][] = [];
    const metas: unknown[] = [];
    const first = await installedRepositories((list) => seen.push(list), { onMeta: (meta) => metas.push(meta) });
    expect(seen).toEqual([["acme/one"]]);
    expect(metas).toEqual([{ repositories: ["acme/one"], timeZones: ["UTC"] }]);
    expect(first.repositories).toEqual(["acme/one"]);

    // Second load delivers cached list immediately, then updated fresh list when changed.
    fetch.mockResolvedValueOnce(Response.json({ repositories: ["acme/one", "acme/two"], timeZones: ["UTC"] }));
    const secondSeen: string[][] = [];
    await installedRepositories((list) => secondSeen.push(list));
    expect(secondSeen).toEqual([["acme/one"], ["acme/one", "acme/two"]]);

    // Unchanged fresh list does not invoke `use` a second time.
    fetch.mockResolvedValueOnce(Response.json({ repositories: ["acme/one", "acme/two"], timeZones: ["UTC"] }));
    const unchangedSeen: string[][] = [];
    await installedRepositories((list) => unchangedSeen.push(list));
    expect(unchangedSeen).toEqual([["acme/one", "acme/two"]]);

    // repositoriesError still delivers onMeta and calls onError when supplied, or rejects otherwise.
    fetch.mockResolvedValueOnce(Response.json({ repositories: [], repositoriesError: "GitHub unavailable", timeZones: ["UTC"] }));
    const errors: string[] = [];
    const errorMetas: unknown[] = [];
    const errored = await installedRepositories(() => {}, {
      onMeta: (meta) => errorMetas.push(meta),
      onError: (msg) => errors.push(msg),
    });
    expect(errors).toEqual(["GitHub unavailable"]);
    expect(errorMetas).toEqual([{ repositories: [], repositoriesError: "GitHub unavailable", timeZones: ["UTC"] }]);
    expect(errored.repositories).toEqual([]);

    fetch.mockResolvedValueOnce(Response.json({ repositories: [], repositoriesError: "GitHub unavailable", timeZones: ["UTC"] }));
    await expect(installedRepositories(() => {})).rejects.toThrow("GitHub unavailable");
  } finally {
    fetch.mockRestore();
  }
});

test("the schedule editor submits repository only: the organization picker has no name", async () => {
  const h = await harness();
  try {
    const { text } = await h.call("GET", "/");
    expect(text).toMatch(/<select (?![^>]*name=)[^>]*id="f-org"/);
    expect(text).toMatch(/<select [^>]*id="f-repository"[^>]*name="repository"/);
  } finally {
    await h.cleanup();
  }
});

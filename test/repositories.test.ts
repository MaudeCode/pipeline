import { expect, spyOn, test } from "bun:test";
import { groupRepositories } from "../public/lib/format.js";
import { installedRepositories, repositorySelects } from "../public/ui/repositories.js";
import { harness, withGlobals } from "./harness";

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
  await withGlobals({
    document: page,
    window: new EventTarget(),
    localStorage: {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => { storage.set(k, v); },
    },
  }, async () => {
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
});

test("repositorySelects preserves a user-picked repository across refreshes and notifies when it disappears", () => {
  class FakeOption {
    disabled = false;
    constructor(public text: string, public value: string) {}
  }
  class FakeSelect extends EventTarget {
    options: FakeOption[] = [];
    value = "";
    disabled = false;
    replaceChildren(...children: FakeOption[]) {
      this.options = children;
    }
  }
  withGlobals({ document: new EventTarget(), window: new EventTarget(), Option: FakeOption }, () => {
    const org = new FakeSelect();
    const repo = new FakeSelect();
    let changes = 0;
    const selects = repositorySelects(org as unknown as HTMLSelectElement, repo as unknown as HTMLSelectElement, () => { changes++; });

    // Cached list loads while editing an existing schedule, then the user switches to another repository.
    selects.choose("org-a/one");
    selects.list(["org-a/one", "org-b/two"]);
    expect(org.value).toBe("org-a");
    expect(repo.value).toBe("org-a/one");

    org.value = "org-b";
    org.dispatchEvent(new Event("change"));
    repo.value = "org-b/two";
    repo.dispatchEvent(new Event("change"));
    expect(changes).toBe(2);

    // Fresh list adds another repository while keeping the picked one: active selection stays intact, no extra onChange.
    selects.list(["org-a/one", "org-b/two", "org-c/three"]);
    expect(org.value).toBe("org-b");
    expect(repo.value).toBe("org-b/two");
    expect(changes).toBe(2);

    // Fresh list drops the picked repository: repository clears and onChange fires so dependent pickers reload.
    selects.list(["org-a/one", "org-b/other"]);
    expect(org.value).toBe("org-b");
    expect(repo.value).toBe("");
    expect(changes).toBe(3);
  });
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

import { expect, test } from "bun:test";
import { commitMenuActions, releaseRepositoryActions, releaseWaits, versionMenuActions, waitMessage } from "../public/ui/release-actions.js";

const t0 = Date.parse("2026-11-02T12:00:00Z");

test("post-dispatch waits scope by repository and action slot, clear on arrival, and expire at deadline", () => {
  const waits = releaseWaits(120_000);
  const cut = waits.start("Example-Org/Api", "cut", "v1.5.0", 10, t0);
  expect(cut).toEqual({
    repository: "Example-Org/Api",
    kind: "cut",
    tag: "v1.5.0",
    since: t0,
    deadline: t0 + 120_000,
    seen: 10,
  });

  const beforeRun = {
    latest: { tag: "v1.4.0" },
    runs: [{ id: 9, active: false }],
    attempt: { tag: "v1.5.0", run: { id: 10 } },
  };
  // Repository-scoped (case-insensitive): another repository never sees this wait.
  expect(waits.pending("example-org/web", "release", beforeRun, t0 + 5_000)).toBeNull();
  expect(waits.any("example-org/web", beforeRun, t0 + 5_000)).toBe(false);
  expect(waits.pending("example-org/api", "release", beforeRun, t0 + 5_000)).toEqual(cut);
  expect(waits.any("example-org/api", beforeRun, t0 + 5_000)).toBe(true);

  // Switching away and returning still sees the wait until a new attempt run or tag runs appear.
  expect(waits.pending("example-org/api", "release", { latest: { tag: "v1.5.0" }, runs: [], attempt: null }, t0 + 10_000)).toEqual(cut);
  expect(waits.pending("example-org/api", "release", { latest: { tag: "v1.5.0" }, runs: [{ id: 11 }], attempt: null }, t0 + 10_000)).toBeNull();
  expect(waits.pending("example-org/api", "release", { latest: { tag: "v1.4.0" }, runs: [], attempt: { tag: "v1.5.0", run: { id: 11 } } }, t0 + 10_000)).toBeNull();

  // Expires at the deadline.
  expect(waits.pending("example-org/api", "release", beforeRun, t0 + 119_999)).toEqual(cut);
  expect(waits.pending("example-org/api", "release", beforeRun, t0 + 120_000)).toBeNull();
});

test("rebuild, public submission, staging, and production waits track independently on one repository", () => {
  const waits = releaseWaits(120_000);
  const repo = "acme-labs/app";
  const rebuild = waits.start(repo, "rebuild", "v2.0.0", 20, t0);
  const pub = waits.start(repo, "public", "v2.0.0", 30, t0);
  const staging = waits.start(repo, "staging", "abcdef1234567890", 40, t0);
  const prod = waits.start(repo, "production", "1234567890abcdef", 50, t0);

  const view = {
    latest: { tag: "v2.0.0" },
    rebuild: { tag: "v2.0.0", run: { id: 20 } },
    public: { runs: [{ tag: "v2.0.0", run: { id: 30 } }] },
    deployment: {
      staging: { latestRun: { id: 40 } },
      production: { latestRun: { id: 50 } },
    },
  };

  expect(waits.pending(repo, "release", view, t0 + 1_000)).toEqual(rebuild);
  expect(waits.pending(repo, "public", view, t0 + 1_000)).toEqual(pub);
  expect(waits.pending(repo, "staging", view, t0 + 1_000)).toEqual(staging);
  expect(waits.pending(repo, "production", view, t0 + 1_000)).toEqual(prod);
  expect(waits.any(repo, view, t0 + 1_000)).toBe(true);

  // Each slot settles independently as its run arrives.
  const settledStaging = {
    ...view,
    deployment: { staging: { latestRun: { id: 41 } }, production: { latestRun: { id: 50 } } },
  };
  expect(waits.pending(repo, "staging", settledStaging, t0 + 2_000)).toBeNull();
  expect(waits.pending(repo, "production", settledStaging, t0 + 2_000)).toEqual(prod);

  const allSettled = {
    latest: { tag: "v2.0.0" },
    rebuild: { tag: "v2.0.0", run: { id: 21 } },
    public: { runs: [{ tag: "v2.0.0", run: { id: 31 } }] },
    deployment: {
      staging: { latestRun: { id: 41 } },
      production: { latestRun: { id: 51 } },
    },
  };
  expect(waits.any(repo, allSettled, t0 + 3_000)).toBe(false);

  expect(waitMessage(rebuild)).toBe("Waiting for GitHub to start v2.0.0's runs…");
  expect(waitMessage(pub)).toBe("Waiting for GitHub to start v2.0.0…");
  expect(waitMessage(staging)).toBe("Waiting for GitHub to start abcdef1…");
  expect(waitMessage(prod)).toBe("Waiting for GitHub to start 1234567…");
});

const noopHandlers = {
  cut: async () => {},
  makePublic: async () => {},
  deploy: async () => {},
  openPatcher: () => {},
  remove: async () => {},
};

const baseState = {
  view: null as any,
  fresh: true,
  cutting: false,
  submitting: false,
  deployingStaging: false,
  deployingProduction: false,
  waitingRelease: false,
  waitingPublic: false,
  stagingActive: false,
  waitingProduction: false,
  linked: false,
};

test("releaseRepositoryActions orders suggested bumps, deduplicates Retry, and disables starting actions when loading or stale", () => {
  // Loading (no view): starting cut + automatic patch disabled; GitHub, Runs, Copy name, Remove enabled.
  const loading = releaseRepositoryActions("acme-labs/site", baseState, noopHandlers);
  expect(loading.release.map((a) => [a.label, Boolean(a.disabled)])).toEqual([["Cut release", true]]);
  expect(loading.patch?.disabled).toBe(true);
  expect(loading.github.href).toBe("https://github.com/acme-labs/site");
  expect(loading.github.disabled).toBeUndefined();
  expect(loading.newSchedule.label).toBe("New schedule in this repository…");
  expect(loading.newSchedule.href).toBe("/?new&repository=acme-labs%2Fsite");
  expect(loading.newSchedule.disabled).toBeUndefined();
  expect(loading.menu.flat().some((a) => Boolean(a && a.label === "New schedule in this repository…"))).toBe(true);
  expect(loading.remove?.danger).toBe(true);
  expect(loading.remove?.disabled).toBeUndefined();

  // Linked repository (opened from Feature Flags, not on Releases): omits patch and remove.
  const linked = releaseRepositoryActions("acme-labs/docs", {
    ...baseState,
    linked: true,
    view: {
      htmlUrl: "https://github.com/acme-labs/docs",
      head: { sha: "abcdef1234567890", message: "docs: update" },
      next: { patch: "v1.0.1", minor: "v1.1.0", major: "v2.0.0" },
      suggested: { bump: null, reason: "251 commits since v1.0.0, too many to read" },
    },
  }, noopHandlers);
  expect(linked.release.map((a) => a.label)).toEqual(["Cut v1.0.1 · Patch", "Cut v1.1.0 · Minor", "Cut v2.0.0 · Major"]);
  expect(linked.patch).toBeNull();
  expect(linked.patchButton).toBeNull();
  expect(linked.remove).toBeNull();

  // Failed tag-last version comes first as Retry and is not offered twice; stale view disables all starting actions.
  const staleFailed = releaseRepositoryActions("acme-labs/cli", {
    ...baseState,
    fresh: false,
    view: {
      htmlUrl: "https://github.com/acme-labs/cli",
      head: { sha: "1234567890abcdef", message: "fix: cli" },
      latest: { tag: "v0.4.0" },
      attempt: { tag: "v0.5.0", state: "failed" },
      next: { patch: "v0.4.1", minor: "v0.5.0", major: "v1.0.0" },
      suggested: { bump: "minor", reason: "1 feature since v0.4.0" },
      rebuild: { tag: "v0.4.0", available: true, run: null },
      public: { runs: [] },
      deployment: {
        staging: { workflow: "deploy-staging.yml", deployedSha: "fedcba9876543210", latestRun: null },
        production: { workflow: "promote-production.yml", deployedSha: null, latestRun: null },
        canPromote: true,
      },
      patch: { afterDays: 30 },
    },
  }, noopHandlers);
  expect(staleFailed.release.map((a) => [a.label, Boolean(a.disabled)])).toEqual([
    ["Retry v0.5.0", true],
    ["Cut v0.4.1 · Patch", true],
    ["Cut v1.0.0 · Major", true],
  ]);
  expect(staleFailed.publish?.disabled).toBe(true);
  expect(staleFailed.submit?.label).toBe("Submit v0.4.0 for review");
  expect(staleFailed.submit?.disabled).toBe(true);
  expect(staleFailed.deployStaging?.disabled).toBe(true);
  expect(staleFailed.promote?.label).toBe("Promote fedcba9");
  expect(staleFailed.promote?.disabled).toBe(true);
  expect(staleFailed.patch?.disabled).toBe(false);
  expect(staleFailed.patch?.active).toBe(true);
  expect(staleFailed.patchButton?.label).toBe("Automatic patch after 30 days");
  expect(staleFailed.remove?.disabled).toBeUndefined();
});

test("commitMenuActions and versionMenuActions reflect tag-last vs tag mode and empty custom tags", () => {
  const commit = { sha: "abcdef1234567890", message: "feat: menu", url: "https://github.com/acme-labs/cli/commit/abcdef1234567890" };

  const dispatchEmptyTag = commitMenuActions("acme-labs/cli", {
    view: { mode: "dispatch", htmlUrl: "https://github.com/acme-labs/cli" },
    commit,
    tag: "",
    fresh: true,
    cutting: false,
  }, noopHandlers);
  const first = dispatchEmptyTag[0]?.[0];
  expect(first && first.label).toBe("Release at abcdef1");
  expect(first && first.disabled).toBe(true);

  const tagMode = commitMenuActions("example-org/api", {
    view: { mode: "tag", htmlUrl: "https://github.com/example-org/api" },
    commit,
    tag: "v1.5.0",
    fresh: true,
    cutting: false,
  }, noopHandlers);
  expect(tagMode).toHaveLength(1);
  expect(tagMode[0]?.filter(Boolean).map((a) => a && a.label)).toEqual(["Open on GitHub", "Copy SHA", "Copy message"]);

  const version = versionMenuActions({ tag: "v1.4.0", url: "https://github.com/example-org/api/releases/tag/v1.4.0" });
  expect(version[0]?.filter(Boolean).map((a) => a && a.label)).toEqual(["Open on GitHub", "Copy version"]);
});

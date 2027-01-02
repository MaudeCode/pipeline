import { expect, test } from "bun:test";
import { releaseForm, releaseWaits, waitMessage } from "../public/ui/release-actions.js";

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

/** The form as it opens: Retry is checked in the page, and the person has chosen nothing. */
const OPENED = { bump: "retry", custom: "", chosen: false, offeredRetry: "", fresh: true, cutting: "" };
const view = {
  mode: "tag",
  defaultBranch: "main",
  head: { sha: "abcdef1234567890" },
  next: { patch: "v1.4.1", minor: "v1.5.0", major: "v2.0.0" },
  suggested: { bump: "minor", reason: "1 feature since v1.4.0" },
  attempt: null as any,
};
const failed = { ...view, mode: "dispatch", attempt: { tag: "v1.5.0", state: "failed", badge: { label: "v1.5.0 failed" } } };

test("the cut form chooses the suggested bump until the person chooses, and nothing before GitHub has answered", () => {
  expect(releaseForm(null, { ...OPENED, fresh: false })).toMatchObject({ bump: "retry", hidden: ["retry"], hint: "", label: "Cut release", disabled: true, effect: "" });
  expect(releaseForm(view, OPENED)).toEqual({
    bump: "minor",
    tags: { ...view.next, retry: "" },
    hidden: ["retry"],
    hint: "Minor suggested · 1 feature since v1.4.0",
    label: "Cut v1.5.0",
    disabled: false,
    effect: "Tags main at abcdef1 and starts the release workflow",
  });
  // A refresh that changes the suggestion moves the choice only while it is not the person's.
  const fixes = { ...view, suggested: { bump: "patch", reason: "No features since v1.4.0" } };
  expect(releaseForm(fixes, { ...OPENED, bump: "minor" })).toMatchObject({ bump: "patch", label: "Cut v1.4.1" });
  expect(releaseForm(fixes, { ...OPENED, bump: "major", chosen: true })).toMatchObject({ bump: "major", label: "Cut v2.0.0", hint: "Patch suggested · No features since v1.4.0" });
  // With none suggested, Patch stands in for the Retry the page opens with.
  expect(releaseForm({ ...view, suggested: { bump: null, reason: "251 commits since v1.4.0, too many to read" } }, OPENED))
    .toMatchObject({ bump: "patch", label: "Cut v1.4.1", hint: "251 commits since v1.4.0, too many to read" });
});

test("the cut form offers a failed version once, as Retry, and makes it the choice once", () => {
  expect(releaseForm(failed, OPENED)).toMatchObject({
    bump: "retry", hidden: ["minor"], hint: "Retry suggested · v1.5.0 failed", label: "Cut v1.5.0", effect: "Starts the release workflow on main at abcdef1",
  });
  // It fails while being followed: it becomes the choice, also over one the person made.
  expect(releaseForm(failed, { ...OPENED, bump: "major", chosen: true }).bump).toBe("retry");
  expect(releaseForm(failed, { ...OPENED, bump: "major", chosen: true, offeredRetry: "v1.5.0" }).bump).toBe("major");
  // Once it has shipped there is nothing to retry.
  expect(releaseForm({ ...view, suggested: null }, { ...OPENED, chosen: true, offeredRetry: "v1.5.0" })).toMatchObject({ bump: "patch", hidden: ["retry"] });
});

test("the cut button needs a version and a fresh answer, and says what is being cut", () => {
  const custom = { ...OPENED, bump: "custom", chosen: true };
  expect(releaseForm(view, custom)).toMatchObject({ bump: "custom", label: "Cut release", disabled: true });
  expect(releaseForm(view, { ...custom, custom: " v3.0.0-rc.1 " })).toMatchObject({ bump: "custom", label: "Cut v3.0.0-rc.1", disabled: false });
  expect(releaseForm(view, { ...OPENED, fresh: false })).toMatchObject({ label: "Cut v1.5.0", disabled: true });
  expect(releaseForm(view, { ...OPENED, cutting: "v1.4.1" })).toMatchObject({ label: "Cutting v1.4.1…", disabled: true });
});

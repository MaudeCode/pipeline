import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import ios from "../.github/workflows/ios.yml";
import release from "../.github/workflows/release.yml";

test("Duo CI reserves pull requests for native inputs and checks shared integration paths on main", () => {
  const { pull_request, push } = ios.on;
  expect(push.branches).toEqual(["main"]);
  const routes = (file: string) => [pull_request, push].map(event =>
    event.paths.some((pattern: string) => new Bun.Glob(pattern).match(file)));
  for (const file of ["ios/Scheduler/Scheduler.swift", "ios/simulator-site.ts", "ios/SchedulerUITests/RailNavigationTests.swift",
    "design/Scheduler.icon/icon.json", "public/lib/duo.js", ".github/workflows/ios.yml"]) {
    expect(routes(file), file).toEqual([true, true]);
  }
  for (const file of ["test/harness.ts", "test/fake-oidc.ts", "package.json", "bun.lock", "src/app.ts", "src/oidc.ts", "public/lib/api.js", "public/style.css"]) {
    expect(routes(file), file).toEqual([false, true]);
  }
  for (const file of ["README.md", "scripts/check-web-app.mjs", "test/ios-workflow.test.ts"]) {
    expect(routes(file), file).toEqual([false, false]);
  }
});

test("Duo PRs take the simulator-free job and never produce a release verification pass", () => {
  const { pr, build } = ios.jobs;
  expect(pr?.if).toBe("github.event_name == 'pull_request'");
  expect(build.if).toBe("github.event_name != 'pull_request'");
  expect(pr.needs).toBe("guard");
  expect(build.needs).toBe("guard");
  expect(ios.jobs.guard["runs-on"]).toBe("ubuntu-24.04");
});

test("TestFlight depends on the Duo workflow at the commit being archived", () => {
  const jobs = release.jobs;
  const upload = jobs["publish-ios"];
  const checks = upload.needs.map((id: string) => jobs[id]);
  const verify = checks.find((job: { uses?: string }) => job.uses === "./.github/workflows/ios.yml");
  expect(verify).toBeDefined();
  const checkout = (job: typeof upload) => job.steps.find((step: { uses?: string }) => step.uses?.startsWith("actions/checkout@"));
  expect(verify.with.sha).toBe("${{ needs.preflight.outputs.sha }}");
  expect(checkout(upload).with.ref).toBe(verify.with.sha);
  expect(checkout(ios.jobs.build).with.ref).toBe("${{ inputs.sha || github.sha }}");
  const preflight = jobs.preflight.steps.find((step: { id?: string }) => step.id === "check");
  expect(preflight.with.checks.trim().split("\n")).toContain(`ios.yml: ${ios.jobs.build.name ?? "build"}`);
});

test("every workflow checkout disables credential persistence", () => {
  type Workflow = { jobs?: Record<string, { steps?: Array<{ uses?: string; with?: Record<string, unknown> }> }> };
  const files = readdirSync(".github/workflows").filter((name) => name.endsWith(".yml") || name.endsWith(".yaml")).sort();
  const counts = new Map<string, number>();
  for (const file of files) {
    const workflow = Bun.YAML.parse(readFileSync(`.github/workflows/${file}`, "utf8")) as Workflow;
    let checkouts = 0;
    for (const [jobId, job] of Object.entries(workflow.jobs ?? {})) {
      for (const step of job.steps ?? []) {
        if (!step.uses?.startsWith("actions/checkout@")) continue;
        checkouts += 1;
        expect(step.with?.["persist-credentials"], `${file}:${jobId}`).toBe(false);
      }
    }
    counts.set(file, checkouts);
  }
  for (const required of ["ci.yml", "ios.yml", "release.yml"]) {
    expect(counts.get(required), `${required} checkout count`).toBeGreaterThan(0);
  }
});

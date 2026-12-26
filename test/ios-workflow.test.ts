import { expect, test } from "bun:test";
import ios from "../.github/workflows/ios.yml";
import release from "../.github/workflows/release.yml";

test("Duo CI covers bridge and simulator changes on pull requests and main", () => {
  const { pull_request, push } = ios.on;
  const paths = pull_request.paths.map((pattern: string) => new Bun.Glob(pattern));
  for (const file of ["public/lib/api.js", "src/oidc.ts", "test/harness.ts", "ios/simulator-site.ts", "bun.lock"]) {
    expect(paths.some((glob: Bun.Glob) => glob.match(file)), file).toBe(true);
  }
  expect(push).toMatchObject({ branches: ["main"], paths: pull_request.paths });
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

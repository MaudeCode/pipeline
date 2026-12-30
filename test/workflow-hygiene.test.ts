import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";

type WorkflowStep = {
  uses?: string;
  with?: Record<string, unknown>;
  run?: string;
  env?: Record<string, string>;
};

type WorkflowJob = {
  "runs-on"?: string;
  env?: Record<string, string>;
  steps?: WorkflowStep[];
};

type WorkflowDoc = {
  env?: Record<string, string>;
  jobs?: Record<string, WorkflowJob>;
};

const WORKFLOW_DIR = ".github/workflows";
const workflowFiles = () =>
  readdirSync(WORKFLOW_DIR)
    .filter((name) => name.endsWith(".yml") || name.endsWith(".yaml"))
    .sort();

const loadWorkflow = (file: string): { raw: string; doc: WorkflowDoc } => {
  const raw = readFileSync(`${WORKFLOW_DIR}/${file}`, "utf8");
  const doc = Bun.YAML.parse(raw) as WorkflowDoc;
  return { raw, doc };
};

test("Bun version pins stay aligned across .bun-version, Dockerfile, package.json, and workflows", () => {
  const bunVersion = readFileSync(".bun-version", "utf8").trim();
  expect(bunVersion).toMatch(/^\d+\.\d+\.\d+$/);

  const dockerfile = readFileSync("Dockerfile", "utf8");
  const dockerMatch = dockerfile.match(/^FROM\s+oven\/bun:([^\s-@]+)/m);
  expect(dockerMatch?.[1]).toBe(bunVersion);

  const pkg = JSON.parse(readFileSync("package.json", "utf8")) as {
    devDependencies?: Record<string, string>;
  };
  expect(pkg.devDependencies?.["@types/bun"]).toBe(bunVersion);

  let setupBunSteps = 0;
  for (const file of workflowFiles()) {
    const { doc } = loadWorkflow(file);
    expect(doc.jobs, `${file} jobs`).toBeDefined();
    for (const [jobId, job] of Object.entries(doc.jobs ?? {})) {
      for (const step of job.steps ?? []) {
        if (!step.uses?.startsWith("oven-sh/setup-bun@")) continue;
        setupBunSteps += 1;
        expect(step.with?.["bun-version-file"], `${file}:${jobId}`).toBe(".bun-version");
        expect(step.with?.["bun-version"], `${file}:${jobId}`).toBeUndefined();
      }
    }
  }
  expect(setupBunSteps).toBeGreaterThanOrEqual(5);

  const ci = loadWorkflow("ci.yml");
  expect(ci.raw.match(/&setup-bun\b/g)).toHaveLength(1);
  expect(ci.raw.match(/\*setup-bun\b/g)).toHaveLength(2);
  expect(ci.raw.match(/uses:\s*oven-sh\/setup-bun@/g)).toHaveLength(1);
});

test("Xcode runner and DEVELOPER_DIR stay aligned across ios.yml and release.yml", () => {
  const ios = loadWorkflow("ios.yml").doc;
  const release = loadWorkflow("release.yml").doc;
  const xcodeJobs = [
    ["ios.yml:pr", ios.jobs?.pr],
    ["ios.yml:build", ios.jobs?.build],
    ["release.yml:publish-ios", release.jobs?.["publish-ios"]],
  ] as const;

  const developerDirs = new Set<string>();
  const runners = new Set<string>();
  for (const [label, job] of xcodeJobs) {
    expect(job, label).toBeDefined();
    const developerDir = job?.env?.DEVELOPER_DIR;
    expect(developerDir, `${label} DEVELOPER_DIR`).toMatch(
      /^\/Applications\/Xcode_[\d.]+\.app\/Contents\/Developer$/,
    );
    expect(job?.["runs-on"], `${label} runs-on`).toMatch(/^xcode-\d+/);
    developerDirs.add(developerDir!);
    runners.add(job!["runs-on"]!);
  }
  expect(developerDirs.size).toBe(1);
  expect(runners.size).toBe(1);
});

test("the CI gate needs the browser checks on a pull request and nowhere else", () => {
  const script = loadWorkflow("ci.yml").doc.jobs?.check?.steps?.[0]?.run;
  expect(script).toBeDefined();
  const passes = (web: string, event: string) =>
    Bun.spawnSync(["bash", "-euo", "pipefail", "-c", script!], {
      env: {
        ...process.env,
        RESULTS: JSON.stringify({ test: { result: "success" }, web: { result: web }, docker: { result: "success" } }),
        PASSED: "{}",
        EVENT: event,
      },
    }).exitCode === 0;

  expect(passes("success", "pull_request")).toBe(true);
  expect(passes("skipped", "pull_request")).toBe(false);
  for (const event of ["push", "workflow_dispatch"]) expect(passes("skipped", event)).toBe(true);
  expect(passes("failure", "push")).toBe(false);
});

test("release.yml shares one GHCR revision-check helper across image and manifest without checking out in manifest", () => {
  const { doc } = loadWorkflow("release.yml");
  const helper = doc.env?.CHECK_GHCR_REVISION;
  const revisions = doc.env?.REVISIONS;
  expect(revisions).toBeDefined();
  expect(helper).toBeDefined();
  expect(helper).toContain("docker buildx imagetools inspect");
  expect(helper).toContain("$REVISIONS");
  expect(helper).toContain("not found");

  const imageSteps = doc.jobs?.image?.steps ?? [];
  const manifestSteps = doc.jobs?.manifest?.steps ?? [];
  expect(manifestSteps.some((step) => step.uses?.startsWith("actions/checkout@"))).toBe(false);

  for (const [jobName, steps] of [
    ["image", imageSteps],
    ["manifest", manifestSteps],
  ] as const) {
    const scripts = steps.map((step) => step.run ?? "").join("\n");
    expect(scripts, `${jobName} sources CHECK_GHCR_REVISION`).toContain("CHECK_GHCR_REVISION");
    expect(scripts, `${jobName} calls check_ghcr_revision`).toContain("check_ghcr_revision");
    expect(scripts, `${jobName} does not duplicate inline image inspect`).not.toContain(
      "--format '{{json .Image}}'",
    );
  }
});

test("release.yml CHECK_GHCR_REVISION helper distinguishes matching, missing, conflicting, and failed registry inspects", () => {
  const { doc } = loadWorkflow("release.yml");
  const helper = doc.env?.CHECK_GHCR_REVISION;
  const revisions = doc.env?.REVISIONS;
  expect(helper).toBeDefined();
  expect(revisions).toBeDefined();

  const runHelper = (dockerScript: string, sha = "aaa111") =>
    Bun.spawnSync(
      [
        "bash",
        "-euo",
        "pipefail",
        "-c",
        `
          docker() {
            ${dockerScript}
          }
          source <(printf '%s\\n' "$CHECK_GHCR_REVISION")
          state="$(check_ghcr_revision "ghcr.io/maudecode/pipeline:1.0.0-amd64" "${sha}")"
          printf '%s\\n' "$state"
        `,
      ],
      {
        env: {
          ...process.env,
          REVISIONS: revisions!,
          CHECK_GHCR_REVISION: helper!,
        },
      },
    );

  const singleMatch = runHelper(
    `printf '%s\\n' '{"config":{"Labels":{"org.opencontainers.image.revision":"aaa111"}}}'`,
  );
  expect(singleMatch.exitCode).toBe(0);
  expect(singleMatch.stdout.toString().trim()).toBe("present");

  const indexMatch = runHelper(
    `printf '%s\\n' '{"linux/amd64":{"config":{"Labels":{"org.opencontainers.image.revision":"aaa111"}}},"linux/arm64":{"config":{"Labels":{"org.opencontainers.image.revision":"aaa111"}}}}'`,
  );
  expect(indexMatch.exitCode).toBe(0);
  expect(indexMatch.stdout.toString().trim()).toBe("present");

  const mismatch = runHelper(
    `printf '%s\\n' '{"config":{"Labels":{"org.opencontainers.image.revision":"bbb222"}}}'`,
  );
  expect(mismatch.exitCode).not.toBe(0);
  expect(mismatch.stderr.toString()).toContain("already exists from another commit");

  const missing = runHelper(`echo "ERROR: ghcr.io/maudecode/pipeline:1.0.0-amd64: not found" >&2; return 1`);
  expect(missing.exitCode).toBe(0);
  expect(missing.stdout.toString().trim()).toBe("missing");

  const authFailure = runHelper(`echo "ERROR: 401 Unauthorized" >&2; return 1`);
  expect(authFailure.exitCode).not.toBe(0);
  expect(authFailure.stderr.toString()).toContain("401 Unauthorized");
});

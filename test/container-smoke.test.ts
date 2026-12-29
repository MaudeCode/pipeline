import { expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test(".dockerignore excludes local secrets and keeps existing exclusions without hiding runtime inputs", () => {
  const rules = readFileSync(".dockerignore", "utf8")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("#"))
    .map((line) => ({
      negated: line.startsWith("!"),
      glob: new Bun.Glob(line.replace(/^!/, "").replace(/\/+$/, "")),
    }));
  const ignored = (path: string) => {
    const segments = path.split("/");
    const prefixes = segments.map((_, index) => segments.slice(0, index + 1).join("/"));
    let excluded = false;
    for (const rule of rules) {
      if (prefixes.some((prefix) => rule.glob.match(prefix))) excluded = !rule.negated;
    }
    return excluded;
  };

  for (const secret of [
    "secrets/operator-token",
    "secrets/app.pem",
    "sub/secrets/token",
    ".env",
    ".env.local",
    "src/.env",
    "src/.env.production",
    "app.pem",
    "src/app.pem",
    "private.key",
    "src/private.key",
    "scheduler.sqlite",
    "scheduler.sqlite-wal",
    "src/local.sqlite-shm",
  ]) {
    expect(ignored(secret), secret).toBe(true);
  }
  for (const existing of [
    "node_modules/pkg/index.js",
    "data/scheduler.sqlite",
    ".git/config",
    ".github/workflows/ci.yml",
    "test/api.test.ts",
    "README.md",
    "ios/Package.swift",
    "design/icon.png",
    "scripts/container-smoke.sh",
  ]) {
    expect(ignored(existing), existing).toBe(true);
  }
  for (const runtime of ["package.json", "bun.lock", "src/main.ts", "public/app.js", "public/style.css"]) {
    expect(ignored(runtime), runtime).toBe(false);
  }
});

test("container smoke fails at readiness, prints logs and removes the mount when the mapped endpoint redirects", () => {
  const dir = mkdtempSync(join(tmpdir(), "pipeline-smoke-"));
  try {
    const result = Bun.spawnSync(["bash", "-c", `
      docker() {
        case "$1" in
          port) echo 127.0.0.1:41234 ;;
          logs) echo 'container diagnostic' ;;
        esac
      }
      sleep() { :; }
      curl() {
        echo "$*" >&2
        echo 302
      }
      source scripts/container-smoke.sh image version
    `], { env: { ...process.env, TMPDIR: dir, CONTAINER_DATABASE_URL: "" } });
    expect(result.exitCode).not.toBe(0);
    const output = result.stderr.toString() + result.stdout.toString();
    expect(output).toContain("127.0.0.1:41234/readyz");
    expect(output).toContain("did not return HTTP 200");
    expect(output).toContain("container diagnostic");
    expect(output).not.toContain("/api/");
    expect(readdirSync(dir)).toEqual([]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

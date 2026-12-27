import { expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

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

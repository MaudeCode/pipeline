import { expect, test } from "bun:test";
import { join } from "node:path";

test("the simulator site prints a working loopback origin and shuts down on interrupt", async () => {
  const site = Bun.spawn([process.execPath, join(import.meta.dir, "../ios/simulator-site.ts")], {
    env: { ...process.env, PORT: "0" }, stdout: "pipe", stderr: "inherit",
  });
  try {
    let output = "";
    for await (const chunk of site.stdout) {
      output += new TextDecoder().decode(chunk);
      if (output.includes("\n")) break;
    }
    const origin = output.trim();
    expect(origin).toMatch(/^http:\/\/localhost:\d+$/);
    expect((await fetch(origin + "/readyz")).status).toBe(200);
    expect((await fetch(origin + "/login", { redirect: "manual" })).status).toBe(200);
    site.kill("SIGINT");
    expect(await site.exited).toBe(0);
  } finally {
    site.kill("SIGKILL");
    await site.exited;
  }
});

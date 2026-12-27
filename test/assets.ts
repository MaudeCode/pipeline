import { expect } from "bun:test";
import type { Harness } from "./harness";

export const pages = ["/", "/history", "/runs", "/releases", "/feature-flags", "/tokens", "/webhook"];

/** Read the shipped files, including shared modules that no entry point imports yet. */
export async function clientAssets(h: Harness) {
  const bodies: string[] = [];
  for (const file of new Bun.Glob("**/*.{js,css}").scanSync({ cwd: `${import.meta.dir}/../public`, dot: true })) {
    const path = `/${file}`;
    const response = await h.call("GET", path);
    expect(response.status, path).toBe(200);
    expect(response.headers.get("content-type"), path).toBe(file.endsWith(".js") ? "text/javascript" : "text/css");
    bodies.push(response.text);
  }
  expect(bodies.length).toBeGreaterThan(0);
  return bodies;
}

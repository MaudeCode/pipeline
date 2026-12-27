// Apply the same rule locally and in CI, including new browser case modules.
const root = `${import.meta.dir}/..`;
for (const pattern of ["scripts/check-*.mjs", "test/*.mjs"]) {
  for (const path of new Bun.Glob(pattern).scanSync({ cwd: root })) {
    const source = await Bun.file(`${root}/${path}`).text();
    for (const match of source.matchAll(/\b(?:waitForTimeout|Bun\s*\.\s*sleep|setTimeout)\s*\(|["']networkidle["']/g)) {
      const line = source.slice(0, match.index).split("\n").length;
      throw new Error(`${path}:${line} Await a request, a page update or a controlled clock tick instead of sleeping`);
    }
  }
}

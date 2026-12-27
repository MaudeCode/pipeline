// The device runner is reserved for behavior an in-process host cannot exercise.
import manifest from "../.github/ui-tests.json";

const root = `${import.meta.dir}/../ios`;
const boundaries = new Set(["cold-relaunch", "system-ui", "webkit-gesture", "duo-hinge", "e2e-smoke"]);
const tests = new Set<string>();
const errors: string[] = [];
const suite = "RailNavigationTests";
for (const file of new Bun.Glob("SchedulerUITests/**/*.swift").scanSync({ cwd: root })) {
  if (file !== `SchedulerUITests/${suite}.swift`) {
    errors.push(`Unexpected UI suite: ${file}`);
    continue;
  }
  const source = (await Bun.file(`${root}/${file}`).text()).replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\//g, "");
  const classes = [...source.matchAll(/\bclass\s+(\w+)\s*:/g)];
  if (classes.length !== 1 || classes[0]?.[1] !== suite) errors.push(`Expected only the ${suite} class in ${file}`);
  for (const match of source.matchAll(/\bfunc\s+`?(test\w*)/g)) {
    const key = `${suite}/${match[1]}`;
    if (tests.has(key)) errors.push(`Duplicate UI test: ${key}`);
    if (!Object.hasOwn(manifest.tests, key)) errors.push(`Unregistered UI test: ${key}`);
    tests.add(key);
  }
}
for (const [key, entry] of Object.entries(manifest.tests)) {
  if (!tests.has(key)) errors.push(`Remove stale UI test: ${key}`);
  if (!boundaries.has(entry?.boundary) || typeof entry?.reason !== "string" || !entry.reason.trim()) {
    errors.push(`${key} needs a supported boundary and a reason`);
  }
}
if (tests.size > 2) errors.push("Keep at most two system journeys");
if (errors.length) {
  console.error(errors.join("\n"));
  console.error("Use ios/Tests/SchedulerCoreTests for logic or ios/HostedTests for UIKit and WebKit.");
  process.exitCode = 1;
}

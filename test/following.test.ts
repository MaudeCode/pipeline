import { expect, test } from "bun:test";
import { following, start } from "../public/lib/api.js";
import { withGlobals } from "./harness";

test("a failed first read recovers, backs off while idle and resumes active following", async () => {
  const page = Object.assign(new EventTarget(), {
    hidden: true,
    getElementById: () => ({ textContent: "{}" }),
    querySelector: () => null,
  });
  const timers = new Map<() => void, number>();
  await withGlobals({
    document: page,
    window: new EventTarget(),
    setInterval: () => 0,
    setTimeout(callback: () => void, delay: number) {
      timers.set(callback, delay);
      return callback;
    },
    clearTimeout: (callback: () => void) => timers.delete(callback),
  }, async () => {
    let reads = 0;
    const load = following(async () => {
      if (++reads === 1) throw new Error("offline");
      return reads >= 5;
    });
    start(load);
    page.hidden = false;
    await expect(load()).rejects.toThrow("offline");
    for (const delay of [60_000, 120_000, 240_000, 240_000, 10_000]) {
      expect([...timers.values()]).toEqual([delay]);
      const fire = timers.keys().next().value!;
      timers.delete(fire);
      fire();
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    expect(reads).toBe(6);
    page.hidden = true;
    page.dispatchEvent(new Event("visibilitychange"));
    expect(timers.size).toBe(0);
  });
});

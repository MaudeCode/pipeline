import { expect, test } from "bun:test";
import { keep } from "../public/lib/api.js";
import { withGlobals } from "./harness";

test("equivalent snapshots skip storage writes and a failed write can be retried", () => {
  const writes: string[] = [];
  let stored = '{"tag":"v1.0.0"}';
  withGlobals({
    localStorage: {
      getItem: () => stored,
      setItem(_key: string, value: string) {
        writes.push(value);
        if (writes.length === 1) throw new Error("storage full");
        stored = value;
      },
    },
  }, () => {
    keep("release", { tag: "v1.0.0" });
    expect(writes).toEqual([]);
    for (let i = 0; i < 3; i++) keep("release", { tag: "v1.0.1" });
    expect(writes).toEqual(['{"tag":"v1.0.1"}', '{"tag":"v1.0.1"}']);
  });
});

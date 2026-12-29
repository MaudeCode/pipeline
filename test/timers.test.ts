import { afterEach, expect, setSystemTime, test } from "bun:test";
import { tick } from "../public/ui/elements.js";
import { withGlobals } from "./harness";

const now = Date.parse("2026-11-02T12:00:00Z");
afterEach(() => setSystemTime());

test("duration ticks stop on idle or hidden pages and resume with the current time", () => {
  setSystemTime(now);
  const timers = new Map<number, () => void>();
  const duration = { dataset: { since: new Date(now - 75_000).toISOString() }, textContent: "", isConnected: true };
  const page = Object.assign(new EventTarget(), {
    hidden: false, body: {},
    querySelectorAll: (selector: string) => selector === "[data-since]" && duration.isConnected ? [duration] : [],
  });
  withGlobals({
    document: page,
    window: new EventTarget(),
    MutationObserver: class { observe() {} disconnect() {} },
    setInterval(f: () => void, ms: number) { timers.set(ms, f); return ms; },
    clearInterval(ms: number) { timers.delete(ms); },
  }, () => {
    tick();
    timers.get(1000)!();
    expect(duration.textContent).toContain("1m");
    page.hidden = true;
    page.dispatchEvent(new Event("visibilitychange"));
    expect(timers.size).toBe(0);
    setSystemTime(now + 110_000);
    page.hidden = false;
    page.dispatchEvent(new Event("visibilitychange"));
    expect(duration.textContent).toContain("3m");
    duration.isConnected = false;
    timers.get(1000)!();
    expect(timers.has(1000)).toBe(false);
    expect(timers.has(60_000)).toBe(true);
  });
});

test("tick() updates single-text-node times in place and skips unchanged .mark title writes", () => {
  setSystemTime(now);
  const timers = new Map<number, () => void>();
  function fakeLeaf(initial: string, dataset: Record<string, string>) {
    const textNode = { nodeType: 3, data: initial };
    let textContentWrites = 0;
    let dataWrites = 0;
    const proxy = {
      nodeType: 3,
      get data() {
        return textNode.data;
      },
      set data(value: string) {
        dataWrites++;
        textNode.data = value;
      },
    };
    return {
      dataset,
      isConnected: true,
      firstChild: proxy,
      childNodes: [proxy],
      get textContent() {
        return textNode.data;
      },
      set textContent(value: string) {
        textContentWrites++;
        textNode.data = value;
      },
      get textContentWrites() {
        return textContentWrites;
      },
      get dataWrites() {
        return dataWrites;
      },
    };
  }
  const sinceNode = fakeLeaf("1m 15s", { since: new Date(now - 75_000).toISOString() });
  const relNode = fakeLeaf("2 hours ago", { rel: new Date(now - 2 * 3600_000).toISOString() });
  const agoNode = fakeLeaf("2h", { ago: new Date(now - 2 * 3600_000).toISOString() });
  const untilNode = fakeLeaf("in 2h", { until: new Date(now + 2 * 3600_000 + 1800_000).toISOString() });
  let markTitle = "Auto-patch in 2h";
  let markTitleWrites = 0;
  const markNode = {
    get textContent() {
      return ` Auto-patch ${untilNode.textContent} `;
    },
    get title() {
      return markTitle;
    },
    set title(value: string) {
      markTitleWrites++;
      markTitle = value;
    },
  };
  const bySelector: Record<string, unknown[]> = {
    "[data-since]": [sinceNode],
    "[data-rel]": [relNode],
    "[data-ago]": [agoNode],
    "[data-until]": [untilNode],
    ".mark": [markNode],
  };
  const page = Object.assign(new EventTarget(), {
    hidden: false,
    body: {},
    querySelectorAll: (selector: string) => bySelector[selector] ?? [],
  });
  withGlobals({
    document: page,
    window: new EventTarget(),
    MutationObserver: class { observe() {} disconnect() {} },
    setInterval(f: () => void, ms: number) { timers.set(ms, f); return ms; },
    clearInterval(ms: number) { timers.delete(ms); },
  }, () => {
    tick();
    // Initial resume sees unchanged text and makes zero writes.
    expect(sinceNode.textContentWrites).toBe(0);
    expect(sinceNode.dataWrites).toBe(0);
    expect(relNode.textContentWrites).toBe(0);
    expect(agoNode.textContentWrites).toBe(0);
    expect(untilNode.textContentWrites).toBe(0);
    expect(markTitleWrites).toBe(0);

    // 1-second tick updates firstChild.data in place without replacing textContent.
    setSystemTime(now + 1_000);
    timers.get(1000)!();
    expect(sinceNode.textContent).toBe("1m 16s");
    expect(sinceNode.dataWrites).toBe(1);
    expect(sinceNode.textContentWrites).toBe(0);

    // 60-second tick with unchanged relative labels writes nothing at all.
    setSystemTime(now + 60_000);
    timers.get(60_000)!();
    expect(relNode.textContentWrites).toBe(0);
    expect(relNode.dataWrites).toBe(0);
    expect(agoNode.textContentWrites).toBe(0);
    expect(untilNode.textContentWrites).toBe(0);
    expect(markTitleWrites).toBe(0);

    // When relative time crosses a boundary, firstChild.data and .mark title update once.
    setSystemTime(now + 3600_000);
    timers.get(60_000)!();
    expect(relNode.textContent).toBe("3 hours ago");
    expect(relNode.dataWrites).toBe(1);
    expect(relNode.textContentWrites).toBe(0);
    expect(untilNode.textContent).toBe("in 1h");
    expect(untilNode.dataWrites).toBe(1);
    expect(untilNode.textContentWrites).toBe(0);
    expect(markTitle).toBe("Auto-patch in 1h");
    expect(markTitleWrites).toBe(1);
  });
});

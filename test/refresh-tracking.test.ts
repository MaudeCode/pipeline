import { expect, spyOn, test } from "bun:test";
import { api, readGroup, refresh, start } from "../public/lib/api.js";
import { withGlobals } from "./harness";

class FakeNode extends EventTarget {
  id = "";
  className = "";
  textContent = "";
  popover = "";
  title = "";
  type = "";
  disabled = false;
  parentElement: FakeNode | null = null;
  children: FakeNode[] = [];
  get firstElementChild(): FakeNode | null { return this.children[0] ?? null; }
  setAttribute() {}
  removeAttribute() {}
  matches() { return false; }
  showPopover() {}
  hidePopover() {}
  append(...nodes: (FakeNode | string)[]) {
    for (const n of nodes) {
      if (typeof n !== "string") {
        n.parentElement = this;
        this.children.push(n);
      }
    }
  }
  remove() { this.parentElement = null; }
}

class FakeMutationObserver {
  observe() {}
  disconnect() {}
}

class FakeEventSource extends EventTarget {
  static CLOSED = 2;
  static instances: FakeEventSource[] = [];
  readyState = 1;
  constructor(public url: string) {
    super();
    FakeEventSource.instances.push(this);
  }
  close() {
    this.readyState = FakeEventSource.CLOSED;
  }
}

const flush = async () => {
  for (let i = 0; i < 6; i++) await new Promise<void>((resolve) => setImmediate(resolve));
};

async function withLivePage(
  options: { page: string; search?: string; revision?: string; trackTimers?: boolean },
  run: (ctx: {
    page: EventTarget & { hidden: boolean };
    timers: Map<number, { fn: () => void; delay: number }>;
    streams: typeof FakeEventSource.instances;
  }) => Promise<void>,
) {
  FakeEventSource.instances.length = 0;
  const body = new FakeNode();
  const page = Object.assign(new EventTarget(), {
    hidden: false,
    body,
    createElement: () => new FakeNode(),
    createElementNS: () => new FakeNode(),
    getElementById: (id: string) =>
      id === "first-view"
        ? { textContent: JSON.stringify({ page: options.page, revision: options.revision ?? "db:1" }) }
        : null,
    querySelector: () => null,
    querySelectorAll: () => [],
  });
  const win = new EventTarget();
  const timers = new Map<number, { fn: () => void; delay: number }>();
  let nextTimerId = 1;
  const search = options.search ?? "";
  await withGlobals({
    document: page,
    window: win,
    addEventListener: win.addEventListener.bind(win),
    location: { search, origin: "http://localhost", href: `http://localhost/${options.page}${search}`, reload() {} },
    EventSource: FakeEventSource,
    MutationObserver: FakeMutationObserver,
    setInterval: () => 0,
    clearInterval: () => {},
    setTimeout: options.trackTimers
      ? (fn: () => void, delay: number) => {
          const id = nextTimerId++;
          timers.set(id, { fn, delay });
          return id;
        }
      : () => 0,
    clearTimeout: options.trackTimers ? (id: number) => { timers.delete(id); } : () => {},
  }, async () => {
    try {
      await run({ page, timers, streams: FakeEventSource.instances });
    } finally {
      page.hidden = true;
      page.dispatchEvent(new Event("visibilitychange"));
    }
  });
}

test("unrelated concurrent GETs do not poison full-refresh revision tracking, while tracked refresh failures still trigger catch-up", async () => {
  await withLivePage({ page: "runs" }, async ({ streams }) => {
    const runsGate = Promise.withResolvers<Response>();
    const group = readGroup();
    let runReads = 0;
    let failTrackedRun = false;

    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(Object.assign(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/runs") {
        runReads++;
        if (runReads === 1) return runsGate.promise;
        if (failTrackedRun) {
          failTrackedRun = false;
          return Response.json({ error: "temporary" }, { status: 503, headers: { "X-Scheduler-Revision": "db:6" } });
        }
        return Response.json({ runs: [] }, { headers: { "X-Scheduler-Revision": "db:6" } });
      }
      if (url === "/api/meta") {
        return Response.json({ repositories: [] }, { headers: { "X-Scheduler-Revision": "db:1" } });
      }
      if (url === "/api/jobs/7/log") {
        return Response.json({ error: "log unavailable" }, { status: 503, headers: { "X-Scheduler-Revision": "db:5" } });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }, { preconnect: globalThis.fetch.preconnect }));

    try {
      start(async (_changes, _fresh, read) => {
        try {
          await group.get("/api/runs", read);
        } catch {
          // Pages can handle retryable detail errors in place while the loader still resolves.
        }
      });

      // Start a full refresh, and while it is in flight issue unrelated GETs (an older revision and a retryable 503).
      const firstRefresh = refresh();
      await flush();
      expect(runReads).toBe(1);

      await api("GET", "/api/meta");
      await expect(api("GET", "/api/jobs/7/log")).rejects.toThrow("log unavailable");

      // Resolve the full refresh's own GET at db:5, then deliver SSE sync at db:5.
      runsGate.resolve(Response.json({ runs: [] }, { headers: { "X-Scheduler-Revision": "db:5" } }));
      await firstRefresh;

      const stream = streams.at(-1)!;
      stream.dispatchEvent(new MessageEvent("sync", {
        data: JSON.stringify({ revision: "db:5", webhooks: false }),
      }));
      await flush();
      expect(runReads).toBe(1);

      // Positive control: a retryable failure on the full refresh's own tracked GET still triggers catch-up on sync.
      failTrackedRun = true;
      await refresh();
      expect(runReads).toBe(2);
      stream.dispatchEvent(new MessageEvent("sync", {
        data: JSON.stringify({ revision: "db:6", webhooks: false }),
      }));
      await flush();
      expect(runReads).toBe(3);
    } finally {
      fetchSpy.mockRestore();
    }
  });
});

test("EventSource.CLOSED backs off with jitter, resets on sync, and cancels its reconnect timer on stopListening", async () => {
  const randomSpy = spyOn(Math, "random").mockReturnValue(0.5);
  try {
    await withLivePage({ page: "history", trackTimers: true }, async ({ page, timers, streams }) => {
      start(async () => {});
      const closeStream = () => {
        const s = streams.at(-1)!;
        s.readyState = FakeEventSource.CLOSED;
        s.dispatchEvent(new Event("error"));
      };
      const fireNext = () => {
        const entry = [...timers.entries()].find(([, t]) => t.delay >= 4_000);
        expect(entry).toBeDefined();
        timers.delete(entry![0]);
        const delay = entry![1].delay;
        entry![1].fn();
        return delay;
      };

      const delays: number[] = [];
      for (let i = 0; i < 5; i++) {
        closeStream();
        delays.push(fireNext());
      }
      // Backoff grows across tiers [4000..5000], [8000..10000], [16000..20000], [24000..30000], capped at 30000.
      expect(delays[0]).toBeGreaterThanOrEqual(4_000);
      expect(delays[0]).toBeLessThanOrEqual(5_000);
      expect(delays[1]).toBeGreaterThanOrEqual(8_000);
      expect(delays[1]).toBeLessThanOrEqual(10_000);
      expect(delays[2]).toBeGreaterThanOrEqual(16_000);
      expect(delays[2]).toBeLessThanOrEqual(20_000);
      expect(delays[3]).toBeGreaterThanOrEqual(24_000);
      expect(delays[3]).toBeLessThanOrEqual(30_000);
      expect(delays[4]).toBeGreaterThanOrEqual(24_000);
      expect(delays[4]).toBeLessThanOrEqual(30_000);

      // A sync event resets backoff to the first tier.
      streams.at(-1)!.dispatchEvent(new MessageEvent("sync", {
        data: JSON.stringify({ revision: "db:1", changes: [], webhooks: false }),
      }));
      closeStream();
      const afterSync = fireNext();
      expect(afterSync).toBeGreaterThanOrEqual(4_000);
      expect(afterSync).toBeLessThanOrEqual(5_000);

      // Hiding the document calls stopListening() and cancels any pending reconnect timer.
      closeStream();
      expect(timers.size).toBeGreaterThan(0);
      page.hidden = true;
      page.dispatchEvent(new Event("visibilitychange"));
      expect(timers.size).toBe(0);
    });
  } finally {
    randomSpy.mockRestore();
  }
});

test("History filtered to a schedule ignores SSE attempts events for other schedules", async () => {
  await withLivePage({ page: "history", search: "?schedule=10" }, async ({ streams }) => {
    const loads: unknown[] = [];
    start(async (changes) => { loads.push(changes); });
    const stream = streams.at(-1)!;
    stream.dispatchEvent(new MessageEvent("change", {
      data: JSON.stringify({ previous: "db:1", revision: "db:2", webhooks: false, changes: [{ resource: "attempts", id: 99 }] }),
    }));
    await flush();
    expect(loads).toEqual([]);

    stream.dispatchEvent(new MessageEvent("change", {
      data: JSON.stringify({ previous: "db:2", revision: "db:3", webhooks: false, changes: [{ resource: "attempts", id: 10 }] }),
    }));
    await flush();
    expect(loads).toEqual([[{ resource: "attempts", id: 10 }]]);
  });
});

import { expect, spyOn, test } from "bun:test";
import { api, readGroup, refresh, start } from "../public/lib/api.js";
import { withGlobals } from "./harness";

test("unrelated concurrent GETs do not poison full-refresh revision tracking, while tracked refresh failures still trigger catch-up", async () => {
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
  const body = new FakeNode();
  const page = Object.assign(new EventTarget(), {
    hidden: false,
    body,
    createElement: () => new FakeNode(),
    createElementNS: () => new FakeNode(),
    getElementById: (id: string) => (id === "first-view" ? { textContent: JSON.stringify({ page: "runs", revision: "db:1" }) } : null),
    querySelector: () => null,
    querySelectorAll: () => [],
  });
  const win = new EventTarget();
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

  await withGlobals({
    document: page,
    window: win,
    addEventListener: win.addEventListener.bind(win),
    location: { search: "", origin: "http://localhost", href: "http://localhost/runs", reload() {} },
    EventSource: FakeEventSource,
    MutationObserver: FakeMutationObserver,
    setInterval: () => 0,
    clearInterval: () => {},
    setTimeout: () => 0,
    clearTimeout: () => {},
  }, async () => {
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

      const stream = FakeEventSource.instances.at(-1)!;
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
      page.hidden = true;
      page.dispatchEvent(new Event("visibilitychange"));
      fetchSpy.mockRestore();
    }
  });
});

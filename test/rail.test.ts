import { expect, test } from "bun:test";
import { startRail } from "../public/lib/duo.js";
import { createRailBridge } from "./browser-helpers.mjs";
import { harness, withGlobals } from "./harness";

const install = createRailBridge;

test("the installed rail sends only the latest state once a document is activated", () => {
  const { bridge, messages } = install();
  bridge.publish({ tab: "/" });
  bridge.publish({ tab: "/history" });
  expect(messages).toEqual([]);
  expect(bridge.activate(4)).toBe(true);
  expect(bridge.activate(3)).toBe(false);
  bridge.publish({ tab: "/runs" });
  expect(messages).toEqual([{ tab: "/history", generation: 4 }, { tab: "/runs", generation: 4 }]);
});

test("a new rail document receives the recovery position exactly once, even with late activation", () => {
  const { bridge, messages } = install();
  const position = { url: "/runs?repository=example%2Fweb&run=42", scroll: 75, detail: 300 };
  const received: unknown[] = [];
  bridge.onRestore = (value: unknown) => received.push(value);
  bridge.activate(2, position);
  bridge.activate(2, position);
  bridge.activate(1, { ...position, scroll: 0 });
  expect(received).toEqual([position]);
  bridge.savePosition(position);
  expect(messages).toEqual([{ generation: 2, position }]);
});

test("a pull belongs to one ready document and ends its indicator even after an error", async () => {
  const { bridge, messages } = install();
  bridge.activate(3);
  const pending = Promise.withResolvers<void>();
  let reads = 0;
  bridge.onRefresh = async () => { reads++; await pending.promise; };
  const one = bridge.pull?.();
  expect(reads).toBe(1);
  await bridge.pull();
  expect(reads).toBe(1);
  pending.reject(new Error("offline"));
  await expect(one).rejects.toThrow("offline");
  expect(messages).toEqual([{ generation: 3, refreshing: true }, { generation: 3, refreshing: false }]);
});

test("server sidebar emits Duo rail symbols and Settings targets from PAGES", async () => {
  const h = await harness();
  try {
    const home = await h.call("GET", "/");
    expect(home.status).toBe(200);
    const nav = home.text.match(/<nav aria-label="Pages">([\s\S]*?)<\/nav>/)?.[1] ?? "";
    const anchors = [...nav.matchAll(/<a\s+([^>]+)>/g)].map(([, attrs = ""]) => {
      const attr = (name: string) => attrs.match(new RegExp(`\\b${name}="([^"]*)"`))?.[1];
      return { href: attr("href"), title: attr("title"), symbol: attr("data-symbol"), settingsRoot: attr("data-settings-root") };
    });
    expect(anchors).toEqual([
      { href: "/", title: "Schedules", symbol: "calendar", settingsRoot: undefined },
      { href: "/history", title: "History", symbol: "clock.arrow.circlepath", settingsRoot: undefined },
      { href: "/runs", title: "Runs", symbol: "play.circle", settingsRoot: undefined },
      { href: "/releases", title: "Releases", symbol: "tag", settingsRoot: undefined },
      { href: "/feature-flags", title: "Feature Flags", symbol: "flag", settingsRoot: undefined },
      { href: "/tokens", title: "Settings", symbol: "gearshape", settingsRoot: "/tokens /webhook /connections" },
    ]);
  } finally {
    await h.cleanup();
  }
});

class FakeElement extends EventTarget {
  dataset: Record<string, string | undefined> = {};
  title = "";
  pathname = "";
  name = "";
  value = "";
  placeholder = "";
  scrollTop = 0;
  isConnected = true;
  checkVisibilityCalls = 0;
  querySelectorAllCalls = 0;
  labels: { textContent: string }[] = [];
  popoverTargetElement: FakeElement | null = null;
  field?: FakeElement;
  private attrs = new Map<string, string>();
  hasAttribute(name: string) { return this.attrs.has(name); }
  setAttribute(name: string, value: string) { this.attrs.set(name, value); }
  querySelector() { return null; }
  querySelectorAll(selector: string) {
    this.querySelectorAllCalls++;
    return selector === "input[name], select[name]" && this.field ? [this.field] : [];
  }
  closest(_selector?: string): FakeElement | null { return null; }
  matches() { return false; }
  checkVisibility() {
    this.checkVisibilityCalls++;
    return true;
  }
}
class FakeAnchor extends FakeElement { protocol = "https:"; href = ""; }
class FakeButton extends FakeElement {}
class FakeDialog extends FakeElement {}
class FakeInput extends FakeElement {}
class FakeSelect extends FakeElement { options: FakeElement[] = []; }

function makeTabLink(pathname: string, title: string, symbol: string, options: { current?: boolean; settingsRoot?: string } = {}) {
  const link = new FakeAnchor();
  link.pathname = pathname;
  link.title = title;
  link.dataset.symbol = symbol;
  if (options.settingsRoot) link.dataset.settingsRoot = options.settingsRoot;
  if (options.current) link.setAttribute("aria-current", "page");
  return link;
}

function withRailDom<T>(
  options: {
    tabs: FakeElement[];
    tools?: FakeElement[];
    listPane?: FakeElement | null;
    detailPane?: FakeElement | null;
    openMenu?: FakeElement | null;
    nativeFilters?: boolean;
    trackPositions?: boolean;
    controlledTimers?: boolean;
    onPull?: () => Promise<void>;
    onHistoryBack?: () => void;
    sessionStorage?: { getItem(key: string): string | null; setItem(key: string, value: string): void; removeItem(key: string): void };
  },
  fn: (env: {
    win: EventTarget & {
      schedulerDuo?: { version: number; nativeFilters?: boolean; savePosition?(position: any): void; publish(state: any): void };
      schedulerRail?: (action: string, path: string, context: string) => void;
    };
    doc: EventTarget & { hidden: boolean; querySelectorCalls: number; querySelector(selector: string): FakeElement | null };
    published: any[];
    positions: any[];
    assigned: string[];
    storage: Map<string, string>;
    timers: {
      pending(): { id: number; delay: number }[];
      runAll(): void;
      rafPending(): number;
      flushRaf(): void;
    };
  }) => T,
) {
  const published: any[] = [];
  const positions: any[] = [];
  const assigned: string[] = [];
  const storage = new Map<string, string>();
  let nextTimerId = 1;
  const scheduledTimers = new Map<number, { fn: () => void; delay: number }>();
  const rafQueue: (() => void)[] = [];
  const win = new EventTarget() as EventTarget & {
    schedulerDuo?: { version: number; nativeFilters?: boolean; savePosition?(position: any): void; publish(state: any): void };
    schedulerRail?: (action: string, path: string, context: string) => void;
  };
  win.schedulerDuo = {
    version: 1,
    ...(options.nativeFilters ? { nativeFilters: true } : {}),
    ...(options.onPull ? { pull: options.onPull } : {}),
    ...(options.trackPositions ? { savePosition: position => { positions.push(position); } } : {}),
    publish: state => { published.push(state); },
  };
  const doc = Object.assign(new EventTarget(), {
    hidden: false,
    querySelectorCalls: 0,
    body: new FakeElement(),
    documentElement: new FakeElement(),
    querySelector(selector: string) {
      doc.querySelectorCalls++;
      if (selector === ".list-pane") return options.listPane ?? null;
      if (selector === ".detail-pane") return options.detailPane ?? null;
      if (selector.includes(".context-menu:popover-open")) return options.openMenu ?? null;
      return null;
    },
    querySelectorAll: (selector: string) => (selector === ".side nav a" ? options.tabs : selector === "[data-rail-tool]" ? (options.tools ?? []) : []),
  });
  class FakeObserver { observe() {} }
  const sessionStorage = options.sessionStorage ?? {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => { storage.set(key, value); },
    removeItem: (key: string) => { storage.delete(key); },
  };
  const timerGlobals = options.controlledTimers ? {
    setTimeout: (cb: () => void, delay = 0) => {
      const id = nextTimerId++;
      scheduledTimers.set(id, { fn: cb, delay });
      return id;
    },
    clearTimeout: (id: number) => { scheduledTimers.delete(id); },
    requestAnimationFrame: (cb: () => void) => {
      rafQueue.push(cb);
      return rafQueue.length;
    },
  } : {};
  const timers = {
    pending: () => Array.from(scheduledTimers, ([id, entry]) => ({ id, delay: entry.delay })),
    runAll: () => {
      const entries = Array.from(scheduledTimers.entries());
      scheduledTimers.clear();
      for (const [, entry] of entries) entry.fn();
    },
    rafPending: () => rafQueue.length,
    flushRaf: () => {
      const entries = rafQueue.splice(0);
      for (const cb of entries) cb();
    },
  };
  return withGlobals({
    document: doc,
    window: win,
    addEventListener: win.addEventListener.bind(win),
    dispatchEvent: win.dispatchEvent.bind(win),
    location: {
      origin: "https://pipeline.test",
      href: "https://pipeline.test/",
      pathname: "/",
      search: "",
      assign: (url: URL | string) => { assigned.push(String(url)); },
    },
    sessionStorage,
    history: { state: null, replaceState() {}, back() { options.onHistoryBack?.(); } },
    MutationObserver: FakeObserver,
    Element: FakeElement,
    HTMLAnchorElement: FakeAnchor,
    HTMLButtonElement: FakeButton,
    HTMLDialogElement: FakeDialog,
    HTMLElement: FakeElement,
    HTMLInputElement: FakeInput,
    HTMLSelectElement: FakeSelect,
    HTMLOptGroupElement: FakeElement,
    ...timerGlobals,
  }, () => fn({ win, doc, published, positions, assigned, storage, timers }));
}

test("startRail derives tab symbols and Settings navigation targets from DOM attributes", () => {
  const tabs = [
    makeTabLink("/", "Schedules", "sparkles", { current: true }),
    makeTabLink("/tokens", "Settings", "gearshape", { settingsRoot: "/tokens /webhook /connections" }),
  ];
  withRailDom({ tabs }, ({ win, published, assigned, storage }) => {
    storage.set("scheduler.duo.tabs", JSON.stringify({ "/tokens": { url: "/connections?tab=1", scroll: 0, detail: 0 } }));
    startRail(async () => {});
    expect(published).toHaveLength(1);
    expect(published[0].tabs.map((t: { path: string; symbol?: string }) => ({ path: t.path, symbol: t.symbol }))).toEqual([
      { path: "/", symbol: "sparkles" },
      { path: "/tokens", symbol: "gearshape" },
    ]);

    win.schedulerRail?.("navigate", "/tokens", published[0].context);
    expect(assigned).toEqual(["https://pipeline.test/connections?tab=1"]);

    assigned.length = 0;
    storage.set("scheduler.duo.tabs", JSON.stringify({ "/tokens": { url: "/logout", scroll: 0, detail: 0 } }));
    win.schedulerRail?.("navigate", "/tokens", published[0].context);
    expect(assigned).toEqual([]);
  });
});

test("startRail reopens native filters with a fresh editor even if closeFilters never arrived", () => {
  const tab = makeTabLink("/", "Schedules", "calendar", { current: true });
  const search = new FakeInput();
  search.name = "q";
  search.placeholder = "Search";
  search.labels = [{ textContent: "Search" }];
  const popover = new FakeElement();
  popover.field = search;
  const filterButton = new FakeButton();
  filterButton.dataset.railTool = "filter";
  filterButton.dataset.label = "Filter schedules";
  filterButton.popoverTargetElement = popover;

  withRailDom({ tabs: [tab], tools: [filterButton], nativeFilters: true }, ({ win, published }) => {
    startRail(async () => {});
    expect(published).toHaveLength(1);
    const context = published[0].context;

    win.schedulerRail?.("openAction", "filter", context);
    expect(published).toHaveLength(2);
    const firstId = published[1].filters?.id;
    expect(firstId).toBeTruthy();

    // Without closeFilters arriving from Swift, tapping Filter again must publish a fresh sheet ID instead of deadlocking on `sent === json`.
    win.schedulerRail?.("openAction", "filter", published[1].context);
    expect(published).toHaveLength(3);
    expect(published[2].filters?.id).toBeTruthy();
    expect(published[2].filters?.id).not.toBe(firstId);
    expect(published[2].filters?.revision).toBe(0);
  });
});

test("startRail guards corrupted and throwing sessionStorage in places() and remember()", () => {
  const tab = makeTabLink("/", "Schedules", "calendar", { current: true });
  withRailDom({
    tabs: [tab],
    sessionStorage: {
      getItem: (key: string) => (key === "scheduler.duo.tabs" ? "{corrupt json" : null),
      setItem: () => { throw new DOMException("QuotaExceededError", "QuotaExceededError"); },
      removeItem: () => { throw new DOMException("SecurityError", "SecurityError"); },
    },
  }, ({ win, published }) => {
    expect(() => startRail(async () => {})).not.toThrow();
    expect(published).toHaveLength(1);
    expect(() => win.dispatchEvent(new Event("pagehide"))).not.toThrow();
  });
});

test("startRail debounces scroll savePosition without checkVisibility or DOM queries on scroll and flushes on pagehide/visibilitychange", () => {
  const tab = makeTabLink("/", "Schedules", "calendar", { current: true });
  const listPane = new FakeElement();
  const detailPane = new FakeElement();
  withRailDom({
    tabs: [tab],
    listPane,
    detailPane,
    trackPositions: true,
    controlledTimers: true,
  }, ({ win, doc, positions, timers }) => {
    startRail(async () => {});
    positions.length = 0;
    listPane.checkVisibilityCalls = 0;
    detailPane.checkVisibilityCalls = 0;
    doc.querySelectorCalls = 0;

    // Rapid scroll burst must not force layout via checkVisibility, re-query panes, or flood rAF/IPC.
    for (const offset of [10, 20, 30, 40, 50]) {
      listPane.scrollTop = offset;
      const ev = new Event("scroll");
      Object.defineProperty(ev, "target", { value: listPane });
      doc.dispatchEvent(ev);
    }
    expect(listPane.checkVisibilityCalls).toBe(0);
    expect(doc.querySelectorCalls).toBe(0);
    expect(timers.rafPending()).toBe(0);
    expect(positions).toHaveLength(0);
    expect(timers.pending()).toHaveLength(1);
    expect(timers.pending()[0]?.delay).toBe(150);

    // Firing the trailing 150 ms timer emits one savePosition with the final offset.
    timers.runAll();
    expect(positions).toHaveLength(1);
    expect(positions[0].scroll).toBe(50);

    // visibilitychange when hidden flushes pending scroll immediately and cancels the timer.
    detailPane.checkVisibilityCalls = 0;
    detailPane.scrollTop = 90;
    const detailEv = new Event("scroll");
    Object.defineProperty(detailEv, "target", { value: detailPane });
    doc.dispatchEvent(detailEv);
    expect(detailPane.checkVisibilityCalls).toBe(0);
    expect(positions).toHaveLength(1);
    expect(timers.pending()).toHaveLength(1);
    doc.hidden = true;
    doc.dispatchEvent(new Event("visibilitychange"));
    expect(positions).toHaveLength(2);
    expect(positions[1].detail).toBe(90);
    expect(timers.pending()).toHaveLength(0);

    // pagehide flushes pending scroll immediately and cancels the timer.
    doc.hidden = false;
    listPane.scrollTop = 120;
    const lateEv = new Event("scroll");
    Object.defineProperty(lateEv, "target", { value: listPane });
    doc.dispatchEvent(lateEv);
    expect(positions).toHaveLength(2);
    expect(timers.pending()).toHaveLength(1);
    win.dispatchEvent(new Event("pagehide"));
    expect(positions).toHaveLength(3);
    expect(positions[2].scroll).toBe(120);
    expect(timers.pending()).toHaveLength(0);
  });
});

test("startRail keeps action objects out of context and skips filter option reads while closed", () => {
  const tab = makeTabLink("/runs", "Runs", "play.circle", { current: true });
  const select = new FakeSelect();
  select.name = "repository";
  select.labels = [{ textContent: "Repository" }];
  const popover = new FakeElement();
  popover.field = select;
  const filterButton = new FakeButton();
  filterButton.dataset.railTool = "filter";
  filterButton.dataset.label = "Filter runs";
  filterButton.dataset.filterCount = "2";
  filterButton.dataset.filterSummary = "Failed, “nightly”";
  filterButton.popoverTargetElement = popover;
  const githubLink = new FakeAnchor();
  githubLink.dataset.railTool = "github";
  githubLink.dataset.label = "Open on GitHub";
  githubLink.href = "https://github.com/example-org/api/actions/runs/42";

  withRailDom({
    tabs: [tab],
    tools: [filterButton, githubLink],
    nativeFilters: true,
  }, ({ win, published }) => {
    startRail(async () => {});
    expect(published).toHaveLength(1);
    const firstContext: string = published[0].context;
    expect(firstContext).not.toContain("line.3.horizontal.decrease");
    expect(firstContext).not.toContain("Open on GitHub");
    expect(firstContext).not.toContain("Failed, “nightly”");
    expect(popover.querySelectorAllCalls).toBe(0);

    // Changing badge or github URL changes context so stale commands are rejected.
    filterButton.dataset.filterCount = "3";
    win.schedulerRail?.("openAction", "github", firstContext);
    expect(published).toHaveLength(2);
    expect(published[1].context).not.toBe(firstContext);
    expect(popover.querySelectorAllCalls).toBe(0);

    // Opening filters reads the popover fields once.
    win.schedulerRail?.("openAction", "filter", published[1].context);
    expect(popover.querySelectorAllCalls).toBe(1);
  });
});

test("startRail counts an open context menu as activePanel, hides tools, blocks pull-to-refresh, and closes it on Back", () => {
  const tab = makeTabLink("/", "Schedules", "calendar", { current: true });
  const addTool = new FakeButton();
  addTool.dataset.railTool = "add";
  addTool.dataset.label = "New schedule";
  const pane = new FakeElement();
  pane.closest = () => pane;
  let menuOpen = false;
  let hiddenCalls = 0;
  let pulls = 0;
  let historyBacks = 0;
  const menuEl = Object.assign(new FakeElement(), {
    id: "context-menu",
    hidePopover() {
      hiddenCalls++;
      menuOpen = false;
    },
  });

  withRailDom({
    tabs: [tab],
    tools: [addTool],
    listPane: pane,
    openMenu: null,
    onPull: async () => { pulls++; },
    onHistoryBack: () => { historyBacks++; },
  }, ({ win, doc, published }) => {
    const origQuery = doc.querySelector;
    doc.querySelector = (selector: string) => {
      if (selector.includes(".context-menu:popover-open")) return menuOpen ? menuEl : null;
      return origQuery.call(doc, selector);
    };
    startRail(async () => {});
    expect(published.at(-1).modal).toBe(false);
    expect(published.at(-1).actions).toHaveLength(1);

    // Open the context menu and fire the popover toggle event.
    menuOpen = true;
    doc.dispatchEvent(new Event("toggle"));
    const openState = published.at(-1);
    expect(openState.modal).toBe(true);
    expect(openState.back).toBe(true);
    expect(openState.backLabel).toBe("Close");
    expect(openState.actions).toEqual([]);

    // Pull to refresh must not start while the menu is open.
    const startEv = Object.assign(new Event("touchstart"), { touches: [{ clientX: 50, clientY: 50 }] });
    Object.defineProperty(startEv, "target", { value: pane });
    const endEv = Object.assign(new Event("touchend"), { touches: [], changedTouches: [{ clientX: 50, clientY: 160 }] });
    Object.defineProperty(endEv, "target", { value: pane });
    doc.dispatchEvent(startEv);
    doc.dispatchEvent(endEv);
    expect(pulls).toBe(0);

    // Back closes the context menu and does nothing else.
    win.schedulerRail?.("back", "", openState.context);
    expect(hiddenCalls).toBe(1);
    expect(historyBacks).toBe(0);
    doc.dispatchEvent(new Event("toggle"));
    expect(published.at(-1).modal).toBe(false);
    expect(published.at(-1).actions).toHaveLength(1);
  });
});

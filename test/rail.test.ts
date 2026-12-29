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
  labels: { textContent: string }[] = [];
  popoverTargetElement: FakeElement | null = null;
  field?: FakeElement;
  private attrs = new Map<string, string>();
  hasAttribute(name: string) { return this.attrs.has(name); }
  setAttribute(name: string, value: string) { this.attrs.set(name, value); }
  querySelector() { return null; }
  querySelectorAll(selector: string) {
    return selector === "input[name], select[name]" && this.field ? [this.field] : [];
  }
  closest() { return null; }
  matches() { return false; }
  checkVisibility() { return true; }
}
class FakeAnchor extends FakeElement { protocol = "https:"; }
class FakeButton extends FakeElement {}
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
    nativeFilters?: boolean;
    sessionStorage?: { getItem(key: string): string | null; setItem(key: string, value: string): void; removeItem(key: string): void };
  },
  fn: (env: {
    win: EventTarget & {
      schedulerDuo?: { version: number; nativeFilters?: boolean; publish(state: any): void };
      schedulerRail?: (action: string, path: string, context: string) => void;
    };
    published: any[];
    assigned: string[];
    storage: Map<string, string>;
  }) => T,
) {
  const published: any[] = [];
  const assigned: string[] = [];
  const storage = new Map<string, string>();
  const win = new EventTarget() as EventTarget & {
    schedulerDuo?: { version: number; nativeFilters?: boolean; publish(state: any): void };
    schedulerRail?: (action: string, path: string, context: string) => void;
  };
  win.schedulerDuo = { version: 1, ...(options.nativeFilters ? { nativeFilters: true } : {}), publish: state => { published.push(state); } };
  const doc = Object.assign(new EventTarget(), {
    hidden: false,
    body: new FakeElement(),
    documentElement: new FakeElement(),
    querySelector: () => null,
    querySelectorAll: (selector: string) => (selector === ".side nav a" ? options.tabs : selector === "[data-rail-tool]" ? (options.tools ?? []) : []),
  });
  class FakeObserver { observe() {} }
  const sessionStorage = options.sessionStorage ?? {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => { storage.set(key, value); },
    removeItem: (key: string) => { storage.delete(key); },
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
    history: { state: null, replaceState() {}, back() {} },
    MutationObserver: FakeObserver,
    Element: FakeElement,
    HTMLAnchorElement: FakeAnchor,
    HTMLButtonElement: FakeButton,
    HTMLDialogElement: FakeElement,
    HTMLElement: FakeElement,
    HTMLInputElement: FakeInput,
    HTMLSelectElement: FakeSelect,
    HTMLOptGroupElement: FakeElement,
  }, () => fn({ win, published, assigned, storage }));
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

import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { startRail } from "../public/lib/duo.js";
import { browserGlobals } from "./browser-globals";
import { harness } from "./harness";

function install() {
  const messages: unknown[] = [];
  const window = { webkit: { messageHandlers: { schedulerRail: { postMessage: (message: unknown) => messages.push(message) } } } };
  const script = readFileSync(new URL("../ios/Scheduler/SchedulerRail.js", import.meta.url), "utf8");
  const bridge = new Function("window", script + "\nreturn window.schedulerDuo;")(window);
  return { bridge, messages };
}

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

test("startRail derives tab symbols and Settings navigation targets from DOM attributes", () => {
  class FakeElement extends EventTarget {
    dataset: Record<string, string | undefined> = {};
    title = "";
    pathname = "";
    private attrs = new Map<string, string>();
    hasAttribute(name: string) { return this.attrs.has(name); }
    setAttribute(name: string, value: string) { this.attrs.set(name, value); }
    querySelector() { return null; }
    closest() { return null; }
    matches() { return false; }
    checkVisibility() { return true; }
  }
  const makeLink = (pathname: string, title: string, symbol: string, options: { current?: boolean; settingsRoot?: string } = {}) => {
    const link = new FakeElement();
    link.pathname = pathname;
    link.title = title;
    link.dataset.symbol = symbol;
    if (options.settingsRoot) link.dataset.settingsRoot = options.settingsRoot;
    if (options.current) link.setAttribute("aria-current", "page");
    return link;
  };
  const tabs = [
    makeLink("/", "Schedules", "sparkles", { current: true }),
    makeLink("/tokens", "Settings", "gearshape", { settingsRoot: "/tokens /webhook /connections" }),
  ];
  const published: { tabs: { path: string; symbol?: string }[]; context: string }[] = [];
  const assigned: string[] = [];
  const storage = new Map<string, string>([
    ["scheduler.duo.tabs", JSON.stringify({ "/tokens": { url: "/connections?tab=1", scroll: 0, detail: 0 } })],
  ]);
  const win = new EventTarget() as EventTarget & {
    schedulerDuo?: { version: number; publish(state: { tabs: { path: string; symbol?: string }[]; context: string }): void };
    schedulerRail?: (action: string, path: string, context: string) => void;
  };
  win.schedulerDuo = { version: 1, publish: state => { published.push(state); } };
  const doc = Object.assign(new EventTarget(), {
    hidden: false,
    body: new FakeElement(),
    documentElement: new FakeElement(),
    querySelector: () => null,
    querySelectorAll: (selector: string) => (selector === ".side nav a" ? tabs : []),
  });
  class FakeObserver { observe() {} }
  const location = {
    origin: "https://pipeline.test",
    href: "https://pipeline.test/",
    pathname: "/",
    search: "",
    assign: (url: URL | string) => { assigned.push(String(url)); },
  };
  const sessionStorage = {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => { storage.set(key, value); },
    removeItem: (key: string) => { storage.delete(key); },
  };
  using _ = browserGlobals(doc, {
    window: win,
    addEventListener: win.addEventListener.bind(win),
    dispatchEvent: win.dispatchEvent.bind(win),
    location,
    sessionStorage,
    history: { state: null, replaceState() {}, back() {} },
    MutationObserver: FakeObserver,
    Element: FakeElement,
    HTMLAnchorElement: FakeElement,
    HTMLButtonElement: FakeElement,
    HTMLDialogElement: FakeElement,
    HTMLElement: FakeElement,
    HTMLInputElement: FakeElement,
    HTMLSelectElement: FakeElement,
    HTMLOptGroupElement: FakeElement,
  });

  startRail(async () => {});
  expect(published).toHaveLength(1);
  expect(published[0]!.tabs.map(t => ({ path: t.path, symbol: t.symbol }))).toEqual([
    { path: "/", symbol: "sparkles" },
    { path: "/tokens", symbol: "gearshape" },
  ]);

  win.schedulerRail?.("navigate", "/tokens", published[0]!.context);
  expect(assigned).toEqual(["https://pipeline.test/connections?tab=1"]);

  assigned.length = 0;
  storage.set("scheduler.duo.tabs", JSON.stringify({ "/tokens": { url: "/logout", scroll: 0, detail: 0 } }));
  win.schedulerRail?.("navigate", "/tokens", published[0]!.context);
  expect(assigned).toEqual([]);
});

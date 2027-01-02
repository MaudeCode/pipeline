import { expect, test } from "bun:test";
import { Glob } from "bun";
import { readFileSync } from "node:fs";
import { withGlobals } from "./harness";

type Rgb = [number, number, number];

function parseHex(hex: string): Rgb {
  const clean = hex.trim().replace(/^#/, "");
  const full = clean.length === 3 ? clean.split("").map((c) => c + c).join("") : clean;
  if (!/^[0-9a-f]{6}$/i.test(full)) throw new Error(`Expected hex color, got ${hex}`);
  return [0, 2, 4].map((i) => parseInt(full.slice(i, i + 2), 16)) as Rgb;
}

function linear(channel: number) {
  const s = channel / 255;
  return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
}

function luminance([r, g, b]: Rgb) {
  return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
}

function contrast(a: Rgb, b: Rgb) {
  const l1 = luminance(a);
  const l2 = luminance(b);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function mix(fg: Rgb, bg: Rgb, pct: number): Rgb {
  return [0, 1, 2].map((i) => fg[i]! * pct + bg[i]! * (1 - pct)) as Rgb;
}

function parseTokens(block: string) {
  const tokens = new Map<string, string>();
  for (const [, name, value] of block.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/gi)) {
    tokens.set(name!, value!.trim());
  }
  return tokens;
}

function readThemes() {
  const css = readFileSync("public/style.css", "utf8");
  const lightBlock = css.match(/:root\s*\{([^}]*)\}/)?.[1];
  const darkBlock = css.match(/@media\s*\(prefers-color-scheme:\s*dark\)\s*\{\s*:root\s*\{([^}]*)\}/)?.[1];
  if (!lightBlock || !darkBlock) throw new Error("Could not find light and dark :root token blocks");
  const light = parseTokens(lightBlock);
  const dark = new Map([...light, ...parseTokens(darkBlock)]);
  return { css, light, dark };
}

test("light and dark CSS color tokens meet WCAG 2.1 AA contrast ratios", () => {
  const { css, light, dark } = readThemes();
  const color = (theme: Map<string, string>, name: string) => {
    const raw = theme.get(name);
    expect(raw, `missing token ${name}`).toBeDefined();
    return parseHex(raw!);
  };

  for (const surface of ["--bg", "--bg-side", "--bg-sunken"]) {
    expect(contrast(color(light, "--fg-faint"), color(light, surface))).toBeGreaterThanOrEqual(4.5);
  }
  for (const surface of ["--bg", "--bg-raised", "--bg-sunken"]) {
    expect(contrast(color(dark, "--fg-faint"), color(dark, surface))).toBeGreaterThanOrEqual(4.5);
  }

  for (const [label, theme] of [["light", light], ["dark", dark]] as const) {
    const bg = color(theme, "--bg");
    for (const tone of ["--ok", "--pending", "--warn", "--error", "--neutral"]) {
      const fg = color(theme, tone);
      expect(contrast(fg, bg), `${label} ${tone} on --bg`).toBeGreaterThanOrEqual(4.5);
      expect(contrast(fg, mix(fg, bg, 0.14)), `${label} ${tone} on 14% badge tint`).toBeGreaterThanOrEqual(4.5);
      expect(contrast(fg, mix(fg, bg, 0.24)), `${label} ${tone} on 24% hover tint`).toBeGreaterThanOrEqual(4.5);
    }

    const accentFg = color(theme, "--accent-fg");
    expect(contrast(accentFg, color(theme, "--accent")), `${label} --accent-fg on --accent`).toBeGreaterThanOrEqual(4.5);
    expect(contrast(accentFg, color(theme, "--accent-hover")), `${label} --accent-fg on --accent-hover`).toBeGreaterThanOrEqual(4.5);

    const errorFg = color(theme, "--error-fg");
    expect(contrast(errorFg, color(theme, "--error-fill")), `${label} --error-fg on --error-fill`).toBeGreaterThanOrEqual(4.5);
    expect(contrast(errorFg, color(theme, "--error-fill-hover")), `${label} --error-fg on --error-fill-hover`).toBeGreaterThanOrEqual(4.5);
  }

  // Filled danger buttons and nav counts should use tokens rather than hardcoded #fff / #000.
  expect(css).not.toMatch(/#(?:fff|000)\b/i);
});

test("every sprite symbol in public/icons.svg is referenced by the app", () => {
  const svg = readFileSync("public/icons.svg", "utf8");
  const symbols = [...svg.matchAll(/<symbol id="([^"]+)"/g)].map((m) => m[1]!);
  expect(symbols.length).toBeGreaterThan(0);

  const sources = [...new Glob("{public,src}/**/*.{js,ts,html}").scanSync(".")]
    .filter((file) => file !== "public/icons.svg")
    .map((file) => readFileSync(file, "utf8"))
    .join("\n");

  const unused = symbols.filter(
    (id) => !sources.includes(`"${id}"`) && !sources.includes(`'${id}'`) && !sources.includes(`#${id}`) && !sources.includes(`#i-${id}`),
  );
  expect(unused).toEqual([]);
});

test("button() sets aria-busy while its async action runs and clears it on settle", async () => {
  class FakeElement extends EventTarget {
    tagName: string;
    className = "";
    textContent = "";
    type = "";
    title = "";
    disabled = false;
    attrs = new Map<string, string>();
    children: unknown[] = [];
    constructor(tag: string) {
      super();
      this.tagName = tag;
    }
    setAttribute(name: string, value: string) {
      this.attrs.set(name, value);
    }
    getAttribute(name: string) {
      return this.attrs.get(name) ?? null;
    }
    removeAttribute(name: string) {
      this.attrs.delete(name);
    }
    append(...nodes: unknown[]) {
      this.children.push(...nodes);
    }
  }

  const fakeDocument = Object.assign(new EventTarget(), {
    createElement: (tag: string) => new FakeElement(tag),
    createElementNS: (_ns: string, tag: string) => new FakeElement(tag),
  });

  await withGlobals({ document: fakeDocument, window: new EventTarget() }, async () => {
    const { button } = await import("../public/ui/elements.js");

    const deferred = Promise.withResolvers<void>();
    const b = button("Run now", null, () => deferred.promise) as unknown as FakeElement;
    expect(b.disabled).toBe(false);
    expect(b.getAttribute("aria-busy")).toBeNull();

    b.dispatchEvent(new Event("click"));
    expect(b.disabled).toBe(true);
    expect(b.getAttribute("aria-busy")).toBe("true");

    deferred.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(b.disabled).toBe(false);
    expect(b.getAttribute("aria-busy")).toBeNull();
  });
});

test("externalLink() assigns href only for http and https URLs", async () => {
  const fakeDocument = Object.assign(new EventTarget(), {
    createElement: (tag: string) => ({ tagName: tag, textContent: "", className: "", href: "", target: "", rel: "" }),
  });
  await withGlobals({ document: fakeDocument, window: new EventTarget(), location: { origin: "https://pipeline.example" } }, async () => {
    const { externalLink } = await import("../public/ui/elements.js");

    for (const [input, expected] of [
      ["https://github.com/org/repo", "https://github.com/org/repo"],
      ["http://localhost:8080/org/repo", "http://localhost:8080/org/repo"],
    ] as const) {
      const a = externalLink(input, "Open") as unknown as { href: string; target: string; rel: string };
      expect(a.href).toBe(expected);
      expect(a.target).toBe("_blank");
      expect(a.rel).toBe("noopener noreferrer");
    }

    for (const rejected of [
      "javascript:alert(1)",
      "JAVASCRIPT:alert(1)",
      "  java\tscript:alert(1)",
      "data:text/html,<script>alert(1)</script>",
      "vbscript:msgbox(1)",
      "blob:https://pipeline.example/123",
      "http://[invalid",
      "",
    ]) {
      const a = externalLink(rejected, "Open") as unknown as { href: string; target: string; rel: string };
      expect(a.href, rejected).toBe("");
      expect(a.target).toBe("_blank");
      expect(a.rel).toBe("noopener noreferrer");
    }
  });
});

test("copyField({ masked: true }) masks by default, toggles visibility, and copies in both modes", async () => {
  class FakeElement extends EventTarget {
    tagName: string;
    className = "";
    textContent = "";
    type = "";
    title = "";
    value = "";
    readOnly = false;
    autocomplete = "";
    spellcheck = true;
    disabled = false;
    selected = false;
    attrs = new Map<string, string>();
    children: FakeElement[] = [];
    constructor(tag: string) {
      super();
      this.tagName = tag;
    }
    setAttribute(name: string, value: string) {
      this.attrs.set(name, value);
    }
    getAttribute(name: string) {
      return this.attrs.get(name) ?? null;
    }
    removeAttribute(name: string) {
      this.attrs.delete(name);
    }
    append(...nodes: unknown[]) {
      this.children.push(...(nodes as FakeElement[]));
    }
    replaceChildren(...nodes: unknown[]) {
      this.children = [...(nodes as FakeElement[])];
    }
    select() {
      this.selected = true;
    }
  }

  let input!: FakeElement;
  let execCommandType = "";
  let execShouldThrow = false;
  const fakeDocument = Object.assign(new EventTarget(), {
    createElement: (tag: string) => new FakeElement(tag),
    createElementNS: (_ns: string, tag: string) => new FakeElement(tag),
    execCommand(command: string) {
      if (command !== "copy") return false;
      execCommandType = input.type;
      if (execShouldThrow) throw new Error("execCommand failed");
      return true;
    },
  });

  const written: string[] = [];
  let clipboard: { writeText: (text: string) => Promise<void> } | undefined = {
    async writeText(text: string) {
      written.push(text);
    },
  };
  const fakeNavigator = {
    get clipboard() {
      return clipboard;
    },
  };

  await withGlobals({ document: fakeDocument, window: new EventTarget(), navigator: fakeNavigator }, async () => {
    const { copyField, copyValue } = await import("../public/ui/elements.js");

    const status = new FakeElement("span");
    const field = copyField("Secret", "whsec_live_123", {
      status: status as unknown as HTMLElement,
      masked: true,
    } as Parameters<typeof copyField>[2]) as unknown as FakeElement;

    input = field.children[0]!;
    expect(input.tagName).toBe("input");
    expect(input.type).toBe("password");
    expect(input.readOnly).toBe(true);
    expect(input.value).toBe("whsec_live_123");

    const toggle = field.children[1]!;
    const copyBtn = field.children[2]!;
    expect(toggle.tagName).toBe("button");
    expect(toggle.className).toContain("quiet");
    expect(toggle.getAttribute("aria-label")).toBe("Show secret");
    expect(toggle.title).toBe("Show secret");
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    expect(toggle.children[0]?.children[0]?.getAttribute("href")).toBe("#i-eye");
    expect(copyBtn.getAttribute("aria-label")).toBe("Copy secret");

    // Async clipboard copies the full secret while keeping the field masked.
    expect(await copyValue(input as unknown as HTMLInputElement)).toBe(true);
    expect(written).toEqual(["whsec_live_123"]);
    expect(input.type).toBe("password");

    // Legacy execCommand fallback temporarily reveals only for the copy call and restores masking even on error.
    clipboard = undefined;
    expect(await copyValue(input as unknown as HTMLInputElement)).toBe(true);
    expect(execCommandType).toBe("text");
    expect(input.type).toBe("password");

    execCommandType = "";
    execShouldThrow = true;
    expect(await copyValue(input as unknown as HTMLInputElement)).toBe(false);
    expect(execCommandType).toBe("text");
    expect(input.type).toBe("password");

    // Toggling reveals and hides the value and switches the sprite icon and accessible label.
    toggle.dispatchEvent(new Event("click"));
    expect(input.type).toBe("text");
    expect(toggle.getAttribute("aria-label")).toBe("Hide secret");
    expect(toggle.title).toBe("Hide secret");
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
    expect(toggle.children[0]?.children[0]?.getAttribute("href")).toBe("#i-eye-off");

    toggle.dispatchEvent(new Event("click"));
    expect(input.type).toBe("password");
    expect(toggle.getAttribute("aria-label")).toBe("Show secret");
    expect(toggle.title).toBe("Show secret");
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    expect(toggle.children[0]?.children[0]?.getAttribute("href")).toBe("#i-eye");
  });
});

test("copyText() copies arbitrary strings via Clipboard API or temporary textarea fallback", async () => {
  class FakeElement extends EventTarget {
    tagName: string;
    value = "";
    readOnly = false;
    isConnected = false;
    selected = false;
    style: { cssText: string } = { cssText: "" };
    parentElement: FakeElement | null = null;
    children: FakeElement[] = [];
    attrs = new Map<string, string>();
    constructor(tag: string) {
      super();
      this.tagName = tag;
    }
    setAttribute(name: string, value: string) {
      this.attrs.set(name, value);
    }
    append(...nodes: FakeElement[]) {
      for (const node of nodes) {
        node.parentElement = this;
        node.isConnected = true;
        this.children.push(node);
      }
    }
    remove() {
      if (!this.parentElement) return;
      this.parentElement.children = this.parentElement.children.filter((c) => c !== this);
      this.parentElement = null;
      this.isConnected = false;
    }
    select() {
      this.selected = true;
    }
    focus() {}
  }

  const body = new FakeElement("body");
  body.isConnected = true;
  let copiedFallback = "";
  let execReturns = true;
  const fakeDocument = Object.assign(new EventTarget(), {
    body,
    activeElement: body,
    createElement: (tag: string) => new FakeElement(tag),
    querySelectorAll: () => [],
    execCommand(command: string) {
      if (command !== "copy") return false;
      const textarea = body.children.find((c) => c.tagName === "textarea");
      copiedFallback = textarea?.selected ? textarea.value : "";
      return execReturns;
    },
  });

  const written: string[] = [];
  let clipboard: { writeText: (text: string) => Promise<void> } | undefined = {
    async writeText(text: string) {
      written.push(text);
    },
  };
  const fakeNavigator = {
    get clipboard() {
      return clipboard;
    },
  };

  await withGlobals({ document: fakeDocument, window: new EventTarget(), navigator: fakeNavigator, HTMLElement: FakeElement }, async () => {
    const elements = await import("../public/ui/elements.js") as Record<string, unknown>;
    expect(typeof elements.copyText).toBe("function");
    const copyText = elements.copyText as (text: string) => Promise<boolean>;

    expect(await copyText("example-org/api")).toBe(true);
    expect(written).toEqual(["example-org/api"]);

    clipboard = undefined;
    expect(await copyText("https://pipeline.example/runs")).toBe(true);
    expect(copiedFallback).toBe("https://pipeline.example/runs");
    expect(body.children).toHaveLength(0);

    execReturns = false;
    expect(await copyText("fails")).toBe(false);
    expect(body.children).toHaveLength(0);
  });
});

test("actionButton() renders run actions via button() and href actions via githubLink()/links", async () => {
  class FakeElement extends EventTarget {
    tagName: string;
    className = "";
    textContent = "";
    type = "";
    title = "";
    href = "";
    target = "";
    rel = "";
    disabled = false;
    dataset: Record<string, string> = {};
    attrs = new Map<string, string>();
    children: FakeElement[] = [];
    classList = {
      add: (...names: string[]) => {
        const set = new Set(this.className.split(/\s+/).filter(Boolean));
        for (const n of names) set.add(n);
        this.className = [...set].join(" ");
      },
      contains: (name: string) => this.className.split(/\s+/).includes(name),
    };
    constructor(tag: string) {
      super();
      this.tagName = tag;
    }
    setAttribute(name: string, value: string) {
      this.attrs.set(name, value);
    }
    getAttribute(name: string) {
      return this.attrs.get(name) ?? null;
    }
    removeAttribute(name: string) {
      this.attrs.delete(name);
      if (name === "href") this.href = "";
    }
    append(...nodes: unknown[]) {
      this.children.push(...(nodes as FakeElement[]));
    }
  }

  const fakeDocument = Object.assign(new EventTarget(), {
    createElement: (tag: string) => new FakeElement(tag),
    createElementNS: (_ns: string, tag: string) => new FakeElement(tag),
  });

  await withGlobals({ document: fakeDocument, window: new EventTarget(), location: { origin: "https://pipeline.example" } }, async () => {
    const elements = await import("../public/ui/elements.js") as Record<string, unknown>;
    expect(typeof elements.actionButton).toBe("function");
    const actionButton = elements.actionButton as (action: Record<string, unknown>) => FakeElement;

    let ran = 0;
    const dangerBtn = actionButton({ label: "Delete", icon: "trash-2", run: () => { ran++; }, danger: true, active: true, disabled: true });
    expect(dangerBtn.tagName).toBe("button");
    expect(dangerBtn.title).toBe("Delete");
    expect(dangerBtn.getAttribute("aria-label")).toBe("Delete");
    expect(dangerBtn.classList.contains("icon")).toBe(true);
    expect(dangerBtn.classList.contains("quiet")).toBe(true);
    expect(dangerBtn.classList.contains("danger")).toBe(true);
    expect(dangerBtn.classList.contains("active")).toBe(true);
    expect(dangerBtn.disabled).toBe(true);

    const enabledBtn = actionButton({ label: "Run now", icon: "play", run: () => { ran++; } });
    enabledBtn.dispatchEvent(new Event("click"));
    await Promise.resolve();
    expect(ran).toBe(1);

    const gh = actionButton({ label: "Open on GitHub", icon: "github", href: "https://github.com/example-org/api" });
    expect(gh.tagName).toBe("a");
    expect(gh.href).toBe("https://github.com/example-org/api");
    expect(gh.target).toBe("_blank");
    expect(gh.rel).toBe("noopener noreferrer");
    expect(gh.dataset.railTool).toBe("github");

    const internal = actionButton({ label: "Runs in this repository", icon: "activity", href: "/runs?repository=example-org%2Fapi" });
    expect(internal.tagName).toBe("a");
    expect(internal.href).toBe("/runs?repository=example-org%2Fapi");
    expect(internal.target).toBe("");
    expect(internal.getAttribute("aria-label")).toBe("Runs in this repository");

    const unsafe = actionButton({ label: "Bad", icon: "link", href: "javascript:alert(1)" });
    expect(unsafe.href).toBe("");
  });
});

test("runBadge() builds a linked run-status badge with tooltip and screen-reader run ID", async () => {
  class FakeElement {
    tagName: string;
    className = "";
    textContent = "";
    href = "";
    title = "";
    children: FakeElement[] = [];
    constructor(tag: string) {
      this.tagName = tag;
    }
    append(...nodes: FakeElement[]) {
      this.children.push(...nodes);
    }
  }

  const fakeDocument = Object.assign(new EventTarget(), {
    createElement: (tag: string) => new FakeElement(tag),
  });

  await withGlobals({ document: fakeDocument, window: new EventTarget() }, async () => {
    const elements = await import("../public/ui/elements.js") as Record<string, unknown>;
    expect(typeof elements.runBadge).toBe("function");
    const runBadge = elements.runBadge as (repository: string, runId: number, status: { label: string; tone: string }) => FakeElement;

    const link = runBadge("example-org/api", 42, { label: "Succeeded", tone: "ok" });
    expect(link.tagName).toBe("a");
    expect(link.href).toBe("/runs?repository=example-org%2Fapi&run=42");
    expect(link.title).toBe("Succeeded · run #42");
    expect(link.children).toHaveLength(2);
    expect(link.children[0]?.tagName).toBe("span");
    expect(link.children[0]?.className).toBe("badge tone-ok");
    expect(link.children[0]?.textContent).toBe("Succeeded");
    expect(link.children[1]?.tagName).toBe("span");
    expect(link.children[1]?.className).toBe("sr-only");
    expect(link.children[1]?.textContent).toBe(", run #42");
  });
});

test("notify() lazily mounts #status, tracks open modal dialogs, and dismisses cleanly", async () => {
  class FakeNode extends EventTarget {
    tagName: string;
    id = "";
    className = "";
    textContent = "";
    title = "";
    popover = "";
    popoverOpen = false;
    parentElement: FakeNode | null = null;
    children: FakeNode[] = [];
    attrs = new Map<string, string>();
    constructor(tag: string) {
      super();
      this.tagName = tag;
    }
    get firstElementChild(): FakeNode | null {
      return this.children[0] ?? null;
    }
    setAttribute(name: string, value: string) {
      this.attrs.set(name, value);
    }
    getAttribute(name: string) {
      return this.attrs.get(name) ?? null;
    }
    append(...nodes: FakeNode[]) {
      for (const node of nodes) {
        if (node.parentElement) {
          node.parentElement.children = node.parentElement.children.filter((c) => c !== node);
        }
        if (node.popoverOpen) node.popoverOpen = false;
        node.parentElement = this;
        this.children.push(node);
      }
    }
    remove() {
      if (!this.parentElement) return;
      this.parentElement.children = this.parentElement.children.filter((c) => c !== this);
      this.parentElement = null;
      this.popoverOpen = false;
    }
    matches(selector: string) {
      return selector === ":popover-open" ? this.popoverOpen : false;
    }
    showPopover() {
      this.popoverOpen = true;
    }
    hidePopover() {
      this.popoverOpen = false;
    }
  }

  class FakeDialog extends FakeNode {}

  const body = new FakeNode("body");
  let modals: FakeNode[] = [];
  let modalQueries = 0;
  const observers: Array<{ callback: (records: Array<{ target: FakeNode }>) => void; disconnected: boolean }> = [];
  class FakeMutationObserver {
    entry: { callback: (records: Array<{ target: FakeNode }>) => void; disconnected: boolean };
    constructor(callback: (records: Array<{ target: FakeNode }>) => void) {
      this.entry = { callback, disconnected: false };
      observers.push(this.entry);
    }
    observe() {}
    disconnect() {
      this.entry.disconnected = true;
    }
  }

  const fakeDocument = Object.assign(new EventTarget(), {
    body,
    createElement: (tag: string) => new FakeNode(tag),
    createElementNS: (_ns: string, tag: string) => new FakeNode(tag),
    getElementById: (id: string) => {
      const find = (root: FakeNode): FakeNode | null => {
        for (const child of root.children) {
          if (child.id === id) return child;
          const nested = find(child);
          if (nested) return nested;
        }
        return null;
      };
      return find(body);
    },
    querySelectorAll: (selector: string) => {
      if (selector === "dialog:modal") {
        modalQueries++;
        return modals;
      }
      return [];
    },
  });

  await withGlobals({ document: fakeDocument, window: new EventTarget(), MutationObserver: FakeMutationObserver, HTMLDialogElement: FakeDialog }, async () => {
    // A copy of its own, as a page has: another test file may have shown something with the shared one.
    const own = "../public/ui/notify.js?own";
    const { notify } = (await import(own)) as typeof import("../public/ui/notify.js");

    try {
      // Clearing before any notification does not create a mount.
      notify("");
      expect(fakeDocument.getElementById("status")).toBeNull();

      // First notification lazily creates #status with popover and live-region semantics.
      notify("Saved");
      const status = fakeDocument.getElementById("status");
      expect(status).not.toBeNull();
      expect(status?.tagName).toBe("p");
      expect(status?.popover).toBe("manual");
      expect(status?.getAttribute("role")).toBe("status");
      expect(status?.getAttribute("aria-live")).toBe("polite");
      expect(status?.title).toBe("Dismiss");
      expect(status?.textContent).toBe("Saved");
      expect(status?.className).toBe("");
      expect(status?.parentElement).toBe(body);
      expect(status?.popoverOpen).toBe(true);

      // Toggling a non-dialog <details> element does not query dialog:modal.
      const details = new FakeNode("details");
      const queriesBeforeDetails = modalQueries;
      observers.at(-1)?.callback([{ target: details }]);
      expect(modalQueries).toBe(queriesBeforeDetails);

      // Opening a modal dialog moves the active notification into the modal so clicks still reach it.
      const dialog = new FakeDialog("dialog");
      body.append(dialog);
      modals = [dialog];
      observers.at(-1)?.callback([{ target: dialog }]);
      expect(status?.parentElement).toBe(dialog);
      expect(status?.popoverOpen).toBe(true);

      // Closing the modal moves the active notification back to document.body and keeps it open.
      modals = [];
      observers.at(-1)?.callback([{ target: dialog }]);
      expect(status?.parentElement).toBe(body);
      expect(status?.popoverOpen).toBe(true);

      // Clicking #status dismisses it cleanly while keeping the live region attached with empty text.
      status?.dispatchEvent(new Event("click"));
      expect(status?.textContent).toBe("");
      expect(status?.popoverOpen).toBe(false);
      expect(status?.parentElement).toBe(body);
      expect(observers.at(-1)?.disconnected).toBe(true);

      // #live-status mounts its empty role="status" node before populating text on a microtask.
      const retry = async () => {};
      notify("Reconnecting…", false, retry);
      const live = fakeDocument.getElementById("live-status");
      expect(live).not.toBeNull();
      expect(live?.parentElement).toBe(body);
      expect(live?.popoverOpen).toBe(true);
      const label = live?.children[0];
      expect(label?.getAttribute("role")).toBe("status");
      expect(label?.textContent).toBe("");
      await Promise.resolve();
      expect(label?.textContent).toBe("Reconnecting…");

      // Clearing before the next microtask prevents stale text from landing on a removed notice.
      notify("", false, retry);
      expect(fakeDocument.getElementById("live-status")).toBeNull();
      notify("Live updates delayed", false, retry);
      const second = fakeDocument.getElementById("live-status");
      notify("", false, retry);
      await Promise.resolve();
      expect(second?.children[0]?.textContent).toBe("");
    } finally {
      notify("");
      notify("", false, async () => {});
    }
  });
});

test("formDialog() links validation errors, focuses the first invalid control, clears aria-invalid, and notifies for unknown fields", async () => {
  class FakeElement extends EventTarget {
    tagName: string;
    id = "";
    name = "";
    type = "";
    className = "";
    textContent = "";
    title = "";
    popover = "";
    popoverOpen = false;
    tabIndex = 0;
    autofocus = false;
    disabled = false;
    dataset: Record<string, string> = {};
    attrs = new Map<string, string>();
    parentElement: FakeElement | null = null;
    children: FakeElement[] = [];
    focused = false;
    constructor(tag: string) {
      super();
      this.tagName = tag.toLowerCase();
    }
    get childNodes(): FakeElement[] {
      return [...this.children];
    }
    get firstElementChild(): FakeElement | null {
      return this.children[0] ?? null;
    }
    setAttribute(name: string, value: string) {
      this.attrs.set(name, value);
      if (name === "id") this.id = value;
      if (name === "name") this.name = value;
      if (name === "type") this.type = value;
      if (name === "disabled") this.disabled = true;
    }
    getAttribute(name: string) {
      return this.attrs.get(name) ?? null;
    }
    hasAttribute(name: string) {
      return this.attrs.has(name) || (name === "autofocus" && this.autofocus) || (name === "disabled" && this.disabled);
    }
    removeAttribute(name: string) {
      this.attrs.delete(name);
      if (name === "disabled") this.disabled = false;
    }
    append(...nodes: FakeElement[]) {
      for (const node of nodes) {
        if (node.parentElement) node.parentElement.children = node.parentElement.children.filter((c) => c !== node);
        if (node.popoverOpen) node.popoverOpen = false;
        node.parentElement = this;
        this.children.push(node);
      }
    }
    remove() {
      if (!this.parentElement) return;
      this.parentElement.children = this.parentElement.children.filter((c) => c !== this);
      this.parentElement = null;
      this.popoverOpen = false;
    }
    contains(target: FakeElement | null) {
      let cur = target;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentElement;
      }
      return false;
    }
    matches(selector: string): boolean {
      if (selector === ":popover-open") return this.popoverOpen;
      if (selector === ":disabled") return this.disabled;
      if (selector === "[autofocus]") return this.autofocus || this.attrs.has("autofocus");
      if (selector === ".dialog-head") return this.className.split(/\s+/).includes("dialog-head");
      if (selector === ".field-error") return this.className.split(/\s+/).includes("field-error");
      if (selector === "[aria-invalid]") return this.attrs.has("aria-invalid");
      if (selector === "form") return this.tagName === "form";
      if (selector === ".field") return this.className.split(/\s+/).includes("field");
      if (selector === "fieldset") return this.tagName === "fieldset";
      if (selector.includes(",")) return selector.split(",").some((part) => this.matches(part.trim()));
      if (selector === 'input:not([type="hidden"]):not(:disabled)') return this.tagName === "input" && this.type !== "hidden" && !this.disabled;
      if (selector === "select:not(:disabled)") return this.tagName === "select" && !this.disabled;
      if (selector === "textarea:not(:disabled)") return this.tagName === "textarea" && !this.disabled;
      return false;
    }
    closest(selector: string): FakeElement | null {
      let cur: FakeElement | null = this;
      while (cur) {
        if (cur.matches(selector)) return cur;
        cur = cur.parentElement;
      }
      return null;
    }
    querySelectorAll(selector: string): FakeElement[] {
      const found: FakeElement[] = [];
      const walk = (node: FakeElement) => {
        for (const child of node.children) {
          if (child.matches(selector)) found.push(child);
          walk(child);
        }
      };
      walk(this);
      return found;
    }
    querySelector(selector: string): FakeElement | null {
      return this.querySelectorAll(selector)[0] ?? null;
    }
    showPopover() {
      this.popoverOpen = true;
    }
    hidePopover() {
      this.popoverOpen = false;
    }
    showModal() {}
    close() {}
    reset() {}
    focus() {
      this.focused = true;
      focusedNode = this;
    }
    get elements() {
      const controls = this.querySelectorAll("input, select, textarea");
      return {
        namedItem: (name: string) => controls.find((c) => c.name === name) ?? null,
      };
    }
  }

  let focusedNode: FakeElement | null = null;
  const body = new FakeElement("body");
  const dialog = new FakeElement("dialog");
  dialog.id = "sample";
  dialog.dataset.title = "Sample";
  dialog.dataset.submit = "Save";
  const form = new FakeElement("form");
  const nameWrap = new FakeElement("div");
  nameWrap.className = "field";
  const nameInput = new FakeElement("input");
  nameInput.id = "f-name";
  nameInput.name = "name";
  const nameErr = new FakeElement("p");
  nameErr.className = "field-error";
  nameErr.id = "e-name";
  nameWrap.append(nameInput, nameErr);

  const daysWrap = new FakeElement("div");
  daysWrap.className = "field";
  const daysInput = new FakeElement("input");
  daysInput.id = "f-patch-days";
  daysInput.name = "patchAfterDays";
  daysInput.setAttribute("aria-describedby", "h-days");
  const daysErr = new FakeElement("p");
  daysErr.className = "field-error";
  daysErr.id = "e-patchAfterDays";
  daysWrap.append(daysInput, daysErr);

  form.append(nameWrap, daysWrap);
  dialog.append(form);
  body.append(dialog);

  class FakeMutationObserver {
    observe() {}
    disconnect() {}
  }

  const fakeDocument = Object.assign(new EventTarget(), {
    body,
    createElement: (tag: string) => new FakeElement(tag),
    createElementNS: (_ns: string, tag: string) => new FakeElement(tag),
    getElementById: (id: string) => {
      const find = (root: FakeElement): FakeElement | null => {
        for (const child of root.children) {
          if (child.id === id) return child;
          const nested = find(child);
          if (nested) return nested;
        }
        return null;
      };
      return find(body);
    },
    querySelectorAll: () => [],
  });

  await withGlobals({
    document: fakeDocument,
    window: new EventTarget(),
    HTMLElement: FakeElement,
    MutationObserver: FakeMutationObserver,
  }, async () => {
    const { formDialog } = await import("../public/ui/dialog.js");
    const { notify } = await import("../public/ui/notify.js");

    let nextError: Error | null = null;
    const modal = formDialog("sample", ["name", "patchAfterDays"], async () => {
      if (nextError) throw nextError;
    });

    try {
      expect(nameErr.getAttribute("role")).toBe("alert");
      expect(daysErr.getAttribute("role")).toBe("alert");

      // Known field errors set aria-invalid, preserve and append aria-describedby, and focus the first invalid field.
      nextError = Object.assign(new Error("Invalid"), {
        data: { fields: { patchAfterDays: "Must be >= 1", mystery: "Unexpected field error" } },
      });
      form.dispatchEvent(new Event("submit"));
      await Promise.resolve();
      await Promise.resolve();

      expect(daysErr.textContent).toBe("Must be >= 1");
      expect(daysInput.getAttribute("aria-invalid")).toBe("true");
      expect(daysInput.getAttribute("aria-describedby")).toBe("h-days e-patchAfterDays");
      expect(focusedNode).toBe(daysInput);
      // Unknown field keys fall back to notify() instead of throwing.
      expect(fakeDocument.getElementById("status")?.textContent).toBe("Unexpected field error");

      // Reopening clears errors and aria-invalid.
      modal.open();
      expect(daysErr.textContent).toBe("");
      expect(daysInput.getAttribute("aria-invalid")).toBeNull();
    } finally {
      notify("");
    }
  });
});

test("reveal.js attaches one resize listener and skips unchanged side/toggle writes", async () => {
  const source = await Bun.file(new URL("../public/reveal.js", import.meta.url)).text();
  const storage = new Map<string, string>();
  const listeners = new Map<string, Array<(e?: unknown) => void>>();
  let sideWrites = 0;
  let currentSide: string | undefined;
  let titleWrites = 0;
  let currentTitle = "";
  let attrWrites = 0;
  const toggleAttrs = new Map<string, string>();
  class FakeToggle extends EventTarget {
    get title() {
      return currentTitle;
    }
    set title(value: string) {
      titleWrites++;
      currentTitle = value;
    }
    getAttribute(name: string) {
      return toggleAttrs.get(name) ?? null;
    }
    setAttribute(name: string, value: string) {
      attrWrites++;
      toggleAttrs.set(name, value);
    }
  }
  const toggle = new FakeToggle();
  const dataset = {
    get side() {
      return currentSide;
    },
    set side(value: string | undefined) {
      sideWrites++;
      currentSide = value;
    },
  };
  let width = 1440;
  const fakeWindow = {
    get innerWidth() {
      return width;
    },
    addEventListener(type: string, fn: (e?: unknown) => void) {
      const list = listeners.get(type) ?? [];
      list.push(fn);
      listeners.set(type, list);
    },
  };
  const fakeDocument = {
    currentScript: null,
    documentElement: { dataset },
    body: { classList: { contains: () => false } },
    getElementById: (id: string) => (id === "side-toggle" ? toggle : null),
  };
  withGlobals({
    document: fakeDocument,
    location: { href: "http://localhost/" },
    localStorage: {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => { storage.set(k, v); },
      removeItem: (k: string) => { storage.delete(k); },
    },
    HTMLScriptElement: class {},
    addEventListener: fakeWindow.addEventListener,
  }, () => {
    // Execute with dynamic innerWidth getter via globalThis.
    Object.defineProperty(globalThis, "innerWidth", { configurable: true, get: () => width });
    try {
      new Function(source)();
      for (const fn of listeners.get("DOMContentLoaded") ?? []) fn();
      expect(listeners.get("resize")?.length).toBe(1);
      expect(currentSide).toBe("full");
      expect(sideWrites).toBe(1);
      expect(currentTitle).toBe("Collapse sidebar");
      expect(toggleAttrs.get("aria-expanded")).toBe("true");

      // Resizing within the same breakpoint does zero writes.
      const beforeSide = sideWrites;
      const beforeTitle = titleWrites;
      const beforeAttr = attrWrites;
      width = 1280;
      for (const fn of listeners.get("resize") ?? []) fn();
      expect(sideWrites).toBe(beforeSide);
      expect(titleWrites).toBe(beforeTitle);
      expect(attrWrites).toBe(beforeAttr);

      // Crossing <= 1100 transitions to rail once and updates #side-toggle.
      width = 951;
      for (const fn of listeners.get("resize") ?? []) fn();
      expect(currentSide).toBe("rail");
      expect(sideWrites).toBe(beforeSide + 1);
      expect(currentTitle).toBe("Expand sidebar");
      expect(toggleAttrs.get("aria-expanded")).toBe("false");

      // Clicking #side-toggle flips back to full and persists choice.
      toggle.dispatchEvent(new Event("click"));
      expect(currentSide).toBe("full");
      expect(storage.get("side")).toBe("full");
      expect(currentTitle).toBe("Collapse sidebar");
      expect(toggleAttrs.get("aria-expanded")).toBe("true");
    } finally {
      delete (globalThis as Record<string, unknown>).innerWidth;
    }
  });
});

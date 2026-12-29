import { expect, test } from "bun:test";
import { Glob } from "bun";
import { readFileSync } from "node:fs";
import { browserGlobals } from "./browser-globals";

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

  using _globals = browserGlobals(fakeDocument, {});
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

test("externalLink() assigns href only for http and https URLs", async () => {
  const fakeDocument = Object.assign(new EventTarget(), {
    createElement: (tag: string) => ({ tagName: tag, textContent: "", className: "", href: "", target: "", rel: "" }),
  });
  using _globals = browserGlobals(fakeDocument, { location: { origin: "https://pipeline.example" } });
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

  using _globals = browserGlobals(fakeDocument, { navigator: fakeNavigator });
  const { copyField, copyValue } = await import("../public/ui/elements.js");

  const status = new FakeElement("span");
  const field = copyField("Secret", "whsec_live_123", {
    status: status as unknown as HTMLElement,
    masked: true,
  } as Parameters<typeof copyField>[2]) as unknown as FakeElement;

  const input = field.children[0]!;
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

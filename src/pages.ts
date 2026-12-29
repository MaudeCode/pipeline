import { readdirSync, readFileSync } from "node:fs";
import { extname, join } from "node:path";
import type { Identity } from "./auth";
import { conditional, representation } from "./http";

const PUBLIC_DIR = join(import.meta.dir, "..", "public");
/**
 * Everything in `public/` a browser may fetch, found once at startup, so a new script or image needs no entry here.
 * Page templates (.html) are not in it: they are rendered by `page`, never served as files.
 */
const TYPES: Record<string, string> = { ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".png": "image/png", ".webmanifest": "application/manifest+json" };

const STATIC = new Map(
  readdirSync(PUBLIC_DIR, { recursive: true, encoding: "utf8" }).flatMap((file) => {
    const type = TYPES[extname(file)];
    if (!type) return [];
    const bytes = readFileSync(join(PUBLIC_DIR, file));
    const gzip = type === "image/png" ? null : representation(Bun.gzipSync(bytes));
    const path = `/${file.replaceAll("\\", "/")}`;
    return [[path, { type, plain: representation(bytes), gzip }] as const];
  }),
);

/** An explicit gzip preference (including q=0) takes precedence over the wildcard. */
function acceptsGzip(header: string | null): boolean {
  let wildcard = false;
  for (const item of header?.split(",") ?? []) {
    const match = /^\s*(gzip|\*)\s*(?:;\s*q\s*=\s*(0(?:\.\d{0,3})?|1(?:\.0{0,3})?))?\s*$/i.exec(item);
    if (!match) continue;
    const allowed = Number(match[2] ?? 1) > 0;
    if (match[1] !== "*") return allowed;
    wildcard = allowed;
  }
  return wildcard;
}

/** A release's files can be cached for good under its own version. */
const VERSIONED = /^\/v\/([^/]+)(\/.+)$/;
/** User-Agent prefix sent by the iOS Duo client (`applicationNameForUserAgent` in `ios/Scheduler/Scheduler.swift`). */
export const DUO_USER_AGENT_PREFIX = "SchedulerDuo/";
const TITLE = "Pipeline";
export const SECURITY_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  // `same-origin` still omits Referer on cross-origin navigations while preserving Origin on same-origin form POSTs.
  "Referrer-Policy": "same-origin",
};

/** A template in `public/`, read once: the files of a running build do not change. */
const templates = new Map<string, Promise<string>>();
function template(file: string): Promise<string> {
  if (!templates.has(file)) {
    const text = Bun.file(join(PUBLIC_DIR, file)).text().then((html) => {
      // Keep the license in the standalone sprite. Prefix inline IDs so they cannot collide with page elements.
      if (file === "icons.svg") return html.replace(/<!--[\s\S]*?-->/g, "").replace("<svg ", '<svg class="sprite" aria-hidden="true" ').replaceAll('<symbol id="', '<symbol id="i-');
      return html.replaceAll('href="/icons.svg#', 'href="#i-');
    });
    templates.set(file, text);
  }
  return templates.get(file)!;
}

const escapeHtml = (text: string) => text.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
/** A release build's version, which links to its release notes; a dev build has none. */
const RELEASE = /^\d+\.\d+\.\d+$/;
const OIDC_SIGN_IN = `<a class="button primary" data-native-handoff="1" href="/auth/oidc/login">Sign in with Pocket ID</a><p class="divider">or</p>`;

export function signedInDocument(returnTo: string): string {
  const href = escapeHtml(returnTo);
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta http-equiv="refresh" content="0;url=${href}"><title>${TITLE}</title></head><body><a href="${href}">Continue</a></body></html>`;
}

/** Who is signed in, for the sidebar: a name, a line under it, and a picture when the provider gave one. */
export function sessionView(identity: Identity) {
  return identity.method === "oidc"
    ? { method: "oidc", label: `Signed in as ${identity.name}`, name: identity.name, detail: identity.email ?? "Single sign-on", picture: identity.picture ?? null }
    : { method: "token", label: "Signed in with the operator token", name: "Operator", detail: "Token sign-in", picture: null };
}

/** The first letters of up to two words of a name, for someone with no picture. */
const initials = (name: string) => (name.match(/\p{L}+/gu) ?? []).slice(0, 2).map((w) => w[0]!.toUpperCase()).join("");

type PageDefinition = {
  name: string;
  label: string;
  icon: string;
  /** SF Symbol projected onto the native Duo rail. */
  symbol: string;
  /** Listed under Settings, not in the sidebar. */
  settings?: true;
  data(url: URL): Promise<object>;
};

type PagesDeps = {
  version: string;
  oidcEnabled: boolean;
  reviewBadge: () => Promise<{ reviewCount: number; reviewTitle: string }>;
  data: {
    schedules: () => Promise<object>;
    history: (url: URL) => Promise<object>;
    runs: (url: URL) => Promise<object>;
    releases: (url: URL) => Promise<object>;
    featureFlags: () => Promise<object>;
    tokens: () => Promise<object>;
    webhook: () => Promise<object>;
    connections: () => Promise<object>;
  };
};

export function createPages(deps: PagesDeps) {
  /** This version as it stands in the address of its files. */
  const ownVersion = encodeURIComponent(deps.version);
  const versioned = `/v/${ownVersion}`;
  const BRAND_ICON = `<img class="brand-icon" src="${versioned}/favicon.png" width="24" height="24" alt="" />`;

  /** The signed-in pages in navigation order. `data` is what the page shows, so its first paint needs no request. */
  const PAGES: Record<string, PageDefinition> = {
    "/": { name: "schedules", label: "Schedules", icon: "calendar-sync", symbol: "calendar", data: () => deps.data.schedules() },
    "/history": { name: "history", label: "History", icon: "history", symbol: "clock.arrow.circlepath", data: (url) => deps.data.history(url) },
    "/runs": { name: "runs", label: "Runs", icon: "activity", symbol: "play.circle", data: (url) => deps.data.runs(url) },
    "/releases": { name: "releases", label: "Releases", icon: "tag", symbol: "tag", data: (url) => deps.data.releases(url) },
    "/feature-flags": { name: "feature-flags", label: "Feature Flags", icon: "flag", symbol: "flag", data: () => deps.data.featureFlags() },
    "/tokens": { name: "tokens", label: "Tokens", icon: "key-round", symbol: "gearshape", settings: true, data: () => deps.data.tokens() },
    "/webhook": { name: "webhook", label: "Webhook", icon: "webhook", symbol: "gearshape", settings: true, data: () => deps.data.webhook() },
    "/connections": { name: "connections", label: "Connections", icon: "link", symbol: "gearshape", settings: true, data: () => deps.data.connections() },
  };

  const SETTINGS_PAGES = () => Object.entries(PAGES).filter(([, p]) => p.settings);

  /** The running version, linked to its release notes once it is a release. */
  const VERSION = RELEASE.test(deps.version) ? `<a href="https://github.com/MaudeCode/pipeline/releases/tag/v${deps.version}">v${deps.version}</a>` : `v${escapeHtml(deps.version)}`;
  /** Signing out: in the sidebar, and where the navigation is a tab bar, at the end of the Settings tabs. */
  const SIGN_OUT = `<form method="post" action="/logout"><button type="submit" class="icon quiet" aria-label="Sign out" title="Sign out"><svg aria-hidden="true"><use href="#i-log-out"></use></svg></button></form>`;
  /** Folds the sidebar to a rail and back. `reveal.js` owns the state and names the button; both icons are here and the stylesheet shows the one that applies. */
  const SIDE_TOGGLE = `<button type="button" id="side-toggle" class="icon quiet" aria-label="Collapse sidebar" title="Collapse sidebar" aria-expanded="true"><svg class="when-full" aria-hidden="true"><use href="#i-panel-left-close"></use></svg><svg class="when-rail" aria-hidden="true"><use href="#i-panel-left-open"></use></svg></button>`;

  /** The settings pages as tabs, at the top of each of them. */
  const subnav = (current: string) =>
    `<nav class="subnav" aria-label="Settings">${SETTINGS_PAGES().map(([path, { label }]) => `<a href="${path}"${path === current ? ' aria-current="page"' : ""}>${label}</a>`).join("")}<span class="subnav-session">${VERSION}${SIGN_OUT}</span></nav>`;

  /** The sidebar of every signed-in page. */
  async function header(current: string, session: ReturnType<typeof sessionView>): Promise<string> {
    // A picture comes from the provider; without one, a person's initials, and for the operator token a figure.
    const avatar = session.picture
      ? `<img src="${escapeHtml(session.picture)}" alt="" data-initials="${escapeHtml(initials(session.name))}" />`
      : session.method === "oidc"
        ? escapeHtml(initials(session.name))
        : `<svg aria-hidden="true"><use href="#i-user"></use></svg>`;
    // What is waiting for a person is counted on the page that deals with it.
    const { reviewCount, reviewTitle } = await deps.reviewBadge();
    // The settings pages are one entry, Settings, which opens the first of them and is current on each.
    const settingsPages = SETTINGS_PAGES();
    const settings = settingsPages[0]![0];
    const settingsPaths = settingsPages.map(([path]) => path).join(" ");
    const entries = Object.entries(PAGES).flatMap(([path, p]): [string, string, string, string, boolean, boolean][] =>
      !p.settings
        ? [[path, p.label, p.icon, p.symbol, path === current, false]]
        : path === settings
          ? [[path, "Settings", "settings", p.symbol, Boolean(PAGES[current]?.settings), true]]
          : [],
    );
    const links = entries.map(
      // Keep title for the Duo rail and hover; let the link's text and .nav-count supply its accessible name.
      ([path, label, icon, symbol, isCurrent, isSettings]) => `<a href="${path}" title="${label}" data-symbol="${symbol}"${isSettings ? ` data-settings-root="${settingsPaths}"` : ""}${isCurrent ? ' aria-current="page"' : ""}><svg aria-hidden="true"><use href="#i-${icon}"></use></svg><span>${path === "/feature-flags" ? "Flags" : label}</span>${path === "/history" && reviewCount ? ` <b class="nav-count" data-count="${reviewCount}" title="${reviewTitle}">${reviewCount}<span class="sr-only"> waiting for review</span></b>` : ""}</a>`,
    );
    return `<aside class="side"><a class="brand" href="/" title="${TITLE}">${BRAND_ICON}<h1>${TITLE}</h1></a><nav aria-label="Pages">${links.join("")}</nav><div class="session" title="${escapeHtml(session.label)}"><span class="avatar">${avatar}</span><span class="who"><b>${escapeHtml(session.name)}</b><span>${escapeHtml(session.detail)}</span></span>${SIGN_OUT}<span id="version">${VERSION}</span>${SIDE_TOGGLE}</div></aside>`;
  }

  /**
   * Render a page: its fragment from `public/pages` inside the one layout. `error` must be fixed server text, never
   * request data. `data` is embedded as inert JSON, and `top` is the sidebar of a signed-in page.
   */
  async function page(name: string, status = 200, error?: string, data?: unknown, top = ""): Promise<Response> {
    const [layout, fragment, icons] = await Promise.all([template("layout.html"), template(`pages/${name}.html`), template("icons.svg")]);
    const [path, signedIn] = Object.entries(PAGES).find(([, p]) => p.name === name) ?? [];
    const parts: Record<string, string> = {
      assets: versioned,
      title: signedIn ? (signedIn.name === "schedules" ? TITLE : `${signedIn.label} · ${TITLE}`) : `Sign in · ${TITLE}`,
      script: signedIn ? `<script type="module" src="${versioned}/${name}.js"></script>` : "",
      body: signedIn ? "" : ' class="login-page"',
      sprite: icons,
      header: top,
      subnav: signedIn?.settings && path ? subnav(path) : "",
      brand: BRAND_ICON,
      // "<" is escaped so no stored text (a schedule name) can close the script element.
      data: data ? `<script id="first-view" type="application/json">${JSON.stringify(data).replace(/</g, "\\u003c")}</script>` : "",
      error: error ? `<p class="error" role="alert">${error}</p>` : "",
      oidc: deps.oidcEnabled ? OIDC_SIGN_IN : "",
    };
    // One pass, with a function, so text put in (a name with "$&" in it) is never read as a pattern, and nothing put in is itself filled in.
    const fill = (html: string) => html.replace(/<!--([a-z]+)-->/g, (marker, key: string) => parts[key] ?? marker);
    parts.page = fill(fragment);
    const html = fill(layout);
    return new Response(html, { status, headers: { "Content-Type": "text/html; charset=utf-8", "X-Scheduler-Page": name } });
  }

  function staticAsset(req: Request, path: string): Response | null {
    const [, version, file = path] = path.match(VERSIONED) ?? [];
    const asset = req.method === "GET" ? STATIC.get(file) : undefined;
    if (!asset) return null;
    // A release never changes, so its versioned files are kept; anything else is checked with the server each time.
    // While an update rolls out, a page of the other version may ask here, and must not keep this one's file as its own.
    const keep = version === undefined ? "no-cache" : version !== ownVersion ? "no-store" : RELEASE.test(deps.version) ? "public, max-age=31536000, immutable" : "no-cache";
    const gzip = asset.gzip && acceptsGzip(req.headers.get("accept-encoding")) ? asset.gzip : null;
    const { bytes, etag } = gzip ?? asset.plain;
    const headers = new Headers({ "Content-Type": asset.type, "Cache-Control": keep, ETag: etag });
    if (asset.gzip) headers.set("Vary", "Accept-Encoding");
    if (gzip) headers.set("Content-Encoding", "gzip");
    return conditional(req, bytes, headers);
  }

  const isStatic = (path: string) => STATIC.has(path.match(VERSIONED)?.[2] ?? path);

  return { PAGES, header, page, staticAsset, isStatic };
}

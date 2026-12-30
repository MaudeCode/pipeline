import { afterAll, beforeAll, expect, test } from "bun:test";
import { harness, type Harness } from "./harness";

let h: Harness;
beforeAll(async () => { h = await harness(); });
afterAll(() => h.cleanup());

/** Controls the page's own script makes before anyone can reach their label. */
const MADE_BY_SCRIPT = new Set(["secret-value"]);

/** What assistive technology would find wrong in a page as the server sends it. */
async function faults(html: string): Promise<string[]> {
  const ids = new Set<string>();
  const names: [string, string][] = [];
  const found: string[] = [];
  let label: { of: string; controls: number } | null = null;
  await new HTMLRewriter()
    .on("[id]", { element: (e) => { ids.add(e.getAttribute("id")!); } })
    .on("[aria-labelledby]", { element: (e) => { for (const id of e.getAttribute("aria-labelledby")!.split(/\s+/)) names.push([`${e.tagName} aria-labelledby`, id]); } })
    .on("label", {
      element(e) {
        const target = e.getAttribute("for");
        if (target) names.push(["label for", target]);
        const own = (label = { of: target ?? "its control", controls: 0 });
        e.onEndTag(() => {
          label = null;
          if (own.controls > 1) found.push(`the label for ${own.of} wraps ${own.controls} controls`);
        });
      },
    })
    .on("input:not([type=hidden]), select, textarea", { element: () => { if (label) label.controls++; } })
    // A pane that says itself again on every refresh talks over whoever is reading it.
    .on("#detail[aria-live]", { element: () => { found.push("the whole detail pane is a live region"); } })
    .transform(new Response(html)).text();
  return [...found, ...names.filter(([, id]) => !ids.has(id) && !MADE_BY_SCRIPT.has(id)).map(([what, id]) => `${what} names #${id}, which is not on the page`)];
}

test("the markup check finds a name that leads nowhere, a label with two controls and a live detail pane", async () => {
  expect(await faults(`<section id="detail" aria-live="polite" aria-labelledby="gone"></section><label for="lost"><input><input></label>`)).toEqual([
    "the whole detail pane is a live region",
    "the label for lost wraps 2 controls",
    "section aria-labelledby names #gone, which is not on the page",
    "label for names #lost, which is not on the page",
  ]);
});

for (const path of ["/", "/history", "/runs", "/releases", "/feature-flags", "/tokens", "/webhook", "/connections"]) {
  test(`${path} names its regions, tables and controls with elements that are there`, async () => {
    const page = await h.call("GET", path);
    expect(page.status).toBe(200);
    expect(await faults(page.text)).toEqual([]);
  });
}

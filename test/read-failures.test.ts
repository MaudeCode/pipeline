import { expect, spyOn, test } from "bun:test";
import { api } from "../public/lib/api.js";

test("transient run reads allow stale data, removal and refused access do not", async () => {
  const fetch = spyOn(globalThis, "fetch");
  try {
    for (const [status, body, retryable] of [
      [503, {}, true], [502, { retryable: false }, false], [403, {}, false], [404, {}, false], [429, {}, true],
    ] as const) {
      fetch.mockResolvedValueOnce(Response.json({ error: "unavailable", ...body }, { status }));
      await expect(api("GET", "/api/runs/42?repository=example%2Fweb")).rejects.toMatchObject({ retryable });
    }
  } finally {
    fetch.mockRestore();
  }
});

test("a receipt interrupted after success headers leaves the write outcome uncertain", async () => {
  const fetch = spyOn(globalThis, "fetch");
  try {
    const body = new ReadableStream({ start(controller) { controller.error(new TypeError("Connection lost")); } });
    fetch.mockResolvedValueOnce(new Response(body, { headers: { "Content-Type": "application/json" } }));
    await expect(api("POST", "/api/feature-flags/decision", {})).rejects.toMatchObject({ uncertain: true });
  } finally {
    fetch.mockRestore();
  }
});

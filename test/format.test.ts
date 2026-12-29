import { afterEach, expect, setSystemTime, test } from "bun:test";
import { describeCron, formatZoned, parseCronShape, relative } from "../public/lib/format.js";

const now = Date.parse("2026-11-02T12:00:00Z");
afterEach(() => setSystemTime());

test("a moment that has happened never reads as still to come, even when this clock runs behind the server's", () => {
  setSystemTime(now);
  const from = (ms: number) => new Date(now + ms).toISOString();
  // A token used 20 seconds "from now", by a browser whose clock is behind.
  expect(relative(from(20_000))).toBe("just now");
  expect(relative(from(5 * 60_000))).toBe("just now");
  expect(relative(from(-5 * 60_000))).toBe("5 minutes ago");
  // A next run is expected ahead, and says so.
  expect(relative(from(20_000), true)).toBe("in under a minute");
  expect(relative(from(5 * 60_000), true)).toBe("in 5 minutes");
});

test("parseCronShape matches all builder shapes and rejects out-of-bounds or custom expressions", () => {
  expect(parseCronShape("5 * * * *")).toEqual({ mode: "hourly", minute: 5, hour: 0, day: 0, time: "00:05" });
  expect(parseCronShape("  5 3 * * *  ")).toEqual({ mode: "daily", minute: 5, hour: 3, day: 0, time: "03:05" });
  expect(parseCronShape("0 9 * * 1")).toEqual({ mode: "weekly", minute: 0, hour: 9, day: 1, time: "09:00" });
  expect(parseCronShape("30 4 21 * *")).toEqual({ mode: "monthly", minute: 30, hour: 4, day: 21, time: "04:30" });

  expect(describeCron("5 * * * *")).toBe("Hourly at :05");
  expect(describeCron("5 3 * * *")).toBe("Daily at 03:05");
  expect(describeCron("0 9 * * 1")).toBe("Mondays at 09:00");
  expect(describeCron("30 4 21 * *")).toBe("Monthly on the 21st at 04:30");

  // Out-of-bounds minute, hour, weekday, and monthday fall back to custom (null).
  for (const invalid of ["60 * * * *", "60 3 * * *", "0 24 * * *", "0 9 * * 7", "0 3 0 * *", "0 3 29 * *"]) {
    expect(parseCronShape(invalid)).toBeNull();
    expect(describeCron(invalid)).toBeNull();
  }

  // Custom expressions fall back to null.
  for (const custom of ["*/15 * * * *", "0 9 * * 1-5", "0 3 1 1 *", ""]) {
    expect(parseCronShape(custom)).toBeNull();
    expect(describeCron(custom)).toBeNull();
  }
});

test("formatZoned formats instants per IANA time zone and isolates cached formatters", () => {
  const iso = "2026-11-02T01:05:00Z";
  const utc = formatZoned(iso, "UTC");
  const la = formatZoned(iso, "America/Los_Angeles");

  expect(utc).not.toBe(la);
  expect(utc).toContain("05");
  expect(la).toContain("05");
  // Accepts Date, timestamp, and ISO string identically, and repeated calls keep each zone separate.
  expect(formatZoned(new Date(iso), "UTC")).toBe(utc);
  expect(formatZoned(Date.parse(iso), "America/Los_Angeles")).toBe(la);
  expect(formatZoned(iso, "UTC")).toBe(utc);
  // Invalid time zones fail without poisoning valid zones.
  expect(() => formatZoned(iso, "Not/A_Zone")).toThrow(RangeError);
  expect(formatZoned(iso, "America/Los_Angeles")).toBe(la);
});

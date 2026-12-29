import { expect, spyOn, test } from "bun:test";
import { occurrences, parseCron } from "../src/cron";

const between = (cron: string, tz: string, after: string, until: string) =>
  [...occurrences(parseCron(cron), tz, Date.parse(after), Date.parse(until))].map((t) => new Date(t).toISOString());

test.each([
  {
    name: "converts local wall-clock times to UTC across a DST change",
    cron: "0 9 * * *",
    tz: "Europe/Berlin",
    after: "2026-03-27T00:00:00Z",
    until: "2026-03-31T00:00:00Z",
    expected: ["2026-03-27T08:00:00.000Z", "2026-03-28T08:00:00.000Z", "2026-03-29T07:00:00.000Z", "2026-03-30T07:00:00.000Z"],
  },
  {
    name: "skips a spring-forward slot that does not exist",
    cron: "30 2 * * *",
    tz: "America/New_York",
    after: "2026-03-07T00:00:00Z",
    until: "2026-03-10T00:00:00Z",
    expected: ["2026-03-07T07:30:00.000Z", "2026-03-09T06:30:00.000Z"],
  },
  {
    name: "runs a repeated autumn slot once, at its first instant",
    cron: "*/30 1 * * *",
    tz: "America/New_York",
    after: "2026-11-01T00:00:00Z",
    until: "2026-11-01T12:00:00Z",
    expected: ["2026-11-01T05:00:00.000Z", "2026-11-01T05:30:00.000Z"],
  },
  {
    name: "runs a repeated autumn slot once at its first instant in a positive-offset zone",
    cron: "*/30 2 * * *",
    tz: "Europe/Berlin",
    after: "2026-10-24T22:00:00Z",
    until: "2026-10-25T06:00:00Z",
    expected: ["2026-10-25T00:00:00.000Z", "2026-10-25T00:30:00.000Z"],
  },
  {
    name: "handles half-hour DST fall-back transition at first instant only",
    cron: "*/15 1-2 * * *",
    tz: "Australia/Lord_Howe",
    after: "2026-04-04T14:00:00Z",
    until: "2026-04-04T16:30:00Z",
    expected: [
      "2026-04-04T14:15:00.000Z",
      "2026-04-04T14:30:00.000Z",
      "2026-04-04T14:45:00.000Z",
      "2026-04-04T15:30:00.000Z",
      "2026-04-04T15:45:00.000Z",
      "2026-04-04T16:00:00.000Z",
      "2026-04-04T16:15:00.000Z",
    ],
  },
  {
    name: "skips half-hour DST spring-forward gap",
    cron: "*/15 1-2 * * *",
    tz: "Australia/Lord_Howe",
    after: "2026-10-03T15:00:00Z",
    until: "2026-10-03T16:00:00Z",
    expected: [
      "2026-10-03T15:15:00.000Z",
      "2026-10-03T15:30:00.000Z",
      "2026-10-03T15:45:00.000Z",
    ],
  },
])("$name", ({ cron, tz, after, until, expected }) => {
  expect(between(cron, tz, after, until)).toEqual([...expected]);
});

test("UTC fast-path produces exact occurrences with zero Intl calls and non-UTC non-DST skips redundant probes", () => {
  const formatSpy = spyOn(Intl.DateTimeFormat.prototype, "formatToParts");
  try {
    const utc = between("*/15 * * * *", "UTC", "2026-06-01T00:00:00.500Z", "2026-06-01T02:00:00Z");
    expect(utc).toEqual([
      "2026-06-01T00:15:00.000Z",
      "2026-06-01T00:30:00.000Z",
      "2026-06-01T00:45:00.000Z",
      "2026-06-01T01:00:00.000Z",
      "2026-06-01T01:15:00.000Z",
      "2026-06-01T01:30:00.000Z",
      "2026-06-01T01:45:00.000Z",
      "2026-06-01T02:00:00.000Z",
    ]);
    expect(formatSpy).toHaveBeenCalledTimes(0);

    // 24 hours of every-minute occurrences in a non-DST day should not invoke formatToParts 6x per minute (8,640+).
    const ny = between("* * * * *", "America/New_York", "2026-06-10T04:00:00Z", "2026-06-11T04:00:00Z");
    expect(ny).toHaveLength(1440);
    expect(ny[0]).toBe("2026-06-10T04:01:00.000Z");
    expect(ny.at(-1)).toBe("2026-06-11T04:00:00.000Z");
    expect(formatSpy.mock.calls.length).toBeLessThan(20);
  } finally {
    formatSpy.mockRestore();
  }
});

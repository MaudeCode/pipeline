import { Cron } from "croner";
import { DAY_MS, HOUR_MS } from "./store-core";
const formatters = new Map<string, Intl.DateTimeFormat>();
/** Last checked UTC day per time zone: constant offset when no DST transition falls within ±36 h, or null near one. */
const dayOffsets = new Map<string, { day: number; offset: number | null }>();

function formatter(timeZone: string): Intl.DateTimeFormat {
  let f = formatters.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    formatters.set(timeZone, f);
  }
  return f;
}

/** Local wall-clock time of `instant` in `timeZone`, encoded as a naive UTC epoch (ms). */
function wallClock(instant: number, timeZone: string): number {
  if (timeZone === "UTC") return Math.floor(instant / 1000) * 1000;
  const p: Record<string, string> = {};
  for (const part of formatter(timeZone).formatToParts(new Date(instant))) p[part.type] = part.value;
  return Date.UTC(+p.year!, +p.month! - 1, +p.day!, +p.hour!, +p.minute!, +p.second!);
}

/** Every time zone a schedule may use: UTC, then the IANA zones this runtime knows. */
export const TIME_ZONES = ["UTC", ...Intl.supportedValuesOf("timeZone")];

/** Constant offset in force across the entire UTC day containing `wall` (with ±36 h margin), or null near a transition. */
function steadyDayOffset(wall: number, timeZone: string): number | null {
  const day = Math.floor(wall / DAY_MS);
  const cached = dayOffsets.get(timeZone);
  if (cached?.day === day) return cached.offset;
  const dayStart = day * DAY_MS;
  const beforeProbe = dayStart - 36 * HOUR_MS;
  const afterProbe = dayStart + DAY_MS + 36 * HOUR_MS;
  const before = wallClock(beforeProbe, timeZone) - beforeProbe;
  const after = wallClock(afterProbe, timeZone) - afterProbe;
  const offset = before === after ? before : null;
  dayOffsets.set(timeZone, { day, offset });
  return offset;
}

/**
 * First real instant whose wall clock in `timeZone` equals `wall`, or null when that
 * wall time does not exist (spring-forward gap). A repeated autumn wall time maps to
 * its first instant only, so it runs once.
 */
function wallToInstant(wall: number, timeZone: string): number | null {
  if (timeZone === "UTC") return wall;
  const steady = steadyDayOffset(wall, timeZone);
  if (steady !== null) return wall - steady;
  // Near a DST transition: evaluate the direct wall offset probe first, then ±36 h for any alternate offset.
  const directOffset = wallClock(wall, timeZone) - wall;
  const directCandidate = wall - directOffset;
  let best: number | null = wallClock(directCandidate, timeZone) === wall ? directCandidate : null;
  for (const probe of [wall - 36 * HOUR_MS, wall + 36 * HOUR_MS]) {
    const offset = wallClock(probe, timeZone) - probe;
    if (offset === directOffset) continue;
    const candidate = wall - offset;
    if (wallClock(candidate, timeZone) === wall && (best === null || candidate < best)) best = candidate;
  }
  return best;
}

export function isTimeZone(value: string): boolean {
  return TIME_ZONES.includes(value);
}

/** Parse a standard five-field cron expression. Throws on invalid syntax. */
export function parseCron(expression: string): Cron {
  return new Cron(expression, { mode: "5-part", utcOffset: 0, paused: true });
}

/**
 * Scheduled instants t with `after` < t <= `until`, ascending. Croner walks naive wall-clock
 * time (UTC has no DST); each wall time is mapped to a real instant in `timeZone`.
 */
export function* occurrences(cron: Cron, timeZone: string, after: number, until: number): Generator<number> {
  // Start a few hours early in non-UTC zones: the wall clock can jump back by up to the DST shift.
  let wall = timeZone === "UTC" ? wallClock(after, timeZone) : wallClock(after, timeZone) - 3 * HOUR_MS;
  for (;;) {
    const next = cron.nextRun(new Date(wall));
    if (!next) return;
    wall = next.getTime();
    const instant = wallToInstant(wall, timeZone);
    if (instant === null || instant <= after) continue;
    if (instant > until) return;
    yield instant;
  }
}

export function nextOccurrence(cron: Cron, timeZone: string, after: number): number | null {
  for (const t of occurrences(cron, timeZone, after, Number.POSITIVE_INFINITY)) return t;
  return null;
}

/** Whether any two adjacent runs among the next 200 are closer than `gap` ms. A cron is a cross product of its fields, so its shortest gap shows up that soon. */
export function runsCloserThan(cron: Cron, timeZone: string, after: number, gap: number): boolean {
  let previous: number | undefined;
  let seen = 0;
  for (const t of occurrences(cron, timeZone, after, Number.POSITIVE_INFINITY)) {
    if (previous !== undefined && t - previous < gap) return true;
    previous = t;
    if (++seen === 200) break;
  }
  return false;
}

/** "2026-11-03 02:00 America/New_York" */
export function formatLocal(instant: number, timeZone: string): string {
  const iso = new Date(wallClock(instant, timeZone)).toISOString();
  return `${iso.slice(0, 10)} ${iso.slice(11, 16)} ${timeZone}`;
}

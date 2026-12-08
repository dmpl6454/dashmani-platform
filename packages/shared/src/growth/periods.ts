/**
 * Account Growth — the date maths behind the Meta board's period selector, and the one
 * validator the API's range mode and the portal's custom picker both use.
 *
 * Pure: no React, no DB, no clock reads. Every function that needs "now" takes it as an
 * argument so tests can pin it (the suite lives in apps/api/tests/growth-periods.test.ts,
 * the repo's only test runner). Import by path — "@dashmani/shared/src/growth/periods" —
 * never through the @dashmani/shared barrel (scripts/ci/guards.sh enforces that for the
 * growth page).
 *
 * ⚠️ ALL DAYS ARE "YYYY-MM-DD" KEYS AND ALL ARITHMETIC IS UTC-ON-THE-KEY. A day key is a
 * calendar date, not an instant; doing the arithmetic in local time is how a range picked
 * in Asia/Kolkata ends up a day short (local midnight is the previous UTC day).
 *
 * ⚠️ "TODAY" IS THE IST CALENDAR DAY. The people reading this board are in India; the old
 * code took today from the UTC clock, so from 00:00 to 05:30 IST "This month" on the 1st
 * still meant last month. Every range ends on the last COMPLETED day (IST yesterday): the
 * stored daily history only holds closed days, and the API still clamps a range's end to
 * the last day Meta has actually closed and says so.
 */

const DAY_MS = 86_400_000;
const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

/** Longest span the API's range mode accepts (two years, inclusive). */
export const MAX_RANGE_DAYS = 731;

/** Oldest calendar year the selector offers as a one-click preset. */
export const FIRST_PRESET_YEAR = 2024;

export interface DayRange {
  start: string;
  end: string;
  label: string;
}

/** The IST calendar day of an instant, as a day key. */
export function istDay(now: Date): string {
  return new Date(now.getTime() + IST_OFFSET_MS).toISOString().slice(0, 10);
}

/** Shift a day key by whole days. */
export function addDays(day: string, n: number): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
}

/** Inclusive day count of [start, end]. */
export function daysInRange(start: string, end: string): number {
  return Math.round((Date.parse(`${end}T00:00:00Z`) - Date.parse(`${start}T00:00:00Z`)) / DAY_MS) + 1;
}

/**
 * True only for a real calendar date in YYYY-MM-DD form. ⚠️ The round trip is the point:
 * Date.parse("2026-02-31") SUCCEEDS and rolls over to 3 March, so a regex plus a NaN check
 * let an impossible date through and the API summed the wrong days under the asked label.
 */
export function isIsoDay(s: unknown): s is string {
  if (typeof s !== "string" || !ISO_DAY.test(s)) return false;
  const t = Date.parse(`${s}T00:00:00Z`);
  return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === s;
}

/** The last completed IST day — the latest day any range may end on. */
export function lastCompletedDay(now: Date): string {
  return addDays(istDay(now), -1);
}

const fmt = (day: string, opts: Intl.DateTimeFormatOptions) =>
  new Date(`${day}T00:00:00Z`).toLocaleDateString("en-GB", { ...opts, timeZone: "UTC" });

/**
 * "1 Nov – 31 Jan 2026" style label. The year is printed whenever it is not obvious: when
 * the range crosses a year, or ends in a year other than the current one — "1 Nov – 31 Jan"
 * alone could be any of three winters.
 */
export function rangeLabel(start: string, end: string, now: Date): string {
  const thisYear = istDay(now).slice(0, 4);
  const sameYear = start.slice(0, 4) === end.slice(0, 4);
  const showYear = !sameYear || end.slice(0, 4) !== thisYear;
  const a = fmt(start, sameYear ? { day: "numeric", month: "short" } : { day: "numeric", month: "short", year: "numeric" });
  const b = fmt(end, showYear ? { day: "numeric", month: "short", year: "numeric" } : { day: "numeric", month: "short" });
  return start === end ? b : `${a} – ${b}`;
}

/**
 * A calendar month as an inclusive range, capped at the last completed day. Null for a
 * malformed key or a month with no completed day yet ("this month" on the 1st).
 */
export function monthRange(ym: string, now: Date): DayRange | null {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(ym)) return null;
  const [y, m] = ym.split("-").map(Number);
  const start = `${ym}-01`;
  const lastDay = new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
  const cap = lastCompletedDay(now);
  if (start > cap) return null;
  const end = lastDay < cap ? lastDay : cap;
  return { start, end, label: fmt(start, { month: "short", year: "numeric" }) + (end < lastDay ? " (to date)" : "") };
}

/** "This month" / "Last month" as month keys, in the IST calendar. */
export function currentAndPreviousMonth(now: Date): { thisMonth: string; lastMonth: string } {
  const [y, m] = istDay(now).split("-").map(Number);
  const prev = new Date(Date.UTC(y, m - 2, 1)).toISOString().slice(0, 7);
  return { thisMonth: `${y}-${String(m).padStart(2, "0")}`, lastMonth: prev };
}

/**
 * A calendar year, 1 Jan – 31 Dec, capped at the last completed day for the current year
 * (labelled "(to date)"). Null for a year that has no completed day yet.
 */
export function yearRange(year: number, now: Date): DayRange | null {
  if (!Number.isInteger(year) || year < 1970 || year > 9999) return null;
  const start = `${year}-01-01`;
  const lastDay = `${year}-12-31`;
  const cap = lastCompletedDay(now);
  if (start > cap) return null;
  const end = lastDay < cap ? lastDay : cap;
  return { start, end, label: `${year}${end < lastDay ? " (to date)" : ""}` };
}

/**
 * "Last year": the rolling twelve months ending on the last completed day — e.g. on
 * 8 Dec 2026, 8 Dec 2025 – 7 Dec 2026 (365 days; 366 when the span holds a 29 Feb).
 * The start is the day after the same calendar date a year earlier, with 29 Feb falling
 * back to 28 Feb, so the span is never longer than a year.
 */
export function lastTwelveMonths(now: Date): DayRange {
  const end = lastCompletedDay(now);
  const [y, m, d] = end.split("-").map(Number);
  const daysInPrevYearMonth = new Date(Date.UTC(y - 1, m, 0)).getUTCDate();
  const yearAgo = `${y - 1}-${String(m).padStart(2, "0")}-${String(Math.min(d, daysInPrevYearMonth)).padStart(2, "0")}`;
  const start = addDays(yearAgo, 1);
  return { start, end, label: rangeLabel(start, end, now) };
}

/** Calendar years offered as presets: the current IST year down to FIRST_PRESET_YEAR. */
export function presetYears(now: Date): number[] {
  const out: number[] = [];
  for (let y = Number(istDay(now).slice(0, 4)); y >= FIRST_PRESET_YEAR; y--) out.push(y);
  return out;
}

export type RangeCheck =
  | { ok: true; start: string; end: string; days: number }
  | { ok: false; reason: "missing" | "invalid" | "inverted" | "future" | "too_long"; message: string };

/**
 * The one check both sides run on a custom range. `latest` is the newest end the caller
 * accepts: the portal passes the last completed IST day, the API passes the UTC "today"
 * (the API then clamps to the last day Meta has closed, and discloses it).
 */
export function checkRange(start: unknown, end: unknown, latest: string): RangeCheck {
  if (!start || !end) return { ok: false, reason: "missing", message: "Pick both a start and an end date." };
  if (!isIsoDay(start) || !isIsoDay(end)) return { ok: false, reason: "invalid", message: "That is not a real calendar date." };
  if (start > end) return { ok: false, reason: "inverted", message: "The start date is after the end date." };
  if (end > latest) {
    return { ok: false, reason: "future", message: `The end date can be ${fmt(latest, { day: "numeric", month: "short", year: "numeric" })} at the latest — only completed days have figures.` };
  }
  const days = daysInRange(start, end);
  if (days > MAX_RANGE_DAYS) return { ok: false, reason: "too_long", message: `A range can be at most ${MAX_RANGE_DAYS} days (two years).` };
  return { ok: true, start, end, days };
}

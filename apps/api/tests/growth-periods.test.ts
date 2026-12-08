/**
 * growth-periods.test.ts — Account Growth's period selector and the API range it drives.
 *
 *   packages/shared/src/growth/periods.ts — the pure date maths behind the Meta board's
 *   period pills ("Last year", 2026, 2025, 2024, months) and the ONE range check both the
 *   portal's custom picker and GET /admin/meta/channels run. Pure, so it lives in
 *   @dashmani/shared and is tested here (the repo's only test runner).
 *
 * The invariants these lock (owner request 2026-12-08: "give insight option last year,
 * 2026, 2025, 2024 … and fix custom date selection"):
 *  - "today" is the IST calendar day; every preset ends on the last COMPLETED IST day;
 *  - the current year/month is "(to date)", a year with no completed day yet is null;
 *  - "Last year" is the rolling twelve months, never longer than a year (29 Feb included);
 *  - an impossible date (31 Feb) is refused — it used to roll over to March on the API;
 *  - the API serves a whole calendar year, and says where history starts when a year
 *    (2024, say) has none, instead of a table of dashes.
 */
import { describe, it, expect, beforeEach } from "vitest";
import request from "supertest";
import app from "../src/app";
import { prisma } from "@dashmani/db";
import { createTestRole, createTestUser, generateToken } from "./helpers";
import { invalidateRangeCache } from "../src/services/meta-oauth/meta-range.service";
import {
  addDays, checkRange, currentAndPreviousMonth, daysInRange, isIsoDay, istDay, lastCompletedDay,
  lastTwelveMonths, monthRange, presetYears, rangeLabel, yearRange, MAX_RANGE_DAYS,
} from "@dashmani/shared/src/growth/periods";
import "./setup";

/** An instant from an IST wall-clock time — the way the reader experiences "now". */
const ist = (isoLocal: string) => new Date(`${isoLocal}+05:30`);

describe("growth periods (pure)", () => {
  const NOW = ist("2026-12-08T14:00:00"); // the day this was built

  it("takes today from the IST calendar, not UTC", () => {
    // 01:00 IST on 1 Dec is still 30 Nov in UTC — the old code called that "November".
    const early = ist("2026-12-01T01:00:00");
    expect(early.toISOString().slice(0, 10)).toBe("2026-11-30");
    expect(istDay(early)).toBe("2026-12-01");
    expect(lastCompletedDay(early)).toBe("2026-11-30");
    expect(currentAndPreviousMonth(early)).toEqual({ thisMonth: "2026-12", lastMonth: "2026-11" });
    // ...and "this month" on the 1st has no completed day yet.
    expect(monthRange("2026-12", early)).toBeNull();
    // January's previous month is last year's December.
    expect(currentAndPreviousMonth(ist("2027-01-15T12:00:00")).lastMonth).toBe("2026-12");
  });

  it("calendar years: whole past years, the current one to date, a future one null", () => {
    expect(yearRange(2025, NOW)).toEqual({ start: "2025-01-01", end: "2025-12-31", label: "2025" });
    expect(yearRange(2024, NOW)).toEqual({ start: "2024-01-01", end: "2024-12-31", label: "2024" });
    expect(daysInRange("2024-01-01", "2024-12-31")).toBe(366); // leap year, still accepted
    expect(yearRange(2026, NOW)).toEqual({ start: "2026-01-01", end: "2026-12-07", label: "2026 (to date)" });
    expect(yearRange(2027, NOW)).toBeNull();
    // 1 Jan: the new year has no completed day; the old one is now whole.
    const newYear = ist("2027-01-01T09:00:00");
    expect(yearRange(2027, newYear)).toBeNull();
    expect(yearRange(2026, newYear)).toEqual({ start: "2026-01-01", end: "2026-12-31", label: "2026" });
  });

  it("offers the current year down to 2024", () => {
    expect(presetYears(NOW)).toEqual([2026, 2025, 2024]);
    expect(presetYears(ist("2027-03-01T10:00:00"))).toEqual([2027, 2026, 2025, 2024]);
  });

  it("'Last year' is the rolling twelve months ending on the last completed day", () => {
    const r = lastTwelveMonths(NOW);
    expect(r.start).toBe("2025-12-08");
    expect(r.end).toBe("2026-12-07");
    expect(daysInRange(r.start, r.end)).toBe(365);
    expect(r.label).toBe("8 Dec 2025 – 7 Dec 2026");
    // 29 Feb: never longer than a year (366 days only because the span holds a 29 Feb).
    const leap = lastTwelveMonths(ist("2028-03-01T10:00:00")); // ends 29 Feb 2028
    expect(leap).toMatchObject({ start: "2027-03-01", end: "2028-02-29" });
    expect(daysInRange(leap.start, leap.end)).toBe(366);
    // Every preset stays inside what /admin/overview's trend line will chart (366).
    for (const d of ["2026-01-01", "2028-02-29", "2028-12-31", "2029-03-01"]) {
      const x = lastTwelveMonths(ist(`${d}T12:00:00`));
      expect(daysInRange(x.start, x.end)).toBeLessThanOrEqual(366);
    }
  });

  it("months cap at the last completed day and label it", () => {
    expect(monthRange("2026-11", NOW)).toEqual({ start: "2026-11-01", end: "2026-11-30", label: "Nov 2026" });
    expect(monthRange("2026-12", NOW)).toEqual({ start: "2026-12-01", end: "2026-12-07", label: "Dec 2026 (to date)" });
    expect(monthRange("2026-13", NOW)).toBeNull();
    expect(monthRange("2027-01", NOW)).toBeNull();
  });

  it("labels print the year whenever it is not obvious", () => {
    expect(rangeLabel("2026-11-01", "2026-11-30", NOW)).toBe("1 Nov – 30 Nov");
    expect(rangeLabel("2025-11-01", "2026-01-31", NOW)).toBe("1 Nov 2025 – 31 Jan 2026");
    expect(rangeLabel("2025-03-01", "2025-03-31", NOW)).toBe("1 Mar – 31 Mar 2025");
    expect(rangeLabel("2026-12-07", "2026-12-07", NOW)).toBe("7 Dec");
  });

  it("refuses impossible dates by round trip, not by regex", () => {
    expect(isIsoDay("2026-02-28")).toBe(true);
    expect(isIsoDay("2028-02-29")).toBe(true);
    expect(isIsoDay("2026-02-29")).toBe(false);
    expect(isIsoDay("2026-02-31")).toBe(false); // Date.parse rolls this over to 3 March
    expect(isIsoDay("2026-4-01")).toBe(false);
    expect(isIsoDay("")).toBe(false);
    expect(isIsoDay(undefined)).toBe(false);
    expect(addDays("2026-02-28", 1)).toBe("2026-03-01");
  });

  it("checkRange: one answer, with a reason, for every way a custom range goes wrong", () => {
    const latest = "2026-12-07";
    expect(checkRange("2025-11-01", "2026-01-31", latest)).toEqual({ ok: true, start: "2025-11-01", end: "2026-01-31", days: 92 });
    expect(checkRange("2026-12-07", "2026-12-07", latest)).toMatchObject({ ok: true, days: 1 });
    expect(checkRange("", "2026-01-31", latest)).toMatchObject({ ok: false, reason: "missing" });
    expect(checkRange("2026-02-31", "2026-03-05", latest)).toMatchObject({ ok: false, reason: "invalid" });
    // A half-typed year in a native date input arrives as a REAL date: 0002-11-01.
    expect(checkRange("0002-11-01", "2026-01-31", latest)).toMatchObject({ ok: false, reason: "too_long" });
    expect(checkRange("2026-01-31", "2025-11-01", latest)).toMatchObject({ ok: false, reason: "inverted" });
    expect(checkRange("2026-12-01", "2026-12-08", latest)).toMatchObject({ ok: false, reason: "future" });
    const two = addDays(latest, -(MAX_RANGE_DAYS - 1));
    expect(checkRange(two, latest, latest)).toMatchObject({ ok: true, days: MAX_RANGE_DAYS });
    expect(checkRange(addDays(two, -1), latest, latest)).toMatchObject({ ok: false, reason: "too_long" });
  });
});

describe("GET /admin/meta/channels — calendar years and the empty-year state", () => {
  let adminToken: string;
  let fbId: string;
  const D = (iso: string) => new Date(`${iso}T00:00:00Z`);

  beforeEach(async () => {
    invalidateRangeCache();
    await createTestRole("Admin", [
      { resource: "reports", action: "manage", scope: "global" },
      { resource: "reports", action: "view", scope: "global" },
    ]);
    const admin = await createTestUser({ roleNames: ["Admin"] });
    adminToken = generateToken(admin.id, admin.email, ["Admin"]);
    const conn = await prisma.metaConnection.create({
      data: { metaUserId: "mu-years", connectedById: admin.id, status: "ACTIVE" },
    });
    const fb = await prisma.metaAsset.create({
      data: { connectionId: conn.id, kind: "FACEBOOK_PAGE", metaId: "pg-years", name: "Years Page", selected: true, followerCount: 10 },
    });
    fbId = fb.id;
    // History from 1 Mar 2025 to 31 Dec 2025: every day 10 views. Nothing in 2024.
    const rows = [];
    for (let d = "2025-03-01"; d <= "2025-12-31"; d = addDays(d, 1)) {
      rows.push({ assetId: fb.id, date: D(d), views: 10n, engagements: 1 });
    }
    await prisma.metaAssetDaily.createMany({ data: rows });
  });

  const get = (qs: string) =>
    request(app).get(`/v1/admin/meta/channels?${qs}`).set("Authorization", `Bearer ${adminToken}`);

  it("serves a whole calendar year as one exact sum, with its coverage", async () => {
    const res = await get("start=2025-01-01&end=2025-12-31");
    expect(res.status).toBe(200);
    const d = res.body.data;
    expect(d.window).toBe("custom");
    expect(d.range).toMatchObject({ start: "2025-01-01", end: "2025-12-31", days: 365, clampedTo: null });
    const fb = d.items.find((i: { id: string }) => i.id === fbId);
    expect(fb.coveredDays).toBe(306); // 1 Mar – 31 Dec
    expect(fb.rangeDays).toBe(365);
    expect(fb.views28d).toBe(3060);
    expect(d.history).toEqual({ firstDay: "2025-03-01", lastDay: "2025-12-31" });
  });

  it("a year with no stored history answers 200 with zero coverage and says where history starts", async () => {
    const res = await get("start=2024-01-01&end=2024-12-31"); // leap year: 366 days
    expect(res.status).toBe(200);
    const d = res.body.data;
    expect(d.range.days).toBe(366);
    expect(d.items.every((i: { coveredDays: number }) => i.coveredDays === 0)).toBe(true);
    expect(d.totals.views).toBeNull(); // a dash, never a fabricated 0
    expect(d.dataThroughDay).toBeNull();
    expect(d.history).toEqual({ firstDay: "2025-03-01", lastDay: "2025-12-31" });
  });

  it("refuses an impossible date instead of rolling it into March", async () => {
    const res = await get("start=2025-02-31&end=2025-03-05");
    expect(res.status).toBe(400);
    expect(res.body.error).toMatchObject({ code: "BAD_RANGE", reason: "invalid" });
  });

  it("accepts up to two years and refuses one day more", async () => {
    const end = "2025-12-31";
    const ok = await get(`start=${addDays(end, -(MAX_RANGE_DAYS - 1))}&end=${end}`);
    expect(ok.status).toBe(200);
    expect(ok.body.data.range.days).toBe(MAX_RANGE_DAYS);
    const tooLong = await get(`start=${addDays(end, -MAX_RANGE_DAYS)}&end=${end}`);
    expect(tooLong.status).toBe(400);
    expect(tooLong.body.error.reason).toBe("too_long");
  });
});

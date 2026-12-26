// The HR daily-report form shows a scheduled post's time in an <input type="datetime-local">.
// The input reads and writes DEVICE-local time. The form used to fill it with
// toISOString().slice(0, 16) (UTC), so in India every load-then-save moved the time 5 h 30 min
// earlier. datetimeLocalValue() must round-trip.
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { datetimeLocalValue } from "@dashmani/shared/src/utils/date";

// The whole suite shares one process: put the timezone back, or later files run in IST.
const previousTz = process.env.TZ;
beforeAll(() => { process.env.TZ = "Asia/Kolkata"; });
afterAll(() => { if (previousTz === undefined) delete process.env.TZ; else process.env.TZ = previousTz; });

describe("datetimeLocalValue", () => {
  it("shows a stored instant in local time (IST here), not UTC", () => {
    // 2026-12-27 18:30 IST
    expect(datetimeLocalValue("2026-12-27T13:00:00.000Z")).toBe("2026-12-27T18:30");
  });

  it("round-trips through the input: load, then save, keeps the same instant", () => {
    const stored = "2026-12-27T13:00:00.000Z";
    let value = stored;
    for (let i = 0; i < 3; i++) {
      const shown = datetimeLocalValue(value); // what the form puts in the input
      value = new Date(shown).toISOString(); // what the form sends on save
    }
    expect(value).toBe(stored);
  });

  it("crosses midnight correctly (late evening UTC is the next day in IST)", () => {
    expect(datetimeLocalValue("2026-12-27T20:00:00.000Z")).toBe("2026-12-28T01:30");
  });

  it("accepts a Date and returns '' for nothing or rubbish", () => {
    expect(datetimeLocalValue(new Date("2026-01-05T04:05:00.000Z"))).toBe("2026-01-05T09:35");
    expect(datetimeLocalValue(null)).toBe("");
    expect(datetimeLocalValue(undefined)).toBe("");
    expect(datetimeLocalValue("not a date")).toBe("");
  });
});

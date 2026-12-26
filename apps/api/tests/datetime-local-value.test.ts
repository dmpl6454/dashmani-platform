// The HR daily-report form shows a scheduled post's time in an <input type="datetime-local">.
// The input reads and writes DEVICE-local time. The form used to fill it with
// toISOString().slice(0, 16) (UTC), so in India every load-then-save moved the time 5 h 30 min
// earlier. datetimeLocalValue() must give the device's wall-clock time and round-trip.
//
// These tests hold in ANY timezone: they build their dates from local parts instead of
// changing process.env.TZ (Node does not reliably pick up a TZ change made after start, and the
// first version of this file passed only on a machine already set to India time). On a machine
// in India they fail against the old UTC slice; on a UTC machine (CI) the old code and the new
// agree, so the round-trip test is what guards the bug there.
import { describe, it, expect } from "vitest";
import { datetimeLocalValue } from "@dashmani/shared/src/utils/date";

describe("datetimeLocalValue", () => {
  it("shows the device's wall-clock time", () => {
    expect(datetimeLocalValue(new Date(2026, 11, 27, 18, 30))).toBe("2026-12-27T18:30");
    expect(datetimeLocalValue(new Date(2026, 11, 28, 1, 30))).toBe("2026-12-28T01:30");
    expect(datetimeLocalValue(new Date(2026, 0, 5, 9, 5).toISOString())).toBe("2026-01-05T09:05");
  });

  it("round-trips through the input: load, then save, keeps the same instant", () => {
    for (const stored of ["2026-12-27T13:00:00.000Z", "2026-12-27T20:00:00.000Z", "2026-06-30T18:45:00.000Z"]) {
      let value = stored;
      for (let i = 0; i < 3; i++) {
        const shown = datetimeLocalValue(value); // what the form puts in the input
        value = new Date(shown).toISOString(); // what the form sends on save
      }
      expect(value).toBe(stored);
    }
  });

  it("returns '' for nothing or rubbish", () => {
    expect(datetimeLocalValue(null)).toBe("");
    expect(datetimeLocalValue(undefined)).toBe("");
    expect(datetimeLocalValue("not a date")).toBe("");
  });
});

import { describe, expect, it } from "vitest";
import {
  buildSlotKey,
  calculateBackoffSeconds,
  getDueBuckets,
  getLocalParts,
  getPollIntervalSeconds,
  isQuietHour,
  shouldRunRetentionCleanup,
} from "../src/scheduler.js";

// Helper: convert IST wall clock (UTC+05:30) to Unix seconds
function istToUnix(dateStr: string): number {
  return Math.floor(Date.parse(`${dateStr}+05:30`) / 1000);
}

describe("scheduler (Asia/Kolkata +05:30)", () => {
  it("aligns :30 UTC ticks to localMinute === 0 in IST", () => {
    const atTopOfHour = istToUnix("2026-12-27T08:00:00"); // 02:30 UTC
    const parts = getLocalParts(atTopOfHour, "Asia/Kolkata");
    expect(parts.hour).toBe(8);
    expect(parts.minute).toBe(0);
    expect(parts.offsetStr).toBe("+05:30");

    const atQuarterPast = istToUnix("2026-12-27T08:15:00");
    expect(
      getDueBuckets(atQuarterPast, {
        timezone: "Asia/Kolkata",
        offsetHours: 8,
        quietHoursStart: 0,
        quietHoursEnd: 6,
      }),
    ).toEqual([]);
  });

  it("fires expected 4/6/8/12h buckets with DIGEST_OFFSET_HOURS=8 and quiet hours 0-6", () => {
    const opts = {
      timezone: "Asia/Kolkata",
      offsetHours: 8,
      quietHoursStart: 0,
      quietHoursEnd: 6,
    };

    expect(getDueBuckets(istToUnix("2026-12-27T00:00:00"), opts)).toEqual([]); // quiet
    expect(getDueBuckets(istToUnix("2026-12-27T04:00:00"), opts)).toEqual([]); // quiet
    expect(getDueBuckets(istToUnix("2026-12-27T08:00:00"), opts)).toEqual([4, 6, 8, 12]);
    expect(getDueBuckets(istToUnix("2026-12-27T12:00:00"), opts)).toEqual([4]);
    expect(getDueBuckets(istToUnix("2026-12-27T14:00:00"), opts)).toEqual([6]);
    expect(getDueBuckets(istToUnix("2026-12-27T16:00:00"), opts)).toEqual([4, 8]);
    expect(getDueBuckets(istToUnix("2026-12-27T20:00:00"), opts)).toEqual([4, 6, 12]);
    expect(getDueBuckets(istToUnix("2026-12-27T09:00:00"), opts)).toEqual([]);
  });

  it("handles wrap-around quiet hours and disabled quiet hours", () => {
    expect(isQuietHour(23, 22, 6)).toBe(true);
    expect(isQuietHour(2, 22, 6)).toBe(true);
    expect(isQuietHour(10, 22, 6)).toBe(false);
    expect(isQuietHour(3, 0, 0)).toBe(false);
  });

  it("builds deterministic IST slot keys", () => {
    const key = buildSlotKey(6, istToUnix("2026-12-27T14:00:00"), "Asia/Kolkata");
    expect(key).toBe("6h:2026-12-27T14:00+05:30");
  });

  it("triggers retention cleanup only at 03:00 IST", () => {
    expect(shouldRunRetentionCleanup(istToUnix("2026-12-27T03:00:00"), "Asia/Kolkata")).toBe(true);
    expect(shouldRunRetentionCleanup(istToUnix("2026-12-27T03:15:00"), "Asia/Kolkata")).toBe(false);
    expect(shouldRunRetentionCleanup(istToUnix("2026-12-27T04:00:00"), "Asia/Kolkata")).toBe(false);
  });

  it("maps poll intervals and exponential backoff capped at 48h", () => {
    expect(getPollIntervalSeconds(4)).toBe(3 * 3600);
    expect(getPollIntervalSeconds(6)).toBe(4 * 3600);
    expect(getPollIntervalSeconds(8)).toBe(6 * 3600);
    expect(getPollIntervalSeconds(12)).toBe(6 * 3600);

    expect(calculateBackoffSeconds(1)).toBe(3600);
    expect(calculateBackoffSeconds(2)).toBe(7200);
    expect(calculateBackoffSeconds(10)).toBe(48 * 3600);
    expect(calculateBackoffSeconds(1, "10800")).toBe(10800);

    const fixedNow = istToUnix("2026-12-27T12:00:00");
    const retryDate = new Date((fixedNow + 7200) * 1000).toUTCString();
    expect(calculateBackoffSeconds(1, retryDate, fixedNow)).toBe(7200);

    const normalSlot = buildSlotKey(6, fixedNow, "Asia/Kolkata", false);
    const forcedSlot = buildSlotKey(6, fixedNow + 900, "Asia/Kolkata", true);
    expect(forcedSlot).not.toBe(normalSlot);
    expect(forcedSlot).toContain(":force-");
  });
});

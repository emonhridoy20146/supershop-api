import { describe, expect, it } from "vitest";
import {
  baseDaily,
  combinedUplift,
  dayForecast,
  isqrt,
  promotionLift,
  variabilityBp,
  weekdayIndexes,
} from "./forecast-model";

const day = (qtyMilli: number, excluded = false) => ({ qtyMilli, excluded });

describe("forecast model (BIZ-03, D-175)", () => {
  it("averages clean days, leaves out event days and caps spikes at three medians", () => {
    expect(baseDaily([])).toBe(0);
    const days = [...Array.from({ length: 10 }, () => day(1000)), day(50_000), day(9000, true)];
    // 10 × 1000 + the spike capped at 3000, over the 11 clean days.
    expect(baseDaily(days)).toBe(1182);
    // Too few clean days: every day counts.
    expect(baseDaily([day(1000), day(3000, true)])).toBe(2000);
    // BIZ-12: a stricter spike factor caps the bulk day at two medians.
    expect(baseDaily(days, 2)).toBe(1091);
  });

  it("measures the weekday pattern against the average day", () => {
    const totals = Array.from({ length: 14 }, (_, index) => ({
      weekday: index % 7,
      qtyMilli: index % 7 === 5 ? 4000 : 1000,
    }));
    const indexes = weekdayIndexes(totals);
    // Average day = (6 × 1000 + 4000) ÷ 7; Friday = 4000 ÷ that = 2.8.
    expect(indexes[5]).toBe(28_000);
    expect(indexes[0]).toBe(7000);
    expect(weekdayIndexes([])).toEqual([10_000, 10_000, 10_000, 10_000, 10_000, 10_000, 10_000]);
  });

  it("learns a promotion lift with enough days, else takes the default", () => {
    expect(promotionLift([1500, 1500, 1500], 1000, 3000)).toBe(5000);
    expect(promotionLift([1500], 1000, 3000)).toBe(3000);
    expect(promotionLift([500, 500, 500], 1000, 3000)).toBe(0);
  });

  it("multiplies events and builds the day", () => {
    expect(combinedUplift([3000, 1000])).toBe(4300);
    expect(combinedUplift([])).toBe(0);
    expect(
      dayForecast({
        baseDailyMilli: 1000,
        weekdayIndexBp: 12_000,
        eventUpliftBp: 5000,
        promotionUpliftBp: 0,
      }),
    ).toBe(1800);
    expect(
      dayForecast({
        baseDailyMilli: 1000,
        weekdayIndexBp: 10_000,
        eventUpliftBp: -9000,
        promotionUpliftBp: 0,
      }),
    ).toBe(100);
  });

  it("measures weekly variability exactly", () => {
    expect(isqrt(0n)).toBe(0n);
    expect(isqrt(99n)).toBe(9n);
    expect(isqrt(100n)).toBe(10n);
    expect(variabilityBp([1000, 1000, 1000])).toBe(0);
    // Mean 1000, deviation 1000.
    expect(variabilityBp([0, 2000])).toBe(10_000);
    expect(variabilityBp([0, 0])).toBeNull();
  });
});

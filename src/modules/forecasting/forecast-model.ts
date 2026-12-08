/**
 * BIZ-03 demand forecast (D-175), model `weekday-ma-1`: integer arithmetic only.
 *
 * base   = average day over the history, leaving out event, build-up, wind-down and promotion
 *          days (they have their own lift) and capping one-off spikes at `spikeFactor` (3 by
 *          default, BIZ-12) times the median selling day;
 * weekday = the branch's sales on that weekday against its average day;
 * forecast(day) = base × weekday × (1 + events) × (1 + promotion), half up.
 */
import { divRoundHalfUp } from "@supershop/shared";

export const BP = 10_000;
const BP_BIG = 10_000n;
const ZERO = 0n;
const TWO = 2n;
/** A day above this many times the median selling day is a spike and counts as this much. */
export const DEFAULT_SPIKE_FACTOR = 3;
/** With fewer clean days than this, every day counts. */
const MIN_CLEAN_DAYS = 7;
/** Spikes are only judged once a product has sold on this many days. */
const MIN_SELLING_DAYS = 3;
/** Promotion days a product needs before its own promotion lift is learnt. */
const MIN_PROMOTION_DAYS = 3;
const WEEKDAYS = 7;
const MIN_WEEKDAY_BP = 2000;
const MAX_WEEKDAY_BP = 30_000;
const MAX_PROMOTION_LIFT_BP = 50_000;

export interface HistoryDay {
  readonly qtyMilli: number;
  /** An event or promotion moved demand on the day. */
  readonly excluded: boolean;
}

const sum = (values: readonly bigint[]): bigint =>
  values.reduce((total, value) => total + value, ZERO);

/**
 * The average clean day (milli-units). A spike — a day above `spikeFactor` times the median of
 * the days it sold — counts as that many medians, so one bulk order does not inflate every day
 * after it (BIZ-12).
 */
export function baseDaily(
  days: readonly HistoryDay[],
  spikeFactor: number = DEFAULT_SPIKE_FACTOR,
): number {
  if (days.length === 0) return 0;
  const clean = days.filter((day) => !day.excluded);
  const used = clean.length >= MIN_CLEAN_DAYS ? clean : days;
  const quantities = used.map((day) => BigInt(Math.max(day.qtyMilli, 0)));
  const selling = quantities.filter((qty) => qty > ZERO).sort((a, b) => (a < b ? -1 : 1));
  const median = selling[Math.floor((selling.length - 1) / 2)] ?? ZERO;
  const cap = selling.length >= MIN_SELLING_DAYS ? median * BigInt(spikeFactor) : null;
  const capped = quantities.map((qty) => (cap !== null && qty > cap ? cap : qty));
  return Number(divRoundHalfUp(sum(capped), BigInt(capped.length)));
}

/**
 * Weekday indexes (0 = Sunday … 6 = Saturday) in basis points from the branch's daily totals:
 * a weekday's average day over the average of all days, kept within 0.2×–3×.
 */
export function weekdayIndexes(
  totals: readonly { readonly weekday: number; readonly qtyMilli: number }[],
): number[] {
  const all = sum(totals.map((day) => BigInt(Math.max(day.qtyMilli, 0))));
  if (totals.length === 0 || all === ZERO) return Array.from({ length: WEEKDAYS }, () => BP);
  return Array.from({ length: WEEKDAYS }, (_, weekday) => {
    const days = totals.filter((day) => day.weekday === weekday);
    if (days.length === 0) return BP;
    const weekdayTotal = sum(days.map((day) => BigInt(Math.max(day.qtyMilli, 0))));
    // (weekday total ÷ its days) ÷ (all ÷ all days), in basis points.
    const index = Number(
      divRoundHalfUp(weekdayTotal * BigInt(totals.length) * BP_BIG, all * BigInt(days.length)),
    );
    return Math.min(Math.max(index, MIN_WEEKDAY_BP), MAX_WEEKDAY_BP);
  });
}

/**
 * The extra demand on a promotion day (basis points over 1): learnt from the product's own
 * promotion days when it has enough, else the configured default.
 */
export function promotionLift(
  promotionDays: readonly number[],
  base: number,
  defaultBp: number,
): number {
  if (promotionDays.length < MIN_PROMOTION_DAYS || base <= 0) return defaultBp;
  const average = divRoundHalfUp(
    sum(promotionDays.map((qty) => BigInt(Math.max(qty, 0)))),
    BigInt(promotionDays.length),
  );
  const lift = Number(divRoundHalfUp(average * BP_BIG, BigInt(base))) - BP;
  return Math.min(Math.max(lift, 0), MAX_PROMOTION_LIFT_BP);
}

/** Several events on one day multiply: +30 % and +10 % make +43 %. */
export function combinedUplift(upliftsBp: readonly number[]): number {
  const factor = upliftsBp.reduce(
    (total, uplift) => divRoundHalfUp(total * (BP_BIG + BigInt(uplift)), BP_BIG),
    BP_BIG,
  );
  return Number(factor - BP_BIG);
}

export function dayForecast(input: {
  readonly baseDailyMilli: number;
  readonly weekdayIndexBp: number;
  readonly eventUpliftBp: number;
  readonly promotionUpliftBp: number;
}): number {
  const numerator =
    BigInt(input.baseDailyMilli) *
    BigInt(input.weekdayIndexBp) *
    (BP_BIG + BigInt(input.eventUpliftBp)) *
    (BP_BIG + BigInt(input.promotionUpliftBp));
  const qty = divRoundHalfUp(numerator, BP_BIG * BP_BIG * BP_BIG);
  return qty > ZERO ? Number(qty) : 0;
}

/** Integer square root (floor) of a non-negative bigint. */
export function isqrt(value: bigint): bigint {
  if (value < TWO) return value;
  return newton(value, value);
}

/** Newton's step from above: stops when the next guess no longer falls. */
function newton(value: bigint, root: bigint): bigint {
  const next = (root + value / root) / TWO;
  return next < root ? newton(value, next) : root;
}

/** BIZ-04: weekly demand variability (population standard deviation ÷ mean), basis points. */
export function variabilityBp(weeklyQtyMilli: readonly number[]): number | null {
  if (weeklyQtyMilli.length === 0) return null;
  const weeks = BigInt(weeklyQtyMilli.length);
  const values = weeklyQtyMilli.map((qty) => BigInt(Math.max(qty, 0)));
  const total = sum(values);
  if (total === ZERO) return null;
  // Variance × weeks² = weeks × Σq² − (Σq)²: exact in integers.
  const scaledVariance = weeks * sum(values.map((qty) => qty * qty)) - total * total;
  const scaledDeviation = isqrt(scaledVariance);
  // cv = (√scaledVariance ÷ weeks) ÷ (total ÷ weeks) = √scaledVariance ÷ total.
  return Number(divRoundHalfUp(scaledDeviation * BP_BIG, total));
}

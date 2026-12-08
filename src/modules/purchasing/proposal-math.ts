/**
 * PUR-14 (D-193): how an order proposal line's quantity and exceptions are worked out from a
 * reorder suggestion. Integer arithmetic only.
 *
 * - Feedback: waste per unit sold plus a cut per near-expiry markdown, capped, lowers the order.
 * - Shelf-life cap: stock after the order may not exceed what sells within the sell-within share
 *   of the shelf life (daily rate × days); a reduced order is rounded down to whole packs.
 * - An item counted in whole pieces is ordered in whole pieces: the suggestion is rounded up, a
 *   reduced order down.
 */
import { lineAmount, milliQty, paisa, type OrderProposalException } from "@supershop/shared";

export interface ProposalSettings {
  readonly sellWithinBp: number;
  readonly wasteFeedback: boolean;
  readonly markdownFeedbackBp: number;
  readonly maxFeedbackBp: number;
  readonly highWasteBp: number;
  readonly largeOrderPaisa: number;
  readonly forecastGapBp: number;
}

export interface ProposalInput {
  readonly suggestedQtyMilli: number;
  readonly onHandMilli: number;
  readonly onOrderMilli: number;
  readonly dailySalesMilli: number;
  readonly dailySource: "forecast" | "history";
  readonly historyDailyMilli: number;
  readonly shelfLifeDays: number | null;
  readonly packFactorMilli: number | null;
  readonly minOrderMilli: number | null;
  /** Counted in whole pieces (the base unit takes no fractions). */
  readonly wholeUnits: boolean;
  readonly hasSupplier: boolean;
  readonly lastCostPaisa: number | null;
  readonly wasteBp: number;
  readonly markdowns: number;
}

export interface ProposalResult {
  readonly feedbackBp: number;
  readonly shelfLifeCapMilli: number | null;
  readonly proposedQtyMilli: number;
  readonly estimatedCostPaisa: number | null;
  readonly exceptions: OrderProposalException[];
}

/** 100 % in basis points. */
const BP = 10_000n;
/** One whole unit in milli-units. */
const ONE_UNIT = 1000;

function feedbackOf(input: ProposalInput, settings: ProposalSettings): number {
  if (!settings.wasteFeedback) return 0;
  return Math.min(
    input.wasteBp + input.markdowns * settings.markdownFeedbackBp,
    settings.maxFeedbackBp,
  );
}

function shelfLifeCap(input: ProposalInput, settings: ProposalSettings): number | null {
  if (input.shelfLifeDays === null || input.dailySalesMilli <= 0) return null;
  const sellDays = (BigInt(input.shelfLifeDays) * BigInt(settings.sellWithinBp)) / BP;
  const most = BigInt(input.dailySalesMilli) * sellDays;
  const room = most - BigInt(input.onHandMilli) - BigInt(input.onOrderMilli);
  return Number(room > 0n ? room : 0n);
}

/** |forecast − history| ÷ history in basis points; any forecast against no history is a gap. */
function forecastGap(input: ProposalInput, settings: ProposalSettings): boolean {
  if (input.dailySource !== "forecast") return false;
  if (input.historyDailyMilli <= 0) return input.dailySalesMilli > 0;
  const gap = BigInt(Math.abs(input.dailySalesMilli - input.historyDailyMilli)) * BP;
  return gap >= BigInt(settings.forecastGapBp) * BigInt(input.historyDailyMilli);
}

/** The step an order moves in: the pack, else a whole piece, else any milli-unit. */
function stepOf(input: ProposalInput): number {
  if ((input.packFactorMilli ?? 0) > 0) return input.packFactorMilli ?? 0;
  return input.wholeUnits ? ONE_UNIT : 0;
}

function roundUp(qty: number, step: number): number {
  return step > 0 && qty % step !== 0 ? qty + step - (qty % step) : qty;
}

export function proposeLine(input: ProposalInput, settings: ProposalSettings): ProposalResult {
  const feedbackBp = feedbackOf(input, settings);
  const step = stepOf(input);
  const suggested = roundUp(input.suggestedQtyMilli, step);
  const afterFeedback = Number((BigInt(suggested) * (BP - BigInt(feedbackBp))) / BP);
  const cap = shelfLifeCap(input, settings);
  const capped = cap !== null && afterFeedback > cap;
  const reduced = capped ? (cap ?? 0) : afterFeedback;
  const proposed = reduced < suggested && step > 0 ? reduced - (reduced % step) : reduced;
  const estimatedCostPaisa =
    input.lastCostPaisa === null
      ? null
      : lineAmount(paisa(input.lastCostPaisa), milliQty(proposed));
  const checks: [OrderProposalException, boolean][] = [
    ["out_of_stock", input.onHandMilli <= 0],
    ["no_supplier", !input.hasSupplier],
    ["no_cost", input.lastCostPaisa === null],
    ["no_sales_history", input.dailySalesMilli <= 0],
    ["shelf_life_capped", capped],
    ["high_waste", input.wasteBp > 0 && input.wasteBp >= settings.highWasteBp],
    ["marked_down", input.markdowns > 0],
    [
      "large_order",
      settings.largeOrderPaisa > 0 &&
        estimatedCostPaisa !== null &&
        estimatedCostPaisa >= settings.largeOrderPaisa,
    ],
    ["forecast_gap", forecastGap(input, settings)],
    [
      "below_minimum_order",
      input.minOrderMilli !== null && proposed > 0 && proposed < input.minOrderMilli,
    ],
  ];
  return {
    feedbackBp,
    shelfLifeCapMilli: cap,
    proposedQtyMilli: proposed,
    estimatedCostPaisa,
    exceptions: checks.filter(([, flagged]) => flagged).map(([exception]) => exception),
  };
}

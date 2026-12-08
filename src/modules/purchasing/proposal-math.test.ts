import { describe, expect, it } from "vitest";
import { proposeLine, type ProposalInput, type ProposalSettings } from "./proposal-math";

const settings: ProposalSettings = {
  sellWithinBp: 7000,
  wasteFeedback: true,
  markdownFeedbackBp: 1000,
  maxFeedbackBp: 5000,
  highWasteBp: 1000,
  largeOrderPaisa: 5_000_000,
  forecastGapBp: 5000,
};

const base: ProposalInput = {
  suggestedQtyMilli: 24_000,
  onHandMilli: 2000,
  onOrderMilli: 0,
  dailySalesMilli: 2000,
  dailySource: "history",
  historyDailyMilli: 2000,
  shelfLifeDays: null,
  packFactorMilli: 6000,
  minOrderMilli: null,
  wholeUnits: true,
  hasSupplier: true,
  lastCostPaisa: 5000,
  wasteBp: 0,
  markdowns: 0,
};

describe("order proposal line (PUR-14, D-193)", () => {
  it("keeps a clean suggestion as it is, with no exception", () => {
    expect(proposeLine(base, settings)).toEqual({
      feedbackBp: 0,
      shelfLifeCapMilli: null,
      proposedQtyMilli: 24_000,
      estimatedCostPaisa: 120_000,
      exceptions: [],
    });
  });

  it("orders less after waste and markdowns, in whole packs, up to the cap", () => {
    // 5 % waste + 2 markdowns × 10 % = 25 %: 24 → 18 units (3 packs of 6).
    const result = proposeLine({ ...base, wasteBp: 500, markdowns: 2 }, settings);
    expect(result).toMatchObject({ feedbackBp: 2500, proposedQtyMilli: 18_000 });
    expect(result.exceptions).toEqual(["marked_down"]);
    const heavy = proposeLine({ ...base, wasteBp: 4000, markdowns: 3 }, settings);
    expect(heavy.feedbackBp).toBe(5000);
    expect(heavy.exceptions).toEqual(["high_waste", "marked_down"]);
    const off = proposeLine({ ...base, wasteBp: 4000 }, { ...settings, wasteFeedback: false });
    expect(off).toMatchObject({ feedbackBp: 0, proposedQtyMilli: 24_000 });
  });

  it("orders whole pieces of a piece item", () => {
    const loose = { ...base, packFactorMilli: null, suggestedQtyMilli: 2663 };
    expect(proposeLine(loose, settings).proposedQtyMilli).toBe(3000);
    expect(proposeLine({ ...loose, wholeUnits: false }, settings).proposedQtyMilli).toBe(2663);
    // 10 % less of 3 = 2.7, down to 2 whole pieces.
    expect(proposeLine({ ...loose, markdowns: 1 }, settings).proposedQtyMilli).toBe(2000);
  });

  it("caps a short-life item at what sells within its shelf life", () => {
    // 5 days × 70 % = 3 days × 2 units = 6 units held at most; 2 on hand → 4 → 0 packs of 6.
    const milk = proposeLine(
      { ...base, shelfLifeDays: 5, packFactorMilli: null, wholeUnits: false },
      settings,
    );
    expect(milk).toMatchObject({ shelfLifeCapMilli: 4000, proposedQtyMilli: 4000 });
    expect(milk.exceptions).toEqual(["shelf_life_capped"]);
    const packed = proposeLine({ ...base, shelfLifeDays: 5 }, settings);
    expect(packed.proposedQtyMilli).toBe(0);
  });

  it("flags what needs the buyer", () => {
    const result = proposeLine(
      {
        ...base,
        onHandMilli: 0,
        hasSupplier: false,
        lastCostPaisa: null,
        dailySalesMilli: 0,
        dailySource: "forecast",
        historyDailyMilli: 0,
        minOrderMilli: 48_000,
      },
      settings,
    );
    expect(result.exceptions).toEqual([
      "out_of_stock",
      "no_supplier",
      "no_cost",
      "no_sales_history",
      "below_minimum_order",
    ]);
    const big = proposeLine({ ...base, lastCostPaisa: 300_000 }, settings);
    expect(big.exceptions).toEqual(["large_order"]);
    const gap = proposeLine({ ...base, dailySource: "forecast", dailySalesMilli: 3000 }, settings);
    expect(gap.exceptions).toEqual(["forecast_gap"]);
    const close = proposeLine(
      { ...base, dailySource: "forecast", dailySalesMilli: 2500 },
      settings,
    );
    expect(close.exceptions).toEqual([]);
  });
});

/**
 * The facts each document gives the approval rules (WFL-01, D-164): its amount and, where the rule
 * can ask for them, the stock variance of an adjustment and the thinnest margin of a purchase order.
 */
import { addPaisa, divRoundHalfUp, lineAmount, milliQty, paisa } from "@supershop/shared";
import { and, eq, inArray } from "drizzle-orm";
import type { DbOrTx } from "../../db/client";
import { variantCosts, variants } from "../../db/schema";

/** Basis points of `part / whole`, capped at ±100 %. */
function shareBp(part: bigint, whole: bigint): number {
  if (whole <= 0n) return part > 0n ? 10_000 : part < 0n ? -10_000 : 0;
  const bp = Number(divRoundHalfUp(part * 10_000n, whole));
  return Math.max(-10_000, Math.min(10_000, bp));
}

/** The lowest margin among the lines at today's selling price (a line below cost is negative). */
export async function purchaseOrderMarginBp(
  database: DbOrTx,
  lines: readonly { readonly variantId: string; readonly costPaisa: number }[],
): Promise<number | null> {
  if (lines.length === 0) return null;
  const prices = new Map(
    (
      await database
        .select({ id: variants.id, pricePaisa: variants.pricePaisa })
        .from(variants)
        .where(inArray(variants.id, [...new Set(lines.map((line) => line.variantId))]))
    ).map((row) => [row.id, row.pricePaisa]),
  );
  let lowest: number | null = null;
  for (const line of lines) {
    const price = prices.get(line.variantId) ?? 0;
    const margin =
      price <= 0 ? -10_000 : shareBp(BigInt(price) - BigInt(line.costPaisa), BigInt(price));
    lowest = lowest === null ? margin : Math.min(lowest, margin);
  }
  return lowest;
}

/** The quantity changed as a share of what the branch held of those products before. */
export async function adjustmentVarianceBp(
  database: DbOrTx,
  branchId: string,
  lines: readonly { readonly variantId: string; readonly qtyMilli: number }[],
): Promise<number> {
  if (lines.length === 0) return 0;
  const held = await database
    .select({ onHandMilli: variantCosts.onHandMilli })
    .from(variantCosts)
    .where(
      and(
        eq(variantCosts.branchId, branchId),
        inArray(variantCosts.variantId, [...new Set(lines.map((line) => line.variantId))]),
      ),
    );
  const before = held.reduce((sum, row) => sum + BigInt(Math.max(0, row.onHandMilli)), 0n);
  const changed = lines.reduce((sum, line) => sum + BigInt(Math.abs(line.qtyMilli)), 0n);
  return Math.abs(shareBp(changed, before));
}

/** A requisition's value at the branch's average cost (lines without a cost count nothing). */
export async function requisitionValuePaisa(
  database: DbOrTx,
  branchId: string,
  lines: readonly { readonly variantId: string; readonly qtyMilli: number }[],
): Promise<number> {
  if (lines.length === 0) return 0;
  const costs = new Map(
    (
      await database
        .select({ variantId: variantCosts.variantId, avgCostPaisa: variantCosts.avgCostPaisa })
        .from(variantCosts)
        .where(
          and(
            eq(variantCosts.branchId, branchId),
            inArray(variantCosts.variantId, [...new Set(lines.map((line) => line.variantId))]),
          ),
        )
    ).map((row) => [row.variantId, row.avgCostPaisa]),
  );
  return addPaisa(
    ...lines.map((line) =>
      lineAmount(paisa(costs.get(line.variantId) ?? 0), milliQty(line.qtyMilli)),
    ),
  );
}

/**
 * PRC-09: near-expiry markdown suggestions — batches held at a branch that expire within the
 * branch's near-expiry days, with a markdown that deepens as the date comes closer. Applying one
 * is a price change of the branch's price, effective now (the same history, MRP guard and audit
 * as any price change).
 */
import {
  businessDateOf,
  markdownPercentFor,
  paisa,
  percentOf,
  subtractPaisa,
  type MarkdownSuggestionDto,
} from "@supershop/shared";
import { sql } from "drizzle-orm";
import { db } from "../../db/client";
import type { AuthedContext } from "../../lib/request-context";
import { getSetting } from "../org/settings.service";
import * as priceChanges from "../pricing/price-changes.service";
import { num, rowsOf } from "../reports/report-kit";

/** Down to whole taka: a marked-down price never ends in paisa. */
function wholeTaka(amount: number): number {
  return amount - (amount % 100);
}

export async function markdownSuggestions(
  branchId: string,
  now = new Date(),
): Promise<MarkdownSuggestionDto[]> {
  const today = businessDateOf(now);
  const nearDays = await getSetting("inventory.nearExpiryDays", branchId);
  const rows = await rowsOf(
    db,
    sql`
    select sb.id as batch_id, sb.batch_no, sb.expiry_date::text as expiry,
      (sb.expiry_date - ${today}::date)::int as days_left,
      v.id as variant_id, v.sku, p.name || case when v.name = 'Standard' then '' else ' — ' || v.name end as name,
      b.id as branch_id, b.code as branch_code, b.name as branch_name,
      sum(sl.qty_milli)::text as qty, coalesce(vb.price_paisa, v.price_paisa)::text as price,
      vc.avg_cost_paisa::text as avg_cost
    from stock_batches sb
    join stock_levels sl on sl.batch_id = sb.id
    join variants v on v.id = sb.variant_id
    join products p on p.id = v.product_id
    join branches b on b.id = sb.branch_id
    left join variant_branch vb on vb.variant_id = v.id and vb.branch_id = sb.branch_id
    left join variant_costs vc on vc.variant_id = v.id and vc.branch_id = sb.branch_id
    where sb.branch_id = ${branchId}::uuid and sb.expiry_date is not null
      and sb.expiry_date between ${today}::date and ${today}::date + ${nearDays}::int
    group by sb.id, v.id, p.name, b.id, vb.price_paisa, vc.avg_cost_paisa
    having sum(sl.qty_milli) > 0
    order by sb.expiry_date, name`,
  );
  return rows.flatMap((row): MarkdownSuggestionDto[] => {
    const daysLeft = num(row.days_left);
    const percent = markdownPercentFor(daysLeft, nearDays);
    if (percent === 0) return [];
    const price = paisa(num(row.price));
    const suggested = wholeTaka(subtractPaisa(price, percentOf(price, percent * 100)));
    const avgCost = row.avg_cost === null ? null : num(row.avg_cost);
    return [
      {
        batch: {
          id: String(row.batch_id),
          batchNo: row.batch_no === null ? null : String(row.batch_no),
          expiryDate: String(row.expiry),
        },
        variant: { id: String(row.variant_id), sku: String(row.sku), name: String(row.name) },
        branch: {
          id: String(row.branch_id),
          code: String(row.branch_code),
          name: String(row.branch_name),
        },
        daysLeft,
        qtyMilli: num(row.qty),
        pricePaisa: price,
        markdownPercent: percent,
        suggestedPricePaisa: suggested,
        avgCostPaisa: avgCost,
        belowCost: avgCost !== null && suggested < avgCost,
      },
    ];
  });
}

export async function applyMarkdown(
  context: AuthedContext,
  body: {
    readonly id: string;
    readonly variantId: string;
    readonly branchId: string;
    readonly pricePaisa: number;
    readonly reason?: string | undefined;
  },
) {
  return priceChanges.create(
    context,
    {
      id: body.id,
      variantId: body.variantId,
      branchId: body.branchId,
      newPricePaisa: body.pricePaisa,
      reason: body.reason ?? "Near-expiry markdown",
    },
    { isMarkdown: true },
  );
}

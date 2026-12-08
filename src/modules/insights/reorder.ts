/**
 * PUR-04: reorder suggestions per branch from the sales rate, stock on hand, stock on order,
 * the branch's min/max and the preferred supplier's lead time and pack.
 *
 * daily rate = the demand forecast over lead time + cover (BIZ-03, D-175) when the branch has one and
 * `inventory.forecasting.feedReorder` is on, else sold over the history window ÷ its days. Reorder point = max(min, rate × lead).
 * When on hand + on order is at or below it, order up to max(max, rate × (lead + cover)) — or the
 * branch's fixed reorder quantity — rounded up to whole packs and at least the supplier's minimum.
 */
import {
  divRoundHalfUp,
  lineAmount,
  milliQty,
  paisa,
  type ReorderSuggestionDto,
} from "@supershop/shared";
import { sql } from "drizzle-orm";
import { db } from "../../db/client";
import { forecastDaily } from "../forecasting/forecasting.service";
import { getSetting } from "../org/settings.service";
import { num, rowsOf } from "../reports/report-kit";

function roundUpTo(value: bigint, step: bigint): bigint {
  if (step <= 1n) return value;
  return ((value + step - 1n) / step) * step;
}

/** A suggestion with what an order proposal also needs (PUR-14, D-193). */
export interface ReorderCandidate extends ReorderSuggestionDto {
  readonly historyDailyMilli: number;
  readonly safetyStockMilli: number;
  readonly minOrderMilli: number | null;
  readonly packId: string | null;
}

export async function reorderSuggestions(
  branchId: string,
  options: { supplierId?: string | undefined } = {},
): Promise<ReorderSuggestionDto[]> {
  const candidates = await reorderCandidates(branchId, { ...options, safetyDays: 0 });
  return candidates.map(
    ({ historyDailyMilli: _h, safetyStockMilli: _s, minOrderMilli: _m, packId: _p, ...dto }) => dto,
  );
}

/**
 * The reorder rule with `safetyDays` of extra sales on the reorder point and the cover (PUR-14).
 */
export async function reorderCandidates(
  branchId: string,
  options: { supplierId?: string | undefined; safetyDays: number },
): Promise<ReorderCandidate[]> {
  const [historyDays, coverDays] = await Promise.all([
    getSetting("purchasing.reorderVelocityDays", branchId),
    getSetting("purchasing.reorderCoverDays", branchId),
  ]);
  const supplier = options.supplierId
    ? sql`and sp.supplier_id = ${options.supplierId}::uuid`
    : sql``;
  const rows = await rowsOf(
    db,
    sql`
    select v.id as variant_id, v.sku, p.name || case when v.name = 'Standard' then '' else ' — ' || v.name end as name,
      coalesce(vc.on_hand_milli, 0)::text as on_hand,
      coalesce(oo.qty, 0)::text as on_order,
      coalesce(sold.qty, 0)::text as sold,
      vb.min_qty_milli::text as min_qty, vb.max_qty_milli::text as max_qty, vb.reorder_qty_milli::text as reorder_qty,
      s.id as supplier_id, s.code as supplier_code, s.name as supplier_name,
      sp.lead_time_days, sp.min_order_milli::text as min_order, vp.factor_milli::text as pack, sp.pack_id,
      coalesce(sp.last_cost_paisa, vc.last_cost_paisa)::text as last_cost
    from variant_branch vb
    join variants v on v.id = vb.variant_id
    join products p on p.id = v.product_id
    left join variant_costs vc on vc.variant_id = vb.variant_id and vc.branch_id = vb.branch_id
    left join lateral (
      select sp.* from supplier_products sp where sp.variant_id = v.id and sp.is_active
      order by sp.is_preferred desc, sp.updated_at desc limit 1
    ) sp on true
    left join suppliers s on s.id = sp.supplier_id
    left join variant_packs vp on vp.id = sp.pack_id
    left join lateral (
      select sum(i.qty_milli - i.received_milli) as qty
      from purchase_order_items i join purchase_orders po on po.id = i.purchase_order_id
      where i.variant_id = v.id and po.branch_id = vb.branch_id and po.status in ('approved', 'partial')
        and i.qty_milli > i.received_milli
    ) oo on true
    left join lateral (
      select -sum(m.qty_milli) as qty from stock_movements m
      where m.variant_id = v.id and m.branch_id = vb.branch_id and m.type in ('sale', 'sale_return')
        and m.business_date > (now() at time zone 'Asia/Dhaka')::date - ${historyDays}::int
    ) sold on true
    where vb.branch_id = ${branchId}::uuid and vb.is_listed and p.status = 'active' ${supplier}
    order by name`,
  );
  // BIZ-03 (D-175): the demand forecast over lead time + cover replaces the plain average.
  const forecast = await forecastDaily(db, branchId);
  const out: ReorderCandidate[] = [];
  const safetyDays = BigInt(options.safetyDays);
  for (const row of rows) {
    const onHand = BigInt(num(row.on_hand));
    const onOrder = BigInt(num(row.on_order));
    const sold = BigInt(Math.max(num(row.sold), 0));
    const lead = BigInt(row.lead_time_days === null ? 0 : num(row.lead_time_days));
    const forecastRate = forecast?.(String(row.variant_id), Number(lead) + coverDays) ?? null;
    const daily =
      forecastRate === null ? divRoundHalfUp(sold, BigInt(historyDays)) : BigInt(forecastRate);
    const min = row.min_qty === null ? null : BigInt(num(row.min_qty));
    const max = row.max_qty === null ? null : BigInt(num(row.max_qty));
    const available = onHand + onOrder;
    const safety = daily * safetyDays;
    const reorderPoint = [min ?? 0n, daily * lead + safety].reduce((a, b) => (a > b ? a : b));
    if (daily === 0n && min === null) continue;
    if (available > reorderPoint && onHand > 0n) continue;
    const coverTarget = daily * (lead + BigInt(coverDays)) + safety;
    const target = max !== null && max > coverTarget ? max : coverTarget;
    let qty = row.reorder_qty !== null ? BigInt(num(row.reorder_qty)) : target - available;
    if (qty <= 0n) continue;
    const minOrder = row.min_order === null ? 0n : BigInt(num(row.min_order));
    if (qty < minOrder) qty = minOrder;
    const pack = row.pack === null ? null : BigInt(num(row.pack));
    qty = roundUpTo(qty, pack ?? 1n);
    const lastCost = row.last_cost === null ? null : num(row.last_cost);
    out.push({
      variant: { id: String(row.variant_id), sku: String(row.sku), name: String(row.name) },
      supplier: row.supplier_id
        ? {
            id: String(row.supplier_id),
            code: String(row.supplier_code),
            name: String(row.supplier_name),
          }
        : null,
      onHandMilli: Number(onHand),
      onOrderMilli: Number(onOrder),
      dailySalesMilli: Number(daily),
      dailySource: forecastRate === null ? "history" : "forecast",
      leadTimeDays: Number(lead),
      minQtyMilli: min === null ? null : Number(min),
      maxQtyMilli: max === null ? null : Number(max),
      suggestedQtyMilli: Number(qty),
      packFactorMilli: pack === null ? null : Number(pack),
      lastCostPaisa: lastCost,
      estimatedCostPaisa:
        lastCost === null ? null : lineAmount(paisa(lastCost), milliQty(Number(qty))),
      historyDailyMilli: Number(divRoundHalfUp(sold, BigInt(historyDays))),
      safetyStockMilli: Number(safety),
      minOrderMilli: row.min_order === null ? null : Number(minOrder),
      packId: row.pack_id === null ? null : String(row.pack_id),
      reason:
        onHand <= 0n
          ? "out_of_stock"
          : min !== null && available < min
            ? "below_minimum"
            : "below_reorder_point",
    });
  }
  return out;
}

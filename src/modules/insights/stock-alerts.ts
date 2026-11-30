/**
 * INV-07: stock alerts per branch — out of stock, below minimum, negative, near expiry, expired.
 * One notification per kind, branch and day to the branch's managers and inventory staff, with
 * the count and a link to the report behind it.
 */
import { businessDateOf } from "@supershop/shared";
import { sql } from "drizzle-orm";
import { db } from "../../db/client";
import { getSetting } from "../org/settings.service";
import { notify } from "../notifications/notify";
import { num, rowsOf } from "../reports/report-kit";

export interface StockAlertCounts {
  readonly branchId: string;
  readonly outOfStock: number;
  readonly belowMinimum: number;
  readonly negative: number;
  readonly nearExpiry: number;
  readonly expired: number;
}

// The owner sees every branch's alerts too (NTF-03).
const ALERT_ROLES = ["owner", "manager", "inventory"] as const;

export async function stockAlertCounts(branchId: string, today: string): Promise<StockAlertCounts> {
  const nearDays = await getSetting("inventory.nearExpiryDays", branchId);
  const [levels] = await rowsOf(
    db,
    sql`
    select
      count(*) filter (where vc.on_hand_milli = 0)::int as out_of_stock,
      count(*) filter (where vc.on_hand_milli < 0)::int as negative,
      count(*) filter (where vb.min_qty_milli is not null and vc.on_hand_milli > 0
        and vc.on_hand_milli < vb.min_qty_milli)::int as below_minimum
    from variant_costs vc
    left join variant_branch vb on vb.variant_id = vc.variant_id and vb.branch_id = vc.branch_id
    join variants v on v.id = vc.variant_id
    where vc.branch_id = ${branchId}::uuid and v.status = 'active'
      and (vb.is_listed is null or vb.is_listed)`,
  );
  const [expiry] = await rowsOf(
    db,
    sql`
    select
      count(distinct sb.id) filter (where sb.expiry_date < ${today}::date)::int as expired,
      count(distinct sb.id) filter (where sb.expiry_date >= ${today}::date
        and sb.expiry_date <= ${today}::date + ${nearDays}::int)::int as near
    from stock_batches sb join stock_levels sl on sl.batch_id = sb.id
    where sb.branch_id = ${branchId}::uuid and sb.expiry_date is not null and sl.qty_milli > 0`,
  );
  return {
    branchId,
    outOfStock: num(levels?.out_of_stock),
    belowMinimum: num(levels?.below_minimum),
    negative: num(levels?.negative),
    nearExpiry: num(expiry?.near),
    expired: num(expiry?.expired),
  };
}

const ALERTS: readonly {
  readonly field: keyof Omit<StockAlertCounts, "branchId">;
  readonly type: string;
  readonly title: (count: number) => string;
  readonly link: string;
}[] = [
  {
    field: "outOfStock",
    type: "stock.out",
    title: (n) => `${n} products are out of stock`,
    link: "/reports/stock_on_hand",
  },
  {
    field: "belowMinimum",
    type: "stock.low",
    title: (n) => `${n} products are below their minimum`,
    link: "/reorder-suggestions",
  },
  {
    field: "negative",
    type: "stock.negative",
    title: (n) => `${n} products show negative stock`,
    link: "/reports/stock_on_hand",
  },
  {
    field: "nearExpiry",
    type: "stock.near_expiry",
    title: (n) => `${n} batches expire soon`,
    link: "/reports/stock_expiry",
  },
  {
    field: "expired",
    type: "stock.expired",
    title: (n) => `${n} batches have expired`,
    link: "/reports/stock_expiry",
  },
];

export async function runStockAlerts(branchIds: readonly string[], now = new Date()) {
  const today = businessDateOf(now);
  let sent = 0;
  const counts: StockAlertCounts[] = [];
  for (const branchId of branchIds) {
    const result = await stockAlertCounts(branchId, today);
    counts.push(result);
    for (const alert of ALERTS) {
      const count = result[alert.field];
      if (count === 0) continue;
      for (const roleKey of ALERT_ROLES) {
        const written = await notify(db, {
          audience: { roleKey },
          branchId,
          type: alert.type,
          title: alert.title(count),
          link: `${alert.link}?branchId=${branchId}`,
          data: { count, date: today },
          key: `${alert.type}:${today}`,
        });
        if (written) sent += 1;
      }
    }
  }
  return { branches: branchIds.length, notifications: sent, counts };
}

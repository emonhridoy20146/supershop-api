import type { AbcClass } from "@supershop/shared";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import { bins, binStock, countPlans, locations } from "../../db/schema";
import { rowsOf } from "../reports/report-kit";

export type CountPlanRow = typeof countPlans.$inferSelect;

export async function plansOf(database: DbOrTx, branchId: string) {
  return database
    .select()
    .from(countPlans)
    .where(eq(countPlans.branchId, branchId))
    .orderBy(asc(countPlans.abcClass));
}

export async function findPlan(database: DbOrTx, id: string) {
  const [row] = await database.select().from(countPlans).where(eq(countPlans.id, id));
  return row;
}

export async function lockPlan(tx: Tx, id: string) {
  const [row] = await tx.select().from(countPlans).where(eq(countPlans.id, id)).for("update");
  return row;
}

export async function upsertPlan(
  tx: Tx,
  row: {
    id: string;
    branchId: string;
    abcClass: AbcClass;
    frequencyDays: number;
    isActive: boolean;
  },
): Promise<void> {
  const now = new Date();
  await tx
    .insert(countPlans)
    .values({ ...row, createdAt: now, updatedAt: now })
    .onConflictDoUpdate({
      target: [countPlans.branchId, countPlans.abcClass],
      set: { frequencyDays: row.frequencyDays, isActive: row.isActive, updatedAt: now },
    });
}

export async function deletePlansExcept(
  tx: Tx,
  branchId: string,
  keep: readonly AbcClass[],
): Promise<void> {
  await tx.delete(countPlans).where(
    and(
      eq(countPlans.branchId, branchId),
      keep.length > 0
        ? sql`${countPlans.abcClass} not in (${sql.join(
            keep.map((value) => sql`${value}`),
            sql`, `,
          )})`
        : undefined,
    ),
  );
}

export async function setLastRun(tx: Tx, id: string, at: Date): Promise<void> {
  await tx.update(countPlans).set({ lastRunAt: at, updatedAt: at }).where(eq(countPlans.id, id));
}

export async function activePlans(database: DbOrTx) {
  return database.select().from(countPlans).where(eq(countPlans.isActive, true));
}

/**
 * WMS-10: ABC class of every SKU the branch sold over the window or holds: ranked by net sales
 * value, the SKUs making up the first 80 % of value are A, up to 95 % B, the rest (and SKUs with
 * no sales) C. Integer arithmetic only.
 */
export async function classify(
  database: DbOrTx,
  input: { branchId: string; windowDays: number; today: string },
): Promise<Map<string, AbcClass>> {
  const rows = await rowsOf(
    database,
    sql`
    with sold as (
      select si.variant_id, sum(si.net_paisa) as value
      from sale_items si
      join sales s on s.id = si.sale_id and s.sold_at = si.sold_at
      where s.branch_id = ${input.branchId}::uuid and s.status = 'completed'
        and s.business_date > ${input.today}::date - ${input.windowDays}::int
      group by si.variant_id
    ), skus as (
      select variant_id from variant_costs where branch_id = ${input.branchId}::uuid and on_hand_milli > 0
      union
      select variant_id from sold
    ), ranked as (
      select k.variant_id, greatest(coalesce(sd.value, 0), 0) as value,
        sum(greatest(coalesce(sd.value, 0), 0)) over (
          order by greatest(coalesce(sd.value, 0), 0) desc, k.variant_id
          rows between unbounded preceding and current row) as running,
        sum(greatest(coalesce(sd.value, 0), 0)) over () as total
      from skus k left join sold sd on sd.variant_id = k.variant_id
    )
    select variant_id::text as variant_id,
      case
        when value > 0 and (running - value) * 100 < total * 80 then 'A'
        when value > 0 and (running - value) * 100 < total * 95 then 'B'
        else 'C'
      end as abc
    from ranked`,
  );
  return new Map(rows.map((row) => [String(row.variant_id), String(row.abc) as AbcClass]));
}

/** Active locations of the branch laid out in bins. */
export async function binnedLocations(database: DbOrTx, branchId: string) {
  return database
    .selectDistinct({ id: locations.id, code: locations.code, name: locations.name })
    .from(locations)
    .innerJoin(bins, and(eq(bins.locationId, locations.id), eq(bins.isActive, true)))
    .where(and(eq(locations.branchId, branchId), eq(locations.isActive, true)))
    .orderBy(asc(locations.code));
}

/** SKUs with stock in a location. */
export async function stockedVariants(database: DbOrTx, locationId: string): Promise<Set<string>> {
  const rows = await rowsOf(
    database,
    sql`select distinct variant_id::text as variant_id from stock_levels
        where location_id = ${locationId}::uuid and qty_milli > 0`,
  );
  return new Set(rows.map((row) => String(row.variant_id)));
}

/** Bin stock of these SKUs in a location, in walking order. */
export async function binLines(
  database: DbOrTx,
  locationId: string,
  variantIds: readonly string[],
) {
  if (variantIds.length === 0) return [];
  return database
    .select({
      binId: bins.id,
      code: bins.code,
      zone: bins.zone,
      sortOrder: bins.sortOrder,
      variantId: binStock.variantId,
      batchId: binStock.batchId,
      qtyMilli: binStock.qtyMilli,
    })
    .from(binStock)
    .innerJoin(bins, eq(bins.id, binStock.binId))
    .where(
      and(
        eq(bins.locationId, locationId),
        inArray(binStock.variantId, [...variantIds]),
        sql`${binStock.qtyMilli} > 0`,
      ),
    )
    .orderBy(asc(bins.sortOrder), asc(bins.code));
}

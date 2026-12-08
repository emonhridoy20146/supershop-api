import { and, asc, desc, eq, gte, ilike, inArray, lte, or, sql } from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import {
  branches,
  cashMovements,
  coupons,
  creditInvoices,
  customers,
  locations,
  promotionFunders,
  saleItems,
  promotions,
  salePromotions,
  saleReturnItems,
  saleReturnRefunds,
  saleReturnPromotions,
  saleReturns,
  sales,
  stockMovements,
  users,
} from "../../db/schema";
import { newId } from "../../lib/ids";
import { pageWindow } from "../../lib/pagination";

export async function lockSale(tx: Tx, id: string, soldAt: Date) {
  const [row] = await tx
    .select()
    .from(sales)
    .where(and(eq(sales.id, id), eq(sales.soldAt, soldAt)))
    .for("update");
  return row;
}

export function lockItems(tx: Tx, saleId: string, soldAt: Date) {
  return tx
    .select()
    .from(saleItems)
    .where(and(eq(saleItems.saleId, saleId), eq(saleItems.soldAt, soldAt)))
    .orderBy(asc(saleItems.lineNo))
    .for("update");
}

export async function addReturned(
  tx: Tx,
  itemId: string,
  soldAt: Date,
  qtyMilli: number,
): Promise<void> {
  await tx
    .update(saleItems)
    .set({ returnedMilli: sql`${saleItems.returnedMilli} + ${qtyMilli}` })
    .where(and(eq(saleItems.id, itemId), eq(saleItems.soldAt, soldAt)));
}

/** Totals of the sale's earlier returns, and money given back per original method. */
export async function previousReturns(database: DbOrTx, saleId: string) {
  const [totals] = await database
    .select({
      count: sql<number>`count(*)::int`,
      amount: sql<string>`coalesce(sum(${saleReturns.amountPaisa}), 0)::text`,
      credit: sql<string>`coalesce(sum(${saleReturns.creditReducedPaisa}), 0)::text`,
      reversed: sql<number>`coalesce(sum(${saleReturns.pointsReversed}), 0)::int`,
      restored: sql<number>`coalesce(sum(${saleReturns.pointsRestored}), 0)::int`,
      funded: sql<string>`coalesce(sum(${saleReturns.fundedPaisa}), 0)::text`,
    })
    .from(saleReturns)
    .where(eq(saleReturns.originalSaleId, saleId));
  const byMethod = await database
    .select({
      method: saleReturnRefunds.method,
      amount: sql<string>`sum(${saleReturnRefunds.amountPaisa})::text`,
    })
    .from(saleReturnRefunds)
    .innerJoin(saleReturns, eq(saleReturns.id, saleReturnRefunds.saleReturnId))
    .where(eq(saleReturns.originalSaleId, saleId))
    .groupBy(saleReturnRefunds.method);
  return { totals, byMethod };
}

/** What left stock for the sale: per SKU, the batches, location and cost (returns put it back). */
export function soldMovements(database: DbOrTx, saleId: string) {
  return database
    .select({
      variantId: stockMovements.variantId,
      batchId: stockMovements.batchId,
      locationId: stockMovements.locationId,
      qtyMilli: stockMovements.qtyMilli,
      unitCostPaisa: stockMovements.unitCostPaisa,
    })
    .from(stockMovements)
    .where(
      and(
        eq(stockMovements.refType, "sale"),
        eq(stockMovements.refId, saleId),
        eq(stockMovements.type, "sale"),
      ),
    )
    .orderBy(asc(stockMovements.createdAt), asc(stockMovements.id));
}

export async function damagedLocation(database: DbOrTx, branchId: string) {
  const [row] = await database
    .select()
    .from(locations)
    .where(
      and(
        eq(locations.branchId, branchId),
        eq(locations.type, "damaged"),
        eq(locations.isActive, true),
      ),
    )
    .orderBy(asc(locations.code))
    .limit(1);
  return row;
}

export async function findReturn(database: DbOrTx, id: string) {
  const [row] = await database
    .select({
      ret: saleReturns,
      invoiceNo: sales.invoiceNo,
      branchCode: branches.code,
      branchName: branches.name,
      customerName: customers.name,
      userName: users.name,
    })
    .from(saleReturns)
    .innerJoin(
      sales,
      and(eq(sales.id, saleReturns.originalSaleId), eq(sales.soldAt, saleReturns.originalSoldAt)),
    )
    .innerJoin(branches, eq(branches.id, saleReturns.branchId))
    .leftJoin(customers, eq(customers.id, saleReturns.customerId))
    .leftJoin(users, eq(users.id, saleReturns.createdBy))
    .where(eq(saleReturns.id, id));
  return row;
}

export async function listReturns(
  database: DbOrTx,
  filters: {
    readonly from?: string | undefined;
    readonly to?: string | undefined;
    readonly branchId?: string | undefined;
    readonly customerId?: string | undefined;
    readonly saleId?: string | undefined;
    readonly q?: string | undefined;
    readonly branchIds: readonly string[] | "all";
  },
  page: {
    readonly page: number;
    readonly pageSize: number;
    readonly sort: {
      readonly field: "returnedAt" | "amountPaisa";
      readonly direction: "asc" | "desc";
    };
  },
) {
  const term = filters.q ? `%${filters.q.replace(/[\\%_]/g, "")}%` : undefined;
  const where = and(
    filters.from ? gte(saleReturns.businessDate, filters.from) : undefined,
    filters.to ? lte(saleReturns.businessDate, filters.to) : undefined,
    filters.branchId ? eq(saleReturns.branchId, filters.branchId) : undefined,
    filters.customerId ? eq(saleReturns.customerId, filters.customerId) : undefined,
    filters.saleId ? eq(saleReturns.originalSaleId, filters.saleId) : undefined,
    term ? or(ilike(saleReturns.number, term), ilike(sales.invoiceNo, term)) : undefined,
    filters.branchIds === "all"
      ? undefined
      : filters.branchIds.length === 0
        ? sql`false`
        : inArray(saleReturns.branchId, [...filters.branchIds]),
  );
  const column =
    page.sort.field === "returnedAt" ? saleReturns.returnedAt : saleReturns.amountPaisa;
  const { limit, offset } = pageWindow(page);
  const join = and(
    eq(sales.id, saleReturns.originalSaleId),
    eq(sales.soldAt, saleReturns.originalSoldAt),
  );
  const rows = await database
    .select({ id: saleReturns.id })
    .from(saleReturns)
    .innerJoin(sales, join)
    .where(where)
    .orderBy(page.sort.direction === "asc" ? asc(column) : desc(column), asc(saleReturns.id))
    .limit(limit)
    .offset(offset);
  const [count] = await database
    .select({ total: sql<number>`count(*)::int` })
    .from(saleReturns)
    .innerJoin(sales, join)
    .where(where);
  return { rows, total: count?.total ?? 0 };
}

export function returnItems(database: DbOrTx, returnId: string) {
  return database
    .select({
      item: saleReturnItems,
      lineNo: saleItems.lineNo,
      sku: saleItems.skuSnapshot,
      name: saleItems.nameSnapshot,
    })
    .from(saleReturnItems)
    .innerJoin(
      saleItems,
      and(
        eq(saleItems.id, saleReturnItems.saleItemId),
        eq(saleItems.soldAt, saleReturnItems.saleItemSoldAt),
      ),
    )
    .where(eq(saleReturnItems.saleReturnId, returnId))
    .orderBy(asc(saleReturnItems.lineNo));
}

export function returnRefunds(database: DbOrTx, returnId: string) {
  return database
    .select()
    .from(saleReturnRefunds)
    .where(eq(saleReturnRefunds.saleReturnId, returnId))
    .orderBy(asc(saleReturnRefunds.method));
}

export async function insertReturn(tx: Tx, row: typeof saleReturns.$inferInsert): Promise<void> {
  await tx.insert(saleReturns).values(row);
}

export async function insertReturnItems(
  tx: Tx,
  rows: (typeof saleReturnItems.$inferInsert)[],
): Promise<void> {
  if (rows.length > 0) await tx.insert(saleReturnItems).values(rows);
}

export async function insertReturnRefunds(
  tx: Tx,
  rows: (typeof saleReturnRefunds.$inferInsert)[],
): Promise<void> {
  if (rows.length > 0) await tx.insert(saleReturnRefunds).values(rows);
}

// ---------------------------------------------------------------------------------------------
// Voids

export async function voidSale(
  tx: Tx,
  id: string,
  soldAt: Date,
  values: { voidedAt: Date; voidedBy: string; voidReason: string; voidOverrideId: string },
): Promise<void> {
  await tx
    .update(sales)
    .set({ status: "voided", ...values })
    .where(and(eq(sales.id, id), eq(sales.soldAt, soldAt)));
}

export async function creditItemOf(database: DbOrTx, saleId: string) {
  const [row] = await database
    .select()
    .from(creditInvoices)
    .where(eq(creditInvoices.saleId, saleId));
  return row;
}

/** Cash the sale left in the drawer (Σ of its `sale` movements). */
export async function cashOfSale(database: DbOrTx, saleId: string): Promise<number> {
  const [row] = await database
    .select({ total: sql<string>`coalesce(sum(${cashMovements.amountPaisa}), 0)::text` })
    .from(cashMovements)
    .where(and(eq(cashMovements.refType, "sale"), eq(cashMovements.refId, saleId)));
  return Number(row?.total ?? 0);
}

export async function uncountPromotions(tx: Tx, saleId: string): Promise<void> {
  const rows = await tx
    .update(salePromotions)
    .set({ isCounted: false })
    .where(and(eq(salePromotions.saleId, saleId), eq(salePromotions.isCounted, true)))
    .returning({ couponId: salePromotions.couponId });
  const couponIds = rows.flatMap((row) => (row.couponId ? [row.couponId] : []));
  if (couponIds.length > 0) {
    await tx
      .update(coupons)
      .set({ usedCount: sql`greatest(${coupons.usedCount} - 1, 0)`, updatedAt: new Date() })
      .where(inArray(coupons.id, couponIds));
  }
}

/** D-159 (Q-PR7): the sale's buy-X-get-Y deals with their quantities (snapshot, else current). */
export async function rewardDeals(database: DbOrTx, saleId: string) {
  const rows = await database
    .select({
      promotionId: salePromotions.promotionId,
      buyQtyMilli: salePromotions.buyQtyMilli,
      getQtyMilli: salePromotions.getQtyMilli,
      config: promotions.config,
    })
    .from(salePromotions)
    .innerJoin(promotions, eq(promotions.id, salePromotions.promotionId))
    .where(eq(salePromotions.saleId, saleId));
  return rows.flatMap((row) => {
    const config = row.config.type === "buy_x_get_y" ? row.config : null;
    const buy = row.buyQtyMilli ?? config?.buyQtyMilli ?? null;
    const get = row.getQtyMilli ?? config?.getQtyMilli ?? null;
    return buy !== null && get !== null
      ? [{ promotionId: row.promotionId, buyQtyMilli: buy, getQtyMilli: get }]
      : [];
  });
}

/** What earlier returns of the sale deducted per deal (D-159, Q-PR7). */
export async function previousRewardDeductions(
  database: DbOrTx,
  saleId: string,
): Promise<Map<string, number>> {
  const rows = await database
    .select({ deductions: saleReturns.rewardDeductions })
    .from(saleReturns)
    .where(eq(saleReturns.originalSaleId, saleId));
  const total = new Map<string, number>();
  for (const row of rows) {
    for (const entry of row.deductions) {
      total.set(entry.promotionId, (total.get(entry.promotionId) ?? 0) + entry.amountPaisa);
    }
  }
  return total;
}

/** PRC-19 (D-191, D-192): each promotion's funded share of a sale, and what returns gave back. */
export async function fundedOfSale(
  database: DbOrTx,
  saleId: string,
  soldAt: Date,
): Promise<{ promotionId: string; fundedPaisa: number; givenBackPaisa: number }[]> {
  const [funded, givenBack] = await Promise.all([
    database
      .select({ promotionId: salePromotions.promotionId, funded: salePromotions.fundedPaisa })
      .from(salePromotions)
      .where(
        and(
          eq(salePromotions.saleId, saleId),
          eq(salePromotions.saleSoldAt, soldAt),
          eq(salePromotions.isCounted, true),
          sql`${salePromotions.fundedPaisa} > 0`,
        ),
      )
      .orderBy(asc(salePromotions.promotionId)),
    database
      .select({
        promotionId: saleReturnPromotions.promotionId,
        back: sql<string>`sum(${saleReturnPromotions.fundedPaisa})::text`,
      })
      .from(saleReturnPromotions)
      .innerJoin(saleReturns, eq(saleReturns.id, saleReturnPromotions.saleReturnId))
      .where(eq(saleReturns.originalSaleId, saleId))
      .groupBy(saleReturnPromotions.promotionId),
  ]);
  const back = new Map(givenBack.map((row) => [row.promotionId, Number(row.back)]));
  return funded.map((row) => ({
    promotionId: row.promotionId,
    fundedPaisa: row.funded,
    givenBackPaisa: back.get(row.promotionId) ?? 0,
  }));
}

export async function insertReturnPromotions(
  tx: Tx,
  rows: readonly { saleReturnId: string; promotionId: string; fundedPaisa: number }[],
): Promise<void> {
  if (rows.length > 0)
    await tx.insert(saleReturnPromotions).values(rows.map((row) => ({ id: newId(), ...row })));
}

/** PRC-19 (D-192): the funded share each promotion gave back with a return, with its funder. */
export function returnPromotionsOf(database: DbOrTx, saleReturnId: string) {
  return database
    .select({
      promotionId: saleReturnPromotions.promotionId,
      name: promotions.name,
      fundedPaisa: saleReturnPromotions.fundedPaisa,
      funder: { id: promotionFunders.id, name: promotionFunders.name, kind: promotionFunders.kind },
    })
    .from(saleReturnPromotions)
    .innerJoin(promotions, eq(promotions.id, saleReturnPromotions.promotionId))
    .leftJoin(promotionFunders, eq(promotionFunders.id, promotions.funderId))
    .where(eq(saleReturnPromotions.saleReturnId, saleReturnId))
    .orderBy(asc(promotions.name));
}

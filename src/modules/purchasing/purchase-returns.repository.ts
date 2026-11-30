import type { PurchaseReturnStatus } from "@supershop/shared";
import { and, asc, desc, eq, gte, ilike, inArray, lte, or, sql, type SQL } from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import {
  goodsReceiptItems,
  goodsReceipts,
  purchaseReturnItems,
  purchaseReturns,
  stockBatches,
  suppliers,
  variantCosts,
} from "../../db/schema";
import { likePattern, pageWindow } from "../../lib/pagination";

export type PurchaseReturnRow = typeof purchaseReturns.$inferSelect;
export type PurchaseReturnItemRow = typeof purchaseReturnItems.$inferSelect;

export async function findReturn(
  database: DbOrTx,
  id: string,
): Promise<PurchaseReturnRow | undefined> {
  const [row] = await database.select().from(purchaseReturns).where(eq(purchaseReturns.id, id));
  return row;
}

/** Locks the return until the transaction ends: it is posted, edited or deleted exactly once. */
export async function lockReturn(tx: Tx, id: string): Promise<PurchaseReturnRow | undefined> {
  const [row] = await tx
    .select()
    .from(purchaseReturns)
    .where(eq(purchaseReturns.id, id))
    .for("update");
  return row;
}

/** The lines with the batch each one names. */
export function returnItems(database: DbOrTx, returnId: string) {
  return database
    .select({
      item: purchaseReturnItems,
      batchNo: stockBatches.batchNo,
      expiryDate: stockBatches.expiryDate,
    })
    .from(purchaseReturnItems)
    .leftJoin(stockBatches, eq(stockBatches.id, purchaseReturnItems.batchId))
    .where(eq(purchaseReturnItems.purchaseReturnId, returnId))
    .orderBy(asc(purchaseReturnItems.lineNo));
}

export async function insertReturn(
  tx: Tx,
  row: typeof purchaseReturns.$inferInsert,
  items: readonly (typeof purchaseReturnItems.$inferInsert)[],
): Promise<PurchaseReturnRow> {
  const [created] = await tx.insert(purchaseReturns).values(row).returning();
  if (!created) throw new Error("purchase return insert returned nothing");
  await tx.insert(purchaseReturnItems).values([...items]);
  return created;
}

export async function updateReturn(
  tx: Tx,
  id: string,
  patch: Partial<typeof purchaseReturns.$inferInsert>,
): Promise<PurchaseReturnRow> {
  const [updated] = await tx
    .update(purchaseReturns)
    .set(patch)
    .where(eq(purchaseReturns.id, id))
    .returning();
  if (!updated) throw new Error("purchase return update returned nothing");
  return updated;
}

/** Replaces the lines of a draft (the delete guard allows it only while it is a draft). */
export async function replaceItems(
  tx: Tx,
  returnId: string,
  items: readonly (typeof purchaseReturnItems.$inferInsert)[],
): Promise<void> {
  await tx.delete(purchaseReturnItems).where(eq(purchaseReturnItems.purchaseReturnId, returnId));
  await tx.insert(purchaseReturnItems).values([...items]);
}

export async function deleteReturn(tx: Tx, id: string): Promise<void> {
  await tx.delete(purchaseReturnItems).where(eq(purchaseReturnItems.purchaseReturnId, id));
  await tx.delete(purchaseReturns).where(eq(purchaseReturns.id, id));
}

/** The average cost at which a posted line's stock left. */
export async function setItemStockCost(
  tx: Tx,
  itemId: string,
  stockCostPaisa: number,
  vatPaisa = 0,
): Promise<void> {
  await tx
    .update(purchaseReturnItems)
    .set({ stockCostPaisa, vatPaisa, updatedAt: new Date() })
    .where(eq(purchaseReturnItems.id, itemId));
}

/** The receipt lines returns point at: their total and VAT (VAT-05). */
export async function receiptLineVat(database: DbOrTx, ids: readonly string[]) {
  if (ids.length === 0) return new Map<string, { lineTotalPaisa: number; vatPaisa: number }>();
  const rows = await database
    .select({
      id: goodsReceiptItems.id,
      lineTotalPaisa: goodsReceiptItems.lineTotalPaisa,
      vatPaisa: goodsReceiptItems.vatPaisa,
    })
    .from(goodsReceiptItems)
    .where(inArray(goodsReceiptItems.id, [...ids]));
  return new Map(rows.map((row) => [row.id, row]));
}

/**
 * Whether the receipt's input VAT stands claimed: claimed when posted, or claimed late (VAT-16)
 * and not taken back since — a return then gives back its share of that VAT.
 */
export async function receiptVatClaimable(database: DbOrTx, receiptId: string | null) {
  if (!receiptId) return false;
  const [row] = await database
    .select({
      claimable: goodsReceipts.vatClaimable,
      late: sql<boolean>`exists (select 1 from vat_adjustments a
        where a.goods_receipt_id = ${goodsReceipts.id} and a.reason = 'late_claim')`,
      takenBack: sql<boolean>`exists (select 1 from vat_adjustments a
        where a.goods_receipt_id = ${goodsReceipts.id} and a.kind = 'increasing')`,
    })
    .from(goodsReceipts)
    .where(eq(goodsReceipts.id, receiptId));
  return (row?.claimable === true || row?.late === true) && row.takenBack !== true;
}

export async function batchesById(database: DbOrTx, batchIds: readonly string[]) {
  if (batchIds.length === 0) return new Map<string, { variantId: string; branchId: string }>();
  const rows = await database
    .select({
      id: stockBatches.id,
      variantId: stockBatches.variantId,
      branchId: stockBatches.branchId,
    })
    .from(stockBatches)
    .where(inArray(stockBatches.id, [...new Set(batchIds)]));
  return new Map(rows.map((row) => [row.id, row]));
}

/** The last purchase cost of the SKUs in the branch (the default refund cost of unlinked lines). */
export async function lastCosts(
  database: DbOrTx,
  branchId: string,
  variantIds: readonly string[],
): Promise<Map<string, number>> {
  if (variantIds.length === 0) return new Map();
  const rows = await database
    .select({ variantId: variantCosts.variantId, lastCostPaisa: variantCosts.lastCostPaisa })
    .from(variantCosts)
    .where(
      and(
        eq(variantCosts.branchId, branchId),
        inArray(variantCosts.variantId, [...new Set(variantIds)]),
      ),
    );
  const costs = new Map<string, number>();
  for (const row of rows) {
    if (row.lastCostPaisa !== null) costs.set(row.variantId, row.lastCostPaisa);
  }
  return costs;
}

export async function receiptRef(database: DbOrTx, receiptId: string | null) {
  if (!receiptId) return null;
  const [row] = await database
    .select({ id: goodsReceipts.id, number: goodsReceipts.number })
    .from(goodsReceipts)
    .where(eq(goodsReceipts.id, receiptId));
  return row ?? null;
}

export interface ReturnListFilters {
  readonly branchIds: readonly string[] | "all";
  readonly status?: PurchaseReturnStatus | undefined;
  readonly supplierId?: string | undefined;
  readonly from?: string | undefined;
  readonly to?: string | undefined;
  readonly q?: string | undefined;
}

export interface ReturnListPage {
  readonly page: number;
  readonly pageSize: number;
  readonly sort: {
    readonly field: "createdAt" | "businessDate" | "number";
    readonly direction: "asc" | "desc";
  };
}

export async function listReturns(
  database: DbOrTx,
  filters: ReturnListFilters,
  page: ReturnListPage,
): Promise<{ rows: PurchaseReturnRow[]; total: number }> {
  if (filters.branchIds !== "all" && filters.branchIds.length === 0) return { rows: [], total: 0 };
  const conditions: (SQL | undefined)[] = [];
  if (filters.branchIds !== "all") {
    conditions.push(inArray(purchaseReturns.branchId, [...filters.branchIds]));
  }
  if (filters.status) conditions.push(eq(purchaseReturns.status, filters.status));
  if (filters.supplierId) conditions.push(eq(purchaseReturns.supplierId, filters.supplierId));
  if (filters.from) conditions.push(gte(purchaseReturns.businessDate, filters.from));
  if (filters.to) conditions.push(lte(purchaseReturns.businessDate, filters.to));
  if (filters.q) {
    const pattern = likePattern(filters.q);
    conditions.push(
      or(
        ilike(purchaseReturns.number, pattern),
        ilike(suppliers.name, pattern),
        ilike(suppliers.code, pattern),
      ),
    );
  }
  const where = and(...conditions);
  const column = {
    createdAt: purchaseReturns.createdAt,
    businessDate: purchaseReturns.businessDate,
    number: purchaseReturns.number,
  }[page.sort.field];
  const direction = page.sort.direction === "asc" ? asc : desc;
  const { limit, offset } = pageWindow(page);
  const [rows, counted] = await Promise.all([
    database
      .select({ row: purchaseReturns })
      .from(purchaseReturns)
      .innerJoin(suppliers, eq(suppliers.id, purchaseReturns.supplierId))
      .where(where)
      .orderBy(direction(column), direction(purchaseReturns.id))
      .limit(limit)
      .offset(offset),
    database
      .select({ total: sql<number>`count(*)::int` })
      .from(purchaseReturns)
      .innerJoin(suppliers, eq(suppliers.id, purchaseReturns.supplierId))
      .where(where),
  ]);
  return { rows: rows.map(({ row }) => row), total: counted[0]?.total ?? 0 };
}

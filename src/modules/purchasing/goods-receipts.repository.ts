import type { GoodsReceiptStatus } from "@supershop/shared";
import { and, asc, desc, eq, gte, ilike, inArray, lte, or, sql, type SQL } from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import {
  branches,
  files,
  goodsReceiptAttachments,
  goodsReceiptItems,
  goodsReceipts,
  purchaseOrders,
  suppliers,
  variantBranch,
  variantCosts,
} from "../../db/schema";
import { likePattern, pageWindow } from "../../lib/pagination";

export type GoodsReceiptRow = typeof goodsReceipts.$inferSelect;
export type GoodsReceiptItemRow = typeof goodsReceiptItems.$inferSelect;

export async function findReceipt(
  database: DbOrTx,
  id: string,
): Promise<GoodsReceiptRow | undefined> {
  const [row] = await database.select().from(goodsReceipts).where(eq(goodsReceipts.id, id));
  return row;
}

/** Locks the receipt until the transaction ends: it is posted, edited or deleted exactly once. */
export async function lockReceipt(tx: Tx, id: string): Promise<GoodsReceiptRow | undefined> {
  const [row] = await tx.select().from(goodsReceipts).where(eq(goodsReceipts.id, id)).for("update");
  return row;
}

/**
 * Serialises the posting of receipts carrying one supplier invoice number (PUR-08), then finds
 * another posted receipt of that supplier with the same number (case and spaces at the ends
 * ignored). The partial unique index `goods_receipts_supplier_invoice_uq` backs this up.
 */
export async function lockPostedInvoice(
  tx: Tx,
  supplierId: string,
  supplierInvoiceNo: string,
  exceptId: string,
): Promise<{ id: string; number: string | null } | undefined> {
  const key = `goods_receipts.invoice:${supplierId}:${supplierInvoiceNo.trim().toLowerCase()}`;
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`);
  const [row] = await tx
    .select({ id: goodsReceipts.id, number: goodsReceipts.number })
    .from(goodsReceipts)
    .where(
      and(
        eq(goodsReceipts.supplierId, supplierId),
        eq(goodsReceipts.status, "posted"),
        sql`lower(btrim(${goodsReceipts.supplierInvoiceNo})) = ${supplierInvoiceNo.trim().toLowerCase()}`,
        sql`${goodsReceipts.id} <> ${exceptId}`,
      ),
    )
    .limit(1);
  return row;
}

export function receiptItems(database: DbOrTx, receiptId: string): Promise<GoodsReceiptItemRow[]> {
  return database
    .select()
    .from(goodsReceiptItems)
    .where(eq(goodsReceiptItems.goodsReceiptId, receiptId))
    .orderBy(asc(goodsReceiptItems.lineNo));
}

export async function findReceiptItems(
  database: DbOrTx,
  itemIds: readonly string[],
): Promise<GoodsReceiptItemRow[]> {
  if (itemIds.length === 0) return [];
  return database
    .select()
    .from(goodsReceiptItems)
    .where(inArray(goodsReceiptItems.id, [...new Set(itemIds)]));
}

/** Locks receipt lines in id order (purchase returns raise `returned_milli` under this lock). */
export async function lockReceiptItems(
  tx: Tx,
  itemIds: readonly string[],
): Promise<GoodsReceiptItemRow[]> {
  if (itemIds.length === 0) return [];
  return tx
    .select()
    .from(goodsReceiptItems)
    .where(inArray(goodsReceiptItems.id, [...new Set(itemIds)]))
    .orderBy(asc(goodsReceiptItems.id))
    .for("update");
}

export async function setReturned(tx: Tx, itemId: string, returnedMilli: number): Promise<void> {
  await tx
    .update(goodsReceiptItems)
    .set({ returnedMilli, updatedAt: new Date() })
    .where(eq(goodsReceiptItems.id, itemId));
}

export async function insertReceipt(
  tx: Tx,
  row: typeof goodsReceipts.$inferInsert,
  items: readonly (typeof goodsReceiptItems.$inferInsert)[],
): Promise<GoodsReceiptRow> {
  const [receipt] = await tx.insert(goodsReceipts).values(row).returning();
  if (!receipt) throw new Error("goods receipt insert returned nothing");
  await tx.insert(goodsReceiptItems).values([...items]);
  return receipt;
}

export async function updateReceipt(
  tx: Tx,
  id: string,
  patch: Partial<typeof goodsReceipts.$inferInsert>,
): Promise<GoodsReceiptRow> {
  const [receipt] = await tx
    .update(goodsReceipts)
    .set(patch)
    .where(eq(goodsReceipts.id, id))
    .returning();
  if (!receipt) throw new Error("goods receipt update returned nothing");
  return receipt;
}

/** Replaces the lines of a draft (the delete guard allows it only while it is a draft). */
export async function replaceItems(
  tx: Tx,
  receiptId: string,
  items: readonly (typeof goodsReceiptItems.$inferInsert)[],
): Promise<void> {
  await tx.delete(goodsReceiptItems).where(eq(goodsReceiptItems.goodsReceiptId, receiptId));
  await tx.insert(goodsReceiptItems).values([...items]);
}

/** What posting writes back on a line: its stock value and the batch it created. */
export async function setItemPosted(
  tx: Tx,
  itemId: string,
  posted: { netValuePaisa: number; batchId: string | null },
): Promise<void> {
  await tx
    .update(goodsReceiptItems)
    .set({ ...posted, updatedAt: new Date() })
    .where(eq(goodsReceiptItems.id, itemId));
}

export async function deleteReceipt(tx: Tx, id: string): Promise<void> {
  await tx.delete(goodsReceiptAttachments).where(eq(goodsReceiptAttachments.goodsReceiptId, id));
  await tx.delete(goodsReceiptItems).where(eq(goodsReceiptItems.goodsReceiptId, id));
  await tx.delete(goodsReceipts).where(eq(goodsReceipts.id, id));
}

// ---------------------------------------------------------------------------------------------
// Attachments (PUR-09)

export function attachments(database: DbOrTx, receiptId: string) {
  return database
    .select({ file: files })
    .from(goodsReceiptAttachments)
    .innerJoin(files, eq(files.id, goodsReceiptAttachments.fileId))
    .where(eq(goodsReceiptAttachments.goodsReceiptId, receiptId))
    .orderBy(asc(goodsReceiptAttachments.createdAt), asc(goodsReceiptAttachments.fileId));
}

export async function hasAttachment(
  database: DbOrTx,
  receiptId: string,
  fileId: string,
): Promise<boolean> {
  const [row] = await database
    .select({ fileId: goodsReceiptAttachments.fileId })
    .from(goodsReceiptAttachments)
    .where(
      and(
        eq(goodsReceiptAttachments.goodsReceiptId, receiptId),
        eq(goodsReceiptAttachments.fileId, fileId),
      ),
    );
  return row !== undefined;
}

export async function insertAttachment(
  tx: Tx,
  row: typeof goodsReceiptAttachments.$inferInsert,
): Promise<void> {
  await tx.insert(goodsReceiptAttachments).values(row);
}

export async function deleteAttachment(tx: Tx, receiptId: string, fileId: string): Promise<void> {
  await tx
    .delete(goodsReceiptAttachments)
    .where(
      and(
        eq(goodsReceiptAttachments.goodsReceiptId, receiptId),
        eq(goodsReceiptAttachments.fileId, fileId),
      ),
    );
}

// ---------------------------------------------------------------------------------------------
// What the warnings compare against (PUR-06)

/** Current average and last cost of the SKUs in the branch. */
export async function variantCostsOf(
  database: DbOrTx,
  branchId: string,
  variantIds: readonly string[],
): Promise<Map<string, { avgCostPaisa: number; lastCostPaisa: number | null }>> {
  if (variantIds.length === 0) return new Map();
  const rows = await database
    .select({
      variantId: variantCosts.variantId,
      avgCostPaisa: variantCosts.avgCostPaisa,
      lastCostPaisa: variantCosts.lastCostPaisa,
    })
    .from(variantCosts)
    .where(
      and(
        eq(variantCosts.branchId, branchId),
        inArray(variantCosts.variantId, [...new Set(variantIds)]),
      ),
    );
  return new Map(rows.map((row) => [row.variantId, row]));
}

/** Branch price overrides of the SKUs (the base price applies where there is none). */
export async function branchPrices(
  database: DbOrTx,
  branchId: string,
  variantIds: readonly string[],
): Promise<Map<string, number>> {
  if (variantIds.length === 0) return new Map();
  const rows = await database
    .select({ variantId: variantBranch.variantId, pricePaisa: variantBranch.pricePaisa })
    .from(variantBranch)
    .where(
      and(
        eq(variantBranch.branchId, branchId),
        inArray(variantBranch.variantId, [...new Set(variantIds)]),
      ),
    );
  const prices = new Map<string, number>();
  for (const row of rows) if (row.pricePaisa !== null) prices.set(row.variantId, row.pricePaisa);
  return prices;
}

export async function orderRef(database: DbOrTx, orderId: string | null) {
  if (!orderId) return null;
  const [row] = await database
    .select({ id: purchaseOrders.id, number: purchaseOrders.number })
    .from(purchaseOrders)
    .where(eq(purchaseOrders.id, orderId));
  return row ?? null;
}

// ---------------------------------------------------------------------------------------------
// List

export interface ReceiptListFilters {
  readonly branchIds: readonly string[] | "all";
  readonly status?: GoodsReceiptStatus | undefined;
  readonly supplierId?: string | undefined;
  readonly purchaseOrderId?: string | undefined;
  readonly from?: string | undefined;
  readonly to?: string | undefined;
  readonly q?: string | undefined;
}

export interface ReceiptListPage {
  readonly page: number;
  readonly pageSize: number;
  readonly sort: {
    readonly field: "createdAt" | "businessDate" | "number";
    readonly direction: "asc" | "desc";
  };
}

export async function listReceipts(
  database: DbOrTx,
  filters: ReceiptListFilters,
  page: ReceiptListPage,
) {
  if (filters.branchIds !== "all" && filters.branchIds.length === 0) return { rows: [], total: 0 };
  const conditions: (SQL | undefined)[] = [];
  if (filters.branchIds !== "all") {
    conditions.push(inArray(goodsReceipts.branchId, [...filters.branchIds]));
  }
  if (filters.status) conditions.push(eq(goodsReceipts.status, filters.status));
  if (filters.supplierId) conditions.push(eq(goodsReceipts.supplierId, filters.supplierId));
  if (filters.purchaseOrderId) {
    conditions.push(eq(goodsReceipts.purchaseOrderId, filters.purchaseOrderId));
  }
  if (filters.from) conditions.push(gte(goodsReceipts.businessDate, filters.from));
  if (filters.to) conditions.push(lte(goodsReceipts.businessDate, filters.to));
  if (filters.q) {
    const pattern = likePattern(filters.q);
    conditions.push(
      or(
        ilike(goodsReceipts.number, pattern),
        ilike(goodsReceipts.supplierInvoiceNo, pattern),
        ilike(suppliers.name, pattern),
        ilike(suppliers.code, pattern),
      ),
    );
  }
  const where = and(...conditions);
  const column = {
    createdAt: goodsReceipts.createdAt,
    businessDate: goodsReceipts.businessDate,
    number: goodsReceipts.number,
  }[page.sort.field];
  const direction = page.sort.direction === "asc" ? asc : desc;
  const { limit, offset } = pageWindow(page);
  const [rows, counted] = await Promise.all([
    database
      .select({
        receipt: goodsReceipts,
        supplier: { id: suppliers.id, code: suppliers.code, name: suppliers.name },
        branch: { id: branches.id, code: branches.code, name: branches.name },
        orderNumber: purchaseOrders.number,
        lineCount: sql<number>`(select count(*)::int from goods_receipt_items i where i.goods_receipt_id = ${goodsReceipts.id})`,
      })
      .from(goodsReceipts)
      .innerJoin(suppliers, eq(suppliers.id, goodsReceipts.supplierId))
      .innerJoin(branches, eq(branches.id, goodsReceipts.branchId))
      .leftJoin(purchaseOrders, eq(purchaseOrders.id, goodsReceipts.purchaseOrderId))
      .where(where)
      .orderBy(direction(column), direction(goodsReceipts.id))
      .limit(limit)
      .offset(offset),
    database
      .select({ total: sql<number>`count(*)::int` })
      .from(goodsReceipts)
      .innerJoin(suppliers, eq(suppliers.id, goodsReceipts.supplierId))
      .where(where),
  ]);
  return { rows, total: counted[0]?.total ?? 0 };
}

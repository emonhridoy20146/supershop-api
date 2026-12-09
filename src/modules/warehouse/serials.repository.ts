import type { SerialEvent, SerialStatus } from "@supershop/shared";
import { and, asc, count, desc, eq, gte, inArray, lt, or, sql, type SQL } from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import {
  customers,
  goodsReceiptItems,
  goodsReceipts,
  products,
  saleItems,
  sales,
  serialEvents,
  serials,
  suppliers,
  variants,
} from "../../db/schema";
import { newId } from "../../lib/ids";
import { pageWindow } from "../../lib/pagination";
import { openPhone } from "../customers/sealed";

export type SerialRow = typeof serials.$inferSelect;

/** Serial tracking and warranty of each variant's product. */
export async function trackingOf(database: DbOrTx, variantIds: readonly string[]) {
  if (variantIds.length === 0) {
    return new Map<string, { trackSerial: boolean; warrantyMonths: number | null; sku: string }>();
  }
  const rows = await database
    .select({
      variantId: variants.id,
      sku: variants.sku,
      trackSerial: products.trackSerial,
      warrantyMonths: products.warrantyMonths,
    })
    .from(variants)
    .innerJoin(products, eq(products.id, variants.productId))
    .where(inArray(variants.id, [...new Set(variantIds)]));
  return new Map(rows.map((row) => [row.variantId, row]));
}

export async function findBySerials(
  database: DbOrTx,
  variantId: string,
  serialNos: readonly string[],
): Promise<SerialRow[]> {
  if (serialNos.length === 0) return [];
  return database
    .select()
    .from(serials)
    .where(and(eq(serials.variantId, variantId), inArray(serials.serialNo, [...serialNos])))
    .for("update");
}

export async function findSerial(database: DbOrTx, id: string) {
  const [row] = await database.select().from(serials).where(eq(serials.id, id));
  return row;
}

export async function lockSerial(tx: Tx, id: string) {
  const [row] = await tx.select().from(serials).where(eq(serials.id, id)).for("update");
  return row;
}

export async function insertSerials(tx: Tx, rows: (typeof serials.$inferInsert)[]) {
  if (rows.length === 0) return [];
  return tx.insert(serials).values(rows).returning();
}

export async function updateSerial(
  tx: Tx,
  id: string,
  changes: Partial<typeof serials.$inferInsert>,
): Promise<SerialRow> {
  const [row] = await tx
    .update(serials)
    .set({ ...changes, updatedAt: new Date() })
    .where(eq(serials.id, id))
    .returning();
  if (!row) throw new Error("serial update returned nothing");
  return row;
}

export async function insertEvents(
  tx: Tx,
  rows: readonly {
    serialId: string;
    event: SerialEvent;
    branchId: string;
    refType: string | null;
    refId: string | null;
    note?: string | null;
    createdBy: string | null;
  }[],
): Promise<void> {
  if (rows.length === 0) return;
  const at = new Date();
  await tx
    .insert(serialEvents)
    .values(rows.map((row) => ({ id: newId(), note: null, ...row, at })));
}

export async function eventsOf(database: DbOrTx, serialId: string) {
  return database
    .select()
    .from(serialEvents)
    .where(eq(serialEvents.serialId, serialId))
    .orderBy(asc(serialEvents.at), asc(serialEvents.id));
}

/** Serials of a variant physically at a branch: in stock, or returned and held. */
export async function inStockCount(database: DbOrTx, variantId: string, branchId: string) {
  const [row] = await database
    .select({ n: count() })
    .from(serials)
    .where(
      and(
        eq(serials.variantId, variantId),
        eq(serials.branchId, branchId),
        inArray(serials.status, ["in_stock", "returned"]),
      ),
    );
  return row?.n ?? 0;
}

/** Serials sold on these sale lines. */
export async function soldOnItems(database: DbOrTx, saleItemIds: readonly string[]) {
  if (saleItemIds.length === 0) return [];
  return database
    .select()
    .from(serials)
    .where(inArray(serials.saleItemId, [...saleItemIds]))
    .orderBy(asc(serials.serialNo));
}

export async function listSerials(
  database: DbOrTx,
  filters: {
    scope: ReadonlySet<string> | "all";
    branchId?: string | undefined;
    variantId?: string | undefined;
    status?: SerialStatus | undefined;
    inWarranty?: boolean | undefined;
    today: string;
    q?: string | undefined;
  },
  page: {
    page: number;
    pageSize: number;
    sort: { field: "serialNo" | "createdAt" | "soldOn"; direction: "asc" | "desc" };
  },
): Promise<{ rows: SerialRow[]; total: number }> {
  const conditions: (SQL | undefined)[] = [];
  if (filters.scope !== "all") {
    if (filters.scope.size === 0) return { rows: [], total: 0 };
    conditions.push(inArray(serials.branchId, [...filters.scope]));
  }
  if (filters.branchId) conditions.push(eq(serials.branchId, filters.branchId));
  if (filters.variantId) conditions.push(eq(serials.variantId, filters.variantId));
  if (filters.status) conditions.push(eq(serials.status, filters.status));
  if (filters.inWarranty !== undefined) {
    conditions.push(eq(serials.status, "sold"));
    conditions.push(
      filters.inWarranty
        ? gte(serials.warrantyUntil, filters.today)
        : or(lt(serials.warrantyUntil, filters.today), sql`${serials.warrantyUntil} is null`),
    );
  }
  if (filters.q) conditions.push(sql`${serials.serialNo} ilike ${`%${filters.q.toUpperCase()}%`}`);
  const where = and(...conditions);
  const column =
    page.sort.field === "serialNo"
      ? serials.serialNo
      : page.sort.field === "soldOn"
        ? serials.soldOn
        : serials.createdAt;
  const { limit, offset } = pageWindow(page);
  const [rows, [total]] = await Promise.all([
    database
      .select()
      .from(serials)
      .where(where)
      .orderBy(page.sort.direction === "asc" ? asc(column) : desc(column), asc(serials.id))
      .limit(limit)
      .offset(offset),
    database.select({ n: count() }).from(serials).where(where),
  ]);
  return { rows, total: total?.n ?? 0 };
}

/** Receipt facts of the serials' receipt lines. */
export async function receiptFacts(database: DbOrTx, itemIds: readonly (string | null)[]) {
  const wanted = [...new Set(itemIds.filter((id): id is string => id !== null))];
  if (wanted.length === 0) {
    return new Map<
      string,
      { receiptId: string; number: string | null; supplierName: string; receivedOn: string }
    >();
  }
  const rows = await database
    .select({
      itemId: goodsReceiptItems.id,
      receiptId: goodsReceipts.id,
      number: goodsReceipts.number,
      supplierName: suppliers.name,
      receivedOn: goodsReceipts.businessDate,
    })
    .from(goodsReceiptItems)
    .innerJoin(goodsReceipts, eq(goodsReceipts.id, goodsReceiptItems.goodsReceiptId))
    .innerJoin(suppliers, eq(suppliers.id, goodsReceipts.supplierId))
    .where(inArray(goodsReceiptItems.id, wanted));
  return new Map(rows.map((row) => [row.itemId, row]));
}

/** Sale facts of the serials' sale lines. */
export async function saleFacts(
  database: DbOrTx,
  keys: readonly { saleItemId: string | null; saleSoldAt: Date | null }[],
) {
  const wanted = keys.filter(
    (key): key is { saleItemId: string; saleSoldAt: Date } =>
      key.saleItemId !== null && key.saleSoldAt !== null,
  );
  if (wanted.length === 0) {
    return new Map<string, { saleId: string; invoiceNo: string; businessDate: string }>();
  }
  const rows = await database
    .select({
      itemId: saleItems.id,
      saleId: sales.id,
      invoiceNo: sales.invoiceNo,
      businessDate: sales.businessDate,
    })
    .from(saleItems)
    .innerJoin(sales, and(eq(sales.id, saleItems.saleId), eq(sales.soldAt, saleItems.soldAt)))
    .where(
      and(
        inArray(
          saleItems.id,
          wanted.map((key) => key.saleItemId),
        ),
        inArray(
          saleItems.soldAt,
          wanted.map((key) => key.saleSoldAt),
        ),
      ),
    );
  return new Map(rows.map((row) => [row.itemId, row]));
}

/** A sale with its lines and customer, for the warranty slip. */
export async function saleForSlip(database: DbOrTx, saleId: string) {
  const [sale] = await database
    .select({
      id: sales.id,
      soldAt: sales.soldAt,
      branchId: sales.branchId,
      invoiceNo: sales.invoiceNo,
      businessDate: sales.businessDate,
      customerName: customers.name,
      customerPhoneEnc: customers.phoneEnc,
    })
    .from(sales)
    .leftJoin(customers, eq(customers.id, sales.customerId))
    .where(eq(sales.id, saleId))
    .limit(1);
  if (!sale) return undefined;
  const { customerPhoneEnc, ...rest } = sale;
  const opened = { ...rest, customerPhone: openPhone(customerPhoneEnc) };
  const items = await database
    .select({ id: saleItems.id })
    .from(saleItems)
    .where(and(eq(saleItems.saleId, saleId), eq(saleItems.soldAt, sale.soldAt)));
  return { sale: opened, itemIds: items.map((item) => item.id) };
}

/** D-159 (Q-SER1): units of a SKU travelling with a transfer, locked. */
export function inTransitOf(tx: Tx, transferId: string, variantId: string) {
  return tx
    .select()
    .from(serials)
    .where(
      and(
        eq(serials.transferId, transferId),
        eq(serials.variantId, variantId),
        eq(serials.status, "in_transit"),
      ),
    )
    .orderBy(serials.serialNo)
    .for("update");
}

import type { PurchaseOrderStatus } from "@supershop/shared";
import { and, asc, desc, eq, gte, ilike, inArray, lte, or, sql, type SQL } from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import {
  branches,
  goodsReceipts,
  purchaseOrderItems,
  purchaseOrders,
  suppliers,
  units,
  variantPacks,
} from "../../db/schema";
import { likePattern, pageWindow } from "../../lib/pagination";

export type PurchaseOrderRow = typeof purchaseOrders.$inferSelect;
export type PurchaseOrderItemRow = typeof purchaseOrderItems.$inferSelect;

export async function findOrder(
  database: DbOrTx,
  id: string,
): Promise<PurchaseOrderRow | undefined> {
  const [row] = await database.select().from(purchaseOrders).where(eq(purchaseOrders.id, id));
  return row;
}

/** Locks the order row until the transaction ends: state changes run one at a time. */
export async function lockOrder(tx: Tx, id: string): Promise<PurchaseOrderRow | undefined> {
  const [row] = await tx
    .select()
    .from(purchaseOrders)
    .where(eq(purchaseOrders.id, id))
    .for("update");
  return row;
}

export async function findOrderByShareHash(
  database: DbOrTx,
  hash: string,
): Promise<PurchaseOrderRow | undefined> {
  const [row] = await database
    .select()
    .from(purchaseOrders)
    .where(eq(purchaseOrders.shareTokenHash, hash));
  return row;
}

export function orderItems(database: DbOrTx, orderId: string): Promise<PurchaseOrderItemRow[]> {
  return database
    .select()
    .from(purchaseOrderItems)
    .where(eq(purchaseOrderItems.purchaseOrderId, orderId))
    .orderBy(asc(purchaseOrderItems.lineNo));
}

/** Locks the order's lines in id order (receipts raise `received_milli` under this lock). */
export function lockOrderItems(tx: Tx, orderId: string): Promise<PurchaseOrderItemRow[]> {
  return tx
    .select()
    .from(purchaseOrderItems)
    .where(eq(purchaseOrderItems.purchaseOrderId, orderId))
    .orderBy(asc(purchaseOrderItems.id))
    .for("update");
}

export async function insertOrder(
  tx: Tx,
  row: typeof purchaseOrders.$inferInsert,
  items: readonly (typeof purchaseOrderItems.$inferInsert)[],
): Promise<PurchaseOrderRow> {
  const [order] = await tx.insert(purchaseOrders).values(row).returning();
  if (!order) throw new Error("purchase order insert returned nothing");
  await tx.insert(purchaseOrderItems).values([...items]);
  return order;
}

export async function updateOrder(
  tx: Tx,
  id: string,
  patch: Partial<typeof purchaseOrders.$inferInsert>,
): Promise<PurchaseOrderRow> {
  const [order] = await tx
    .update(purchaseOrders)
    .set(patch)
    .where(eq(purchaseOrders.id, id))
    .returning();
  if (!order) throw new Error("purchase order update returned nothing");
  return order;
}

/** Replaces the lines of a draft (the delete guard allows it only while the order is a draft). */
export async function replaceItems(
  tx: Tx,
  orderId: string,
  items: readonly (typeof purchaseOrderItems.$inferInsert)[],
): Promise<void> {
  await tx.delete(purchaseOrderItems).where(eq(purchaseOrderItems.purchaseOrderId, orderId));
  await tx.insert(purchaseOrderItems).values([...items]);
}

export async function deleteOrder(tx: Tx, id: string): Promise<void> {
  await tx.delete(purchaseOrderItems).where(eq(purchaseOrderItems.purchaseOrderId, id));
  await tx.delete(purchaseOrders).where(eq(purchaseOrders.id, id));
}

export async function setReceived(tx: Tx, itemId: string, receivedMilli: number): Promise<void> {
  await tx
    .update(purchaseOrderItems)
    .set({ receivedMilli, updatedAt: new Date() })
    .where(eq(purchaseOrderItems.id, itemId));
}

export interface PackRef {
  readonly id: string;
  readonly variantId: string;
  readonly unitCode: string;
  readonly factorMilli: number;
  readonly isActive: boolean;
}

export async function packsById(
  database: DbOrTx,
  packIds: readonly string[],
): Promise<Map<string, PackRef>> {
  if (packIds.length === 0) return new Map();
  const rows = await database
    .select({
      id: variantPacks.id,
      variantId: variantPacks.variantId,
      unitCode: units.code,
      factorMilli: variantPacks.factorMilli,
      isActive: variantPacks.isActive,
    })
    .from(variantPacks)
    .innerJoin(units, eq(units.id, variantPacks.unitId))
    .where(inArray(variantPacks.id, [...new Set(packIds)]));
  return new Map(rows.map((row) => [row.id, row]));
}

/** The receipts made against an order, oldest first. */
export function receiptsOfOrder(database: DbOrTx, orderId: string) {
  return database
    .select({
      id: goodsReceipts.id,
      number: goodsReceipts.number,
      status: goodsReceipts.status,
      businessDate: goodsReceipts.businessDate,
    })
    .from(goodsReceipts)
    .where(eq(goodsReceipts.purchaseOrderId, orderId))
    .orderBy(asc(goodsReceipts.createdAt), asc(goodsReceipts.id));
}

export interface OrderListFilters {
  readonly branchIds: readonly string[] | "all";
  readonly status?: PurchaseOrderStatus | undefined;
  readonly supplierId?: string | undefined;
  readonly from?: string | undefined;
  readonly to?: string | undefined;
  readonly q?: string | undefined;
}

export interface OrderListPage {
  readonly page: number;
  readonly pageSize: number;
  readonly sort: {
    readonly field: "createdAt" | "orderDate" | "expectedDate" | "number";
    readonly direction: "asc" | "desc";
  };
}

export async function listOrders(database: DbOrTx, filters: OrderListFilters, page: OrderListPage) {
  if (filters.branchIds !== "all" && filters.branchIds.length === 0) return { rows: [], total: 0 };
  const conditions: (SQL | undefined)[] = [];
  if (filters.branchIds !== "all") {
    conditions.push(inArray(purchaseOrders.branchId, [...filters.branchIds]));
  }
  if (filters.status) conditions.push(eq(purchaseOrders.status, filters.status));
  if (filters.supplierId) conditions.push(eq(purchaseOrders.supplierId, filters.supplierId));
  if (filters.from) conditions.push(gte(purchaseOrders.orderDate, filters.from));
  if (filters.to) conditions.push(lte(purchaseOrders.orderDate, filters.to));
  if (filters.q) {
    const pattern = likePattern(filters.q);
    conditions.push(
      or(
        ilike(purchaseOrders.number, pattern),
        ilike(suppliers.name, pattern),
        ilike(suppliers.code, pattern),
      ),
    );
  }
  const where = and(...conditions);
  const column = {
    createdAt: purchaseOrders.createdAt,
    orderDate: purchaseOrders.orderDate,
    expectedDate: purchaseOrders.expectedDate,
    number: purchaseOrders.number,
  }[page.sort.field];
  const direction = page.sort.direction === "asc" ? asc : desc;
  const { limit, offset } = pageWindow(page);
  const [rows, counted] = await Promise.all([
    database
      .select({
        order: purchaseOrders,
        supplier: { id: suppliers.id, code: suppliers.code, name: suppliers.name },
        branch: { id: branches.id, code: branches.code, name: branches.name },
        lineCount: sql<number>`(select count(*)::int from purchase_order_items i where i.purchase_order_id = ${purchaseOrders.id})`,
      })
      .from(purchaseOrders)
      .innerJoin(suppliers, eq(suppliers.id, purchaseOrders.supplierId))
      .innerJoin(branches, eq(branches.id, purchaseOrders.branchId))
      .where(where)
      .orderBy(direction(column), direction(purchaseOrders.id))
      .limit(limit)
      .offset(offset),
    database
      .select({ total: sql<number>`count(*)::int` })
      .from(purchaseOrders)
      .innerJoin(suppliers, eq(suppliers.id, purchaseOrders.supplierId))
      .where(where),
  ]);
  return { rows, total: counted[0]?.total ?? 0 };
}

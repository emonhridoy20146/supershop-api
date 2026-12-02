import type { AsnStatus } from "@supershop/shared";
import { and, asc, count, desc, eq, inArray, lte, ne, sql, type SQL } from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import { asnItems, asns, purchaseOrders, supplierDocuments } from "../../db/schema";
import { pageWindow } from "../../lib/pagination";

export type AsnRow = typeof asns.$inferSelect;
export type AsnItemRow = typeof asnItems.$inferSelect;
export type SupplierDocumentRow = typeof supplierDocuments.$inferSelect;

export async function findAsn(database: DbOrTx, id: string) {
  const [row] = await database.select().from(asns).where(eq(asns.id, id));
  return row;
}

export async function lockAsn(tx: Tx, id: string) {
  const [row] = await tx.select().from(asns).where(eq(asns.id, id)).for("update");
  return row;
}

export async function insertAsn(
  tx: Tx,
  row: typeof asns.$inferInsert,
  items: (typeof asnItems.$inferInsert)[],
) {
  await tx.insert(asns).values(row);
  await tx.insert(asnItems).values(items);
}

export async function updateAsn(tx: Tx, id: string, changes: Partial<typeof asns.$inferInsert>) {
  await tx.update(asns).set(changes).where(eq(asns.id, id));
}

export async function asnItemsOf(database: DbOrTx, ids: readonly string[]) {
  if (ids.length === 0) return [];
  return database
    .select()
    .from(asnItems)
    .where(inArray(asnItems.asnId, [...ids]))
    .orderBy(asc(asnItems.asnId), asc(asnItems.lineNo));
}

/** Units of each order line on ASNs still on their way (submitted, not yet received). */
export async function shippedOnAsns(tx: Tx, purchaseOrderId: string, exceptAsnId?: string) {
  const rows = await tx
    .select({
      itemId: asnItems.purchaseOrderItemId,
      qty: sql<string>`sum(${asnItems.qtyMilli})`,
    })
    .from(asnItems)
    .innerJoin(asns, eq(asns.id, asnItems.asnId))
    .where(
      and(
        eq(asns.purchaseOrderId, purchaseOrderId),
        eq(asns.status, "submitted"),
        exceptAsnId ? ne(asns.id, exceptAsnId) : undefined,
      ),
    )
    .groupBy(asnItems.purchaseOrderItemId);
  return new Map(
    rows.flatMap((row) => (row.itemId ? [[row.itemId, Number(row.qty)] as const] : [])),
  );
}

export async function listAsns(
  database: DbOrTx,
  filters: {
    scope: ReadonlySet<string> | "all";
    supplierId?: string | undefined;
    branchId?: string | undefined;
    status?: AsnStatus | undefined;
    purchaseOrderId?: string | undefined;
  },
  page: { page: number; pageSize: number },
) {
  const conditions: (SQL | undefined)[] = [];
  if (filters.scope !== "all") {
    if (filters.scope.size === 0) return { rows: [], total: 0 };
    conditions.push(
      inArray(
        asns.purchaseOrderId,
        database
          .select({ id: purchaseOrders.id })
          .from(purchaseOrders)
          .where(inArray(purchaseOrders.branchId, [...filters.scope])),
      ),
    );
  }
  if (filters.branchId) {
    conditions.push(
      inArray(
        asns.purchaseOrderId,
        database
          .select({ id: purchaseOrders.id })
          .from(purchaseOrders)
          .where(eq(purchaseOrders.branchId, filters.branchId)),
      ),
    );
  }
  if (filters.supplierId) conditions.push(eq(asns.supplierId, filters.supplierId));
  if (filters.status) conditions.push(eq(asns.status, filters.status));
  if (filters.purchaseOrderId) conditions.push(eq(asns.purchaseOrderId, filters.purchaseOrderId));
  const where = and(...conditions);
  const { limit, offset } = pageWindow(page);
  const [rows, [total]] = await Promise.all([
    database
      .select()
      .from(asns)
      .where(where)
      .orderBy(desc(asns.submittedAt), asc(asns.id))
      .limit(limit)
      .offset(offset),
    database.select({ n: count() }).from(asns).where(where),
  ]);
  return { rows, total: total?.n ?? 0 };
}

/** SRM-07: a posted receipt marks the ASNs it was made from as received. */
export async function markAsnsReceived(tx: Tx, goodsReceiptId: string): Promise<void> {
  await tx
    .update(asns)
    .set({ status: "received" })
    .where(and(eq(asns.goodsReceiptId, goodsReceiptId), eq(asns.status, "submitted")));
}

// Documents (SRM-10) ----------------------------------------------------------------------------

export async function findDocument(database: DbOrTx, id: string) {
  const [row] = await database.select().from(supplierDocuments).where(eq(supplierDocuments.id, id));
  return row;
}

export async function insertDocument(tx: Tx, row: typeof supplierDocuments.$inferInsert) {
  const [inserted] = await tx.insert(supplierDocuments).values(row).returning();
  if (!inserted) throw new Error("document insert returned nothing");
  return inserted;
}

export async function deactivateDocument(tx: Tx, id: string) {
  await tx.update(supplierDocuments).set({ isActive: false }).where(eq(supplierDocuments.id, id));
}

export async function documentsOf(
  database: DbOrTx,
  supplierId: string,
  status: "active" | "inactive" | "all",
) {
  return database
    .select()
    .from(supplierDocuments)
    .where(
      and(
        eq(supplierDocuments.supplierId, supplierId),
        status === "all" ? undefined : eq(supplierDocuments.isActive, status === "active"),
      ),
    )
    .orderBy(asc(supplierDocuments.expiresOn), asc(supplierDocuments.title));
}

/** Active documents expiring on or before a day (expired ones included). */
export async function expiringBy(database: DbOrTx, day: string) {
  return database
    .select()
    .from(supplierDocuments)
    .where(
      and(
        eq(supplierDocuments.isActive, true),
        sql`${supplierDocuments.expiresOn} is not null`,
        lte(supplierDocuments.expiresOn, day),
      ),
    )
    .orderBy(asc(supplierDocuments.expiresOn));
}

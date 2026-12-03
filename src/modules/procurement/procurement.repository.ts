import type { RequisitionStatus, RfqStatus, SupplierPriceListStatus } from "@supershop/shared";
import { and, asc, count, desc, eq, inArray, lte, sql, type SQL } from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import {
  purchaseOrders,
  quotationItems,
  quotations,
  requisitionItems,
  requisitions,
  rfqItems,
  rfqs,
  rfqSuppliers,
  supplierPriceListItems,
  supplierPriceLists,
  supplierProducts,
  variantCosts,
} from "../../db/schema";
import { newId } from "../../lib/ids";
import { pageWindow } from "../../lib/pagination";

export type RequisitionRow = typeof requisitions.$inferSelect;
export type RequisitionItemRow = typeof requisitionItems.$inferSelect;
export type RfqRow = typeof rfqs.$inferSelect;
export type PriceListRow = typeof supplierPriceLists.$inferSelect;

type Scope = ReadonlySet<string> | "all";
interface Page<S extends string> {
  page: number;
  pageSize: number;
  sort: { field: S; direction: "asc" | "desc" };
}
const order = (direction: "asc" | "desc") => (direction === "asc" ? asc : desc);

// Requisitions ---------------------------------------------------------------------------------

export async function findRequisition(database: DbOrTx, id: string) {
  const [row] = await database.select().from(requisitions).where(eq(requisitions.id, id));
  return row;
}

export async function lockRequisition(tx: Tx, id: string) {
  const [row] = await tx.select().from(requisitions).where(eq(requisitions.id, id)).for("update");
  return row;
}

export async function insertRequisition(
  tx: Tx,
  row: typeof requisitions.$inferInsert,
  items: (typeof requisitionItems.$inferInsert)[],
) {
  await tx.insert(requisitions).values(row);
  await tx.insert(requisitionItems).values(items);
}

export async function updateRequisition(
  tx: Tx,
  id: string,
  changes: Partial<typeof requisitions.$inferInsert>,
) {
  const [row] = await tx
    .update(requisitions)
    .set({ ...changes, updatedAt: new Date() })
    .where(eq(requisitions.id, id))
    .returning();
  if (!row) throw new Error("requisition update returned nothing");
  return row;
}

export async function replaceRequisitionItems(
  tx: Tx,
  id: string,
  items: (typeof requisitionItems.$inferInsert)[],
) {
  await tx.delete(requisitionItems).where(eq(requisitionItems.requisitionId, id));
  await tx.insert(requisitionItems).values(items);
}

export async function updateRequisitionItem(
  tx: Tx,
  id: string,
  changes: Partial<typeof requisitionItems.$inferInsert>,
) {
  await tx.update(requisitionItems).set(changes).where(eq(requisitionItems.id, id));
}

export async function requisitionItemsOf(database: DbOrTx, ids: readonly string[]) {
  if (ids.length === 0) return [];
  return database
    .select()
    .from(requisitionItems)
    .where(inArray(requisitionItems.requisitionId, [...ids]))
    .orderBy(asc(requisitionItems.requisitionId), asc(requisitionItems.lineNo));
}

export async function orderNumbers(database: DbOrTx, ids: readonly (string | null)[]) {
  const wanted = [...new Set(ids.filter((id): id is string => id !== null))];
  if (wanted.length === 0) return new Map<string, string | null>();
  const rows = await database
    .select({ id: purchaseOrders.id, number: purchaseOrders.number })
    .from(purchaseOrders)
    .where(inArray(purchaseOrders.id, wanted));
  return new Map(rows.map((row) => [row.id, row.number]));
}

export async function listRequisitions(
  database: DbOrTx,
  filters: {
    scope: Scope;
    branchId?: string | undefined;
    status?: RequisitionStatus | undefined;
    toOrder?: boolean | undefined;
    q?: string | undefined;
  },
  page: Page<"createdAt" | "number" | "neededBy">,
) {
  const conditions: (SQL | undefined)[] = [];
  if (filters.scope !== "all") {
    if (filters.scope.size === 0) return { rows: [], total: 0 };
    conditions.push(inArray(requisitions.branchId, [...filters.scope]));
  }
  if (filters.branchId) conditions.push(eq(requisitions.branchId, filters.branchId));
  if (filters.status) conditions.push(eq(requisitions.status, filters.status));
  if (filters.toOrder !== undefined) {
    const open = sql`exists (select 1 from ${requisitionItems} ri where ri.requisition_id = ${requisitions.id}
      and ri.approved_milli > 0 and ri.purchase_order_id is null)`;
    conditions.push(
      filters.toOrder
        ? and(eq(requisitions.status, "approved"), open)
        : sql`not (${requisitions.status} = 'approved' and ${open})`,
    );
  }
  if (filters.q) conditions.push(sql`${requisitions.number} ilike ${`%${filters.q}%`}`);
  const where = and(...conditions);
  const column = {
    createdAt: requisitions.createdAt,
    number: requisitions.number,
    neededBy: requisitions.neededBy,
  }[page.sort.field];
  const { limit, offset } = pageWindow(page);
  const [rows, [total]] = await Promise.all([
    database
      .select()
      .from(requisitions)
      .where(where)
      .orderBy(order(page.sort.direction)(column), asc(requisitions.id))
      .limit(limit)
      .offset(offset),
    database.select({ n: count() }).from(requisitions).where(where),
  ]);
  return { rows, total: total?.n ?? 0 };
}

/** The preferred active supplier of each SKU. */
export async function preferredSuppliers(database: DbOrTx, variantIds: readonly string[]) {
  if (variantIds.length === 0) return new Map<string, string>();
  const rows = await database
    .select({ variantId: supplierProducts.variantId, supplierId: supplierProducts.supplierId })
    .from(supplierProducts)
    .where(
      and(
        inArray(supplierProducts.variantId, [...new Set(variantIds)]),
        eq(supplierProducts.isPreferred, true),
        eq(supplierProducts.isActive, true),
      ),
    );
  return new Map(rows.map((row) => [row.variantId, row.supplierId]));
}

// Costs (SRM-11) --------------------------------------------------------------------------------

/**
 * The cost to expect per SKU from a supplier on a day: the newest approved price list in force,
 * else the supplier's last cost.
 */
export async function expectedCosts(
  database: DbOrTx,
  supplierId: string,
  variantIds: readonly string[] | null,
  on: string,
) {
  const listed = await database
    .selectDistinctOn([supplierPriceListItems.variantId], {
      variantId: supplierPriceListItems.variantId,
      costPaisa: supplierPriceListItems.costPaisa,
      priceListId: supplierPriceLists.id,
      effectiveFrom: supplierPriceLists.effectiveFrom,
    })
    .from(supplierPriceListItems)
    .innerJoin(supplierPriceLists, eq(supplierPriceLists.id, supplierPriceListItems.priceListId))
    .where(
      and(
        eq(supplierPriceLists.supplierId, supplierId),
        eq(supplierPriceLists.status, "approved"),
        lte(supplierPriceLists.effectiveFrom, on),
        variantIds ? inArray(supplierPriceListItems.variantId, [...variantIds]) : undefined,
      ),
    )
    .orderBy(
      supplierPriceListItems.variantId,
      desc(supplierPriceLists.effectiveFrom),
      desc(supplierPriceLists.decidedAt),
    );
  const last = await database
    .select({ variantId: supplierProducts.variantId, costPaisa: supplierProducts.lastCostPaisa })
    .from(supplierProducts)
    .where(
      and(
        eq(supplierProducts.supplierId, supplierId),
        sql`${supplierProducts.lastCostPaisa} is not null`,
        variantIds ? inArray(supplierProducts.variantId, [...variantIds]) : undefined,
      ),
    );
  const out = new Map<
    string,
    {
      costPaisa: number;
      source: "price_list" | "last_cost";
      priceListId: string | null;
      effectiveFrom: string | null;
    }
  >();
  for (const row of last) {
    if (row.costPaisa !== null) {
      out.set(row.variantId, {
        costPaisa: row.costPaisa,
        source: "last_cost",
        priceListId: null,
        effectiveFrom: null,
      });
    }
  }
  for (const row of listed) {
    out.set(row.variantId, {
      costPaisa: row.costPaisa,
      source: "price_list",
      priceListId: row.priceListId,
      effectiveFrom: row.effectiveFrom,
    });
  }
  return out;
}

/** The last cost paid for each SKU anywhere (highest average is not wanted; the newest). */
export async function lastCostsAnywhere(database: DbOrTx, variantIds: readonly string[]) {
  if (variantIds.length === 0) return new Map<string, number>();
  const rows = await database
    .selectDistinctOn([variantCosts.variantId], {
      variantId: variantCosts.variantId,
      lastCostPaisa: variantCosts.lastCostPaisa,
    })
    .from(variantCosts)
    .where(
      and(
        inArray(variantCosts.variantId, [...variantIds]),
        sql`${variantCosts.lastCostPaisa} is not null`,
      ),
    )
    .orderBy(variantCosts.variantId, desc(variantCosts.updatedAt));
  return new Map(rows.map((row) => [row.variantId, row.lastCostPaisa ?? 0]));
}

// RFQs -------------------------------------------------------------------------------------------

export async function findRfq(database: DbOrTx, id: string) {
  const [row] = await database.select().from(rfqs).where(eq(rfqs.id, id));
  return row;
}

export async function lockRfq(tx: Tx, id: string) {
  const [row] = await tx.select().from(rfqs).where(eq(rfqs.id, id)).for("update");
  return row;
}

export async function insertRfq(tx: Tx, row: typeof rfqs.$inferInsert) {
  await tx.insert(rfqs).values(row);
}

export async function updateRfq(tx: Tx, id: string, changes: Partial<typeof rfqs.$inferInsert>) {
  const [row] = await tx
    .update(rfqs)
    .set({ ...changes, updatedAt: new Date() })
    .where(eq(rfqs.id, id))
    .returning();
  if (!row) throw new Error("rfq update returned nothing");
  return row;
}

export async function replaceRfqLines(
  tx: Tx,
  rfqId: string,
  items: (typeof rfqItems.$inferInsert)[] | null,
  supplierIds: readonly string[] | null,
) {
  if (items) {
    await tx.delete(rfqItems).where(eq(rfqItems.rfqId, rfqId));
    await tx.insert(rfqItems).values(items);
  }
  if (supplierIds) {
    await tx.delete(rfqSuppliers).where(eq(rfqSuppliers.rfqId, rfqId));
    await tx
      .insert(rfqSuppliers)
      .values(supplierIds.map((supplierId) => ({ id: newId(), rfqId, supplierId })));
  }
}

export async function rfqItemsOf(database: DbOrTx, rfqIds: readonly string[]) {
  if (rfqIds.length === 0) return [];
  return database
    .select()
    .from(rfqItems)
    .where(inArray(rfqItems.rfqId, [...rfqIds]))
    .orderBy(asc(rfqItems.rfqId), asc(rfqItems.lineNo));
}

export async function rfqSuppliersOf(database: DbOrTx, rfqIds: readonly string[]) {
  if (rfqIds.length === 0) return [];
  return database
    .select()
    .from(rfqSuppliers)
    .where(inArray(rfqSuppliers.rfqId, [...rfqIds]))
    .orderBy(asc(rfqSuppliers.invitedAt), asc(rfqSuppliers.id));
}

export async function quotationsOf(database: DbOrTx, rfqIds: readonly string[]) {
  if (rfqIds.length === 0) return [];
  return database
    .select()
    .from(quotations)
    .where(inArray(quotations.rfqId, [...rfqIds]));
}

export async function quotationItemsOf(database: DbOrTx, quotationIds: readonly string[]) {
  if (quotationIds.length === 0) return [];
  return database
    .select()
    .from(quotationItems)
    .where(inArray(quotationItems.quotationId, [...quotationIds]));
}

/** Replaces a supplier's quotation for an RFQ. */
export async function saveQuotation(
  tx: Tx,
  row: typeof quotations.$inferInsert,
  items: (typeof quotationItems.$inferInsert)[],
) {
  const [existing] = await tx
    .select({ id: quotations.id })
    .from(quotations)
    .where(and(eq(quotations.rfqId, row.rfqId), eq(quotations.supplierId, row.supplierId)));
  if (existing) {
    await tx.delete(quotationItems).where(eq(quotationItems.quotationId, existing.id));
    await tx.delete(quotations).where(eq(quotations.id, existing.id));
  }
  await tx.insert(quotations).values(row);
  await tx.insert(quotationItems).values(items);
}

export async function markAwarded(tx: Tx, quotationItemIds: readonly string[]) {
  if (quotationItemIds.length === 0) return;
  await tx
    .update(quotationItems)
    .set({ awarded: true })
    .where(inArray(quotationItems.id, [...quotationItemIds]));
}

export async function listRfqs(
  database: DbOrTx,
  filters: {
    scope: Scope;
    branchId?: string | undefined;
    status?: RfqStatus | undefined;
    supplierId?: string | undefined;
    q?: string | undefined;
  },
  page: Page<"createdAt" | "number" | "deadline">,
) {
  const conditions: (SQL | undefined)[] = [];
  if (filters.scope !== "all") {
    if (filters.scope.size === 0) return { rows: [], total: 0 };
    conditions.push(inArray(rfqs.branchId, [...filters.scope]));
  }
  if (filters.branchId) conditions.push(eq(rfqs.branchId, filters.branchId));
  if (filters.status) conditions.push(eq(rfqs.status, filters.status));
  if (filters.supplierId) {
    conditions.push(
      sql`exists (select 1 from ${rfqSuppliers} rs where rs.rfq_id = ${rfqs.id} and rs.supplier_id = ${filters.supplierId})`,
    );
  }
  if (filters.q) conditions.push(sql`${rfqs.number} ilike ${`%${filters.q}%`}`);
  const where = and(...conditions);
  const column = { createdAt: rfqs.createdAt, number: rfqs.number, deadline: rfqs.deadline }[
    page.sort.field
  ];
  const { limit, offset } = pageWindow(page);
  const [rows, [total]] = await Promise.all([
    database
      .select()
      .from(rfqs)
      .where(where)
      .orderBy(order(page.sort.direction)(column), asc(rfqs.id))
      .limit(limit)
      .offset(offset),
    database.select({ n: count() }).from(rfqs).where(where),
  ]);
  return { rows, total: total?.n ?? 0 };
}

// Price lists ------------------------------------------------------------------------------------

export async function findPriceList(database: DbOrTx, id: string) {
  const [row] = await database
    .select()
    .from(supplierPriceLists)
    .where(eq(supplierPriceLists.id, id));
  return row;
}

export async function lockPriceList(tx: Tx, id: string) {
  const [row] = await tx
    .select()
    .from(supplierPriceLists)
    .where(eq(supplierPriceLists.id, id))
    .for("update");
  return row;
}

export async function insertPriceList(
  tx: Tx,
  row: typeof supplierPriceLists.$inferInsert,
  items: (typeof supplierPriceListItems.$inferInsert)[],
) {
  await tx.insert(supplierPriceLists).values(row);
  await tx.insert(supplierPriceListItems).values(items);
}

export async function updatePriceList(
  tx: Tx,
  id: string,
  changes: Partial<typeof supplierPriceLists.$inferInsert>,
) {
  const [row] = await tx
    .update(supplierPriceLists)
    .set({ ...changes, updatedAt: new Date() })
    .where(eq(supplierPriceLists.id, id))
    .returning();
  if (!row) throw new Error("price list update returned nothing");
  return row;
}

export async function replacePriceListItems(
  tx: Tx,
  id: string,
  items: (typeof supplierPriceListItems.$inferInsert)[],
) {
  await tx.delete(supplierPriceListItems).where(eq(supplierPriceListItems.priceListId, id));
  await tx.insert(supplierPriceListItems).values(items);
}

export async function setPreviousCost(tx: Tx, itemId: string, previousCostPaisa: number | null) {
  await tx
    .update(supplierPriceListItems)
    .set({ previousCostPaisa })
    .where(eq(supplierPriceListItems.id, itemId));
}

export async function priceListItemsOf(database: DbOrTx, ids: readonly string[]) {
  if (ids.length === 0) return [];
  return database
    .select()
    .from(supplierPriceListItems)
    .where(inArray(supplierPriceListItems.priceListId, [...ids]))
    .orderBy(asc(supplierPriceListItems.priceListId), asc(supplierPriceListItems.id));
}

export async function listPriceLists(
  database: DbOrTx,
  filters: {
    supplierId?: string | undefined;
    status?: SupplierPriceListStatus | undefined;
  },
  page: Page<"createdAt" | "effectiveFrom">,
) {
  const conditions: (SQL | undefined)[] = [];
  if (filters.supplierId) conditions.push(eq(supplierPriceLists.supplierId, filters.supplierId));
  if (filters.status) conditions.push(eq(supplierPriceLists.status, filters.status));
  const where = and(...conditions);
  const column =
    page.sort.field === "effectiveFrom"
      ? supplierPriceLists.effectiveFrom
      : supplierPriceLists.createdAt;
  const { limit, offset } = pageWindow(page);
  const [rows, [total]] = await Promise.all([
    database
      .select()
      .from(supplierPriceLists)
      .where(where)
      .orderBy(order(page.sort.direction)(column), asc(supplierPriceLists.id))
      .limit(limit)
      .offset(offset),
    database.select({ n: count() }).from(supplierPriceLists).where(where),
  ]);
  return { rows, total: total?.n ?? 0 };
}

/** Links an approved list's products to the supplier (active), keeping existing terms. */
export async function linkSupplierProducts(
  tx: Tx,
  supplierId: string,
  variantIds: readonly string[],
  userId: string,
) {
  if (variantIds.length === 0) return;
  const now = new Date();
  await tx
    .insert(supplierProducts)
    .values(
      variantIds.map((variantId) => ({
        id: newId(),
        supplierId,
        variantId,
        createdAt: now,
        updatedAt: now,
        createdBy: userId,
        updatedBy: userId,
      })),
    )
    .onConflictDoNothing();
}

/** Which of these variants the supplier supplies (has a supplier-product link). */
export async function supplierVariantIds(
  database: DbOrTx,
  supplierId: string,
  variantIds: readonly string[],
): Promise<Set<string>> {
  if (variantIds.length === 0) return new Set();
  const rows = await database
    .select({ variantId: supplierProducts.variantId })
    .from(supplierProducts)
    .where(
      and(
        eq(supplierProducts.supplierId, supplierId),
        inArray(supplierProducts.variantId, [...variantIds]),
      ),
    );
  return new Set(rows.map((row) => row.variantId));
}

/**
 * Consignment stock and settlements (SRM-09, D-137). Consignment goods are stock batches owned by
 * a consignment supplier; what is used up of them (sold net of returns, written off, repacked) is
 * owed to the supplier once settled. Each settled movement is logged once.
 */
import { CONSIGNMENT_CONSUMING_MOVEMENTS } from "@supershop/shared";
import { and, asc, count, desc, eq, gte, inArray, isNull, lte, sql, type SQL } from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import {
  consignmentSettlementItems,
  consignmentSettlementMovements,
  consignmentSettlements,
  stockBatches,
  stockLevels,
  stockMovements,
} from "../../db/schema";
import { pageWindow } from "../../lib/pagination";

export type ConsignmentSettlementRow = typeof consignmentSettlements.$inferSelect;
export type ConsignmentSettlementItemRow = typeof consignmentSettlementItems.$inferSelect;

const order = (direction: "asc" | "desc") => (direction === "asc" ? asc : desc);

/** Consignment batches held, per batch (quantities on hand above zero). */
export async function heldBatches(
  database: DbOrTx,
  filters: {
    scope: ReadonlySet<string> | "all";
    supplierId?: string | undefined;
    branchId?: string | undefined;
  },
) {
  const conditions: (SQL | undefined)[] = [eq(stockBatches.ownership, "consignment")];
  if (filters.scope !== "all") {
    if (filters.scope.size === 0) return [];
    conditions.push(inArray(stockBatches.branchId, [...filters.scope]));
  }
  if (filters.supplierId) {
    conditions.push(eq(stockBatches.consignmentSupplierId, filters.supplierId));
  }
  if (filters.branchId) conditions.push(eq(stockBatches.branchId, filters.branchId));
  const rows = await database
    .select({
      supplierId: stockBatches.consignmentSupplierId,
      branchId: stockBatches.branchId,
      variantId: stockBatches.variantId,
      costPaisa: stockBatches.costPaisa,
      qtyMilli: sql<string>`sum(${stockLevels.qtyMilli})`,
    })
    .from(stockBatches)
    .innerJoin(stockLevels, eq(stockLevels.batchId, stockBatches.id))
    .where(and(...conditions))
    .groupBy(stockBatches.id)
    .having(sql`sum(${stockLevels.qtyMilli}) > 0`);
  return rows.flatMap((row) =>
    row.supplierId ? [{ ...row, supplierId: row.supplierId, qtyMilli: Number(row.qtyMilli) }] : [],
  );
}

/** Movements that used up the supplier's goods at a branch and are not settled yet. */
export async function unsettledMovements(
  database: DbOrTx,
  filters: { supplierId: string; branchId?: string | undefined; through?: string | undefined },
) {
  return database
    .select({
      id: stockMovements.id,
      createdAt: stockMovements.createdAt,
      branchId: stockMovements.branchId,
      variantId: stockMovements.variantId,
      qtyMilli: stockMovements.qtyMilli,
      costPaisa: stockBatches.costPaisa,
      businessDate: stockMovements.businessDate,
      type: stockMovements.type,
    })
    .from(stockMovements)
    .innerJoin(stockBatches, eq(stockBatches.id, stockMovements.batchId))
    .leftJoin(
      consignmentSettlementMovements,
      eq(consignmentSettlementMovements.movementId, stockMovements.id),
    )
    .where(
      and(
        eq(stockBatches.consignmentSupplierId, filters.supplierId),
        filters.branchId ? eq(stockMovements.branchId, filters.branchId) : undefined,
        inArray(stockMovements.type, [...CONSIGNMENT_CONSUMING_MOVEMENTS]),
        filters.through ? lte(stockMovements.businessDate, filters.through) : undefined,
        isNull(consignmentSettlementMovements.id),
      ),
    )
    .orderBy(asc(stockMovements.createdAt), asc(stockMovements.id));
}

/** What a supplier still has with us: units held and movements not settled (any branch). */
export async function openPosition(
  database: DbOrTx,
  supplierId: string,
): Promise<{ onHandMilli: number; unsettledMovements: number }> {
  const held = await heldBatches(database, { scope: "all", supplierId });
  const [unsettled] = await database
    .select({ n: count() })
    .from(stockMovements)
    .innerJoin(stockBatches, eq(stockBatches.id, stockMovements.batchId))
    .leftJoin(
      consignmentSettlementMovements,
      eq(consignmentSettlementMovements.movementId, stockMovements.id),
    )
    .where(
      and(
        eq(stockBatches.consignmentSupplierId, supplierId),
        inArray(stockMovements.type, [...CONSIGNMENT_CONSUMING_MOVEMENTS]),
        isNull(consignmentSettlementMovements.id),
      ),
    );
  return {
    onHandMilli: held.reduce((sum, row) => sum + row.qtyMilli, 0),
    unsettledMovements: unsettled?.n ?? 0,
  };
}

/** The latest settlement of a supplier at a branch. */
export async function lastSettlement(database: DbOrTx, supplierId: string, branchId: string) {
  const [row] = await database
    .select()
    .from(consignmentSettlements)
    .where(
      and(
        eq(consignmentSettlements.supplierId, supplierId),
        eq(consignmentSettlements.branchId, branchId),
      ),
    )
    .orderBy(desc(consignmentSettlements.periodTo))
    .limit(1);
  return row;
}

export async function insertSettlement(
  tx: Tx,
  row: typeof consignmentSettlements.$inferInsert,
  items: (typeof consignmentSettlementItems.$inferInsert)[],
  movements: (typeof consignmentSettlementMovements.$inferInsert)[],
) {
  await tx.insert(consignmentSettlements).values(row);
  if (items.length > 0) await tx.insert(consignmentSettlementItems).values(items);
  // Large settlements are written in chunks to stay under the bind-parameter limit.
  for (let start = 0; start < movements.length; start += 5000) {
    await tx.insert(consignmentSettlementMovements).values(movements.slice(start, start + 5000));
  }
}

export async function findSettlement(database: DbOrTx, id: string) {
  const [row] = await database
    .select()
    .from(consignmentSettlements)
    .where(eq(consignmentSettlements.id, id));
  return row;
}

export async function settlementItems(database: DbOrTx, ids: readonly string[]) {
  if (ids.length === 0) return [];
  return database
    .select()
    .from(consignmentSettlementItems)
    .where(inArray(consignmentSettlementItems.settlementId, [...ids]))
    .orderBy(asc(consignmentSettlementItems.settlementId), asc(consignmentSettlementItems.id));
}

export async function listSettlements(
  database: DbOrTx,
  filters: {
    scope: ReadonlySet<string> | "all";
    supplierId?: string | undefined;
    branchId?: string | undefined;
    from?: string | undefined;
    to?: string | undefined;
    q?: string | undefined;
  },
  page: {
    page: number;
    pageSize: number;
    sort: { field: "periodTo" | "number"; direction: "asc" | "desc" };
  },
) {
  const conditions: (SQL | undefined)[] = [];
  if (filters.scope !== "all") {
    if (filters.scope.size === 0) return { rows: [], total: 0 };
    conditions.push(inArray(consignmentSettlements.branchId, [...filters.scope]));
  }
  if (filters.supplierId) {
    conditions.push(eq(consignmentSettlements.supplierId, filters.supplierId));
  }
  if (filters.branchId) conditions.push(eq(consignmentSettlements.branchId, filters.branchId));
  if (filters.from) conditions.push(gte(consignmentSettlements.periodTo, filters.from));
  if (filters.to) conditions.push(lte(consignmentSettlements.periodTo, filters.to));
  if (filters.q) {
    conditions.push(sql`${consignmentSettlements.number} ilike ${`%${filters.q}%`}`);
  }
  const where = and(...conditions);
  const column =
    page.sort.field === "number" ? consignmentSettlements.number : consignmentSettlements.periodTo;
  const { limit, offset } = pageWindow(page);
  const [rows, [total]] = await Promise.all([
    database
      .select()
      .from(consignmentSettlements)
      .where(where)
      .orderBy(order(page.sort.direction)(column), asc(consignmentSettlements.id))
      .limit(limit)
      .offset(offset),
    database.select({ n: count() }).from(consignmentSettlements).where(where),
  ]);
  return { rows, total: total?.n ?? 0 };
}

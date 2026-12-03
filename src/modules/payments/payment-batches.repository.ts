import type { PaymentBatchStatus } from "@supershop/shared";
import { and, asc, count, desc, eq, inArray, type SQL } from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import {
  cashAccounts,
  paymentBatchLines,
  paymentBatches,
  supplierAccounts,
  suppliers,
} from "../../db/schema";
import { pageWindow } from "../../lib/pagination";

export type PaymentBatchRow = typeof paymentBatches.$inferSelect;
export type PaymentBatchLineRow = typeof paymentBatchLines.$inferSelect;

export async function findBatch(database: DbOrTx, id: string) {
  const [row] = await database.select().from(paymentBatches).where(eq(paymentBatches.id, id));
  return row;
}

export async function lockBatch(tx: Tx, id: string) {
  const [row] = await tx
    .select()
    .from(paymentBatches)
    .where(eq(paymentBatches.id, id))
    .for("update");
  return row;
}

export async function insertBatch(
  tx: Tx,
  row: typeof paymentBatches.$inferInsert,
  lines: (typeof paymentBatchLines.$inferInsert)[],
) {
  await tx.insert(paymentBatches).values(row);
  await tx.insert(paymentBatchLines).values(lines);
}

export async function updateBatch(
  tx: Tx,
  id: string,
  changes: Partial<typeof paymentBatches.$inferInsert>,
) {
  await tx
    .update(paymentBatches)
    .set({ ...changes, updatedAt: new Date() })
    .where(eq(paymentBatches.id, id));
}

export function linesOf(database: DbOrTx, batchIds: readonly string[]) {
  if (batchIds.length === 0) return Promise.resolve([]);
  return database
    .select({
      line: paymentBatchLines,
      supplier: { id: suppliers.id, code: suppliers.code, name: suppliers.name },
      payee: {
        bankName: supplierAccounts.provider,
        branchName: supplierAccounts.branchName,
        accountName: supplierAccounts.accountName,
        accountNo: supplierAccounts.accountNo,
        routingNo: supplierAccounts.routingNo,
      },
    })
    .from(paymentBatchLines)
    .innerJoin(suppliers, eq(suppliers.id, paymentBatchLines.supplierId))
    .innerJoin(supplierAccounts, eq(supplierAccounts.id, paymentBatchLines.supplierAccountId))
    .where(inArray(paymentBatchLines.batchId, [...batchIds]))
    .orderBy(asc(paymentBatchLines.lineNo));
}

export async function setLineStatus(
  tx: Tx,
  ids: readonly string[],
  changes: Partial<typeof paymentBatchLines.$inferInsert>,
) {
  if (ids.length === 0) return;
  await tx
    .update(paymentBatchLines)
    .set({ ...changes, updatedAt: new Date() })
    .where(inArray(paymentBatchLines.id, [...ids]));
}

/** Each supplier's default active bank account with a routing number. */
export async function payeeAccounts(database: DbOrTx, supplierIds: readonly string[]) {
  if (supplierIds.length === 0) return new Map<string, typeof supplierAccounts.$inferSelect>();
  const rows = await database
    .select()
    .from(supplierAccounts)
    .where(
      and(
        inArray(supplierAccounts.supplierId, [...supplierIds]),
        eq(supplierAccounts.type, "bank"),
        eq(supplierAccounts.isActive, true),
      ),
    )
    .orderBy(desc(supplierAccounts.isDefault), asc(supplierAccounts.createdAt));
  const out = new Map<string, typeof supplierAccounts.$inferSelect>();
  for (const row of rows) {
    if (row.routingNo && !out.has(row.supplierId)) out.set(row.supplierId, row);
  }
  return out;
}

export async function activeSuppliers(database: DbOrTx, ids: readonly string[]) {
  if (ids.length === 0) return [];
  return database
    .select({ id: suppliers.id, isActive: suppliers.isActive })
    .from(suppliers)
    .where(inArray(suppliers.id, [...ids]));
}

export async function cashAccountOf(database: DbOrTx, id: string) {
  const [row] = await database.select().from(cashAccounts).where(eq(cashAccounts.id, id));
  return row;
}

export async function listBatches(
  database: DbOrTx,
  filters: {
    scope: ReadonlySet<string> | "all";
    status?: PaymentBatchStatus | undefined;
    cashAccountId?: string | undefined;
  },
  page: {
    page: number;
    pageSize: number;
    sort: { field: "createdAt" | "valueDate"; direction: "asc" | "desc" };
  },
) {
  const conditions: (SQL | undefined)[] = [];
  if (filters.scope !== "all") {
    if (filters.scope.size === 0) return { rows: [], total: 0 };
    conditions.push(inArray(paymentBatches.branchId, [...filters.scope]));
  }
  if (filters.status) conditions.push(eq(paymentBatches.status, filters.status));
  if (filters.cashAccountId)
    conditions.push(eq(paymentBatches.cashAccountId, filters.cashAccountId));
  const where = and(...conditions);
  const column =
    page.sort.field === "valueDate" ? paymentBatches.valueDate : paymentBatches.createdAt;
  const direction = page.sort.direction === "asc" ? asc : desc;
  const { limit, offset } = pageWindow(page);
  const [rows, [total]] = await Promise.all([
    database
      .select()
      .from(paymentBatches)
      .where(where)
      .orderBy(direction(column), asc(paymentBatches.id))
      .limit(limit)
      .offset(offset),
    database.select({ n: count() }).from(paymentBatches).where(where),
  ]);
  return { rows, total: total?.n ?? 0 };
}

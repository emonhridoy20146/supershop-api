import type { TransferStatus } from "@supershop/shared";
import { and, asc, desc, eq, ilike, inArray, or, sql, type SQL } from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import { branches, transferItemBatches, transferItems, transfers } from "../../db/schema";
import { likePattern, pageWindow } from "../../lib/pagination";
import { sellerIdentity } from "../org/seller-identity";

export type TransferRow = typeof transfers.$inferSelect;
export type TransferItemRow = typeof transferItems.$inferSelect;
export type TransferItemBatchRow = typeof transferItemBatches.$inferSelect;

export async function findTransfer(database: DbOrTx, id: string): Promise<TransferRow | undefined> {
  const [row] = await database.select().from(transfers).where(eq(transfers.id, id));
  return row;
}

/** Locks the transfer so it cannot be dispatched, received or cancelled twice at once. */
export async function lockTransfer(tx: Tx, id: string): Promise<TransferRow | undefined> {
  const [row] = await tx.select().from(transfers).where(eq(transfers.id, id)).for("update");
  return row;
}

export function itemsOf(
  database: DbOrTx,
  transferIds: readonly string[],
): Promise<TransferItemRow[]> {
  if (transferIds.length === 0) return Promise.resolve([]);
  return database
    .select()
    .from(transferItems)
    .where(inArray(transferItems.transferId, [...transferIds]))
    .orderBy(asc(transferItems.transferId), asc(transferItems.lineNo));
}

export function itemBatchesOf(
  database: DbOrTx,
  itemIds: readonly string[],
): Promise<TransferItemBatchRow[]> {
  if (itemIds.length === 0) return Promise.resolve([]);
  return database
    .select()
    .from(transferItemBatches)
    .where(inArray(transferItemBatches.transferItemId, [...itemIds]))
    .orderBy(asc(transferItemBatches.transferItemId), asc(transferItemBatches.id));
}

export async function insertTransfer(
  tx: Tx,
  row: typeof transfers.$inferInsert,
  items: readonly (typeof transferItems.$inferInsert)[],
): Promise<void> {
  await tx.insert(transfers).values(row);
  await tx.insert(transferItems).values([...items]);
}

export async function updateTransfer(
  tx: Tx,
  id: string,
  values: Partial<typeof transfers.$inferInsert>,
): Promise<void> {
  await tx
    .update(transfers)
    .set({ ...values, updatedAt: new Date() })
    .where(eq(transfers.id, id));
}

export async function updateItem(
  tx: Tx,
  id: string,
  values: { dispatchedMilli?: number; receivedMilli?: number; unitCostPaisa?: number | null },
): Promise<void> {
  await tx
    .update(transferItems)
    .set({ ...values, updatedAt: new Date() })
    .where(eq(transferItems.id, id));
}

export async function insertItemBatches(
  tx: Tx,
  rows: readonly (typeof transferItemBatches.$inferInsert)[],
): Promise<void> {
  if (rows.length > 0) await tx.insert(transferItemBatches).values([...rows]);
}

export async function setReceivedBatch(tx: Tx, id: string, receivedBatchId: string): Promise<void> {
  await tx
    .update(transferItemBatches)
    .set({ receivedBatchId })
    .where(eq(transferItemBatches.id, id));
}

export async function branchStates(
  database: DbOrTx,
  ids: readonly string[],
): Promise<Map<string, { id: string; code: string; isActive: boolean }>> {
  const rows = await database
    .select({ id: branches.id, code: branches.code, isActive: branches.isActive })
    .from(branches)
    .where(inArray(branches.id, [...ids]));
  return new Map(rows.map((row) => [row.id, row]));
}

export interface TransferListFilters {
  /** Transfers from or to one of these branches; null: every branch. */
  readonly scope: readonly string[] | null;
  /** With `direction`: transfers to (`in`), from (`out`) or touching (`all`) this branch. */
  readonly branchId?: string | undefined;
  readonly direction: "in" | "out" | "all";
  readonly status?: TransferStatus | undefined;
  readonly from?: string | undefined;
  readonly to?: string | undefined;
  readonly q?: string | undefined;
  readonly sort: { field: "createdAt" | "number"; direction: "asc" | "desc" };
  readonly page: number;
  readonly pageSize: number;
}

export async function listTransfers(
  database: DbOrTx,
  filters: TransferListFilters,
): Promise<{ rows: TransferRow[]; total: number }> {
  if (filters.scope?.length === 0) return { rows: [], total: 0 };
  // The day a transfer was requested, on the business calendar (docs/07 §14).
  const requestedOn = sql`(${transfers.createdAt} at time zone 'Asia/Dhaka')::date`;
  const branchFilter = filters.branchId
    ? {
        in: eq(transfers.toBranchId, filters.branchId),
        out: eq(transfers.fromBranchId, filters.branchId),
        all: or(
          eq(transfers.toBranchId, filters.branchId),
          eq(transfers.fromBranchId, filters.branchId),
        ),
      }[filters.direction]
    : undefined;
  const conditions: (SQL | undefined)[] = [
    filters.scope
      ? or(
          inArray(transfers.fromBranchId, [...filters.scope]),
          inArray(transfers.toBranchId, [...filters.scope]),
        )
      : undefined,
    branchFilter,
    filters.status ? eq(transfers.status, filters.status) : undefined,
    filters.from ? sql`${requestedOn} >= ${filters.from}::date` : undefined,
    filters.to ? sql`${requestedOn} <= ${filters.to}::date` : undefined,
    filters.q
      ? or(
          ilike(transfers.number, likePattern(filters.q)),
          ilike(transfers.notes, likePattern(filters.q)),
        )
      : undefined,
  ];
  const where = and(...conditions);
  const direction = filters.sort.direction === "asc" ? asc : desc;
  const column = { createdAt: transfers.createdAt, number: transfers.number }[filters.sort.field];
  const { limit, offset } = pageWindow(filters);
  const [rows, total] = await Promise.all([
    database
      .select()
      .from(transfers)
      .where(where)
      .orderBy(direction(column), direction(transfers.id))
      .limit(limit)
      .offset(offset),
    database.$count(transfers, where),
  ]);
  return { rows, total };
}

/** VAT-10: the business and the two branches as printed on the Mushak-6.5 challan. */
export async function challanParties(database: DbOrTx, branchIds: readonly string[]) {
  // ORG-13: both branches belong to one legal entity (transfers across entities are refused).
  const [first] = branchIds;
  const identity = first ? await sellerIdentity(database, first) : undefined;
  const owner = identity
    ? { name: identity.legalName, tradeName: identity.name, bin: identity.bin }
    : undefined;
  const rows = await database
    .select({
      id: branches.id,
      code: branches.code,
      name: branches.name,
      address: branches.address,
      bin: branches.bin,
    })
    .from(branches)
    .where(inArray(branches.id, [...branchIds]));
  return { business: owner, branches: new Map(rows.map((row) => [row.id, row])) };
}

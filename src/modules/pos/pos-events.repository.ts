import { and, asc, desc, eq, gte, inArray, lte, sql } from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import { branches, posEvents, shifts, terminals, users, variants } from "../../db/schema";
import { pageWindow } from "../../lib/pagination";

export type PosEventRow = typeof posEvents.$inferSelect;

export async function findEvents(database: DbOrTx, ids: readonly string[]) {
  if (ids.length === 0) return [];
  return database
    .select()
    .from(posEvents)
    .where(inArray(posEvents.id, [...ids]));
}

/** SKU and name of each variant on the events, kept on the record as they were. */
export async function variantNames(database: DbOrTx, ids: readonly string[]) {
  if (ids.length === 0) return new Map<string, { sku: string; name: string }>();
  const rows = await database
    .select({ id: variants.id, sku: variants.sku, name: variants.name })
    .from(variants)
    .where(inArray(variants.id, [...new Set(ids)]));
  return new Map(rows.map((row) => [row.id, { sku: row.sku, name: row.name }]));
}

export async function insertEvents(
  tx: Tx,
  rows: readonly (typeof posEvents.$inferInsert)[],
): Promise<void> {
  if (rows.length > 0) await tx.insert(posEvents).values([...rows]);
}

const view = {
  event: posEvents,
  branchCode: branches.code,
  branchName: branches.name,
  terminalCode: terminals.code,
  shiftNumber: shifts.number,
  cashierName: users.name,
};

function joined(database: DbOrTx) {
  return database
    .select(view)
    .from(posEvents)
    .innerJoin(branches, eq(branches.id, posEvents.branchId))
    .innerJoin(users, eq(users.id, posEvents.cashierId))
    .leftJoin(terminals, eq(terminals.id, posEvents.terminalId))
    .leftJoin(shifts, eq(shifts.id, posEvents.shiftId));
}

export type PosEventView = Awaited<ReturnType<typeof viewsOf>>[number];

export function viewsOf(database: DbOrTx, ids: readonly string[]) {
  return joined(database)
    .where(inArray(posEvents.id, [...ids]))
    .orderBy(asc(posEvents.occurredAt), asc(posEvents.id));
}

export async function listEvents(
  database: DbOrTx,
  filters: {
    readonly from?: string | undefined;
    readonly to?: string | undefined;
    readonly branchId?: string | undefined;
    readonly terminalId?: string | undefined;
    readonly cashierId?: string | undefined;
    readonly shiftId?: string | undefined;
    readonly type?: PosEventRow["type"] | undefined;
    readonly branchIds: readonly string[] | "all";
  },
  page: {
    readonly page: number;
    readonly pageSize: number;
    readonly sort: {
      readonly field: "occurredAt" | "amountPaisa";
      readonly direction: "asc" | "desc";
    };
  },
) {
  const where = and(
    filters.from ? gte(posEvents.businessDate, filters.from) : undefined,
    filters.to ? lte(posEvents.businessDate, filters.to) : undefined,
    filters.branchId ? eq(posEvents.branchId, filters.branchId) : undefined,
    filters.terminalId ? eq(posEvents.terminalId, filters.terminalId) : undefined,
    filters.cashierId ? eq(posEvents.cashierId, filters.cashierId) : undefined,
    filters.shiftId ? eq(posEvents.shiftId, filters.shiftId) : undefined,
    filters.type ? eq(posEvents.type, filters.type) : undefined,
    filters.branchIds === "all"
      ? undefined
      : filters.branchIds.length === 0
        ? sql`false`
        : inArray(posEvents.branchId, [...filters.branchIds]),
  );
  const column = page.sort.field === "occurredAt" ? posEvents.occurredAt : posEvents.amountPaisa;
  const { limit, offset } = pageWindow(page);
  const rows = await joined(database)
    .where(where)
    .orderBy(page.sort.direction === "asc" ? asc(column) : desc(column), asc(posEvents.id))
    .limit(limit)
    .offset(offset);
  const total = await database.$count(posEvents, where);
  return { rows, total };
}

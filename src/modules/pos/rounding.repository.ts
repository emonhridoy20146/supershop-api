/** POS-27 (D-195): queries for the rounding ledger. */
import { and, asc, desc, eq, gte, inArray, lte, sql, type SQL } from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import { branches, customers, roundingEntries, sales } from "../../db/schema";

export type RoundingInsert = typeof roundingEntries.$inferInsert;

export async function insertEntries(tx: Tx, rows: readonly RoundingInsert[]): Promise<void> {
  if (rows.length > 0) await tx.insert(roundingEntries).values([...rows]);
}

export interface RoundingFilters {
  readonly from?: string | undefined;
  readonly to?: string | undefined;
  readonly branchId?: string | undefined;
  readonly shiftId?: string | undefined;
  readonly kind?: RoundingInsert["kind"] | undefined;
  readonly branchIds: readonly string[] | "all";
}

function whereOf(filters: RoundingFilters): SQL | undefined {
  const scope = filters.branchIds;
  return and(
    filters.from ? gte(roundingEntries.businessDate, filters.from) : undefined,
    filters.to ? lte(roundingEntries.businessDate, filters.to) : undefined,
    filters.branchId ? eq(roundingEntries.branchId, filters.branchId) : undefined,
    filters.shiftId ? eq(roundingEntries.shiftId, filters.shiftId) : undefined,
    filters.kind ? eq(roundingEntries.kind, filters.kind) : undefined,
    scope === "all"
      ? undefined
      : scope.length === 0
        ? sql`false`
        : inArray(roundingEntries.branchId, [...scope]),
  );
}

export async function listEntries(
  database: DbOrTx,
  filters: RoundingFilters,
  page: { readonly limit: number; readonly offset: number; readonly direction: "asc" | "desc" },
) {
  const where = whereOf(filters);
  const order = page.direction === "asc" ? asc : desc;
  const rows = await database
    .select({
      entry: roundingEntries,
      branch: { id: branches.id, code: branches.code, name: branches.name },
      invoiceNo: sales.invoiceNo,
      customer: { id: customers.id, code: customers.code, name: customers.name },
    })
    .from(roundingEntries)
    .innerJoin(branches, eq(branches.id, roundingEntries.branchId))
    .leftJoin(
      sales,
      and(eq(sales.id, roundingEntries.saleId), eq(sales.soldAt, roundingEntries.saleSoldAt)),
    )
    .leftJoin(customers, eq(customers.id, roundingEntries.customerId))
    .where(where)
    .orderBy(order(roundingEntries.createdAt), asc(roundingEntries.id))
    .limit(page.limit)
    .offset(page.offset);
  const total = await database.$count(roundingEntries, where);
  return { rows, total };
}

export async function summaryOf(database: DbOrTx, filters: RoundingFilters) {
  return database
    .select({
      kind: roundingEntries.kind,
      count: sql<number>`count(*)::int`,
      amountPaisa: sql<string>`coalesce(sum(${roundingEntries.amountPaisa}), 0)::text`,
      points: sql<number>`coalesce(sum(${roundingEntries.points}), 0)::int`,
    })
    .from(roundingEntries)
    .where(whereOf(filters))
    .groupBy(roundingEntries.kind)
    .orderBy(asc(roundingEntries.kind));
}

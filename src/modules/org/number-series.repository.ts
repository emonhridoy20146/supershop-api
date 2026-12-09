import { DEFAULT_FISCAL_YEAR_START_MONTH } from "@supershop/shared";
import { and, asc, eq, inArray, isNotNull, isNull, sql, type SQL } from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import { branches, business, numberSeries, numberSeriesCounters, terminals } from "../../db/schema";
import { newId } from "../../lib/ids";

export type NumberSeriesRow = typeof numberSeries.$inferSelect;

export async function insertSeries(
  tx: Tx,
  rows: (typeof numberSeries.$inferInsert)[],
): Promise<void> {
  if (rows.length > 0) await tx.insert(numberSeries).values(rows).onConflictDoNothing();
}

const columns = {
  series: numberSeries,
  branchCode: branches.code,
  branchName: branches.name,
  terminalCode: terminals.code,
  terminalName: terminals.name,
};

/** Series with the next number of one fiscal year (1 when that year has issued nothing yet). */
const withCounter = {
  ...columns,
  nextNumber: sql<string>`coalesce(${numberSeriesCounters.nextNumber}, 1)::text`,
};

function counterJoin(fiscalYear: number) {
  return and(
    eq(numberSeriesCounters.seriesId, numberSeries.id),
    eq(numberSeriesCounters.fiscalYear, fiscalYear),
  );
}

export function listSeries(
  database: DbOrTx,
  branchIds: readonly string[] | "all",
  fiscalYear: number,
) {
  const where: SQL | undefined =
    branchIds === "all" ? undefined : inArray(numberSeries.branchId, [...branchIds]);
  return database
    .select(withCounter)
    .from(numberSeries)
    .innerJoin(branches, eq(branches.id, numberSeries.branchId))
    .leftJoin(terminals, eq(terminals.id, numberSeries.terminalId))
    .leftJoin(numberSeriesCounters, counterJoin(fiscalYear))
    .where(where)
    .orderBy(asc(branches.code), asc(terminals.code), asc(numberSeries.docType));
}

export async function findSeries(database: DbOrTx, id: string, fiscalYear: number) {
  const [row] = await database
    .select(withCounter)
    .from(numberSeries)
    .innerJoin(branches, eq(branches.id, numberSeries.branchId))
    .leftJoin(terminals, eq(terminals.id, numberSeries.terminalId))
    .leftJoin(numberSeriesCounters, counterJoin(fiscalYear))
    .where(eq(numberSeries.id, id));
  return row;
}

/** The month the business's fiscal year starts in (ORG-16). */
export async function fiscalYearStartMonth(database: DbOrTx): Promise<number> {
  const [row] = await database
    .select({ month: business.fiscalYearStartMonth })
    .from(business)
    .limit(1);
  return row?.month ?? DEFAULT_FISCAL_YEAR_START_MONTH;
}

/**
 * The counter of a series in a fiscal year, created at 1 when missing and locked until the
 * transaction ends. Call it with the series row already locked.
 */
export async function lockCounter(tx: Tx, seriesId: string, fiscalYear: number) {
  await tx
    .insert(numberSeriesCounters)
    .values({ id: newId(), seriesId, fiscalYear })
    .onConflictDoNothing();
  const [row] = await tx
    .select()
    .from(numberSeriesCounters)
    .where(
      and(
        eq(numberSeriesCounters.seriesId, seriesId),
        eq(numberSeriesCounters.fiscalYear, fiscalYear),
      ),
    )
    .for("update");
  return row;
}

export async function setCounter(tx: Tx, id: string, nextNumber: number): Promise<void> {
  await tx
    .update(numberSeriesCounters)
    .set({ nextNumber, updatedAt: new Date() })
    .where(eq(numberSeriesCounters.id, id));
}

/** Locks one series row (not the joined branch or terminal) until the transaction ends. */
export async function lockSeries(
  tx: Tx,
  key: { branchId: string; terminalId: string | null; docType: NumberSeriesRow["docType"] },
) {
  const [row] = await tx
    .select(columns)
    .from(numberSeries)
    .innerJoin(branches, eq(branches.id, numberSeries.branchId))
    .leftJoin(terminals, eq(terminals.id, numberSeries.terminalId))
    .where(
      and(
        eq(numberSeries.branchId, key.branchId),
        key.terminalId === null
          ? isNull(numberSeries.terminalId)
          : eq(numberSeries.terminalId, key.terminalId),
        eq(numberSeries.docType, key.docType),
      ),
    )
    .for("update", { of: numberSeries });
  return row;
}

export async function lockSeriesById(tx: Tx, id: string) {
  const [row] = await tx.select().from(numberSeries).where(eq(numberSeries.id, id)).for("update");
  return row;
}

export async function updateSeries(
  tx: Tx,
  id: string,
  values: Partial<typeof numberSeries.$inferInsert>,
): Promise<void> {
  await tx.update(numberSeries).set(values).where(eq(numberSeries.id, id));
}

export async function setTerminalSeriesPrefix(
  tx: Tx,
  branchId: string,
  docTypes: readonly NumberSeriesRow["docType"][],
  prefix: string,
): Promise<number> {
  const rows = await tx
    .update(numberSeries)
    .set({ prefix, updatedAt: new Date() })
    .where(
      and(
        eq(numberSeries.branchId, branchId),
        isNotNull(numberSeries.terminalId),
        inArray(numberSeries.docType, [...docTypes]),
      ),
    )
    .returning({ id: numberSeries.id });
  return rows.length;
}

export async function branchInvoicePrefix(tx: Tx, branchId: string): Promise<string> {
  const [row] = await tx
    .select({ prefix: branches.invoicePrefix })
    .from(branches)
    .where(eq(branches.id, branchId));
  return row?.prefix ?? "";
}

/** docs/08 §3 (D-252): a terminal's sale series with the next number of each fiscal year. */
export async function terminalSaleSeries(
  database: DbOrTx,
  key: { branchId: string; terminalId: string },
) {
  const [series] = await database
    .select()
    .from(numberSeries)
    .where(
      and(
        eq(numberSeries.branchId, key.branchId),
        eq(numberSeries.terminalId, key.terminalId),
        eq(numberSeries.docType, "sale"),
      ),
    )
    .limit(1);
  if (!series) return null;
  const counters = await database
    .select({
      fiscalYear: numberSeriesCounters.fiscalYear,
      nextNumber: numberSeriesCounters.nextNumber,
    })
    .from(numberSeriesCounters)
    .where(eq(numberSeriesCounters.seriesId, series.id));
  return { prefix: series.prefix, padding: series.padding, counters };
}

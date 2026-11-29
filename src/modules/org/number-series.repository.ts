import { and, asc, eq, inArray, isNotNull, isNull, type SQL } from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import { branches, numberSeries, terminals } from "../../db/schema";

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

export function listSeries(database: DbOrTx, branchIds: readonly string[] | "all") {
  const where: SQL | undefined =
    branchIds === "all" ? undefined : inArray(numberSeries.branchId, [...branchIds]);
  return database
    .select(columns)
    .from(numberSeries)
    .innerJoin(branches, eq(branches.id, numberSeries.branchId))
    .leftJoin(terminals, eq(terminals.id, numberSeries.terminalId))
    .where(where)
    .orderBy(asc(branches.code), asc(terminals.code), asc(numberSeries.docType));
}

export async function findSeries(database: DbOrTx, id: string) {
  const [row] = await database
    .select(columns)
    .from(numberSeries)
    .innerJoin(branches, eq(branches.id, numberSeries.branchId))
    .leftJoin(terminals, eq(terminals.id, numberSeries.terminalId))
    .where(eq(numberSeries.id, id));
  return row;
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

import { and, asc, eq, inArray, isNull, sql, type SQL } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import type { DbOrTx, Tx } from "../../db/client";
import { accounts, budgets, costCentres, journalLines } from "../../db/schema";
import { newId } from "../../lib/ids";

export type CostCentreRow = typeof costCentres.$inferSelect;

export async function findCostCentre(database: DbOrTx, id: string) {
  const [row] = await database.select().from(costCentres).where(eq(costCentres.id, id));
  return row;
}

export async function costCentresById(database: DbOrTx, ids: readonly string[]) {
  if (ids.length === 0) return new Map<string, CostCentreRow>();
  const rows = await database
    .select()
    .from(costCentres)
    .where(inArray(costCentres.id, [...new Set(ids)]));
  return new Map(rows.map((row) => [row.id, row]));
}

export async function isCodeTaken(database: DbOrTx, code: string): Promise<boolean> {
  const [row] = await database
    .select({ id: costCentres.id })
    .from(costCentres)
    .where(eq(costCentres.code, code));
  return row !== undefined;
}

export async function insertCostCentre(tx: Tx, row: typeof costCentres.$inferInsert) {
  await tx.insert(costCentres).values(row);
}

export async function updateCostCentre(
  tx: Tx,
  id: string,
  changes: Partial<typeof costCentres.$inferInsert>,
) {
  await tx
    .update(costCentres)
    .set({ ...changes, updatedAt: new Date() })
    .where(eq(costCentres.id, id));
}

export function listCostCentres(
  database: DbOrTx,
  filters: {
    status: "active" | "inactive" | "all";
    branchId?: string | undefined;
    scope: ReadonlySet<string> | "all";
  },
) {
  const conditions: (SQL | undefined)[] = [];
  if (filters.status !== "all") {
    conditions.push(eq(costCentres.isActive, filters.status === "active"));
  }
  if (filters.branchId) conditions.push(eq(costCentres.branchId, filters.branchId));
  if (filters.scope !== "all") {
    conditions.push(
      filters.scope.size === 0
        ? isNull(costCentres.branchId)
        : sql`(${costCentres.branchId} is null or ${inArray(costCentres.branchId, [...filters.scope])})`,
    );
  }
  return database
    .select()
    .from(costCentres)
    .where(and(...conditions))
    .orderBy(asc(costCentres.code));
}

// Budgets ---------------------------------------------------------------------------------------

const nullable = (column: AnyPgColumn, value: string | null) =>
  value === null ? isNull(column) : eq(column, value);

/** Replaces the amount of one budget cell; 0 removes it. */
export async function setBudget(
  tx: Tx,
  row: {
    fiscalYear: number;
    month: number;
    accountId: string;
    branchId: string | null;
    costCentreId: string | null;
    amountPaisa: number;
    updatedBy: string;
  },
) {
  await tx
    .delete(budgets)
    .where(
      and(
        eq(budgets.fiscalYear, row.fiscalYear),
        eq(budgets.month, row.month),
        eq(budgets.accountId, row.accountId),
        nullable(budgets.branchId, row.branchId),
        nullable(budgets.costCentreId, row.costCentreId),
      ),
    );
  if (row.amountPaisa > 0) {
    await tx.insert(budgets).values({ id: newId(), ...row, updatedAt: new Date() });
  }
}

export function budgetRows(
  database: DbOrTx,
  filters: {
    fiscalYear: number;
    branchId?: string | undefined;
    costCentreId?: string | undefined;
    /** Budget against actual: no branch means the business-wide rows, no cost centre none. */
    exact?: boolean;
  },
) {
  return database
    .select({
      budget: budgets,
      account: { id: accounts.id, code: accounts.code, name: accounts.name, type: accounts.type },
    })
    .from(budgets)
    .innerJoin(accounts, eq(accounts.id, budgets.accountId))
    .where(
      and(
        eq(budgets.fiscalYear, filters.fiscalYear),
        filters.branchId
          ? eq(budgets.branchId, filters.branchId)
          : filters.exact
            ? isNull(budgets.branchId)
            : undefined,
        filters.costCentreId
          ? eq(budgets.costCentreId, filters.costCentreId)
          : filters.exact
            ? isNull(budgets.costCentreId)
            : undefined,
      ),
    )
    .orderBy(asc(accounts.code));
}

/** Income and expense actuals per account between two days (debit and credit sums). */
export async function actuals(
  database: DbOrTx,
  filters: {
    from: string;
    to: string;
    branchId?: string | undefined;
    costCentreId?: string | undefined;
  },
) {
  const rows = await database
    .select({
      id: accounts.id,
      code: accounts.code,
      name: accounts.name,
      type: accounts.type,
      debit: sql<string>`sum(${journalLines.debitPaisa})::text`,
      credit: sql<string>`sum(${journalLines.creditPaisa})::text`,
    })
    .from(journalLines)
    .innerJoin(accounts, eq(accounts.id, journalLines.accountId))
    .where(
      and(
        inArray(accounts.type, ["income", "expense"]),
        sql`${journalLines.businessDate} between ${filters.from} and ${filters.to}`,
        filters.branchId ? eq(journalLines.branchId, filters.branchId) : undefined,
        filters.costCentreId ? eq(journalLines.costCentreId, filters.costCentreId) : undefined,
      ),
    )
    .groupBy(accounts.id, accounts.code, accounts.name, accounts.type);
  return rows.map((row) => ({ ...row, debit: Number(row.debit), credit: Number(row.credit) }));
}

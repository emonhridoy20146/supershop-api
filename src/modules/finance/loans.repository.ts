import type { LoanType } from "@supershop/shared";
import { and, asc, count, desc, eq, inArray, isNull, or, sql, type SQL } from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import { loanSchedule, loans } from "../../db/schema";
import { pageWindow } from "../../lib/pagination";

export type LoanRow = typeof loans.$inferSelect;
export type LoanScheduleRow = typeof loanSchedule.$inferSelect;

export async function findLoan(database: DbOrTx, id: string) {
  const [row] = await database.select().from(loans).where(eq(loans.id, id));
  return row;
}

export async function lockLoan(tx: Tx, id: string) {
  const [row] = await tx.select().from(loans).where(eq(loans.id, id)).for("update");
  return row;
}

export async function isCodeTaken(database: DbOrTx, code: string): Promise<boolean> {
  const [row] = await database
    .select({ id: loans.id })
    .from(loans)
    .where(sql`lower(${loans.code}) = lower(${code})`);
  return row !== undefined;
}

export async function insertLoan(
  tx: Tx,
  row: typeof loans.$inferInsert,
  schedule: (typeof loanSchedule.$inferInsert)[],
) {
  await tx.insert(loans).values(row);
  await tx.insert(loanSchedule).values(schedule);
}

export function scheduleOf(database: DbOrTx, loanIds: readonly string[]) {
  if (loanIds.length === 0) return Promise.resolve([]);
  return database
    .select()
    .from(loanSchedule)
    .where(inArray(loanSchedule.loanId, [...loanIds]))
    .orderBy(asc(loanSchedule.loanId), asc(loanSchedule.installmentNo));
}

export async function markPaid(
  tx: Tx,
  id: string,
  values: { paidAt: Date; journalEntryId: string },
) {
  await tx.update(loanSchedule).set(values).where(eq(loanSchedule.id, id));
}

export async function setActive(tx: Tx, id: string, isActive: boolean) {
  await tx.update(loans).set({ isActive, updatedAt: new Date() }).where(eq(loans.id, id));
}

export async function listLoans(
  database: DbOrTx,
  filters: {
    scope: ReadonlySet<string> | "all";
    type?: LoanType | undefined;
    status: "active" | "closed" | "all";
    q?: string | undefined;
  },
  page: {
    page: number;
    pageSize: number;
    sort: { field: "code" | "startOn"; direction: "asc" | "desc" };
  },
) {
  const conditions: (SQL | undefined)[] = [];
  if (filters.scope !== "all") {
    // Business-wide loans (no branch) are visible to anyone with loan.view.
    conditions.push(
      filters.scope.size === 0
        ? isNull(loans.branchId)
        : or(isNull(loans.branchId), inArray(loans.branchId, [...filters.scope])),
    );
  }
  if (filters.type) conditions.push(eq(loans.type, filters.type));
  if (filters.status !== "all") conditions.push(eq(loans.isActive, filters.status === "active"));
  if (filters.q) {
    const like = `%${filters.q}%`;
    conditions.push(sql`(${loans.code} ilike ${like} or ${loans.lender} ilike ${like})`);
  }
  const where = and(...conditions);
  const column = page.sort.field === "startOn" ? loans.startOn : loans.code;
  const direction = page.sort.direction === "asc" ? asc : desc;
  const { limit, offset } = pageWindow(page);
  const [rows, [total]] = await Promise.all([
    database
      .select()
      .from(loans)
      .where(where)
      .orderBy(direction(column), asc(loans.id))
      .limit(limit)
      .offset(offset),
    database.select({ n: count() }).from(loans).where(where),
  ]);
  return { rows, total: total?.n ?? 0 };
}

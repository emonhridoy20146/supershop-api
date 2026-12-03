import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import { maternityLeaves, payrollRuns, payslips, salaryTaxDeposits } from "../../db/schema";

export type MaternityRow = typeof maternityLeaves.$inferSelect;
export type DepositRow = typeof salaryTaxDeposits.$inferSelect;

export async function findMaternity(database: DbOrTx, id: string) {
  const [row] = await database.select().from(maternityLeaves).where(eq(maternityLeaves.id, id));
  return row;
}

export async function lockMaternity(tx: Tx, id: string) {
  const [row] = await tx
    .select()
    .from(maternityLeaves)
    .where(eq(maternityLeaves.id, id))
    .for("update");
  return row;
}

export function maternityOf(database: DbOrTx, employeeId: string) {
  return database
    .select()
    .from(maternityLeaves)
    .where(and(eq(maternityLeaves.employeeId, employeeId), eq(maternityLeaves.cancelled, false)));
}

export async function insertMaternity(tx: Tx, row: typeof maternityLeaves.$inferInsert) {
  await tx.insert(maternityLeaves).values(row);
}

export async function updateMaternity(
  tx: Tx,
  id: string,
  changes: Partial<typeof maternityLeaves.$inferInsert>,
) {
  await tx
    .update(maternityLeaves)
    .set({ ...changes, updatedAt: new Date() })
    .where(eq(maternityLeaves.id, id));
}

export async function listMaternity(
  database: DbOrTx,
  filter: {
    branchIds: "all" | readonly string[];
    branchId?: string | undefined;
    employeeId?: string | undefined;
  },
  direction: "asc" | "desc",
  window: { limit: number; offset: number },
) {
  if (filter.branchIds !== "all" && filter.branchIds.length === 0) return { rows: [], total: 0 };
  const where = and(
    filter.branchIds === "all"
      ? undefined
      : inArray(maternityLeaves.branchId, [...filter.branchIds]),
    filter.branchId ? eq(maternityLeaves.branchId, filter.branchId) : undefined,
    filter.employeeId ? eq(maternityLeaves.employeeId, filter.employeeId) : undefined,
  );
  const by = direction === "asc" ? asc : desc;
  const [rows, [count]] = await Promise.all([
    database
      .select()
      .from(maternityLeaves)
      .where(where)
      .orderBy(by(maternityLeaves.startsOn))
      .limit(window.limit)
      .offset(window.offset),
    database
      .select({ total: sql<number>`count(*)::int` })
      .from(maternityLeaves)
      .where(where),
  ]);
  return { rows, total: count?.total ?? 0 };
}

/** An employee's approved (or paid) payslips for these periods: gross and days worked. */
export async function payslipBasis(
  database: DbOrTx,
  employeeId: string,
  periods: readonly string[],
): Promise<{ grossPaisa: number; workedDays: number; periods: string[] }> {
  const rows = await database
    .select({
      period: payrollRuns.period,
      grossPaisa: payslips.grossPaisa,
      workedDays: payslips.workedDays,
    })
    .from(payslips)
    .innerJoin(payrollRuns, eq(payrollRuns.id, payslips.runId))
    .where(
      and(
        eq(payslips.employeeId, employeeId),
        inArray(payrollRuns.period, [...periods]),
        inArray(payrollRuns.status, ["approved", "paid"]),
      ),
    );
  return {
    grossPaisa: rows.reduce((sum, row) => sum + row.grossPaisa, 0),
    // Days worked are kept in halves; the rate uses whole days worked.
    workedDays: Math.floor(rows.reduce((sum, row) => sum + Number(row.workedDays) * 2, 0) / 2),
    periods: [...new Set(rows.map((row) => row.period))].sort(),
  };
}

/** Income tax withheld per month (approved or paid runs) between two periods. */
export async function taxByPeriod(
  database: DbOrTx,
  from: string,
  to: string,
): Promise<{ period: string; withheldPaisa: number; employees: number }[]> {
  const result = await database.execute<{
    period: string;
    withheld: string;
    employees: number;
  }>(sql`
    select r.period, coalesce(-sum(l.amount_paisa), 0)::text as withheld,
      count(distinct p.employee_id)::int as employees
    from payslip_lines l
    join payslips p on p.id = l.payslip_id
    join payroll_runs r on r.id = p.run_id
    where l.code = 'income_tax' and r.status in ('approved', 'paid')
      and r.period between ${from} and ${to}
    group by r.period order by r.period`);
  return result.rows.map((row) => ({
    period: row.period,
    withheldPaisa: Number(row.withheld),
    employees: row.employees,
  }));
}

/** An employee's gross and tax per month of a fiscal year (approved or paid runs). */
export async function employeeTaxMonths(
  database: DbOrTx,
  employeeId: string,
  from: string,
  to: string,
) {
  const result = await database.execute<{ period: string; gross: string; tax: string }>(sql`
    select r.period, sum(p.gross_paisa)::text as gross,
      coalesce((select -sum(l.amount_paisa) from payslip_lines l
        join payslips p2 on p2.id = l.payslip_id
        join payroll_runs r2 on r2.id = p2.run_id
        where l.code = 'income_tax' and p2.employee_id = ${employeeId}
          and r2.period = r.period and r2.status in ('approved', 'paid')), 0)::text as tax
    from payslips p join payroll_runs r on r.id = p.run_id
    where p.employee_id = ${employeeId} and r.status in ('approved', 'paid')
      and r.period between ${from} and ${to}
    group by r.period order by r.period`);
  return result.rows.map((row) => ({
    period: row.period,
    grossPaisa: Number(row.gross),
    taxPaisa: Number(row.tax),
  }));
}

export function depositsBetween(database: DbOrTx, from: string, to: string) {
  return database
    .select()
    .from(salaryTaxDeposits)
    .where(sql`${salaryTaxDeposits.period} between ${from} and ${to}`);
}

export async function findDeposit(database: DbOrTx, id: string) {
  const [row] = await database.select().from(salaryTaxDeposits).where(eq(salaryTaxDeposits.id, id));
  return row;
}

export async function depositOfPeriod(tx: Tx, period: string) {
  const [row] = await tx
    .select()
    .from(salaryTaxDeposits)
    .where(eq(salaryTaxDeposits.period, period));
  return row;
}

export async function insertDeposit(tx: Tx, row: typeof salaryTaxDeposits.$inferInsert) {
  await tx.insert(salaryTaxDeposits).values(row);
}

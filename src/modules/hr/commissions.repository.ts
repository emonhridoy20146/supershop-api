/** Commission schemes and earnings (HRM-09, D-178). */
import type { CommissionRule } from "@supershop/shared";
import { and, asc, desc, eq, gte, inArray, isNull, lte, or, sql, type SQL } from "drizzle-orm";
import type { DbOrTx } from "../../db/client";
import { commissionEarnings, commissionSchemes, employees } from "../../db/schema";
import { inBranches, rowsOf, type SqlRow } from "../reports/report-kit";

export type SchemeRow = typeof commissionSchemes.$inferSelect;
export type EarningRow = typeof commissionEarnings.$inferSelect;

export async function insertScheme(
  database: DbOrTx,
  values: typeof commissionSchemes.$inferInsert,
): Promise<SchemeRow | undefined> {
  const [row] = await database
    .insert(commissionSchemes)
    .values(values)
    .onConflictDoNothing()
    .returning();
  return row;
}

export async function findScheme(
  database: DbOrTx,
  id: string,
  lock = false,
): Promise<SchemeRow | undefined> {
  const query = database.select().from(commissionSchemes).where(eq(commissionSchemes.id, id));
  const [row] = await (lock ? query.for("update") : query).limit(1);
  return row;
}

export async function updateScheme(
  database: DbOrTx,
  id: string,
  values: Partial<typeof commissionSchemes.$inferInsert>,
): Promise<SchemeRow | undefined> {
  const [row] = await database
    .update(commissionSchemes)
    .set({ ...values, updatedAt: new Date() })
    .where(eq(commissionSchemes.id, id))
    .returning();
  return row;
}

const SCHEME_SORT = { name: commissionSchemes.name, validFrom: commissionSchemes.validFrom };

export async function listSchemes(
  database: DbOrTx,
  input: {
    readonly active: "active" | "inactive" | "all";
    readonly q: string | undefined;
    readonly sort: { readonly field: keyof typeof SCHEME_SORT; readonly direction: "asc" | "desc" };
    readonly limit: number;
    readonly offset: number;
  },
): Promise<{ rows: SchemeRow[]; total: number }> {
  const where = and(
    input.active === "all" ? undefined : eq(commissionSchemes.isActive, input.active === "active"),
    input.q ? sql`${commissionSchemes.name} ilike ${input.q}` : undefined,
  );
  const column = SCHEME_SORT[input.sort.field];
  const [rows, counted] = await Promise.all([
    database
      .select()
      .from(commissionSchemes)
      .where(where)
      .orderBy(
        input.sort.direction === "asc" ? asc(column) : desc(column),
        asc(commissionSchemes.id),
      )
      .limit(input.limit)
      .offset(input.offset),
    database
      .select({ total: sql<number>`count(*)::int` })
      .from(commissionSchemes)
      .where(where),
  ]);
  return { rows, total: counted[0]?.total ?? 0 };
}

/** Active schemes valid on some day of a period. */
export async function schemesIn(
  database: DbOrTx,
  from: string,
  to: string,
  schemeId: string | null,
): Promise<SchemeRow[]> {
  return database
    .select()
    .from(commissionSchemes)
    .where(
      and(
        eq(commissionSchemes.isActive, true),
        lte(commissionSchemes.validFrom, to),
        or(isNull(commissionSchemes.validTo), gte(commissionSchemes.validTo, from)),
        schemeId ? eq(commissionSchemes.id, schemeId) : undefined,
      ),
    )
    .orderBy(asc(commissionSchemes.validFrom), asc(commissionSchemes.id));
}

/**
 * What each employee sold over the days a scheme covers, by the scheme's scope: the net (VAT left
 * out), margin and quantity they kept (returns taken out). Sales are the employee's own bills.
 */
export async function employeeBases(
  database: DbOrTx,
  input: { readonly from: string; readonly to: string; readonly rule: CommissionRule },
): Promise<SqlRow[]> {
  const rule = input.rule;
  const ids = (list: readonly string[]) =>
    sql.join(
      list.map((value) => sql`${value}::uuid`),
      sql`, `,
    );
  const branches: SQL = rule.branchIds ? inBranches(sql`s.branch_id`, rule.branchIds) : sql`true`;
  const people: SQL = rule.employeeIds ? sql`e.id in (${ids(rule.employeeIds)})` : sql`true`;
  const categories: SQL = rule.categoryIds
    ? sql`p.category_id in (select id from tree)`
    : sql`true`;
  const treeSeed: SQL = rule.categoryIds ? sql`id in (${ids(rule.categoryIds)})` : sql`false`;
  return rowsOf(
    database,
    sql`
    with recursive tree as (
      select id from categories where ${treeSeed}
      union all select c.id from categories c join tree on c.parent_id = tree.id
    )
    select e.id::text as employee_id, e.branch_id::text as branch_id,
      coalesce(sum(case when i.qty_milli = 0 then 0
        else round(i.net_paisa::numeric * (i.qty_milli - i.returned_milli) / i.qty_milli) end), 0)::text as net,
      coalesce(sum(round(i.unit_cost_paisa::numeric * (i.qty_milli - i.returned_milli) / 1000)), 0)::text as cost,
      coalesce(sum(i.qty_milli - i.returned_milli), 0)::text as qty
    from sale_items i
      join sales s on s.id = i.sale_id and s.sold_at = i.sold_at
      join employees e on e.user_id = s.cashier_id
      join variants v on v.id = i.variant_id join products p on p.id = v.product_id
    where s.status = 'completed' and s.business_date between ${input.from}::date and ${input.to}::date
      and ${branches} and ${people} and ${categories}
    group by e.id, e.branch_id`,
  );
}

export async function paidCount(
  database: DbOrTx,
  schemeId: string,
  period: string,
): Promise<number> {
  const [row] = await database
    .select({ total: sql<number>`count(*)::int` })
    .from(commissionEarnings)
    .where(
      and(
        eq(commissionEarnings.schemeId, schemeId),
        eq(commissionEarnings.period, period),
        sql`${commissionEarnings.payslipId} is not null`,
      ),
    );
  return row?.total ?? 0;
}

/** Replaces a scheme's unpaid earnings of a period (they are derived and not yet paid). */
export async function replaceEarnings(
  database: DbOrTx,
  schemeId: string,
  period: string,
  rows: readonly (typeof commissionEarnings.$inferInsert)[],
): Promise<void> {
  await database
    .delete(commissionEarnings)
    .where(
      and(
        eq(commissionEarnings.schemeId, schemeId),
        eq(commissionEarnings.period, period),
        isNull(commissionEarnings.payslipId),
      ),
    );
  if (rows.length > 0) await database.insert(commissionEarnings).values([...rows]);
}

const EARNING_SORT = { amount: commissionEarnings.amountPaisa, employee: employees.name };

export async function listEarnings(
  database: DbOrTx,
  input: {
    readonly branchIds: readonly string[] | "all";
    readonly period: string | undefined;
    readonly schemeId: string | undefined;
    readonly employeeId: string | undefined;
    readonly sort: {
      readonly field: keyof typeof EARNING_SORT;
      readonly direction: "asc" | "desc";
    };
    readonly limit: number;
    readonly offset: number;
  },
): Promise<{
  rows: (EarningRow & { schemeName: string; employeeName: string; employeeCode: string })[];
  total: number;
}> {
  const where = and(
    inBranches(sql`${commissionEarnings.branchId}`, input.branchIds),
    input.period ? eq(commissionEarnings.period, input.period) : undefined,
    input.schemeId ? eq(commissionEarnings.schemeId, input.schemeId) : undefined,
    input.employeeId ? eq(commissionEarnings.employeeId, input.employeeId) : undefined,
  );
  const column = EARNING_SORT[input.sort.field];
  const base = database
    .select({
      earning: commissionEarnings,
      schemeName: commissionSchemes.name,
      employeeName: employees.name,
      employeeCode: employees.code,
    })
    .from(commissionEarnings)
    .innerJoin(commissionSchemes, eq(commissionSchemes.id, commissionEarnings.schemeId))
    .innerJoin(employees, eq(employees.id, commissionEarnings.employeeId))
    .where(where);
  const [rows, counted] = await Promise.all([
    base
      .orderBy(
        input.sort.direction === "asc" ? asc(column) : desc(column),
        asc(commissionEarnings.id),
      )
      .limit(input.limit)
      .offset(input.offset),
    database
      .select({ total: sql<number>`count(*)::int` })
      .from(commissionEarnings)
      .where(where),
  ]);
  return {
    rows: rows.map((row) => ({
      ...row.earning,
      schemeName: row.schemeName,
      employeeName: row.employeeName,
      employeeCode: row.employeeCode,
    })),
    total: counted[0]?.total ?? 0,
  };
}

/** Unpaid earnings of a month for some employees, with the scheme's name (payroll lines). */
export async function unpaidFor(
  database: DbOrTx,
  period: string,
  employeeIds: readonly string[],
): Promise<{ employeeId: string; schemeName: string; amountPaisa: number }[]> {
  if (employeeIds.length === 0) return [];
  return database
    .select({
      employeeId: commissionEarnings.employeeId,
      schemeName: commissionSchemes.name,
      amountPaisa: commissionEarnings.amountPaisa,
    })
    .from(commissionEarnings)
    .innerJoin(commissionSchemes, eq(commissionSchemes.id, commissionEarnings.schemeId))
    .where(
      and(
        eq(commissionEarnings.period, period),
        inArray(commissionEarnings.employeeId, [...employeeIds]),
        isNull(commissionEarnings.payslipId),
      ),
    )
    .orderBy(asc(commissionSchemes.name));
}

/** On payroll approval: the month's unpaid earnings of each paid employee point at the payslip. */
export async function markPaid(
  database: DbOrTx,
  period: string,
  slips: readonly { readonly id: string; readonly employeeId: string }[],
): Promise<void> {
  await Promise.all(
    slips.map((slip) =>
      database
        .update(commissionEarnings)
        .set({ payslipId: slip.id })
        .where(
          and(
            eq(commissionEarnings.period, period),
            eq(commissionEarnings.employeeId, slip.employeeId),
            isNull(commissionEarnings.payslipId),
          ),
        ),
    ),
  );
}

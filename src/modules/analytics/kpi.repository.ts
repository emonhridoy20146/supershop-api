/** KPI targets and the actuals they are judged against (BIZ-10, D-176). */
import { and, asc, eq, gte, lte, sql, type SQL } from "drizzle-orm";
import type { DbOrTx } from "../../db/client";
import { kpiTargets } from "../../db/schema";
import { inBranches, rowsOf, type SqlRow } from "../reports/report-kit";

export type KpiTargetRow = typeof kpiTargets.$inferSelect;

export async function insertTarget(
  database: DbOrTx,
  values: typeof kpiTargets.$inferInsert,
): Promise<KpiTargetRow | undefined> {
  const [row] = await database.insert(kpiTargets).values(values).onConflictDoNothing().returning();
  return row;
}

export async function findTarget(database: DbOrTx, id: string): Promise<KpiTargetRow | undefined> {
  const [row] = await database.select().from(kpiTargets).where(eq(kpiTargets.id, id)).limit(1);
  return row;
}

export async function lockTarget(database: DbOrTx, id: string): Promise<KpiTargetRow | undefined> {
  const [row] = await database
    .select()
    .from(kpiTargets)
    .where(eq(kpiTargets.id, id))
    .for("update")
    .limit(1);
  return row;
}

export async function updateTarget(
  database: DbOrTx,
  id: string,
  values: Partial<typeof kpiTargets.$inferInsert>,
): Promise<KpiTargetRow | undefined> {
  const [row] = await database
    .update(kpiTargets)
    .set({ ...values, updatedAt: new Date() })
    .where(eq(kpiTargets.id, id))
    .returning();
  return row;
}

/** Targets whose period contains a day, oldest first. */
export async function targetsOn(
  database: DbOrTx,
  input: {
    readonly date: string;
    readonly subject: string | undefined;
    readonly activeOnly: boolean;
  },
): Promise<KpiTargetRow[]> {
  return database
    .select()
    .from(kpiTargets)
    .where(
      and(
        lte(kpiTargets.startsOn, input.date),
        gte(kpiTargets.endsOn, input.date),
        input.subject ? sql`${kpiTargets.subject} = ${input.subject}` : undefined,
        input.activeOnly ? eq(kpiTargets.isActive, true) : undefined,
      ),
    )
    .orderBy(asc(kpiTargets.startsOn), asc(kpiTargets.id));
}

/** Names of the subjects of targets: branches, categories, users and suppliers. */
export async function subjectNames(
  database: DbOrTx,
  ids: readonly string[],
): Promise<Map<string, string>> {
  if (ids.length === 0) return new Map();
  const list = sql.join(
    ids.map((id) => sql`${id}::uuid`),
    sql`, `,
  );
  const rows = await rowsOf(
    database,
    sql`
    select id::text, name from branches where id in (${list})
    union all select id::text, name from categories where id in (${list})
    union all select id::text, name from users where id in (${list})
    union all select id::text, name from suppliers where id in (${list})`,
  );
  return new Map(rows.map((row) => [String(row.id), String(row.name)]));
}

export async function markAlerted(database: DbOrTx, id: string, date: string): Promise<void> {
  await database.update(kpiTargets).set({ lastAlertedOn: date }).where(eq(kpiTargets.id, id));
}

/**
 * The raw sums a target's KPI is worked out from, between two days: bills (whole sales), their
 * value with VAT, and the lines' kept quantity, net and cost (returns taken out, VAT left out).
 * Category targets count the category and everything under it.
 */
export async function kpiSums(
  database: DbOrTx,
  input: {
    readonly from: string;
    readonly to: string;
    readonly branchIds: readonly string[] | "all";
    readonly cashierId: string | null;
    readonly categoryId: string | null;
  },
): Promise<SqlRow> {
  const cashier: SQL = input.cashierId ? sql`and s.cashier_id = ${input.cashierId}::uuid` : sql``;
  const category: SQL = input.categoryId ? sql`and p.category_id in (select id from tree)` : sql``;
  const rows = await rowsOf(
    database,
    sql`
    with recursive tree as (
      select id from categories where id = ${input.categoryId}::uuid
      union all select c.id from categories c join tree on c.parent_id = tree.id
    ),
    bills as (
      select s.id, s.sold_at, s.net_paisa + s.vat_paisa as value
      from sales s
      where s.status = 'completed' and s.business_date between ${input.from}::date and ${input.to}::date
        and ${inBranches(sql`s.branch_id`, input.branchIds)} ${cashier}
    ),
    lines as (
      select i.qty_milli - i.returned_milli as qty,
        case when i.qty_milli = 0 then 0
          else round(i.net_paisa::numeric * (i.qty_milli - i.returned_milli) / i.qty_milli) end as net,
        round(i.unit_cost_paisa::numeric * (i.qty_milli - i.returned_milli) / 1000) as cost
      from sale_items i join bills b on b.id = i.sale_id and b.sold_at = i.sold_at
        join variants v on v.id = i.variant_id join products p on p.id = v.product_id
      where true ${category}
    )
    select (select count(*) from bills)::int as bills,
      (select coalesce(sum(value), 0) from bills)::text as value,
      (select coalesce(sum(qty), 0) from lines)::text as qty,
      (select coalesce(sum(net), 0) from lines)::text as net,
      (select coalesce(sum(cost), 0) from lines)::text as cost`,
  );
  return rows[0] ?? {};
}

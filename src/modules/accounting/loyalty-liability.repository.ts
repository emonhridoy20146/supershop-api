import type { LoyaltyDayInput } from "@supershop/shared";
import { and, asc, desc, gte, lte, sql, type SQL } from "drizzle-orm";
import type { DbOrTx } from "../../db/client";
import { loyaltyLiabilityRuns } from "../../db/schema";
import { num, rowsOf } from "../reports/report-kit";

export type LoyaltyLiabilityRunRow = typeof loyaltyLiabilityRuns.$inferSelect;
type Movements = { -readonly [K in keyof LoyaltyDayInput["movements"]]: number };

/** Serialises measurement runs (a transaction-scoped advisory lock). */
export async function lockRuns(database: DbOrTx): Promise<void> {
  await database.execute(sql`select pg_advisory_xact_lock(hashtext('loyalty_liability_runs'))`);
}

export async function latest(database: DbOrTx): Promise<LoyaltyLiabilityRunRow | undefined> {
  const [row] = await database
    .select()
    .from(loyaltyLiabilityRuns)
    .orderBy(desc(loyaltyLiabilityRuns.businessDate))
    .limit(1);
  return row;
}

export async function insert(
  database: DbOrTx,
  values: typeof loyaltyLiabilityRuns.$inferInsert,
): Promise<void> {
  await database.insert(loyaltyLiabilityRuns).values(values);
}

export async function list(
  database: DbOrTx,
  range: { readonly from?: string | undefined; readonly to?: string | undefined },
): Promise<LoyaltyLiabilityRunRow[]> {
  const where: SQL[] = [];
  if (range.from) where.push(gte(loyaltyLiabilityRuns.businessDate, range.from));
  if (range.to) where.push(lte(loyaltyLiabilityRuns.businessDate, range.to));
  return database
    .select()
    .from(loyaltyLiabilityRuns)
    .where(and(...where))
    .orderBy(asc(loyaltyLiabilityRuns.businessDate));
}

/** Points outstanding at the end of the day before `date`. */
export async function pointsBefore(database: DbOrTx, date: string): Promise<number> {
  const [row] = await rowsOf(
    database,
    sql`select coalesce(sum(points), 0)::text as points from points_ledger where business_date < ${date}`,
  );
  return num(row?.points);
}

/**
 * One day's points movements, as counts. Points moved by a customer merge leave the total
 * unchanged and are left out.
 */
export async function dayMovements(database: DbOrTx, date: string): Promise<Movements> {
  const rows = await rowsOf(
    database,
    sql`
    select type::text as type, coalesce(ref_type, '') = 'sale' as with_sale, points > 0 as plus,
      sum(abs(points))::text as points
    from points_ledger
    where business_date = ${date} and coalesce(ref_type, '') <> 'customer_merge'
    group by 1, 2, 3`,
  );
  const movements: Movements = {
    earnedWithSales: 0,
    granted: 0,
    changeIn: 0,
    changeOut: 0,
    redeemed: 0,
    restored: 0,
    reversed: 0,
    expired: 0,
    removed: 0,
  };
  const bucket = (row: Record<string, unknown>): keyof Movements => {
    const plus = row.plus === true;
    const byType: Record<string, keyof Movements> = {
      earn: row.with_sale === true ? "earnedWithSales" : "granted",
      adjust: plus ? "granted" : "removed",
      change: plus ? "changeIn" : "changeOut",
      redeem: "redeemed",
      restore: "restored",
      reverse: "reversed",
      expire: "expired",
    };
    return byType[String(row.type)] ?? "expired";
  };
  return rows.reduce<Movements>((sum, row) => {
    const key = bucket(row);
    return { ...sum, [key]: sum[key] + num(row.points) };
  }, movements);
}

/** Net face value (debits less credits) booked to "loyalty points redeemed" by sales and returns. */
export async function faceValue(database: DbOrTx, date: string): Promise<number> {
  const [row] = await rowsOf(
    database,
    sql`
    select coalesce(sum(l.debit_paisa - l.credit_paisa), 0)::text as amount
    from journal_lines l
    join accounts a on a.id = l.account_id
    join journal_entries e on e.id = l.journal_entry_id
    where a.system_key = 'loyalty_expense' and l.business_date = ${date}
      and e.source_type in ('sale', 'sale_return')`,
  );
  return num(row?.amount);
}

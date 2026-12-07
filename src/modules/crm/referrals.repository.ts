/** Queries of the referral programme (task 7.6, MKT-07, D-168). */
import { and, asc, desc, eq, inArray, or, sql, type SQL } from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import { isPgError, PG_ERROR } from "../../db/errors";
import { customers, referrals } from "../../db/schema";

export type ReferralRow = typeof referrals.$inferSelect;

export async function customerBrief(database: DbOrTx, id: string) {
  const [row] = await database
    .select({
      id: customers.id,
      isActive: customers.isActive,
      referralCode: customers.referralCode,
    })
    .from(customers)
    .where(eq(customers.id, id));
  return row;
}

export async function customerByCode(database: DbOrTx, code: string) {
  const [row] = await database
    .select({
      id: customers.id,
      isActive: customers.isActive,
      referralCode: customers.referralCode,
    })
    .from(customers)
    .where(eq(customers.referralCode, code));
  return row;
}

/** Sets the code if the customer has none; false when another customer has the code. */
export async function setReferralCode(
  database: DbOrTx,
  customerId: string,
  code: string,
): Promise<boolean> {
  try {
    await database
      .update(customers)
      .set({ referralCode: code })
      .where(and(eq(customers.id, customerId), sql`${customers.referralCode} is null`));
    return true;
  } catch (error) {
    if (isPgError(error, PG_ERROR.UNIQUE_VIOLATION, "customers_referral_code_uq")) return false;
    throw error;
  }
}

export async function customersOf(
  database: DbOrTx,
  ids: readonly string[],
): Promise<Map<string, { name: string; code: string }>> {
  if (ids.length === 0) return new Map();
  const rows = await database
    .select({ id: customers.id, name: customers.name, code: customers.code })
    .from(customers)
    .where(inArray(customers.id, [...new Set(ids)]));
  return new Map(rows.map((row) => [row.id, { name: row.name, code: row.code }]));
}

export async function countsOf(
  database: DbOrTx,
  referrerId: string,
): Promise<{ total: number; rewarded: number }> {
  const [row] = await database
    .select({
      total: sql<number>`count(*)::int`,
      rewarded: sql<number>`count(*) filter (where ${referrals.status} = 'rewarded')::int`,
    })
    .from(referrals)
    .where(eq(referrals.referrerId, referrerId));
  return row ?? { total: 0, rewarded: 0 };
}

export async function hasPurchases(database: DbOrTx, customerId: string): Promise<boolean> {
  const result = await database.execute<{ found: boolean }>(
    sql`select exists (select 1 from sales where customer_id = ${customerId} and status = 'completed') as found`,
  );
  return result.rows[0]?.found === true;
}

export async function findReferral(database: DbOrTx, id: string): Promise<ReferralRow | undefined> {
  const [row] = await database.select().from(referrals).where(eq(referrals.id, id));
  return row;
}

export async function lockReferral(tx: Tx, id: string): Promise<ReferralRow | undefined> {
  const [row] = await tx.select().from(referrals).where(eq(referrals.id, id)).for("update");
  return row;
}

export async function insertReferral(tx: Tx, values: typeof referrals.$inferInsert): Promise<void> {
  await tx.insert(referrals).values(values);
}

export function isRefereeTaken(error: unknown): boolean {
  return isPgError(error, PG_ERROR.UNIQUE_VIOLATION, "referrals_referee_uq");
}

export async function updateReferral(
  tx: Tx,
  id: string,
  values: Partial<typeof referrals.$inferInsert>,
): Promise<void> {
  await tx.update(referrals).set(values).where(eq(referrals.id, id));
}

export async function listReferrals(
  database: DbOrTx,
  where: SQL | undefined,
  sortAsc: boolean,
  window: { limit: number; offset: number },
): Promise<{ rows: ReferralRow[]; total: number }> {
  const by = sortAsc ? asc : desc;
  const [rows, total] = await Promise.all([
    database
      .select()
      .from(referrals)
      .where(where)
      .orderBy(by(referrals.createdAt), by(referrals.id))
      .limit(window.limit)
      .offset(window.offset),
    database.$count(referrals, where),
  ]);
  return { rows, total };
}

export function pendingReferrals(database: DbOrTx): Promise<ReferralRow[]> {
  return database
    .select()
    .from(referrals)
    .where(or(eq(referrals.status, "pending"), eq(referrals.status, "qualified")))
    .orderBy(asc(referrals.createdAt), asc(referrals.id));
}

/** The new customer's spend (sales less returns) since the referral, up to its last day. */
export async function spendSinceReferral(
  database: DbOrTx,
  referral: ReferralRow,
): Promise<{
  totalPaisa: number;
  lastSaleId: string | null;
  lastSaleNumber: string | null;
  branchId: string | null;
}> {
  const result = await database.execute<{
    total: string;
    sale_id: string | null;
    sale_number: string | null;
    branch_id: string | null;
  }>(sql`
    with bought as (
      select id, invoice_no, branch_id, sold_at, total_paisa from sales
      where customer_id = ${referral.refereeId} and status = 'completed'
        and sold_at >= ${referral.createdAt.toISOString()} and business_date <= ${referral.qualifyBy}
    )
    select (
      coalesce((select sum(total_paisa) from bought), 0)
      - coalesce((select sum(r.amount_paisa) from sale_returns r
          where r.customer_id = ${referral.refereeId} and r.original_sale_id in (select id from bought)), 0)
    )::text as total,
    (select id from bought order by sold_at desc limit 1) as sale_id,
    (select invoice_no from bought order by sold_at desc limit 1) as sale_number,
    (select branch_id from bought order by sold_at desc limit 1) as branch_id`);
  const row = result.rows[0];
  return {
    totalPaisa: Number(row?.total ?? 0),
    lastSaleId: row?.sale_id ?? null,
    lastSaleNumber: row?.sale_number ?? null,
    branchId: row?.branch_id ?? null,
  };
}

/** Referrals the referrer was rewarded for in the calendar month of `today`. */
export async function rewardedThisMonth(
  database: DbOrTx,
  referrerId: string,
  today: string,
): Promise<number> {
  const result = await database.execute<{ n: number }>(sql`
    select count(*)::int as n from referrals
    where referrer_id = ${referrerId} and status = 'rewarded'
      and (rewarded_at at time zone 'Asia/Dhaka')::date >= date_trunc('month', ${today}::date)::date`);
  return result.rows[0]?.n ?? 0;
}

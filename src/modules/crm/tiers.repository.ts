/** Queries of membership tiers (task 7.6, MKT-01, D-168). */
import { asc, desc, eq, sql, type SQL } from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import { customerTiers, customers, tierHistory, tiers } from "../../db/schema";

export type TierRow = typeof tiers.$inferSelect;
export type CustomerTierRow = typeof customerTiers.$inferSelect;
export type TierHistoryRow = typeof tierHistory.$inferSelect;

export async function memberCounts(database: DbOrTx): Promise<Map<string, number>> {
  const rows = await database
    .select({ tierId: customerTiers.tierId, n: sql<number>`count(*)::int` })
    .from(customerTiers)
    .groupBy(customerTiers.tierId);
  return new Map(rows.map((row) => [row.tierId, row.n]));
}

export async function listTiers(
  database: DbOrTx,
  where: SQL | undefined,
  orderBy: SQL[],
  window: { limit: number; offset: number },
): Promise<{ rows: TierRow[]; total: number }> {
  const [rows, total] = await Promise.all([
    database
      .select()
      .from(tiers)
      .where(where)
      .orderBy(...orderBy, asc(tiers.id))
      .limit(window.limit)
      .offset(window.offset),
    database.$count(tiers, where),
  ]);
  return { rows, total };
}

export function allTiers(database: DbOrTx): Promise<TierRow[]> {
  return database.select().from(tiers).orderBy(asc(tiers.rank), asc(tiers.id));
}

export async function findTier(database: DbOrTx, id: string): Promise<TierRow | undefined> {
  const [row] = await database.select().from(tiers).where(eq(tiers.id, id));
  return row;
}

export async function lockTier(tx: Tx, id: string): Promise<TierRow | undefined> {
  const [row] = await tx.select().from(tiers).where(eq(tiers.id, id)).for("update");
  return row;
}

/** Active tiers, locked so two edits cannot break the ladder together. */
export function lockActiveTiers(tx: Tx): Promise<TierRow[]> {
  return tx.select().from(tiers).where(eq(tiers.isActive, true)).for("update");
}

export async function insertTier(tx: Tx, values: typeof tiers.$inferInsert): Promise<void> {
  await tx.insert(tiers).values(values);
}

export async function updateTier(
  tx: Tx,
  id: string,
  values: Partial<typeof tiers.$inferInsert>,
): Promise<void> {
  await tx.update(tiers).set(values).where(eq(tiers.id, id));
}

export async function customerExists(database: DbOrTx, id: string): Promise<boolean> {
  const [row] = await database
    .select({ id: customers.id })
    .from(customers)
    .where(eq(customers.id, id));
  return row !== undefined;
}

export async function findCustomerTier(
  database: DbOrTx,
  customerId: string,
): Promise<CustomerTierRow | undefined> {
  const [row] = await database
    .select()
    .from(customerTiers)
    .where(eq(customerTiers.customerId, customerId));
  return row;
}

export async function lockCustomerTier(
  tx: Tx,
  customerId: string,
): Promise<CustomerTierRow | undefined> {
  const [row] = await tx
    .select()
    .from(customerTiers)
    .where(eq(customerTiers.customerId, customerId))
    .for("update");
  return row;
}

export async function upsertCustomerTier(
  tx: Tx,
  values: {
    customerId: string;
    tierId: string;
    since: string;
    validUntil: string;
    qualifyingSpendPaisa?: number;
  },
): Promise<void> {
  await tx
    .insert(customerTiers)
    .values(values)
    .onConflictDoUpdate({
      target: customerTiers.customerId,
      set: {
        tierId: values.tierId,
        since: values.since,
        validUntil: values.validUntil,
        ...(values.qualifyingSpendPaisa === undefined
          ? {}
          : { qualifyingSpendPaisa: values.qualifyingSpendPaisa }),
        evaluatedAt: new Date(),
      },
    });
}

export async function touchCustomerTier(
  tx: Tx,
  customerId: string,
  spendPaisa: number,
): Promise<void> {
  await tx
    .update(customerTiers)
    .set({ qualifyingSpendPaisa: spendPaisa, evaluatedAt: new Date() })
    .where(eq(customerTiers.customerId, customerId));
}

export async function deleteCustomerTier(tx: Tx, customerId: string): Promise<void> {
  await tx.delete(customerTiers).where(eq(customerTiers.customerId, customerId));
}

export async function insertHistory(
  tx: Tx,
  values: typeof tierHistory.$inferInsert,
): Promise<void> {
  await tx.insert(tierHistory).values(values);
}

export function historyOf(
  database: DbOrTx,
  customerId: string,
  limit: number,
): Promise<TierHistoryRow[]> {
  return database
    .select()
    .from(tierHistory)
    .where(eq(tierHistory.customerId, customerId))
    .orderBy(desc(tierHistory.createdAt), desc(tierHistory.id))
    .limit(limit);
}

/**
 * Qualifying spend from `fromDate` (a business date): completed sales less returns, per customer.
 * Customers holding a tier are included with 0 so a tier can run out.
 */
export async function spendSince(
  database: DbOrTx,
  fromDate: string,
  fromInstant: Date,
  customerId?: string,
): Promise<Map<string, number>> {
  const only = customerId ? sql`and customer_id = ${customerId}` : sql``;
  const result = await database.execute<{ customer_id: string; spend: string }>(sql`
    select customer_id, sum(amount)::text as spend from (
      select customer_id, total_paisa as amount from sales
      where status = 'completed' and customer_id is not null
        and sold_at >= ${fromInstant.toISOString()} and business_date >= ${fromDate} ${only}
      union all
      select customer_id, -amount_paisa from sale_returns
      where customer_id is not null and business_date >= ${fromDate} ${only}
      union all
      select customer_id, 0 from customer_tiers where true ${only}
    ) s group by customer_id`);
  return new Map(result.rows.map((row) => [row.customer_id, Math.max(0, Number(row.spend))]));
}

/** The tier and earn multiplier the pricing engine uses for a customer. */
export async function activeTierOf(
  database: DbOrTx,
  customerId: string,
  today: string,
): Promise<{ tierId: string; earnMultiplierBp: number } | null> {
  const [row] = await database
    .select({ tierId: tiers.id, earnMultiplierBp: tiers.earnMultiplierBp })
    .from(customerTiers)
    .innerJoin(tiers, eq(tiers.id, customerTiers.tierId))
    .where(
      sql`${customerTiers.customerId} = ${customerId} and ${tiers.isActive} and ${customerTiers.validUntil} >= ${today}`,
    );
  return row ?? null;
}

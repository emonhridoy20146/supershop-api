import { and, asc, desc, eq, inArray } from "drizzle-orm";
import type { DbOrTx } from "../../db/client";
import { customerConsents } from "../../db/schema";

export type ConsentRow = typeof customerConsents.$inferSelect;

/** Every consent record of the customer, oldest first. */
export function consentEventsOf(database: DbOrTx, customerId: string): Promise<ConsentRow[]> {
  return database
    .select()
    .from(customerConsents)
    .where(eq(customerConsents.customerId, customerId))
    .orderBy(asc(customerConsents.recordedAt), asc(customerConsents.id));
}

export function consentHistory(database: DbOrTx, customerId: string): Promise<ConsentRow[]> {
  return database
    .select()
    .from(customerConsents)
    .where(eq(customerConsents.customerId, customerId))
    .orderBy(desc(customerConsents.recordedAt), desc(customerConsents.id));
}

export async function findConsent(database: DbOrTx, id: string): Promise<ConsentRow | null> {
  const [row] = await database.select().from(customerConsents).where(eq(customerConsents.id, id));
  return row ?? null;
}

export async function insertConsent(
  database: DbOrTx,
  values: typeof customerConsents.$inferInsert,
): Promise<void> {
  await database.insert(customerConsents).values(values);
}

/** The loyalty records of the customers, oldest first. */
export function loyaltyEventsOf(
  database: DbOrTx,
  customerIds: readonly string[],
): Promise<ConsentRow[]> {
  return database
    .select()
    .from(customerConsents)
    .where(
      and(
        inArray(customerConsents.customerId, [...customerIds]),
        eq(customerConsents.purpose, "loyalty"),
      ),
    )
    .orderBy(asc(customerConsents.recordedAt), asc(customerConsents.id));
}

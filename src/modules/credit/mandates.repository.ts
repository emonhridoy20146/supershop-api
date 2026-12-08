/** CRD-20 (D-202): queries for bKash auto-debit agreements and their charges. */
import { and, desc, eq, inArray, lte, sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { DbOrTx, Tx } from "../../db/client";
import { creditInvoices, creditMandates, customers, paymentIntents, users } from "../../db/schema";

export type MandateRow = typeof creditMandates.$inferSelect;
export type ChargeRow = typeof paymentIntents.$inferSelect;

const canceller = alias(users, "canceller");

export interface MandateListed {
  readonly mandate: MandateRow;
  readonly customerCode: string;
  readonly customerName: string;
  readonly cancelledByName: string | null;
}

function listed(database: DbOrTx) {
  return database
    .select({
      mandate: creditMandates,
      customerCode: customers.code,
      customerName: customers.name,
      cancelledByName: canceller.name,
    })
    .from(creditMandates)
    .innerJoin(customers, eq(customers.id, creditMandates.customerId))
    .leftJoin(canceller, eq(canceller.id, creditMandates.cancelledBy));
}

export async function findMandate(
  database: DbOrTx,
  id: string,
): Promise<MandateListed | undefined> {
  const [row] = await listed(database).where(eq(creditMandates.id, id));
  return row;
}

export async function findByReference(
  database: DbOrTx,
  reference: string,
): Promise<MandateRow | undefined> {
  const [row] = await database
    .select()
    .from(creditMandates)
    .where(eq(creditMandates.reference, reference));
  return row;
}

export async function lockMandate(tx: Tx, id: string): Promise<MandateRow | undefined> {
  const [row] = await tx
    .select()
    .from(creditMandates)
    .where(eq(creditMandates.id, id))
    .for("update");
  return row;
}

/** The customer's latest agreement (live or not). */
export async function latestOf(
  database: DbOrTx,
  customerId: string,
): Promise<MandateRow | undefined> {
  const [row] = await database
    .select()
    .from(creditMandates)
    .where(eq(creditMandates.customerId, customerId))
    .orderBy(desc(creditMandates.createdAt), desc(creditMandates.id))
    .limit(1);
  return row;
}

export async function listMandates(
  database: DbOrTx,
  where: SQL | undefined,
  order: SQL,
  window: { readonly limit: number; readonly offset: number },
): Promise<{ rows: MandateListed[]; total: number }> {
  const [rows, totals] = await Promise.all([
    listed(database)
      .where(where)
      .orderBy(order, creditMandates.id)
      .limit(window.limit)
      .offset(window.offset),
    database
      .select({ count: sql<number>`count(*)::int` })
      .from(creditMandates)
      .where(where),
  ]);
  return { rows, total: totals[0]?.count ?? 0 };
}

export async function insertMandate(
  tx: Tx,
  row: typeof creditMandates.$inferInsert,
): Promise<void> {
  await tx.insert(creditMandates).values(row);
}

export async function updateMandate(
  tx: Tx,
  id: string,
  patch: Partial<typeof creditMandates.$inferInsert>,
): Promise<void> {
  await tx
    .update(creditMandates)
    .set({ ...patch, updatedAt: new Date() })
    .where(eq(creditMandates.id, id));
}

/** The latest charge of each agreement. */
export async function lastCharges(
  database: DbOrTx,
  mandateIds: readonly string[],
): Promise<Map<string, ChargeRow>> {
  if (mandateIds.length === 0) return new Map();
  const rows = await database
    .selectDistinctOn([paymentIntents.mandateId])
    .from(paymentIntents)
    .where(inArray(paymentIntents.mandateId, [...mandateIds]))
    .orderBy(paymentIntents.mandateId, desc(paymentIntents.createdAt), desc(paymentIntents.id));
  return new Map(rows.map((row) => [row.mandateId ?? "", row]));
}

/** Active agreements whose charge day has come this month. */
export async function dueMandates(database: DbOrTx, day: number): Promise<MandateRow[]> {
  return database
    .select()
    .from(creditMandates)
    .where(and(eq(creditMandates.status, "active"), lte(creditMandates.dayOfMonth, day)))
    .orderBy(creditMandates.dayOfMonth, creditMandates.id);
}

/** What has fallen due by `asOf`: the open part of the bills due on or before it. */
export async function dueBy(database: DbOrTx, customerId: string, asOf: string): Promise<number> {
  const [row] = await database
    .select({
      due: sql<string>`coalesce(sum(${creditInvoices.amountPaisa} - ${creditInvoices.paidPaisa} - ${creditInvoices.creditedPaisa}), 0)::text`,
    })
    .from(creditInvoices)
    .where(
      and(
        eq(creditInvoices.customerId, customerId),
        eq(creditInvoices.status, "open"),
        lte(creditInvoices.dueDate, asOf),
      ),
    );
  return Number(row?.due ?? 0);
}

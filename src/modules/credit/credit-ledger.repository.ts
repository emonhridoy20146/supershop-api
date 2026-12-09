import { and, asc, eq, gt, inArray, lt, sql } from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import { creditAccounts, creditInvoices, customerLedger, heldCarts } from "../../db/schema";
import { openPhone } from "../customers/sealed";

export type CreditAccountRow = typeof creditAccounts.$inferSelect;
export type CreditItemRow = typeof creditInvoices.$inferSelect;
export type LedgerRow = typeof customerLedger.$inferSelect;

export async function lockAccount(
  tx: Tx,
  customerId: string,
): Promise<CreditAccountRow | undefined> {
  const [row] = await tx
    .select()
    .from(creditAccounts)
    .where(eq(creditAccounts.customerId, customerId))
    .for("update");
  return row;
}

export async function findAccount(
  database: DbOrTx,
  customerId: string,
): Promise<CreditAccountRow | undefined> {
  const [row] = await database
    .select()
    .from(creditAccounts)
    .where(eq(creditAccounts.customerId, customerId));
  return row;
}

export async function updateAccount(
  tx: Tx,
  customerId: string,
  values: Partial<typeof creditAccounts.$inferInsert>,
): Promise<CreditAccountRow> {
  const [row] = await tx
    .update(creditAccounts)
    .set(values)
    .where(eq(creditAccounts.customerId, customerId))
    .returning();
  if (!row) throw new Error("credit account update returned nothing");
  return row;
}

/** Open items oldest first (due date, then date, then id): the FIFO order (docs/07 §8.5). */
export function openItems(database: DbOrTx, customerId: string) {
  return database
    .select()
    .from(creditInvoices)
    .where(and(eq(creditInvoices.customerId, customerId), eq(creditInvoices.status, "open")))
    .orderBy(asc(creditInvoices.dueDate), asc(creditInvoices.businessDate), asc(creditInvoices.id));
}

export async function lockItems(tx: Tx, ids: readonly string[]): Promise<CreditItemRow[]> {
  if (ids.length === 0) return [];
  return tx
    .select()
    .from(creditInvoices)
    .where(inArray(creditInvoices.id, [...ids]))
    .orderBy(asc(creditInvoices.id))
    .for("update");
}

export async function findItem(database: DbOrTx, id: string): Promise<CreditItemRow | undefined> {
  const [row] = await database.select().from(creditInvoices).where(eq(creditInvoices.id, id));
  return row;
}

export async function insertItem(tx: Tx, row: typeof creditInvoices.$inferInsert): Promise<void> {
  await tx.insert(creditInvoices).values(row);
}

export async function settleItem(
  tx: Tx,
  id: string,
  values: { paidPaisa: number; creditedPaisa: number; status: CreditItemRow["status"] },
): Promise<void> {
  await tx
    .update(creditInvoices)
    .set({ ...values, updatedAt: new Date() })
    .where(eq(creditInvoices.id, id));
}

export async function findLedgerEntry(
  database: DbOrTx,
  type: LedgerRow["type"],
  refType: string,
  refId: string,
): Promise<LedgerRow | undefined> {
  const [row] = await database
    .select()
    .from(customerLedger)
    .where(
      and(
        eq(customerLedger.type, type),
        eq(customerLedger.refType, refType),
        eq(customerLedger.refId, refId),
      ),
    );
  return row;
}

export async function insertLedgerEntry(
  tx: Tx,
  row: typeof customerLedger.$inferInsert,
): Promise<void> {
  await tx.insert(customerLedger).values(row);
}

/** The earliest due date of an open item that is past due on `today`. */
export async function earliestOverdue(
  database: DbOrTx,
  customerId: string,
  today: string,
): Promise<string | null> {
  const [row] = await database
    .select({ dueDate: sql<string | null>`min(${creditInvoices.dueDate})::text` })
    .from(creditInvoices)
    .where(
      and(
        eq(creditInvoices.customerId, customerId),
        eq(creditInvoices.status, "open"),
        lt(creditInvoices.dueDate, today),
      ),
    );
  return row?.dueDate ?? null;
}

/** Accounts whose cached overdue date may be stale (the nightly refresh). */
export async function accountsWithOpenItems(database: DbOrTx): Promise<string[]> {
  const rows = await database
    .selectDistinct({ customerId: creditAccounts.customerId })
    .from(creditAccounts)
    .where(gt(creditAccounts.balancePaisa, 0));
  const stale = await database
    .selectDistinct({ customerId: creditAccounts.customerId })
    .from(creditAccounts)
    .where(sql`${creditAccounts.overdueSince} is not null`);
  return [...new Set([...rows, ...stale].map((row) => row.customerId))];
}

/**
 * CRD-15: credit held by bills put aside at counters (the credit part of each held bill of the
 * customer). Online orders join this when the storefront takes credit (phase 5).
 */
export async function heldCreditOf(database: DbOrTx, customerId: string): Promise<number> {
  const result = await database.execute<{ held: string | null }>(sql`
    select coalesce(sum((payment->>'amountPaisa')::bigint), 0)::text as held
    from ${heldCarts} cart, jsonb_array_elements(cart.cart->'payments') payment
    where cart.cart->>'customerId' = ${customerId} and payment->>'method' = 'credit'`);
  return Number(result.rows[0]?.held ?? 0);
}

/** CRD-18: accounts that may need an automatic hold put on or taken off. */
export async function autoHoldCandidates(database: DbOrTx): Promise<string[]> {
  const rows = await database
    .select({ customerId: creditAccounts.customerId })
    .from(creditAccounts)
    .where(
      sql`(${creditAccounts.status} = 'active' and (${creditAccounts.overdueSince} is not null
        or ${creditAccounts.balancePaisa} > ${creditAccounts.limitPaisa}))
        or (${creditAccounts.autoHold} and ${creditAccounts.status} = 'hold')`,
    );
  return rows.map((row) => row.customerId);
}

export interface DueStateRow {
  readonly customerId: string;
  readonly name: string;
  readonly phone: string | null;
  /** The earliest due date of an open invoice. */
  readonly dueDate: string;
  /** What is open on invoices due on or before the later of that date and today. */
  readonly amountPaisa: number;
  readonly balancePaisa: number;
}

/**
 * CRD-08 (D-228): per customer with an open invoice, the earliest due date, the amount due by
 * then (or by today, when already overdue) and the whole balance.
 */
export async function dueStates(
  database: DbOrTx,
  today: string,
  customerId?: string,
): Promise<DueStateRow[]> {
  const only = customerId ? sql`and i.customer_id = ${customerId}::uuid` : sql``;
  const result = await database.execute<{
    customer_id: string;
    name: string;
    phone_enc: string | null;
    due_date: string;
    amount: string;
    balance: string;
  }>(sql`
    with open_items as (
      select i.customer_id, i.due_date,
        i.amount_paisa - i.paid_paisa - i.credited_paisa as remaining
      from credit_invoices i
      where i.status = 'open' and i.amount_paisa - i.paid_paisa - i.credited_paisa > 0 ${only}
    ), firsts as (
      select customer_id, min(due_date) as earliest from open_items group by customer_id
    )
    select f.customer_id, c.name, c.phone_enc, f.earliest::text as due_date,
      (select sum(o.remaining) from open_items o where o.customer_id = f.customer_id
        and o.due_date <= greatest(f.earliest, ${today}::date))::text as amount,
      coalesce((select sum(l.debit_paisa - l.credit_paisa) from customer_ledger l
        where l.customer_id = f.customer_id), 0)::text as balance
    from firsts f join customers c on c.id = f.customer_id
    order by c.code`);
  return result.rows.map((row) => ({
    customerId: String(row.customer_id),
    name: String(row.name),
    phone: openPhone(row.phone_enc),
    dueDate: String(row.due_date),
    amountPaisa: Number(row.amount),
    balancePaisa: Number(row.balance),
  }));
}

/** CRD-08: the customers already reminded between two instants (one scheduled reminder a day). */
export async function remindedCustomers(
  database: DbOrTx,
  from: Date,
  to: Date,
): Promise<Set<string>> {
  const result = await database.execute<{ id: string }>(sql`
    select distinct related_id as id from sms_messages
    where template = 'due_reminder' and related_type = 'customer'
      and created_at >= ${from.toISOString()}::timestamptz
      and created_at < ${to.toISOString()}::timestamptz`);
  return new Set(result.rows.map((row) => String(row.id)));
}

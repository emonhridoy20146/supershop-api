import type { SmsPurpose, SmsRoute, SmsStatus, SmsTemplateKey } from "@supershop/shared";
import { and, desc, eq, gte, inArray, lt, sql } from "drizzle-orm";
import type { DbOrTx } from "../../db/client";
import { business, smsMessages, smsTemplates } from "../../db/schema";
import { phoneHash } from "../customers/sealed";

export type SmsMessageRow = typeof smsMessages.$inferSelect;

export async function insertMessage(
  database: DbOrTx,
  values: typeof smsMessages.$inferInsert,
): Promise<void> {
  await database.insert(smsMessages).values(values);
}

export async function updateMessage(
  database: DbOrTx,
  id: string,
  values: Partial<typeof smsMessages.$inferInsert>,
): Promise<void> {
  await database.update(smsMessages).set(values).where(eq(smsMessages.id, id));
}

/** MKT-11: the active customer who has this number (merged customers point to their survivor). */
export async function customerIdByPhone(database: DbOrTx, phone: string): Promise<string | null> {
  const result = await database.execute<{ id: string }>(
    sql`select coalesce(merged_into_id, id) as id from customers
      where phone_hash = ${phoneHash(phone)} limit 1`,
  );
  return result.rows[0]?.id ?? null;
}

/** What the gateway charged in the period: messages sent or delivered. */
export async function spentBetween(database: DbOrTx, start: Date, end: Date): Promise<number> {
  const [row] = await database
    .select({ spent: sql<string>`coalesce(sum(${smsMessages.costPaisa}), 0)::text` })
    .from(smsMessages)
    .where(
      and(
        gte(smsMessages.createdAt, start),
        lt(smsMessages.createdAt, end),
        inArray(smsMessages.status, ["sent", "delivered"]),
      ),
    );
  return Number(row?.spent ?? 0);
}

export async function countsBetween(database: DbOrTx, start: Date, end: Date) {
  return database
    .select({ status: smsMessages.status, n: sql<number>`count(*)::int` })
    .from(smsMessages)
    .where(and(gte(smsMessages.createdAt, start), lt(smsMessages.createdAt, end)))
    .groupBy(smsMessages.status);
}

export async function listMessages(
  database: DbOrTx,
  filters: {
    start?: Date | undefined;
    end?: Date | undefined;
    status?: SmsStatus | undefined;
    purpose?: SmsPurpose | undefined;
    route?: SmsRoute | undefined;
    template?: SmsTemplateKey | undefined;
  },
  page: { limit: number; offset: number; descending: boolean },
) {
  const where = and(
    filters.start ? gte(smsMessages.createdAt, filters.start) : undefined,
    filters.end ? lt(smsMessages.createdAt, filters.end) : undefined,
    filters.status ? eq(smsMessages.status, filters.status) : undefined,
    filters.purpose ? eq(smsMessages.purpose, filters.purpose) : undefined,
    filters.route ? eq(smsMessages.route, filters.route) : undefined,
    filters.template ? eq(smsMessages.template, filters.template) : undefined,
  );
  const rows = await database
    .select()
    .from(smsMessages)
    .where(where)
    .orderBy(page.descending ? desc(smsMessages.createdAt) : smsMessages.createdAt)
    .limit(page.limit)
    .offset(page.offset);
  const total = await database.$count(smsMessages, where);
  return { rows, total };
}

export async function templateOverrides(database: DbOrTx) {
  return database.select().from(smsTemplates);
}

export async function templateOverride(database: DbOrTx, key: SmsTemplateKey) {
  const [row] = await database.select().from(smsTemplates).where(eq(smsTemplates.key, key));
  return row;
}

export async function saveTemplate(
  database: DbOrTx,
  key: SmsTemplateKey,
  body: string,
  userId: string,
): Promise<void> {
  await database
    .insert(smsTemplates)
    .values({ key, body, updatedBy: userId })
    .onConflictDoUpdate({
      target: smsTemplates.key,
      set: { body, updatedBy: userId, updatedAt: new Date() },
    });
}

export async function deleteTemplate(database: DbOrTx, key: SmsTemplateKey): Promise<void> {
  await database.delete(smsTemplates).where(eq(smsTemplates.key, key));
}

export async function businessName(database: DbOrTx): Promise<string | undefined> {
  const [row] = await database.select({ name: business.name }).from(business).limit(1);
  return row?.name;
}

/** Active owners with a phone number: who gets the daily summary. */
export async function ownerPhones(database: DbOrTx): Promise<{ id: string; phone: string }[]> {
  const result = await database.execute<{ id: string; phone: string }>(sql`
    select distinct u.id, u.phone from users u
    join user_roles ur on ur.user_id = u.id join roles r on r.id = ur.role_id
    where r.key = 'owner' and u.is_active and u.type = 'staff' and u.phone is not null`);
  return result.rows;
}

/** The whole business's day for the owner's summary (RPT-01 figures, all branches). */
export async function daySummary(database: DbOrTx, date: string) {
  const result = await database.execute<{
    sales: string;
    bills: number;
    returns: string;
    cash: string;
    receivable: string;
  }>(sql`
    select
      coalesce((select sum(net_paisa) from sales
        where status = 'completed' and business_date = ${date}::date), 0)::text as sales,
      (select count(*) from sales where status = 'completed' and business_date = ${date}::date)::int as bills,
      coalesce((select sum(amount_paisa) from sale_returns where business_date = ${date}::date), 0)::text as returns,
      coalesce((select sum(l.debit_paisa - l.credit_paisa) from journal_lines l
        join accounts a on a.id = l.account_id
        where a.system_key in ('cash_tills', 'cash_safe') and l.business_date <= ${date}::date), 0)::text as cash,
      coalesce((select sum(amount_paisa - paid_paisa - credited_paisa) from credit_invoices
        where status = 'open'), 0)::text as receivable`);
  const row = result.rows[0];
  return {
    salesPaisa: Number(row?.sales ?? 0),
    bills: row?.bills ?? 0,
    returnsPaisa: Number(row?.returns ?? 0),
    cashPaisa: Number(row?.cash ?? 0),
    receivablePaisa: Number(row?.receivable ?? 0),
  };
}

/**
 * RPT-08 (D-228): the day's shifts across every branch — how many were opened for the date and
 * how many shifts (of the date or earlier) are still open.
 */
export async function dayShiftState(
  database: DbOrTx,
  date: string,
): Promise<{ today: number; open: number }> {
  const result = await database.execute<{ today: number; open: number }>(sql`
    select
      (select count(*) from shifts where business_date = ${date}::date)::int as today,
      (select count(*) from shifts
        where status = 'open' and business_date <= ${date}::date)::int as open`);
  const row = result.rows[0];
  return { today: Number(row?.today ?? 0), open: Number(row?.open ?? 0) };
}

/** RPT-08: the owners who already got the summary between two instants (one text a day each). */
export async function summarisedOwners(
  database: DbOrTx,
  from: Date,
  to: Date,
): Promise<Set<string>> {
  const result = await database.execute<{ id: string }>(sql`
    select distinct related_id as id from sms_messages
    where template = 'owner_daily_summary' and related_type = 'user'
      and created_at >= ${from.toISOString()}::timestamptz
      and created_at < ${to.toISOString()}::timestamptz`);
  return new Set(result.rows.map((row) => String(row.id)));
}

/**
 * NTF-06 (D-212): the do-not-call list, and the count of promotional messages a customer or
 * number got on one day (across SMS and the other channels).
 */
import {
  businessDateEnd,
  businessDateOf,
  businessDateStart,
  normalizeBdPhone,
  type DoNotCallSource,
} from "@supershop/shared";
import { and, asc, desc, eq, isNotNull, isNull, sql, type SQL } from "drizzle-orm";
import type { DbOrTx } from "../../db/client";
import { doNotCallNumbers } from "../../db/schema";

/** Statuses that count as a message the customer got (or is getting). */
const COUNTED = sql`('queued', 'sent', 'delivered', 'read')`;

/** Is the number on the do-not-call list now? */
export async function onDoNotCallList(database: DbOrTx, phone: string): Promise<boolean> {
  const normalised = normalizeBdPhone(phone);
  if (!normalised) return false;
  const result = await database.execute<{ found: boolean }>(
    sql`select exists (select 1 from do_not_call_numbers
      where phone = ${normalised} and removed_at is null) as found`,
  );
  return result.rows[0]?.found === true;
}

/** Promotional messages that went (or are going) to the customer or number on `now`'s day. */
export async function promosToday(
  database: DbOrTx,
  who: { readonly customerId: string | null; readonly phone: string | null },
  now: Date,
): Promise<number> {
  const day = businessDateOf(now);
  const start = businessDateStart(day).toISOString();
  const end = businessDateEnd(day).toISOString();
  const phone = who.phone ? normalizeBdPhone(who.phone) : null;
  const match = (phoneColumn: SQL): SQL => {
    const parts = [
      ...(who.customerId ? [sql`customer_id = ${who.customerId}::uuid`] : []),
      ...(phone ? [sql`${phoneColumn} = ${phone}`] : []),
    ];
    return parts.length === 0 ? sql`false` : sql`(${sql.join(parts, sql` or `)})`;
  };
  const window = sql`purpose = 'marketing' and status::text in ${COUNTED}
    and created_at >= ${start}::timestamptz and created_at < ${end}::timestamptz`;
  const result = await database.execute<{ n: number }>(sql`
    select ((select count(*) from sms_messages where ${window} and ${match(sql`to_phone`)})
      + (select count(*) from channel_messages where ${window} and ${match(sql`to_address`)}))::int as n`);
  return result.rows[0]?.n ?? 0;
}

export type DoNotCallRow = typeof doNotCallNumbers.$inferSelect;

export async function findEntry(database: DbOrTx, id: string): Promise<DoNotCallRow | undefined> {
  const [row] = await database.select().from(doNotCallNumbers).where(eq(doNotCallNumbers.id, id));
  return row;
}

export async function activeEntry(
  database: DbOrTx,
  phone: string,
): Promise<DoNotCallRow | undefined> {
  const [row] = await database
    .select()
    .from(doNotCallNumbers)
    .where(and(eq(doNotCallNumbers.phone, phone), isNull(doNotCallNumbers.removedAt)));
  return row;
}

/** Adds an entry unless the number is already listed; true when it was added. */
export async function insertEntry(
  database: DbOrTx,
  values: {
    readonly id: string;
    readonly phone: string;
    readonly source: DoNotCallSource;
    readonly reason: string | null;
    readonly addedBy: string | null;
  },
): Promise<boolean> {
  const rows = await database
    .insert(doNotCallNumbers)
    .values(values)
    .onConflictDoNothing()
    .returning({ id: doNotCallNumbers.id });
  return rows.length > 0;
}

export async function removeEntry(
  database: DbOrTx,
  id: string,
  removal: { readonly removedBy: string; readonly removeReason: string; readonly removedAt: Date },
): Promise<DoNotCallRow | undefined> {
  const [row] = await database
    .update(doNotCallNumbers)
    .set(removal)
    .where(and(eq(doNotCallNumbers.id, id), isNull(doNotCallNumbers.removedAt)))
    .returning();
  return row;
}

const STATUS_FILTERS: Readonly<Record<"active" | "removed" | "all", SQL | undefined>> = {
  active: isNull(doNotCallNumbers.removedAt),
  removed: isNotNull(doNotCallNumbers.removedAt),
  all: undefined,
};

export async function listEntries(
  database: DbOrTx,
  query: {
    readonly status: "active" | "removed" | "all";
    readonly source: DoNotCallSource | undefined;
    readonly phone: string | null;
    readonly sort: { readonly field: string; readonly direction: "asc" | "desc" };
    readonly limit: number;
    readonly offset: number;
  },
): Promise<{ rows: DoNotCallRow[]; total: number }> {
  const where = and(
    STATUS_FILTERS[query.status],
    query.source ? eq(doNotCallNumbers.source, query.source) : undefined,
    query.phone ? sql`${doNotCallNumbers.phone} like ${`%${query.phone}%`}` : undefined,
  );
  const column = query.sort.field === "phone" ? doNotCallNumbers.phone : doNotCallNumbers.addedAt;
  const order = query.sort.direction === "asc" ? asc(column) : desc(column);
  const rows = await database
    .select()
    .from(doNotCallNumbers)
    .where(where)
    .orderBy(order, asc(doNotCallNumbers.id))
    .limit(query.limit)
    .offset(query.offset);
  const [count] = await database
    .select({ total: sql<number>`count(*)::int` })
    .from(doNotCallNumbers)
    .where(where);
  return { rows, total: count?.total ?? 0 };
}

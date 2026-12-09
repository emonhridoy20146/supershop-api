import type { MessageChannel, MessageStatus, SmsPurpose } from "@supershop/shared";
import { and, eq, inArray, isNull, sql, type SQL } from "drizzle-orm";
import type { DbOrTx } from "../../db/client";
import { channelMessages, customers, pushDevices, users, whatsappTemplates } from "../../db/schema";
import { withPhone } from "../customers/sealed";

export type ChannelMessageRow = typeof channelMessages.$inferSelect;
export type PushDeviceRow = typeof pushDevices.$inferSelect;

export async function insertMessage(
  database: DbOrTx,
  values: typeof channelMessages.$inferInsert,
): Promise<void> {
  await database.insert(channelMessages).values(values);
}

export async function updateMessage(
  database: DbOrTx,
  id: string,
  values: Partial<typeof channelMessages.$inferInsert>,
): Promise<void> {
  await database.update(channelMessages).set(values).where(eq(channelMessages.id, id));
}

export async function findByProviderRef(
  database: DbOrTx,
  channel: MessageChannel,
  providerRef: string,
): Promise<ChannelMessageRow | null> {
  const [row] = await database
    .select()
    .from(channelMessages)
    .where(and(eq(channelMessages.channel, channel), eq(channelMessages.providerRef, providerRef)))
    .for("update");
  return row ?? null;
}

export async function customerContact(database: DbOrTx, customerId: string) {
  const [row] = await database
    .select({
      id: customers.id,
      phoneEnc: customers.phoneEnc,
      email: customers.email,
      isActive: customers.isActive,
    })
    .from(customers)
    .where(eq(customers.id, customerId));
  return row ? withPhone(row) : null;
}

/** The sign-in of a customer (the app account its push devices belong to). */
export async function customerUserIds(database: DbOrTx, customerId: string): Promise<string[]> {
  const rows = await database
    .select({ id: users.id })
    .from(users)
    .where(and(eq(users.customerId, customerId), eq(users.isActive, true)));
  return rows.map((row) => row.id);
}

export function activeDevices(
  database: DbOrTx,
  userIds: readonly string[],
): Promise<PushDeviceRow[]> {
  if (userIds.length === 0) return Promise.resolve([]);
  return database
    .select()
    .from(pushDevices)
    .where(and(inArray(pushDevices.userId, [...userIds]), isNull(pushDevices.revokedAt)));
}

export async function findDeviceByToken(
  database: DbOrTx,
  token: string,
): Promise<PushDeviceRow | null> {
  const [row] = await database.select().from(pushDevices).where(eq(pushDevices.token, token));
  return row ?? null;
}

export async function upsertDevice(
  database: DbOrTx,
  values: typeof pushDevices.$inferInsert & { userId: string; token: string },
): Promise<void> {
  await database
    .insert(pushDevices)
    .values(values)
    .onConflictDoUpdate({
      target: pushDevices.token,
      set: {
        userId: values.userId,
        platform: values.platform,
        app: values.app,
        lastSeenAt: new Date(),
        revokedAt: null,
      },
    });
}

export async function revokeDevice(database: DbOrTx, id: string): Promise<void> {
  await database.update(pushDevices).set({ revokedAt: new Date() }).where(eq(pushDevices.id, id));
}

export function devicesOf(database: DbOrTx, userId: string): Promise<PushDeviceRow[]> {
  return database
    .select()
    .from(pushDevices)
    .where(and(eq(pushDevices.userId, userId), isNull(pushDevices.revokedAt)));
}

export function whatsappTemplateRows(database: DbOrTx) {
  return database.select().from(whatsappTemplates);
}

export async function whatsappTemplateOf(database: DbOrTx, key: string) {
  const [row] = await database
    .select()
    .from(whatsappTemplates)
    .where(sql`${whatsappTemplates.key}::text = ${key}`);
  return row ?? null;
}

// The unified log --------------------------------------------------------------------------------

export interface LogFilters {
  readonly start?: Date | undefined;
  readonly end?: Date | undefined;
  readonly channel?: MessageChannel | undefined;
  readonly status?: MessageStatus | undefined;
  readonly purpose?: SmsPurpose | undefined;
  readonly template?: string | undefined;
  readonly customerId?: string | undefined;
  readonly relatedType?: string | undefined;
  readonly relatedId?: string | undefined;
  readonly q?: string | undefined;
  /** Rule 12: messages of the caller's branches, and business-wide ones. */
  readonly branchIds: readonly string[] | "all";
}

export type LogRow = {
  id: string;
  channel: MessageChannel;
  to_address: string;
  template: string;
  purpose: SmsPurpose;
  subject: string | null;
  body: string;
  status: MessageStatus;
  provider: string;
  cost_paisa: string;
  segments: number | null;
  error: string | null;
  customer_id: string | null;
  customer_name: string | null;
  related_type: string | null;
  related_id: string | null;
  fallback_of_id: string | null;
  created_at: Date;
  sent_at: Date | null;
  delivered_at: Date | null;
};

const UNIFIED = sql`(
  select id, 'sms'::text as channel, to_phone as to_address, template, purpose::text as purpose,
    null::text as subject, body, status::text as status, provider, cost_paisa, segments, error,
    customer_id, branch_id, related_type, related_id, fallback_of_id, created_at, sent_at,
    delivered_at
  from sms_messages
  union all
  select id, channel::text, to_address, template, purpose::text, subject, body, status::text,
    provider, cost_paisa, null::int, error, customer_id, branch_id, related_type, related_id,
    fallback_of_id,
    created_at, sent_at, delivered_at
  from channel_messages
)`;

function logWhere(filters: LogFilters): SQL {
  const parts: SQL[] = [sql`true`];
  if (filters.branchIds !== "all") {
    parts.push(
      filters.branchIds.length === 0
        ? sql`m.branch_id is null`
        : sql`(m.branch_id is null or m.branch_id in (${sql.join(
            filters.branchIds.map((id) => sql`${id}`),
            sql`, `,
          )}))`,
    );
  }
  if (filters.start) parts.push(sql`m.created_at >= ${filters.start}`);
  if (filters.end) parts.push(sql`m.created_at < ${filters.end}`);
  if (filters.channel) parts.push(sql`m.channel = ${filters.channel}`);
  if (filters.status) parts.push(sql`m.status = ${filters.status}`);
  if (filters.purpose) parts.push(sql`m.purpose = ${filters.purpose}`);
  if (filters.template) parts.push(sql`m.template = ${filters.template}`);
  if (filters.customerId) parts.push(sql`m.customer_id = ${filters.customerId}`);
  if (filters.relatedType) parts.push(sql`m.related_type = ${filters.relatedType}`);
  if (filters.relatedId) parts.push(sql`m.related_id = ${filters.relatedId}`);
  if (filters.q) parts.push(sql`m.to_address ilike ${`%${filters.q}%`}`);
  return sql.join(parts, sql` and `);
}

export async function listLog(
  database: DbOrTx,
  filters: LogFilters,
  window: { limit: number; offset: number; descending: boolean },
): Promise<{ rows: LogRow[]; total: number }> {
  const where = logWhere(filters);
  const order = window.descending ? sql`desc` : sql`asc`;
  const [rows, count] = await Promise.all([
    database.execute<LogRow>(sql`
      select m.*, c.name as customer_name
      from ${UNIFIED} m
      left join customers c on c.id = m.customer_id
      where ${where}
      order by m.created_at ${order}, m.id ${order}
      limit ${window.limit} offset ${window.offset}`),
    database.execute<{ n: string }>(
      sql`select count(*)::text as n from ${UNIFIED} m where ${where}`,
    ),
  ]);
  return { rows: rows.rows, total: Number(count.rows[0]?.n ?? 0) };
}

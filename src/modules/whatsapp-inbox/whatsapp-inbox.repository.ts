/** ONL-26 (D-208): queries for the WhatsApp order inbox. */
import { and, asc, count, desc, eq, inArray, sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { DbOrTx, Tx } from "../../db/client";
import {
  branches,
  channelMessages,
  customers,
  files,
  orders,
  users,
  whatsappConversations,
  whatsappMessages,
} from "../../db/schema";

export type ConversationRow = typeof whatsappConversations.$inferSelect;
export type MessageRow = typeof whatsappMessages.$inferSelect;

const assignee = alias(users, "whatsapp_assignee");
const sender = alias(users, "whatsapp_sender");

/** One conversation per phone at a time: concurrent webhooks for a new phone queue here. */
export async function lockPhone(tx: Tx, phone: string): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`whatsapp:${phone}`}))`);
}

export async function findOpenByPhone(tx: Tx, phone: string): Promise<ConversationRow | undefined> {
  const [row] = await tx
    .select()
    .from(whatsappConversations)
    .where(and(eq(whatsappConversations.phone, phone), eq(whatsappConversations.status, "open")))
    .for("update");
  return row;
}

export async function lockConversation(tx: Tx, id: string): Promise<ConversationRow | undefined> {
  const [row] = await tx
    .select()
    .from(whatsappConversations)
    .where(eq(whatsappConversations.id, id))
    .for("update");
  return row;
}

export async function findConversation(
  database: DbOrTx,
  id: string,
): Promise<ConversationRow | undefined> {
  const [row] = await database
    .select()
    .from(whatsappConversations)
    .where(eq(whatsappConversations.id, id));
  return row;
}

export async function messageExists(database: DbOrTx, waMessageId: string): Promise<boolean> {
  const [row] = await database
    .select({ id: whatsappMessages.id })
    .from(whatsappMessages)
    .where(eq(whatsappMessages.waMessageId, waMessageId));
  return row !== undefined;
}

export async function findMessage(database: DbOrTx, id: string): Promise<MessageRow | undefined> {
  const [row] = await database.select().from(whatsappMessages).where(eq(whatsappMessages.id, id));
  return row;
}

export async function insertConversation(
  tx: Tx,
  values: typeof whatsappConversations.$inferInsert,
): Promise<void> {
  await tx.insert(whatsappConversations).values(values);
}

export async function updateConversation(
  tx: Tx,
  id: string,
  set: Partial<typeof whatsappConversations.$inferInsert>,
): Promise<void> {
  await tx
    .update(whatsappConversations)
    .set({ ...set, updatedAt: new Date() })
    .where(eq(whatsappConversations.id, id));
}

/** A received message counts once more as unread. */
export async function addInbound(
  tx: Tx,
  id: string,
  at: Date,
  profileName: string | null,
): Promise<void> {
  await tx
    .update(whatsappConversations)
    .set({
      lastMessageAt: at,
      lastInboundAt: at,
      unreadCount: sql`${whatsappConversations.unreadCount} + 1`,
      ...(profileName ? { profileName } : {}),
      updatedAt: at,
    })
    .where(eq(whatsappConversations.id, id));
}

export async function insertMessage(
  tx: DbOrTx,
  values: typeof whatsappMessages.$inferInsert,
): Promise<void> {
  await tx.insert(whatsappMessages).values(values);
}

export async function setMessageFile(tx: Tx, id: string, fileId: string): Promise<void> {
  await tx.update(whatsappMessages).set({ fileId }).where(eq(whatsappMessages.id, id));
}

/** The branch of the customer's most recent online order. */
export async function lastOrderBranch(
  database: DbOrTx,
  customerId: string,
): Promise<string | null> {
  const [row] = await database
    .select({ branchId: orders.branchId })
    .from(orders)
    .where(eq(orders.customerId, customerId))
    .orderBy(desc(orders.createdAt))
    .limit(1);
  return row?.branchId ?? null;
}

export async function activeBranch(database: DbOrTx, id: string | null): Promise<string | null> {
  const [row] = await database
    .select({ id: branches.id })
    .from(branches)
    .where(and(eq(branches.isActive, true), id === null ? undefined : eq(branches.id, id)))
    .orderBy(asc(branches.createdAt))
    .limit(1);
  return row?.id ?? null;
}

function listed(database: DbOrTx) {
  return database
    .select({
      conversation: whatsappConversations,
      branchCode: branches.code,
      branchName: branches.name,
      customerName: customers.name,
      assigneeName: assignee.name,
    })
    .from(whatsappConversations)
    .innerJoin(branches, eq(branches.id, whatsappConversations.branchId))
    .leftJoin(customers, eq(customers.id, whatsappConversations.customerId))
    .leftJoin(assignee, eq(assignee.id, whatsappConversations.assignedTo));
}

export type ConversationListed = Awaited<ReturnType<typeof findListed>> & {};

export async function findListed(database: DbOrTx, id: string) {
  const [row] = await listed(database).where(eq(whatsappConversations.id, id));
  return row;
}

export async function list(
  database: DbOrTx,
  where: SQL | undefined,
  order: SQL,
  window: { readonly limit: number; readonly offset: number },
) {
  const rows = await listed(database)
    .where(where)
    .orderBy(order)
    .limit(window.limit)
    .offset(window.offset);
  const [total] = await database.select({ n: count() }).from(whatsappConversations).where(where);
  return { rows, total: total?.n ?? 0 };
}

/** The newest message of each conversation. */
export async function lastMessages(database: DbOrTx, conversationIds: readonly string[]) {
  if (conversationIds.length === 0) return [];
  return database
    .selectDistinctOn([whatsappMessages.conversationId], {
      conversationId: whatsappMessages.conversationId,
      direction: whatsappMessages.direction,
      type: whatsappMessages.type,
      body: whatsappMessages.body,
    })
    .from(whatsappMessages)
    .where(inArray(whatsappMessages.conversationId, [...conversationIds]))
    .orderBy(whatsappMessages.conversationId, desc(whatsappMessages.createdAt));
}

export async function ordersOf(database: DbOrTx, conversationIds: readonly string[]) {
  if (conversationIds.length === 0) return [];
  return database
    .select({
      conversationId: orders.whatsappConversationId,
      id: orders.id,
      number: orders.number,
      status: orders.status,
      totalPaisa: orders.totalPaisa,
    })
    .from(orders)
    .where(inArray(orders.whatsappConversationId, [...conversationIds]))
    .orderBy(asc(orders.createdAt));
}

/** The newest `limit` messages, oldest first, with the log status of what was sent. */
export async function thread(database: DbOrTx, conversationId: string, limit: number) {
  const rows = await database
    .select({
      message: whatsappMessages,
      senderName: sender.name,
      logStatus: channelMessages.status,
      logError: channelMessages.error,
      fileMime: files.mime,
    })
    .from(whatsappMessages)
    .leftJoin(sender, eq(sender.id, whatsappMessages.sentBy))
    .leftJoin(channelMessages, eq(channelMessages.id, whatsappMessages.channelMessageId))
    .leftJoin(files, eq(files.id, whatsappMessages.fileId))
    .where(eq(whatsappMessages.conversationId, conversationId))
    .orderBy(desc(whatsappMessages.createdAt))
    .limit(limit);
  return rows.reverse();
}

/** What the customer wrote since a time (oldest first), for order suggestions. */
export async function inboundTexts(
  database: DbOrTx,
  conversationId: string,
  since: Date | null,
  limit: number,
): Promise<string[]> {
  const rows = await database
    .select({ body: whatsappMessages.body })
    .from(whatsappMessages)
    .where(
      and(
        eq(whatsappMessages.conversationId, conversationId),
        eq(whatsappMessages.direction, "in"),
        eq(whatsappMessages.type, "text"),
        since ? sql`${whatsappMessages.createdAt} > ${since}` : undefined,
      ),
    )
    .orderBy(desc(whatsappMessages.createdAt))
    .limit(limit);
  return rows.flatMap((row) => (row.body ? [row.body] : [])).reverse();
}

/** When the conversation's last order was taken (suggestions read what came after it). */
export async function lastOrderAt(database: DbOrTx, conversationId: string): Promise<Date | null> {
  const [row] = await database
    .select({ at: orders.createdAt })
    .from(orders)
    .where(eq(orders.whatsappConversationId, conversationId))
    .orderBy(desc(orders.createdAt))
    .limit(1);
  return row?.at ?? null;
}

export async function linkOrder(tx: Tx, orderId: string, conversationId: string): Promise<void> {
  await tx
    .update(orders)
    .set({ whatsappConversationId: conversationId })
    .where(eq(orders.id, orderId));
}

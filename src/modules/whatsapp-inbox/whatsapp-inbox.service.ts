/**
 * ONL-26 (D-208): WhatsApp order intake in the agent console. Every message a customer sends to
 * the shop's WhatsApp number (signed webhook) lands in their open conversation — a new one goes
 * to the branch of their last order, else `online.whatsappIntakeBranchId`, else the first active
 * branch, and agents there are notified. An agent claims it, reads it (photos and voice notes
 * are fetched from WhatsApp and kept when first opened), replies — free text within 24 hours of
 * the customer's last message, the approved follow-up template after that — gets product
 * suggestions from what the customer typed, and places the order from it (source `whatsapp`,
 * linked to the conversation; the customer is told in the chat).
 */
import {
  BUSINESS_RULES,
  CONFLICT_REASONS,
  FILE_PURPOSE_LIMITS,
  formatBDT,
  isBdMobile,
  normalizeBdPhone,
  paisa,
  parseOrderText,
  WHATSAPP_REPLY_WINDOW_HOURS,
  WHATSAPP_THREAD_LIMIT,
  type WhatsappConversationDetailDto,
  type WhatsappConversationDto,
  type WhatsappMessageDto,
  type WhatsappMessageType,
  type WhatsappOrderSuggestionDto,
  type whatsappConversationListQuerySchema,
  type whatsappReplyBodySchema,
} from "@supershop/shared";
import { and, asc, desc, eq, gt, inArray, isNull } from "drizzle-orm";
import type { z } from "zod";
import { db, type Tx } from "../../db/client";
import { customers, users, whatsappConversations } from "../../db/schema";
import { conflictError, forbidden, notFound, ruleError } from "../../lib/errors";
import { newId } from "../../lib/ids";
import { logger } from "../../lib/logger";
import { pageWindow } from "../../lib/pagination";
import type { AuthedContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import * as searchRepository from "../catalog/search.repository";
import { readStored, storeReceived } from "../files/files.service";
import * as filesRepository from "../files/files.repository";
import { assertBranchInScope, isBranchVisible } from "../inventory/scope";
import { customerIdOf, sendMessage, sendWhatsappText } from "../messaging/messaging.service";
import { fetchWhatsappMedia } from "../messaging/providers";
import { notify } from "../notifications/notify";
import { getSetting } from "../org/settings.service";
import { listBranchScope } from "../purchasing/common";
import { renderMessage } from "../sms/sms.service";
import * as repository from "./whatsapp-inbox.repository";
import type { ConversationListed, ConversationRow } from "./whatsapp-inbox.repository";

const OWNER_TYPE = "whatsapp_conversation";
const MS_PER_HOUR = 3_600_000;
const MS_PER_SECOND = 1000;
const MICRO_DEGREES = 1_000_000;
const BODY_MAX = 4096;
const SUGGESTION_MESSAGES = 20;
const SUGGESTION_MATCHES = 3;
const MAX_SEARCH_WORDS = 6;
const NATIONAL_PREFIX = "88";

// Webhook ----------------------------------------------------------------------------------------

interface WhatsappMedia {
  readonly id?: string;
  readonly mime_type?: string;
  readonly caption?: string;
  readonly filename?: string;
}
interface WhatsappInboundMessage {
  readonly id?: string;
  readonly from?: string;
  readonly timestamp?: string;
  readonly type?: string;
  readonly text?: { readonly body?: string };
  readonly image?: WhatsappMedia;
  readonly document?: WhatsappMedia;
  readonly audio?: WhatsappMedia;
  readonly video?: WhatsappMedia;
  readonly sticker?: WhatsappMedia;
  readonly location?: {
    readonly latitude?: number;
    readonly longitude?: number;
    readonly name?: string;
    readonly address?: string;
  };
  readonly interactive?: {
    readonly button_reply?: { readonly title?: string };
    readonly list_reply?: { readonly title?: string };
  };
  readonly button?: { readonly text?: string };
  readonly contacts?: readonly {
    readonly name?: { readonly formatted_name?: string };
    readonly phones?: readonly { readonly phone?: string }[];
  }[];
}
interface WhatsappInboundPayload {
  readonly entry?: readonly {
    readonly changes?: readonly {
      readonly value?: {
        readonly contacts?: readonly {
          readonly wa_id?: string;
          readonly profile?: { readonly name?: string };
        }[];
        readonly messages?: readonly WhatsappInboundMessage[];
      };
    }[];
  }[];
}

interface Received {
  readonly waMessageId: string;
  readonly phone: string;
  readonly profileName: string | null;
  readonly at: Date;
  readonly type: WhatsappMessageType;
  readonly body: string | null;
  readonly media: {
    readonly id: string;
    readonly mime: string;
    readonly filename: string | null;
  } | null;
  readonly location: { readonly latE6: number; readonly lngE6: number } | null;
}

type Reader = (message: WhatsappInboundMessage) => Pick<Received, "body" | "media" | "location">;

const NOTHING = { body: null, media: null, location: null } as const;

function mediaOf(media: WhatsappMedia | undefined): Pick<Received, "body" | "media" | "location"> {
  return {
    body: media?.caption ?? null,
    media: media?.id
      ? {
          id: media.id,
          mime: media.mime_type ?? "application/octet-stream",
          filename: media.filename ?? null,
        }
      : null,
    location: null,
  };
}

/** What each kind of WhatsApp message carries. */
const READERS: Readonly<Record<WhatsappMessageType, Reader>> = {
  text: (message) => ({ ...NOTHING, body: message.text?.body ?? null }),
  image: (message) => mediaOf(message.image),
  document: (message) => mediaOf(message.document),
  audio: (message) => mediaOf(message.audio),
  video: (message) => mediaOf(message.video),
  sticker: (message) => mediaOf(message.sticker),
  location: (message) => {
    const { latitude, longitude, name, address } = message.location ?? {};
    const body = [name, address].filter(Boolean).join(", ") || null;
    return latitude === undefined || longitude === undefined
      ? { ...NOTHING, body }
      : {
          body,
          media: null,
          location: {
            latE6: Math.round(latitude * MICRO_DEGREES),
            lngE6: Math.round(longitude * MICRO_DEGREES),
          },
        };
  },
  interactive: (message) => ({
    ...NOTHING,
    body:
      message.interactive?.button_reply?.title ?? message.interactive?.list_reply?.title ?? null,
  }),
  contacts: (message) => ({
    ...NOTHING,
    body:
      (message.contacts ?? [])
        .map((card) =>
          [card.name?.formatted_name, ...(card.phones ?? []).map((phone) => phone.phone)]
            .filter(Boolean)
            .join(" "),
        )
        .join("; ") || null,
  }),
  template: (message) => ({ ...NOTHING, body: message.button?.text ?? null }),
  other: () => NOTHING,
};

/** WhatsApp's message types, and the stored type of each ("button" is a template button). */
const TYPE_OF: Readonly<Record<string, WhatsappMessageType>> = {
  text: "text",
  image: "image",
  document: "document",
  audio: "audio",
  voice: "audio",
  video: "video",
  sticker: "sticker",
  location: "location",
  interactive: "interactive",
  contacts: "contacts",
  button: "template",
};

function received(
  message: WhatsappInboundMessage,
  profiles: ReadonlyMap<string, string>,
): Received | null {
  if (!message.id || !message.from) return null;
  const national = message.from.startsWith(NATIONAL_PREFIX)
    ? message.from.slice(NATIONAL_PREFIX.length)
    : message.from;
  const phone = normalizeBdPhone(national);
  // Replies go to Bangladeshi mobiles only (the provider sends to 88 + national number).
  if (!phone || !isBdMobile(phone)) return null;
  const type = TYPE_OF[message.type ?? ""] ?? "other";
  const seconds = Number(message.timestamp);
  const read = READERS[type](message);
  return {
    waMessageId: message.id,
    phone,
    profileName: profiles.get(message.from) ?? null,
    at: Number.isFinite(seconds) && seconds > 0 ? new Date(seconds * MS_PER_SECOND) : new Date(),
    type,
    ...read,
    body: read.body?.slice(0, BODY_MAX) ?? null,
  };
}

async function routeBranch(tx: Tx, customerId: string | null): Promise<string | null> {
  const ordered = customerId ? await repository.lastOrderBranch(tx, customerId) : null;
  if (ordered) return ordered;
  const chosen = await getSetting("online.whatsappIntakeBranchId", undefined, tx);
  return (
    (chosen ? await repository.activeBranch(tx, chosen) : null) ?? repository.activeBranch(tx, null)
  );
}

/** Stores one received message; a new conversation when the customer has none open. */
async function receiveOne(message: Received): Promise<boolean> {
  const stored = await db.transaction(async (tx) => {
    await repository.lockPhone(tx, message.phone);
    if (await repository.messageExists(tx, message.waMessageId)) return null;
    const open = await repository.findOpenByPhone(tx, message.phone);
    const customerId = open ? open.customerId : await customerIdOf(tx, message.phone);
    const branchId = open ? open.branchId : await routeBranch(tx, customerId);
    if (!branchId) return null;
    const conversationId = open?.id ?? newId();
    if (!open) {
      await repository.insertConversation(tx, {
        id: conversationId,
        branchId,
        phone: message.phone,
        profileName: message.profileName,
        customerId,
        lastMessageAt: message.at,
      });
      await notify(tx, {
        audience: { roleKey: "call_centre_agent" },
        branchId,
        type: "whatsapp.conversation_opened",
        title: `New WhatsApp message from ${message.profileName ?? message.phone}`,
        link: `/online-orders/whatsapp/${conversationId}`,
        data: { conversationId },
        key: conversationId,
      });
    }
    await repository.insertMessage(tx, {
      id: newId(),
      conversationId,
      branchId,
      direction: "in",
      type: message.type,
      waMessageId: message.waMessageId,
      body: message.body,
      mediaId: message.media?.id ?? null,
      mediaMime: message.media?.mime ?? null,
      mediaFilename: message.media?.filename ?? null,
      latE6: message.location?.latE6 ?? null,
      lngE6: message.location?.lngE6 ?? null,
      createdAt: message.at,
    });
    await repository.addInbound(tx, conversationId, message.at, message.profileName);
    return { conversationId, opened: !open, branchId, customerId };
  });
  if (!stored) return false;
  if (stored.opened) {
    const text = await getSetting("online.whatsappAutoReply", stored.branchId, db);
    if (text) {
      await sendOut(
        {
          id: stored.conversationId,
          phone: message.phone,
          branchId: stored.branchId,
          customerId: stored.customerId,
        },
        { id: newId(), text, sentBy: null, orderId: null },
      );
    }
  }
  return true;
}

/** The customer messages of a webhook call, stored once each (WhatsApp retries). */
export async function receiveWebhook(payload: unknown): Promise<number> {
  const body = (
    typeof payload === "object" && payload !== null ? payload : {}
  ) as WhatsappInboundPayload;
  const values = (body.entry ?? []).flatMap((entry) =>
    (entry.changes ?? []).flatMap((change) => (change.value ? [change.value] : [])),
  );
  const messages = values.flatMap((value) => {
    const profiles = new Map(
      (value.contacts ?? []).flatMap((contact) =>
        contact.wa_id && contact.profile?.name
          ? [[contact.wa_id, contact.profile.name] as const]
          : [],
      ),
    );
    return (value.messages ?? []).flatMap((message) => {
      const read = received(message, profiles);
      return read ? [read] : [];
    });
  });
  return messages.reduce<Promise<number>>(async (previous, message) => {
    const counted = await previous;
    try {
      return counted + ((await receiveOne(message)) ? 1 : 0);
    } catch (error) {
      // One bad message must not make WhatsApp retry the whole batch forever.
      logger.error({ err: error, waMessageId: message.waMessageId }, "WhatsApp message not stored");
      return counted;
    }
  }, Promise.resolve(0));
}

// Sending ----------------------------------------------------------------------------------------

interface Recipient {
  readonly id: string;
  readonly phone: string;
  readonly branchId: string;
  readonly customerId: string | null;
}

async function sendOut(
  conversation: Recipient,
  message: { id: string; text: string; sentBy: string | null; orderId: string | null },
): Promise<void> {
  const sent = await sendWhatsappText({
    phone: conversation.phone,
    text: message.text,
    customerId: conversation.customerId,
    branchId: conversation.branchId,
    related: { type: OWNER_TYPE, id: conversation.id },
  });
  await db.transaction(async (tx) => {
    await repository.insertMessage(tx, {
      id: message.id,
      conversationId: conversation.id,
      branchId: conversation.branchId,
      direction: "out",
      type: "text",
      body: message.text,
      channelMessageId: sent.id,
      sentBy: message.sentBy,
      orderId: message.orderId,
    });
    await repository.updateConversation(tx, conversation.id, { lastMessageAt: new Date() });
  });
}

function windowEndsAt(conversation: Pick<ConversationRow, "lastInboundAt">): Date | null {
  return conversation.lastInboundAt
    ? new Date(conversation.lastInboundAt.getTime() + WHATSAPP_REPLY_WINDOW_HOURS * MS_PER_HOUR)
    : null;
}

function windowOpen(conversation: Pick<ConversationRow, "lastInboundAt">, now: Date): boolean {
  const ends = windowEndsAt(conversation);
  return ends !== null && ends > now;
}

// Reading ----------------------------------------------------------------------------------------

async function toDtos(
  rows: readonly ConversationListed[],
  now: Date,
): Promise<WhatsappConversationDto[]> {
  const ids = rows.map((row) => row.conversation.id);
  const [last, placed] = [
    await repository.lastMessages(db, ids),
    await repository.ordersOf(db, ids),
  ];
  return rows.map((row) => {
    const { conversation } = row;
    const latest = last.find((message) => message.conversationId === conversation.id);
    const ends = windowEndsAt(conversation);
    return {
      id: conversation.id,
      branch: { id: conversation.branchId, code: row.branchCode, name: row.branchName },
      phone: conversation.phone,
      profileName: conversation.profileName,
      customer:
        conversation.customerId && row.customerName
          ? { id: conversation.customerId, name: row.customerName }
          : null,
      status: conversation.status,
      assignedTo:
        conversation.assignedTo && row.assigneeName
          ? { id: conversation.assignedTo, name: row.assigneeName }
          : null,
      unreadCount: conversation.unreadCount,
      lastMessageAt: conversation.lastMessageAt.toISOString(),
      lastInboundAt: conversation.lastInboundAt?.toISOString() ?? null,
      replyWindowEndsAt: ends?.toISOString() ?? null,
      replyWindowOpen: windowOpen(conversation, now),
      lastMessage: latest
        ? { direction: latest.direction, type: latest.type, text: latest.body }
        : null,
      orders: placed
        .filter((order) => order.conversationId === conversation.id)
        .map((order) => ({
          id: order.id,
          number: order.number,
          status: order.status,
          totalPaisa: Number(order.totalPaisa),
        })),
      closedAt: conversation.closedAt?.toISOString() ?? null,
      createdAt: conversation.createdAt.toISOString(),
    };
  });
}

export async function list(
  context: AuthedContext,
  query: z.output<typeof whatsappConversationListQuerySchema>,
): Promise<{ rows: WhatsappConversationDto[]; total: number }> {
  if (query.branchId) assertBranchInScope(context, query.branchId);
  const scope = listBranchScope(context, query.branchId);
  const unreadFilter: Readonly<Record<string, ReturnType<typeof eq>>> = {
    true: gt(whatsappConversations.unreadCount, 0),
    false: eq(whatsappConversations.unreadCount, 0),
  };
  const assigned = {
    me: eq(whatsappConversations.assignedTo, context.actor.id),
    none: isNull(whatsappConversations.assignedTo),
  };
  const where = and(
    scope === "all" ? undefined : inArray(whatsappConversations.branchId, scope),
    query.status ? eq(whatsappConversations.status, query.status) : undefined,
    query.assigned ? assigned[query.assigned] : undefined,
    query.unread === undefined ? undefined : unreadFilter[String(query.unread)],
  );
  const by = query.sort.direction === "asc" ? asc : desc;
  const { rows, total } = await repository.list(
    db,
    where,
    by(whatsappConversations.lastMessageAt),
    pageWindow(query),
  );
  return { rows: await toDtos(rows, new Date()), total };
}

async function visible(context: AuthedContext, id: string): Promise<ConversationListed> {
  const row = await repository.findListed(db, id);
  if (!row || !isBranchVisible(context, row.conversation.branchId)) {
    throw notFound("WhatsApp conversation");
  }
  return row;
}

export async function get(
  context: AuthedContext,
  id: string,
): Promise<WhatsappConversationDetailDto> {
  const row = await visible(context, id);
  const [dto] = await toDtos([row], new Date());
  if (!dto) throw notFound("WhatsApp conversation");
  const messages = await repository.thread(db, id, WHATSAPP_THREAD_LIMIT);
  return {
    ...dto,
    messages: messages.map((entry): WhatsappMessageDto => ({
      id: entry.message.id,
      direction: entry.message.direction,
      type: entry.message.type,
      text: entry.message.body,
      media: entry.message.mediaId
        ? {
            mimeType: entry.fileMime ?? entry.message.mediaMime ?? "application/octet-stream",
            filename: entry.message.mediaFilename,
            url: `/api/v1/whatsapp-inbox/messages/${entry.message.id}/media`,
          }
        : null,
      location:
        entry.message.latE6 !== null && entry.message.lngE6 !== null
          ? { latE6: entry.message.latE6, lngE6: entry.message.lngE6 }
          : null,
      status: entry.message.direction === "out" ? (entry.logStatus ?? null) : null,
      error: entry.logError ?? null,
      sentBy:
        entry.message.sentBy && entry.senderName
          ? { id: entry.message.sentBy, name: entry.senderName }
          : null,
      orderId: entry.message.orderId,
      at: entry.message.createdAt.toISOString(),
    })),
  };
}

/** The customer's photo, voice note or document; fetched from WhatsApp and kept the first time. */
export async function media(
  context: AuthedContext,
  messageId: string,
): Promise<{ mime: string; filename: string | null; bytes: Buffer }> {
  const message = await repository.findMessage(db, messageId);
  const conversation = message
    ? await repository.findConversation(db, message.conversationId)
    : undefined;
  if (!message?.mediaId || !conversation || !isBranchVisible(context, conversation.branchId)) {
    throw notFound("Media");
  }
  if (message.fileId) {
    const file = await filesRepository.findFile(db, message.fileId);
    if (!file) throw notFound("Media");
    return { mime: file.mime, filename: message.mediaFilename, bytes: await readStored(file) };
  }
  const fetched = await fetchWhatsappMedia(
    message.mediaId,
    FILE_PURPOSE_LIMITS.whatsapp_media.maxBytes,
  );
  if (!fetched) throw notFound("Media");
  const file = await storeReceived(context, {
    purpose: "whatsapp_media",
    mime: fetched.mime,
    bytes: fetched.bytes,
    originalName: message.mediaFilename,
    owner: { type: OWNER_TYPE, id: conversation.id },
  });
  if (!file) {
    throw ruleError(
      BUSINESS_RULES.FILE_REJECTED,
      "This kind of file cannot be shown; open it in WhatsApp",
    );
  }
  await db.transaction((tx) => repository.setMessageFile(tx, message.id, file.id));
  return { mime: file.mime, filename: message.mediaFilename, bytes: fetched.bytes };
}

/** Products matching what the customer typed since the conversation's last order. */
export async function suggestions(
  context: AuthedContext,
  id: string,
): Promise<WhatsappOrderSuggestionDto> {
  const { conversation } = await visible(context, id);
  const since = await repository.lastOrderAt(db, id);
  const texts = await repository.inboundTexts(db, id, since, SUGGESTION_MESSAGES);
  const lines = parseOrderText(texts.join("\n"));
  if (lines.length === 0) return { lines: [] };
  return db.transaction(async (tx) => {
    await searchRepository.setTypoTolerance(tx);
    const found = await lines.reduce<Promise<WhatsappOrderSuggestionDto["lines"]>>(
      async (previous, line) => {
        const done = await previous;
        const tokens = [...new Set(line.query.split(" ").filter(Boolean))].slice(
          0,
          MAX_SEARCH_WORDS,
        );
        const hits = await searchRepository.searchByName(
          tx,
          conversation.branchId,
          line.query,
          tokens,
          {
            limit: SUGGESTION_MATCHES,
            includeInactive: false,
          },
        );
        return [
          ...done,
          {
            text: line.text,
            qtyMilli: line.qtyMilli,
            matches: hits.map((hit) => ({
              variantId: hit.variantId,
              sku: hit.sku,
              name:
                hit.variantName === hit.productName
                  ? hit.productName
                  : `${hit.productName} — ${hit.variantName}`,
              pricePaisa: Number(hit.branchPricePaisa ?? hit.basePricePaisa),
            })),
          },
        ];
      },
      Promise.resolve([]),
    );
    return { lines: found };
  });
}

// Acting -----------------------------------------------------------------------------------------

async function lockVisible(tx: Tx, context: AuthedContext, id: string): Promise<ConversationRow> {
  const conversation = await repository.lockConversation(tx, id);
  if (!conversation || !isBranchVisible(context, conversation.branchId)) {
    throw notFound("WhatsApp conversation");
  }
  return conversation;
}

function assertOpen(conversation: ConversationRow): void {
  if (conversation.status !== "open") {
    throw conflictError(
      CONFLICT_REASONS.INVALID_STATE,
      "This conversation is closed; reopen it first",
    );
  }
}

export async function reply(
  context: AuthedContext,
  id: string,
  body: z.output<typeof whatsappReplyBodySchema>,
): Promise<WhatsappConversationDetailDto> {
  const existing = await repository.findMessage(db, body.id);
  if (existing) {
    if (existing.conversationId !== id || existing.sentBy !== context.actor.id) {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "Another message has this id");
    }
    return get(context, id);
  }
  const conversation = await db.transaction((tx) => lockVisible(tx, context, id));
  assertOpen(conversation);
  const now = new Date();
  if (body.kind === "text") {
    if (!windowOpen(conversation, now)) {
      throw ruleError(
        BUSINESS_RULES.WHATSAPP_WINDOW_CLOSED,
        "More than 24 hours since the customer's last message: send the follow-up template",
        { replyWindowEndsAt: windowEndsAt(conversation)?.toISOString() ?? null },
      );
    }
    await sendOut(conversation, {
      id: body.id,
      text: body.text,
      sentBy: context.actor.id,
      orderId: null,
    });
  } else {
    const [customer] = conversation.customerId
      ? await db
          .select({ name: customers.name })
          .from(customers)
          .where(eq(customers.id, conversation.customerId))
      : [];
    const values = { name: customer?.name ?? conversation.profileName ?? "there" };
    const result = await sendMessage({
      template: "whatsapp_follow_up",
      values,
      channels: ["whatsapp"],
      phone: conversation.phone,
      customerId: conversation.customerId,
      branchId: conversation.branchId,
      related: { type: OWNER_TYPE, id },
    });
    const attempt = result.attempts[0];
    if (!attempt) {
      throw ruleError(
        BUSINESS_RULES.WHATSAPP_WINDOW_CLOSED,
        "Map the WhatsApp follow-up template to an approved template first",
      );
    }
    const rendered = await renderMessage("whatsapp_follow_up", values);
    await db.transaction(async (tx) => {
      await repository.insertMessage(tx, {
        id: body.id,
        conversationId: id,
        branchId: conversation.branchId,
        direction: "out",
        type: "template",
        body: rendered.text,
        channelMessageId: attempt.id,
        sentBy: context.actor.id,
      });
      await repository.updateConversation(tx, id, { lastMessageAt: now });
    });
  }
  // Answering reads the conversation; an unclaimed one is the replier's.
  await db.transaction((tx) =>
    repository.updateConversation(tx, id, {
      unreadCount: 0,
      ...(conversation.assignedTo ? {} : { assignedTo: context.actor.id }),
    }),
  );
  return get(context, id);
}

export async function markRead(
  context: AuthedContext,
  id: string,
): Promise<WhatsappConversationDetailDto> {
  await db.transaction(async (tx) => {
    await lockVisible(tx, context, id);
    await repository.updateConversation(tx, id, { unreadCount: 0 });
  });
  return get(context, id);
}

export async function assign(
  context: AuthedContext,
  id: string,
  userId: string | null,
): Promise<WhatsappConversationDetailDto> {
  const { actor } = context;
  const managing = actor.isOwner || actor.permissions.has("order.manage");
  await db.transaction(async (tx) => {
    const conversation = await lockVisible(tx, context, id);
    assertOpen(conversation);
    // Agents claim or release their own; handing one to someone else is a manager's call.
    const own = userId === actor.id || (userId === null && conversation.assignedTo === actor.id);
    if (!own && !managing)
      throw forbidden("Only a manager can hand a conversation to someone else");
    if (userId) {
      const [user] = await tx
        .select({ id: users.id, isActive: users.isActive })
        .from(users)
        .where(eq(users.id, userId));
      if (!user?.isActive) throw notFound("User");
    }
    await repository.updateConversation(tx, id, { assignedTo: userId });
    await audit.record(tx, context, {
      action: "whatsapp_conversation.assigned",
      entityType: OWNER_TYPE,
      entityId: id,
      branchId: conversation.branchId,
      before: { assignedTo: conversation.assignedTo },
      after: { assignedTo: userId },
    });
  });
  return get(context, id);
}

export async function transfer(
  context: AuthedContext,
  id: string,
  body: { branchId: string; note?: string | undefined },
): Promise<WhatsappConversationDetailDto> {
  assertBranchInScope(context, body.branchId);
  await db.transaction(async (tx) => {
    const conversation = await lockVisible(tx, context, id);
    assertOpen(conversation);
    if (conversation.branchId === body.branchId) return;
    if (!(await repository.activeBranch(tx, body.branchId))) throw notFound("Branch");
    await repository.updateConversation(tx, id, { branchId: body.branchId, assignedTo: null });
    await notify(tx, {
      audience: { roleKey: "call_centre_agent" },
      branchId: body.branchId,
      type: "whatsapp.conversation_transferred",
      title: `WhatsApp conversation with ${conversation.profileName ?? conversation.phone} moved to your branch`,
      link: `/online-orders/whatsapp/${id}`,
      data: { conversationId: id },
      key: `${id}:${body.branchId}:${Date.now()}`,
    });
    await audit.record(tx, context, {
      action: "whatsapp_conversation.transferred",
      entityType: OWNER_TYPE,
      entityId: id,
      branchId: body.branchId,
      before: { branchId: conversation.branchId },
      after: { branchId: body.branchId },
      ...(body.note ? { reason: body.note } : {}),
    });
  });
  return get(context, id);
}

export async function close(
  context: AuthedContext,
  id: string,
  note: string | undefined,
): Promise<WhatsappConversationDetailDto> {
  await db.transaction(async (tx) => {
    const conversation = await lockVisible(tx, context, id);
    assertOpen(conversation);
    const now = new Date();
    await repository.updateConversation(tx, id, {
      status: "closed",
      closedAt: now,
      closedBy: context.actor.id,
      unreadCount: 0,
    });
    await audit.record(tx, context, {
      action: "whatsapp_conversation.closed",
      entityType: OWNER_TYPE,
      entityId: id,
      branchId: conversation.branchId,
      ...(note ? { reason: note } : {}),
    });
  });
  return get(context, id);
}

export async function reopen(
  context: AuthedContext,
  id: string,
): Promise<WhatsappConversationDetailDto> {
  await db.transaction(async (tx) => {
    const conversation = await lockVisible(tx, context, id);
    if (conversation.status === "open") return;
    await repository.lockPhone(tx, conversation.phone);
    if (await repository.findOpenByPhone(tx, conversation.phone)) {
      throw conflictError(
        CONFLICT_REASONS.INVALID_STATE,
        "The customer has a newer open conversation; continue there",
      );
    }
    await repository.updateConversation(tx, id, { status: "open", closedAt: null, closedBy: null });
    await audit.record(tx, context, {
      action: "whatsapp_conversation.reopened",
      entityType: OWNER_TYPE,
      entityId: id,
      branchId: conversation.branchId,
    });
  });
  return get(context, id);
}

export async function linkCustomer(
  context: AuthedContext,
  id: string,
  customerId: string,
): Promise<WhatsappConversationDetailDto> {
  await db.transaction(async (tx) => {
    const conversation = await lockVisible(tx, context, id);
    const [customer] = await tx
      .select({ id: customers.id, mergedIntoId: customers.mergedIntoId })
      .from(customers)
      .where(eq(customers.id, customerId));
    if (!customer) throw notFound("Customer");
    const linked = customer.mergedIntoId ?? customer.id;
    await repository.updateConversation(tx, id, { customerId: linked });
    await audit.record(tx, context, {
      action: "whatsapp_conversation.customer_linked",
      entityType: OWNER_TYPE,
      entityId: id,
      branchId: conversation.branchId,
      before: { customerId: conversation.customerId },
      after: { customerId: linked },
    });
  });
  return get(context, id);
}

// Orders -----------------------------------------------------------------------------------------

/**
 * Called inside the order's transaction: the conversation must be open and visible to the agent;
 * the order is linked to it and an unknown customer becomes known.
 */
export async function attachOrder(
  tx: Tx,
  context: AuthedContext,
  input: { conversationId: string; orderId: string; customerId: string },
): Promise<void> {
  const conversation = await lockVisible(tx, context, input.conversationId);
  assertOpen(conversation);
  await repository.linkOrder(tx, input.orderId, conversation.id);
  if (!conversation.customerId) {
    await repository.updateConversation(tx, conversation.id, { customerId: input.customerId });
  }
}

/** After the order is placed: the customer is told in the chat (when WhatsApp allows free text). */
export async function orderPlaced(
  context: AuthedContext,
  input: { conversationId: string; orderId: string; number: string; totalPaisa: number },
): Promise<void> {
  const conversation = await repository.findConversation(db, input.conversationId);
  if (!conversation || !windowOpen(conversation, new Date())) return;
  await sendOut(conversation, {
    id: newId(),
    text: `Your order ${input.number} for ${formatBDT(paisa(input.totalPaisa))} is placed. We will let you know when it is confirmed.`,
    sentBy: context.actor.id,
    orderId: input.orderId,
  });
}

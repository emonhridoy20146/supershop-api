/**
 * MKT-03 (task 7.6, D-168): campaigns to a segment on one channel (SMS as an optional fallback),
 * scheduled or sent at once, throttled, with consent checked for every recipient and an
 * unsubscribe link in every text. Launching snapshots the segment into `campaign_messages`; job
 * `campaign-dispatch` (every minute) sends each campaign's share up to its throttle and the
 * automations' queue (MKT-04), never more than `sms.campaignPerMinute` in all.
 */
import {
  CONFLICT_REASONS,
  businessDateOf,
  consentAllows,
  PROMO_MESSAGES_PER_DAY,
  renderCampaignText,
  type CampaignAction,
  type CampaignDto,
  type CampaignMessageDto,
  type CampaignMessageHold,
  type CampaignStatsDto,
  type CampaignStatus,
  type MessageChannel,
  type campaignBodySchema,
  type campaignListQuerySchema,
  type campaignMessageQuerySchema,
  type createCampaignBodySchema,
} from "@supershop/shared";
import { and, asc, desc, eq, ilike, type SQL } from "drizzle-orm";
import type { z } from "zod";
import { db, type DbOrTx } from "../../db/client";
import { campaignMessages, campaigns } from "../../db/schema";
import { AppError, conflictError, notFound } from "../../lib/errors";
import { newId } from "../../lib/ids";
import { pageWindow } from "../../lib/pagination";
import { systemContext, type AuthedContext, type RequestContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import * as consents from "../messaging/consents.service";
import { onDoNotCallList, promosToday } from "../messaging/do-not-call.repository";
import * as messagingRepository from "../messaging/messaging.repository";
import { sendMessage } from "../messaging/messaging.service";
import { promoWindowOpen, tomorrowsWindow } from "../messaging/promo-guard";
import { getSetting } from "../org/settings.service";
import { shopName } from "../sms/sms.service";
import * as repository from "./campaigns.repository";
import type {
  AutomationRow,
  CampaignMessageRow,
  CampaignRow,
  StatsRow,
} from "./campaigns.repository";
import * as feedbackRepository from "./feedback.repository";
import { newFeedbackToken, publicUrl, unsubscribeToken } from "./links";
import { issuePersonalCoupon, prefixFrom } from "./personal-coupons";
import * as segmentsRepository from "./segments.repository";
import * as segmentsService from "./segments.service";

type Body = z.output<typeof campaignBodySchema>;

const EMPTY_STATS: CampaignStatsDto = {
  recipients: 0,
  queued: 0,
  sent: 0,
  failed: 0,
  skipped: 0,
  costPaisa: 0,
  couponsRedeemed: 0,
};

export function statsDto(row: StatsRow | undefined): CampaignStatsDto {
  if (!row) return EMPTY_STATS;
  return {
    recipients: row.recipients,
    queued: row.queued,
    sent: row.sent,
    failed: row.failed,
    skipped: row.skipped,
    costPaisa: row.costPaisa,
    couponsRedeemed: row.couponsRedeemed,
  };
}

async function toDtos(database: DbOrTx, rows: readonly CampaignRow[]): Promise<CampaignDto[]> {
  const [names, stats, users] = await Promise.all([
    repository.namesOf(database, {
      segments: rows.map((row) => row.segmentId),
      promotions: rows.flatMap((row) => (row.promotionId ? [row.promotionId] : [])),
    }),
    repository.stats(
      database,
      "campaign",
      rows.map((row) => row.id),
    ),
    segmentsRepository.userNames(
      database,
      rows.flatMap((row) => (row.launchedBy ? [row.launchedBy] : [])),
    ),
  ]);
  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    segment: { id: row.segmentId, name: names.segments.get(row.segmentId) ?? "" },
    channel: row.channel,
    fallbackToSms: row.fallbackToSms,
    subject: row.subject,
    text: row.body,
    promotion: row.promotionId
      ? { id: row.promotionId, name: names.promotions.get(row.promotionId) ?? "" }
      : null,
    couponValidDays: row.couponValidDays,
    scheduledAt: row.scheduledAt?.toISOString() ?? null,
    throttlePerMinute: row.throttlePerMinute,
    status: row.status,
    stats: statsDto(stats.get(row.id)),
    launchedBy: row.launchedBy
      ? { id: row.launchedBy, name: users.get(row.launchedBy) ?? "" }
      : null,
    launchedAt: row.launchedAt?.toISOString() ?? null,
    completedAt: row.completedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  }));
}

export async function list(
  query: z.output<typeof campaignListQuerySchema>,
): Promise<{ rows: CampaignDto[]; total: number }> {
  const filters: (SQL | undefined)[] = [
    query.status ? eq(campaigns.status, query.status) : undefined,
    query.channel ? eq(campaigns.channel, query.channel) : undefined,
    query.q ? ilike(campaigns.name, `%${query.q}%`) : undefined,
  ];
  const by = query.sort.direction === "asc" ? asc : desc;
  const column =
    query.sort.field === "name"
      ? campaigns.name
      : query.sort.field === "scheduledAt"
        ? campaigns.scheduledAt
        : campaigns.createdAt;
  const { rows, total } = await repository.listCampaigns(
    db,
    and(...filters),
    [by(column)],
    pageWindow(query),
  );
  return { rows: await toDtos(db, rows), total };
}

export async function get(id: string): Promise<CampaignDto> {
  const row = await repository.findCampaign(db, id);
  if (!row) throw notFound("Campaign");
  const [dto] = await toDtos(db, [row]);
  if (!dto) throw notFound("Campaign");
  return dto;
}

/** The segment exists and is active; the promotion (if any) takes personal coupons. */
export async function checkMessageRefs(
  context: AuthedContext,
  body: { segmentId: string | null; promotionId: string | null },
): Promise<void> {
  if (body.segmentId !== null) {
    const segment = await segmentsRepository.findSegment(db, body.segmentId);
    if (!segment?.isActive) {
      throw new AppError("VALIDATION_FAILED", "Check the highlighted fields", [
        { path: "segmentId", message: "This segment does not exist or is switched off" },
      ]);
    }
  }
  if (body.promotionId !== null) {
    await segmentsService.checkCouponPromotion(context, body.promotionId);
  }
}

function values(body: Body) {
  return {
    name: body.name,
    segmentId: body.segmentId,
    channel: body.channel,
    fallbackToSms: body.fallbackToSms,
    subject: body.subject,
    body: body.text,
    promotionId: body.promotionId,
    couponValidDays: body.couponValidDays,
    scheduledAt: body.scheduledAt === null ? null : new Date(body.scheduledAt),
    throttlePerMinute: body.throttlePerMinute,
  };
}

export async function create(
  context: AuthedContext,
  body: z.output<typeof createCampaignBodySchema>,
): Promise<{ campaign: CampaignDto; created: boolean }> {
  const { id, ...rest } = body;
  const existing = await repository.findCampaign(db, id);
  if (existing) {
    if (existing.name !== rest.name) {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "A different campaign has this id");
    }
    return { campaign: await get(id), created: false };
  }
  await checkMessageRefs(context, rest);
  await db.transaction(async (tx) => {
    await repository.insertCampaign(tx, {
      id,
      ...values(rest),
      createdBy: context.actor.id,
      updatedBy: context.actor.id,
    });
    await audit.record(tx, context, {
      action: "campaign.created",
      entityType: "campaign",
      entityId: id,
      branchId: null,
      after: rest,
    });
  });
  return { campaign: await get(id), created: true };
}

export async function update(context: AuthedContext, id: string, body: Body): Promise<CampaignDto> {
  await checkMessageRefs(context, body);
  await db.transaction(async (tx) => {
    const row = await repository.lockCampaign(tx, id);
    if (!row) throw notFound("Campaign");
    if (row.status !== "draft") {
      throw conflictError(CONFLICT_REASONS.INVALID_STATE, "Only a draft campaign can be changed");
    }
    await repository.updateCampaign(tx, id, {
      ...values(body),
      updatedAt: new Date(),
      updatedBy: context.actor.id,
    });
    await audit.record(tx, context, {
      action: "campaign.updated",
      entityType: "campaign",
      entityId: id,
      branchId: null,
      before: { name: row.name, body: row.body, segmentId: row.segmentId, channel: row.channel },
      after: body,
    });
  });
  return get(id);
}

const MOVES: Readonly<Record<CampaignAction, readonly CampaignStatus[]>> = {
  launch: ["draft"],
  pause: ["scheduled", "sending"],
  resume: ["paused"],
  cancel: ["draft", "scheduled", "sending", "paused"],
};

/** Launch (snapshot the segment), pause, resume or cancel; `campaign.send`. */
export async function act(
  context: AuthedContext,
  id: string,
  action: CampaignAction,
): Promise<CampaignDto> {
  const now = new Date();
  const current = await repository.findCampaign(db, id);
  if (!current) throw notFound("Campaign");
  if (action === "launch") {
    await checkMessageRefs(context, current);
    const segment = await segmentsRepository.findSegment(db, current.segmentId);
    if (segment?.isDynamic) await segmentsService.refresh(segment.id);
  }
  await db.transaction(async (tx) => {
    const row = await repository.lockCampaign(tx, id);
    if (!row) throw notFound("Campaign");
    if (!MOVES[action].includes(row.status)) {
      throw conflictError(
        CONFLICT_REASONS.INVALID_STATE,
        `A ${row.status} campaign cannot be ${action === "launch" ? "launched" : `${action}d`}`,
      );
    }
    const later = row.scheduledAt !== null && row.scheduledAt > now;
    let status: CampaignStatus;
    if (action === "launch") {
      const members = await segmentsRepository.memberIds(tx, row.segmentId);
      await repository.queueCampaign(
        tx,
        id,
        members.map((member) => member.customerId),
      );
      status = later ? "scheduled" : "sending";
      await repository.updateCampaign(tx, id, {
        status,
        launchedAt: now,
        launchedBy: context.actor.id,
        updatedAt: now,
      });
    } else if (action === "cancel") {
      status = "cancelled";
      await repository.skipQueued(tx, id);
      await repository.updateCampaign(tx, id, { status, completedAt: now, updatedAt: now });
    } else {
      status = action === "pause" ? "paused" : later ? "scheduled" : "sending";
      await repository.updateCampaign(tx, id, { status, updatedAt: now });
    }
    await audit.record(tx, context, {
      action:
        action === "launch"
          ? "campaign.launched"
          : action === "pause"
            ? "campaign.paused"
            : action === "resume"
              ? "campaign.resumed"
              : "campaign.cancelled",
      entityType: "campaign",
      entityId: id,
      branchId: null,
      before: { status: row.status },
      after: { status },
    });
  });
  return get(id);
}

export async function messages(
  id: string,
  query: z.output<typeof campaignMessageQuerySchema>,
): Promise<{ rows: CampaignMessageDto[]; total: number }> {
  if (!(await repository.findCampaign(db, id))) throw notFound("Campaign");
  const where = and(
    eq(campaignMessages.campaignId, id),
    query.status ? eq(campaignMessages.status, query.status) : undefined,
  );
  const { rows, total } = await repository.listMessages(
    db,
    where ?? eq(campaignMessages.campaignId, id),
    query.sort.direction === "asc",
    pageWindow(query),
  );
  return { rows: await messageDtos(rows), total };
}

/** NTF-06 (D-212): why a queued message waits at `now`, given whether the window is open. */
function holdOf(
  message: CampaignMessageRow,
  windowOpen: boolean,
  now: Date,
): CampaignMessageHold | null {
  if (message.status !== "queued") return null;
  if (message.notBefore && message.notBefore > now) return "daily_cap";
  return windowOpen ? null : "window";
}

/** Rows to DTOs; the hold is worked out once for the list. */
export async function messageDtos(
  rows: readonly Parameters<typeof messageDto>[0][],
  now = new Date(),
): Promise<CampaignMessageDto[]> {
  const windowOpen = await promoWindowOpen(now);
  return rows.map((row) => ({ ...messageDto(row), heldBy: holdOf(row.message, windowOpen, now) }));
}

export function messageDto(row: {
  message: CampaignMessageRow;
  customerName: string;
  couponCode: string | null;
}): CampaignMessageDto {
  return {
    id: row.message.id,
    customer: { id: row.message.customerId, name: row.customerName },
    status: row.message.status,
    skipReason: row.message.skipReason,
    channel: row.message.channel,
    couponCode: row.couponCode,
    error: row.message.error,
    messageId: row.message.messageId,
    notBefore: row.message.notBefore?.toISOString() ?? null,
    heldBy: null,
    sentAt: row.message.sentAt?.toISOString() ?? null,
  };
}

// Sending -----------------------------------------------------------------------------------------

/** Channels that use the phone number (NTF-06 do-not-call list). */
const PHONE_CHANNELS: ReadonlySet<MessageChannel> = new Set(["sms", "whatsapp"]);

/** What a message is made from: a campaign or an automation. */
interface Source {
  readonly kind: "campaign" | "automation";
  readonly id: string;
  readonly name: string;
  readonly channel: MessageChannel;
  readonly fallbackToSms: boolean;
  readonly subject: string | null;
  readonly body: string;
  readonly promotionId: string | null;
  readonly couponValidDays: number;
}

function sourceOf(kind: "campaign" | "automation", row: CampaignRow | AutomationRow): Source {
  return {
    kind,
    id: row.id,
    name: row.name,
    channel: row.channel,
    fallbackToSms: row.fallbackToSms,
    subject: row.subject,
    body: row.body,
    promotionId: row.promotionId,
    couponValidDays: row.couponValidDays,
  };
}

/** Sends one queued message: consent, personal coupon, feedback link, unsubscribe link. */
async function deliver(source: Source, message: CampaignMessageRow, now: Date): Promise<void> {
  const today = businessDateOf(now);
  const facts = await repository.recipientFacts(db, message.customerId, today);
  if (!facts?.is_active) {
    await repository.updateMessage(db, message.id, {
      status: "skipped",
      skipReason: "inactive_customer",
    });
    return;
  }
  const events = await consents.effectiveEventsOf(db, message.customerId);
  const wanted: MessageChannel[] = [source.channel];
  if (source.fallbackToSms && source.channel !== "sms") wanted.push("sms");
  const channels = wanted.filter((channel) => consentAllows(events, "marketing", channel));
  if (channels.length === 0) {
    await repository.updateMessage(db, message.id, { status: "skipped", skipReason: "no_consent" });
    return;
  }
  // NTF-06 (D-212): a listed number gets no SMS or WhatsApp promotion; other channels still go.
  const contact = await messagingRepository.customerContact(db, message.customerId);
  const listed = contact?.phone ? await onDoNotCallList(db, contact.phone) : false;
  const reachable = listed ? channels.filter((channel) => !PHONE_CHANNELS.has(channel)) : channels;
  if (reachable.length === 0) {
    await repository.updateMessage(db, message.id, {
      status: "skipped",
      skipReason: "do_not_call",
    });
    return;
  }
  // One promotional message a customer a day: a second one waits for tomorrow's window.
  const promosSent = await promosToday(
    db,
    { customerId: message.customerId, phone: contact?.phone ?? null },
    now,
  );
  if (promosSent >= PROMO_MESSAGES_PER_DAY) {
    await repository.updateMessage(db, message.id, {
      notBefore: await tomorrowsWindow(now),
      claimedAt: null,
    });
    return;
  }
  const values: Record<string, string> = {
    name: facts.name,
    shop: await shopName(),
    points: String(facts.points ?? 0),
    tier: facts.tier ?? "",
    ...message.context,
  };
  let couponId: string | null = null;
  let feedbackRequestId: string | null = null;
  await db.transaction(async (tx) => {
    if (source.promotionId !== null && source.body.includes("{coupon}")) {
      const coupon = await issuePersonalCoupon(tx, {
        promotionId: source.promotionId,
        customerId: message.customerId,
        prefix: prefixFrom(source.name),
        validDays: source.couponValidDays,
        now,
      });
      couponId = coupon.id;
      values.coupon = coupon.code;
    }
    if (source.body.includes("{feedback}")) {
      const { token, hash } = newFeedbackToken();
      const days = await getSetting("sms.feedbackLinkDays", undefined, tx);
      feedbackRequestId = newId();
      await feedbackRepository.insertRequest(tx, {
        id: feedbackRequestId,
        tokenHash: hash,
        customerId: message.customerId,
        branchId: message.context.branchId ?? facts.home_branch_id,
        saleId: message.context.saleId ?? null,
        reference: message.context.sale ?? null,
        expiresAt: new Date(now.getTime() + days * 86_400_000),
      });
      values.feedback = publicUrl(`/f/${token}`);
    }
  });
  const text = renderCampaignText(source.body, values);
  const optout =
    reachable[0] === "push"
      ? ""
      : `Stop: ${publicUrl(`/u/${unsubscribeToken(message.customerId, reachable[0] ?? "sms")}`)}`;
  const result = await sendMessage({
    template: "marketing_message",
    values: { text, optout },
    channels: reachable,
    customerId: message.customerId,
    related: { type: source.kind, id: source.id },
  });
  const ids = result.attempts.map((attempt) => attempt.id);
  const costPaisa = await repository.messageCost(db, ids);
  if (result.id) {
    await repository.updateMessage(db, message.id, {
      status: "sent",
      channel: result.channel,
      messageId: result.id,
      couponId,
      feedbackRequestId,
      costPaisa,
      sentAt: now,
    });
    return;
  }
  const failed = result.attempts.some((attempt) => attempt.status === "failed");
  await repository.updateMessage(db, message.id, {
    ...(failed
      ? { status: "failed" as const, error: "The provider did not accept the message" }
      : {
          status: "skipped" as const,
          skipReason:
            result.attempts.length === 0 ? ("no_address" as const) : ("not_set_up" as const),
        }),
    channel: result.attempts.at(-1)?.channel ?? null,
    messageId: ids.at(-1) ?? null,
    couponId,
    feedbackRequestId,
    costPaisa,
  });
}

/** Claims and sends up to `limit` queued messages of one source. */
async function sendBatch(
  source: Source,
  owner: { campaignId: string } | { automationId: string },
  limit: number,
  now: Date,
): Promise<number> {
  if (limit <= 0) return 0;
  const claimed = await repository.claimQueued(db, owner, limit, now);
  for (const message of claimed) {
    try {
      await deliver(source, message, now);
    } catch (error) {
      await repository.updateMessage(db, message.id, {
        status: "failed",
        error: error instanceof Error ? error.message.slice(0, 300) : "Sending failed",
      });
    }
  }
  return claimed.length;
}

/** Job `campaign-dispatch`: one minute's worth of campaign and automation messages. */
export async function dispatch(
  now = new Date(),
  context: RequestContext = systemContext(`job:campaign-dispatch:${newId()}`),
): Promise<{ sent: number; completed: number }> {
  // NTF-06 (D-212): outside the promotional send window everything waits, still queued.
  if (!(await promoWindowOpen(now))) return { sent: 0, completed: 0 };
  let budget = await getSetting("sms.campaignPerMinute", undefined, db);
  let sent = 0;
  let completed = 0;
  for (const row of await repository.campaignsToSend(db, now)) {
    if (row.status === "scheduled") {
      await db.transaction(async (tx) => {
        await repository.updateCampaign(tx, row.id, { status: "sending", updatedAt: now });
        await audit.record(tx, context, {
          action: "campaign.launched",
          entityType: "campaign",
          entityId: row.id,
          branchId: null,
          before: { status: "scheduled" },
          after: { status: "sending" },
        });
      });
    }
    const share = Math.min(budget, row.throttlePerMinute ?? budget);
    const done = await sendBatch(sourceOf("campaign", row), { campaignId: row.id }, share, now);
    budget -= done;
    sent += done;
    if ((await repository.countQueued(db, row.id)) === 0) {
      await db.transaction(async (tx) => {
        const locked = await repository.lockCampaign(tx, row.id);
        if (locked?.status !== "sending" && locked?.status !== "scheduled") return;
        await repository.updateCampaign(tx, row.id, {
          status: "completed",
          completedAt: now,
          updatedAt: now,
        });
        completed += 1;
      });
    }
  }
  for (const automation of await repository.activeAutomations(db)) {
    if (budget <= 0) break;
    const done = await sendBatch(
      sourceOf("automation", automation),
      { automationId: automation.id },
      budget,
      now,
    );
    budget -= done;
    sent += done;
  }
  return { sent, completed };
}

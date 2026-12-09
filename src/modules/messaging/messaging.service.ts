/**
 * INT-04 / CUS-07 (task 7.5, D-166): the message dispatcher, consent, the unified message log,
 * channel set-up, test messages, WhatsApp template mapping, push devices and the WhatsApp webhook.
 *
 * `sendMessage()` tries the channels in the order given and stops at the first that sends: a
 * channel is passed over when it is not set up, the customer has no address on it or (WhatsApp)
 * the template has no approved WhatsApp template; it is logged as skipped when the customer has
 * not agreed to the purpose on it, and as failed when the provider refuses — then the next channel
 * is tried, with `fallback_of_id` pointing at the failed attempt (NTF-07 builds on this).
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import {
  CONFLICT_REASONS,
  BUSINESS_RULES,
  CONSENT_PURPOSES,
  GUARDIAN_RELATIONSHIPS,
  effectiveConsentEvents,
  maskPhone,
  type Guardian,
  EMAIL_SUBJECTS,
  MESSAGE_CHANNELS,
  SMS_TEMPLATE_KEYS,
  SMS_TEMPLATES,
  consentAllows,
  consentPurposeOf,
  isBdMobile,
  maskAddress,
  normalizeBdPhone,
  paisa,
  renderSmsTemplate,
  businessDateEnd,
  businessDateStart,
  type ConsentAction,
  type ConsentEventDto,
  type ConsentPurpose,
  type ConsentSource,
  type CustomerConsentsDto,
  type MessageChannel,
  type MessageLogDto,
  type MessageStatus,
  type MessagingChannelDto,
  type PushDeviceDto,
  type SmsPurpose,
  type SmsTemplateKey,
  type TestMessageResultDto,
  type WhatsappTemplateDto,
  type messageLogQuerySchema,
  type ownConsentBodySchema,
  type recordConsentBodySchema,
  type registerPushDeviceBodySchema,
  type testMessageBodySchema,
  type whatsappTemplateBodySchema,
} from "@supershop/shared";
import { sql } from "drizzle-orm";
import type { z } from "zod";
import { env } from "../../config/env";
import { db, type DbOrTx, type Tx } from "../../db/client";
import { customers, whatsappTemplates } from "../../db/schema";
import { AppError, conflictError, notFound, ruleError } from "../../lib/errors";
import { newId } from "../../lib/ids";
import { logger } from "../../lib/logger";
import { pageWindow } from "../../lib/pagination";
import { systemContext, type AuthedContext, type RequestContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import { getSetting } from "../org/settings.service";
import { userRefs } from "../purchasing/common";
import { smsFallbackProvider, smsProvider } from "../sms/provider";
import { renderMessage, sendSms } from "../sms/sms.service";
import * as consents from "./consents.repository";
import * as consentRules from "./consents.service";
import { promoProblem } from "./promo-guard";
import * as repository from "./messaging.repository";
import { channelProvider, type ChannelSendRequest, type MessageAttachment } from "./providers";
import { phoneHash } from "../customers/sealed";

// Consent ----------------------------------------------------------------------------------------

export interface ConsentInput {
  readonly id?: string;
  readonly customerId: string;
  readonly purpose: ConsentPurpose;
  readonly channel: MessageChannel | null;
  readonly action: ConsentAction;
  readonly source: ConsentSource;
  readonly noticeVersion?: string | null;
  readonly note?: string | null;
  /** CUS-13 (D-197): the parent or guardian giving a minor's "yes". */
  readonly guardian?: Guardian | null;
}

/** CUS-13 (D-197): a minor's "yes" (to anything but fulfilment) needs a guardian. */
export async function needsGuardian(
  database: DbOrTx,
  input: Pick<ConsentInput, "customerId" | "purpose" | "action" | "guardian">,
): Promise<boolean> {
  if (input.action !== "grant" || input.purpose === "fulfilment" || input.guardian) return false;
  return consentRules.isMinor(database, input.customerId);
}

/**
 * Records a consent given or withdrawn inside the caller's transaction, with its audit row. A
 * marketing decision for every channel also updates the customer's `marketing_consent` flag.
 */
export async function recordConsentIn(
  tx: Tx,
  context: RequestContext,
  input: ConsentInput,
): Promise<string> {
  const id = input.id ?? newId();
  if (await needsGuardian(tx, input)) {
    throw ruleError(
      BUSINESS_RULES.GUARDIAN_CONSENT_REQUIRED,
      "This customer is under age: a parent or guardian must give this consent",
      { purpose: input.purpose },
    );
  }
  const guardian = input.guardian ?? null;
  const noticeVersion =
    input.noticeVersion ?? (await getSetting("sms.privacyNoticeVersion", undefined, tx));
  await consents.insertConsent(tx, {
    id,
    customerId: input.customerId,
    purpose: input.purpose,
    channel: input.channel,
    action: input.action,
    source: input.source,
    noticeVersion,
    note: input.note ?? null,
    recordedBy: context.actor?.id ?? null,
    guardianName: guardian?.name ?? null,
    guardianPhone: guardian?.phone ?? null,
    guardianRelationship: guardian?.relationship ?? null,
  });
  if (input.purpose === "marketing" && input.channel === null) {
    await tx
      .update(customers)
      .set({ marketingConsent: input.action === "grant" })
      .where(sql`${customers.id} = ${input.customerId}`);
  }
  await audit.record(tx, context, {
    action: "consent.recorded",
    entityType: "consent",
    entityId: id,
    branchId: null,
    after: {
      customerId: input.customerId,
      purpose: input.purpose,
      channel: input.channel,
      action: input.action,
      source: input.source,
      noticeVersion,
      guardian: guardian
        ? {
            name: guardian.name,
            phone: maskPhone(guardian.phone),
            relationship: guardian.relationship,
          }
        : null,
    },
    reason: input.note ?? null,
  });
  return id;
}

function guardianOf(row: consents.ConsentRow): NonNullable<ConsentEventDto["guardian"]> | null {
  const relationship = GUARDIAN_RELATIONSHIPS.find((value) => value === row.guardianRelationship);
  if (!row.guardianName || !row.guardianPhone || !relationship) return null;
  return { name: row.guardianName, phone: maskPhone(row.guardianPhone), relationship };
}

async function consentDtos(rows: readonly consents.ConsentRow[]): Promise<ConsentEventDto[]> {
  const people = await userRefs(
    db,
    rows.map((row) => row.recordedBy),
  );
  return rows.map((row) => {
    const by = people(row.recordedBy);
    return {
      id: row.id,
      purpose: row.purpose,
      channel: row.channel,
      action: row.action,
      source: row.source,
      noticeVersion: row.noticeVersion,
      note: row.note,
      recordedBy: by ? { id: by.id, name: by.name } : null,
      recordedAt: row.recordedAt.toISOString(),
      guardian: guardianOf(row),
    };
  });
}

export async function customerConsents(customerId: string): Promise<CustomerConsentsDto> {
  const customer = await repository.customerContact(db, customerId);
  if (!customer) throw notFound("Customer");
  const rows = await consents.consentHistory(db, customerId);
  const minor = await consentRules.isMinor(db, customerId);
  const events = effectiveConsentEvents(rows, minor);
  return {
    customerId,
    minor,
    states: CONSENT_PURPOSES.flatMap((purpose) =>
      MESSAGE_CHANNELS.map((channel) => ({
        purpose,
        channel,
        allowed: consentAllows(events, purpose, channel),
        recorded: events.some(
          (event) =>
            event.purpose === purpose && (event.channel === null || event.channel === channel),
        ),
      })),
    ),
    history: await consentDtos(rows),
  };
}

export async function recordConsent(
  context: AuthedContext,
  body: z.output<typeof recordConsentBodySchema>,
): Promise<{ consents: CustomerConsentsDto; created: boolean }> {
  const existing = await consents.findConsent(db, body.id);
  if (existing) {
    if (existing.customerId !== body.customerId || existing.purpose !== body.purpose) {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "A different consent record has this id");
    }
    return { consents: await customerConsents(body.customerId), created: false };
  }
  const customer = await repository.customerContact(db, body.customerId);
  if (!customer) throw notFound("Customer");
  await db.transaction(async (tx) => {
    await recordConsentIn(tx, context, body);
  });
  return { consents: await customerConsents(body.customerId), created: true };
}

/**
 * CUS-08 (D-197): the signed-in customer gives or withdraws a consent from the app or the online
 * shop, as easily as staff can. A minor's "yes" is refused (a guardian gives it with staff).
 */
export async function recordOwnConsent(
  context: AuthedContext,
  customerId: string,
  body: z.output<typeof ownConsentBodySchema>,
): Promise<{ consents: CustomerConsentsDto; created: boolean }> {
  const existing = await consents.findConsent(db, body.id);
  if (existing) {
    if (existing.customerId !== customerId || existing.purpose !== body.purpose) {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "A different consent record has this id");
    }
    return { consents: await customerConsents(customerId), created: false };
  }
  await db.transaction((tx) =>
    recordConsentIn(tx, context, {
      id: body.id,
      customerId,
      purpose: body.purpose,
      channel: body.channel,
      action: body.action,
      source: body.source,
    }),
  );
  return { consents: await customerConsents(customerId), created: true };
}

// The dispatcher ---------------------------------------------------------------------------------

export interface SendMessageInput {
  readonly template: SmsTemplateKey;
  readonly values: Readonly<Record<string, string>>;
  /** Tried in this order; the first channel that sends ends it. */
  readonly channels: readonly MessageChannel[];
  readonly customerId?: string | null;
  /** Push to a staff member (or any user) instead of a customer's app. */
  readonly userId?: string | null;
  /** Override the customer's phone / e-mail. */
  readonly phone?: string | null;
  readonly email?: string | null;
  readonly branchId?: string | null;
  readonly related?: { readonly type: string; readonly id: string };
  /** Sent with the e-mail only (BIZ-02 scheduled spreadsheets). */
  readonly attachments?: readonly MessageAttachment[];
}

export interface SendMessageAttempt {
  readonly channel: MessageChannel;
  readonly id: string;
  readonly status: MessageStatus;
}

export interface SendMessageResult {
  /** The channel that sent it, or null when none did. */
  readonly channel: MessageChannel | null;
  readonly id: string | null;
  readonly attempts: readonly SendMessageAttempt[];
}

type Rendered = Awaited<ReturnType<typeof renderMessage>>;

interface ChannelBase {
  readonly channel: Exclude<MessageChannel, "sms">;
  readonly customerId: string | null;
  readonly userId: string | null;
  readonly template: string;
  readonly purpose: SmsPurpose;
  readonly subject: string | null;
  readonly body: string;
  readonly branchId: string | null;
  readonly relatedType: string | null;
  readonly relatedId: string | null;
}

/**
 * ONL-26 (D-208): an agent's free-text WhatsApp reply (allowed within 24 hours of the customer's
 * last message — the caller checks). Logged like every other message (template
 * `whatsapp_reply`); the delivery report updates it.
 */
export async function sendWhatsappText(input: {
  readonly phone: string;
  readonly text: string;
  readonly customerId: string | null;
  readonly branchId: string;
  readonly related: { readonly type: string; readonly id: string };
}): Promise<{ id: string; status: MessageStatus }> {
  const sent = await sendOn(
    "whatsapp",
    {
      channel: "whatsapp",
      customerId: input.customerId,
      userId: null,
      template: "whatsapp_reply",
      purpose: "transactional",
      subject: null,
      body: input.text,
      branchId: input.branchId,
      relatedType: input.related.type,
      relatedId: input.related.id,
    },
    { address: input.phone, logged: input.phone },
    { subject: null, text: input.text, template: "whatsapp_reply", whatsapp: null },
    null,
  );
  return { id: sent.id, status: sent.status };
}

function channelBase(
  input: SendMessageInput,
  channel: Exclude<MessageChannel, "sms">,
  rendered: Rendered,
  subject: string | null,
): ChannelBase {
  return {
    channel,
    customerId: input.customerId ?? null,
    userId: input.userId ?? null,
    template: input.template,
    purpose: SMS_TEMPLATES[input.template].purpose,
    subject,
    body: rendered.logged,
    branchId: input.branchId ?? null,
    relatedType: input.related?.type ?? null,
    relatedId: input.related?.id ?? null,
  };
}

/** Sends one message on a non-SMS channel to one address; logs it and returns its status. */
async function sendOn(
  channel: Exclude<MessageChannel, "sms">,
  base: ChannelBase,
  to: { address: string; logged: string },
  request: Omit<ChannelSendRequest, "messageId" | "to">,
  fallbackOfId: string | null,
): Promise<{ id: string; status: MessageStatus; gone: boolean }> {
  const provider = channelProvider(channel);
  const id = newId();
  if (!provider) {
    await repository.insertMessage(db, {
      ...base,
      id,
      toAddress: to.logged,
      status: "skipped",
      provider: "none",
      error: "This channel is not set up",
      fallbackOfId,
    });
    return { id, status: "skipped", gone: false };
  }
  await repository.insertMessage(db, {
    ...base,
    id,
    toAddress: to.logged,
    status: "queued",
    provider: provider.name,
    fallbackOfId,
  });
  const result = await provider.send({ ...request, messageId: id, to: to.address });
  if (result.ok) {
    const costPaisa =
      channel === "whatsapp"
        ? Number(paisa(await getSetting("sms.whatsappCostPaisa", undefined, db)))
        : 0;
    await repository.updateMessage(db, id, {
      status: "sent",
      providerRef: result.providerRef,
      costPaisa,
      sentAt: new Date(),
    });
    return { id, status: "sent", gone: false };
  }
  await repository.updateMessage(db, id, { status: "failed", error: result.error });
  logger.warn({ messageId: id, channel, template: base.template }, "message not sent");
  return { id, status: "failed", gone: result.gone === true };
}

async function skippedFor(
  channel: Exclude<MessageChannel, "sms">,
  base: ChannelBase,
  logged: string,
  fallbackOfId: string | null,
  error: string,
): Promise<SendMessageAttempt> {
  const id = newId();
  await repository.insertMessage(db, {
    ...base,
    id,
    toAddress: logged,
    status: "skipped",
    provider: channelProvider(channel)?.name ?? "none",
    error,
    fallbackOfId,
  });
  return { channel, id, status: "skipped" };
}

export async function sendMessage(input: SendMessageInput): Promise<SendMessageResult> {
  const definition = SMS_TEMPLATES[input.template];
  const rendered = await renderMessage(input.template, input.values);
  const subject = renderSmsTemplate(EMAIL_SUBJECTS[input.template], rendered.values);
  const contact = input.customerId ? await repository.customerContact(db, input.customerId) : null;
  const events = input.customerId ? await consentRules.effectiveEventsOf(db, input.customerId) : [];
  const consentPurpose = consentPurposeOf(definition.purpose);
  const allowed = (channel: MessageChannel) =>
    !input.customerId || !consentPurpose || consentAllows(events, consentPurpose, channel);
  /** Why this channel may not carry the message: consent, then NTF-06 for promotions. */
  const blocked = async (channel: MessageChannel, phone: string | null) => {
    if (!allowed(channel)) return "The customer has not agreed to these messages";
    if (definition.purpose !== "marketing") return null;
    return promoProblem({ channel, customerId: input.customerId ?? null, phone });
  };
  const attempts: SendMessageAttempt[] = [];
  let previous: string | null = null;

  for (const channel of input.channels) {
    if (channel === "sms") {
      const phone = input.phone ?? contact?.phone ?? null;
      if (!phone) continue;
      const result = await sendSms({
        to: phone,
        template: input.template,
        values: input.values,
        branchId: input.branchId ?? null,
        customerId: input.customerId ?? null,
        fallbackOfId: previous,
        ...(input.related ? { related: input.related } : {}),
      });
      attempts.push({ channel, id: result.id, status: result.status });
      if (result.status === "sent") return { channel, id: result.id, attempts };
      previous = result.id;
      continue;
    }

    const base = channelBase(input, channel, rendered, channel === "whatsapp" ? null : subject);
    if (channel === "email") {
      const email = input.email ?? contact?.email ?? null;
      if (!email || !channelProvider("email")) continue;
      const emailProblem = await blocked(channel, null);
      if (emailProblem) {
        const skipped = await skippedFor(
          channel,
          base,
          maskAddress("email", email),
          previous,
          emailProblem,
        );
        attempts.push(skipped);
        previous = skipped.id;
        continue;
      }
      const sent = await sendOn(
        "email",
        base,
        { address: email, logged: email },
        {
          subject,
          text: rendered.text,
          template: input.template,
          whatsapp: null,
          ...(input.attachments ? { attachments: input.attachments } : {}),
        },
        previous,
      );
      attempts.push({ channel, id: sent.id, status: sent.status });
      if (sent.status === "sent") return { channel, id: sent.id, attempts };
      previous = sent.id;
      continue;
    }

    if (channel === "whatsapp") {
      const phone = normalizeBdPhone(input.phone ?? contact?.phone ?? "");
      if (!phone || !isBdMobile(phone) || !channelProvider("whatsapp")) continue;
      const mapping = await repository.whatsappTemplateOf(db, input.template);
      if (!mapping || !mapping.isActive) continue;
      const whatsappProblem = await blocked(channel, phone);
      if (whatsappProblem) {
        const skipped = await skippedFor(channel, base, phone, previous, whatsappProblem);
        attempts.push(skipped);
        previous = skipped.id;
        continue;
      }
      const sent = await sendOn(
        "whatsapp",
        base,
        { address: phone, logged: phone },
        {
          subject: null,
          text: rendered.text,
          template: input.template,
          whatsapp: {
            name: mapping.name,
            language: mapping.language,
            params: definition.placeholders.map((key) => rendered.values[key] ?? ""),
          },
        },
        previous,
      );
      attempts.push({ channel, id: sent.id, status: sent.status });
      if (sent.status === "sent") return { channel, id: sent.id, attempts };
      previous = sent.id;
      continue;
    }

    // Push: every signed-in device of the customer's app account (or of the user).
    const userIds = input.userId
      ? [input.userId]
      : input.customerId
        ? await repository.customerUserIds(db, input.customerId)
        : [];
    const devices = await repository.activeDevices(db, userIds);
    if (devices.length === 0 || !channelProvider("push")) continue;
    const pushProblem = await blocked(channel, null);
    if (pushProblem) {
      const skipped = await skippedFor(
        channel,
        base,
        `${devices.length} device(s)`,
        previous,
        pushProblem,
      );
      attempts.push(skipped);
      previous = skipped.id;
      continue;
    }
    let delivered: string | null = null;
    for (const device of devices) {
      const sent = await sendOn(
        "push",
        { ...base, userId: device.userId },
        { address: device.token, logged: `${device.platform} device ${device.id.slice(-6)}` },
        {
          subject,
          text: rendered.text,
          template: input.template,
          whatsapp: null,
          push: pushExtras(input.related),
        },
        previous,
      );
      attempts.push({ channel, id: sent.id, status: sent.status });
      if (sent.gone) await repository.revokeDevice(db, device.id);
      if (sent.status === "sent") delivered ??= sent.id;
      else previous = sent.id;
    }
    if (delivered) return { channel, id: delivered, attempts };
  }
  return { channel: null, id: null, attempts };
}

// Unified log ------------------------------------------------------------------------------------

export async function listLog(
  context: AuthedContext,
  query: z.output<typeof messageLogQuerySchema>,
): Promise<{ rows: MessageLogDto[]; total: number }> {
  const window = pageWindow(query);
  const { rows, total } = await repository.listLog(
    db,
    {
      start: query.from ? businessDateStart(query.from) : undefined,
      end: query.to ? businessDateEnd(query.to) : undefined,
      channel: query.channel,
      status: query.status,
      purpose: query.purpose,
      template: query.template,
      customerId: query.customerId,
      relatedType: query.relatedType,
      relatedId: query.relatedId,
      q: query.q,
      branchIds: context.actor.branchIds === "all" ? "all" : [...context.actor.branchIds],
    },
    { ...window, descending: query.sort.direction === "desc" },
  );
  return {
    rows: rows.map((row) => ({
      id: row.id,
      channel: row.channel,
      to: maskAddress(row.channel, row.to_address),
      template: row.template,
      purpose: row.purpose,
      subject: row.subject,
      body: row.body,
      status: row.status,
      provider: row.provider,
      costPaisa: Number(row.cost_paisa),
      segments: row.segments,
      error: row.error,
      customer:
        row.customer_id && row.customer_name
          ? { id: row.customer_id, name: row.customer_name }
          : null,
      relatedType: row.related_type,
      relatedId: row.related_id,
      fallbackOfId: row.fallback_of_id,
      createdAt: new Date(row.created_at).toISOString(),
      sentAt: row.sent_at ? new Date(row.sent_at).toISOString() : null,
      deliveredAt: row.delivered_at ? new Date(row.delivered_at).toISOString() : null,
    })),
    total,
  };
}

// Channels, test messages, WhatsApp templates ----------------------------------------------------

export function channels(): MessagingChannelDto[] {
  return MESSAGE_CHANNELS.map((channel) => {
    if (channel === "sms") {
      return {
        channel,
        configured: true,
        provider: smsProvider().name,
        fallbackProvider: smsFallbackProvider()?.name ?? null,
      };
    }
    const provider = channelProvider(channel);
    return {
      channel,
      configured: provider !== null,
      provider: provider?.name ?? "none",
      fallbackProvider: null,
    };
  });
}

/** Sends a free text on one channel (set-up check); logged as template `test`. */
export async function testSend(
  context: AuthedContext,
  body: z.output<typeof testMessageBodySchema>,
): Promise<TestMessageResultDto> {
  let result: TestMessageResultDto;
  if (body.channel === "sms") {
    const sent = await sendSms({
      to: body.to,
      template: "receipt_link",
      values: { invoice: "TEST", total: "-", link: body.text },
      related: { type: "test", id: newId() },
    });
    result = { channel: "sms", status: sent.status, provider: smsProvider().name, error: null };
  } else {
    let address = body.to;
    if (body.channel === "whatsapp") {
      const phone = normalizeBdPhone(body.to);
      if (!phone || !isBdMobile(phone)) {
        return {
          channel: body.channel,
          status: "failed",
          provider: "none",
          error: "Not a Bangladeshi mobile number",
        };
      }
      address = phone;
    }
    const base = {
      channel: body.channel,
      customerId: null,
      userId: body.channel === "push" ? body.to : null,
      template: "test",
      purpose: "transactional" as const,
      subject: body.channel === "email" ? "Test message" : null,
      body: body.text,
      branchId: null,
      relatedType: null,
      relatedId: null,
    };
    if (body.channel === "push") {
      const devices = await repository.devicesOf(db, body.to);
      if (devices.length === 0) {
        return {
          channel: "push",
          status: "skipped",
          provider: channelProvider("push")?.name ?? "none",
          error: "This user has no signed-in device",
        };
      }
      let status: MessageStatus = "failed";
      for (const device of devices) {
        const sent = await sendOn(
          "push",
          base,
          { address: device.token, logged: `${device.platform} device ${device.id.slice(-6)}` },
          { subject: "Test message", text: body.text, template: "test", whatsapp: null },
          null,
        );
        if (sent.gone) await repository.revokeDevice(db, device.id);
        if (sent.status === "sent") status = "sent";
      }
      result = {
        channel: "push",
        status,
        provider: channelProvider("push")?.name ?? "none",
        error: null,
      };
    } else {
      const sent = await sendOn(
        body.channel,
        base,
        { address, logged: address },
        { subject: base.subject, text: body.text, template: "test", whatsapp: null },
        null,
      );
      result = {
        channel: body.channel,
        status: sent.status,
        provider: channelProvider(body.channel)?.name ?? "none",
        error: null,
      };
    }
  }
  await db.transaction(async (tx) => {
    await audit.record(tx, context, {
      action: "message.test_sent",
      entityType: "message",
      entityId: null,
      branchId: null,
      after: {
        channel: body.channel,
        to: maskAddress(body.channel, body.to),
        status: result.status,
      },
    });
  });
  return result;
}

export async function whatsappTemplateList(): Promise<WhatsappTemplateDto[]> {
  const rows = new Map((await repository.whatsappTemplateRows(db)).map((row) => [row.key, row]));
  return SMS_TEMPLATE_KEYS.map((key) => {
    const row = rows.get(key);
    return {
      key,
      label: SMS_TEMPLATES[key].label,
      placeholders: SMS_TEMPLATES[key].placeholders,
      name: row?.name ?? null,
      language: row?.language ?? null,
      isActive: row?.isActive ?? false,
      updatedAt: row?.updatedAt.toISOString() ?? null,
    };
  });
}

export async function updateWhatsappTemplate(
  context: AuthedContext,
  key: SmsTemplateKey,
  body: z.output<typeof whatsappTemplateBodySchema>,
): Promise<WhatsappTemplateDto> {
  await db.transaction(async (tx) => {
    const before = await repository.whatsappTemplateOf(tx, key);
    await tx
      .insert(whatsappTemplates)
      .values({ key, ...body, updatedBy: context.actor.id })
      .onConflictDoUpdate({
        target: whatsappTemplates.key,
        set: { ...body, updatedBy: context.actor.id, updatedAt: new Date() },
      });
    await audit.record(tx, context, {
      action: "whatsapp_template.updated",
      entityType: "whatsapp_template",
      entityId: null,
      branchId: null,
      before: before
        ? { key, name: before.name, language: before.language, isActive: before.isActive }
        : null,
      after: { key, ...body },
    });
  });
  const updated = (await whatsappTemplateList()).find((row) => row.key === key);
  if (!updated) throw notFound("WhatsApp template");
  return updated;
}

// Push devices (the signed-in user's own) --------------------------------------------------------

function deviceDto(row: repository.PushDeviceRow): PushDeviceDto {
  return {
    id: row.id,
    platform: row.platform,
    app: row.app === "staff" ? "staff" : "customer",
    createdAt: row.createdAt.toISOString(),
    lastSeenAt: row.lastSeenAt.toISOString(),
  };
}

export async function registerDevice(
  context: AuthedContext,
  body: z.output<typeof registerPushDeviceBodySchema>,
): Promise<PushDeviceDto> {
  // The customer app is for customers' own accounts; a staff app for staff.
  const allowed =
    body.app === "customer"
      ? context.actor.permissions.has("store.account")
      : context.actor.type === "staff";
  if (!allowed) {
    throw new AppError(
      "FORBIDDEN",
      `This account cannot receive the ${body.app} app's notifications`,
    );
  }
  await repository.upsertDevice(db, {
    id: newId(),
    userId: context.actor.id,
    token: body.token,
    platform: body.platform,
    app: body.app,
  });
  const row = await repository.findDeviceByToken(db, body.token);
  if (!row) throw notFound("Device");
  return deviceDto(row);
}

/** Signs a device out of push (on sign-out). Another user's token is left alone. */
export async function removeDevice(context: AuthedContext, token: string): Promise<void> {
  const row = await repository.findDeviceByToken(db, token);
  if (row && row.userId === context.actor.id && !row.revokedAt)
    await repository.revokeDevice(db, row.id);
}

export async function myDevices(context: AuthedContext): Promise<PushDeviceDto[]> {
  return (await repository.devicesOf(db, context.actor.id)).map(deviceDto);
}

// WhatsApp webhook -------------------------------------------------------------------------------

/** Meta signs each call with the app secret (`X-Hub-Signature-256: sha256=<hex>`). */
export function whatsappSignatureValid(raw: Buffer, header: string | undefined): boolean {
  const secret = env.WHATSAPP_APP_SECRET;
  if (!secret || !header?.startsWith("sha256=")) return false;
  const expected = createHmac("sha256", secret).update(raw).digest();
  const given = Buffer.from(header.slice("sha256=".length), "hex");
  return given.length === expected.length && timingSafeEqual(given, expected);
}

export function whatsappVerification(query: Record<string, unknown>): string | null {
  const token = env.WHATSAPP_VERIFY_TOKEN;
  if (!token || query["hub.mode"] !== "subscribe") return null;
  const given = query["hub.verify_token"];
  if (typeof given !== "string" || given.length !== token.length) return null;
  if (!timingSafeEqual(Buffer.from(given), Buffer.from(token))) return null;
  const challenge = query["hub.challenge"];
  return typeof challenge === "string" ? challenge : null;
}

const STOP_WORDS = new Set(["STOP", "UNSUBSCRIBE", "STOP ALL", "বন্ধ"]);
const START_WORDS = new Set(["START", "SUBSCRIBE"]);
const STATUS_RANK: Readonly<Record<string, number>> = { queued: 0, sent: 1, delivered: 2, read: 3 };

interface WhatsappStatus {
  readonly id?: string;
  readonly status?: string;
  readonly errors?: readonly { readonly code?: number; readonly title?: string }[];
}
interface WhatsappInbound {
  readonly from?: string;
  readonly type?: string;
  readonly text?: { readonly body?: string };
}
interface WhatsappWebhook {
  readonly entry?: readonly {
    readonly changes?: readonly {
      readonly value?: {
        readonly statuses?: readonly WhatsappStatus[];
        readonly messages?: readonly WhatsappInbound[];
      };
    }[];
  }[];
}

/** Delivery reports update the log; STOP / START replies withdraw / give marketing consent. */
export async function handleWhatsappWebhook(
  payload: unknown,
): Promise<{ statuses: number; consents: number }> {
  const body = (typeof payload === "object" && payload !== null ? payload : {}) as WhatsappWebhook;
  const context = systemContext(`webhook:whatsapp:${newId()}`);
  let statuses = 0;
  let recorded = 0;
  for (const change of (body.entry ?? []).flatMap((entry) => entry.changes ?? [])) {
    for (const report of change.value?.statuses ?? []) {
      if (!report.id || !report.status) continue;
      const ref = report.id;
      const status = report.status;
      const changed = await db.transaction(async (tx) => {
        const row = await repository.findByProviderRef(tx, "whatsapp", ref);
        if (!row) return false;
        const now = new Date();
        if (status === "failed") {
          if (row.status === "failed") return false;
          const error = report.errors?.[0];
          await repository.updateMessage(tx, row.id, {
            status: "failed",
            error: `WhatsApp: ${String(error?.code ?? "")} ${error?.title ?? "failed"}`
              .trim()
              .slice(0, 300),
          });
          return true;
        }
        const rank = STATUS_RANK[status];
        if (rank === undefined || rank <= (STATUS_RANK[row.status] ?? 0)) return false;
        await repository.updateMessage(tx, row.id, {
          status: status === "read" ? "read" : status === "delivered" ? "delivered" : "sent",
          ...(status === "delivered" || status === "read"
            ? { deliveredAt: row.deliveredAt ?? now }
            : {}),
          ...(status === "read" ? { readAt: now } : {}),
        });
        return true;
      });
      if (changed) statuses += 1;
    }
    for (const message of change.value?.messages ?? []) {
      const word = message.text?.body?.trim().toUpperCase();
      if (message.type !== "text" || !word || !message.from) continue;
      const action: ConsentAction | null = STOP_WORDS.has(word)
        ? "withdraw"
        : START_WORDS.has(word)
          ? "grant"
          : null;
      if (!action) continue;
      const phone = normalizeBdPhone(
        message.from.startsWith("88") ? message.from.slice(2) : message.from,
      );
      if (!phone) continue;
      const customerId = await customerIdOf(db, phone);
      if (!customerId) continue;
      const blocked = await needsGuardian(db, {
        customerId,
        purpose: "marketing",
        action,
        guardian: null,
      });
      if (blocked) continue;
      await db.transaction(async (tx) => {
        await recordConsentIn(tx, context, {
          customerId,
          purpose: "marketing",
          channel: "whatsapp",
          action,
          source: "whatsapp_reply",
          note: `Replied ${word}`,
        });
      });
      recorded += 1;
    }
  }
  return { statuses, consents: recorded };
}

export async function customerIdOf(database: DbOrTx, phone: string): Promise<string | null> {
  const result = await database.execute<{ id: string }>(
    sql`select coalesce(merged_into_id, id) as id from customers
      where phone_hash = ${phoneHash(phone)} limit 1`,
  );
  return result.rows[0]?.id ?? null;
}

/**
 * 10.7: what the app needs to open the right screen from a push. An order's messages carry its
 * id and show in the app's "orders" channel.
 */
export function pushExtras(related: SendMessageInput["related"]): {
  data: Record<string, string>;
  androidChannel: string | null;
} {
  if (related?.type === "order") return { data: { orderId: related.id }, androidChannel: "orders" };
  return { data: {}, androidChannel: null };
}

/**
 * A receipt or order update. The customer's app gets it as a push when they have one signed in
 * (10.7). Otherwise NTF-07 (D-212): by WhatsApp utility message first, and by SMS when the
 * customer has no WhatsApp (the WhatsApp send fails), WhatsApp is not set up, or no approved
 * template is mapped for this message. `sms.whatsappFirst` (per branch) turns WhatsApp off.
 */
export async function sendServiceUpdate(
  input: Omit<SendMessageInput, "channels" | "userId" | "email" | "attachments">,
): Promise<SendMessageResult> {
  const whatsappFirst = await getSetting("sms.whatsappFirst", input.branchId ?? undefined, db);
  return sendMessage({
    ...input,
    channels: whatsappFirst ? ["push", "whatsapp", "sms"] : ["push", "sms"],
  });
}

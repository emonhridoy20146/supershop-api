import {
  CONSENT_ACTIONS,
  CONSENT_PURPOSES,
  CONSENT_SOURCES,
  DO_NOT_CALL_SOURCES,
  MESSAGE_CHANNELS,
  MESSAGE_STATUSES,
  PUSH_PLATFORMS,
} from "@supershop/shared";
import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  index,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { createdAt, id, paisaColumn, restrict, timestamptz, updatedAt } from "./columns";
import { customers } from "./customers";
import { branches } from "./org";
import { smsPurpose, smsTemplateKey } from "./sms";
import { users } from "./users";

export const messageChannel = pgEnum("message_channel", MESSAGE_CHANNELS);
export const messageStatus = pgEnum("message_status", MESSAGE_STATUSES);
export const consentPurpose = pgEnum("consent_purpose", CONSENT_PURPOSES);
export const consentAction = pgEnum("consent_action", CONSENT_ACTIONS);
export const consentSource = pgEnum("consent_source", CONSENT_SOURCES);
export const pushPlatform = pgEnum("push_platform", PUSH_PLATFORMS);

/**
 * INT-04 (task 7.5, D-166): e-mail, push and WhatsApp messages. SMS stays in `sms_messages`
 * (segments, route, budget); `GET /messages` reads both as one log. Range-partitioned by month
 * on `created_at` (docs/03 §2a).
 */
export const channelMessages = pgTable(
  "channel_messages",
  {
    id: uuid().notNull(),
    channel: messageChannel().notNull(),
    /** E-mail address, phone (WhatsApp, national form) or the push token's device id. */
    toAddress: text().notNull(),
    customerId: uuid().references(() => customers.id, restrict),
    userId: uuid().references(() => users.id, restrict),
    template: text().notNull(),
    purpose: smsPurpose().notNull(),
    subject: text(),
    body: text().notNull(),
    status: messageStatus().notNull().default("queued"),
    provider: text().notNull(),
    providerRef: text(),
    costPaisa: paisaColumn().notNull().default(0),
    error: text(),
    branchId: uuid().references(() => branches.id, restrict),
    relatedType: text(),
    relatedId: uuid(),
    /** The failed attempt on another channel (either log) this message replaced. */
    fallbackOfId: uuid(),
    createdAt: createdAt(),
    sentAt: timestamptz(),
    deliveredAt: timestamptz(),
    readAt: timestamptz(),
  },
  (t) => [
    index("channel_messages_created_idx").on(t.createdAt),
    index("channel_messages_customer_idx").on(t.customerId, t.createdAt),
    index("channel_messages_user_id_idx").on(t.userId),
    index("channel_messages_related_idx").on(t.relatedType, t.relatedId),
    index("channel_messages_branch_id_idx").on(t.branchId),
    primaryKey({ columns: [t.id, t.createdAt] }),
    // Not unique: a unique key across months would need the partition column (docs/03 §2a).
    index("channel_messages_provider_ref_idx")
      .on(t.channel, t.providerRef)
      .where(sql`${t.providerRef} is not null`),
    check("channel_messages_channel_ck", sql`${t.channel} <> 'sms'`),
    check("channel_messages_cost_ck", sql`${t.costPaisa} >= 0`),
    check(
      "channel_messages_related_ck",
      sql`(${t.relatedType} is null) = (${t.relatedId} is null)`,
    ),
  ],
);

/**
 * CUS-07 (task 7.5, D-166): every consent given or withdrawn, per purpose and channel (null: every
 * channel). Append-only (trigger); the latest row decides.
 */
export const customerConsents = pgTable(
  "customer_consents",
  {
    id: id(),
    customerId: uuid()
      .notNull()
      .references(() => customers.id, restrict),
    purpose: consentPurpose().notNull(),
    channel: messageChannel(),
    action: consentAction().notNull(),
    source: consentSource().notNull(),
    noticeVersion: text(),
    note: text(),
    /** Null when the customer did it (reply, unsubscribe link, own account). */
    recordedBy: uuid().references(() => users.id, restrict),
    recordedAt: createdAt(),
    /** CUS-13 (D-197): the parent or guardian who gave it for a minor. */
    guardianName: text(),
    guardianPhone: text(),
    guardianRelationship: text(),
  },
  (t) => [
    index("customer_consents_customer_idx").on(t.customerId, t.purpose, t.recordedAt),
    index("customer_consents_recorded_by_idx").on(t.recordedBy),
    check(
      "customer_consents_guardian_ck",
      sql`(${t.guardianName} is null) = (${t.guardianPhone} is null) and (${t.guardianName} is null) = (${t.guardianRelationship} is null)`,
    ),
  ],
);

/**
 * CUS-08 (D-197): append-only (trigger) log of SMS sent to the shop's number, as the gateway
 * reported them, and what each keyword did.
 */
export const inboundSms = pgTable(
  "inbound_sms",
  {
    id: id(),
    providerRef: text().notNull(),
    phone: text().notNull(),
    body: text().notNull(),
    outcome: text().notNull(),
    customerId: uuid().references(() => customers.id, restrict),
    receivedAt: createdAt(),
  },
  (t) => [
    uniqueIndex("inbound_sms_provider_ref_uq").on(t.providerRef),
    index("inbound_sms_customer_id_idx").on(t.customerId),
  ],
);

/** Push tokens of the apps (Firebase Cloud Messaging), per signed-in user. */
export const pushDevices = pgTable(
  "push_devices",
  {
    id: id(),
    userId: uuid()
      .notNull()
      .references(() => users.id, restrict),
    token: text().notNull(),
    platform: pushPlatform().notNull(),
    app: text().notNull(),
    createdAt: createdAt(),
    lastSeenAt: timestamptz().notNull().defaultNow(),
    /** Set when the user signs the device out or FCM says the token is gone. */
    revokedAt: timestamptz(),
  },
  (t) => [
    uniqueIndex("push_devices_token_uq").on(t.token),
    index("push_devices_user_idx").on(t.userId),
    check("push_devices_app_ck", sql`${t.app} in ('customer', 'staff')`),
  ],
);

/** The Meta-approved WhatsApp template each of our templates is sent with. */
export const whatsappTemplates = pgTable(
  "whatsapp_templates",
  {
    key: smsTemplateKey().primaryKey(),
    name: text().notNull(),
    language: text().notNull(),
    isActive: boolean().notNull().default(true),
    updatedAt: updatedAt(),
    updatedBy: uuid().references(() => users.id, restrict),
  },
  (t) => [index("whatsapp_templates_updated_by_idx").on(t.updatedBy)],
);

export const doNotCallSource = pgEnum("do_not_call_source", DO_NOT_CALL_SOURCES);

/**
 * NTF-06 (D-212): numbers that get no promotional SMS or WhatsApp message. An entry is never
 * deleted: taking a number off sets `removed_at` (with who and why), so the history stays.
 */
export const doNotCallNumbers = pgTable(
  "do_not_call_numbers",
  {
    id: id(),
    /** Normalised `01XXXXXXXXX`. */
    phone: text().notNull(),
    source: doNotCallSource().notNull(),
    reason: text(),
    addedBy: uuid().references(() => users.id, restrict),
    addedAt: createdAt(),
    removedAt: timestamptz(),
    removedBy: uuid().references(() => users.id, restrict),
    removeReason: text(),
  },
  (t) => [
    uniqueIndex("do_not_call_numbers_active_uq")
      .on(t.phone)
      .where(sql`${t.removedAt} is null`),
    index("do_not_call_numbers_added_by_idx").on(t.addedBy),
    index("do_not_call_numbers_removed_by_idx").on(t.removedBy),
    check(
      "do_not_call_numbers_removed_ck",
      sql`(${t.removedAt} is null) = (${t.removedBy} is null) and (${t.removedAt} is null) = (${t.removeReason} is null)`,
    ),
  ],
);

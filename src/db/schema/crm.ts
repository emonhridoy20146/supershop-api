import {
  AUTOMATION_TRIGGERS,
  CAMPAIGN_MESSAGE_STATUSES,
  CAMPAIGN_SKIP_REASONS,
  CAMPAIGN_STATUSES,
  FEEDBACK_SOURCES,
  REFERRAL_STATUSES,
  TIER_CHANGE_REASONS,
  type SegmentRules,
} from "@supershop/shared";
import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  date,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { createdAt, id, paisaColumn, restrict, timestamptz, updatedAt } from "./columns";
import { customers } from "./customers";
import { messageChannel } from "./messaging";
import { branches } from "./org";
import { coupons, promotions } from "./promotions";
import { users } from "./users";

export const tierChangeReason = pgEnum("tier_change_reason", TIER_CHANGE_REASONS);

/** MKT-01 (task 7.6, D-168): membership tiers by qualifying spend. */
export const tiers = pgTable(
  "tiers",
  {
    id: id(),
    name: text().notNull(),
    rank: integer().notNull(),
    minSpendPaisa: paisaColumn().notNull(),
    earnMultiplierBp: integer().notNull().default(10_000),
    benefits: text(),
    isActive: boolean().notNull().default(true),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    createdBy: uuid().references(() => users.id, restrict),
    updatedBy: uuid().references(() => users.id, restrict),
  },
  (t) => [
    uniqueIndex("tiers_name_lower_uq").on(sql`lower(${t.name})`),
    uniqueIndex("tiers_rank_active_uq")
      .on(t.rank)
      .where(sql`${t.isActive}`),
    index("tiers_created_by_idx").on(t.createdBy),
    index("tiers_updated_by_idx").on(t.updatedBy),
    check(
      "tiers_values_ck",
      sql`${t.rank} between 1 and 20 and ${t.minSpendPaisa} >= 0 and ${t.earnMultiplierBp} between 10000 and 50000`,
    ),
  ],
);

/** A customer's current tier (one row per customer in a tier). */
export const customerTiers = pgTable(
  "customer_tiers",
  {
    customerId: uuid()
      .primaryKey()
      .references(() => customers.id, restrict),
    tierId: uuid()
      .notNull()
      .references(() => tiers.id, restrict),
    since: date({ mode: "string" }).notNull(),
    validUntil: date({ mode: "string" }).notNull(),
    qualifyingSpendPaisa: paisaColumn().notNull().default(0),
    evaluatedAt: timestamptz().notNull().defaultNow(),
  },
  (t) => [
    index("customer_tiers_tier_idx").on(t.tierId),
    check("customer_tiers_dates_ck", sql`${t.validUntil} >= ${t.since}`),
  ],
);

/** Every tier change, append-only (trigger). */
export const tierHistory = pgTable(
  "tier_history",
  {
    id: id(),
    customerId: uuid()
      .notNull()
      .references(() => customers.id, restrict),
    fromTierId: uuid().references(() => tiers.id, restrict),
    toTierId: uuid().references(() => tiers.id, restrict),
    reason: tierChangeReason().notNull(),
    spendPaisa: paisaColumn().notNull().default(0),
    note: text(),
    createdAt: createdAt(),
    createdBy: uuid().references(() => users.id, restrict),
  },
  (t) => [
    index("tier_history_customer_idx").on(t.customerId, t.createdAt),
    index("tier_history_from_tier_id_idx").on(t.fromTierId),
    index("tier_history_to_tier_id_idx").on(t.toTierId),
    index("tier_history_created_by_idx").on(t.createdBy),
    index("tier_history_created_idx").on(t.createdAt),
  ],
);

/** MKT-02 (task 7.6, D-168): customer segments from rules; members materialised. */
export const segments = pgTable(
  "segments",
  {
    id: id(),
    name: text().notNull(),
    description: text(),
    isDynamic: boolean().notNull().default(true),
    rules: jsonb().$type<SegmentRules>().notNull(),
    isActive: boolean().notNull().default(true),
    memberCount: integer().notNull().default(0),
    refreshedAt: timestamptz(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    createdBy: uuid().references(() => users.id, restrict),
    updatedBy: uuid().references(() => users.id, restrict),
  },
  (t) => [
    uniqueIndex("segments_name_lower_uq").on(sql`lower(${t.name})`),
    index("segments_created_by_idx").on(t.createdBy),
    index("segments_updated_by_idx").on(t.updatedBy),
    check("segments_member_count_ck", sql`${t.memberCount} >= 0`),
  ],
);

/** The customers of a segment as last built (dynamic) or chosen (static). */
export const segmentMembers = pgTable(
  "segment_members",
  {
    segmentId: uuid()
      .notNull()
      .references(() => segments.id, restrict),
    customerId: uuid()
      .notNull()
      .references(() => customers.id, restrict),
    addedAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.segmentId, t.customerId] }),
    index("segment_members_customer_idx").on(t.customerId),
  ],
);

export const campaignStatus = pgEnum("campaign_status", CAMPAIGN_STATUSES);
export const automationTrigger = pgEnum("automation_trigger", AUTOMATION_TRIGGERS);
export const campaignMessageStatus = pgEnum("campaign_message_status", CAMPAIGN_MESSAGE_STATUSES);
export const campaignSkipReason = pgEnum("campaign_skip_reason", CAMPAIGN_SKIP_REASONS);
export const referralStatus = pgEnum("referral_status", REFERRAL_STATUSES);
export const feedbackSource = pgEnum("feedback_source", FEEDBACK_SOURCES);

/** MKT-03 (task 7.6, D-168): one-off campaigns to a segment. */
export const campaigns = pgTable(
  "campaigns",
  {
    id: id(),
    name: text().notNull(),
    segmentId: uuid()
      .notNull()
      .references(() => segments.id, restrict),
    channel: messageChannel().notNull(),
    fallbackToSms: boolean().notNull().default(false),
    subject: text(),
    body: text().notNull(),
    promotionId: uuid().references(() => promotions.id, restrict),
    couponValidDays: integer().notNull().default(14),
    scheduledAt: timestamptz(),
    throttlePerMinute: integer(),
    status: campaignStatus().notNull().default("draft"),
    launchedAt: timestamptz(),
    launchedBy: uuid().references(() => users.id, restrict),
    completedAt: timestamptz(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    createdBy: uuid().references(() => users.id, restrict),
    updatedBy: uuid().references(() => users.id, restrict),
  },
  (t) => [
    index("campaigns_status_idx").on(t.status, t.scheduledAt),
    index("campaigns_segment_id_idx").on(t.segmentId),
    index("campaigns_promotion_id_idx").on(t.promotionId),
    index("campaigns_launched_by_idx").on(t.launchedBy),
    index("campaigns_created_by_idx").on(t.createdBy),
    index("campaigns_updated_by_idx").on(t.updatedBy),
    check(
      "campaigns_values_ck",
      sql`${t.couponValidDays} between 1 and 365 and (${t.throttlePerMinute} is null or ${t.throttlePerMinute} between 1 and 1000)`,
    ),
  ],
);

/** MKT-04: automations started by customer events. */
export const automations = pgTable(
  "automations",
  {
    id: id(),
    name: text().notNull(),
    trigger: automationTrigger().notNull(),
    delay: integer().notNull().default(1),
    segmentId: uuid().references(() => segments.id, restrict),
    channel: messageChannel().notNull(),
    fallbackToSms: boolean().notNull().default(false),
    subject: text(),
    body: text().notNull(),
    promotionId: uuid().references(() => promotions.id, restrict),
    couponValidDays: integer().notNull().default(14),
    isActive: boolean().notNull().default(false),
    lastRunAt: timestamptz(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    createdBy: uuid().references(() => users.id, restrict),
    updatedBy: uuid().references(() => users.id, restrict),
  },
  (t) => [
    index("automations_trigger_idx")
      .on(t.trigger)
      .where(sql`${t.isActive}`),
    index("automations_segment_id_idx").on(t.segmentId),
    index("automations_promotion_id_idx").on(t.promotionId),
    index("automations_created_by_idx").on(t.createdBy),
    index("automations_updated_by_idx").on(t.updatedBy),
    check(
      "automations_values_ck",
      sql`${t.delay} between 1 and 365 and ${t.couponValidDays} between 1 and 365`,
    ),
  ],
);

/**
 * One row per recipient of a campaign or an automation run. `dedupe_key` stops an automation
 * messaging a customer twice for one event (the sale, the birthday year, the cart…).
 */
export const campaignMessages = pgTable(
  "campaign_messages",
  {
    id: id(),
    campaignId: uuid().references(() => campaigns.id, restrict),
    automationId: uuid().references(() => automations.id, restrict),
    dedupeKey: text(),
    customerId: uuid()
      .notNull()
      .references(() => customers.id, restrict),
    status: campaignMessageStatus().notNull().default("queued"),
    skipReason: campaignSkipReason(),
    /** Placeholder values fixed when the row is made (name, tier, points, sale…). */
    context: jsonb().$type<Record<string, string>>().notNull().default({}),
    channel: messageChannel(),
    couponId: uuid().references(() => coupons.id, restrict),
    feedbackRequestId: uuid(),
    /** The message in `sms_messages` / `channel_messages`. */
    messageId: uuid(),
    costPaisa: paisaColumn().notNull().default(0),
    error: text(),
    createdAt: createdAt(),
    /** Set by the dispatcher run that is sending it. */
    claimedAt: timestamptz(),
    /**
     * NTF-06 (D-212): not sent before this (the customer already had a promotional message that
     * day, so it waits for the next day's window).
     */
    notBefore: timestamptz(),
    sentAt: timestamptz(),
  },
  (t) => [
    index("campaign_messages_campaign_idx").on(t.campaignId, t.status),
    index("campaign_messages_automation_idx").on(t.automationId, t.createdAt),
    index("campaign_messages_queued_idx")
      .on(t.createdAt)
      .where(sql`${t.status} = 'queued'`),
    index("campaign_messages_customer_idx").on(t.customerId, t.createdAt),
    index("campaign_messages_coupon_id_idx").on(t.couponId),
    uniqueIndex("campaign_messages_campaign_customer_uq")
      .on(t.campaignId, t.customerId)
      .where(sql`${t.campaignId} is not null`),
    uniqueIndex("campaign_messages_automation_dedupe_uq")
      .on(t.automationId, t.customerId, t.dedupeKey)
      .where(sql`${t.automationId} is not null`),
    check(
      "campaign_messages_source_ck",
      sql`(${t.campaignId} is null) <> (${t.automationId} is null)`,
    ),
    check(
      "campaign_messages_skip_ck",
      sql`(${t.status} = 'skipped') = (${t.skipReason} is not null)`,
    ),
    check("campaign_messages_cost_ck", sql`${t.costPaisa} >= 0`),
  ],
);

/** MKT-10: a personal feedback link (the token itself is never stored). */
export const feedbackRequests = pgTable(
  "feedback_requests",
  {
    id: id(),
    tokenHash: text().notNull().unique("feedback_requests_token_hash_uq"),
    customerId: uuid().references(() => customers.id, restrict),
    /** The sale's branch, else the customer's home branch; null: business-wide. */
    branchId: uuid().references(() => branches.id, restrict),
    saleId: uuid(),
    reference: text(),
    expiresAt: timestamptz().notNull(),
    answeredAt: timestamptz(),
    createdAt: createdAt(),
  },
  (t) => [
    index("feedback_requests_customer_id_idx").on(t.customerId),
    index("feedback_requests_branch_idx").on(t.branchId, t.createdAt),
  ],
);

/** MKT-10: feedback answers. Kept as given (append-only trigger). */
export const feedback = pgTable(
  "feedback",
  {
    id: id(),
    branchId: uuid().references(() => branches.id, restrict),
    customerId: uuid().references(() => customers.id, restrict),
    saleId: uuid(),
    saleNumber: text(),
    requestId: uuid().references(() => feedbackRequests.id, restrict),
    source: feedbackSource().notNull(),
    nps: integer(),
    rating: integer(),
    comment: text(),
    recordedBy: uuid().references(() => users.id, restrict),
    createdAt: createdAt(),
  },
  (t) => [
    index("feedback_branch_idx").on(t.branchId, t.createdAt),
    index("feedback_customer_id_idx").on(t.customerId),
    index("feedback_recorded_by_idx").on(t.recordedBy),
    uniqueIndex("feedback_request_uq")
      .on(t.requestId)
      .where(sql`${t.requestId} is not null`),
    check(
      "feedback_values_ck",
      sql`(${t.nps} is null or ${t.nps} between 0 and 10) and (${t.rating} is null or ${t.rating} between 1 and 5) and num_nulls(${t.nps}, ${t.rating}, ${t.comment}) < 3`,
    ),
  ],
);

/** MKT-07: who brought whom; one referral per new customer. */
export const referrals = pgTable(
  "referrals",
  {
    id: id(),
    referrerId: uuid()
      .notNull()
      .references(() => customers.id, restrict),
    refereeId: uuid()
      .notNull()
      .references(() => customers.id, restrict),
    status: referralStatus().notNull().default("pending"),
    qualifyBy: date({ mode: "string" }).notNull(),
    qualifyingSaleId: uuid(),
    qualifyingSaleNumber: text(),
    referrerPoints: integer().notNull().default(0),
    refereePoints: integer().notNull().default(0),
    cancelReason: text(),
    createdAt: createdAt(),
    createdBy: uuid().references(() => users.id, restrict),
    rewardedAt: timestamptz(),
    cancelledAt: timestamptz(),
    cancelledBy: uuid().references(() => users.id, restrict),
  },
  (t) => [
    uniqueIndex("referrals_referee_uq").on(t.refereeId),
    index("referrals_referrer_idx").on(t.referrerId, t.createdAt),
    index("referrals_status_idx")
      .on(t.status)
      .where(sql`${t.status} = 'pending'`),
    index("referrals_created_by_idx").on(t.createdBy),
    index("referrals_cancelled_by_idx").on(t.cancelledBy),
    check("referrals_not_self_ck", sql`${t.referrerId} <> ${t.refereeId}`),
    check("referrals_points_ck", sql`${t.referrerPoints} >= 0 and ${t.refereePoints} >= 0`),
  ],
);

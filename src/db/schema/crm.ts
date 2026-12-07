import { TIER_CHANGE_REASONS, type SegmentRules } from "@supershop/shared";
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

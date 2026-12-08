import {
  PROMOTION_FUNDER_KINDS,
  PROMOTION_FUNDING_SOURCES,
  PROMOTION_TARGET_TYPES,
  PROMOTION_TYPES,
  PURCHASE_LIMIT_PERIODS,
  type PromotionConfig,
  type PromotionSchedule,
  type PromotionTender,
  type SaleChannel,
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
  text,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { variants } from "./catalog";
import {
  createdAt,
  id,
  milliColumn,
  paisaColumn,
  restrict,
  syncVersion,
  timestamptz,
  updatedAt,
} from "./columns";
import { customers } from "./customers";
import { branches } from "./org";
import { users } from "./users";

export const promotionType = pgEnum("promotion_type", PROMOTION_TYPES);
export const promotionTargetType = pgEnum("promotion_target_type", PROMOTION_TARGET_TYPES);
export const promotionFundingSource = pgEnum("promotion_funding_source", PROMOTION_FUNDING_SOURCES);
export const promotionFunderKind = pgEnum("promotion_funder_kind", PROMOTION_FUNDER_KINDS);
export const purchaseLimitPeriod = pgEnum("purchase_limit_period", PURCHASE_LIMIT_PERIODS);

/**
 * Promotions (PRC-03…05, 07, 13…19). `config` holds the type-specific settings exactly as
 * `promotionConfigSchema` parses them (its `type` equals the column); the engine reads them through
 * the POS data endpoint and the sale verification.
 */
export const promotions = pgTable(
  "promotions",
  {
    id: id(),
    name: text().notNull(),
    description: text(),
    type: promotionType().notNull(),
    config: jsonb().$type<PromotionConfig>().notNull(),
    startsAt: timestamptz().notNull(),
    endsAt: timestamptz(),
    schedule: jsonb().$type<PromotionSchedule>(),
    priority: integer().notNull().default(0),
    /** Empty = every channel. */
    channels: jsonb().$type<SaleChannel[]>().notNull().default([]),
    appliesToAll: boolean().notNull().default(false),
    memberOnly: boolean().notNull().default(false),
    customerGroupIds: jsonb().$type<string[]>().notNull().default([]),
    tierIds: jsonb().$type<string[]>().notNull().default([]),
    couponOnly: boolean().notNull().default(false),
    tender: jsonb().$type<PromotionTender>(),
    maxDiscountPerBillPaisa: paisaColumn(),
    campaignBudgetPaisa: paisaColumn(),
    perCustomerBudgetPaisa: paisaColumn(),
    maxUses: integer(),
    maxUsesPerCustomer: integer(),
    fundingSource: promotionFundingSource().notNull().default("shop"),
    /** The supplier, brand owner, bank or MFS provider funding it (no FK: several kinds). */
    funderId: uuid(),
    funderShareBp: integer().notNull().default(0),
    /** PRC-15 (D-191): most the funder pays over the campaign / for one customer. */
    funderCampaignCapPaisa: paisaColumn(),
    funderPerCustomerCapPaisa: paisaColumn(),
    isActive: boolean().notNull().default(true),
    endReason: text(),
    syncVersion: syncVersion(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    createdBy: uuid().references(() => users.id, restrict),
    updatedBy: uuid().references(() => users.id, restrict),
  },
  (t) => [
    index("promotions_window_idx").on(t.startsAt, t.endsAt),
    index("promotions_created_by_idx").on(t.createdBy),
    index("promotions_updated_by_idx").on(t.updatedBy),
    check("promotions_config_type_ck", sql`${t.config} ->> 'type' = ${t.type}::text`),
    check("promotions_window_ck", sql`${t.endsAt} is null or ${t.endsAt} > ${t.startsAt}`),
    check("promotions_priority_ck", sql`${t.priority} between 0 and 1000`),
    check(
      "promotions_limits_ck",
      sql`${t.maxDiscountPerBillPaisa} > 0 and ${t.campaignBudgetPaisa} > 0 and ${t.perCustomerBudgetPaisa} > 0 and ${t.maxUses} > 0 and ${t.maxUsesPerCustomer} > 0`,
    ),
    check("promotions_funder_share_ck", sql`${t.funderShareBp} between 0 and 10000`),
    check(
      "promotions_funder_caps_ck",
      sql`(${t.funderCampaignCapPaisa} is null or ${t.funderCampaignCapPaisa} > 0) and (${t.funderPerCustomerCapPaisa} is null or ${t.funderPerCustomerCapPaisa} > 0)`,
    ),
  ],
);

/** Branch scope (PRC-03): no rows = every branch. */
export const promotionBranches = pgTable(
  "promotion_branches",
  {
    id: id(),
    promotionId: uuid()
      .notNull()
      .references(() => promotions.id, restrict),
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    createdAt: createdAt(),
  },
  (t) => [
    unique("promotion_branches_uq").on(t.promotionId, t.branchId),
    index("promotion_branches_branch_id_idx").on(t.branchId),
  ],
);

/** What a promotion applies to, and (PRC-17) what it never touches. */
export const promotionTargets = pgTable(
  "promotion_targets",
  {
    id: id(),
    promotionId: uuid()
      .notNull()
      .references(() => promotions.id, restrict),
    targetType: promotionTargetType().notNull(),
    /** A variant, product, category or brand (no FK: several kinds). */
    targetId: uuid().notNull(),
    isExclusion: boolean().notNull().default(false),
    createdAt: createdAt(),
  },
  (t) => [
    unique("promotion_targets_uq").on(t.promotionId, t.targetType, t.targetId, t.isExclusion),
    index("promotion_targets_target_idx").on(t.targetType, t.targetId),
  ],
);

/** Coupons (PRC-07): matched by code in upper case. */
export const coupons = pgTable(
  "coupons",
  {
    id: id(),
    code: text().notNull().unique("coupons_code_uq"),
    promotionId: uuid()
      .notNull()
      .references(() => promotions.id, restrict),
    maxUses: integer(),
    maxUsesPerCustomer: integer(),
    minBillPaisa: paisaColumn().notNull().default(0),
    validFrom: timestamptz(),
    validTo: timestamptz(),
    /** A coupon issued to one customer (MKT-08). */
    customerId: uuid().references(() => customers.id, restrict),
    /** MKT-08: the personal-coupon batch (segment, campaign) that issued it. */
    batchId: uuid(),
    usedCount: integer().notNull().default(0),
    isActive: boolean().notNull().default(true),
    syncVersion: syncVersion(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    createdBy: uuid().references(() => users.id, restrict),
    updatedBy: uuid().references(() => users.id, restrict),
  },
  (t) => [
    index("coupons_promotion_id_idx").on(t.promotionId),
    index("coupons_customer_id_idx").on(t.customerId),
    uniqueIndex("coupons_batch_customer_uq")
      .on(t.batchId, t.customerId)
      .where(sql`${t.batchId} is not null`),
    index("coupons_created_by_idx").on(t.createdBy),
    index("coupons_updated_by_idx").on(t.updatedBy),
    check("coupons_code_ck", sql`${t.code} ~ '^[A-Z0-9][A-Z0-9-]{2,29}$'`),
    check(
      "coupons_limits_ck",
      sql`${t.maxUses} > 0 and ${t.maxUsesPerCustomer} > 0 and ${t.minBillPaisa} >= 0 and ${t.usedCount} >= 0`,
    ),
    check(
      "coupons_window_ck",
      sql`${t.validFrom} is null or ${t.validTo} is null or ${t.validTo} > ${t.validFrom}`,
    ),
  ],
);

/** Quantity price breaks (PRC-08): at least `min_qty_milli` on the bill → `price_paisa` a unit. */
export const priceTiers = pgTable(
  "price_tiers",
  {
    id: id(),
    variantId: uuid()
      .notNull()
      .references(() => variants.id, restrict),
    minQtyMilli: milliColumn().notNull(),
    pricePaisa: paisaColumn().notNull(),
    /** Synced rows are never deleted (docs/08 §4): a removed row is made inactive. */
    isActive: boolean().notNull().default(true),
    syncVersion: syncVersion(),
    createdAt: createdAt(),
    createdBy: uuid().references(() => users.id, restrict),
    updatedAt: updatedAt(),
    updatedBy: uuid().references(() => users.id, restrict),
  },
  (t) => [
    unique("price_tiers_variant_qty_uq").on(t.variantId, t.minQtyMilli),
    index("price_tiers_created_by_idx").on(t.createdBy),
    index("price_tiers_updated_by_idx").on(t.updatedBy),
    check("price_tiers_values_ck", sql`${t.minQtyMilli} > 0 and ${t.pricePaisa} > 0`),
  ],
);

/** Government-fixed maximum prices (PRC-10): the one in force on a date is the latest from it. */
export const governmentPrices = pgTable(
  "government_prices",
  {
    id: id(),
    variantId: uuid()
      .notNull()
      .references(() => variants.id, restrict),
    maxPricePaisa: paisaColumn().notNull(),
    effectiveFrom: date({ mode: "string" }).notNull(),
    reference: text().notNull(),
    /** Synced rows are never deleted (docs/08 §4): a removed row is made inactive. */
    isActive: boolean().notNull().default(true),
    syncVersion: syncVersion(),
    createdAt: createdAt(),
    createdBy: uuid().references(() => users.id, restrict),
    updatedAt: updatedAt(),
    updatedBy: uuid().references(() => users.id, restrict),
  },
  (t) => [
    unique("government_prices_variant_date_uq").on(t.variantId, t.effectiveFrom),
    index("government_prices_created_by_idx").on(t.createdBy),
    index("government_prices_updated_by_idx").on(t.updatedBy),
    check("government_prices_price_ck", sql`${t.maxPricePaisa} > 0`),
  ],
);

/** Purchase limits during shortages (PRC-20), company-wide or for one branch. */
export const purchaseLimits = pgTable(
  "purchase_limits",
  {
    id: id(),
    variantId: uuid()
      .notNull()
      .references(() => variants.id, restrict),
    branchId: uuid().references(() => branches.id, restrict),
    limitMilli: milliColumn().notNull(),
    period: purchaseLimitPeriod().notNull(),
    reason: text(),
    isActive: boolean().notNull().default(true),
    syncVersion: syncVersion(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    updatedBy: uuid().references(() => users.id, restrict),
  },
  (t) => [
    uniqueIndex("purchase_limits_variant_branch_uq").on(
      t.variantId,
      sql`coalesce(${t.branchId}, '00000000-0000-0000-0000-000000000000'::uuid)`,
    ),
    index("purchase_limits_branch_id_idx").on(t.branchId),
    index("purchase_limits_updated_by_idx").on(t.updatedBy),
    check("purchase_limits_limit_ck", sql`${t.limitMilli} > 0`),
  ],
);

/** CAT-09: a bundle SKU is sold as one line; its components leave stock. */
export const bundleComponents = pgTable(
  "bundle_components",
  {
    id: id(),
    bundleVariantId: uuid()
      .notNull()
      .references(() => variants.id, restrict),
    componentVariantId: uuid()
      .notNull()
      .references(() => variants.id, restrict),
    /** Component units in one bundle unit (milli-units of the component). */
    qtyMilli: milliColumn().notNull(),
    /** Synced rows are never deleted (docs/08 §4): a removed row is made inactive. */
    isActive: boolean().notNull().default(true),
    syncVersion: syncVersion(),
    createdAt: createdAt(),
    createdBy: uuid().references(() => users.id, restrict),
    updatedAt: updatedAt(),
    updatedBy: uuid().references(() => users.id, restrict),
  },
  (t) => [
    unique("bundle_components_uq").on(t.bundleVariantId, t.componentVariantId),
    index("bundle_components_component_idx").on(t.componentVariantId),
    index("bundle_components_created_by_idx").on(t.createdBy),
    index("bundle_components_updated_by_idx").on(t.updatedBy),
    check("bundle_components_qty_ck", sql`${t.qtyMilli} > 0`),
    check("bundle_components_self_ck", sql`${t.bundleVariantId} <> ${t.componentVariantId}`),
  ],
);

/** PRC-15 / PRC-16 (D-191): banks and MFS providers that fund promotions. */
export const promotionFunders = pgTable(
  "promotion_funders",
  {
    id: id(),
    code: text().notNull().unique("promotion_funders_code_uq"),
    name: text().notNull(),
    kind: promotionFunderKind().notNull(),
    contactName: text(),
    phone: text(),
    claimEmail: text(),
    cardBinPrefixes: text()
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    acceptsRewardPoints: boolean().notNull().default(false),
    isActive: boolean().notNull().default(true),
    createdBy: uuid()
      .notNull()
      .references(() => users.id, restrict),
    updatedBy: uuid()
      .notNull()
      .references(() => users.id, restrict),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("promotion_funders_created_by_idx").on(t.createdBy),
    index("promotion_funders_updated_by_idx").on(t.updatedBy),
    check(
      "promotion_funders_bank_only_ck",
      sql`${t.kind} = 'bank' or (cardinality(${t.cardBinPrefixes}) = 0 and not ${t.acceptsRewardPoints})`,
    ),
  ],
);

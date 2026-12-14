import { POINTS_ENTRY_TYPES, STORE_CREDIT_ENTRY_TYPES } from "@supershop/shared";
import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  date,
  index,
  integer,
  numeric,
  pgEnum,
  pgSequence,
  pgTable,
  text,
  uniqueIndex,
  uuid,
  type AnyPgColumn,
} from "drizzle-orm/pg-core";
import {
  createdAt,
  id,
  paisaColumn,
  restrict,
  syncVersion,
  timestamptz,
  updatedAt,
} from "./columns";
import { branches } from "./org";
import { users } from "./users";

export const pointsEntryType = pgEnum("points_entry_type", POINTS_ENTRY_TYPES);

/** Customer codes `C000001` … (CUS-01): company-wide, never reused; gaps are harmless. */
export const customerCodeSeq = pgSequence("customer_code_seq", { startWith: 1, increment: 1 });

/** CUS-04: groups (regular, wholesale, staff …) with an optional member discount. */
export const customerGroups = pgTable(
  "customer_groups",
  {
    id: id(),
    name: text().notNull(),
    /** Member discount competing with promotions (docs/07 §4, pricing decisions). */
    discountBp: integer(),
    isActive: boolean().notNull().default(true),
    syncVersion: syncVersion(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    createdBy: uuid().references(() => users.id, restrict),
    updatedBy: uuid().references(() => users.id, restrict),
  },
  (t) => [
    uniqueIndex("customer_groups_name_lower_uq").on(sql`lower(${t.name})`),
    index("customer_groups_created_by_idx").on(t.createdBy),
    index("customer_groups_updated_by_idx").on(t.updatedBy),
    check("customer_groups_discount_ck", sql`${t.discountBp} between 1 and 10000`),
  ],
);

/** CUS-01: the customer master. A phone number belongs to one customer. */
export const customers = pgTable(
  "customers",
  {
    id: id(),
    code: text().notNull().unique("customers_code_uq"),
    /**
     * How the customer is shown everywhere. For a customer who gave only a mobile number
     * (`nameGiven` false, D-276) it is the masked number, `0171****678` (`customerLabel`).
     */
    name: text().notNull(),
    /** D-276: false while the customer is known only by a mobile number. */
    nameGiven: boolean().notNull().default(true),
    /**
     * The plain mobile number from before CUS-12 (D-244); the migrator seals it into `phone_enc`
     * and empties it. A later release drops the column.
     */
    legacyPhone: text("phone"),
    /** CUS-12 (D-244): the normalised `01XXXXXXXXX`, sealed (AES-256-GCM). */
    phoneEnc: text(),
    /** Blind index of the whole number: sign-in, lookups, one customer per number. */
    phoneHash: text(),
    /** Blind index of the number's last four digits: search by the end of a number. */
    phoneTail: text(),
    email: text(),
    groupId: uuid().references(() => customerGroups.id, restrict),
    marketingConsent: boolean().notNull().default(false),
    notes: text(),
    /** The branch where the customer was registered (reports; customers are company-wide). */
    homeBranchId: uuid().references(() => branches.id, restrict),
    /** MKT-04 birthday automation. */
    birthDate: date({ mode: "string" }),
    /** MKT-07: the customer's referral code, made the first time it is asked for. */
    referralCode: text(),
    isActive: boolean().notNull().default(true),
    syncVersion: syncVersion(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    createdBy: uuid().references(() => users.id, restrict),
    updatedBy: uuid().references(() => users.id, restrict),
    /** CUS-06: merged into this customer; the row stays (its documents keep pointing at it). */
    mergedIntoId: uuid().references((): AnyPgColumn => customers.id, restrict),
    mergedAt: timestamptz(),
    mergedBy: uuid().references(() => users.id, restrict),
    /** CUS-10 (D-243): personal data erased; documents keep pointing at the row. */
    anonymisedAt: timestamptz(),
  },
  (t) => [
    index("customers_merged_into_id_idx").on(t.mergedIntoId),
    index("customers_merged_by_idx").on(t.mergedBy),
    check(
      "customers_merge_ck",
      sql`num_nulls(${t.mergedIntoId}, ${t.mergedAt}) in (0, 2) and (${t.mergedIntoId} is null or not ${t.isActive})`,
    ),
    uniqueIndex("customers_phone_uq")
      .on(t.legacyPhone)
      .where(sql`${t.legacyPhone} is not null`),
    uniqueIndex("customers_phone_hash_uq")
      .on(t.phoneHash)
      .where(sql`${t.phoneHash} is not null`),
    index("customers_phone_tail_idx")
      .on(t.phoneTail)
      .where(sql`${t.phoneTail} is not null`),
    check(
      "customers_phone_sealed_ck",
      sql`num_nulls(${t.phoneEnc}, ${t.phoneHash}, ${t.phoneTail}) in (0, 3) and (${t.legacyPhone} is null or ${t.phoneEnc} is null)`,
    ),
    // A customer without a name is found by their number, so they must have one.
    check("customers_named_ck", sql`${t.nameGiven} or ${t.phoneHash} is not null`),
    index("customers_name_trgm_idx").using("gin", sql`${t.name} gin_trgm_ops`),
    index("customers_group_id_idx").on(t.groupId),
    index("customers_home_branch_id_idx").on(t.homeBranchId),
    index("customers_created_by_idx").on(t.createdBy),
    index("customers_updated_by_idx").on(t.updatedBy),
    check("customers_phone_ck", sql`${t.legacyPhone} ~ '^01[3-9][0-9]{8}$'`),
    check("customers_code_ck", sql`${t.code} ~ '^[A-Z0-9][A-Z0-9-]{1,19}$'`),
  ],
);

export const customerAddresses = pgTable(
  "customer_addresses",
  {
    id: id(),
    customerId: uuid()
      .notNull()
      .references(() => customers.id, restrict),
    label: text().notNull(),
    /** Plain address parts from before CUS-12 (D-244); the migrator seals and empties them. */
    legacyLine: text("line"),
    legacyArea: text("area"),
    /** Delivery zone (phase 5); the FK arrives with `delivery_zones`. */
    deliveryZoneId: uuid(),
    legacyLat: numeric("lat", { precision: 9, scale: 6 }),
    legacyLng: numeric("lng", { precision: 9, scale: 6 }),
    /** CUS-12 (D-244): the address line, area and map position (`lat,lng`), sealed. */
    lineEnc: text(),
    areaEnc: text(),
    /** Blind index of the trimmed, lower-cased area: customer segments by area (MKT). */
    areaHash: text(),
    locationEnc: text(),
    /** APP-03 (D-260): the rest of a delivery address, as the app saves it. */
    upazila: text(),
    district: text(),
    division: text(),
    postcode: text(),
    /** A landmark near the door, sealed like the line. */
    landmarkEnc: text(),
    isDefault: boolean().notNull().default(false),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("customer_addresses_customer_id_idx").on(t.customerId),
    check(
      "customer_addresses_sealed_ck",
      sql`num_nonnulls(${t.legacyLine}, ${t.lineEnc}) = 1 and (${t.legacyArea} is null or ${t.areaEnc} is null) and (${t.areaEnc} is null) = (${t.areaHash} is null) and (${t.legacyLat} is null or ${t.locationEnc} is null)`,
    ),
    uniqueIndex("customer_addresses_default_uq")
      .on(t.customerId)
      .where(sql`${t.isDefault}`),
  ],
);

/**
 * Loyalty points (CUS-03), append-only. Earned entries are the lots that expire first-in
 * first-out (`earned_on` + expiry months); `balance_after` is the customer's balance after the row.
 */
export const pointsLedger = pgTable(
  "points_ledger",
  {
    id: id(),
    customerId: uuid()
      .notNull()
      .references(() => customers.id, restrict),
    branchId: uuid().references(() => branches.id, restrict),
    type: pointsEntryType().notNull(),
    points: integer().notNull(),
    balanceAfter: integer().notNull(),
    businessDate: date({ mode: "string" }).notNull(),
    /** Earn rows: the last day the lot can be used. */
    expiresOn: date({ mode: "string" }),
    refType: text(),
    refId: uuid(),
    note: text(),
    createdAt: createdAt(),
    createdBy: uuid().references(() => users.id, restrict),
  },
  (t) => [
    index("points_ledger_customer_idx").on(t.customerId, t.createdAt),
    index("points_ledger_ref_idx").on(t.refType, t.refId),
    index("points_ledger_branch_id_idx").on(t.branchId),
    index("points_ledger_created_by_idx").on(t.createdBy),
    index("points_ledger_expiry_idx")
      .on(t.expiresOn)
      .where(sql`${t.type} = 'earn'`),
    check("points_ledger_points_ck", sql`${t.points} <> 0 and ${t.balanceAfter} >= 0`),
  ],
);

/** Cached points balance; updated with every ledger row under a row lock. */
export const customerPoints = pgTable(
  "customer_points",
  {
    customerId: uuid()
      .primaryKey()
      .references(() => customers.id, restrict),
    balance: integer().notNull().default(0),
    syncVersion: syncVersion(),
    updatedAt: updatedAt(),
  },
  (t) => [check("customer_points_balance_ck", sql`${t.balance} >= 0`)],
);

export const storeCreditEntryType = pgEnum("store_credit_entry_type", STORE_CREDIT_ENTRY_TYPES);

/** Store credit balance (POS-09), cached; changed only with a ledger row under a row lock. */
export const customerStoreCredit = pgTable(
  "customer_store_credit",
  {
    customerId: uuid()
      .primaryKey()
      .references(() => customers.id, restrict),
    balancePaisa: paisaColumn().notNull().default(0),
    syncVersion: syncVersion(),
    updatedAt: updatedAt(),
  },
  (t) => [check("customer_store_credit_balance_ck", sql`${t.balancePaisa} >= 0`)],
);

/** Store credit ledger, append-only: refunds kept, spent on sales, given back, adjusted. */
export const storeCreditLedger = pgTable(
  "store_credit_ledger",
  {
    id: id(),
    customerId: uuid()
      .notNull()
      .references(() => customers.id, restrict),
    branchId: uuid().references(() => branches.id, restrict),
    type: storeCreditEntryType().notNull(),
    amountPaisa: paisaColumn().notNull(),
    balanceAfterPaisa: paisaColumn().notNull(),
    businessDate: date({ mode: "string" }).notNull(),
    refType: text(),
    refId: uuid(),
    note: text(),
    createdAt: createdAt(),
    createdBy: uuid().references(() => users.id, restrict),
  },
  (t) => [
    index("store_credit_ledger_customer_idx").on(t.customerId, t.createdAt),
    index("store_credit_ledger_ref_idx").on(t.refType, t.refId),
    index("store_credit_ledger_branch_id_idx").on(t.branchId),
    index("store_credit_ledger_created_by_idx").on(t.createdBy),
    check(
      "store_credit_ledger_amounts_ck",
      sql`${t.amountPaisa} <> 0 and ${t.balanceAfterPaisa} >= 0`,
    ),
  ],
);

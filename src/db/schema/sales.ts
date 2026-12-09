import {
  CHANGE_CREDIT_TARGETS,
  OVERRIDE_TYPES,
  POS_EVENT_TYPES,
  REFUND_CHANNEL_VALUES,
  SALE_CHANNELS,
  SALE_CHARGE_TYPES,
  SALE_DISCOUNT_KINDS,
  SALE_ORIGINS,
  SALE_PRICE_SOURCES,
  SALE_STATUSES,
} from "@supershop/shared";
import type { heldCartSchema } from "@supershop/shared";
import { sql } from "drizzle-orm";
import type { z } from "zod";
import {
  bigint,
  boolean,
  check,
  date,
  foreignKey,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  unique,
  uuid,
} from "drizzle-orm/pg-core";
import { variants } from "./catalog";
import {
  createdAt,
  id,
  milliColumn,
  paisaColumn,
  restrict,
  timestamptz,
  updatedAt,
} from "./columns";
import { customers } from "./customers";
import { locations, stockBatches } from "./inventory";
import { branches, terminals } from "./org";
import { coupons, promotions } from "./promotions";
import { paymentMethod, shifts } from "./tills";
import { users } from "./users";

export const saleStatus = pgEnum("sale_status", SALE_STATUSES);
export const saleOrigin = pgEnum("sale_origin", SALE_ORIGINS);
export const saleChannel = pgEnum("sale_channel", SALE_CHANNELS);
export const changeCreditTarget = pgEnum("change_credit_target", CHANGE_CREDIT_TARGETS);
export const salePriceSource = pgEnum("sale_price_source", SALE_PRICE_SOURCES);
export const saleDiscountKind = pgEnum("sale_discount_kind", SALE_DISCOUNT_KINDS);
export const saleChargeType = pgEnum("sale_charge_type", SALE_CHARGE_TYPES);
export const overrideType = pgEnum("override_type", OVERRIDE_TYPES);

type HeldCart = z.output<typeof heldCartSchema>;
export const refundChannel = pgEnum("refund_channel", REFUND_CHANNEL_VALUES);

/**
 * Sales (POS-01…18), range-partitioned by month on `sold_at` (docs/03 §2a): the primary key and
 * every reference carry it. Immutable after insert except the void fields.
 */
export const sales = pgTable(
  "sales",
  {
    id: uuid().notNull(),
    soldAt: timestamptz().notNull(),
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    terminalId: uuid()
      .notNull()
      .references(() => terminals.id, restrict),
    shiftId: uuid().references(() => shifts.id, restrict),
    cashierId: uuid()
      .notNull()
      .references(() => users.id, restrict),
    customerId: uuid().references(() => customers.id, restrict),
    invoiceNo: text().notNull(),
    channel: saleChannel().notNull().default("pos"),
    origin: saleOrigin().notNull().default("online"),
    businessDate: date({ mode: "string" }).notNull(),
    subtotalPaisa: paisaColumn().notNull(),
    lineDiscountPaisa: paisaColumn().notNull(),
    billDiscountPaisa: paisaColumn().notNull(),
    discountPaisa: paisaColumn().notNull(),
    chargesPaisa: paisaColumn().notNull().default(0),
    netPaisa: paisaColumn().notNull(),
    vatPaisa: paisaColumn().notNull(),
    roundingPaisa: paisaColumn().notNull(),
    totalPaisa: paisaColumn().notNull(),
    paidPaisa: paisaColumn().notNull(),
    changePaisa: paisaColumn().notNull(),
    creditPaisa: paisaColumn().notNull().default(0),
    pointsEarned: integer().notNull().default(0),
    pointsRedeemed: integer().notNull().default(0),
    pointsRedeemedValuePaisa: paisaColumn().notNull().default(0),
    /** POS-27 (D-195): change kept for the customer; `change_paisa` is all of the change. */
    changeCreditTo: changeCreditTarget(),
    changeCreditPaisa: paisaColumn().notNull().default(0),
    changeCreditPoints: integer(),
    /** The VAT registration the receipt prints (VAT-02): the branch's BIN, else the business's. */
    vatRegistered: boolean().notNull(),
    bin: text(),
    pricingHash: text().notNull(),
    pricingEngineVersion: text().notNull(),
    status: saleStatus().notNull().default("completed"),
    voidedAt: timestamptz(),
    voidedBy: uuid().references(() => users.id, restrict),
    voidReason: text(),
    voidOverrideId: uuid(),
    /** Offline uploads that differ from the server's recompute (docs/08 §5): kept, flagged. */
    needsReview: boolean().notNull().default(false),
    reviewNotes: jsonb(),
    /** VAT-06: fiscal device (EFD/SDC) fields for a later NBR integration. */
    fiscalDeviceId: text(),
    fiscalRef: text(),
    fiscalSignedAt: timestamptz(),
    notes: text(),
    /** POS-32: the buyer on a tax invoice above the threshold (Mushak-6.3 buyer block). */
    buyerName: text(),
    buyerAddress: text(),
    buyerBin: text(),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.id, t.soldAt] }),
    check("sales_buyer_bin_ck", sql`${t.buyerBin} ~ '^[0-9]{9}([0-9]{4})?$'`),
    check(
      "sales_change_credit_ck",
      sql`(${t.changeCreditTo} is null) = (${t.changeCreditPaisa} = 0) and ${t.changeCreditPaisa} >= 0 and ${t.changeCreditPaisa} <= ${t.changePaisa} and (${t.changeCreditPoints} is not null) = (${t.changeCreditTo} = 'points')`,
    ),
    check(
      "sales_buyer_ck",
      sql`(${t.buyerName} is null) = (${t.buyerAddress} is null) and (${t.buyerBin} is null or ${t.buyerName} is not null)`,
    ),
    index("sales_branch_idx").on(t.branchId, t.businessDate),
    index("sales_terminal_idx").on(t.terminalId, t.soldAt),
    index("sales_shift_idx").on(t.shiftId),
    index("sales_cashier_idx").on(t.cashierId, t.soldAt),
    index("sales_customer_idx").on(t.customerId, t.soldAt),
    index("sales_invoice_no_idx").on(t.invoiceNo),
    index("sales_voided_by_idx").on(t.voidedBy),
    check(
      "sales_amounts_ck",
      sql`subtotal_paisa >= 0 and discount_paisa >= 0 and net_paisa >= 0 and vat_paisa >= 0 and total_paisa >= 0 and paid_paisa >= 0 and change_paisa >= 0 and credit_paisa >= 0`,
    ),
    check("sales_discount_ck", sql`discount_paisa = line_discount_paisa + bill_discount_paisa`),
    check("sales_net_ck", sql`net_paisa = subtotal_paisa - discount_paisa + charges_paisa`),
    check("sales_total_ck", sql`total_paisa = net_paisa + rounding_paisa`),
    check("sales_paid_ck", sql`paid_paisa = total_paisa + change_paisa`),
    check(
      "sales_voided_ck",
      sql`(status = 'voided') = (voided_at is not null and voided_by is not null and void_reason is not null)`,
    ),
  ],
);

/**
 * The index of every sale outside the partitions: one row per invoice number and per sale id, so
 * both stay unique across months (idempotent creates, POS-18, docs/07 §6.3).
 */
export const saleInvoices = pgTable(
  "sale_invoices",
  {
    invoiceNo: text().primaryKey(),
    saleId: uuid().notNull().unique("sale_invoices_sale_id_uq"),
    soldAt: timestamptz().notNull(),
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    terminalId: uuid()
      .notNull()
      .references(() => terminals.id, restrict),
    /** VAT-20: position in the counter's invoice chain and the hashes linking it (null before 0033). */
    chainSeq: bigint({ mode: "number" }),
    prevHash: text(),
    hash: text(),
    createdAt: createdAt(),
  },
  (t) => [
    unique("sale_invoices_chain_uq").on(t.terminalId, t.chainSeq),
    check(
      "sale_invoices_chain_ck",
      sql`(${t.chainSeq} is null) = (${t.hash} is null) and (${t.hash} is null) = (${t.prevHash} is null)`,
    ),
    foreignKey({
      name: "sale_invoices_sale_fk",
      columns: [t.saleId, t.soldAt],
      foreignColumns: [sales.id, sales.soldAt],
    })
      .onDelete("restrict")
      .onUpdate("restrict"),
    index("sale_invoices_branch_id_idx").on(t.branchId),
    index("sale_invoices_terminal_id_idx").on(t.terminalId),
  ],
);

/** Lines of a sale, partitioned like `sales`. Snapshots keep old invoices reprintable. */
export const saleItems = pgTable(
  "sale_items",
  {
    id: uuid().notNull(),
    soldAt: timestamptz().notNull(),
    saleId: uuid().notNull(),
    lineNo: integer().notNull(),
    variantId: uuid()
      .notNull()
      .references(() => variants.id, restrict),
    /** The pricing engine's line id (the cart line's id, or a derived id for a reward part). */
    lineRef: text().notNull(),
    /** The cart line a reward part or added gift line came from (CFD-10). */
    sourceLineRef: text(),
    batchId: uuid().references(() => stockBatches.id, restrict),
    locationId: uuid().references(() => locations.id, restrict),
    skuSnapshot: text().notNull(),
    nameSnapshot: text().notNull(),
    qtyMilli: milliColumn().notNull(),
    listUnitPricePaisa: paisaColumn().notNull(),
    unitPricePaisa: paisaColumn().notNull(),
    priceSource: salePriceSource().notNull(),
    mrpPaisa: paisaColumn(),
    grossPaisa: paisaColumn().notNull(),
    promotionId: uuid().references(() => promotions.id, restrict),
    discountKind: saleDiscountKind(),
    discountPaisa: paisaColumn().notNull(),
    isReward: boolean().notNull().default(false),
    lineTotalPaisa: paisaColumn().notNull(),
    billDiscountPaisa: paisaColumn().notNull(),
    netPaisa: paisaColumn().notNull(),
    vatRateBp: integer().notNull(),
    vatExempt: boolean().notNull().default(false),
    vatPaisa: paisaColumn().notNull(),
    pointsEligiblePaisa: paisaColumn().notNull(),
    /** Average cost when sold (docs/07 §7.3); gross profit reports use it. */
    unitCostPaisa: paisaColumn().notNull(),
    /** The stock went below zero on this line (docs/07 §7.5): flagged for review. */
    wentNegative: boolean().notNull().default(false),
    returnedMilli: milliColumn().notNull().default(0),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.id, t.soldAt] }),
    foreignKey({
      name: "sale_items_sale_fk",
      columns: [t.saleId, t.soldAt],
      foreignColumns: [sales.id, sales.soldAt],
    })
      .onDelete("restrict")
      .onUpdate("restrict"),
    unique("sale_items_line_uq").on(t.saleId, t.lineNo, t.soldAt),
    unique("sale_items_line_ref_uq").on(t.saleId, t.lineRef, t.soldAt),
    index("sale_items_variant_idx").on(t.variantId, t.soldAt),
    index("sale_items_batch_id_idx").on(t.batchId),
    index("sale_items_promotion_id_idx").on(t.promotionId),
    check(
      "sale_items_amounts_ck",
      sql`qty_milli > 0 and unit_price_paisa >= 0 and gross_paisa >= 0 and discount_paisa >= 0 and line_total_paisa >= 0 and bill_discount_paisa >= 0 and net_paisa >= 0 and vat_paisa >= 0 and unit_cost_paisa >= 0`,
    ),
    check("sale_items_line_total_ck", sql`line_total_paisa = gross_paisa - discount_paisa`),
    check("sale_items_net_ck", sql`net_paisa = line_total_paisa - bill_discount_paisa`),
    check("sale_items_returned_ck", sql`returned_milli between 0 and qty_milli`),
    check("sale_items_mrp_ck", sql`mrp_paisa is null or unit_price_paisa <= mrp_paisa`),
  ],
);

/** Payments of a sale (POS-05), partitioned like `sales`. */
export const salePayments = pgTable(
  "sale_payments",
  {
    id: uuid().notNull(),
    soldAt: timestamptz().notNull(),
    saleId: uuid().notNull(),
    lineNo: integer().notNull(),
    method: paymentMethod().notNull(),
    amountPaisa: paisaColumn().notNull(),
    /** MFS transaction id, card approval code, bank reference. */
    reference: text(),
    /** Card BIN prefix (tender offers, PRC-14); never the full card number. */
    cardBin: text(),
    /** POS-34: the card's last 4 digits from the terminal (with the BIN, the masked card). */
    cardLast4: text(),
    campaignCode: text(),
    /** PRC-16 (D-191): the bank paying a reward-point redemption (no FK: partitioned table). */
    funderId: uuid(),
    verifiedAt: timestamptz(),
    verifiedBy: uuid().references(() => users.id, restrict),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.id, t.soldAt] }),
    foreignKey({
      name: "sale_payments_sale_fk",
      columns: [t.saleId, t.soldAt],
      foreignColumns: [sales.id, sales.soldAt],
    })
      .onDelete("restrict")
      .onUpdate("restrict"),
    unique("sale_payments_line_uq").on(t.saleId, t.lineNo, t.soldAt),
    index("sale_payments_method_idx").on(t.method, t.soldAt),
    index("sale_payments_verified_by_idx").on(t.verifiedBy),
    check("sale_payments_amount_ck", sql`amount_paisa > 0`),
    check("sale_payments_card_bin_ck", sql`card_bin is null or card_bin ~ '^[0-9]{4,8}$'`),
    check("sale_payments_card_last4_ck", sql`card_last4 is null or card_last4 ~ '^[0-9]{4}$'`),
  ],
);

/** Non-item lines of a sale: delivery, service, packaging charges (VAT-22). */
export const saleCharges = pgTable(
  "sale_charges",
  {
    id: id(),
    saleId: uuid().notNull(),
    saleSoldAt: timestamptz().notNull(),
    lineNo: integer().notNull(),
    type: saleChargeType().notNull(),
    name: text().notNull(),
    amountPaisa: paisaColumn().notNull(),
    vatRateBp: integer().notNull(),
    vatPaisa: paisaColumn().notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    foreignKey({
      name: "sale_charges_sale_fk",
      columns: [t.saleId, t.saleSoldAt],
      foreignColumns: [sales.id, sales.soldAt],
    })
      .onDelete("restrict")
      .onUpdate("restrict"),
    unique("sale_charges_line_uq").on(t.saleId, t.lineNo),
    check(
      "sale_charges_amounts_ck",
      sql`${t.amountPaisa} > 0 and ${t.vatPaisa} >= 0 and ${t.vatRateBp} between 0 and 10000`,
    ),
  ],
);

/** Promotions and coupons applied to a sale: usage counts and budgets (PRC-07, PRC-15, PRC-19). */
export const salePromotions = pgTable(
  "sale_promotions",
  {
    id: id(),
    saleId: uuid().notNull(),
    saleSoldAt: timestamptz().notNull(),
    promotionId: uuid()
      .notNull()
      .references(() => promotions.id, restrict),
    couponId: uuid().references(() => coupons.id, restrict),
    customerId: uuid().references(() => customers.id, restrict),
    discountPaisa: paisaColumn().notNull(),
    fundedPaisa: paisaColumn().notNull().default(0),
    /** False once the sale is voided: the use and its discount are given back. */
    isCounted: boolean().notNull().default(true),
    /** Buy-X-get-Y quantities at the time of sale (returns, D-159 Q-PR7); null for other deals. */
    buyQtyMilli: milliColumn(),
    getQtyMilli: milliColumn(),
    createdAt: createdAt(),
  },
  (t) => [
    foreignKey({
      name: "sale_promotions_sale_fk",
      columns: [t.saleId, t.saleSoldAt],
      foreignColumns: [sales.id, sales.soldAt],
    })
      .onDelete("restrict")
      .onUpdate("restrict"),
    unique("sale_promotions_uq").on(t.saleId, t.promotionId),
    index("sale_promotions_promotion_idx").on(t.promotionId, t.customerId),
    index("sale_promotions_coupon_id_idx").on(t.couponId),
    index("sale_promotions_customer_id_idx").on(t.customerId),
    check("sale_promotions_amounts_ck", sql`${t.discountPaisa} >= 0 and ${t.fundedPaisa} >= 0`),
  ],
);

/** POS-09: returns against an original invoice (the credit-note equivalent, VAT-05). */
export const saleReturns = pgTable(
  "sale_returns",
  {
    id: id(),
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    terminalId: uuid()
      .notNull()
      .references(() => terminals.id, restrict),
    shiftId: uuid().references(() => shifts.id, restrict),
    originalSaleId: uuid().notNull(),
    originalSoldAt: timestamptz().notNull(),
    customerId: uuid().references(() => customers.id, restrict),
    number: text().notNull().unique("sale_returns_number_uq"),
    businessDate: date({ mode: "string" }).notNull(),
    returnedAt: timestamptz().notNull(),
    /** What the returned lines were worth (their net share): refunds + credit reduced + points. */
    amountPaisa: paisaColumn().notNull(),
    vatPaisa: paisaColumn().notNull(),
    creditReducedPaisa: paisaColumn().notNull().default(0),
    refundPaisa: paisaColumn().notNull().default(0),
    cashRoundingPaisa: paisaColumn().notNull().default(0),
    pointsReversed: integer().notNull().default(0),
    pointsRestored: integer().notNull().default(0),
    /**
     * D-159 (Q-PR7): value of kept buy-X-get-Y free items no longer earned, taken off the refund
     * (negative: given back when the free item comes back too), per deal.
     */
    rewardDeductionPaisa: paisaColumn().notNull().default(0),
    /** PRC-19 (D-191): the promotion funders' share given back with this return. */
    fundedPaisa: paisaColumn().notNull().default(0),
    rewardDeductions: jsonb()
      .$type<{ promotionId: string; amountPaisa: number }[]>()
      .notNull()
      .default([]),
    reason: text().notNull(),
    overrideId: uuid(),
    createdAt: createdAt(),
    createdBy: uuid().references(() => users.id, restrict),
  },
  (t) => [
    foreignKey({
      name: "sale_returns_sale_fk",
      columns: [t.originalSaleId, t.originalSoldAt],
      foreignColumns: [sales.id, sales.soldAt],
    })
      .onDelete("restrict")
      .onUpdate("restrict"),
    index("sale_returns_branch_idx").on(t.branchId, t.businessDate),
    index("sale_returns_sale_idx").on(t.originalSaleId),
    index("sale_returns_terminal_id_idx").on(t.terminalId),
    index("sale_returns_shift_id_idx").on(t.shiftId),
    index("sale_returns_customer_id_idx").on(t.customerId),
    index("sale_returns_created_by_idx").on(t.createdBy),
    check(
      "sale_returns_amounts_ck",
      sql`${t.amountPaisa} > 0 and ${t.vatPaisa} >= 0 and ${t.creditReducedPaisa} >= 0 and ${t.refundPaisa} >= 0 and ${t.pointsReversed} >= 0 and ${t.pointsRestored} >= 0`,
    ),
  ],
);

export const saleReturnItems = pgTable(
  "sale_return_items",
  {
    id: id(),
    saleReturnId: uuid()
      .notNull()
      .references(() => saleReturns.id, restrict),
    saleItemId: uuid().notNull(),
    saleItemSoldAt: timestamptz().notNull(),
    lineNo: integer().notNull(),
    variantId: uuid()
      .notNull()
      .references(() => variants.id, restrict),
    batchId: uuid().references(() => stockBatches.id, restrict),
    qtyMilli: milliColumn().notNull(),
    amountPaisa: paisaColumn().notNull(),
    vatPaisa: paisaColumn().notNull(),
    /** Resaleable goods go back to the sales floor; damaged ones to the damaged location. */
    restock: boolean().notNull(),
    locationId: uuid()
      .notNull()
      .references(() => locations.id, restrict),
    unitCostPaisa: paisaColumn().notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    foreignKey({
      name: "sale_return_items_item_fk",
      columns: [t.saleItemId, t.saleItemSoldAt],
      foreignColumns: [saleItems.id, saleItems.soldAt],
    })
      .onDelete("restrict")
      .onUpdate("restrict"),
    unique("sale_return_items_line_uq").on(t.saleReturnId, t.lineNo),
    index("sale_return_items_sale_item_idx").on(t.saleItemId),
    index("sale_return_items_variant_id_idx").on(t.variantId),
    index("sale_return_items_batch_id_idx").on(t.batchId),
    index("sale_return_items_location_id_idx").on(t.locationId),
    check(
      "sale_return_items_amounts_ck",
      sql`${t.qtyMilli} > 0 and ${t.amountPaisa} >= 0 and ${t.vatPaisa} >= 0 and ${t.unitCostPaisa} >= 0`,
    ),
  ],
);

/** How a return was paid back (docs/07 §9.4): per method. */
/** PRC-19 (D-192): the funded share each promotion gave back with a return. */
export const saleReturnPromotions = pgTable(
  "sale_return_promotions",
  {
    id: id(),
    saleReturnId: uuid()
      .notNull()
      .references(() => saleReturns.id, restrict),
    promotionId: uuid()
      .notNull()
      .references(() => promotions.id, restrict),
    fundedPaisa: paisaColumn().notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    unique("sale_return_promotions_uq").on(t.saleReturnId, t.promotionId),
    index("sale_return_promotions_promotion_id_idx").on(t.promotionId),
    check("sale_return_promotions_funded_ck", sql`${t.fundedPaisa} > 0`),
  ],
);

export const saleReturnRefunds = pgTable(
  "sale_return_refunds",
  {
    id: id(),
    saleReturnId: uuid()
      .notNull()
      .references(() => saleReturns.id, restrict),
    /** The original payment method this is given back against. */
    method: paymentMethod().notNull(),
    /** Where the money went: cash from the drawer, or the customer's store credit. */
    refundTo: refundChannel().notNull(),
    amountPaisa: paisaColumn().notNull(),
    reference: text(),
    createdAt: createdAt(),
  },
  (t) => [
    unique("sale_return_refunds_method_uq").on(t.saleReturnId, t.method, t.refundTo),
    check("sale_return_refunds_amount_ck", sql`${t.amountPaisa} > 0`),
  ],
);

/** POS-07: bills put aside at a terminal; not a financial record, deletable. */
export const heldCarts = pgTable(
  "held_carts",
  {
    id: id(),
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    terminalId: uuid()
      .notNull()
      .references(() => terminals.id, restrict),
    shiftId: uuid().references(() => shifts.id, restrict),
    cashierId: uuid()
      .notNull()
      .references(() => users.id, restrict),
    label: text().notNull(),
    cart: jsonb().$type<HeldCart>().notNull(),
    lineCount: integer().notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("held_carts_terminal_idx").on(t.terminalId, t.createdAt),
    index("held_carts_branch_id_idx").on(t.branchId),
    index("held_carts_shift_id_idx").on(t.shiftId),
    index("held_carts_cashier_id_idx").on(t.cashierId),
  ],
);

/**
 * Every manager approval by PIN (docs/06 §3, PRC-06, CRD-04, POS-10): verified by the API, used
 * once by the action it approved (`ref_type`, `ref_id` are set then). Never deleted.
 */
export const overrides = pgTable(
  "overrides",
  {
    id: id(),
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    terminalId: uuid().references(() => terminals.id, restrict),
    type: overrideType().notNull(),
    requestedBy: uuid()
      .notNull()
      .references(() => users.id, restrict),
    approvedBy: uuid()
      .notNull()
      .references(() => users.id, restrict),
    reason: text().notNull(),
    /** What was approved: amounts, lines, limits (checked against the action that uses it). */
    details: jsonb().$type<Record<string, unknown>>().notNull(),
    expiresAt: timestamptz().notNull(),
    usedAt: timestamptz(),
    refType: text(),
    refId: uuid(),
    /** AUTH-17: the approver's PIN or supervisor card (`pin`, `card`). */
    method: text().$type<"pin" | "card">().notNull().default("pin"),
    /** docs/08 (D-252): given at an offline desktop counter, checked there, pushed later. */
    offline: boolean().notNull().default(false),
    createdAt: createdAt(),
  },
  (t) => [
    check("overrides_method_ck", sql`${t.method} in ('pin', 'card')`),
    index("overrides_branch_idx").on(t.branchId, t.createdAt),
    index("overrides_terminal_id_idx").on(t.terminalId),
    index("overrides_requested_by_idx").on(t.requestedBy),
    index("overrides_approved_by_idx").on(t.approvedBy, t.createdAt),
    index("overrides_ref_idx").on(t.refType, t.refId),
    check("overrides_used_ck", sql`(${t.usedAt} is null) = (${t.refId} is null)`),
  ],
);

/**
 * POS-08: links that open a sale's receipt without signing in (sent by SMS). The token is shown
 * once; only its SHA-256 is stored. Never deleted; a link lapses at `expires_at` or is revoked.
 */
export const receiptLinks = pgTable(
  "receipt_links",
  {
    id: id(),
    saleId: uuid().notNull(),
    saleSoldAt: timestamptz().notNull(),
    tokenHash: text().notNull().unique("receipt_links_token_hash_uq"),
    expiresAt: timestamptz().notNull(),
    revokedAt: timestamptz(),
    createdAt: createdAt(),
    createdBy: uuid().references(() => users.id, restrict),
  },
  (t) => [
    foreignKey({
      name: "receipt_links_sale_fk",
      columns: [t.saleId, t.saleSoldAt],
      foreignColumns: [sales.id, sales.soldAt],
    })
      .onDelete("restrict")
      .onUpdate("restrict"),
    index("receipt_links_sale_idx").on(t.saleId),
    index("receipt_links_created_by_idx").on(t.createdBy),
  ],
);

export const posEventType = pgEnum("pos_event_type", POS_EVENT_TYPES);

/** What a counter line looked like when it was removed or its bill cancelled (POS-02, POS-21). */
export interface PosEventLine {
  readonly variantId: string;
  readonly sku: string;
  readonly name: string;
  readonly qtyMilli: number;
  readonly unitPricePaisa: number;
  readonly amountPaisa: number;
}

/**
 * Counter activity that leaves no sale behind: bills cancelled before payment and lines removed
 * from a bill (POS-02), the raw material of the suspicious-activity signals (POS-21, task 4.10).
 * Append-only (SS001).
 */
export const posEvents = pgTable(
  "pos_events",
  {
    id: id(),
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    terminalId: uuid().references(() => terminals.id, restrict),
    shiftId: uuid().references(() => shifts.id, restrict),
    cashierId: uuid()
      .notNull()
      .references(() => users.id, restrict),
    type: posEventType().notNull(),
    occurredAt: timestamptz().notNull(),
    recordedAt: timestamptz().notNull().defaultNow(),
    businessDate: date({ mode: "string" }).notNull(),
    cartId: uuid().notNull(),
    lines: jsonb().$type<PosEventLine[]>().notNull(),
    amountPaisa: paisaColumn().notNull(),
    reason: text().notNull(),
    approvalId: uuid().references(() => overrides.id, restrict),
  },
  (t) => [
    index("pos_events_branch_idx").on(t.branchId, t.occurredAt),
    index("pos_events_cashier_idx").on(t.cashierId, t.occurredAt),
    index("pos_events_shift_id_idx").on(t.shiftId),
    index("pos_events_terminal_id_idx").on(t.terminalId),
    index("pos_events_approval_id_idx").on(t.approvalId),
    index("pos_events_cart_idx").on(t.cartId),
    check("pos_events_amount_ck", sql`${t.amountPaisa} >= 0`),
  ],
);

/** VAT-20: the last chained invoice of each counter; locked while the next one is chained. */
export const invoiceChainHeads = pgTable("invoice_chain_heads", {
  terminalId: uuid()
    .primaryKey()
    .references(() => terminals.id, restrict),
  lastSeq: bigint({ mode: "number" }).notNull().default(0),
  lastHash: text().notNull(),
  updatedAt: updatedAt(),
});

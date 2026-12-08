import {
  PAYMENT_CONFIRMATIONS,
  PAYMENT_DISPUTE_REASONS,
  PAYMENT_DISPUTE_STATUSES,
  PAYMENT_INTENT_PROVIDERS,
  PAYMENT_INTENT_PURPOSES,
  PAYMENT_INTENT_STATUSES,
  PAYMENT_REFUND_REASONS,
  PAYMENT_REFUND_STATUSES,
  PAYMENT_SETTLEMENT_STATUSES,
  SETTLEMENT_LINE_MATCHES,
} from "@supershop/shared";
import { sql } from "drizzle-orm";
import {
  check,
  date,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  text,
  uniqueIndex,
  uuid,
  type AnyPgColumn,
} from "drizzle-orm/pg-core";
import { cashAccounts } from "./accounting";
import { creditMandates } from "./credit-repayments";
import { createdAt, id, paisaColumn, restrict, timestamptz, updatedAt } from "./columns";
import { customers } from "./customers";
import { orders } from "./orders";
import { branches, terminals } from "./org";
import { users } from "./users";

export const paymentIntentProvider = pgEnum("payment_intent_provider", PAYMENT_INTENT_PROVIDERS);
export const paymentIntentPurpose = pgEnum("payment_intent_purpose", PAYMENT_INTENT_PURPOSES);
export const paymentIntentStatus = pgEnum("payment_intent_status", PAYMENT_INTENT_STATUSES);
export const paymentConfirmation = pgEnum("payment_confirmation", PAYMENT_CONFIRMATIONS);
export const paymentRefundStatus = pgEnum("payment_refund_status", PAYMENT_REFUND_STATUSES);
export const paymentRefundReason = pgEnum("payment_refund_reason", PAYMENT_REFUND_REASONS);
export const paymentSettlementStatus = pgEnum(
  "payment_settlement_status",
  PAYMENT_SETTLEMENT_STATUSES,
);
export const settlementLineMatch = pgEnum("settlement_line_match", SETTLEMENT_LINE_MATCHES);

/**
 * INT-01/02, ONL-14, POS-25 (task 7.8, D-170): one attempt to take money through a gateway or a
 * dynamic Bangla QR. Paid once (the transaction id is unique per provider); what the order's sale
 * or the bill used and what went back through the gateway are kept on the row, changed only
 * under a lock on it.
 */
export const paymentIntents = pgTable(
  "payment_intents",
  {
    id: id(),
    provider: paymentIntentProvider().notNull(),
    purpose: paymentIntentPurpose().notNull(),
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    terminalId: uuid().references(() => terminals.id, restrict),
    orderId: uuid().references(() => orders.id, restrict),
    customerId: uuid().references(() => customers.id, restrict),
    /** CRD-20 (D-202): the auto-debit agreement this charge was taken under. */
    mandateId: uuid().references((): AnyPgColumn => creditMandates.id, restrict),
    /** The bill (POS) or the order's sale (online) that used it. */
    saleId: uuid(),
    amountPaisa: paisaColumn().notNull(),
    appliedPaisa: paisaColumn().notNull().default(0),
    refundedPaisa: paisaColumn().notNull().default(0),
    status: paymentIntentStatus().notNull().default("created"),
    /**
     * ONL-23 (D-206): a pre-authorisation — the amount held on the customer's account and when.
     * Once taken, `amount_paisa` is what was taken; `voided_at` is when the rest was released.
     */
    authorizedPaisa: paisaColumn(),
    authorizedAt: timestamptz(),
    voidedAt: timestamptz(),
    /** Sent to the provider and printed in the QR: short, unique, upper case. */
    reference: text().notNull().unique("payment_intents_reference_uq"),
    billRef: text(),
    qrPayload: text(),
    /** PAY-11 (D-203): the acquirer's outlet (sub-merchant) id the QR was made for. */
    subMerchantId: text(),
    redirectUrl: text(),
    /** The gateway's id of the checkout (bKash paymentID, Nagad payment reference, SSL session). */
    providerPaymentId: text(),
    /** The customer-facing transaction id once paid (bKash trxID, SSL bank_tran_id, QR txn). */
    transactionId: text(),
    confirmedVia: paymentConfirmation(),
    confirmedBy: uuid().references(() => users.id, restrict),
    failureReason: text(),
    /** The provider's last answer, without keys or card data. */
    raw: jsonb().$type<Record<string, unknown>>(),
    settlementId: uuid(),
    expiresAt: timestamptz().notNull(),
    paidAt: timestamptz(),
    closedAt: timestamptz(),
    createdBy: uuid().references(() => users.id, restrict),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex("payment_intents_provider_txn_uq")
      .on(t.provider, t.transactionId)
      .where(sql`${t.transactionId} is not null`),
    uniqueIndex("payment_intents_sale_uq")
      .on(t.saleId)
      .where(sql`${t.purpose} = 'pos_sale' and ${t.saleId} is not null`),
    index("payment_intents_branch_created_idx").on(t.branchId, t.createdAt),
    index("payment_intents_status_expires_idx").on(t.status, t.expiresAt),
    index("payment_intents_order_id_idx").on(t.orderId),
    index("payment_intents_terminal_id_idx").on(t.terminalId),
    index("payment_intents_customer_id_idx").on(t.customerId),
    index("payment_intents_mandate_id_idx").on(t.mandateId),
    index("payment_intents_confirmed_by_idx").on(t.confirmedBy),
    index("payment_intents_created_by_idx").on(t.createdBy),
    index("payment_intents_settlement_id_idx").on(t.settlementId),
    check("payment_intents_amount_ck", sql`${t.amountPaisa} > 0`),
    check(
      "payment_intents_authorized_ck",
      sql`${t.authorizedPaisa} is null or (${t.authorizedPaisa} > 0 and ${t.authorizedAt} is not null and ${t.amountPaisa} <= ${t.authorizedPaisa} and ${t.purpose} = 'online_order')`,
    ),
    index("payment_intents_to_void_idx")
      .on(t.authorizedAt)
      .where(sql`${t.authorizedPaisa} is not null and ${t.voidedAt} is null`),
    check(
      "payment_intents_used_ck",
      sql`${t.appliedPaisa} >= 0 and ${t.refundedPaisa} >= 0 and ${t.appliedPaisa} + ${t.refundedPaisa} <= ${t.amountPaisa}`,
    ),
    check(
      "payment_intents_purpose_ck",
      sql`(${t.purpose} = 'pos_sale' and ${t.terminalId} is not null) or (${t.purpose} = 'online_order' and ${t.orderId} is not null) or (${t.purpose}::text = 'order_cod' and ${t.orderId} is not null) or (${t.purpose}::text = 'credit_repayment' and ${t.customerId} is not null and ${t.orderId} is null and ${t.terminalId} is null)`,
    ),
  ],
);

/**
 * Money sent back through the gateway (D-170). Written in the transaction that decides it
 * (cancel, packing for less, a return, staff); sent to the gateway after commit by the refunds
 * job, retried until it succeeds or staff look at it.
 */
export const paymentRefunds = pgTable(
  "payment_refunds",
  {
    id: id(),
    intentId: uuid()
      .notNull()
      .references(() => paymentIntents.id, restrict),
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    amountPaisa: paisaColumn().notNull(),
    reason: paymentRefundReason().notNull(),
    note: text(),
    status: paymentRefundStatus().notNull().default("requested"),
    providerRef: text(),
    attempts: integer().notNull().default(0),
    lastError: text(),
    nextAttemptAt: timestamptz().notNull().defaultNow(),
    saleReturnId: uuid(),
    settlementId: uuid(),
    requestedBy: uuid().references(() => users.id, restrict),
    createdAt: createdAt(),
    completedAt: timestamptz(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("payment_refunds_intent_id_idx").on(t.intentId),
    index("payment_refunds_branch_created_idx").on(t.branchId, t.createdAt),
    index("payment_refunds_due_idx").on(t.status, t.nextAttemptAt),
    index("payment_refunds_requested_by_idx").on(t.requestedBy),
    index("payment_refunds_settlement_id_idx").on(t.settlementId),
    index("payment_refunds_sale_return_id_idx").on(t.saleReturnId),
    check("payment_refunds_amount_ck", sql`${t.amountPaisa} > 0`),
  ],
);

/**
 * PAY-07 (D-170): what a gateway or the QR acquirer paid into the bank, line by line, matched to
 * our payments and refunds. Business-wide (a gateway settles every branch together); each line
 * carries the branch of what it matched.
 */
export const paymentSettlements = pgTable(
  "payment_settlements",
  {
    id: id(),
    provider: paymentIntentProvider().notNull(),
    settledOn: date({ mode: "string" }).notNull(),
    reference: text().notNull(),
    cashAccountId: uuid()
      .notNull()
      .references(() => cashAccounts.id, restrict),
    status: paymentSettlementStatus().notNull().default("draft"),
    grossPaisa: paisaColumn().notNull(),
    feePaisa: paisaColumn().notNull(),
    netPaisa: paisaColumn().notNull(),
    matchedLines: integer().notNull(),
    exceptionLines: integer().notNull(),
    note: text(),
    journalEntryId: uuid(),
    createdBy: uuid()
      .notNull()
      .references(() => users.id, restrict),
    postedBy: uuid().references(() => users.id, restrict),
    createdAt: createdAt(),
    postedAt: timestamptz(),
    cancelledAt: timestamptz(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex("payment_settlements_provider_reference_uq").on(
      t.provider,
      sql`lower(${t.reference})`,
    ),
    index("payment_settlements_settled_on_idx").on(t.settledOn),
    index("payment_settlements_cash_account_id_idx").on(t.cashAccountId),
    index("payment_settlements_created_by_idx").on(t.createdBy),
    index("payment_settlements_posted_by_idx").on(t.postedBy),
    check("payment_settlements_fee_ck", sql`${t.feePaisa} >= 0`),
  ],
);

export const paymentSettlementLines = pgTable(
  "payment_settlement_lines",
  {
    id: id(),
    settlementId: uuid()
      .notNull()
      .references(() => paymentSettlements.id, restrict),
    lineNo: integer().notNull(),
    transactionId: text().notNull(),
    amountPaisa: paisaColumn().notNull(),
    feePaisa: paisaColumn().notNull().default(0),
    match: settlementLineMatch().notNull(),
    intentId: uuid().references(() => paymentIntents.id, restrict),
    refundId: uuid().references(() => paymentRefunds.id, restrict),
    expectedPaisa: paisaColumn(),
    branchId: uuid().references(() => branches.id, restrict),
    /** PAY-11 (D-203): the outlet the acquirer named, and the lost dispute a debit matched. */
    subMerchantId: text(),
    disputeId: uuid().references((): AnyPgColumn => paymentDisputes.id, restrict),
  },
  (t) => [
    uniqueIndex("payment_settlement_lines_no_uq").on(t.settlementId, t.lineNo),
    index("payment_settlement_lines_intent_id_idx").on(t.intentId),
    index("payment_settlement_lines_refund_id_idx").on(t.refundId),
    index("payment_settlement_lines_branch_id_idx").on(t.branchId),
    index("payment_settlement_lines_dispute_id_idx").on(t.disputeId),
    check("payment_settlement_lines_fee_ck", sql`${t.feePaisa} >= 0`),
  ],
);

export const paymentDisputeStatus = pgEnum("payment_dispute_status", PAYMENT_DISPUTE_STATUSES);
export const paymentDisputeReason = pgEnum("payment_dispute_reason", PAYMENT_DISPUTE_REASONS);

/**
 * PAY-11 (D-203): a payer's dispute (chargeback) of a paid payment, as the acquirer or gateway
 * reports it. Lost: the loss is booked (journal) and the acquirer's debit line in a later
 * settlement matches it (once).
 */
export const paymentDisputes = pgTable(
  "payment_disputes",
  {
    id: id(),
    provider: paymentIntentProvider().notNull(),
    intentId: uuid()
      .notNull()
      .references(() => paymentIntents.id, restrict),
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    caseReference: text().notNull(),
    reason: paymentDisputeReason().notNull(),
    status: paymentDisputeStatus().notNull().default("open"),
    amountPaisa: paisaColumn().notNull(),
    lostPaisa: paisaColumn(),
    openedOn: date({ mode: "string" }).notNull(),
    respondBy: date({ mode: "string" }).notNull(),
    note: text(),
    response: text(),
    resolutionNote: text(),
    journalEntryId: uuid(),
    settlementId: uuid().references(() => paymentSettlements.id, restrict),
    createdBy: uuid()
      .notNull()
      .references(() => users.id, restrict),
    respondedBy: uuid().references(() => users.id, restrict),
    resolvedBy: uuid().references(() => users.id, restrict),
    createdAt: createdAt(),
    respondedAt: timestamptz(),
    resolvedAt: timestamptz(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex("payment_disputes_case_uq").on(t.provider, sql`lower(${t.caseReference})`),
    index("payment_disputes_intent_id_idx").on(t.intentId),
    index("payment_disputes_branch_status_idx").on(t.branchId, t.status),
    index("payment_disputes_status_respond_by_idx").on(t.status, t.respondBy),
    index("payment_disputes_settlement_id_idx").on(t.settlementId),
    index("payment_disputes_created_by_idx").on(t.createdBy),
    index("payment_disputes_responded_by_idx").on(t.respondedBy),
    index("payment_disputes_resolved_by_idx").on(t.resolvedBy),
    check("payment_disputes_amount_ck", sql`${t.amountPaisa} > 0`),
    check(
      "payment_disputes_lost_ck",
      sql`(${t.status} = 'lost') = (${t.lostPaisa} is not null) and (${t.lostPaisa} is null or (${t.lostPaisa} > 0 and ${t.lostPaisa} <= ${t.amountPaisa}))`,
    ),
    check("payment_disputes_deadline_ck", sql`${t.respondBy} >= ${t.openedOn}`),
  ],
);

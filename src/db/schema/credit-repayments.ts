/**
 * CRD-19 (D-201): bank transfer claims of credit customers. A claim waits for staff, who verify
 * it against the bank statement (which makes the customer payment) or reject it with a reason.
 * Gateway and QR repayments are `payment_intents` with purpose `credit_repayment`.
 */
import {
  CREDIT_MANDATE_STATUSES,
  CREDIT_REPAYMENT_SOURCES,
  CREDIT_TRANSFER_CLAIM_STATUSES,
  MANDATE_PROVIDERS,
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
} from "drizzle-orm/pg-core";
import { createdAt, id, paisaColumn, restrict, timestamptz, updatedAt } from "./columns";
import { customerPayments } from "./credit";
import { customers } from "./customers";
import { files } from "./files";
import { branches } from "./org";
import { users } from "./users";

export const creditTransferClaimStatus = pgEnum(
  "credit_transfer_claim_status",
  CREDIT_TRANSFER_CLAIM_STATUSES,
);
export const creditRepaymentSource = pgEnum("credit_repayment_source", CREDIT_REPAYMENT_SOURCES);

export const creditTransferClaims = pgTable(
  "credit_transfer_claims",
  {
    id: id(),
    customerId: uuid()
      .notNull()
      .references(() => customers.id, restrict),
    /** The branch that books the payment: the customer's home branch, else their last bill's. */
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    source: creditRepaymentSource().notNull(),
    amountPaisa: paisaColumn().notNull(),
    bankName: text().notNull(),
    reference: text().notNull(),
    transferredOn: date({ mode: "string" }).notNull(),
    slipFileId: uuid().references(() => files.id, restrict),
    note: text(),
    status: creditTransferClaimStatus().notNull().default("pending"),
    decidedBy: uuid().references(() => users.id, restrict),
    decidedAt: timestamptz(),
    decisionNote: text(),
    customerPaymentId: uuid().references(() => customerPayments.id, restrict),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("credit_transfer_claims_customer_idx").on(t.customerId, t.createdAt),
    index("credit_transfer_claims_status_idx").on(t.status, t.createdAt),
    index("credit_transfer_claims_branch_id_idx").on(t.branchId),
    index("credit_transfer_claims_slip_file_id_idx").on(t.slipFileId),
    index("credit_transfer_claims_decided_by_idx").on(t.decidedBy),
    // One live claim per bank reference: a receipt is not claimed twice.
    uniqueIndex("credit_transfer_claims_reference_uq")
      .on(sql`lower(${t.reference})`)
      .where(sql`${t.status} <> 'rejected'`),
    uniqueIndex("credit_transfer_claims_payment_uq")
      .on(t.customerPaymentId)
      .where(sql`${t.customerPaymentId} is not null`),
    check("credit_transfer_claims_amount_ck", sql`${t.amountPaisa} > 0`),
    check(
      "credit_transfer_claims_decision_ck",
      sql`(${t.status} = 'pending' and ${t.decidedAt} is null and ${t.customerPaymentId} is null)
        or (${t.status} = 'verified' and ${t.decidedAt} is not null and ${t.customerPaymentId} is not null)
        or (${t.status} = 'rejected' and ${t.decidedAt} is not null and ${t.customerPaymentId} is null and ${t.decisionNote} is not null)`,
    ),
  ],
);

export const creditMandateStatus = pgEnum("credit_mandate_status", CREDIT_MANDATE_STATUSES);
export const mandateProvider = pgEnum("mandate_provider", MANDATE_PROVIDERS);

/**
 * CRD-20 (D-202): a customer's bKash auto-debit agreement. Pending until bKash confirms it, then
 * charged each month on `day_of_month` for what has fallen due, up to the cap; cancelled by the
 * customer or staff (and at bKash). The charges are `payment_intents` with this `mandate_id`.
 */
export const creditMandates = pgTable(
  "credit_mandates",
  {
    id: id(),
    customerId: uuid()
      .notNull()
      .references(() => customers.id, restrict),
    /** The branch the charges are booked at (as for other remote repayments). */
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    provider: mandateProvider().notNull(),
    source: creditRepaymentSource().notNull(),
    status: creditMandateStatus().notNull().default("pending"),
    maxPerChargePaisa: paisaColumn().notNull(),
    dayOfMonth: integer().notNull(),
    /** Our reference for the set-up, sent to the gateway and read back on return. */
    reference: text().notNull().unique("credit_mandates_reference_uq"),
    providerPaymentId: text(),
    redirectUrl: text(),
    agreementId: text(),
    /** The paying wallet, masked (never the full number). */
    payerMasked: text(),
    raw: jsonb().$type<Record<string, unknown>>(),
    failureReason: text(),
    activatedAt: timestamptz(),
    cancelledAt: timestamptz(),
    cancelledBy: uuid().references(() => users.id, restrict),
    cancelReason: text(),
    /** The month (`YYYY-MM`) last tried, how many tries it has had, and whether one succeeded. */
    chargePeriod: text(),
    chargeAttempts: integer().notNull().default(0),
    chargedInPeriod: text(),
    createdBy: uuid().references(() => users.id, restrict),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("credit_mandates_customer_idx").on(t.customerId, t.createdAt),
    index("credit_mandates_status_idx").on(t.status, t.dayOfMonth),
    index("credit_mandates_branch_id_idx").on(t.branchId),
    index("credit_mandates_cancelled_by_idx").on(t.cancelledBy),
    index("credit_mandates_created_by_idx").on(t.createdBy),
    // One live agreement per customer.
    uniqueIndex("credit_mandates_live_uq")
      .on(t.customerId)
      .where(sql`${t.status} in ('pending', 'active')`),
    uniqueIndex("credit_mandates_agreement_uq")
      .on(t.provider, t.agreementId)
      .where(sql`${t.agreementId} is not null`),
    check("credit_mandates_cap_ck", sql`${t.maxPerChargePaisa} > 0`),
    check("credit_mandates_day_ck", sql`${t.dayOfMonth} between 1 and 28`),
    check("credit_mandates_attempts_ck", sql`${t.chargeAttempts} >= 0`),
    check(
      "credit_mandates_active_ck",
      sql`${t.status} <> 'active' or (${t.agreementId} is not null and ${t.activatedAt} is not null)`,
    ),
  ],
);

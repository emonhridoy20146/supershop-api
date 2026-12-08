/**
 * CRD-19 (D-201): bank transfer claims of credit customers. A claim waits for staff, who verify
 * it against the bank statement (which makes the customer payment) or reject it with a reason.
 * Gateway and QR repayments are `payment_intents` with purpose `credit_repayment`.
 */
import { CREDIT_REPAYMENT_SOURCES, CREDIT_TRANSFER_CLAIM_STATUSES } from "@supershop/shared";
import { sql } from "drizzle-orm";
import { check, date, index, pgEnum, pgTable, text, uniqueIndex, uuid } from "drizzle-orm/pg-core";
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

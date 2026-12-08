/**
 * CRD-19 (D-201): a credit customer's payment that arrived from far away — a gateway or QR
 * payment found paid, or a bank transfer claim verified by staff — becomes a customer payment
 * allocated to the oldest bills first, in the caller's transaction, with its journal entry and
 * audit row. Kept apart from the payment intents so that both modules can use it.
 */
import { businessDateOf, type CollectionMethod, type SystemAccountKey } from "@supershop/shared";
import { desc, eq } from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import { creditInvoices, customers } from "../../db/schema";
import { newId } from "../../lib/ids";
import type { RequestContext } from "../../lib/request-context";
import * as posting from "../accounting/posting.service";
import * as audit from "../audit/audit.service";
import { issueNumber } from "../org/number-series.service";
import * as collectionsRepository from "./collections.repository";
import * as ledgerRepository from "./credit-ledger.repository";
import * as ledgerService from "./credit-ledger.service";

/** What the customer owes now (0 without a credit account), with the account locked. */
export async function lockOwed(tx: Tx, customerId: string): Promise<number> {
  const account = await ledgerRepository.lockAccount(tx, customerId);
  return account?.balancePaisa ?? 0;
}

/**
 * The branch that books a remote payment: the customer's home branch, else the branch of their
 * latest credit bill. Null when they have neither.
 */
export async function repaymentBranchOf(
  database: DbOrTx,
  customerId: string,
): Promise<string | null> {
  const [customer] = await database
    .select({ homeBranchId: customers.homeBranchId })
    .from(customers)
    .where(eq(customers.id, customerId));
  if (customer?.homeBranchId) return customer.homeBranchId;
  const [latest] = await database
    .select({ branchId: creditInvoices.branchId })
    .from(creditInvoices)
    .where(eq(creditInvoices.customerId, customerId))
    .orderBy(desc(creditInvoices.businessDate), desc(creditInvoices.id))
    .limit(1);
  return latest?.branchId ?? null;
}

export interface RemotePayment {
  readonly id: string;
  readonly customerId: string;
  readonly branchId: string;
  readonly method: CollectionMethod;
  readonly amountPaisa: number;
  readonly reference: string;
  readonly notes: string | null;
  /** The account the money arrived in: gateway or MFS clearing, or the bank. */
  readonly debitAccount: SystemAccountKey;
  readonly intentId: string | null;
  /** Staff who verified it (a transfer claim); null when the provider confirmed it. */
  readonly verifiedBy: string | null;
  readonly now: Date;
}

/** Books the payment; returns its number. `amountPaisa` must not exceed what is owed. */
export async function bookRemotePayment(
  tx: Tx,
  context: RequestContext,
  payment: RemotePayment,
): Promise<string> {
  const businessDate = businessDateOf(payment.now);
  const posted = await ledgerService.postCredit(tx, {
    customerId: payment.customerId,
    branchId: payment.branchId,
    amountPaisa: payment.amountPaisa,
    businessDate,
    ledgerType: "payment",
    refType: "customer_payment",
    refId: payment.id,
    apply: { kind: "fifo" },
    note: payment.notes,
    createdBy: payment.verifiedBy,
  });
  const number = await issueNumber(tx, {
    branchId: payment.branchId,
    docType: "customer_payment",
    businessDate,
  });
  await collectionsRepository.insertPayment(tx, {
    id: payment.id,
    customerId: payment.customerId,
    branchId: payment.branchId,
    terminalId: null,
    shiftId: null,
    number,
    businessDate,
    method: payment.method,
    amountPaisa: payment.amountPaisa,
    reference: payment.reference,
    notes: payment.notes,
    createdBy: payment.verifiedBy,
    // The provider or the checking staff member already matched it to the money.
    verifiedAt: payment.now,
    verifiedBy: payment.verifiedBy,
    intentId: payment.intentId,
  });
  await posting.post(tx, context, {
    sourceType: "customer_payment",
    sourceId: payment.id,
    businessDate,
    branchId: payment.branchId,
    memo: `Customer payment ${number} (paid remotely)`,
    lines: [
      { account: payment.debitAccount, debitPaisa: payment.amountPaisa },
      { account: "accounts_receivable", creditPaisa: payment.amountPaisa },
    ],
  });
  await collectionsRepository.insertAllocations(
    tx,
    posted.allocations.map((allocation) => ({
      id: newId(),
      customerPaymentId: payment.id,
      creditInvoiceId: allocation.itemId,
      amountPaisa: allocation.amountPaisa,
    })),
  );
  await audit.record(tx, context, {
    action: "credit.payment_received",
    entityType: "customer_payment",
    entityId: payment.id,
    branchId: payment.branchId,
    after: {
      number,
      customerId: payment.customerId,
      method: payment.method,
      amountPaisa: payment.amountPaisa,
      remote: true,
      intentId: payment.intentId,
      balanceAfterPaisa: posted.balanceAfterPaisa,
      allocations: posted.allocations,
    },
  });
  return number;
}

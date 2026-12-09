/**
 * Collections (CRD-06): a credit customer pays at any branch, by cash or MFS/card/bank; the
 * payment settles their open bills oldest first, or the bills chosen at the counter, through the
 * credit ledger service. Cash collected at a till goes into the collector's open shift drawer.
 * The payment, its allocations, the ledger row, the drawer row and the audit row are one
 * transaction; the payment id makes a repeat harmless.
 */
import {
  BUSINESS_RULES,
  businessDateOf,
  CONFLICT_REASONS,
  type CollectionMethod,
  type CustomerPaymentDto,
  type customerPaymentListQuerySchema,
} from "@supershop/shared";
import type { z } from "zod";
import { db } from "../../db/client";
import { documentNow } from "../../lib/document-time";
import { conflictError, notFound, ruleError } from "../../lib/errors";
import { newId } from "../../lib/ids";
import type { AuthedContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import { assertBranchInScope, resolveBranchId } from "../inventory/scope";
import { issueNumber } from "../org/number-series.service";
import { lockOpenShiftOf, recordCash } from "../shifts/shifts.service";
import * as collectionsRepository from "./collections.repository";
import * as ledgerRepository from "./credit-ledger.repository";
import * as ledgerService from "./credit-ledger.service";
import { assertMethodsEnabled } from "../org/settings.service";
import { PAYMENT_ACCOUNT } from "../accounting/document-postings";
import * as posting from "../accounting/posting.service";

type ListQuery = z.output<typeof customerPaymentListQuerySchema>;

async function toDto(id: string): Promise<CustomerPaymentDto> {
  const row = await collectionsRepository.findPayment(db, id);
  if (!row) throw notFound("Payment");
  const { payment } = row;
  const allocations = await collectionsRepository.allocationsOf(db, [id]);
  return {
    id: payment.id,
    number: payment.number,
    customer: { id: payment.customerId, code: row.customerCode, name: row.customerName },
    branch: { id: payment.branchId, code: row.branchCode, name: row.branchName },
    businessDate: payment.businessDate,
    method: payment.method as CollectionMethod,
    amountPaisa: payment.amountPaisa,
    reference: payment.reference,
    notes: payment.notes,
    allocations: allocations.map((a) => ({
      itemId: a.itemId,
      reference: a.reference,
      amountPaisa: a.amountPaisa,
    })),
    shiftId: payment.shiftId,
    createdBy: payment.createdBy ? { id: payment.createdBy, name: row.userName ?? "" } : null,
    createdAt: payment.createdAt.toISOString(),
  };
}

export async function get(context: AuthedContext, id: string): Promise<CustomerPaymentDto> {
  const row = await collectionsRepository.findPayment(db, id);
  if (!row) throw notFound("Payment");
  const scope = context.actor.branchIds;
  if (
    scope !== "all" &&
    !scope.has(row.payment.branchId) &&
    row.payment.createdBy !== context.actor.id
  ) {
    throw notFound("Payment");
  }
  return toDto(id);
}

export async function list(
  context: AuthedContext,
  query: ListQuery,
): Promise<{ rows: CustomerPaymentDto[]; total: number }> {
  if (context.branchId) assertBranchInScope(context, context.branchId);
  const scope = context.actor.branchIds;
  const result = await collectionsRepository.listPayments(
    db,
    {
      ...query,
      branchIds: scope === "all" ? "all" : [...scope],
      branchId: context.branchId ?? undefined,
    },
    query,
  );
  const rows: CustomerPaymentDto[] = [];
  for (const row of result.rows) rows.push(await toDto(row.id));
  return { rows, total: result.total };
}

export async function receive(
  context: AuthedContext,
  body: {
    readonly id: string;
    readonly customerId: string;
    readonly method: CollectionMethod;
    readonly amountPaisa: number;
    readonly reference: string | null;
    readonly notes: string | null;
    readonly allocations: readonly { itemId: string; amountPaisa: number }[];
  },
): Promise<{ payment: CustomerPaymentDto; created: boolean }> {
  const branchId = resolveBranchId(context);
  const existing = await collectionsRepository.findPayment(db, body.id);
  if (existing) {
    if (
      existing.payment.customerId !== body.customerId ||
      existing.payment.amountPaisa !== body.amountPaisa
    ) {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "A different payment has this id");
    }
    return { payment: await toDto(body.id), created: false };
  }
  await db.transaction(async (tx) => {
    if (!(await ledgerRepository.findAccount(tx, body.customerId))) {
      throw ruleError(BUSINESS_RULES.CREDIT_ACCOUNT_INACTIVE, "The customer has no credit account");
    }
    await assertMethodsEnabled(branchId, [body.method], tx);
    // Cash is counted into the collector's drawer; other methods need no till.
    const shift =
      body.method === "cash"
        ? await lockOpenShiftOf(tx, context.actor.id, context.terminalId)
        : null;
    const businessDate = businessDateOf(documentNow());
    const posted = await ledgerService.postCredit(tx, {
      customerId: body.customerId,
      branchId,
      amountPaisa: body.amountPaisa,
      businessDate,
      ledgerType: "payment",
      refType: "customer_payment",
      refId: body.id,
      apply:
        body.allocations.length > 0 ? { kind: "items", items: body.allocations } : { kind: "fifo" },
      note: body.notes,
      createdBy: context.actor.id,
    });
    const number = await issueNumber(tx, { branchId, docType: "customer_payment", businessDate });
    await collectionsRepository.insertPayment(tx, {
      id: body.id,
      customerId: body.customerId,
      branchId,
      terminalId: shift?.terminalId ?? context.terminalId,
      shiftId: shift?.id ?? null,
      number,
      businessDate,
      method: body.method,
      amountPaisa: body.amountPaisa,
      reference: body.reference,
      notes: body.notes,
      createdBy: context.actor.id,
    });
    // ACC-02: money received against the receivable (docs/07 §12).
    await posting.post(tx, context, {
      sourceType: "customer_payment",
      sourceId: body.id,
      businessDate,
      branchId,
      memo: `Customer payment ${number}`,
      lines: [
        { account: PAYMENT_ACCOUNT[body.method], debitPaisa: body.amountPaisa },
        { account: "accounts_receivable", creditPaisa: body.amountPaisa },
      ],
    });
    await collectionsRepository.insertAllocations(
      tx,
      posted.allocations.map((a) => ({
        id: newId(),
        customerPaymentId: body.id,
        creditInvoiceId: a.itemId,
        amountPaisa: a.amountPaisa,
      })),
    );
    if (shift) {
      await recordCash(tx, {
        shift,
        type: "collection",
        amountPaisa: body.amountPaisa,
        refType: "customer_payment",
        refId: body.id,
        createdBy: context.actor.id,
      });
    }
    await audit.record(tx, context, {
      action: "credit.payment_received",
      entityType: "customer_payment",
      entityId: body.id,
      branchId,
      after: {
        number,
        customerId: body.customerId,
        method: body.method,
        amountPaisa: body.amountPaisa,
        balanceAfterPaisa: posted.balanceAfterPaisa,
        allocations: posted.allocations,
      },
    });
  });
  return { payment: await toDto(body.id), created: true };
}

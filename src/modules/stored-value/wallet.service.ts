/**
 * Customer wallet (MKT-06; task 7.7, D-169). The wallet is the customer's store-credit balance
 * (POS-09): refunds kept as store credit and money topped up share one balance, spent with the
 * `store_credit` payment method. Top-ups are money received for goods still owed (liability
 * `store_credit`); pay-outs give it back; cashback and corrections are marketing cost or other
 * income. Every movement goes through `store-credit.service` (append-only ledger, locked
 * balance); each document is one transaction with its journal entry, drawer row and audit row.
 */
import {
  BUSINESS_RULES,
  CONFLICT_REASONS,
  businessDateOf,
  type WalletDto,
  type WalletEntryDto,
  type WalletTransactionDto,
  type walletAdjustBodySchema,
  type walletTopupBodySchema,
  type walletWithdrawBodySchema,
} from "@supershop/shared";
import type { z } from "zod";
import { db } from "../../db/client";
import { conflictError, notFound, ruleError } from "../../lib/errors";
import { pageWindow } from "../../lib/pagination";
import type { AuthedContext } from "../../lib/request-context";
import { PAYMENT_ACCOUNT } from "../accounting/document-postings";
import * as posting from "../accounting/posting.service";
import * as audit from "../audit/audit.service";
import * as storeCredit from "../customers/store-credit.service";
import { isBranchVisible, resolveBranchId } from "../inventory/scope";
import { issueNumber } from "../org/number-series.service";
import { assertMethodsEnabled, getSetting } from "../org/settings.service";
import { expectedCashOf, lockOpenShiftOf, recordCash } from "../shifts/shifts.service";
import * as giftCardsRepository from "./gift-cards.repository";
import * as repository from "./wallet.repository";

async function customerOf(customerId: string) {
  const customer = await repository.customerBrief(db, customerId);
  if (!customer) throw notFound("Customer");
  return customer;
}

export async function get(customerId: string): Promise<WalletDto> {
  const customer = await customerOf(customerId);
  return {
    customer: { id: customer.id, name: customer.name },
    balancePaisa: await storeCredit.balanceOf(db, customerId),
    maxBalancePaisa: await getSetting("payments.walletMaxBalancePaisa", undefined, db),
  };
}

export async function entries(
  customerId: string,
  query: { page: number; pageSize: number; sort: { direction: "asc" | "desc" } },
): Promise<{ rows: WalletEntryDto[]; total: number }> {
  await customerOf(customerId);
  const { rows, total } = await repository.entriesOf(
    db,
    customerId,
    query.sort.direction === "asc",
    pageWindow(query),
  );
  return {
    rows: rows.map(({ entry, branch, userName }) => ({
      id: entry.id,
      type: entry.type,
      amountPaisa: entry.amountPaisa,
      balanceAfterPaisa: entry.balanceAfterPaisa,
      branch: branch?.id ? branch : null,
      businessDate: entry.businessDate,
      ref: entry.refType && entry.refId ? { type: entry.refType, id: entry.refId } : null,
      note: entry.note,
      createdBy: entry.createdBy ? { id: entry.createdBy, name: userName ?? "" } : null,
      createdAt: entry.createdAt.toISOString(),
    })),
    total,
  };
}

export async function getTransaction(
  context: AuthedContext,
  id: string,
): Promise<WalletTransactionDto> {
  const row = await giftCardsRepository.findTransaction(db, id);
  if (
    !row ||
    (row.tx.kind !== "wallet_topup" && row.tx.kind !== "wallet_withdraw") ||
    !row.tx.customerId ||
    !row.tx.method ||
    !isBranchVisible(context, row.tx.branchId)
  ) {
    throw notFound("Wallet transaction");
  }
  const balanceAfter = await repository.balanceAfterOf(db, row.tx.kind, id);
  return {
    id,
    number: row.tx.number,
    kind: row.tx.kind === "wallet_topup" ? "topup" : "withdraw",
    customer: { id: row.tx.customerId, name: row.customerName ?? "" },
    branch: row.branch,
    businessDate: row.tx.businessDate,
    method: row.tx.method,
    amountPaisa: row.tx.amountPaisa,
    reference: row.tx.reference,
    note: row.tx.note,
    balanceAfterPaisa: balanceAfter ?? 0,
    createdBy: row.tx.createdBy ? { id: row.tx.createdBy, name: row.userName ?? "" } : null,
    createdAt: row.tx.createdAt.toISOString(),
  };
}

async function existing(
  context: AuthedContext,
  id: string,
  kind: "wallet_topup" | "wallet_withdraw",
  body: { customerId: string; amountPaisa: number },
): Promise<WalletTransactionDto | null> {
  const row = await giftCardsRepository.findTransaction(db, id);
  if (!row) return null;
  if (
    row.tx.kind !== kind ||
    row.tx.customerId !== body.customerId ||
    row.tx.amountPaisa !== body.amountPaisa
  ) {
    throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "A different document has this id");
  }
  return getTransaction(context, id);
}

export async function topup(
  context: AuthedContext,
  body: z.output<typeof walletTopupBodySchema>,
): Promise<{ transaction: WalletTransactionDto; created: boolean }> {
  const repeat = await existing(context, body.id, "wallet_topup", body);
  if (repeat) return { transaction: repeat, created: false };
  const customer = await customerOf(body.customerId);
  if (!customer.isActive) throw notFound("Customer");
  const branchId = resolveBranchId(context);
  await db.transaction(async (tx) => {
    await assertMethodsEnabled(branchId, [body.method], tx);
    const shift =
      body.method === "cash"
        ? await lockOpenShiftOf(tx, context.actor.id, context.terminalId)
        : null;
    const now = new Date();
    const businessDate = businessDateOf(now);
    const max = await getSetting("payments.walletMaxBalancePaisa", undefined, tx);
    const posted = await storeCredit.post(tx, {
      customerId: body.customerId,
      branchId,
      type: "topup",
      amountPaisa: body.amountPaisa,
      businessDate,
      refType: "stored_value",
      refId: body.id,
      note: body.notes,
      createdBy: context.actor.id,
    });
    if (posted.balanceAfterPaisa > max) {
      throw ruleError(BUSINESS_RULES.WALLET_LIMIT, "The wallet would hold more than allowed", {
        maxBalancePaisa: max,
        balancePaisa: posted.balanceAfterPaisa - body.amountPaisa,
      });
    }
    const number = await issueNumber(tx, { branchId, docType: "stored_value", businessDate });
    await giftCardsRepository.insertTransaction(tx, {
      id: body.id,
      number,
      kind: "wallet_topup",
      branchId,
      terminalId: shift?.terminalId ?? context.terminalId,
      shiftId: shift?.id ?? null,
      businessDate,
      customerId: body.customerId,
      method: body.method,
      amountPaisa: body.amountPaisa,
      reference: body.reference,
      note: body.notes,
      createdBy: context.actor.id,
      createdAt: now,
    });
    await posting.post(tx, context, {
      sourceType: "stored_value",
      sourceId: body.id,
      businessDate,
      branchId,
      memo: `Wallet top-up ${number}`,
      lines: [
        { account: PAYMENT_ACCOUNT[body.method], debitPaisa: body.amountPaisa },
        { account: "store_credit", creditPaisa: body.amountPaisa },
      ],
    });
    if (shift) {
      await recordCash(tx, {
        shift,
        type: "wallet_topup",
        amountPaisa: body.amountPaisa,
        refType: "stored_value",
        refId: body.id,
        createdBy: context.actor.id,
      });
    }
    await audit.record(tx, context, {
      action: "wallet.topped_up",
      entityType: "stored_value",
      entityId: body.id,
      branchId,
      after: {
        number,
        customerId: body.customerId,
        method: body.method,
        amountPaisa: body.amountPaisa,
        balanceAfterPaisa: posted.balanceAfterPaisa,
      },
    });
  });
  return { transaction: await getTransaction(context, body.id), created: true };
}

export async function withdraw(
  context: AuthedContext,
  body: z.output<typeof walletWithdrawBodySchema>,
): Promise<{ transaction: WalletTransactionDto; created: boolean }> {
  const repeat = await existing(context, body.id, "wallet_withdraw", body);
  if (repeat) return { transaction: repeat, created: false };
  await customerOf(body.customerId);
  const branchId = resolveBranchId(context);
  await db.transaction(async (tx) => {
    await assertMethodsEnabled(branchId, [body.method], tx);
    const shift =
      body.method === "cash"
        ? await lockOpenShiftOf(tx, context.actor.id, context.terminalId)
        : null;
    if (shift && (await expectedCashOf(tx, shift.id)) < body.amountPaisa) {
      throw ruleError(
        BUSINESS_RULES.CASH_INSUFFICIENT,
        "The drawer does not hold enough cash for this pay-out",
      );
    }
    const now = new Date();
    const businessDate = businessDateOf(now);
    const posted = await storeCredit.post(tx, {
      customerId: body.customerId,
      branchId,
      type: "withdraw",
      amountPaisa: -body.amountPaisa,
      businessDate,
      refType: "stored_value",
      refId: body.id,
      note: body.reason,
      createdBy: context.actor.id,
    });
    const number = await issueNumber(tx, { branchId, docType: "stored_value", businessDate });
    await giftCardsRepository.insertTransaction(tx, {
      id: body.id,
      number,
      kind: "wallet_withdraw",
      branchId,
      terminalId: shift?.terminalId ?? context.terminalId,
      shiftId: shift?.id ?? null,
      businessDate,
      customerId: body.customerId,
      method: body.method,
      amountPaisa: body.amountPaisa,
      reference: body.reference,
      note: body.reason,
      createdBy: context.actor.id,
      createdAt: now,
    });
    await posting.post(tx, context, {
      sourceType: "stored_value",
      sourceId: body.id,
      businessDate,
      branchId,
      memo: `Wallet pay-out ${number}`,
      lines: [
        { account: "store_credit", debitPaisa: body.amountPaisa },
        { account: PAYMENT_ACCOUNT[body.method], creditPaisa: body.amountPaisa },
      ],
    });
    if (shift) {
      await recordCash(tx, {
        shift,
        type: "wallet_withdraw",
        amountPaisa: -body.amountPaisa,
        refType: "stored_value",
        refId: body.id,
        createdBy: context.actor.id,
      });
    }
    await audit.record(tx, context, {
      action: "wallet.withdrawn",
      entityType: "stored_value",
      entityId: body.id,
      branchId,
      after: {
        number,
        customerId: body.customerId,
        method: body.method,
        amountPaisa: body.amountPaisa,
        balanceAfterPaisa: posted.balanceAfterPaisa,
        reason: body.reason,
      },
    });
  });
  return { transaction: await getTransaction(context, body.id), created: true };
}

/** Cashback (a marketing cost) or a correction either way. */
export async function adjust(
  context: AuthedContext,
  body: z.output<typeof walletAdjustBodySchema>,
): Promise<WalletDto> {
  if (await repository.entryExists(db, "wallet_adjustment", body.id)) return get(body.customerId);
  await customerOf(body.customerId);
  const branchId = resolveBranchId(context);
  await db.transaction(async (tx) => {
    const businessDate = businessDateOf(new Date());
    const posted = await storeCredit.post(tx, {
      customerId: body.customerId,
      branchId,
      type: body.kind,
      amountPaisa: body.amountPaisa,
      businessDate,
      refType: "wallet_adjustment",
      refId: body.id,
      note: body.reason,
      createdBy: context.actor.id,
    });
    const amount = Math.abs(body.amountPaisa);
    await posting.post(tx, context, {
      sourceType: "wallet_adjustment",
      sourceId: body.id,
      businessDate,
      branchId,
      memo: `Wallet ${body.kind}: ${body.reason}`,
      lines:
        body.amountPaisa > 0
          ? [
              { account: "loyalty_expense", debitPaisa: amount },
              { account: "store_credit", creditPaisa: amount },
            ]
          : [
              { account: "store_credit", debitPaisa: amount },
              { account: "other_income", creditPaisa: amount },
            ],
    });
    await audit.record(tx, context, {
      action: "wallet.adjusted",
      entityType: "customer",
      entityId: body.customerId,
      branchId,
      after: {
        kind: body.kind,
        amountPaisa: body.amountPaisa,
        balanceAfterPaisa: posted.balanceAfterPaisa,
        reason: body.reason,
      },
    });
  });
  return get(body.customerId);
}

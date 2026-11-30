/**
 * PAY-06: the cheque register. Cheques written through a supplier payment are created there;
 * this records the others (received from customers or written outside PAY-01) and moves any
 * cheque from pending to cleared, bounced or cancelled. A bounced or cancelled cheque that paid a
 * supplier voids that payment in the same transaction, so the supplier is owed again.
 *
 * The register itself posts nothing: money moves through the document the cheque settles (a
 * supplier payment, a customer collection by bank once a received cheque clears).
 */
import { BUSINESS_RULES, CONFLICT_REASONS, type ChequeDto, type SortSpec } from "@supershop/shared";
import { db } from "../../db/client";
import { isPgError, PG_ERROR } from "../../db/errors";
import { conflictError, notFound, ruleError } from "../../lib/errors";
import { pageWindow } from "../../lib/pagination";
import type { AuthedContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import { assertBranchInScope, isBranchVisible } from "../inventory/scope";
import { listBranchScope } from "../purchasing/common";
import * as chequesRepository from "./cheques.repository";
import type { ChequeFilters, ChequeView } from "./cheques.repository";
import * as paymentsRepository from "./supplier-payments.repository";
import { voidLocked } from "./supplier-payments.service";

export function toChequeDto(view: NonNullable<ChequeView>): ChequeDto {
  const { cheque } = view;
  return {
    id: cheque.id,
    bank: cheque.bank,
    number: cheque.number,
    dueDate: cheque.dueDate,
    status: cheque.status,
    branch: view.branch?.id ? view.branch : null,
    direction: cheque.direction,
    partyType: cheque.partyType,
    partyId: cheque.partyId,
    partyName: cheque.partyName,
    amountPaisa: cheque.amountPaisa,
    issueDate: cheque.issueDate,
    cashAccount: view.cashAccount?.id ? view.cashAccount : null,
    statusChangedAt: cheque.statusChangedAt?.toISOString() ?? null,
    statusNote: cheque.statusNote,
    supplierPaymentId: view.supplierPaymentId ?? null,
    createdAt: cheque.createdAt.toISOString(),
    updatedAt: cheque.updatedAt.toISOString(),
  };
}

async function loadVisible(context: AuthedContext, id: string) {
  const view = await chequesRepository.chequeView(db, id);
  if (!view || (view.cheque.branchId !== null && !isBranchVisible(context, view.cheque.branchId))) {
    throw notFound("Cheque");
  }
  return view;
}

export async function list(
  context: AuthedContext,
  query: Omit<ChequeFilters, "branchIds"> & {
    page: number;
    pageSize: number;
    sort: SortSpec<"dueDate" | "issueDate" | "createdAt" | "amountPaisa">;
    branchId?: string | undefined;
  },
): Promise<{ rows: ChequeDto[]; total: number }> {
  if (query.branchId) assertBranchInScope(context, query.branchId);
  const { rows, total } = await chequesRepository.listCheques(
    db,
    { ...query, branchIds: listBranchScope(context, query.branchId) },
    { ...pageWindow(query), sort: query.sort },
  );
  return { rows: rows.map(toChequeDto), total };
}

export async function get(context: AuthedContext, id: string): Promise<ChequeDto> {
  return toChequeDto(await loadVisible(context, id));
}

async function checkBankAccount(cashAccountId: string, branchId: string | null) {
  const account = await paymentsRepository.findCashAccount(db, cashAccountId);
  if (!account) throw notFound("Cash account");
  if (
    account.type !== "bank" ||
    !account.isActive ||
    (account.branchId !== null && account.branchId !== branchId)
  ) {
    throw ruleError(BUSINESS_RULES.PAYMENT_ACCOUNT_INVALID, "Choose a bank account in use", {
      field: "cashAccountId",
    });
  }
}

export async function create(
  context: AuthedContext,
  body: {
    readonly id: string;
    readonly direction: "issued" | "received";
    readonly partyType: "supplier" | "customer" | "other";
    readonly partyId: string | null;
    readonly partyName: string;
    readonly bank: string;
    readonly number: string;
    readonly amountPaisa: number;
    readonly issueDate: string;
    readonly dueDate: string;
    readonly cashAccountId: string | null;
    readonly note?: string | undefined;
  },
): Promise<{ cheque: ChequeDto; created: boolean }> {
  const branchId = context.branchId;
  if (!branchId) throw notFound("Branch");
  const existing = await chequesRepository.findCheque(db, body.id);
  if (existing) {
    if (existing.number !== body.number || existing.amountPaisa !== body.amountPaisa) {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "A different cheque has this id");
    }
    return { cheque: await get(context, body.id), created: false };
  }
  if (body.cashAccountId) await checkBankAccount(body.cashAccountId, branchId);
  try {
    await db.transaction(async (tx) => {
      const { note, ...fields } = body;
      await chequesRepository.insertCheque(tx, {
        ...fields,
        branchId,
        statusNote: note ?? null,
        createdBy: context.actor.id,
        updatedBy: context.actor.id,
      });
      await audit.record(tx, context, {
        action: "cheque.created",
        entityType: "cheque",
        entityId: body.id,
        branchId,
        after: fields,
      });
    });
  } catch (error) {
    if (isPgError(error, PG_ERROR.UNIQUE_VIOLATION, "cheques_direction_bank_number_uq")) {
      throw conflictError(CONFLICT_REASONS.DUPLICATE, "This cheque number is already recorded", {
        field: "number",
      });
    }
    throw error;
  }
  return { cheque: await get(context, body.id), created: true };
}

export async function updateStatus(
  context: AuthedContext,
  id: string,
  body: {
    readonly status: "cleared" | "bounced" | "cancelled";
    readonly cashAccountId?: string | undefined;
    readonly note?: string | undefined;
  },
): Promise<ChequeDto> {
  const view = await loadVisible(context, id);
  if (body.cashAccountId) await checkBankAccount(body.cashAccountId, view.cheque.branchId);
  await db.transaction(async (tx) => {
    const cheque = await chequesRepository.lockCheque(tx, id);
    if (!cheque) throw notFound("Cheque");
    if (cheque.status !== "pending") {
      throw ruleError(BUSINESS_RULES.CHEQUE_STATUS, `This cheque is already ${cheque.status}`, {
        status: cheque.status,
      });
    }
    const payment = await paymentsRepository.paymentOfCheque(tx, id);
    if (payment && body.cashAccountId && body.cashAccountId !== payment.cashAccountId) {
      throw ruleError(
        BUSINESS_RULES.PAYMENT_ACCOUNT_INVALID,
        "This cheque was paid from the account on its supplier payment",
        { field: "cashAccountId" },
      );
    }
    if (body.status === "cleared" && !cheque.cashAccountId && !body.cashAccountId) {
      throw ruleError(BUSINESS_RULES.PAYMENT_ACCOUNT_INVALID, "Choose the bank account", {
        field: "cashAccountId",
      });
    }
    await chequesRepository.setStatus(tx, id, {
      status: body.status,
      statusNote: body.note ?? null,
      updatedBy: context.actor.id,
      ...(body.cashAccountId ? { cashAccountId: body.cashAccountId } : {}),
    });
    if (payment && body.status !== "cleared") {
      const locked = await paymentsRepository.lockPayment(tx, payment.id);
      if (locked && !locked.voidedAt) {
        await voidLocked(
          tx,
          context,
          locked,
          `Cheque ${cheque.number} ${body.status}${body.note ? `: ${body.note}` : ""}`,
        );
      }
    }
    await audit.record(tx, context, {
      action: "cheque.status_changed",
      entityType: "cheque",
      entityId: id,
      branchId: cheque.branchId,
      before: { status: cheque.status },
      after: { status: body.status, cashAccountId: body.cashAccountId ?? cheque.cashAccountId },
      ...(body.note ? { reason: body.note } : {}),
    });
  });
  return get(context, id);
}

/**
 * PAY-01: paying suppliers. A payment debits the supplier ledger by its full amount and posts
 * one journal entry (docs/07 §12): the allocated part lowers accounts payable, the rest is an
 * advance to the supplier; the credit side is the cash account it was paid from. Advances are
 * applied to later bills with `allocate` (accounts payable against advances). A void credits the
 * supplier back and posts the exact opposite of where the payment stands at that moment.
 *
 * Cash from a till leaves through the payer's open drawer (a cash-out movement), so the shift's
 * expected cash stays right; cheques are written in the cheque register (PAY-06).
 */
import {
  addPaisa,
  BUSINESS_RULES,
  businessDateOf,
  CONFLICT_REASONS,
  formatBDT,
  paisa,
  subtractPaisa,
  SUPPLIER_PAYMENT_ACCOUNT_TYPES,
  type CreateSupplierPaymentBody,
  type SupplierPaymentDto,
  type SupplierPaymentListItemDto,
  type SupplierPaymentMethod,
  type SortSpec,
} from "@supershop/shared";
import { db, type Tx } from "../../db/client";
import { isPgError, PG_ERROR } from "../../db/errors";
import { AppError, conflictError, notFound, ruleError } from "../../lib/errors";
import { newId } from "../../lib/ids";
import { pageWindow } from "../../lib/pagination";
import type { AuthedContext, RequestContext } from "../../lib/request-context";
import * as posting from "../accounting/posting.service";
import * as withholdingRepository from "../finance/withholding.repository";
import * as withholding from "../finance/withholding.service";
import * as audit from "../audit/audit.service";
import { assertBranchInScope, isBranchVisible } from "../inventory/scope";
import { issueNumber } from "../org/number-series.service";
import { listBranchScope } from "../purchasing/common";
import { expectedCashOf, lockOpenShiftOf, recordCash } from "../shifts/shifts.service";
import * as supplierLedger from "../suppliers/supplier-ledger.service";
import * as chequesRepository from "./cheques.repository";
import * as paymentsRepository from "./supplier-payments.repository";
import type { PaymentView, SupplierPaymentRow } from "./supplier-payments.repository";

// ---------------------------------------------------------------------------------------------
// Views

function listItem(view: PaymentView): SupplierPaymentListItemDto {
  const { payment } = view;
  return {
    id: payment.id,
    number: payment.number,
    supplier: view.supplier,
    branch: view.branch,
    businessDate: payment.businessDate,
    method: payment.method,
    cashAccount: view.cashAccount,
    amountPaisa: payment.amountPaisa,
    allocatedPaisa: subtractPaisa(paisa(payment.amountPaisa), paisa(payment.unallocatedPaisa)),
    unallocatedPaisa: payment.unallocatedPaisa,
    reference: payment.reference,
    note: payment.note,
    cheque: view.cheque?.id ? view.cheque : null,
    createdBy: payment.createdBy ? { id: payment.createdBy, name: view.creatorName ?? "" } : null,
    createdAt: payment.createdAt.toISOString(),
    voidedAt: payment.voidedAt?.toISOString() ?? null,
    voidedBy: payment.voidedBy ? { id: payment.voidedBy, name: view.voiderName ?? "" } : null,
    voidReason: payment.voidReason,
    withheldPaisa: payment.withheldPaisa,
    paidPaisa: subtractPaisa(paisa(payment.amountPaisa), paisa(payment.withheldPaisa)),
  };
}

async function toDto(view: PaymentView): Promise<SupplierPaymentDto> {
  const allocations = await paymentsRepository.allocationsOf(db, view.payment.id);
  return {
    ...listItem(view),
    allocations: allocations.map((row) => ({
      id: row.id,
      goodsReceipt: row.receipt,
      amountPaisa: row.amountPaisa,
      createdAt: row.createdAt.toISOString(),
    })),
  };
}

/** The payable lines of a voided payment's withholdings, back on the debit side. */
async function withholdingReversal(
  tx: Tx,
  rows: readonly { readonly ruleId: string; readonly amountPaisa: number }[],
): Promise<posting.PostingLine[]> {
  const rules = await withholdingRepository.rulesById(
    tx,
    rows.map((row) => row.ruleId),
  );
  return rows.map((row) => {
    const rule = rules.find((candidate) => candidate.id === row.ruleId);
    if (!rule) throw notFound("Withholding rule");
    return { account: { id: rule.payableAccountId }, debitPaisa: row.amountPaisa };
  });
}

async function loadVisible(context: AuthedContext, id: string): Promise<PaymentView> {
  const view = await paymentsRepository.paymentView(db, id);
  if (!view || !isBranchVisible(context, view.payment.branchId)) throw notFound("Supplier payment");
  return view;
}

export async function list(
  context: AuthedContext,
  query: {
    page: number;
    pageSize: number;
    sort: SortSpec<"businessDate" | "createdAt" | "number" | "amountPaisa">;
    q?: string | undefined;
    supplierId?: string | undefined;
    branchId?: string | undefined;
    method?: SupplierPaymentMethod | undefined;
    state: "all" | "active" | "voided" | "advance";
    from?: string | undefined;
    to?: string | undefined;
  },
): Promise<{ rows: SupplierPaymentListItemDto[]; total: number }> {
  if (query.branchId) assertBranchInScope(context, query.branchId);
  const { rows, total } = await paymentsRepository.listPayments(
    db,
    { ...query, branchIds: listBranchScope(context, query.branchId) },
    { ...pageWindow(query), sort: query.sort },
  );
  return { rows: rows.map(listItem), total };
}

export async function get(context: AuthedContext, id: string): Promise<SupplierPaymentDto> {
  return toDto(await loadVisible(context, id));
}

// ---------------------------------------------------------------------------------------------
// Allocation

interface AllocationInput {
  readonly goodsReceiptId: string;
  readonly amountPaisa: number;
}

/**
 * Checks allocations against the bills (locked): posted, the payment's supplier and branch, and
 * no more than each bill's open amount. Returns their total.
 */
async function checkAllocations(
  tx: Tx,
  payment: { supplierId: string; branchId: string },
  allocations: readonly AllocationInput[],
): Promise<number> {
  if (allocations.length === 0) return 0;
  const ids = allocations.map((allocation) => allocation.goodsReceiptId);
  const bills = new Map((await paymentsRepository.lockReceipts(tx, ids)).map((r) => [r.id, r]));
  const settled = await paymentsRepository.billSettlements(tx, ids);
  for (const allocation of allocations) {
    const bill = bills.get(allocation.goodsReceiptId);
    if (!bill || bill.status !== "posted") {
      throw ruleError(BUSINESS_RULES.ALLOCATION_INVALID, "Choose a posted bill", {
        goodsReceiptId: allocation.goodsReceiptId,
      });
    }
    // SRM-09: a consignment receipt owes nothing; its sales are billed by settlement.
    if (bill.consignment) {
      throw ruleError(
        BUSINESS_RULES.ALLOCATION_INVALID,
        `Receipt ${bill.number ?? ""} is consignment stock, not a bill`,
        { goodsReceiptId: bill.id },
      );
    }
    if (bill.supplierId !== payment.supplierId || bill.branchId !== payment.branchId) {
      throw ruleError(
        BUSINESS_RULES.ALLOCATION_INVALID,
        `Bill ${bill.number ?? ""} is not this supplier's bill at this branch`,
        { goodsReceiptId: bill.id },
      );
    }
    const done = settled.get(bill.id) ?? { returnedPaisa: 0, paidPaisa: 0 };
    const open = subtractPaisa(
      paisa(bill.totalPaisa),
      addPaisa(paisa(done.returnedPaisa), paisa(done.paidPaisa)),
    );
    if (allocation.amountPaisa > open) {
      throw ruleError(
        BUSINESS_RULES.ALLOCATION_INVALID,
        `Bill ${bill.number ?? ""} has only ${formatBDT(paisa(Math.max(open, 0)))} left to pay`,
        { goodsReceiptId: bill.id, openPaisa: Math.max(open, 0) },
      );
    }
  }
  return addPaisa(...allocations.map((allocation) => paisa(allocation.amountPaisa)));
}

// ---------------------------------------------------------------------------------------------
// Create

async function checkCashAccount(
  tx: Tx,
  method: SupplierPaymentMethod,
  cashAccountId: string,
  branchId: string,
) {
  const account = await paymentsRepository.findCashAccount(tx, cashAccountId);
  if (!account) throw notFound("Cash account");
  const allowed = SUPPLIER_PAYMENT_ACCOUNT_TYPES[method];
  if (!account.isActive || !allowed.includes(account.type)) {
    throw ruleError(
      BUSINESS_RULES.PAYMENT_ACCOUNT_INVALID,
      `Pay by ${method} from a ${allowed.join(" or ")} account that is in use`,
      { field: "cashAccountId" },
    );
  }
  if (account.branchId !== null && account.branchId !== branchId) {
    throw ruleError(
      BUSINESS_RULES.PAYMENT_ACCOUNT_INVALID,
      "That cash account belongs to another branch",
      { field: "cashAccountId" },
    );
  }
  // Tills and safes are always a branch's own.
  if (account.branchId === null && (account.type === "till" || account.type === "safe")) {
    throw ruleError(BUSINESS_RULES.PAYMENT_ACCOUNT_INVALID, "Choose this branch's till or safe", {
      field: "cashAccountId",
    });
  }
  return account;
}

function journalLinesFor(
  amountPaisa: number,
  allocatedPaisa: number,
  ledgerAccountId: string,
  withheld: readonly withholding.PlannedWithholding[] = [],
): posting.PostingLine[] {
  const withheldPaisa = addPaisa(paisa(0), ...withheld.map((line) => paisa(line.amountPaisa)));
  return [
    { account: "accounts_payable", debitPaisa: allocatedPaisa },
    { account: "supplier_advances", debitPaisa: amountPaisa - allocatedPaisa },
    // FIN-08: the cash paid is what is settled less what is withheld for the government.
    {
      account: { id: ledgerAccountId },
      creditPaisa: subtractPaisa(paisa(amountPaisa), withheldPaisa),
    },
    ...withheld.map((line) => ({
      account: { id: line.rule.payableAccountId },
      creditPaisa: line.amountPaisa,
      memo: `${line.rule.type.toUpperCase()} withheld`,
    })),
  ];
}

export async function create(
  context: AuthedContext,
  body: CreateSupplierPaymentBody & {
    readonly allocations: readonly AllocationInput[];
  },
): Promise<{ payment: SupplierPaymentDto; created: boolean }> {
  const branchId = context.branchId;
  if (!branchId) throw notFound("Branch");
  const existing = await paymentsRepository.findPayment(db, body.id);
  if (existing) {
    if (existing.supplierId !== body.supplierId || existing.amountPaisa !== body.amountPaisa) {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "A different payment has this id");
    }
    return { payment: await get(context, existing.id), created: false };
  }
  const today = businessDateOf(new Date());
  const businessDate = body.businessDate ?? today;
  if (businessDate > today) {
    throw new AppError("VALIDATION_FAILED", "Check the highlighted fields", [
      { path: "businessDate", message: "A payment cannot be dated in the future" },
    ]);
  }

  try {
    await db.transaction(async (tx) => {
      const supplier = await paymentsRepository.findSupplier(tx, body.supplierId);
      if (!supplier) throw notFound("Supplier");
      const account = await checkCashAccount(tx, body.method, body.cashAccountId, branchId);
      if (account.type === "till" && businessDate !== today) {
        throw ruleError(
          BUSINESS_RULES.PAYMENT_ACCOUNT_INVALID,
          "Cash from a till is paid today, from your open drawer",
          { field: "businessDate" },
        );
      }
      const allocatedPaisa = await checkAllocations(
        tx,
        { supplierId: supplier.id, branchId },
        body.allocations,
      );
      if (allocatedPaisa > body.amountPaisa) {
        throw ruleError(
          BUSINESS_RULES.ALLOCATION_INVALID,
          "The bills add up to more than the payment",
          { allocatedPaisa, amountPaisa: body.amountPaisa },
        );
      }

      const withheld = await withholding.planForPayment(tx, {
        ruleIds: body.withholdingRuleIds ?? [],
        supplierId: supplier.id,
        branchId,
        method: body.method,
        amountPaisa: body.amountPaisa,
        businessDate,
      });
      const withheldPaisa = addPaisa(paisa(0), ...withheld.map((line) => paisa(line.amountPaisa)));
      const paidPaisa = subtractPaisa(paisa(body.amountPaisa), withheldPaisa);
      const number = await issueNumber(tx, { branchId, docType: "supplier_payment", businessDate });
      let chequeId: string | null = null;
      if (body.cheque) {
        chequeId = newId();
        await chequesRepository.insertCheque(tx, {
          id: chequeId,
          branchId,
          direction: "issued",
          partyType: "supplier",
          partyId: supplier.id,
          partyName: supplier.name,
          bank: body.cheque.bank,
          number: body.cheque.number,
          amountPaisa: paidPaisa,
          issueDate: body.cheque.issueDate ?? businessDate,
          dueDate: body.cheque.dueDate,
          cashAccountId: account.id,
          createdBy: context.actor.id,
          updatedBy: context.actor.id,
        });
      }
      await paymentsRepository.insertPayment(tx, {
        id: body.id,
        number,
        supplierId: supplier.id,
        branchId,
        businessDate,
        method: body.method,
        cashAccountId: account.id,
        amountPaisa: body.amountPaisa,
        unallocatedPaisa: body.amountPaisa - allocatedPaisa,
        withheldPaisa,
        reference: body.reference ?? null,
        chequeId,
        note: body.note ?? null,
        createdBy: context.actor.id,
      });
      await paymentsRepository.insertAllocations(
        tx,
        body.allocations.map((allocation) => ({
          id: newId(),
          supplierPaymentId: body.id,
          goodsReceiptId: allocation.goodsReceiptId,
          amountPaisa: allocation.amountPaisa,
        })),
      );

      if (account.type === "till") {
        const shift = await lockOpenShiftOf(tx, context.actor.id);
        if (shift.branchId !== branchId) {
          throw ruleError(BUSINESS_RULES.SHIFT_NOT_OPEN, "Open a shift at this branch first");
        }
        const inDrawer = await expectedCashOf(tx, shift.id);
        if (inDrawer < paidPaisa) {
          throw ruleError(
            BUSINESS_RULES.CASH_INSUFFICIENT,
            `The drawer holds only ${formatBDT(paisa(inDrawer))}`,
            { expectedCashPaisa: inDrawer },
          );
        }
        await recordCash(tx, {
          shift,
          type: "cash_out",
          amountPaisa: -paidPaisa,
          refType: "supplier_payment",
          refId: body.id,
          reason: `Supplier payment ${number} to ${supplier.name}`,
          createdBy: context.actor.id,
        });
      }

      await supplierLedger.post(tx, context, {
        supplierId: supplier.id,
        branchId,
        businessDate,
        type: allocatedPaisa === 0 ? "advance" : "payment",
        refType: "supplier_payment",
        refId: body.id,
        debitPaisa: paisa(body.amountPaisa),
        note: number,
      });
      await posting.post(tx, context, {
        sourceType: "supplier_payment",
        sourceId: body.id,
        businessDate,
        branchId,
        memo: `${number} · ${supplier.name}`,
        lines: journalLinesFor(body.amountPaisa, allocatedPaisa, account.ledgerAccountId, withheld),
      });
      await withholding.recordForPayment(
        tx,
        context,
        {
          id: body.id,
          supplierId: supplier.id,
          branchId,
          businessDate,
          amountPaisa: body.amountPaisa,
        },
        withheld,
      );
      await audit.record(tx, context, {
        action: "supplier_payment.created",
        entityType: "supplier_payment",
        entityId: body.id,
        branchId,
        after: {
          number,
          supplierId: supplier.id,
          method: body.method,
          cashAccountId: account.id,
          amountPaisa: body.amountPaisa,
          allocatedPaisa,
          withheldPaisa,
          businessDate,
          chequeId,
        },
      });
    });
  } catch (error) {
    if (isPgError(error, PG_ERROR.UNIQUE_VIOLATION, "cheques_direction_bank_number_uq")) {
      throw conflictError(CONFLICT_REASONS.DUPLICATE, "This cheque number is already recorded", {
        field: "cheque.number",
      });
    }
    if (isPgError(error, PG_ERROR.UNIQUE_VIOLATION, "supplier_payments_pkey")) {
      return create(context, body);
    }
    throw error;
  }
  return { payment: await get(context, body.id), created: true };
}

// ---------------------------------------------------------------------------------------------
// Allocate an advance

export async function allocate(
  context: AuthedContext,
  id: string,
  body: { readonly allocations: readonly AllocationInput[] },
): Promise<SupplierPaymentDto> {
  const view = await loadVisible(context, id);
  await db.transaction(async (tx) => {
    const payment = await paymentsRepository.lockPayment(tx, id);
    if (!payment) throw notFound("Supplier payment");
    if (payment.voidedAt) {
      throw ruleError(BUSINESS_RULES.PAYMENT_VOIDED, "This payment was voided");
    }
    const already = await paymentsRepository.existingAllocationPairs(
      tx,
      id,
      body.allocations.map((allocation) => allocation.goodsReceiptId),
    );
    if (already.size > 0) {
      throw ruleError(
        BUSINESS_RULES.ALLOCATION_INVALID,
        "This payment is already applied to one of these bills",
        { goodsReceiptIds: [...already] },
      );
    }
    const total = await checkAllocations(tx, payment, body.allocations);
    if (total > payment.unallocatedPaisa) {
      throw ruleError(
        BUSINESS_RULES.ALLOCATION_INVALID,
        `Only ${formatBDT(paisa(payment.unallocatedPaisa))} of this payment is left to apply`,
        { unallocatedPaisa: payment.unallocatedPaisa },
      );
    }
    const rows = body.allocations.map((allocation) => ({
      id: newId(),
      supplierPaymentId: id,
      goodsReceiptId: allocation.goodsReceiptId,
      amountPaisa: allocation.amountPaisa,
    }));
    await paymentsRepository.insertAllocations(tx, rows);
    const remaining = payment.unallocatedPaisa - total;
    await paymentsRepository.setUnallocated(tx, id, remaining);
    const today = businessDateOf(new Date());
    const first = rows[0];
    if (!first) throw notFound("Bill");
    await posting.post(tx, context, {
      sourceType: "supplier_payment_allocation",
      sourceId: first.id,
      businessDate: today,
      branchId: payment.branchId,
      memo: `${payment.number} applied to bills`,
      lines: [
        { account: "accounts_payable", debitPaisa: total },
        { account: "supplier_advances", creditPaisa: total },
      ],
    });
    await audit.record(tx, context, {
      action: "supplier_payment.allocated",
      entityType: "supplier_payment",
      entityId: id,
      branchId: payment.branchId,
      before: { unallocatedPaisa: payment.unallocatedPaisa },
      after: { unallocatedPaisa: remaining, allocations: body.allocations },
    });
  });
  return get(context, view.payment.id);
}

// ---------------------------------------------------------------------------------------------
// Void

/**
 * Voids a payment inside the caller's transaction (the caller holds the payment lock): the
 * supplier is owed the amount again, the journal posts the opposite of where the payment stands,
 * and till cash goes back into the voiding user's open drawer at the branch.
 */
export async function voidLocked(
  tx: Tx,
  context: RequestContext & { readonly actor: { readonly id: string } | null },
  payment: SupplierPaymentRow,
  reason: string,
): Promise<void> {
  if (payment.voidedAt) throw ruleError(BUSINESS_RULES.PAYMENT_VOIDED, "Already voided");
  // FIN-08: money deposited with the government does not come back with a void.
  const withheld = await withholding.ofPayment(tx, payment.id);
  if (withheld.deposited) {
    throw ruleError(
      BUSINESS_RULES.WITHHOLDING_DEPOSITED,
      "Withholding from this payment is already deposited; record a refund instead",
    );
  }
  const paidPaisa = subtractPaisa(paisa(payment.amountPaisa), paisa(payment.withheldPaisa));
  const today = businessDateOf(new Date());
  const account = await paymentsRepository.findCashAccount(tx, payment.cashAccountId);
  if (!account) throw notFound("Cash account");
  const actorId = context.actor?.id ?? null;
  if (account.type === "till") {
    if (!actorId) throw ruleError(BUSINESS_RULES.SHIFT_NOT_OPEN, "Open a shift first");
    const shift = await lockOpenShiftOf(tx, actorId);
    if (shift.branchId !== payment.branchId) {
      throw ruleError(BUSINESS_RULES.SHIFT_NOT_OPEN, "Open a shift at the payment's branch first");
    }
    await recordCash(tx, {
      shift,
      type: "cash_in",
      amountPaisa: paidPaisa,
      refType: "supplier_payment_void",
      refId: payment.id,
      reason: `Voided supplier payment ${payment.number}`,
      createdBy: actorId,
    });
  }
  await withholdingRepository.markVoided(tx, payment.id);
  await paymentsRepository.markVoided(tx, payment.id, {
    voidedAt: new Date(),
    voidedBy: actorId,
    voidReason: reason,
  });
  await supplierLedger.post(tx, context, {
    supplierId: payment.supplierId,
    branchId: payment.branchId,
    businessDate: today,
    type: "adjustment",
    refType: "supplier_payment",
    refId: payment.id,
    creditPaisa: paisa(payment.amountPaisa),
    note: `Void of ${payment.number}: ${reason}`,
  });
  const allocatedPaisa = payment.amountPaisa - payment.unallocatedPaisa;
  await posting.post(tx, context, {
    sourceType: "supplier_payment_void",
    sourceId: payment.id,
    businessDate: today,
    branchId: payment.branchId,
    memo: `Void of ${payment.number}`,
    lines: [
      { account: { id: account.ledgerAccountId }, debitPaisa: paidPaisa },
      ...(await withholdingReversal(tx, withheld.rows)),
      { account: "accounts_payable", creditPaisa: allocatedPaisa },
      { account: "supplier_advances", creditPaisa: payment.unallocatedPaisa },
    ],
  });
  await audit.record(tx, context, {
    action: "supplier_payment.voided",
    entityType: "supplier_payment",
    entityId: payment.id,
    branchId: payment.branchId,
    before: { voidedAt: null },
    after: { amountPaisa: payment.amountPaisa, allocatedPaisa },
    reason,
  });
}

export async function voidPayment(
  context: AuthedContext,
  id: string,
  body: { readonly reason: string },
): Promise<SupplierPaymentDto> {
  await loadVisible(context, id);
  await db.transaction(async (tx) => {
    const payment = await paymentsRepository.lockPayment(tx, id);
    if (!payment) throw notFound("Supplier payment");
    if (payment.voidedAt) {
      throw ruleError(BUSINESS_RULES.PAYMENT_VOIDED, "This payment was voided already");
    }
    if (payment.chequeId) {
      const cheque = await chequesRepository.lockCheque(tx, payment.chequeId);
      if (!cheque || cheque.status !== "pending") {
        throw ruleError(
          BUSINESS_RULES.CHEQUE_STATUS,
          "The cheque has cleared; record a refund from the supplier instead",
        );
      }
      await chequesRepository.setStatus(tx, cheque.id, {
        status: "cancelled",
        statusNote: body.reason,
        updatedBy: context.actor.id,
      });
    }
    await voidLocked(tx, context, payment, body.reason);
  });
  return get(context, id);
}

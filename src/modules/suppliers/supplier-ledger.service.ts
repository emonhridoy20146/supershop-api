/**
 * The supplier ledger: the only code that writes `supplier_ledger` and `supplier_balances`
 * (docs/03-database.md §3.2). `post()` runs inside the caller's transaction, so a document, its
 * ledger entry, the cached balance and the audit row commit together.
 *
 * Credit raises what is owed to the supplier (purchases), debit lowers it (payments, returns).
 * A negative balance means the supplier owes us (advances, returns after payment).
 */
import {
  addPaisa,
  BUSINESS_RULES,
  MAX_AMOUNT_PAISA,
  paisa,
  subtractPaisa,
  type Paisa,
  type SupplierLedgerDto,
  type SupplierLedgerEntryDto,
  type SupplierLedgerType,
} from "@supershop/shared";
import { db, type Tx } from "../../db/client";
import { notFound, ruleError } from "../../lib/errors";
import { newId } from "../../lib/ids";
import { pageWindow } from "../../lib/pagination";
import type { AuthedContext, RequestContext } from "../../lib/request-context";
import * as ledgerRepository from "./supplier-ledger.repository";
import type { SupplierLedgerRow } from "./supplier-ledger.repository";

/**
 * The documents that post to the supplier ledger. A reversal is its own document (docs/07 §13),
 * so it posts under its own reference, never under the reference of what it reverses.
 */
export const SUPPLIER_LEDGER_REF_TYPES = [
  "supplier",
  "goods_receipt",
  "purchase_return",
  "supplier_payment",
  "debit_note",
  "consignment_settlement",
  "landed_cost",
  "fixed_asset",
  "lease_month",
  "lease_change",
  "advance_tax",
  // ADS-02 (D-225): an ad bill to the supplier, and its cancellation.
  "ad_bill",
  "ad_bill_cancel",
] as const;
export type SupplierLedgerRefType = (typeof SUPPLIER_LEDGER_REF_TYPES)[number];

/** Exactly one side: a debit lowers what is owed, a credit raises it. */
export type SupplierLedgerAmount =
  | { readonly debitPaisa: Paisa; readonly creditPaisa?: undefined }
  | { readonly creditPaisa: Paisa; readonly debitPaisa?: undefined };

export type SupplierLedgerPost = SupplierLedgerAmount & {
  readonly supplierId: string;
  /** The branch of the document; `null` for company-level entries (opening balance). */
  readonly branchId: string | null;
  readonly businessDate: string;
  readonly type: SupplierLedgerType;
  readonly refType: SupplierLedgerRefType;
  readonly refId: string;
  readonly note?: string | null;
};

/** No document may be dated on or before the period lock (docs/07-business-rules.md §13). */
async function assertPeriodOpen(tx: Tx, businessDate: string): Promise<void> {
  const lockDate = await ledgerRepository.periodLockDate(tx);
  if (lockDate !== null && businessDate <= lockDate) {
    throw ruleError(
      BUSINESS_RULES.PERIOD_LOCKED,
      `The books are closed up to ${lockDate}; use a date after it`,
      { periodLockDate: lockDate, businessDate },
    );
  }
}

function sidesOf(entry: SupplierLedgerAmount): { debitPaisa: Paisa; creditPaisa: Paisa } {
  const debitPaisa = entry.debitPaisa ?? paisa(0);
  const creditPaisa = entry.creditPaisa ?? paisa(0);
  if ((entry.debitPaisa === undefined) === (entry.creditPaisa === undefined)) {
    throw new Error("a supplier ledger entry has exactly one side: debit or credit");
  }
  for (const amount of [debitPaisa, creditPaisa]) {
    if (!Number.isSafeInteger(amount) || amount < 0 || amount > MAX_AMOUNT_PAISA) {
      throw new Error("a supplier ledger amount is a whole number of paisa from 0 to the maximum");
    }
  }
  return { debitPaisa, creditPaisa };
}

/**
 * Posts one entry to a supplier's ledger inside the caller's transaction and returns it.
 *
 * - Locks the supplier's cached balance `FOR UPDATE` (creating it on the first post), so entries
 *   of one supplier are written one at a time and `balance_after_paisa` is the running balance.
 * - Idempotent per `(type, refType, refId)`: a document that is retried gets the entry it already
 *   posted, and nothing new is written.
 * - Refuses a business date on or before the period lock (`PERIOD_LOCKED`).
 *
 * The caller writes the audit row of its document after this call (the audit row is the last
 * write of a transaction).
 */
export async function post(
  tx: Tx,
  context: RequestContext,
  entry: SupplierLedgerPost,
): Promise<SupplierLedgerRow> {
  const { debitPaisa, creditPaisa } = sidesOf(entry);
  const balance = await ledgerRepository.lockBalance(tx, entry.supplierId);

  const existing = await ledgerRepository.findEntryByRef(
    tx,
    entry.type,
    entry.refType,
    entry.refId,
  );
  if (existing) {
    if (
      existing.supplierId !== entry.supplierId ||
      existing.debitPaisa !== debitPaisa ||
      existing.creditPaisa !== creditPaisa
    ) {
      throw new Error(
        `supplier ledger: ${entry.refType} ${entry.refId} already posted a different ${entry.type} entry`,
      );
    }
    return existing;
  }

  await assertPeriodOpen(tx, entry.businessDate);
  const balanceAfterPaisa = subtractPaisa(
    addPaisa(paisa(balance.balancePaisa), creditPaisa),
    debitPaisa,
  );
  const row = await ledgerRepository.insertEntry(tx, {
    id: newId(),
    supplierId: entry.supplierId,
    branchId: entry.branchId,
    businessDate: entry.businessDate,
    type: entry.type,
    refType: entry.refType,
    refId: entry.refId,
    debitPaisa,
    creditPaisa,
    balanceAfterPaisa,
    note: entry.note ?? null,
    createdBy: context.actor?.id ?? null,
  });
  await ledgerRepository.setBalance(tx, entry.supplierId, balanceAfterPaisa);
  return row;
}

type StatementRow = Awaited<ReturnType<typeof ledgerRepository.statementEntries>>[number];

function documentNumber(row: StatementRow): string | null {
  if (row.refType === "goods_receipt") return row.goodsReceiptNumber;
  if (row.refType === "purchase_return") return row.purchaseReturnNumber;
  if (row.refType === "supplier_payment") return row.supplierPaymentNumber;
  return null;
}

export function toEntryDto(row: StatementRow): SupplierLedgerEntryDto {
  return {
    id: row.id,
    businessDate: row.businessDate,
    type: row.type,
    branch: row.branchId && row.branchCode ? { id: row.branchId, code: row.branchCode } : null,
    ref:
      row.refType && row.refId
        ? { type: row.refType, id: row.refId, number: documentNumber(row) }
        : null,
    debitPaisa: row.debitPaisa,
    creditPaisa: row.creditPaisa,
    balanceAfterPaisa: row.runningPaisa,
    note: row.note,
    createdAt: row.createdAt.toISOString(),
  };
}

/**
 * A supplier's statement for a date range (PUR-01): opening balance, the entries oldest first
 * with their running balance, closing balance. Company-wide users see the whole account; a
 * branch-scoped user sees the entries, and the balances, of their own branches only.
 */
export async function statement(
  context: AuthedContext,
  supplierId: string,
  query: { from?: string | undefined; to?: string | undefined; page: number; pageSize: number },
): Promise<{ ledger: SupplierLedgerDto; total: number }> {
  const supplier = await ledgerRepository.findSupplierRef(db, supplierId);
  if (!supplier) throw notFound("Supplier");
  const range = { supplierId, scope: context.actor.branchIds, from: query.from, to: query.to };
  const [totals, rows] = await Promise.all([
    ledgerRepository.statementTotals(db, range),
    ledgerRepository.statementEntries(db, range, pageWindow(query)),
  ]);
  return {
    ledger: {
      supplier,
      openingBalancePaisa: totals.openingPaisa,
      closingBalancePaisa: totals.closingPaisa,
      entries: rows.map(toEntryDto),
    },
    total: totals.total,
  };
}

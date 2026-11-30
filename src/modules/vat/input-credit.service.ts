/**
 * VAT-15/16: the input-credit tracker and VAT adjustments.
 *
 * A purchase's input VAT is claimed when it is posted only with a Mushak-6.3 and a valid supplier
 * BIN (PUR-11). The tracker shows every posted purchase with VAT and where its credit stands:
 * claimed; claimed but a large bill not yet paid through a bank (at risk); taken back; blocked
 * (no 6.3, BIN missing or not matching); claimable late; claimed late; past the claim deadline.
 *
 * A bill above `vat.bankPaymentThresholdPaisa` must be paid through a bank, cheque or MFS within
 * `vat.bankPaymentDays`; the daily check posts an increasing adjustment (Dr input-VAT adjustments
 * / Cr input VAT) for each claimed bill that was not. A purchase blocked only for want of its
 * 6.3 can be claimed late, up to `vat.inputClaimMonths` tax periods after the invoice month, as a
 * decreasing adjustment (Dr input VAT / Cr input-VAT adjustments). Each is numbered, audited and
 * immutable, and dated the day it is posted, so it falls in that month's return.
 */
import {
  addBusinessDays,
  addPaisa,
  BUSINESS_RULES,
  businessDateOf,
  CONFLICT_REASONS,
  inputClaimDeadline,
  paisa,
  subtractPaisa,
  type InputCreditProblem,
  type InputCreditRowDto,
  type InputCreditStatus,
  type InputCreditTotalsDto,
  type SortSpec,
  type StatutoryKey,
  type VatAdjustmentDto,
} from "@supershop/shared";
import { db, type DbOrTx } from "../../db/client";
import { AppError, conflictError, notFound, ruleError } from "../../lib/errors";
import { newId } from "../../lib/ids";
import { pageWindow } from "../../lib/pagination";
import { systemContext, type AuthedContext, type RequestContext } from "../../lib/request-context";
import * as posting from "../accounting/posting.service";
import * as audit from "../audit/audit.service";
import { assertBranchInScope, isBranchVisible } from "../inventory/scope";
import { notify } from "../notifications/notify";
import { issueNumber } from "../org/number-series.service";
import { getSetting } from "../org/settings.service";
import { listBranchScope } from "../purchasing/common";
import { statutoryValue } from "../statutory/statutory.service";
import * as creditRepository from "./input-credit.repository";
import type { InputCreditSourceRow, VatAdjustmentView } from "./input-credit.repository";

const BANK_METHODS = new Set(["bank", "cheque", "mfs"]);

/** Statutory values and settings looked up once per date and branch. */
class Lookups {
  private readonly values = new Map<string, number>();
  private readonly recoverable = new Map<string, boolean>();

  constructor(private readonly database: DbOrTx) {}

  async statutory(key: StatutoryKey, date: string): Promise<number> {
    const cacheKey = `${key}@${date}`;
    const cached = this.values.get(cacheKey);
    if (cached !== undefined) return cached;
    const value = await statutoryValue(key, date, this.database);
    this.values.set(cacheKey, value);
    return value;
  }

  async isRecoverable(branchId: string): Promise<boolean> {
    const cached = this.recoverable.get(branchId);
    if (cached !== undefined) return cached;
    const value = await getSetting("purchasing.inputVatRecoverable", branchId, this.database);
    this.recoverable.set(branchId, value);
    return value;
  }
}

/** The date a claim deadline counts from: the VAT invoice, else the supplier's bill, else posting. */
const invoiceDateOf = (row: InputCreditSourceRow) =>
  row.mushak_date ?? row.supplier_invoice_date ?? row.business_date;

async function evaluate(
  row: InputCreditSourceRow,
  today: string,
  lookups: Lookups,
): Promise<InputCreditRowDto> {
  const vat = paisa(Number(row.vat));
  const returnedVat = paisa(Number(row.returned_vat));
  const total = paisa(Number(row.total));
  const lateClaim = row.adjustments.find((adjustment) => adjustment.reason === "late_claim");
  const takenBack = row.adjustments.find((adjustment) => adjustment.kind === "increasing");
  const claimed = row.vat_claimable || lateClaim !== undefined;

  // VAT-15: the bank-payment rule, at the threshold and days in force on the purchase date.
  const threshold = await lookups.statutory("vat.bankPaymentThresholdPaisa", row.business_date);
  const required = total > threshold;
  const dueDate = required
    ? addBusinessDays(
        row.business_date,
        await lookups.statutory("vat.bankPaymentDays", row.business_date),
      )
    : null;
  const requiredPaisa = subtractPaisa(total, paisa(Number(row.returned_total)));
  let bankPaid = paisa(0);
  let otherPaid = paisa(0);
  for (const payment of row.payments) {
    if (BANK_METHODS.has(payment.method) && (dueDate === null || payment.date <= dueDate)) {
      bankPaid = addPaisa(bankPaid, paisa(payment.amount));
    } else {
      otherPaid = addPaisa(otherPaid, paisa(payment.amount));
    }
  }
  const bankSatisfied = !required || bankPaid >= requiredPaisa;

  const claimDeadline = inputClaimDeadline(
    invoiceDateOf(row),
    await lookups.statutory("vat.inputClaimMonths", invoiceDateOf(row)),
  );
  const problems: InputCreditProblem[] = [];
  let status: InputCreditStatus;
  if (takenBack) {
    status = "taken_back";
    problems.push("bank_payment_missing");
  } else if (claimed) {
    if (!bankSatisfied && dueDate !== null) {
      status = "at_risk";
      problems.push(dueDate < today ? "bank_payment_missing" : "bank_payment_due");
    } else {
      status = lateClaim ? "late_claimed" : "claimed";
    }
  } else {
    if (row.mushak_no === null) problems.push("no_mushak");
    if (row.supplier_bin_status === "missing") problems.push("bin_missing");
    if (row.supplier_bin_status === "mismatch") problems.push("bin_mismatch");
    const recoverable = await lookups.isRecoverable(row.branch_id);
    if (!recoverable || problems.length === 0) {
      problems.push("not_recoverable");
      status = "not_recoverable";
    } else if (problems.length === 1 && problems[0] === "no_mushak") {
      status = today <= claimDeadline ? "claimable_late" : "expired";
    } else {
      status = "blocked";
    }
  }
  return {
    goodsReceipt: { id: row.id, number: row.number, businessDate: row.business_date },
    branch: { id: row.branch_id, code: row.branch_code, name: row.branch_name },
    supplier: { id: row.supplier_id, code: row.supplier_code, name: row.supplier_name },
    supplierInvoiceNo: row.supplier_invoice_no,
    mushakNo: row.mushak_no,
    mushakDate: row.mushak_date,
    supplierBin: row.supplier_bin,
    binStatus: row.supplier_bin_status,
    totalPaisa: total,
    vatPaisa: vat,
    claimedVatPaisa:
      claimed && !takenBack && vat > returnedVat ? subtractPaisa(vat, returnedVat) : 0,
    status,
    problems,
    claimDeadline,
    bankPayment: {
      required,
      dueDate,
      bankPaidPaisa: bankPaid,
      otherPaidPaisa: otherPaid,
      requiredPaisa: required ? requiredPaisa : 0,
    },
    adjustments: row.adjustments.map((adjustment) => ({
      ...adjustment,
      vatPaisa: Number(adjustment.vatPaisa),
    })),
  };
}

/** The tracker looks back a year by default. */
function defaultFrom(today: string): string {
  return `${Number(today.slice(0, 4)) - 1}${today.slice(4, 8)}01`;
}

export async function tracker(
  context: AuthedContext,
  query: {
    page: number;
    pageSize: number;
    sort: SortSpec<"businessDate">;
    branchId?: string | undefined;
    from?: string | undefined;
    to?: string | undefined;
    status?: InputCreditStatus | undefined;
  },
): Promise<{ rows: InputCreditRowDto[]; total: number; totals: InputCreditTotalsDto }> {
  if (query.branchId) assertBranchInScope(context, query.branchId);
  const today = businessDateOf(new Date());
  const sources = await creditRepository.inputCreditSources(db, {
    branchIds: listBranchScope(context, query.branchId),
    from: query.from ?? defaultFrom(today),
    to: query.to ?? today,
  });
  const lookups = new Lookups(db);
  const all: InputCreditRowDto[] = [];
  for (const row of sources) all.push(await evaluate(row, today, lookups));
  const rows = query.status ? all.filter((row) => row.status === query.status) : all;
  if (query.sort.direction === "asc") rows.reverse();
  const sum = (
    pick: (row: InputCreditRowDto) => number,
    filter: (row: InputCreditRowDto) => boolean,
  ) => addPaisa(...rows.filter(filter).map((row) => paisa(pick(row))));
  const window = pageWindow(query);
  return {
    rows: rows.slice(window.offset, window.offset + window.limit),
    total: rows.length,
    totals: {
      claimedVatPaisa: sum(
        (row) => row.claimedVatPaisa,
        () => true,
      ),
      atRiskVatPaisa: sum(
        (row) => row.claimedVatPaisa,
        (row) => row.status === "at_risk",
      ),
      blockedVatPaisa: sum(
        (row) => row.vatPaisa,
        (row) => ["blocked", "claimable_late", "expired"].includes(row.status),
      ),
      takenBackVatPaisa: addPaisa(
        ...rows.flatMap((row) =>
          row.adjustments
            .filter((adjustment) => adjustment.kind === "increasing")
            .map((adjustment) => paisa(adjustment.vatPaisa)),
        ),
      ),
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Adjustments

function adjustmentDto(view: VatAdjustmentView): VatAdjustmentDto {
  const { adjustment } = view;
  return {
    id: adjustment.id,
    number: adjustment.number,
    kind: adjustment.kind,
    reason: adjustment.reason,
    branch: view.branch,
    businessDate: adjustment.businessDate,
    goodsReceipt: { id: adjustment.goodsReceiptId, number: view.receiptNumber },
    supplier: view.supplier,
    vatPaisa: adjustment.vatPaisa,
    mushakNo: adjustment.mushakNo,
    mushakDate: adjustment.mushakDate,
    note: adjustment.note,
    journalEntryId: adjustment.journalEntryId,
    createdBy: adjustment.createdBy
      ? { id: adjustment.createdBy, name: view.creatorName ?? "" }
      : null,
    createdAt: adjustment.createdAt.toISOString(),
  };
}

export async function getAdjustment(context: AuthedContext, id: string): Promise<VatAdjustmentDto> {
  const view = await creditRepository.findAdjustment(db, id);
  if (!view || !isBranchVisible(context, view.adjustment.branchId)) {
    throw notFound("VAT adjustment");
  }
  return adjustmentDto(view);
}

export async function listAdjustments(
  context: AuthedContext,
  query: {
    page: number;
    pageSize: number;
    sort: SortSpec<"businessDate">;
    branchId?: string | undefined;
    from?: string | undefined;
    to?: string | undefined;
    kind?: "increasing" | "decreasing" | undefined;
  },
): Promise<{ rows: VatAdjustmentDto[]; total: number }> {
  if (query.branchId) assertBranchInScope(context, query.branchId);
  const { rows, total } = await creditRepository.listAdjustments(
    db,
    { ...query, branchIds: listBranchScope(context, query.branchId) },
    { ...pageWindow(query), descending: query.sort.direction === "desc" },
  );
  return { rows: rows.map(adjustmentDto), total };
}

interface AdjustmentInput {
  readonly id: string;
  readonly kind: "increasing" | "decreasing";
  readonly reason: "bank_payment_missing" | "late_claim";
  readonly row: InputCreditSourceRow;
  readonly vatPaisa: number;
  readonly businessDate: string;
  readonly mushakNo?: string;
  readonly mushakDate?: string;
  readonly note: string;
}

async function postAdjustment(
  tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
  context: RequestContext,
  createdBy: string | null,
  input: AdjustmentInput,
): Promise<void> {
  const number = await issueNumber(tx, {
    branchId: input.row.branch_id,
    docType: "vat_adjustment",
    businessDate: input.businessDate,
  });
  const increasing = input.kind === "increasing";
  const journalEntryId = await posting.post(tx, context, {
    sourceType: "vat_adjustment",
    sourceId: input.id,
    businessDate: input.businessDate,
    branchId: input.row.branch_id,
    memo: `${number}: ${input.note}`,
    lines: increasing
      ? [
          { account: "input_vat_adjustments", debitPaisa: input.vatPaisa },
          { account: "input_vat", creditPaisa: input.vatPaisa },
        ]
      : [
          { account: "input_vat", debitPaisa: input.vatPaisa },
          { account: "input_vat_adjustments", creditPaisa: input.vatPaisa },
        ],
  });
  await creditRepository.insertAdjustment(tx, {
    id: input.id,
    number,
    kind: input.kind,
    reason: input.reason,
    branchId: input.row.branch_id,
    businessDate: input.businessDate,
    goodsReceiptId: input.row.id,
    vatPaisa: input.vatPaisa,
    mushakNo: input.mushakNo ?? null,
    mushakDate: input.mushakDate ?? null,
    note: input.note,
    journalEntryId,
    createdBy,
  });
  await audit.record(tx, context, {
    action: "vat_adjustment.posted",
    entityType: "vat_adjustment",
    entityId: input.id,
    branchId: input.row.branch_id,
    after: {
      number,
      kind: input.kind,
      reason: input.reason,
      goodsReceiptId: input.row.id,
      vatPaisa: input.vatPaisa,
    },
    reason: input.note,
  });
}

/** VAT-16: claims a blocked purchase's input VAT once its Mushak-6.3 arrives. */
export async function claimLate(
  context: AuthedContext,
  receiptId: string,
  body: { id: string; mushakNo: string; mushakDate: string; reason: string },
): Promise<{ adjustment: VatAdjustmentDto; created: boolean }> {
  const today = businessDateOf(new Date());
  const existing = await creditRepository.findAdjustment(db, body.id);
  if (existing) {
    if (
      existing.adjustment.goodsReceiptId !== receiptId ||
      existing.adjustment.reason !== "late_claim"
    ) {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "A different adjustment has this id");
    }
    return { adjustment: await getAdjustment(context, body.id), created: false };
  }
  if (body.mushakDate > today) {
    throw new AppError("VALIDATION_FAILED", "Check the highlighted fields", [
      { path: "mushakDate", message: "The VAT invoice cannot be dated in the future" },
    ]);
  }
  await db.transaction(async (tx) => {
    await creditRepository.lockReceipt(tx, receiptId);
    const [row] = await creditRepository.inputCreditSources(tx, {
      branchIds: "all",
      from: "2000-01-01",
      to: "2999-12-31",
      receiptId,
    });
    if (!row || !isBranchVisible(context, row.branch_id)) throw notFound("Goods receipt");
    const invalid = (message: string) => ruleError(BUSINESS_RULES.VAT_CLAIM_INVALID, message);
    if (row.vat_claimable)
      throw invalid("This purchase's input VAT was claimed when it was posted");
    if (row.adjustments.some((adjustment) => adjustment.reason === "late_claim")) {
      throw invalid("This purchase's input VAT was claimed late already");
    }
    if (row.supplier_bin_status !== "valid") {
      throw invalid("The purchase has no valid supplier BIN; its input VAT cannot be claimed");
    }
    if (!(await getSetting("purchasing.inputVatRecoverable", row.branch_id, tx))) {
      throw invalid("Input VAT is not recoverable for this branch");
    }
    const months = await statutoryValue("vat.inputClaimMonths", body.mushakDate, tx);
    const deadline = inputClaimDeadline(body.mushakDate, months);
    if (today > deadline) {
      throw ruleError(
        BUSINESS_RULES.VAT_CLAIM_EXPIRED,
        `Input VAT on this invoice could be claimed up to ${deadline}`,
        { deadline },
      );
    }
    const vatPaisa = subtractPaisa(paisa(Number(row.vat)), paisa(Number(row.returned_vat)));
    if (vatPaisa <= 0) throw invalid("Everything on this purchase was returned; nothing to claim");
    await postAdjustment(tx, context, context.actor.id, {
      id: body.id,
      kind: "decreasing",
      reason: "late_claim",
      row,
      vatPaisa,
      businessDate: today,
      mushakNo: body.mushakNo,
      mushakDate: body.mushakDate,
      note: `Input VAT claimed late on ${row.number ?? "purchase"} (Mushak-6.3 ${body.mushakNo}): ${body.reason}`,
    });
  });
  return { adjustment: await getAdjustment(context, body.id), created: true };
}

/**
 * VAT-15/16, daily: takes back the input VAT of each claimed purchase above the bank-payment
 * threshold that was not paid through a bank, cheque or MFS within the allowed days.
 */
export async function takeBackUnpaid(now = new Date()): Promise<{ adjusted: number }> {
  const today = businessDateOf(now);
  const context = systemContext(`job-vat-input-credit-${newId()}`);
  const sources = await creditRepository.inputCreditSources(db, {
    branchIds: "all",
    from: `${Number(today.slice(0, 4)) - 3}${today.slice(4)}`,
    to: today,
  });
  const lookups = new Lookups(db);
  let adjusted = 0;
  for (const source of sources) {
    const evaluated = await evaluate(source, today, lookups);
    if (evaluated.status !== "at_risk" || !evaluated.problems.includes("bank_payment_missing")) {
      continue;
    }
    const posted = await db.transaction(async (tx) => {
      await creditRepository.lockReceipt(tx, source.id);
      const [row] = await creditRepository.inputCreditSources(tx, {
        branchIds: "all",
        from: source.business_date,
        to: source.business_date,
        receiptId: source.id,
      });
      if (!row || row.adjustments.some((adjustment) => adjustment.kind === "increasing")) {
        return null;
      }
      const vatPaisa = subtractPaisa(paisa(Number(row.vat)), paisa(Number(row.returned_vat)));
      if (vatPaisa <= 0) return null;
      await postAdjustment(tx, context, null, {
        id: newId(),
        kind: "increasing",
        reason: "bank_payment_missing",
        row,
        vatPaisa,
        businessDate: today,
        note: `Input VAT taken back on ${row.number ?? "purchase"}: not paid through a bank by ${evaluated.bankPayment.dueDate ?? today}`,
      });
      return { row, vatPaisa };
    });
    if (!posted) continue;
    adjusted += 1;
    for (const roleKey of ["owner", "accountant"]) {
      await notify(db, {
        audience: { roleKey },
        branchId: posted.row.branch_id,
        type: "vat.input_taken_back",
        title: "Input VAT taken back on a purchase not paid through a bank",
        body: `${posted.row.number ?? "Purchase"} from ${posted.row.supplier_name}`,
        link: "/vat/input-credit?status=taken_back",
        data: { goodsReceiptId: posted.row.id, vatPaisa: posted.vatPaisa },
        key: `vat.input_taken_back:${posted.row.id}`,
      });
    }
  }
  return { adjusted };
}

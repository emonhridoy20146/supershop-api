/**
 * Supplier payment batches (PAY-08, PAY-09; D-149). A batch pays several suppliers from one of
 * the business's bank accounts. Each line's rail (BEFTN, RTGS, NPSB) is chosen from its amount and
 * urgency (`payments.railLimits`); the payee is the supplier's bank account with a routing number.
 * Someone other than the preparer approves it; exporting the bank's bulk-payment file creates
 * the supplier payments (by bank, allocated to the named or oldest open bills); the bank's return
 * file marks lines paid or returned — a returned payment is voided, so the bill is owed again.
 *
 * Export is resumable: each payment is created with the id the line already holds, so repeating
 * the export after an interruption pays nobody twice.
 */
import {
  BANK_FILE_FORMATS,
  BUSINESS_RULES,
  CONFLICT_REASONS,
  addPaisa,
  businessDateOf,
  chooseRail,
  createSupplierPaymentBodySchema,
  formatTakaPlain,
  paisa,
  subtractPaisa,
  type BankFileField,
  type BankFileFormatKey,
  type PaymentBatchDto,
  type PaymentRail,
  type createPaymentBatchBodySchema,
  type paymentBatchListQuerySchema,
  type paymentReturnsBodySchema,
  type RailLimits,
} from "@supershop/shared";
import type { z } from "zod";
import { db, type DbOrTx } from "../../db/client";
import { AppError, conflictError, notFound, ruleError } from "../../lib/errors";
import { newId } from "../../lib/ids";
import type { AuthedContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import * as workflow from "../workflow/workflow.service";
import { detectFormat, readTable } from "../imports/tabular";
import { branchRefs, isBranchVisible } from "../inventory/scope";
import { issueNumber } from "../org/number-series.service";
import { getSetting } from "../org/settings.service";
import { userRefs } from "../purchasing/common";
import { usableAccount } from "./cash-out";
import * as repository from "./payment-batches.repository";
import type { PaymentBatchRow } from "./payment-batches.repository";
import * as payments from "./supplier-payments.service";
import { findPayment, openBills } from "./supplier-payments.repository";
import { assertNotOwnDocument } from "../workflow/self-approval";

function invalid(path: string, message: string): AppError {
  return new AppError("VALIDATION_FAILED", "Check the highlighted fields", [{ path, message }]);
}

function state(row: PaymentBatchRow, wanted: string): AppError {
  return ruleError(
    BUSINESS_RULES.PAYMENT_BATCH_STATE,
    `Batch ${row.number} is ${row.status}; it must be ${wanted}`,
    { status: row.status },
  );
}

async function dtos(
  database: DbOrTx,
  rows: readonly PaymentBatchRow[],
): Promise<PaymentBatchDto[]> {
  const [lines, branches, users] = await Promise.all([
    repository.linesOf(
      database,
      rows.map((row) => row.id),
    ),
    branchRefs(
      database,
      rows.map((row) => row.branchId),
    ),
    userRefs(
      database,
      rows.flatMap((row) => [row.createdBy, row.approvedBy]),
    ),
  ]);
  const out: PaymentBatchDto[] = [];
  for (const row of rows) {
    const branch = branches.get(row.branchId);
    const account = await repository.cashAccountOf(database, row.cashAccountId);
    if (!branch || !account) throw notFound("Payment batch");
    const own = lines.filter(({ line }) => line.batchId === row.id);
    const railTotal = (rail: PaymentRail) => {
      const of = own.filter(({ line }) => line.rail === rail);
      return {
        count: of.length,
        amountPaisa: addPaisa(paisa(0), ...of.map(({ line }) => paisa(line.amountPaisa))),
      };
    };
    const byRail = { beftn: railTotal("beftn"), rtgs: railTotal("rtgs"), npsb: railTotal("npsb") };
    out.push({
      id: row.id,
      number: row.number,
      branch,
      cashAccount: { id: account.id, name: account.name },
      valueDate: row.valueDate,
      status: row.status,
      note: row.note,
      lines: own.map(({ line, supplier, payee }) => ({
        id: line.id,
        reference: line.reference,
        supplier,
        payee,
        amountPaisa: line.amountPaisa,
        urgency: line.urgency,
        rail: line.rail,
        status: line.status,
        supplierPaymentId: line.status === "pending" ? null : line.supplierPaymentId,
        returnReason: line.returnReason,
      })),
      totalPaisa: row.totalPaisa,
      byRail,
      fileFormat: (row.fileFormat as BankFileFormatKey | null) ?? null,
      createdAt: row.createdAt.toISOString(),
      createdBy: users(row.createdBy),
      approvedAt: row.approvedAt?.toISOString() ?? null,
      approvedBy: users(row.approvedBy),
      exportedAt: row.exportedAt?.toISOString() ?? null,
    });
  }
  return out;
}

async function visible(context: AuthedContext, id: string): Promise<PaymentBatchRow> {
  const row = await repository.findBatch(db, id);
  if (!row || !isBranchVisible(context, row.branchId)) throw notFound("Payment batch");
  return row;
}

/** PAY-08: the rail limits in force (company-wide), for the rail preview. */
export function railLimits(): Promise<RailLimits> {
  return getSetting("payments.railLimits");
}

export async function get(context: AuthedContext, id: string): Promise<PaymentBatchDto> {
  const [dto] = await dtos(db, [await visible(context, id)]);
  if (!dto) throw notFound("Payment batch");
  return dto;
}

export async function list(
  context: AuthedContext,
  query: z.output<typeof paymentBatchListQuerySchema>,
): Promise<{ rows: PaymentBatchDto[]; total: number }> {
  const { page, pageSize, sort, ...filters } = query;
  const result = await repository.listBatches(
    db,
    { ...filters, scope: context.actor.branchIds },
    { page, pageSize, sort },
  );
  return { rows: await dtos(db, result.rows), total: result.total };
}

/** Prepares a batch in the acting branch. Idempotent on `id`. */
export async function create(
  context: AuthedContext,
  body: z.output<typeof createPaymentBatchBodySchema>,
): Promise<{ batch: PaymentBatchDto; created: boolean }> {
  const branchId = context.branchId;
  if (!branchId) throw notFound("Branch");
  const existing = await repository.findBatch(db, body.id);
  if (existing) {
    if (existing.cashAccountId !== body.cashAccountId || existing.branchId !== branchId) {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "A different batch has this id");
    }
    return { batch: await get(context, existing.id), created: false };
  }
  const today = businessDateOf(new Date());
  const valueDate = body.valueDate ?? today;
  if (valueDate < today) throw invalid("valueDate", "A batch cannot be dated in the past");
  const supplierIds = [...new Set(body.lines.map((line) => line.supplierId))];
  const found = await repository.activeSuppliers(db, supplierIds);
  if (found.length !== supplierIds.length || found.some((row) => !row.isActive)) {
    throw invalid("lines", "Choose active suppliers");
  }
  const payees = await repository.payeeAccounts(db, supplierIds);
  const missing = supplierIds.filter((id) => !payees.has(id));
  if (missing.length > 0) {
    throw ruleError(
      BUSINESS_RULES.PAYEE_ACCOUNT_MISSING,
      "Some suppliers have no active bank account with a routing number",
      { supplierIds: missing },
    );
  }
  const limits = await getSetting("payments.railLimits");
  await db.transaction(async (tx) => {
    const account = await usableAccount(tx, body.cashAccountId, branchId, { allowTill: false });
    if (account.type !== "bank") {
      throw ruleError(
        BUSINESS_RULES.PAYMENT_ACCOUNT_INVALID,
        "A payment batch leaves from a bank account",
        { field: "cashAccountId" },
      );
    }
    const number = await issueNumber(tx, {
      branchId,
      docType: "payment_batch",
      businessDate: today,
    });
    const lines = body.lines.map((line, index) => {
      const urgency = line.urgency ?? body.urgency;
      const payee = payees.get(line.supplierId);
      return {
        id: newId(),
        batchId: body.id,
        lineNo: index + 1,
        reference: `${number}-${index + 1}`,
        supplierId: line.supplierId,
        supplierAccountId: payee?.id ?? "",
        amountPaisa: line.amountPaisa,
        urgency,
        rail: chooseRail({ amountPaisa: line.amountPaisa, urgency, limits }),
        supplierPaymentId: newId(),
        goodsReceiptIds: line.goodsReceiptIds ?? [],
      };
    });
    const total = addPaisa(paisa(0), ...lines.map((line) => paisa(line.amountPaisa)));
    await repository.insertBatch(
      tx,
      {
        id: body.id,
        number,
        branchId,
        cashAccountId: account.id,
        valueDate,
        note: body.note,
        totalPaisa: total,
        createdBy: context.actor.id,
      },
      lines,
    );
    await workflow.sync(tx, context, {
      docType: "payment_batch",
      refId: body.id,
      branchId,
      amountPaisa: total,
      summary: `Supplier payment batch ${number}`,
      requestedBy: context.actor.id,
      excludedUserIds: [context.actor.id],
    });
    await audit.record(tx, context, {
      action: "payment_batch.created",
      entityType: "payment_batch",
      entityId: body.id,
      branchId,
      after: {
        number,
        cashAccountId: account.id,
        valueDate,
        lines: lines.map((line) => ({
          supplierId: line.supplierId,
          amountPaisa: line.amountPaisa,
          rail: line.rail,
        })),
        totalPaisa: total,
      },
    });
  });
  return { batch: await get(context, body.id), created: true };
}

export async function approve(
  context: AuthedContext,
  id: string,
  comment: string | null = null,
): Promise<PaymentBatchDto> {
  await db.transaction(async (tx) => {
    const row = await repository.lockBatch(tx, id);
    if (!row || !isBranchVisible(context, row.branchId)) throw notFound("Payment batch");
    if (row.status !== "draft") throw state(row, "draft");
    await assertNotOwnDocument(tx, context, {
      makers: [row.createdBy],
      rule: BUSINESS_RULES.SELF_APPROVAL,
      message: "Someone else approves the batch you prepared",
      entityType: "payment_batch",
      entityId: id,
      branchId: row.branchId,
    });
    // WFL-01 (D-164): an approval rule may ask for more levels.
    const gated = await workflow.gate(
      tx,
      context,
      {
        docType: "payment_batch",
        refId: id,
        branchId: row.branchId,
        amountPaisa: row.totalPaisa,
        summary: `Supplier payment batch ${row.number}`,
        requestedBy: row.createdBy,
        excludedUserIds: [row.createdBy],
      },
      comment,
    );
    if (!gated.complete) return;
    await repository.updateBatch(tx, id, {
      status: "approved",
      approvedAt: new Date(),
      approvedBy: context.actor.id,
    });
    await audit.record(tx, context, {
      action: "payment_batch.approved",
      entityType: "payment_batch",
      entityId: id,
      branchId: row.branchId,
      before: { status: "draft" },
      after: { status: "approved", totalPaisa: row.totalPaisa },
    });
  });
  return get(context, id);
}

export async function cancel(context: AuthedContext, id: string): Promise<PaymentBatchDto> {
  await db.transaction(async (tx) => {
    const row = await repository.lockBatch(tx, id);
    if (!row || !isBranchVisible(context, row.branchId)) throw notFound("Payment batch");
    if (row.status !== "draft" && row.status !== "approved") throw state(row, "draft or approved");
    await repository.updateBatch(tx, id, { status: "cancelled" });
    await workflow.withdraw(tx, context, "payment_batch", id, "The batch was cancelled");
    await audit.record(tx, context, {
      action: "payment_batch.cancelled",
      entityType: "payment_batch",
      entityId: id,
      branchId: row.branchId,
      before: { status: row.status },
      after: { status: "cancelled" },
    });
  });
  return get(context, id);
}

/** The bills a line settles: the named ones, else the oldest open ones, up to the amount. */
async function allocationsFor(
  branchId: string,
  line: { supplierId: string; amountPaisa: number; goodsReceiptIds: readonly string[] },
): Promise<{ goodsReceiptId: string; amountPaisa: number }[]> {
  const bills = (await openBills(db, { supplierId: line.supplierId, branchIds: [branchId] }))
    .filter(
      (bill) => line.goodsReceiptIds.length === 0 || line.goodsReceiptIds.includes(bill.receipt.id),
    )
    .sort((a, b) => a.receipt.businessDate.localeCompare(b.receipt.businessDate));
  let left = paisa(line.amountPaisa);
  const out: { goodsReceiptId: string; amountPaisa: number }[] = [];
  for (const bill of bills) {
    if (left <= 0) break;
    const open = subtractPaisa(
      paisa(bill.receipt.totalPaisa),
      addPaisa(paisa(Number(bill.returnedPaisa)), paisa(Number(bill.paidPaisa))),
    );
    const take = open < left ? open : left;
    if (take <= 0) continue;
    out.push({ goodsReceiptId: bill.receipt.id, amountPaisa: take });
    left = subtractPaisa(left, take);
  }
  return out;
}

const RAIL_CODES: Readonly<Record<PaymentRail, string>> = {
  beftn: "BEFTN",
  rtgs: "RTGS",
  npsb: "NPSB",
};

function csvCell(value: string): string {
  const safe = /^[=+\-@]/.test(value) ? `'${value}` : value;
  return /[",\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

/**
 * Exports the bank file (PAY-09). The first export creates the supplier payments and marks the
 * batch exported; a later one only gives the file again (in any layout).
 */
export async function exportFile(
  context: AuthedContext,
  id: string,
  format: BankFileFormatKey,
): Promise<{ bytes: Buffer; fileName: string; contentType: string }> {
  const row = await visible(context, id);
  if (row.status !== "approved" && row.status !== "exported" && row.status !== "settled") {
    throw state(row, "approved");
  }
  const lines = await repository.linesOf(db, [id]);
  if (row.status === "approved") {
    const scoped = { ...context, branchId: row.branchId };
    const today = businessDateOf(new Date());
    for (const { line } of lines) {
      if (await findPayment(db, line.supplierPaymentId)) continue;
      await payments.create(
        scoped,
        createSupplierPaymentBodySchema.parse({
          id: line.supplierPaymentId,
          supplierId: line.supplierId,
          method: "bank",
          cashAccountId: row.cashAccountId,
          amountPaisa: line.amountPaisa,
          businessDate: row.valueDate <= today ? row.valueDate : today,
          reference: line.reference,
          note: `Batch ${row.number} by ${RAIL_CODES[line.rail]}`,
          allocations: await allocationsFor(row.branchId, line),
        }),
      );
    }
    await db.transaction(async (tx) => {
      const locked = await repository.lockBatch(tx, id);
      if (!locked || locked.status !== "approved") return;
      await repository.setLineStatus(
        tx,
        lines.map(({ line }) => line.id),
        { status: "sent" },
      );
      await repository.updateBatch(tx, id, {
        status: "exported",
        fileFormat: format,
        exportedAt: new Date(),
        exportedBy: context.actor.id,
      });
      await audit.record(tx, context, {
        action: "payment_batch.exported",
        entityType: "payment_batch",
        entityId: id,
        branchId: row.branchId,
        after: { format, lines: lines.length, totalPaisa: row.totalPaisa },
      });
    });
  } else {
    await db.transaction((tx) =>
      audit.record(tx, context, {
        action: "data.exported",
        entityType: "payment_batch",
        entityId: id,
        branchId: row.branchId,
        after: { file: `bank payment file (${format})`, number: row.number },
      }),
    );
  }
  const layout = BANK_FILE_FORMATS[format];
  const account = await repository.cashAccountOf(db, row.cashAccountId);
  const date =
    layout.date === "DD/MM/YYYY"
      ? `${row.valueDate.slice(8, 10)}/${row.valueDate.slice(5, 7)}/${row.valueDate.slice(0, 4)}`
      : row.valueDate;
  const value = (field: BankFileField, entry: (typeof lines)[number]): string => {
    switch (field) {
      case "reference":
        return entry.line.reference;
      case "rail":
        return RAIL_CODES[entry.line.rail];
      case "payee_name":
        return entry.payee.accountName;
      case "payee_account":
        return entry.payee.accountNo;
      case "payee_bank":
        return entry.payee.bankName;
      case "payee_branch":
        return entry.payee.branchName ?? "";
      case "routing_no":
        return entry.payee.routingNo ?? "";
      case "amount":
        return layout.amount === "taka"
          ? formatTakaPlain(paisa(entry.line.amountPaisa))
          : String(entry.line.amountPaisa);
      case "value_date":
        return date;
      case "debit_account":
        return account?.accountNo ?? "";
      case "narration":
        return `Payment ${row.number} ${entry.supplier.code}`;
    }
  };
  const rows = [
    layout.columns.map((column) => column.header),
    ...lines.map((entry) => layout.columns.map((column) => value(column.field, entry))),
  ];
  const csv = rows.map((cells) => cells.map(csvCell).join(",")).join("\r\n");
  return {
    bytes: Buffer.from(`${csv}\r\n`, "utf8"),
    fileName: `${row.number}-${format}.csv`,
    contentType: "text/csv; charset=utf-8",
  };
}

/** PAY-09: the bank's answer. Paid lines are done; returned ones void their payment. */
export async function applyReturns(
  context: AuthedContext,
  id: string,
  body: z.output<typeof paymentReturnsBodySchema>,
): Promise<{ batch: PaymentBatchDto; unknownReferences: string[] }> {
  const row = await visible(context, id);
  if (row.status !== "exported") throw state(row, "exported");
  const lines = await repository.linesOf(db, [id]);
  const byReference = new Map(lines.map(({ line }) => [line.reference, line]));
  const unknownReferences = body.lines
    .filter((entry) => !byReference.has(entry.reference))
    .map((entry) => entry.reference);
  const paid: string[] = [];
  for (const entry of body.lines) {
    const line = byReference.get(entry.reference);
    if (!line || line.status !== "sent") continue;
    if (entry.status === "paid") {
      paid.push(line.id);
      continue;
    }
    // A returned transfer: the payment is voided (its own transaction) and the line marked.
    await payments.voidPayment(context, line.supplierPaymentId, {
      reason: `Returned by the bank: ${entry.reason ?? "no reason given"} (${line.reference})`,
    });
    await db.transaction((tx) =>
      repository.setLineStatus(tx, [line.id], {
        status: "returned",
        returnReason: entry.reason ?? "Returned by the bank",
      }),
    );
  }
  await db.transaction(async (tx) => {
    await repository.setLineStatus(tx, paid, { status: "paid" });
    const after = await repository.linesOf(tx, [id]);
    const open = after.filter(({ line }) => line.status === "sent").length;
    if (open === 0) await repository.updateBatch(tx, id, { status: "settled" });
    await audit.record(tx, context, {
      action: "payment_batch.returns",
      entityType: "payment_batch",
      entityId: id,
      branchId: row.branchId,
      after: {
        paid: paid.length,
        returned: body.lines.filter((entry) => entry.status === "returned").length,
        unknownReferences,
        stillOpen: open,
      },
    });
  });
  return { batch: await get(context, id), unknownReferences };
}

const REFERENCE_HEADERS = [
  "reference",
  "customer reference",
  "sl reference",
  "ref",
  "transaction reference",
];
const STATUS_HEADERS = ["status", "result", "transaction status"];
const REASON_HEADERS = ["reason", "return reason", "remarks", "message"];

/** PAY-09: the return file as the bank sends it (CSV or XLSX). */
export async function applyReturnFile(
  context: AuthedContext,
  id: string,
  bytes: Buffer,
): Promise<{ batch: PaymentBatchDto; unknownReferences: string[] }> {
  const table = await readTable(bytes, detectFormat(bytes), 5_000);
  const header = table.header.map((cell) => cell.trim().toLowerCase());
  const column = (names: readonly string[]) => header.findIndex((cell) => names.includes(cell));
  const reference = column(REFERENCE_HEADERS);
  const status = column(STATUS_HEADERS);
  const reason = column(REASON_HEADERS);
  if (reference < 0 || status < 0) {
    throw invalid("file", "The return file needs a reference and a status column");
  }
  const lines = table.rows
    .map((row) => {
      const word = (row.cells[status] ?? "").trim().toLowerCase();
      const outcome: "paid" | "returned" | null = [
        "paid",
        "success",
        "successful",
        "settled",
        "completed",
      ].includes(word)
        ? "paid"
        : ["returned", "rejected", "failed", "return", "unsuccessful"].includes(word)
          ? "returned"
          : null;
      const text = reason >= 0 ? (row.cells[reason] ?? "").trim() : "";
      return outcome
        ? {
            reference: (row.cells[reference] ?? "").trim(),
            status: outcome,
            reason: text === "" ? null : text.slice(0, 200),
          }
        : null;
    })
    .filter((line): line is NonNullable<typeof line> => line !== null && line.reference !== "");
  if (lines.length === 0) throw invalid("file", "No paid or returned lines were found");
  return applyReturns(context, id, { lines });
}

/**
 * Supplier bills (task 6.E7, D-152).
 *
 * - SUP-17: the supplier's invoice for a posted goods receipt — sent from the portal or keyed by
 *   staff from paper. It never changes the receipt; staff accept or dispute it; the supplier may
 *   withdraw it until it is accepted.
 * - SUP-08: per bill (posted receipt) the three-way match of order, receipt and invoice (shared
 *   `billMatch` with `purchasing.matchTolerance`), ageing by the supplier's credit term and the
 *   expected payment date (a payment batch that pays it, else the due date).
 * - SUP-07: the receiving outcome per receipt line — ordered, announced, received, short,
 *   accepted, quarantined, rejected, held for expiry, returned — and whether the supplier's
 *   Mushak-6.3 was accepted for input VAT.
 *
 * Staff read with the application role filtered by branch scope; the portal reads inside
 * `asSupplier()` (RLS). Writes run as the application role, scoped in code.
 */
import {
  BUSINESS_RULES,
  CONFLICT_REASONS,
  addBusinessDays,
  ageing,
  ageingSummary,
  billMatch,
  billOpenPaisa,
  businessDateOf,
  expectedPaymentDate,
  type AgeingBucket,
  type LabelIssue,
  type MatchTolerance,
  type ReceivingOutcomeDto,
  type SupplierAgeingDto,
  type SupplierBillDto,
  type SupplierInvoiceDto,
  type SupplierInvoiceSource,
  type billListQuerySchema,
  type decideSupplierInvoiceBodySchema,
  type submitSupplierInvoiceBodySchema,
  type supplierInvoiceListQuerySchema,
} from "@supershop/shared";
import { and, asc, desc, eq, inArray, ne, sql, type SQL } from "drizzle-orm";
import type { z } from "zod";
import { db, type DbOrTx, type Tx } from "../../db/client";
import { goodsReceipts, supplierInvoices } from "../../db/schema";
import { AppError, conflictError, notFound, ruleError } from "../../lib/errors";
import { likePattern, pageWindow } from "../../lib/pagination";
import type { AuthedContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import { attachToOwner, readAttached, requireFreeFileFor } from "../files/files.service";
import { assertBranchInScope, branchRefs, isBranchVisible } from "../inventory/scope";
import { notify } from "../notifications/notify";
import { getSetting } from "../org/settings.service";
import { supplierRefs, userRefs } from "./common";
import * as repository from "./supplier-bills.repository";

export const INVOICE_OWNER_TYPE = "supplier_invoice";

type InvoiceRow = typeof supplierInvoices.$inferSelect;
type BillQuery = z.output<typeof billListQuerySchema>;

function invalid(path: string, message: string): AppError {
  return new AppError("VALIDATION_FAILED", "Check the highlighted fields", [{ path, message }]);
}

function scopeOf(context: AuthedContext): "all" | string[] {
  const scope = context.actor.branchIds;
  return scope === "all" ? "all" : [...scope];
}

// Bills: match, ageing, expected payment ---------------------------------------------------------

/** The due-date window of an ageing bucket. */
function dueWindow(bucket: AgeingBucket | undefined, today: string) {
  switch (bucket) {
    case undefined:
      return {};
    case "not_due":
      return { dueFrom: today };
    case "1_30":
      return { dueFrom: addBusinessDays(today, -30), dueTo: addBusinessDays(today, -1) };
    case "31_60":
      return { dueFrom: addBusinessDays(today, -60), dueTo: addBusinessDays(today, -31) };
    case "61_90":
      return { dueFrom: addBusinessDays(today, -90), dueTo: addBusinessDays(today, -61) };
    case "over_90":
      return { dueTo: addBusinessDays(today, -91) };
  }
}

async function billDtos(
  database: DbOrTx,
  rows: readonly repository.BillRow[],
  tolerance: MatchTolerance,
  today: string,
): Promise<SupplierBillDto[]> {
  const lines = await repository.matchLines(
    database,
    rows.map((row) => row.id),
  );
  return rows.map((row) => {
    const match = billMatch({
      hasOrder: row.purchase_order_id !== null,
      lines: lines
        .filter((line) => line.goods_receipt_id === row.id)
        .map((line) => ({
          orderedQtyMilli: line.ordered_qty_milli,
          orderCostPaisa: line.order_cost_paisa,
          receivedToDateMilli: line.received_to_date_milli,
          costPaisa: line.cost_paisa,
        })),
      receiptTotalPaisa: row.total_paisa,
      invoice:
        row.invoice_status && row.invoice_total_paisa !== null
          ? { totalPaisa: row.invoice_total_paisa, status: row.invoice_status }
          : null,
      tolerance,
    });
    const openPaisa = billOpenPaisa(row.total_paisa, row.paid_paisa, row.returned_paisa);
    const aged =
      openPaisa > 0 ? ageing(row.due_date, today) : { daysOverdue: 0, bucket: "not_due" as const };
    return {
      goodsReceipt: {
        id: row.id,
        number: row.number,
        businessDate: row.business_date,
        purchaseOrderNumber: row.purchase_order_number,
      },
      supplier: { id: row.supplier_id, code: row.supplier_code, name: row.supplier_name },
      branch: { id: row.branch_id, code: row.branch_code, name: row.branch_name },
      totalPaisa: row.total_paisa,
      paidPaisa: row.paid_paisa,
      returnedPaisa: row.returned_paisa,
      openPaisa,
      dueDate: row.due_date,
      daysOverdue: aged.daysOverdue,
      bucket: aged.bucket,
      match,
      invoice:
        row.invoice_id && row.invoice_no && row.invoice_status && row.invoice_total_paisa !== null
          ? {
              id: row.invoice_id,
              invoiceNo: row.invoice_no,
              status: row.invoice_status,
              totalPaisa: row.invoice_total_paisa,
            }
          : null,
      scheduled:
        row.batch_number && row.batch_value_date
          ? { batchNumber: row.batch_number, valueDate: row.batch_value_date }
          : null,
      expectedPaymentDate:
        openPaisa > 0
          ? expectedPaymentDate({
              dueDate: row.due_date,
              today,
              scheduledOn: row.batch_value_date,
              matchStatus: match.status,
            })
          : null,
    };
  });
}

/** Bills by the filter; the match filter needs every row's lines, so it pages in memory. */
export async function billsIn(
  database: DbOrTx,
  filter: Omit<repository.BillFilter, "open" | "dueFrom" | "dueTo">,
  query: BillQuery,
): Promise<{ rows: SupplierBillDto[]; total: number }> {
  const today = businessDateOf(new Date());
  const tolerance = await getSetting("purchasing.matchTolerance");
  const full: repository.BillFilter = {
    ...filter,
    open: query.open === "true",
    ...dueWindow(query.bucket, today),
  };
  const window = pageWindow(query);
  if (!query.match) {
    const { rows, total } = await repository.bills(database, full, query.sort, window);
    return { rows: await billDtos(database, rows, tolerance, today), total };
  }
  const { rows } = await repository.bills(database, full, query.sort, null);
  const all = (await billDtos(database, rows, tolerance, today)).filter(
    (bill) => bill.match.status === query.match,
  );
  return { rows: all.slice(window.offset, window.offset + window.limit), total: all.length };
}

export async function ageingIn(
  database: DbOrTx,
  filter: Omit<repository.BillFilter, "open">,
): Promise<SupplierAgeingDto> {
  const today = businessDateOf(new Date());
  const { rows } = await repository.bills(
    database,
    { ...filter, open: true },
    { field: "dueDate", direction: "asc" },
    null,
  );
  return ageingSummary(
    rows.map((row) => {
      const openPaisa = billOpenPaisa(row.total_paisa, row.paid_paisa, row.returned_paisa);
      return { bucket: ageing(row.due_date, today).bucket, openPaisa };
    }),
  );
}

export async function bills(
  context: AuthedContext,
  query: BillQuery,
): Promise<{ rows: SupplierBillDto[]; total: number }> {
  if (query.branchId) assertBranchInScope(context, query.branchId);
  return billsIn(
    db,
    { supplierId: query.supplierId, branchId: query.branchId, branchIds: scopeOf(context) },
    query,
  );
}

export async function supplierAgeing(
  context: AuthedContext,
  query: { supplierId?: string | undefined; branchId?: string | undefined },
): Promise<SupplierAgeingDto> {
  if (query.branchId) assertBranchInScope(context, query.branchId);
  return ageingIn(db, {
    supplierId: query.supplierId,
    branchId: query.branchId,
    branchIds: scopeOf(context),
  });
}

// Receiving outcome (SUP-07) -----------------------------------------------------------------------

const EXPIRY_ISSUES: ReadonlySet<string> = new Set(["expired", "short_dated"]);

export async function outcomeIn(
  database: DbOrTx,
  receiptId: string,
  supplierId: string | undefined,
): Promise<ReceivingOutcomeDto | undefined> {
  const header = await repository.outcomeHeader(database, receiptId, supplierId);
  if (!header) return undefined;
  const lines = await repository.outcomeLines(database, receiptId);
  const mushak: ReceivingOutcomeDto["mushak"] =
    header.mushak_no === null
      ? header.vat_paisa === 0
        ? { status: "not_required", reason: null, mushakNo: null }
        : { status: "not_accepted", reason: "mushak_missing", mushakNo: null }
      : header.supplier_bin_status === "mismatch"
        ? { status: "not_accepted", reason: "bin_mismatch", mushakNo: header.mushak_no }
        : header.supplier_bin_status === "missing"
          ? { status: "not_accepted", reason: "bin_missing", mushakNo: header.mushak_no }
          : { status: "accepted", reason: null, mushakNo: header.mushak_no };
  return {
    goodsReceiptId: header.id,
    mushak,
    lines: lines.map((line) => {
      const labelIssues = (line.label_issues ?? []) as LabelIssue[];
      const expiry = labelIssues.some((issue) => EXPIRY_ISSUES.has(issue));
      const held = line.quarantined_milli + line.rejected_milli;
      const expected =
        line.announced_qty_milli ??
        (line.ordered_qty_milli === null
          ? null
          : line.ordered_qty_milli - line.received_to_date_milli + line.received_qty_milli);
      return {
        lineNo: line.line_no,
        sku: line.sku,
        name: line.name,
        productName: line.product_name,
        unitCode: line.unit_code,
        orderedQtyMilli: line.ordered_qty_milli,
        announcedQtyMilli: line.announced_qty_milli,
        receivedQtyMilli: line.received_qty_milli,
        freeQtyMilli: line.free_qty_milli,
        shortQtyMilli: expected === null ? 0 : Math.max(0, expected - line.received_qty_milli),
        // Lines nobody checked count as accepted as received.
        acceptedQtyMilli:
          line.accepted_milli + held === 0
            ? line.received_qty_milli + line.free_qty_milli
            : line.accepted_milli,
        quarantinedQtyMilli: line.quarantined_milli,
        rejectedQtyMilli: line.rejected_milli,
        expiryRejectedQtyMilli: expiry ? held : 0,
        returnedDamagedQtyMilli: line.returned_damaged_milli,
        returnedExpiredQtyMilli: line.returned_expired_milli,
        returnedOtherQtyMilli: line.returned_other_milli,
        labelIssues,
        qualityReasons: line.quality_reasons ?? [],
      };
    }),
  };
}

export async function outcome(
  context: AuthedContext,
  receiptId: string,
): Promise<ReceivingOutcomeDto> {
  const [receipt] = await db
    .select({ branchId: goodsReceipts.branchId })
    .from(goodsReceipts)
    .where(eq(goodsReceipts.id, receiptId));
  if (!receipt || !isBranchVisible(context, receipt.branchId)) throw notFound("Goods receipt");
  const result = await outcomeIn(db, receiptId, undefined);
  if (!result) throw notFound("Posted goods receipt");
  return result;
}

// Supplier invoices (SUP-17) ---------------------------------------------------------------------

export async function invoiceDtos(
  database: DbOrTx,
  rows: readonly InvoiceRow[],
  /** Whose names to show: staff see who decided; the portal does not (null). */
  usersFrom: DbOrTx | null = database,
): Promise<SupplierInvoiceDto[]> {
  if (rows.length === 0) return [];
  const [supplierMap, branches, receipts, users] = await Promise.all([
    supplierRefs(
      database,
      rows.map((row) => row.supplierId),
    ),
    branchRefs(
      database,
      rows.map((row) => row.branchId),
    ),
    database
      .select({
        id: goodsReceipts.id,
        number: goodsReceipts.number,
        totalPaisa: goodsReceipts.totalPaisa,
      })
      .from(goodsReceipts)
      .where(
        inArray(
          goodsReceipts.id,
          rows.map((row) => row.goodsReceiptId),
        ),
      ),
    usersFrom
      ? userRefs(
          usersFrom,
          rows.map((row) => row.decidedBy),
        )
      : () => null,
  ]);
  return rows.map((row) => {
    const supplier = supplierMap.get(row.supplierId);
    const branch = branches.get(row.branchId);
    const receipt = receipts.find((candidate) => candidate.id === row.goodsReceiptId);
    if (!supplier || !branch || !receipt?.number) throw notFound("Supplier invoice");
    return {
      id: row.id,
      supplier,
      branch,
      goodsReceipt: { id: receipt.id, number: receipt.number, totalPaisa: receipt.totalPaisa },
      invoiceNo: row.invoiceNo,
      invoiceDate: row.invoiceDate,
      subtotalPaisa: row.subtotalPaisa,
      vatPaisa: row.vatPaisa,
      totalPaisa: row.totalPaisa,
      differencePaisa: row.totalPaisa - receipt.totalPaisa,
      mushakNo: row.mushakNo,
      fileId: row.fileId,
      note: row.note,
      source: row.source,
      status: row.status,
      decisionNote: row.decisionNote,
      decidedAt: row.decidedAt?.toISOString() ?? null,
      decidedBy: users(row.decidedBy),
      createdAt: row.createdAt.toISOString(),
    };
  });
}

export async function findInvoice(database: DbOrTx, id: string): Promise<InvoiceRow | undefined> {
  const [row] = await database.select().from(supplierInvoices).where(eq(supplierInvoices.id, id));
  return row;
}

export async function oneDto(
  database: DbOrTx,
  row: InvoiceRow,
  usersFrom: DbOrTx | null = database,
): Promise<SupplierInvoiceDto> {
  const [dto] = await invoiceDtos(database, [row], usersFrom);
  if (!dto) throw notFound("Supplier invoice");
  return dto;
}

/** `q` (8.E2 follow-up): the supplier's invoice number, or the supplier's code or name. */
function invoiceSearch(pattern: string): SQL {
  return sql`(${supplierInvoices.invoiceNo} ilike ${pattern} or exists (
    select 1 from suppliers s where s.id = ${supplierInvoices.supplierId}
      and (s.code ilike ${pattern} or s.name ilike ${pattern})))`;
}

export async function listInvoicesIn(
  database: DbOrTx,
  scope: "all" | readonly string[],
  query: z.output<typeof supplierInvoiceListQuerySchema>,
  usersFrom: DbOrTx | null = database,
): Promise<{ rows: SupplierInvoiceDto[]; total: number }> {
  if (scope !== "all" && scope.length === 0) return { rows: [], total: 0 };
  const where = and(
    scope === "all" ? undefined : inArray(supplierInvoices.branchId, [...scope]),
    query.supplierId ? eq(supplierInvoices.supplierId, query.supplierId) : undefined,
    query.branchId ? eq(supplierInvoices.branchId, query.branchId) : undefined,
    query.goodsReceiptId ? eq(supplierInvoices.goodsReceiptId, query.goodsReceiptId) : undefined,
    query.status ? eq(supplierInvoices.status, query.status) : undefined,
    query.q ? invoiceSearch(likePattern(query.q)) : undefined,
  );
  const column =
    query.sort.field === "invoiceDate" ? supplierInvoices.invoiceDate : supplierInvoices.createdAt;
  const by = query.sort.direction === "asc" ? asc : desc;
  const { limit, offset } = pageWindow(query);
  const [rows, [count]] = await Promise.all([
    database
      .select()
      .from(supplierInvoices)
      .where(where)
      .orderBy(by(column), by(supplierInvoices.createdAt))
      .limit(limit)
      .offset(offset),
    database
      .select({ total: sql<number>`count(*)::int` })
      .from(supplierInvoices)
      .where(where),
  ]);
  return { rows: await invoiceDtos(database, rows, usersFrom), total: count?.total ?? 0 };
}

export async function listInvoices(
  context: AuthedContext,
  query: z.output<typeof supplierInvoiceListQuerySchema>,
): Promise<{ rows: SupplierInvoiceDto[]; total: number }> {
  if (query.branchId) assertBranchInScope(context, query.branchId);
  return listInvoicesIn(db, scopeOf(context), query);
}

async function loadVisible(context: AuthedContext, id: string): Promise<InvoiceRow> {
  const row = await findInvoice(db, id);
  if (!row || !isBranchVisible(context, row.branchId)) throw notFound("Supplier invoice");
  return row;
}

export async function getInvoice(context: AuthedContext, id: string): Promise<SupplierInvoiceDto> {
  return oneDto(db, await loadVisible(context, id));
}

/**
 * Records an invoice for a posted receipt of `supplierId` (portal or staff). Idempotent on `id`.
 * `staff` limits the receipt to the caller's branches.
 */
export async function recordInvoice(
  context: AuthedContext,
  supplierId: string | null,
  body: z.output<typeof submitSupplierInvoiceBodySchema>,
  source: SupplierInvoiceSource,
): Promise<{ invoice: SupplierInvoiceDto; created: boolean }> {
  const existing = await findInvoice(db, body.id);
  if (existing) {
    if (
      existing.goodsReceiptId !== body.goodsReceiptId ||
      (supplierId !== null && existing.supplierId !== supplierId) ||
      (source === "staff" && !isBranchVisible(context, existing.branchId))
    ) {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "A different invoice already has this id");
    }
    return { invoice: await oneDto(db, existing), created: false };
  }
  const [receipt] = await db
    .select()
    .from(goodsReceipts)
    .where(eq(goodsReceipts.id, body.goodsReceiptId));
  if (
    !receipt ||
    receipt.status !== "posted" ||
    (supplierId !== null && receipt.supplierId !== supplierId) ||
    (source === "staff" && !isBranchVisible(context, receipt.branchId))
  ) {
    throw invalid("goodsReceiptId", "Choose a posted receipt of this supplier");
  }
  const totalPaisa = body.subtotalPaisa + body.vatPaisa;
  await db.transaction(async (tx) => {
    // One invoice per receipt and one number per supplier, checked under a lock on the receipt.
    await tx
      .select({ id: goodsReceipts.id })
      .from(goodsReceipts)
      .where(eq(goodsReceipts.id, receipt.id))
      .for("update");
    const [live] = await tx
      .select({ id: supplierInvoices.id, status: supplierInvoices.status })
      .from(supplierInvoices)
      .where(
        and(
          eq(supplierInvoices.goodsReceiptId, receipt.id),
          ne(supplierInvoices.status, "withdrawn"),
        ),
      );
    if (live) {
      throw ruleError(
        BUSINESS_RULES.SUPPLIER_INVOICE_STATE,
        "This receipt already has an invoice; withdraw it first to send another",
        { invoiceId: live.id, status: live.status },
      );
    }
    const [sameNumber] = await tx
      .select({ id: supplierInvoices.id })
      .from(supplierInvoices)
      .where(
        and(
          eq(supplierInvoices.supplierId, receipt.supplierId),
          sql`lower(${supplierInvoices.invoiceNo}) = lower(${body.invoiceNo})`,
          ne(supplierInvoices.status, "withdrawn"),
        ),
      );
    if (sameNumber) throw invalid("invoiceNo", "Another invoice already has this number");
    if (body.fileId) {
      await requireFreeFileFor(
        body.fileId,
        "supplier_document",
        "fileId",
        { type: INVOICE_OWNER_TYPE, id: body.id },
        tx,
      );
    }
    await tx.insert(supplierInvoices).values({
      id: body.id,
      supplierId: receipt.supplierId,
      branchId: receipt.branchId,
      goodsReceiptId: receipt.id,
      invoiceNo: body.invoiceNo,
      invoiceDate: body.invoiceDate,
      subtotalPaisa: body.subtotalPaisa,
      vatPaisa: body.vatPaisa,
      totalPaisa,
      mushakNo: body.mushakNo,
      fileId: body.fileId,
      note: body.note,
      source,
      status: source === "staff" ? "accepted" : "submitted",
      decidedAt: source === "staff" ? new Date() : null,
      decidedBy: source === "staff" ? context.actor.id : null,
      createdBy: context.actor.id,
    });
    if (body.fileId) await attachToOwner(tx, body.fileId, INVOICE_OWNER_TYPE, body.id);
    if (source !== "staff") {
      await notify(tx, {
        audience: { roleKey: "accountant" },
        branchId: receipt.branchId,
        type: "supplier_invoice.submitted",
        title: `Invoice ${body.invoiceNo} received for receipt ${receipt.number ?? ""}`.trim(),
        body: null,
        link: `/purchasing/supplier-invoices/${body.id}`,
        data: { supplierInvoiceId: body.id },
      });
    }
    await audit.record(tx, context, {
      action: "supplier_invoice.submitted",
      entityType: "supplier_invoice",
      entityId: body.id,
      branchId: receipt.branchId,
      after: { ...body, totalPaisa, source, receiptTotalPaisa: receipt.totalPaisa },
    });
  });
  const row = await findInvoice(db, body.id);
  if (!row) throw notFound("Supplier invoice");
  return { invoice: await oneDto(db, row), created: true };
}

async function lockInvoice(tx: Tx, id: string): Promise<InvoiceRow | undefined> {
  const [row] = await tx
    .select()
    .from(supplierInvoices)
    .where(eq(supplierInvoices.id, id))
    .for("update");
  return row;
}

/** Staff accept or dispute a submitted (or disputed) invoice; the supplier is told. */
export async function decideInvoice(
  context: AuthedContext,
  id: string,
  body: z.output<typeof decideSupplierInvoiceBodySchema>,
): Promise<SupplierInvoiceDto> {
  await loadVisible(context, id);
  await db.transaction(async (tx) => {
    const row = await lockInvoice(tx, id);
    if (!row) throw notFound("Supplier invoice");
    if (row.status !== "submitted" && row.status !== "disputed") {
      throw ruleError(
        BUSINESS_RULES.SUPPLIER_INVOICE_STATE,
        "Only a submitted or disputed invoice is decided",
        { status: row.status },
      );
    }
    const status = body.decision === "accept" ? "accepted" : "disputed";
    await tx
      .update(supplierInvoices)
      .set({
        status,
        decisionNote: body.note,
        decidedAt: new Date(),
        decidedBy: context.actor.id,
        updatedAt: new Date(),
      })
      .where(eq(supplierInvoices.id, id));
    await audit.record(tx, context, {
      action: status === "accepted" ? "supplier_invoice.accepted" : "supplier_invoice.disputed",
      entityType: "supplier_invoice",
      entityId: id,
      branchId: row.branchId,
      before: { status: row.status },
      after: { status, note: body.note },
    });
  });
  return getInvoice(context, id);
}

/** The supplier withdraws its own invoice unless it was accepted. */
export async function withdrawInvoice(
  context: AuthedContext,
  supplierId: string,
  id: string,
): Promise<SupplierInvoiceDto> {
  await db.transaction(async (tx) => {
    const row = await lockInvoice(tx, id);
    if (!row || row.supplierId !== supplierId) throw notFound("Invoice");
    if (row.status !== "submitted" && row.status !== "disputed") {
      throw ruleError(
        BUSINESS_RULES.SUPPLIER_INVOICE_STATE,
        "An accepted or withdrawn invoice cannot be withdrawn",
        { status: row.status },
      );
    }
    await tx
      .update(supplierInvoices)
      .set({ status: "withdrawn", updatedAt: new Date() })
      .where(eq(supplierInvoices.id, id));
    await audit.record(tx, context, {
      action: "supplier_invoice.withdrawn",
      entityType: "supplier_invoice",
      entityId: id,
      branchId: row.branchId,
      before: { status: row.status },
      after: { status: "withdrawn" },
    });
  });
  const row = await findInvoice(db, id);
  if (!row) throw notFound("Invoice");
  return oneDto(db, row);
}

/** The scan attached to an invoice. */
export async function invoiceFile(row: InvoiceRow) {
  if (!row.fileId) throw notFound("Invoice file");
  return readAttached(row.fileId, { type: INVOICE_OWNER_TYPE, id: row.id });
}

export async function staffInvoiceFile(context: AuthedContext, id: string) {
  return invoiceFile(await loadVisible(context, id));
}

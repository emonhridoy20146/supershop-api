/**
 * VAT-03/04/05: the sales and purchase registers (Mushak 6.2 / 6.1 style), the monthly summary
 * behind the 9.1 return, and credit/debit notes for returns (6.7 / 6.8 style). Every figure comes
 * from the posted documents: sales and their returns by the VAT rate copied onto each line;
 * receipts with the VAT on the bill and whether it is claimed; purchase returns with their share
 * of the receipt lines' VAT.
 */
import {
  addPaisa,
  BUSINESS_RULES,
  businessDateOf,
  CONFLICT_REASONS,
  divRoundHalfUp,
  formatPercentBp,
  formatTakaPlain,
  monthRange,
  paisa,
  subtractPaisa,
  VAT_NOTE_KIND_OF,
  type PurchaseRegisterRowDto,
  type SalesRegisterRowDto,
  type SortSpec,
  type VatNoteCandidateDto,
  type VatNoteDto,
  type VatNoteLineDto,
  type VatNoteSource,
  type VatRateLineDto,
  type VatRegisterTotalsDto,
  type VatSummaryDto,
} from "@supershop/shared";
import { db } from "../../db/client";
import { isPgError, PG_ERROR } from "../../db/errors";
import { conflictError, notFound, ruleError } from "../../lib/errors";
import { pageWindow } from "../../lib/pagination";
import type { AuthedContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import { CONTENT_TYPES, writeCsv, writeXlsx } from "../imports/tabular";
import { assertBranchInScope, isBranchVisible } from "../inventory/scope";
import { issueNumber } from "../org/number-series.service";
import { listBranchScope } from "../purchasing/common";
import { statutoryValue } from "../statutory/statutory.service";
import { adjustmentTotals } from "./input-credit.repository";
import * as vatRepository from "./vat.repository";
import type { VatNoteView } from "./vat.repository";
import { sellerIdentity } from "../org/seller-identity";

function scopeOf(context: AuthedContext, branchId: string | undefined) {
  if (branchId) assertBranchInScope(context, branchId);
  return listBranchScope(context, branchId);
}

function totalsOf(row: vatRepository.RegisterTotalsRow | undefined): VatRegisterTotalsDto {
  return {
    taxablePaisa: Number(row?.taxable ?? 0),
    vatPaisa: Number(row?.vat ?? 0),
    totalPaisa: Number(row?.total ?? 0),
  };
}

function salesRow(row: vatRepository.SalesRegisterRow): SalesRegisterRowDto {
  return {
    kind: row.kind,
    documentType: row.document_type,
    documentId: row.document_id,
    documentNumber: row.document_number,
    originalInvoiceNo: row.original_invoice_no,
    businessDate: row.business_date,
    branch: { id: row.branch_id, code: row.branch_code, name: row.branch_name },
    buyerName: row.buyer_name,
    buyerBin: row.buyer_bin,
    vatRateBp: Number(row.vat_rate_bp),
    exempt: row.exempt,
    taxablePaisa: Number(row.taxable),
    vatPaisa: Number(row.vat),
    totalPaisa: Number(row.total),
  };
}

function purchaseRow(row: vatRepository.PurchaseRegisterRow): PurchaseRegisterRowDto {
  return {
    kind: row.kind,
    documentId: row.document_id,
    documentNumber: row.document_number,
    businessDate: row.business_date,
    branch: { id: row.branch_id, code: row.branch_code, name: row.branch_name },
    supplier: { id: row.supplier_id, code: row.supplier_code, name: row.supplier_name },
    supplierBin: row.supplier_bin,
    supplierInvoiceNo: row.supplier_invoice_no,
    mushakNo: row.mushak_no,
    mushakDate: row.mushak_date,
    vatClaimable: row.vat_claimable,
    taxablePaisa: Number(row.taxable),
    vatPaisa: Number(row.vat),
    totalPaisa: Number(row.total),
  };
}

type RegisterQuery = {
  page: number;
  pageSize: number;
  sort: SortSpec<"businessDate">;
  branchId?: string | undefined;
  from: string;
  to: string;
};

export async function salesRegister(
  context: AuthedContext,
  query: RegisterQuery,
): Promise<{ rows: SalesRegisterRowDto[]; total: number; totals: VatRegisterTotalsDto }> {
  const scope = { branchIds: scopeOf(context, query.branchId), from: query.from, to: query.to };
  const { rows, totals } = await vatRepository.salesRegister(db, scope, {
    ...pageWindow(query),
    descending: query.sort.direction === "desc",
  });
  return { rows: rows.map(salesRow), total: totals?.rows ?? 0, totals: totalsOf(totals) };
}

export async function purchaseRegister(
  context: AuthedContext,
  query: RegisterQuery,
): Promise<{ rows: PurchaseRegisterRowDto[]; total: number; totals: VatRegisterTotalsDto }> {
  const scope = { branchIds: scopeOf(context, query.branchId), from: query.from, to: query.to };
  const { rows, totals } = await vatRepository.purchaseRegister(db, scope, {
    ...pageWindow(query),
    descending: query.sort.direction === "desc",
  });
  return { rows: rows.map(purchaseRow), total: totals?.rows ?? 0, totals: totalsOf(totals) };
}

/** A register file holds at most this many rows; a longer period is exported in parts. */
const EXPORT_MAX_ROWS = 50_000;

const money = (amount: number) => formatTakaPlain(paisa(amount));

export async function exportRegister(
  context: AuthedContext,
  which: "sales" | "purchase",
  query: { branchId?: string | undefined; from: string; to: string; format: "csv" | "xlsx" },
): Promise<{ bytes: Buffer; contentType: string; fileName: string }> {
  const scope = { branchIds: scopeOf(context, query.branchId), from: query.from, to: query.to };
  const page = { limit: EXPORT_MAX_ROWS, offset: 0, descending: false };
  let header: string[];
  let cells: string[][];
  if (which === "sales") {
    const { rows, totals } = await vatRepository.salesRegister(db, scope, page);
    header = [
      "Date",
      "Type",
      "Invoice / return no",
      "Original invoice",
      "Branch",
      "Buyer",
      "Buyer BIN",
      "VAT rate",
      "Exempt",
      "Taxable value",
      "VAT",
      "Total",
    ];
    cells = rows
      .map(salesRow)
      .map((row) => [
        row.businessDate,
        row.kind === "sale" ? "Sale" : "Return",
        row.documentNumber,
        row.originalInvoiceNo ?? "",
        row.branch.code,
        row.buyerName ?? "",
        row.buyerBin ?? "",
        formatPercentBp(row.vatRateBp),
        row.exempt ? "Yes" : "No",
        money(row.taxablePaisa),
        money(row.vatPaisa),
        money(row.totalPaisa),
      ]);
    const sum = totalsOf(totals);
    cells.push([
      "",
      "Total",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      money(sum.taxablePaisa),
      money(sum.vatPaisa),
      money(sum.totalPaisa),
    ]);
  } else {
    const { rows, totals } = await vatRepository.purchaseRegister(db, scope, page);
    header = [
      "Date",
      "Type",
      "Receipt / return no",
      "Branch",
      "Supplier",
      "Supplier BIN",
      "Supplier invoice",
      "Mushak no",
      "Mushak date",
      "VAT claimed",
      "Taxable value",
      "VAT",
      "Total",
    ];
    cells = rows
      .map(purchaseRow)
      .map((row) => [
        row.businessDate,
        row.kind === "receipt" ? "Purchase" : "Return",
        row.documentNumber ?? "",
        row.branch.code,
        row.supplier.name,
        row.supplierBin ?? "",
        row.supplierInvoiceNo ?? "",
        row.mushakNo ?? "",
        row.mushakDate ?? "",
        row.vatClaimable ? "Yes" : "No",
        money(row.taxablePaisa),
        money(row.vatPaisa),
        money(row.totalPaisa),
      ]);
    const sum = totalsOf(totals);
    cells.push([
      "",
      "Total",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      money(sum.taxablePaisa),
      money(sum.vatPaisa),
      money(sum.totalPaisa),
    ]);
  }
  const bytes =
    query.format === "csv"
      ? writeCsv(header, cells)
      : await writeXlsx([
          { name: which === "sales" ? "Sales register" : "Purchase register", header, rows: cells },
        ]);
  return {
    bytes,
    contentType: CONTENT_TYPES[query.format],
    fileName: `${which}-register-${query.from}-to-${query.to}.${query.format}`,
  };
}

export async function summary(
  context: AuthedContext,
  query: { month: string; branchId?: string | undefined },
  /** ORG-13: a legal entity's branches and registration (the VAT return of that entity). */
  entity?: { readonly branchIds: readonly string[]; readonly vatRegistered: boolean },
): Promise<VatSummaryDto> {
  const { from, to } = monthRange(query.month);
  const scope = {
    branchIds: entity ? entity.branchIds : scopeOf(context, query.branchId),
    from,
    to,
  };
  const [output, input, notes, registered, adjustmentRows] = await Promise.all([
    vatRepository.outputByRate(db, scope),
    vatRepository.inputTotals(db, scope),
    vatRepository.countNotes(db, scope),
    entity
      ? Promise.resolve(entity.vatRegistered)
      : query.branchId
        ? sellerIdentity(db, query.branchId).then((identity) => identity.vatRegistered)
        : vatRepository.vatRegistered(db),
    adjustmentTotals(db, scope),
  ]);
  const byRate = (kind: "sale" | "return"): VatRateLineDto[] => {
    const rates = new Map<number, { taxable: number; vat: number }>();
    for (const row of output) {
      const rate = Number(row.vat_rate_bp);
      if (row.kind !== kind || row.exempt || rate === 0) continue;
      const entry = rates.get(rate) ?? { taxable: 0, vat: 0 };
      // Returns are negative in the register; the summary shows them as amounts to subtract.
      const sign = kind === "return" ? -1 : 1;
      rates.set(rate, {
        taxable: addPaisa(paisa(entry.taxable), paisa(sign * Number(row.taxable))),
        vat: addPaisa(paisa(entry.vat), paisa(sign * Number(row.vat))),
      });
    }
    return [...rates.entries()]
      .sort((a, b) => b[0] - a[0])
      .map(([vatRateBp, value]) => ({
        vatRateBp,
        taxablePaisa: value.taxable,
        vatPaisa: value.vat,
      }));
  };
  const sales = byRate("sale");
  const returns = byRate("return");
  const sumOf = (rows: readonly { readonly total: string }[]) =>
    addPaisa(...rows.map((row) => paisa(Number(row.total))));
  const exemptSalesPaisa = sumOf(output.filter((row) => row.exempt));
  const zeroRatedSalesPaisa = sumOf(
    output.filter((row) => !row.exempt && Number(row.vat_rate_bp) === 0),
  );
  const netOutputVatPaisa = subtractPaisa(
    addPaisa(...sales.map((row) => paisa(row.vatPaisa))),
    addPaisa(...returns.map((row) => paisa(row.vatPaisa))),
  );
  const pick = (kind: "receipt" | "return", claimable: boolean, field: "taxable" | "vat") =>
    addPaisa(
      ...input
        .filter((row) => row.kind === kind && row.vat_claimable === claimable)
        .map((row) => paisa(Number(row[field]))),
    );
  const claimableVatPaisa = pick("receipt", true, "vat");
  // Purchase returns are negative in the register.
  const returnsVatPaisa = paisa(-pick("return", true, "vat"));
  const netInputVatPaisa = subtractPaisa(claimableVatPaisa, returnsVatPaisa);
  const adjusted = (kind: "increasing" | "decreasing") =>
    addPaisa(
      ...adjustmentRows.filter((row) => row.kind === kind).map((row) => paisa(Number(row.vat))),
    );
  const increasingPaisa = adjusted("increasing");
  const decreasingPaisa = adjusted("decreasing");
  const noteCount = (kind: "credit" | "debit") => notes.find((row) => row.kind === kind)?.n ?? 0;
  return {
    month: query.month,
    from,
    to,
    branchId: query.branchId ?? null,
    vatRegistered: registered,
    output: { sales, returns, exemptSalesPaisa, zeroRatedSalesPaisa, netOutputVatPaisa },
    input: {
      claimableTaxablePaisa: pick("receipt", true, "taxable"),
      claimableVatPaisa,
      notClaimableVatPaisa: pick("receipt", false, "vat"),
      returnsVatPaisa,
      netInputVatPaisa,
    },
    adjustments: { increasingPaisa, decreasingPaisa },
    netPayablePaisa: subtractPaisa(
      addPaisa(subtractPaisa(netOutputVatPaisa, netInputVatPaisa), increasingPaisa),
      decreasingPaisa,
    ),
    notes: { creditNotes: noteCount("credit"), debitNotes: noteCount("debit") },
  };
}

// ---------------------------------------------------------------------------------------------
// Credit and debit notes

function noteDto(view: VatNoteView): VatNoteDto {
  const { note } = view;
  return {
    id: note.id,
    number: note.number,
    kind: note.kind,
    sourceType: note.sourceType,
    sourceId: note.sourceId,
    sourceNumber: view.sourceNumber,
    branch: view.branch,
    businessDate: note.businessDate,
    partyName: note.partyName,
    partyBin: note.partyBin,
    partyAddress: note.partyAddress,
    originalDocumentNo: note.originalDocumentNo,
    originalDocumentDate: note.originalDocumentDate,
    reason: note.reason,
    lines: note.lines,
    taxablePaisa: note.taxablePaisa,
    vatPaisa: note.vatPaisa,
    totalPaisa: note.totalPaisa,
    createdBy: note.createdBy ? { id: note.createdBy, name: view.creatorName ?? "" } : null,
    createdAt: note.createdAt.toISOString(),
  };
}

export async function getNote(context: AuthedContext, id: string): Promise<VatNoteDto> {
  const view = await vatRepository.noteView(db, id);
  if (!view || !isBranchVisible(context, view.note.branchId)) throw notFound("VAT note");
  return noteDto(view);
}

export async function listNotes(
  context: AuthedContext,
  query: {
    page: number;
    pageSize: number;
    sort: SortSpec<"businessDate" | "createdAt">;
    kind?: "credit" | "debit" | undefined;
    branchId?: string | undefined;
    from?: string | undefined;
    to?: string | undefined;
  },
): Promise<{ rows: VatNoteDto[]; total: number }> {
  const { rows, total } = await vatRepository.listNotes(
    db,
    { ...query, branchIds: scopeOf(context, query.branchId) },
    { ...pageWindow(query), field: query.sort.field, descending: query.sort.direction === "desc" },
  );
  return { rows: rows.map(noteDto), total };
}

export async function candidates(
  context: AuthedContext,
  query: {
    sourceType: VatNoteSource;
    branchId?: string | undefined;
    from?: string | undefined;
    to?: string | undefined;
  },
): Promise<VatNoteCandidateDto[]> {
  const rows = await vatRepository.noteCandidates(db, query.sourceType, {
    branchIds: scopeOf(context, query.branchId),
    from: query.from,
    to: query.to,
  });
  return rows.map((row) => ({
    sourceType: query.sourceType,
    sourceId: row.id,
    sourceNumber: row.number,
    businessDate: row.business_date,
    branch: { id: row.branch_id, code: row.branch_code, name: row.branch_name },
    partyName: row.party_name,
    totalPaisa: Number(row.total),
    vatPaisa: Number(row.vat),
  }));
}

interface NoteContent {
  readonly branchId: string;
  readonly partyName: string | null;
  readonly partyBin: string | null;
  readonly partyAddress: string | null;
  readonly originalDocumentNo: string | null;
  readonly originalDocumentDate: string | null;
  readonly reason: string;
  readonly lines: VatNoteLineDto[];
}

async function contentOf(sourceType: VatNoteSource, sourceId: string): Promise<NoteContent> {
  if (sourceType === "sale_return") {
    const rows = await vatRepository.saleReturnForNote(db, sourceId);
    const [first] = rows;
    if (!first) throw notFound("Sale return");
    const lines = rows
      .map((row) => ({
        vatRateBp: Number(row.vat_rate_bp),
        taxablePaisa: Number(row.taxable),
        vatPaisa: Number(row.vat),
      }))
      .filter((line) => line.vatPaisa > 0);
    return {
      branchId: first.branch_id,
      partyName: first.buyer_name ?? first.customer_name,
      partyBin: first.buyer_bin,
      partyAddress: first.buyer_address ?? first.customer_address,
      originalDocumentNo: first.invoice_no,
      originalDocumentDate: first.sale_date,
      reason: first.reason,
      lines,
    };
  }
  if (sourceType === "supplier_claim") {
    const claim = await vatRepository.supplierClaimForNote(db, sourceId);
    if (!claim) throw notFound("Supplier claim");
    if (claim.status !== "settled") {
      throw ruleError(BUSINESS_RULES.VAT_NOTE_INVALID, "Settle the claim first");
    }
    const vat = Number(claim.vat ?? 0);
    return {
      branchId: claim.branch_id,
      partyName: claim.supplier_name,
      partyBin: claim.supplier_bin,
      partyAddress: claim.supplier_address,
      originalDocumentNo: claim.supplier_invoice_no,
      originalDocumentDate: claim.receipt_date,
      reason: `Price difference (claim ${claim.number ?? ""}): ${claim.description}`.slice(0, 300),
      lines: vat > 0 ? [purchaseNoteLine(Number(claim.accepted ?? 0), vat)] : [],
    };
  }
  const row = await vatRepository.purchaseReturnForNote(db, sourceId);
  if (!row) throw notFound("Purchase return");
  if (row.status !== "posted") {
    throw ruleError(BUSINESS_RULES.VAT_NOTE_INVALID, "Post the purchase return first");
  }
  const vat = Number(row.vat);
  return {
    branchId: row.branch_id,
    partyName: row.supplier_name,
    partyBin: row.supplier_bin,
    partyAddress: row.supplier_address,
    originalDocumentNo: row.supplier_invoice_no,
    originalDocumentDate: row.receipt_date,
    reason: row.reason,
    // A purchase return keeps one VAT figure (the receipt lines' share); its rate is the
    // effective one, VAT ÷ taxable value (D-104).
    lines: vat > 0 ? [purchaseNoteLine(Number(row.total), vat)] : [],
  };
}

function purchaseNoteLine(totalPaisa: number, vatPaisa: number): VatNoteLineDto {
  const taxablePaisa = subtractPaisa(paisa(totalPaisa), paisa(vatPaisa));
  return {
    vatRateBp:
      taxablePaisa > 0
        ? Number(divRoundHalfUp(BigInt(vatPaisa) * 10_000n, BigInt(taxablePaisa)))
        : 0,
    taxablePaisa,
    vatPaisa,
  };
}

export async function createNote(
  context: AuthedContext,
  body: {
    readonly id: string;
    readonly sourceType: VatNoteSource;
    readonly sourceId: string;
    readonly reason?: string | undefined;
    readonly partyName?: string | undefined;
    readonly partyAddress?: string | undefined;
    readonly partyBin?: string | undefined;
  },
): Promise<{ note: VatNoteDto; created: boolean }> {
  const existing =
    (await vatRepository.findNote(db, body.id)) ??
    (await vatRepository.noteOfSource(db, body.sourceType, body.sourceId));
  if (existing) {
    if (existing.sourceId !== body.sourceId || existing.sourceType !== body.sourceType) {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "A different note has this id");
    }
    if (existing.id !== body.id) {
      throw ruleError(
        BUSINESS_RULES.VAT_NOTE_INVALID,
        `This return has note ${existing.number} already`,
        {
          noteId: existing.id,
        },
      );
    }
    return { note: await getNote(context, existing.id), created: false };
  }
  const content = await contentOf(body.sourceType, body.sourceId);
  assertBranchInScope(context, content.branchId);
  const vatPaisa = addPaisa(...content.lines.map((line) => paisa(line.vatPaisa)));
  if (vatPaisa <= 0) {
    throw ruleError(
      BUSINESS_RULES.VAT_NOTE_INVALID,
      "This return carries no VAT; it needs no note",
    );
  }
  const taxablePaisa = addPaisa(...content.lines.map((line) => paisa(line.taxablePaisa)));
  const kind = VAT_NOTE_KIND_OF[body.sourceType];
  const businessDate = businessDateOf(new Date());
  // VAT-14: what the caller gives takes the place of what the return carries.
  const party = {
    partyName: body.partyName ?? content.partyName,
    partyAddress: body.partyAddress ?? content.partyAddress,
    partyBin: body.partyBin ?? content.partyBin,
  };
  const threshold = await statutoryValue("vat.noteRecipientThresholdPaisa", businessDate);
  if (vatPaisa > threshold) {
    const missing = (["partyName", "partyAddress", "partyBin"] as const).filter(
      (field) => !party[field],
    );
    if (missing.length > 0) {
      throw ruleError(
        BUSINESS_RULES.VAT_NOTE_RECIPIENT_REQUIRED,
        `A note with VAT above ${formatTakaPlain(paisa(threshold))} needs the recipient's name, address and BIN`,
        { missing, thresholdPaisa: threshold },
      );
    }
  }
  try {
    await db.transaction(async (tx) => {
      const number = await issueNumber(tx, {
        branchId: content.branchId,
        docType: kind === "credit" ? "vat_credit_note" : "vat_debit_note",
        businessDate,
      });
      await vatRepository.insertNote(tx, {
        id: body.id,
        number,
        kind,
        sourceType: body.sourceType,
        sourceId: body.sourceId,
        branchId: content.branchId,
        businessDate,
        ...party,
        originalDocumentNo: content.originalDocumentNo,
        originalDocumentDate: content.originalDocumentDate,
        reason: body.reason ?? content.reason,
        lines: content.lines,
        taxablePaisa,
        vatPaisa,
        totalPaisa: addPaisa(taxablePaisa, vatPaisa),
        createdBy: context.actor.id,
      });
      await audit.record(tx, context, {
        action: "vat_note.created",
        entityType: "vat_note",
        entityId: body.id,
        branchId: content.branchId,
        after: { number, kind, sourceType: body.sourceType, sourceId: body.sourceId, vatPaisa },
      });
    });
  } catch (error) {
    if (isPgError(error, PG_ERROR.UNIQUE_VIOLATION, "vat_notes_source_uq")) {
      throw ruleError(BUSINESS_RULES.VAT_NOTE_INVALID, "This return has its note already");
    }
    throw error;
  }
  return { note: await getNote(context, body.id), created: true };
}

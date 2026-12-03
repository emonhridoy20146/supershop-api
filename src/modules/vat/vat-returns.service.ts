/**
 * VAT-11: Mushak-6.10, the month's purchase and sales invoices above the statutory threshold,
 * with the other party's name, address and BIN (JSON, XLSX, PDF).
 * VAT-12: the Mushak-9.1 return for a month, built from the same figures as the monthly summary
 * (VAT-04) and the adjustments (VAT-15/16): supplies by rate gross of returns, purchases claimed,
 * increasing adjustments (debit notes, input VAT taken back) and decreasing adjustments (credit
 * notes, late claims). Exported as a versioned JSON file or an XLSX workbook; NBR offers no
 * import or submission interface yet (D-115).
 */
import {
  addPaisa,
  formatBDT,
  formatTakaPlain,
  monthRange,
  paisa,
  subtractPaisa,
  VAT_RETURN_FILE_VERSION,
  vatReturnDueDate,
  formatPercentBp,
  type Mushak610Dto,
  type Mushak610RowDto,
  type VatReturnDto,
} from "@supershop/shared";
import { db } from "../../db/client";
import { forbidden, notFound } from "../../lib/errors";
import { PdfLayout } from "../../lib/pdf-layout";
import type { AuthedContext } from "../../lib/request-context";
import { CONTENT_TYPES, writeXlsx } from "../imports/tabular";
import { assertBranchInScope } from "../inventory/scope";
import { listBranchScope } from "../purchasing/common";
import { statutoryValue } from "../statutory/statutory.service";
import { adjustmentTotals } from "./input-credit.repository";
import * as documentsRepository from "./vat-documents.repository";
import type { Mushak610SourceRow } from "./vat-documents.repository";
import { summary } from "./vat.service";
import * as entitiesRepository from "../org/legal-entities.repository";
import { entityIdentity } from "../org/seller-identity";

function rowDto(row: Mushak610SourceRow): Mushak610RowDto {
  return {
    documentId: row.document_id,
    documentNumber: row.document_number,
    invoiceNo: row.invoice_no,
    invoiceDate: row.invoice_date,
    branch: { id: row.branch_id, code: row.branch_code, name: row.branch_name },
    partyName: row.party_name,
    partyAddress: row.party_address,
    partyBin: row.party_bin,
    valuePaisa: Number(row.value),
    vatPaisa: Number(row.vat),
  };
}

export async function mushak610(
  context: AuthedContext,
  query: { month: string; branchId?: string | undefined },
): Promise<Mushak610Dto> {
  if (query.branchId) assertBranchInScope(context, query.branchId);
  const { from, to } = monthRange(query.month);
  const above = await statutoryValue("vat.mushak610ThresholdPaisa", to);
  const scope = { branchIds: listBranchScope(context, query.branchId), from, to, above };
  const [purchaseRows, salesRows] = await Promise.all([
    documentsRepository.largePurchases(db, scope),
    documentsRepository.largeSales(db, scope),
  ]);
  const purchases = purchaseRows.map(rowDto);
  const sales = salesRows.map(rowDto);
  const sum = (rows: readonly Mushak610RowDto[], pick: (row: Mushak610RowDto) => number) =>
    addPaisa(...rows.map((row) => paisa(pick(row))));
  return {
    month: query.month,
    from,
    to,
    branchId: query.branchId ?? null,
    thresholdPaisa: above,
    purchases,
    sales,
    totals: {
      purchaseValuePaisa: sum(purchases, (row) => row.valuePaisa),
      purchaseVatPaisa: sum(purchases, (row) => row.vatPaisa),
      salesValuePaisa: sum(sales, (row) => row.valuePaisa),
      salesVatPaisa: sum(sales, (row) => row.vatPaisa),
    },
  };
}

const MUSHAK_610_HEADER = [
  "Date",
  "Invoice no",
  "Our document",
  "Branch",
  "Name",
  "Address",
  "BIN",
  "Value incl. VAT",
  "VAT",
];

function mushak610Cells(rows: readonly Mushak610RowDto[]): string[][] {
  return rows.map((row) => [
    row.invoiceDate,
    row.invoiceNo ?? "",
    row.documentNumber ?? "",
    row.branch.code,
    row.partyName ?? "",
    row.partyAddress ?? "",
    row.partyBin ?? "",
    formatTakaPlain(paisa(row.valuePaisa)),
    formatTakaPlain(paisa(row.vatPaisa)),
  ]);
}

async function mushak610Pdf(list: Mushak610Dto): Promise<Buffer> {
  const identity = await documentsRepository.businessIdentity(db);
  const name = identity?.legal_name ?? identity?.name ?? "";
  const layout = new PdfLayout(`Mushak-6.10 ${list.month}`, name, true);
  layout.header({
    businessName: name,
    businessLines: [identity?.address ?? null, identity?.bin ? `BIN ${identity.bin}` : null],
    title: "INVOICES ABOVE THE THRESHOLD",
    subtitleLines: [
      "Mushak-6.10",
      `Tax period ${list.month}`,
      `Invoices above ${formatBDT(paisa(list.thresholdPaisa))}`,
    ],
  });
  const columns = [
    { label: "Date", share: 0.08, align: "left" as const },
    { label: "Invoice no", share: 0.11, align: "left" as const },
    { label: "Our document", share: 0.11, align: "left" as const },
    { label: "Name", share: 0.16, align: "left" as const },
    { label: "Address", share: 0.22, align: "left" as const },
    { label: "BIN", share: 0.1, align: "left" as const },
    { label: "Value incl. VAT", share: 0.12, align: "right" as const },
    { label: "VAT", share: 0.1, align: "right" as const },
  ];
  const cells = (rows: readonly Mushak610RowDto[]) =>
    rows.map((row) => [
      row.invoiceDate,
      row.invoiceNo ?? "",
      row.documentNumber ?? "",
      row.partyName ?? "",
      row.partyAddress ?? "",
      row.partyBin ?? "",
      formatBDT(paisa(row.valuePaisa)),
      formatBDT(paisa(row.vatPaisa)),
    ]);
  layout.table(
    "Part 1 — Purchases",
    columns,
    cells(list.purchases),
    "No purchase invoice above the threshold.",
  );
  layout.pairs(
    [
      ["Purchases, value", formatBDT(paisa(list.totals.purchaseValuePaisa))],
      ["Purchases, VAT", formatBDT(paisa(list.totals.purchaseVatPaisa))],
    ],
    false,
  );
  layout.table(
    "Part 2 — Sales",
    columns,
    cells(list.sales),
    "No sales invoice above the threshold.",
  );
  layout.pairs(
    [
      ["Sales, value", formatBDT(paisa(list.totals.salesValuePaisa))],
      ["Sales, VAT", formatBDT(paisa(list.totals.salesVatPaisa))],
    ],
    false,
  );
  layout.signatures(["Prepared by", "Authorised signature"]);
  return layout.finish(`${name} · Mushak-6.10 · ${list.month}`);
}

export async function exportMushak610(
  context: AuthedContext,
  query: { month: string; branchId?: string | undefined; format: "xlsx" | "pdf" },
): Promise<{ bytes: Buffer; contentType: string; fileName: string }> {
  const list = await mushak610(context, query);
  const fileName = `mushak-6.10-${list.month}.${query.format}`;
  if (query.format === "pdf") {
    return { bytes: await mushak610Pdf(list), contentType: "application/pdf", fileName };
  }
  const bytes = await writeXlsx([
    { name: "Purchases", header: MUSHAK_610_HEADER, rows: mushak610Cells(list.purchases) },
    { name: "Sales", header: MUSHAK_610_HEADER, rows: mushak610Cells(list.sales) },
  ]);
  return { bytes, contentType: CONTENT_TYPES.xlsx, fileName };
}

// ---------------------------------------------------------------------------------------------
// VAT-12

export async function vatReturn(
  context: AuthedContext,
  query: { month: string; legalEntityId?: string | undefined },
): Promise<VatReturnDto> {
  // A return is filed per legal entity (one BIN, ORG-13) by a user of every branch.
  if (listBranchScope(context, undefined) !== "all") {
    throw forbidden("The VAT return covers every branch; ask a user with access to all branches");
  }
  const entity = query.legalEntityId
    ? await entitiesRepository.findEntity(db, query.legalEntityId)
    : await entitiesRepository.defaultEntity(db);
  if (!entity) throw notFound("Legal entity");
  const identity = await entityIdentity(db, entity.id);
  if (!identity) throw notFound("Legal entity");
  const branchIds = await entitiesRepository.branchIdsOf(db, entity.id);
  const { from, to } = monthRange(query.month);
  const [figures, adjustmentRows, dueDay] = await Promise.all([
    summary(
      context,
      { month: query.month },
      { branchIds, vatRegistered: identity.vatRegistered },
    ),
    adjustmentTotals(db, { branchIds, from, to }),
    statutoryValue("vat.returnDueDay", to),
  ]);
  const adjusted = (reason: string) =>
    addPaisa(
      ...adjustmentRows.filter((row) => row.reason === reason).map((row) => paisa(Number(row.vat))),
    );
  const outputVatPaisa = addPaisa(...figures.output.sales.map((row) => paisa(row.vatPaisa)));
  const creditNotesVatPaisa = addPaisa(...figures.output.returns.map((row) => paisa(row.vatPaisa)));
  const inputVatPaisa = paisa(figures.input.claimableVatPaisa);
  const debitNotesVatPaisa = paisa(figures.input.returnsVatPaisa);
  const bankPaymentMissingPaisa = adjusted("bank_payment_missing");
  const lateClaimsPaisa = adjusted("late_claim");
  const increasing = addPaisa(debitNotesVatPaisa, bankPaymentMissingPaisa);
  const decreasing = addPaisa(creditNotesVatPaisa, lateClaimsPaisa);
  return {
    fileVersion: VAT_RETURN_FILE_VERSION,
    month: query.month,
    from,
    to,
    dueDate: vatReturnDueDate(query.month, dueDay),
    business: {
      name: identity.legalName ?? identity.name,
      bin: identity.bin,
      vatRegistered: identity.vatRegistered,
    },
    legalEntity: { id: entity.id, code: entity.code, name: entity.name },
    supplies: {
      byRate: figures.output.sales,
      zeroRatedPaisa: figures.output.zeroRatedSalesPaisa,
      exemptPaisa: figures.output.exemptSalesPaisa,
      outputVatPaisa,
    },
    purchases: {
      claimableTaxablePaisa: figures.input.claimableTaxablePaisa,
      claimableVatPaisa: figures.input.claimableVatPaisa,
      notClaimableVatPaisa: figures.input.notClaimableVatPaisa,
      inputVatPaisa,
    },
    increasingAdjustments: {
      debitNotesVatPaisa,
      bankPaymentMissingPaisa,
      totalPaisa: increasing,
    },
    decreasingAdjustments: { creditNotesVatPaisa, lateClaimsPaisa, totalPaisa: decreasing },
    netPayablePaisa: subtractPaisa(
      addPaisa(subtractPaisa(outputVatPaisa, inputVatPaisa), increasing),
      decreasing,
    ),
    notes: figures.notes,
    generatedAt: new Date().toISOString(),
  };
}

export async function exportVatReturn(
  context: AuthedContext,
  query: { month: string; format: "json" | "xlsx" },
): Promise<{ bytes: Buffer; contentType: string; fileName: string }> {
  const data = await vatReturn(context, query);
  const fileName = `mushak-9.1-${data.month}.${query.format}`;
  if (query.format === "json") {
    return {
      bytes: Buffer.from(JSON.stringify(data, null, 2)),
      contentType: "application/json",
      fileName,
    };
  }
  const money = (amount: number) => formatTakaPlain(paisa(amount));
  const rows: string[][] = [
    ["Business", data.business.name, ""],
    ["BIN", data.business.bin ?? "", ""],
    ["Tax period", data.month, ""],
    ["Due by", data.dueDate, ""],
    ["", "", ""],
    ["Supplies", "Taxable value", "VAT"],
    ...data.supplies.byRate.map((line) => [
      `Supplies at ${formatPercentBp(line.vatRateBp)}`,
      money(line.taxablePaisa),
      money(line.vatPaisa),
    ]),
    ["Zero-rated supplies", money(data.supplies.zeroRatedPaisa), money(0)],
    ["Exempt supplies", money(data.supplies.exemptPaisa), money(0)],
    ["Output VAT", "", money(data.supplies.outputVatPaisa)],
    ["", "", ""],
    ["Purchases", "Taxable value", "VAT"],
    [
      "Purchases with input credit",
      money(data.purchases.claimableTaxablePaisa),
      money(data.purchases.claimableVatPaisa),
    ],
    ["VAT on purchases without credit", "", money(data.purchases.notClaimableVatPaisa)],
    ["Input VAT", "", money(data.purchases.inputVatPaisa)],
    ["", "", ""],
    ["Increasing adjustments", "", ""],
    ["Debit notes (purchase returns)", "", money(data.increasingAdjustments.debitNotesVatPaisa)],
    [
      "Purchases not paid through a bank",
      "",
      money(data.increasingAdjustments.bankPaymentMissingPaisa),
    ],
    ["Total increasing", "", money(data.increasingAdjustments.totalPaisa)],
    ["Decreasing adjustments", "", ""],
    ["Credit notes (sales returns)", "", money(data.decreasingAdjustments.creditNotesVatPaisa)],
    ["Input VAT claimed late", "", money(data.decreasingAdjustments.lateClaimsPaisa)],
    ["Total decreasing", "", money(data.decreasingAdjustments.totalPaisa)],
    ["", "", ""],
    [
      data.netPayablePaisa >= 0 ? "Net VAT payable" : "Carried forward",
      "",
      money(Math.abs(data.netPayablePaisa)),
    ],
  ];
  const bytes = await writeXlsx([{ name: "Mushak-9.1", header: ["Item", "Value", "VAT"], rows }]);
  return { bytes, contentType: CONTENT_TYPES.xlsx, fileName };
}

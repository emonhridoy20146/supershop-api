/**
 * The supplier portal (SUP-01…06; D-124). The supplier comes from the signed-in account, never
 * from the request; ids in the URL only pick among that supplier's documents, and anything else
 * is "not found". Every read runs in `asSupplier()`, where PostgreSQL RLS is a second wall.
 */
import {
  businessDateOf,
  formatTakaPlain,
  paisa,
  type BranchRefDto,
  type PortalDashboardDto,
  type PortalGoodsReceiptDto,
  type PortalGoodsReceiptListItemDto,
  type PortalLedgerDto,
  type PortalLineVariantDto,
  type PortalPaymentDto,
  type PortalProductDto,
  type PortalPurchaseOrderDto,
  type PortalPurchaseOrderListItemDto,
  type PortalPurchaseReturnDto,
  type PortalPurchaseReturnListItemDto,
  type PortalSupplierDto,
} from "@supershop/shared";
import { db, type Tx } from "../../db/client";
import { forbidden, notFound } from "../../lib/errors";
import { pageWindow } from "../../lib/pagination";
import { PdfLayout } from "../../lib/pdf-layout";
import type { AuthedContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import { findUser } from "../auth/auth.repository";
import { writeCsv } from "../imports/tabular";
import { findBusiness } from "../org/business.repository";
import * as ordersRepository from "../purchasing/purchase-orders.repository";
import { renderPurchaseOrderPdf } from "../purchasing/purchase-order-pdf";
import { documentOf, pdfFileName, supplierResponseOf } from "../purchasing/purchase-orders.service";
import * as ledgerRepository from "../suppliers/supplier-ledger.repository";
import { toEntryDto } from "../suppliers/supplier-ledger.service";
import { findSupplier } from "../suppliers/suppliers.repository";
import * as repository from "./portal.repository";
import { asSupplier } from "./scope";

type ListResult<T> = { rows: T[]; total: number };
type PageQuery = { page: number; pageSize: number };
type RangeQuery = { from?: string | undefined; to?: string | undefined };

/**
 * The signed-in user's supplier. Checked on every request (as the app role, before the RLS
 * transaction): a supplier deactivated after sign-in loses access at once.
 */
/** AUTH-13: every file a portal user downloads is in the audit log. */
export async function recordDownload(
  context: AuthedContext,
  download: {
    readonly entityType:
      "purchase_order" | "supplier" | "supplier_document" | "withholding" | "supplier_invoice";
    readonly entityId: string | null;
    readonly document: string;
    readonly fileName: string;
  },
): Promise<void> {
  const supplierId = await supplierIdOf(context);
  await db.transaction((tx) =>
    audit.record(tx, context, {
      action: "portal.downloaded",
      entityType: download.entityType,
      entityId: download.entityId ?? supplierId,
      after: { supplierId, document: download.document, fileName: download.fileName },
    }),
  );
}

export async function supplierIdOf(context: AuthedContext): Promise<string> {
  if (context.actor.type !== "supplier") throw forbidden("This is the supplier portal");
  const user = await findUser(db, context.actor.id);
  if (!user?.supplierId) throw forbidden("This account is not linked to a supplier");
  const supplier = await findSupplier(db, user.supplierId);
  if (!supplier?.isActive) throw forbidden("This supplier account is closed");
  return supplier.id;
}

async function inScope<T>(
  context: AuthedContext,
  work: (tx: Tx, supplierId: string) => Promise<T>,
): Promise<T> {
  const supplierId = await supplierIdOf(context);
  return asSupplier(supplierId, (tx) => work(tx, supplierId));
}

const branchRef = (row: {
  branch_id: string;
  branch_code: string;
  branch_name: string;
}): BranchRefDto => ({ id: row.branch_id, code: row.branch_code, name: row.branch_name });

const variantRef = (row: repository.VariantColumns): PortalLineVariantDto => ({
  sku: row.sku,
  name: row.name,
  productName: row.product_name,
  unitCode: row.unit_code,
  supplierSku: row.supplier_sku,
});

function supplierDto(row: NonNullable<Awaited<ReturnType<typeof repository.supplier>>>) {
  return {
    id: row.id,
    code: row.code,
    name: row.name,
    paymentTermsDays: row.payment_terms_days,
    showStock: row.portal_show_stock,
    shareForecast: row.portal_share_forecast,
    isConsignment: row.is_consignment,
  } satisfies PortalSupplierDto;
}

async function requireSupplierRow(tx: Tx, supplierId: string) {
  const row = await repository.supplier(tx, supplierId);
  if (!row) throw forbidden("This account is not linked to a supplier");
  return row;
}

// SUP-01

export function me(context: AuthedContext): Promise<PortalSupplierDto> {
  return inScope(context, async (tx, supplierId) =>
    supplierDto(await requireSupplierRow(tx, supplierId)),
  );
}

export function dashboard(context: AuthedContext): Promise<PortalDashboardDto> {
  return inScope(context, async (tx, supplierId) => {
    const supplier = await requireSupplierRow(tx, supplierId);
    const [figures, bills, last] = await Promise.all([
      repository.dashboardFigures(tx, supplierId),
      repository.overdue(tx, supplierId, businessDateOf(new Date())),
      repository.lastPayment(tx, supplierId),
    ]);
    return {
      supplier: supplierDto(supplier),
      balancePaisa: figures.balancePaisa,
      overduePaisa: bills.overduePaisa,
      overdueBills: bills.overdueBills,
      openBills: bills.openBills,
      advancePaisa: figures.advancePaisa,
      openOrders: figures.openOrders,
      lastPayment: last
        ? {
            id: last.id,
            number: last.number,
            businessDate: last.business_date,
            amountPaisa: last.amount_paisa,
            method: last.method,
          }
        : null,
    };
  });
}

// SUP-02: purchase orders

function orderListItem(row: repository.OrderRow): PortalPurchaseOrderListItemDto {
  return {
    id: row.id,
    number: row.number,
    status: row.status,
    branch: branchRef(row),
    orderDate: row.order_date,
    expectedDate: row.expected_date,
    lineCount: row.line_count,
    totalPaisa: row.total_paisa,
  };
}

export function orders(
  context: AuthedContext,
  query: PageQuery & RangeQuery & { status?: string | undefined },
): Promise<ListResult<PortalPurchaseOrderListItemDto>> {
  return inScope(context, async (tx, supplierId) => {
    const { rows, total } = await repository.orders(tx, supplierId, query, pageWindow(query));
    return { rows: rows.map(orderListItem), total };
  });
}

export async function order(context: AuthedContext, id: string): Promise<PortalPurchaseOrderDto> {
  const dto = await orderUnderRls(context, id);
  // SRM-08: the supplier's own answer and the line ids to propose against (read as the app role
  // once RLS has shown the order is theirs).
  const [row, items] = await Promise.all([
    ordersRepository.findOrder(db, id),
    ordersRepository.orderItems(db, id),
  ]);
  return {
    ...dto,
    supplierResponse: row ? await supplierResponseOf(db, row, items) : null,
    lineIds: items.map((item) => item.id),
  };
}

function orderUnderRls(context: AuthedContext, id: string): Promise<PortalPurchaseOrderDto> {
  return inScope(context, async (tx, supplierId) => {
    const row = await repository.order(tx, supplierId, id);
    if (!row) throw notFound("Purchase order");
    const [lines, receipts] = await Promise.all([
      repository.orderLines(tx, supplierId, id),
      repository.receiptsOfOrder(tx, supplierId, id),
    ]);
    return {
      ...orderListItem(row),
      notes: row.notes,
      subtotalPaisa: row.subtotal_paisa,
      lines: lines.map((line) => ({
        lineNo: line.line_no,
        variant: variantRef(line),
        pack:
          line.pack_unit && line.pack_factor !== null
            ? { unitCode: line.pack_unit, factorMilli: line.pack_factor }
            : null,
        qtyMilli: line.qty_milli,
        receivedMilli: line.received_milli,
        costPaisa: line.cost_paisa,
        lineTotalPaisa: line.line_total_paisa,
      })),
      receipts: receipts.map((receipt) => ({
        id: receipt.id,
        number: receipt.number,
        businessDate: receipt.business_date,
      })),
      cancelledAt: row.cancelled_at ? new Date(row.cancelled_at).toISOString() : null,
      cancelReason: row.cancel_reason,
    };
  });
}

/** The order as a PDF, with the supplier's prices (it is their order). */
export function orderPdf(
  context: AuthedContext,
  id: string,
): Promise<{ bytes: Buffer; fileName: string }> {
  return inScope(context, async (tx, supplierId) => {
    const row = await ordersRepository.findOrder(tx, id);
    if (!row || row.supplierId !== supplierId || row.status === "draft") {
      throw notFound("Purchase order");
    }
    const document = await documentOf(row, true, tx);
    return { bytes: await renderPurchaseOrderPdf(document), fileName: pdfFileName(document) };
  });
}

// SUP-02: goods receipts (the supplier's bills as booked by the shop)

function receiptListItem(row: repository.ReceiptRow): PortalGoodsReceiptListItemDto {
  return {
    id: row.id,
    number: row.number,
    branch: branchRef(row),
    purchaseOrder: row.purchase_order_id
      ? { id: row.purchase_order_id, number: row.purchase_order_number }
      : null,
    supplierInvoiceNo: row.supplier_invoice_no,
    businessDate: row.business_date,
    lineCount: row.line_count,
    totalPaisa: row.total_paisa,
  };
}

export function receipts(
  context: AuthedContext,
  query: PageQuery & RangeQuery,
): Promise<ListResult<PortalGoodsReceiptListItemDto>> {
  return inScope(context, async (tx, supplierId) => {
    const { rows, total } = await repository.receipts(tx, supplierId, query, pageWindow(query));
    return { rows: rows.map(receiptListItem), total };
  });
}

export function receipt(context: AuthedContext, id: string): Promise<PortalGoodsReceiptDto> {
  return inScope(context, async (tx, supplierId) => {
    const row = await repository.receipt(tx, supplierId, id);
    if (!row) throw notFound("Goods receipt");
    const lines = await repository.receiptLines(tx, supplierId, id);
    return {
      ...receiptListItem(row),
      supplierInvoiceDate: row.supplier_invoice_date,
      mushakNo: row.mushak_no,
      subtotalPaisa: row.subtotal_paisa,
      discountPaisa: row.discount_paisa,
      chargesPaisa: row.charges_paisa,
      vatPaisa: row.vat_paisa,
      paidPaisa: Number(row.paid_paisa),
      returnedPaisa: Number(row.returned_paisa),
      dueDate: row.due_date,
      lines: lines.map((line) => ({
        lineNo: line.line_no,
        variant: variantRef(line),
        qtyMilli: line.qty_milli,
        freeQtyMilli: line.free_qty_milli,
        returnedMilli: line.returned_milli,
        costPaisa: line.cost_paisa,
        vatPaisa: line.vat_paisa,
        lineTotalPaisa: line.line_total_paisa,
        batchNo: line.batch_no,
        expiryDate: line.expiry_date,
      })),
    };
  });
}

// SUP-02: purchase returns

function returnListItem(row: repository.ReturnRow): PortalPurchaseReturnListItemDto {
  return {
    id: row.id,
    number: row.number,
    branch: branchRef(row),
    goodsReceipt: row.goods_receipt_id
      ? { id: row.goods_receipt_id, number: row.goods_receipt_number }
      : null,
    reason: row.reason,
    businessDate: row.business_date,
    lineCount: row.line_count,
    totalPaisa: row.total_paisa,
  };
}

export function returns(
  context: AuthedContext,
  query: PageQuery & RangeQuery,
): Promise<ListResult<PortalPurchaseReturnListItemDto>> {
  return inScope(context, async (tx, supplierId) => {
    const { rows, total } = await repository.returns(tx, supplierId, query, pageWindow(query));
    return { rows: rows.map(returnListItem), total };
  });
}

export function returnDoc(context: AuthedContext, id: string): Promise<PortalPurchaseReturnDto> {
  return inScope(context, async (tx, supplierId) => {
    const row = await repository.returnDoc(tx, supplierId, id);
    if (!row) throw notFound("Purchase return");
    const lines = await repository.returnLines(tx, supplierId, id);
    return {
      ...returnListItem(row),
      vatPaisa: row.vat_paisa,
      lines: lines.map((line) => ({
        lineNo: line.line_no,
        variant: variantRef(line),
        batchNo: line.batch_no,
        expiryDate: line.expiry_date,
        qtyMilli: line.qty_milli,
        costPaisa: line.cost_paisa,
        lineTotalPaisa: line.line_total_paisa,
      })),
    };
  });
}

// SUP-04

export function payments(
  context: AuthedContext,
  query: PageQuery & RangeQuery,
): Promise<ListResult<PortalPaymentDto>> {
  return inScope(context, async (tx, supplierId) => {
    const { rows, total } = await repository.payments(tx, supplierId, query, pageWindow(query));
    const allocations = await repository.allocations(
      tx,
      rows.map((row) => row.id),
    );
    return {
      rows: rows.map((row) => ({
        id: row.id,
        number: row.number,
        branch: branchRef(row),
        businessDate: row.business_date,
        method: row.method,
        amountPaisa: row.amount_paisa,
        unallocatedPaisa: row.unallocated_paisa,
        reference: row.reference,
        cheque:
          row.cheque_number && row.cheque_status
            ? { number: row.cheque_number, status: row.cheque_status }
            : null,
        voided: row.voided,
        allocations: allocations
          .filter((allocation) => allocation.supplier_payment_id === row.id)
          .map((allocation) => ({
            goodsReceiptId: allocation.goods_receipt_id,
            number: allocation.number,
            supplierInvoiceNo: allocation.supplier_invoice_no,
            amountPaisa: allocation.amount_paisa,
          })),
      })),
      total,
    };
  });
}

// SUP-03

async function ledgerIn(
  tx: Tx,
  supplierId: string,
  query: RangeQuery,
  window: { limit: number; offset: number },
): Promise<{ ledger: PortalLedgerDto; total: number }> {
  const supplier = await requireSupplierRow(tx, supplierId);
  const range = { supplierId, scope: "all" as const, from: query.from, to: query.to };
  const totals = await ledgerRepository.statementTotals(tx, range);
  const rows = await ledgerRepository.statementEntries(tx, range, window);
  return {
    ledger: {
      supplier: { id: supplier.id, code: supplier.code, name: supplier.name },
      from: query.from ?? null,
      to: query.to ?? null,
      openingBalancePaisa: totals.openingPaisa,
      closingBalancePaisa: totals.closingPaisa,
      entries: rows.map((row) => {
        const entry = toEntryDto(row);
        return {
          id: entry.id,
          businessDate: entry.businessDate,
          type: entry.type,
          branch: entry.branch,
          ref: entry.ref,
          debitPaisa: entry.debitPaisa,
          creditPaisa: entry.creditPaisa,
          balanceAfterPaisa: entry.balanceAfterPaisa,
          note: entry.note,
        };
      }),
    },
    total: totals.total,
  };
}

export function ledger(
  context: AuthedContext,
  query: PageQuery & RangeQuery,
): Promise<{ ledger: PortalLedgerDto; total: number }> {
  return inScope(context, (tx, supplierId) => ledgerIn(tx, supplierId, query, pageWindow(query)));
}

/** At most this many entries in one downloaded statement (a year of a busy supplier). */
const STATEMENT_MAX_ENTRIES = 5_000;

const TYPE_LABELS: Readonly<Record<string, string>> = {
  opening: "Opening balance",
  purchase: "Purchase",
  return: "Return",
  payment: "Payment",
  advance: "Advance",
  adjustment: "Adjustment",
};

const money = (amount: number): string => (amount === 0 ? "" : formatTakaPlain(paisa(amount)));

export async function statement(
  context: AuthedContext,
  query: { from: string; to: string; format: "pdf" | "csv" },
): Promise<{ bytes: Buffer; contentType: string; fileName: string }> {
  const supplierId = await supplierIdOf(context);
  const { ledger: data } = await asSupplier(supplierId, (tx) =>
    ledgerIn(tx, supplierId, query, { limit: STATEMENT_MAX_ENTRIES, offset: 0 }),
  );
  const fileBase = `statement-${data.supplier.code}-${query.from}-to-${query.to}`;
  const reference = (entry: PortalLedgerDto["entries"][number]) =>
    entry.ref?.number ?? entry.note ?? "";
  await db.transaction((tx) =>
    audit.record(tx, context, {
      action: "supplier_portal.statement_downloaded",
      entityType: "supplier",
      entityId: supplierId,
      branchId: null,
      after: { from: query.from, to: query.to, format: query.format },
    }),
  );
  if (query.format === "csv") {
    const rows = [
      [query.from, "Opening balance", "", "", "", formatTakaPlain(paisa(data.openingBalancePaisa))],
      ...data.entries.map((entry) => [
        entry.businessDate,
        TYPE_LABELS[entry.type] ?? entry.type,
        reference(entry),
        money(entry.debitPaisa),
        money(entry.creditPaisa),
        formatTakaPlain(paisa(entry.balanceAfterPaisa)),
      ]),
      [query.to, "Closing balance", "", "", "", formatTakaPlain(paisa(data.closingBalancePaisa))],
    ];
    return {
      bytes: writeCsv(
        ["Date", "Type", "Reference", "Paid / returned (BDT)", "Billed (BDT)", "Balance (BDT)"],
        rows,
      ),
      contentType: "text/csv; charset=utf-8",
      fileName: `${fileBase}.csv`,
    };
  }
  const business = await findBusiness(db);
  const layout = new PdfLayout(`Statement ${data.supplier.code}`, business?.name ?? "SuperShop");
  layout.header({
    businessName: business?.name ?? "SuperShop",
    businessLines: [business?.address ?? null, business?.phone ?? null],
    title: "Supplier statement",
    subtitleLines: [`${query.from} to ${query.to}`],
  });
  layout.blocks([{ label: "Supplier", lines: [data.supplier.name, `Code ${data.supplier.code}`] }]);
  layout.table(
    "Entries",
    [
      { label: "Date", share: 0.13, align: "left" },
      { label: "Type", share: 0.15, align: "left" },
      { label: "Reference", share: 0.27, align: "left" },
      { label: "Paid / returned", share: 0.15, align: "right" },
      { label: "Billed", share: 0.15, align: "right" },
      { label: "Balance", share: 0.15, align: "right" },
    ],
    data.entries.map((entry) => [
      entry.businessDate,
      TYPE_LABELS[entry.type] ?? entry.type,
      reference(entry),
      money(entry.debitPaisa),
      money(entry.creditPaisa),
      formatTakaPlain(paisa(entry.balanceAfterPaisa)),
    ]),
    "No entries in this period",
  );
  layout.pairs([
    ["Opening balance (BDT)", formatTakaPlain(paisa(data.openingBalancePaisa))],
    ["Closing balance (BDT)", formatTakaPlain(paisa(data.closingBalancePaisa))],
  ]);
  layout.paragraph(
    "Balance is what the shop owes the supplier. Billed: goods received; paid / returned: payments and goods sent back.",
  );
  return {
    bytes: await layout.finish(`${data.supplier.name} · ${query.from} to ${query.to}`),
    contentType: "application/pdf",
    fileName: `${fileBase}.pdf`,
  };
}

// SUP-06

export function products(context: AuthedContext): Promise<PortalProductDto[]> {
  return inScope(context, async (tx, supplierId) => {
    const supplier = await requireSupplierRow(tx, supplierId);
    if (!supplier.portal_show_stock) {
      throw forbidden("The shop has not shared stock and sales with you");
    }
    const since = new Date(Date.now() - 30 * 86_400_000);
    const rows = await repository.products(tx, supplierId, since);
    return rows.map((row) => ({
      variantId: row.variant_id,
      sku: row.sku,
      name: row.name,
      productName: row.product_name,
      unitCode: row.unit_code,
      supplierSku: row.supplier_sku,
      stockMilli: Number(row.stock),
      sold30DaysMilli: Number(row.sold),
    }));
  });
}

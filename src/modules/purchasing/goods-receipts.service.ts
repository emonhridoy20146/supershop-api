/**
 * Goods receipts (PUR-05, 06, 08, 09). A draft is entered from the supplier's bill; posting, in
 * one transaction, brings the stock in at its landed cost (weighted average), books the bill on
 * the supplier ledger, updates the purchase order and issues the number (D-042, D-043).
 *
 * Cost of a line (D-043): its bill total is authoritative; the bill-level discount and charges
 * are spread over the lines by value; free units add quantity at no cost; VAT stays in the cost
 * unless `purchasing.inputVatRecoverable` is on.
 */
import {
  addPaisa,
  BUSINESS_RULES,
  CONFLICT_REASONS,
  costChangeBp,
  MAX_AMOUNT_PAISA,
  paisa,
  spreadOverLines,
  subtractPaisa,
  unitCostOf,
  type AttachmentDto,
  type GoodsReceiptDto,
  type ReceivingRulesDto,
  type GoodsReceiptLineDto,
  type GoodsReceiptLineInput,
  type GoodsReceiptListItemDto,
  type GoodsReceiptWarningDto,
  type GoodsReceiptWarningKind,
  type LineVariantDto,
  type Paisa,
  type SupplierBinStatus,
} from "@supershop/shared";
import { db, type DbOrTx, type Tx } from "../../db/client";
import { conflictError, notFound, ruleError } from "../../lib/errors";
import { newId } from "../../lib/ids";
import type { AuthedContext } from "../../lib/request-context";
import { consignmentReceiptLines, goodsReceiptLines } from "../accounting/document-postings";
import * as pharmacy from "../pharmacy/pharmacy.service";
import * as posting from "../accounting/posting.service";
import * as audit from "../audit/audit.service";
import * as putaway from "../warehouse/putaway.service";
import * as asnLinks from "../procurement/collaboration.repository";
import * as serials from "../warehouse/serials.service";
import { fileUrl } from "../files/files.service";
import * as filesService from "../files/files.service";
import { findLocation } from "../inventory/locations.repository";
import { resolveLocation, toLocationRef } from "../inventory/locations.service";
import {
  assertBranchInScope,
  branchRef,
  isBranchVisible,
  lineVariants,
  requireLineVariant,
  resolveBranchId,
} from "../inventory/scope";
import * as ledger from "../inventory/stock-ledger.service";
import { issueNumber } from "../org/number-series.service";
import { getSetting } from "../org/settings.service";
import * as suppliersRepository from "../suppliers/suppliers.repository";
import * as supplierLedger from "../suppliers/supplier-ledger.service";
import { recordLastCost } from "../suppliers/supplier-products.service";
import { findSupplier } from "../suppliers/suppliers.repository";
import { requireActiveSupplier } from "../suppliers/suppliers.service";
import {
  assertDraft,
  assertNotStale,
  canSeeCost,
  checkLineVariants,
  fieldError,
  lineError,
  listBranchScope,
  purchaseVariants,
  requireRef,
  resolveBusinessDate,
  resolveLineCost,
  sumPaisa,
  supplierRefs,
  userRefs,
} from "./common";
import * as receiptsRepository from "./goods-receipts.repository";
import type { GoodsReceiptItemRow, GoodsReceiptRow } from "./goods-receipts.repository";
import * as purchaseOrders from "./purchase-orders.service";
import * as labelChecks from "./label-checks.service";

const OWNER_TYPE = "goods_receipt";
const MAX_ATTACHMENTS = 20;

/** The amounts of a line that decide its stock value. */
interface CostLine {
  readonly qtyMilli: number;
  readonly freeQtyMilli: number;
  readonly lineTotalPaisa: number;
  readonly vatPaisa: number;
}

type BuiltItem = Parameters<typeof receiptsRepository.insertReceipt>[2][number] & CostLine;

export interface LandedLine {
  /** What the line adds to stock value. */
  readonly netValuePaisa: Paisa;
  /** Stock value per whole base unit over charged and free units together. */
  readonly unitCostPaisa: Paisa;
}

/**
 * Landed cost per line: line total − its share of the bill discount + its share of the charges
 * − its VAT when input VAT is reclaimed. The shares come from `spreadOverLines` (by value), so
 * the line values always sum to the bill total (less reclaimed VAT) to the paisa.
 */
export function landedCosts(
  lines: readonly CostLine[],
  bill: { readonly discountPaisa: number; readonly chargesPaisa: number },
  inputVatRecoverable: boolean,
): LandedLine[] {
  const weights = lines.map((line) => ({
    valuePaisa: line.lineTotalPaisa,
    qtyMilli: line.qtyMilli + line.freeQtyMilli,
  }));
  const discounts = spreadOverLines(bill.discountPaisa, weights);
  const charges = spreadOverLines(bill.chargesPaisa, weights);
  return lines.map((line, index) => {
    const afterBill = addPaisa(
      subtractPaisa(paisa(line.lineTotalPaisa), discounts[index] ?? paisa(0)),
      charges[index] ?? paisa(0),
    );
    const netValuePaisa = inputVatRecoverable
      ? subtractPaisa(afterBill, paisa(line.vatPaisa))
      : afterBill;
    if (netValuePaisa < 0) {
      throw lineError(
        index,
        "vatPaisa",
        "The VAT is more than the line is worth after the bill discount",
      );
    }
    return {
      netValuePaisa,
      unitCostPaisa: unitCostOf(netValuePaisa, line.qtyMilli + line.freeQtyMilli),
    };
  });
}

interface BillTotals {
  readonly subtotalPaisa: Paisa;
  readonly discountPaisa: Paisa;
  readonly chargesPaisa: Paisa;
  readonly vatPaisa: Paisa;
  readonly totalPaisa: Paisa;
}

/** Header amounts from the lines: `total = subtotal − discount + charges`, VAT = Σ line VAT. */
function billTotals(
  lines: readonly CostLine[],
  bill: { readonly discountPaisa: number; readonly chargesPaisa: number },
): BillTotals {
  const subtotalPaisa = sumPaisa(lines.map((line) => line.lineTotalPaisa));
  if (bill.discountPaisa > subtotalPaisa) {
    throw fieldError("discountPaisa", "The discount is more than the lines add up to");
  }
  const totalPaisa = addPaisa(
    subtractPaisa(subtotalPaisa, paisa(bill.discountPaisa)),
    paisa(bill.chargesPaisa),
  );
  if (totalPaisa > MAX_AMOUNT_PAISA)
    throw fieldError("chargesPaisa", "The bill total is too large");
  return {
    subtotalPaisa,
    discountPaisa: paisa(bill.discountPaisa),
    chargesPaisa: paisa(bill.chargesPaisa),
    vatPaisa: sumPaisa(lines.map((line) => line.vatPaisa)),
    totalPaisa,
  };
}

// ---------------------------------------------------------------------------------------------
// The supplier's VAT invoice (PUR-11)

interface VatContext {
  /** The setting `purchasing.inputVatRecoverable`. */
  readonly recoverable: boolean;
  readonly supplierBin: string | null;
  readonly binStatus: SupplierBinStatus;
  /** Input VAT is reclaimed (kept out of cost) only with a Mushak-6.3 and a valid BIN. */
  readonly claimable: boolean;
}

async function vatContextOf(
  database: DbOrTx,
  receipt: Pick<GoodsReceiptRow, "branchId" | "supplierId" | "mushakNo" | "mushakBin">,
): Promise<VatContext> {
  const recoverable = await getSetting(
    "purchasing.inputVatRecoverable",
    receipt.branchId,
    database,
  );
  const supplier = await findSupplier(database, receipt.supplierId);
  const masterBin = supplier?.bin ?? null;
  const supplierBin = receipt.mushakBin ?? masterBin;
  const binStatus: SupplierBinStatus =
    supplierBin === null
      ? "missing"
      : receipt.mushakBin !== null && masterBin !== null && receipt.mushakBin !== masterBin
        ? "mismatch"
        : "valid";
  return {
    recoverable,
    supplierBin,
    binStatus,
    claimable: recoverable && receipt.mushakNo !== null && binStatus === "valid",
  };
}

// ---------------------------------------------------------------------------------------------
// Warnings (PUR-06, CAT-18)

interface Warning {
  readonly lineNo: number;
  readonly variantId: string;
  readonly kind: GoodsReceiptWarningKind;
  readonly message: string;
  readonly oldCostPaisa?: number;
  readonly newCostPaisa?: number;
  readonly changeBp?: number;
  readonly pricePaisa?: number;
  readonly mrpPaisa?: number;
  readonly orderCostPaisa?: number;
  readonly billCostPaisa?: number;
  readonly mushakVatPaisa?: number;
  readonly linesVatPaisa?: number;
}

/**
 * Unit costs derived from line totals are each rounded to the paisa, so a bill line that matches
 * its order line can differ from it by one paisa per unit (PUR-08).
 */
const ORDER_COST_TOLERANCE_PAISA = 1;

/** The amounts behind a warning are cost data: only for callers with `cost.view`. */
function toWarningDto(warning: Warning, withCost: boolean): GoodsReceiptWarningDto {
  if (withCost) return warning;
  return {
    lineNo: warning.lineNo,
    variantId: warning.variantId,
    kind: warning.kind,
    message: warning.message,
  };
}

async function computeWarnings(
  database: DbOrTx,
  receipt: Pick<
    GoodsReceiptRow,
    | "branchId"
    | "supplierId"
    | "discountPaisa"
    | "chargesPaisa"
    | "purchaseOrderId"
    | "mushakNo"
    | "mushakBin"
    | "mushakVatPaisa"
  >,
  items: readonly GoodsReceiptItemRow[],
  /** Costs read under the posting lock; read from the database when omitted (drafts). */
  lockedCosts?: ReadonlyMap<string, { avgCostPaisa: number; lastCostPaisa: number | null }>,
): Promise<Warning[]> {
  const variantIds = items.map((item) => item.variantId);
  // One query at a time: inside the posting transaction they share a single connection.
  const vat = await vatContextOf(database, receipt);
  const thresholdBp = await getSetting("purchasing.costChangeWarnBp", receipt.branchId, database);
  const variants = await purchaseVariants(database, variantIds);
  const overrides = await receiptsRepository.branchPrices(database, receipt.branchId, variantIds);
  const costs =
    lockedCosts ??
    (await receiptsRepository.variantCostsOf(database, receipt.branchId, variantIds));
  const orderLines = receipt.purchaseOrderId
    ? new Map(
        (await purchaseOrders.orderLines(database, receipt.purchaseOrderId)).map((line) => [
          line.id,
          line,
        ]),
      )
    : null;
  const landed = landedCosts(items, receipt, vat.claimable);
  const warnings: Warning[] = [];
  // The supplier's VAT invoice (PUR-11): on the receipt as a whole, shown on its first line.
  const firstLine = items[0];
  if (firstLine) {
    const base = { lineNo: firstLine.lineNo, variantId: firstLine.variantId };
    const linesVatPaisa = sumPaisa(items.map((item) => item.vatPaisa));
    if (receipt.mushakVatPaisa !== null && receipt.mushakVatPaisa !== linesVatPaisa) {
      warnings.push({
        ...base,
        kind: "mushak_vat_mismatch",
        message: "The VAT on the Mushak-6.3 differs from the VAT of the lines",
        mushakVatPaisa: receipt.mushakVatPaisa,
        linesVatPaisa,
      });
    }
    if (vat.binStatus === "mismatch") {
      warnings.push({
        ...base,
        kind: "bin_mismatch",
        message: "The BIN on the Mushak-6.3 is not the BIN on record for this supplier",
      });
    }
    if (vat.recoverable && !vat.claimable && linesVatPaisa > 0) {
      warnings.push({
        ...base,
        kind: "vat_not_claimable",
        message:
          vat.binStatus === "valid"
            ? "Without the Mushak-6.3 number the input VAT cannot be reclaimed; it stays in the cost"
            : "Without a valid supplier BIN the input VAT cannot be reclaimed; it stays in the cost",
      });
    }
  }
  items.forEach((item, index) => {
    const variant = variants.get(item.variantId);
    const newCostPaisa = landed[index]?.unitCostPaisa;
    if (!variant || newCostPaisa === undefined) return;
    const base = { lineNo: item.lineNo, variantId: item.variantId };
    const cost = costs.get(item.variantId);
    // The branch's average cost; the last cost where no average exists yet.
    const oldCostPaisa =
      cost && cost.avgCostPaisa > 0 ? cost.avgCostPaisa : (cost?.lastCostPaisa ?? null);
    const changeBp = costChangeBp(oldCostPaisa, newCostPaisa);
    if (oldCostPaisa !== null && changeBp !== null && Math.abs(changeBp) > thresholdBp) {
      warnings.push({
        ...base,
        kind: "cost_change",
        message: `The cost of ${variant.sku} is ${changeBp > 0 ? "higher" : "lower"} than its current cost by more than the warning limit`,
        oldCostPaisa,
        newCostPaisa,
        changeBp,
      });
    }
    const pricePaisa = overrides.get(item.variantId) ?? variant.pricePaisa;
    if (pricePaisa < newCostPaisa) {
      warnings.push({
        ...base,
        kind: "price_below_cost",
        message: `${variant.sku} sells for less than this cost`,
        newCostPaisa,
        pricePaisa,
      });
    }
    if (item.mrpPaisa !== null && pricePaisa > item.mrpPaisa) {
      warnings.push({
        ...base,
        kind: "price_above_batch_mrp",
        message: `${variant.sku} sells for more than the MRP printed on this batch`,
        pricePaisa,
        mrpPaisa: item.mrpPaisa,
      });
    }
    // Matching against the purchase order (PUR-08): price agreed vs price billed, and goods
    // delivered that were never ordered.
    if (orderLines) {
      const orderLine = item.purchaseOrderItemId ? orderLines.get(item.purchaseOrderItemId) : null;
      if (!orderLine) {
        warnings.push({
          ...base,
          kind: "not_on_order",
          message: `${variant.sku} is not on the purchase order`,
        });
      } else if (Math.abs(item.costPaisa - orderLine.costPaisa) > ORDER_COST_TOLERANCE_PAISA) {
        warnings.push({
          ...base,
          kind: "po_cost_mismatch",
          message: `The bill's cost of ${variant.sku} is ${item.costPaisa > orderLine.costPaisa ? "higher" : "lower"} than on the purchase order`,
          orderCostPaisa: orderLine.costPaisa,
          billCostPaisa: item.costPaisa,
        });
      }
    }
  });
  return warnings;
}

// ---------------------------------------------------------------------------------------------
// Reading

async function loadVisible(context: AuthedContext, id: string): Promise<GoodsReceiptRow> {
  const row = await receiptsRepository.findReceipt(db, id);
  if (!row || !isBranchVisible(context, row.branchId)) throw notFound("Goods receipt");
  return row;
}

async function lockVisible(tx: Tx, context: AuthedContext, id: string): Promise<GoodsReceiptRow> {
  const row = await receiptsRepository.lockReceipt(tx, id);
  if (!row || !isBranchVisible(context, row.branchId)) throw notFound("Goods receipt");
  return row;
}

function toLineDto(
  item: GoodsReceiptItemRow,
  variant: LineVariantDto,
  withCost: boolean,
): GoodsReceiptLineDto {
  return {
    id: item.id,
    lineNo: item.lineNo,
    variant,
    purchaseOrderItemId: item.purchaseOrderItemId,
    qtyMilli: item.qtyMilli,
    freeQtyMilli: item.freeQtyMilli,
    returnedMilli: item.returnedMilli,
    ...(withCost
      ? {
          costPaisa: item.costPaisa,
          lineTotalPaisa: item.lineTotalPaisa,
          vatPaisa: item.vatPaisa,
          netValuePaisa: item.netValuePaisa,
        }
      : {}),
    mrpPaisa: item.mrpPaisa,
    batchNo: item.batchNo,
    expiryDate: item.expiryDate,
    manufactureDate: item.manufactureDate,
    batchId: item.batchId,
  };
}

/** PUR-12 rules at the branch, so the screen needs no `settings.view` (web 8.5 budgets). */
async function receivingRules(branchId: string): Promise<ReceivingRulesDto> {
  const [labelCheckRequired, onNonCompliance, minDaysToExpiry] = await Promise.all([
    getSetting("purchasing.labelCheckRequired", branchId),
    getSetting("purchasing.labelNonCompliance", branchId),
    getSetting("purchasing.minDaysToExpiry", branchId),
  ]);
  return { labelCheckRequired, onNonCompliance, minDaysToExpiry };
}

async function toDto(context: AuthedContext, row: GoodsReceiptRow): Promise<GoodsReceiptDto> {
  const items = await receiptsRepository.receiptItems(db, row.id);
  const [branch, suppliers, variants, order, location, files, userRef, warnings, vat, rules] =
    await Promise.all([
      branchRef(db, row.branchId),
      supplierRefs(db, [row.supplierId]),
      lineVariants(
        db,
        items.map((item) => item.variantId),
      ),
      receiptsRepository.orderRef(db, row.purchaseOrderId),
      findLocation(db, row.locationId),
      receiptsRepository.attachments(db, row.id),
      userRefs(db, [row.createdBy, row.postedBy]),
      row.status === "draft" ? computeWarnings(db, row, items) : [],
      row.status === "draft" ? vatContextOf(db, row) : null,
      receivingRules(row.branchId),
    ]);
  if (!location) throw notFound("Location");
  const withCost = canSeeCost(context);
  return {
    id: row.id,
    number: row.number,
    status: row.status,
    receivingRules: rules,
    branch,
    supplier: requireRef(suppliers, row.supplierId, "Supplier"),
    purchaseOrder: order,
    supplierInvoiceNo: row.supplierInvoiceNo,
    businessDate: row.businessDate,
    lineCount: items.length,
    ...(withCost
      ? {
          totalPaisa: row.totalPaisa,
          subtotalPaisa: row.subtotalPaisa,
          discountPaisa: row.discountPaisa,
          chargesPaisa: row.chargesPaisa,
          vatPaisa: row.vatPaisa,
        }
      : {}),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    consignment: row.consignment,
    supplierInvoiceDate: row.supplierInvoiceDate,
    mushakNo: row.mushakNo,
    mushakDate: row.mushakDate,
    ...(withCost ? { mushakVatPaisa: row.mushakVatPaisa } : {}),
    mushakBin: row.mushakBin,
    supplierBin: vat ? vat.supplierBin : row.supplierBin,
    supplierBinStatus: vat ? vat.binStatus : (row.supplierBinStatus ?? "missing"),
    vatClaimable: vat ? vat.claimable : (row.vatClaimable ?? false),
    location: toLocationRef(location),
    notes: row.notes,
    lines: items.map((item) =>
      toLineDto(item, requireLineVariant(variants, item.variantId), withCost),
    ),
    warnings: warnings.map((warning) => toWarningDto(warning, withCost)),
    attachments: files.map(({ file }): AttachmentDto => ({
      id: file.id,
      url: fileUrl(file),
      name: file.originalName,
      mime: file.mime,
      size: file.size,
    })),
    createdBy: userRef(row.createdBy),
    postedBy: userRef(row.postedBy),
    postedAt: row.postedAt?.toISOString() ?? null,
  };
}

export async function list(
  context: AuthedContext,
  query: receiptsRepository.ReceiptListPage &
    Omit<receiptsRepository.ReceiptListFilters, "branchIds"> & { branchId?: string | undefined },
): Promise<{ rows: GoodsReceiptListItemDto[]; total: number }> {
  if (query.branchId) assertBranchInScope(context, query.branchId);
  const { rows, total } = await receiptsRepository.listReceipts(
    db,
    { ...query, branchIds: listBranchScope(context, query.branchId) },
    query,
  );
  const withCost = canSeeCost(context);
  return {
    total,
    rows: rows.map(({ receipt, supplier, branch, orderNumber, lineCount }) => ({
      id: receipt.id,
      number: receipt.number,
      status: receipt.status,
      branch,
      supplier,
      purchaseOrder: receipt.purchaseOrderId
        ? { id: receipt.purchaseOrderId, number: orderNumber }
        : null,
      supplierInvoiceNo: receipt.supplierInvoiceNo,
      businessDate: receipt.businessDate,
      lineCount,
      ...(withCost ? { totalPaisa: receipt.totalPaisa } : {}),
      createdAt: receipt.createdAt.toISOString(),
      updatedAt: receipt.updatedAt.toISOString(),
    })),
  };
}

export async function get(context: AuthedContext, id: string): Promise<GoodsReceiptDto> {
  return toDto(context, await loadVisible(context, id));
}

// ---------------------------------------------------------------------------------------------
// Drafts

/**
 * Builds the lines of a draft. Against a purchase order (which must be open and of the same
 * supplier and branch) a line names its order line, or is linked to it by product; products that
 * are not on the order stay unlinked (delivered but not ordered).
 */
async function buildItems(
  database: DbOrTx,
  receipt: { id: string; branchId: string; supplierId: string; purchaseOrderId: string | null },
  lines: readonly GoodsReceiptLineInput[],
  now: Date,
): Promise<BuiltItem[]> {
  let orderLineOf: (line: GoodsReceiptLineInput, index: number) => string | null = (
    line,
    index,
  ) => {
    if (line.purchaseOrderItemId !== null) {
      throw lineError(
        index,
        "purchaseOrderItemId",
        "This receipt is not made against a purchase order",
      );
    }
    return null;
  };
  if (receipt.purchaseOrderId) {
    const order = await purchaseOrders.findOrder(database, receipt.purchaseOrderId);
    if (!order || order.branchId !== receipt.branchId) throw notFound("Purchase order");
    purchaseOrders.assertOpenFor(order, receipt.supplierId);
    const orderLines = await purchaseOrders.orderLines(database, order.id);
    const byId = new Map(orderLines.map((item) => [item.id, item]));
    const byVariant = new Map(orderLines.map((item) => [item.variantId, item]));
    orderLineOf = (line, index) => {
      if (line.purchaseOrderItemId === null) return byVariant.get(line.variantId)?.id ?? null;
      const orderLine = byId.get(line.purchaseOrderItemId);
      if (!orderLine || orderLine.variantId !== line.variantId) {
        throw lineError(
          index,
          "purchaseOrderItemId",
          "This is not the line of the purchase order for this product",
        );
      }
      return orderLine.id;
    };
  }
  const links = lines.map((line, index) => orderLineOf(line, index));
  await checkLineVariants(
    database,
    lines.map((line) => ({
      variantId: line.variantId,
      quantities: [line.qtyMilli, line.freeQtyMilli],
    })),
    // Goods ordered before a product was discontinued may still be received.
    { purchasable: (index) => links[index] === null },
  );
  return lines.map((line, index) => {
    const cost = resolveLineCost(index, line);
    if (line.vatPaisa > cost.lineTotalPaisa) {
      throw lineError(index, "vatPaisa", "The VAT cannot be more than the line total");
    }
    return {
      id: newId(),
      goodsReceiptId: receipt.id,
      lineNo: index + 1,
      variantId: line.variantId,
      purchaseOrderItemId: links[index] ?? null,
      qtyMilli: line.qtyMilli,
      freeQtyMilli: line.freeQtyMilli,
      costPaisa: cost.costPaisa,
      lineTotalPaisa: cost.lineTotalPaisa,
      vatPaisa: line.vatPaisa,
      mrpPaisa: line.mrpPaisa,
      batchNo: line.batchNo,
      expiryDate: line.expiryDate,
      manufactureDate: line.manufactureDate,
      createdAt: now,
      updatedAt: now,
    };
  });
}

/** Header amounts of a draft, and a check that every line keeps a stock value of zero or more. */
async function draftTotals(
  database: DbOrTx,
  branchId: string,
  lines: readonly CostLine[],
  bill: { discountPaisa: number; chargesPaisa: number },
): Promise<BillTotals> {
  const totals = billTotals(lines, bill);
  landedCosts(lines, bill, await getSetting("purchasing.inputVatRecoverable", branchId, database));
  return totals;
}

function snapshot(row: GoodsReceiptRow, lineCount: number) {
  return {
    number: row.number,
    status: row.status,
    supplierId: row.supplierId,
    purchaseOrderId: row.purchaseOrderId,
    supplierInvoiceNo: row.supplierInvoiceNo,
    mushakNo: row.mushakNo,
    mushakVatPaisa: row.mushakVatPaisa,
    businessDate: row.businessDate,
    subtotalPaisa: row.subtotalPaisa,
    discountPaisa: row.discountPaisa,
    chargesPaisa: row.chargesPaisa,
    vatPaisa: row.vatPaisa,
    totalPaisa: row.totalPaisa,
    lines: lineCount,
  };
}

/** Creates a draft receipt in the acting branch, direct or against an open order. Idempotent. */
export async function create(
  context: AuthedContext,
  body: {
    id: string;
    supplierId: string;
    purchaseOrderId: string | null;
    supplierInvoiceNo: string | null;
    supplierInvoiceDate: string | null;
    mushakNo: string | null;
    mushakDate: string | null;
    mushakVatPaisa: number | null;
    mushakBin: string | null;
    businessDate?: string | undefined;
    locationId: string | null;
    discountPaisa: number;
    chargesPaisa: number;
    notes: string | null;
    lines: readonly GoodsReceiptLineInput[];
  },
): Promise<{ receipt: GoodsReceiptDto; created: boolean }> {
  const branchId = resolveBranchId(context);
  const existing = await receiptsRepository.findReceipt(db, body.id);
  if (existing) {
    if (!isBranchVisible(context, existing.branchId)) {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "Another document already has this id");
    }
    return { receipt: await toDto(context, existing), created: false };
  }
  await requireActiveSupplier(db, body.supplierId);
  const businessDate = resolveBusinessDate(body.businessDate);
  const location = await resolveLocation(db, branchId, body.locationId);
  const now = new Date();
  const items = await buildItems(
    db,
    {
      id: body.id,
      branchId,
      supplierId: body.supplierId,
      purchaseOrderId: body.purchaseOrderId,
    },
    body.lines,
    now,
  );
  const totals = await draftTotals(db, branchId, items, body);
  const row = await db.transaction(async (tx) => {
    const receipt = await receiptsRepository.insertReceipt(
      tx,
      {
        id: body.id,
        branchId,
        supplierId: body.supplierId,
        purchaseOrderId: body.purchaseOrderId,
        status: "draft",
        supplierInvoiceNo: body.supplierInvoiceNo,
        supplierInvoiceDate: body.supplierInvoiceDate,
        mushakNo: body.mushakNo,
        mushakDate: body.mushakDate,
        mushakVatPaisa: body.mushakVatPaisa,
        mushakBin: body.mushakBin,
        businessDate,
        locationId: location.id,
        ...totals,
        notes: body.notes,
        createdAt: now,
        updatedAt: now,
        createdBy: context.actor.id,
      },
      items,
    );
    await audit.record(tx, context, {
      action: "goods_receipt.created",
      entityType: "goods_receipt",
      entityId: receipt.id,
      branchId,
      after: snapshot(receipt, items.length),
    });
    return receipt;
  });
  return { receipt: await toDto(context, row), created: true };
}

/** Changes a draft; `lines` replaces every line. The supplier and the order stay as created. */
export async function update(
  context: AuthedContext,
  id: string,
  body: {
    supplierInvoiceNo?: string | null | undefined;
    supplierInvoiceDate?: string | null | undefined;
    mushakNo?: string | null | undefined;
    mushakDate?: string | null | undefined;
    mushakVatPaisa?: number | null | undefined;
    mushakBin?: string | null | undefined;
    businessDate?: string | undefined;
    locationId?: string | null | undefined;
    discountPaisa?: number | undefined;
    chargesPaisa?: number | undefined;
    notes?: string | null | undefined;
    lines?: readonly GoodsReceiptLineInput[] | undefined;
    ifUnmodifiedSince?: string | undefined;
  },
): Promise<GoodsReceiptDto> {
  const row = await db.transaction(async (tx) => {
    const current = await lockVisible(tx, context, id);
    assertDraft(current, "goods receipt");
    assertNotStale(current, body.ifUnmodifiedSince, "goods receipt");
    const now = new Date();
    const before = await receiptsRepository.receiptItems(tx, id);
    let lines: readonly CostLine[] = before;
    if (body.lines) {
      const items = await buildItems(tx, current, body.lines, now);
      await receiptsRepository.replaceItems(tx, id, items);
      lines = items;
    }
    const totals = await draftTotals(tx, current.branchId, lines, {
      discountPaisa: body.discountPaisa ?? current.discountPaisa,
      chargesPaisa: body.chargesPaisa ?? current.chargesPaisa,
    });
    const locationId =
      body.locationId !== undefined
        ? (await resolveLocation(tx, current.branchId, body.locationId)).id
        : current.locationId;
    const updated = await receiptsRepository.updateReceipt(tx, id, {
      supplierInvoiceNo:
        body.supplierInvoiceNo !== undefined ? body.supplierInvoiceNo : current.supplierInvoiceNo,
      supplierInvoiceDate:
        body.supplierInvoiceDate !== undefined
          ? body.supplierInvoiceDate
          : current.supplierInvoiceDate,
      mushakNo: body.mushakNo !== undefined ? body.mushakNo : current.mushakNo,
      mushakDate: body.mushakDate !== undefined ? body.mushakDate : current.mushakDate,
      mushakVatPaisa:
        body.mushakVatPaisa !== undefined ? body.mushakVatPaisa : current.mushakVatPaisa,
      mushakBin: body.mushakBin !== undefined ? body.mushakBin : current.mushakBin,
      businessDate:
        body.businessDate !== undefined
          ? resolveBusinessDate(body.businessDate)
          : current.businessDate,
      locationId,
      ...totals,
      notes: body.notes !== undefined ? body.notes : current.notes,
      updatedAt: now,
    });
    await audit.record(tx, context, {
      action: "goods_receipt.updated",
      entityType: "goods_receipt",
      entityId: id,
      branchId: current.branchId,
      before: snapshot(current, before.length),
      after: snapshot(updated, lines.length),
    });
    return updated;
  });
  return toDto(context, row);
}

/** Deletes a draft with its lines; its attached files are freed. */
export async function remove(context: AuthedContext, id: string): Promise<void> {
  await db.transaction(async (tx) => {
    const current = await lockVisible(tx, context, id);
    assertDraft(current, "goods receipt");
    const items = await receiptsRepository.receiptItems(tx, id);
    const files = await receiptsRepository.attachments(tx, id);
    for (const { file } of files) await filesService.detachFromOwner(tx, file.id, OWNER_TYPE, id);
    await receiptsRepository.deleteReceipt(tx, id);
    await audit.record(tx, context, {
      action: "goods_receipt.deleted",
      entityType: "goods_receipt",
      entityId: id,
      branchId: current.branchId,
      before: snapshot(current, items.length),
    });
  });
}

// ---------------------------------------------------------------------------------------------
// Posting

/**
 * Posts a draft (PUR-05, 06, 08) in one transaction: stock in at landed cost with batches,
 * weighted-average and last cost, the purchase order's received quantities, the supplier's last
 * cost per SKU, the supplier ledger credit for the bill total, the number, and the audit row.
 * Warnings must be acknowledged. Posting a posted receipt again returns it unchanged.
 */
export async function post(
  context: AuthedContext,
  id: string,
  options: {
    acknowledgeWarnings: boolean;
    /** CAT-15: one serial per piece of each serial-tracked line. */
    serials?: readonly { itemId: string; serialNos: readonly string[] }[];
  },
): Promise<GoodsReceiptDto> {
  const row = await db.transaction(async (tx) => {
    const current = await lockVisible(tx, context, id);
    if (current.status === "posted") return current;
    await requireActiveSupplier(tx, current.supplierId);
    // SRM-09 (D-137): a consignment supplier's goods stay its own until they are used up.
    const consignment =
      (await suppliersRepository.findSupplier(tx, current.supplierId))?.isConsignment === true;
    if (current.supplierInvoiceNo !== null) {
      const duplicate = await receiptsRepository.lockPostedInvoice(
        tx,
        current.supplierId,
        current.supplierInvoiceNo,
        id,
      );
      if (duplicate) {
        throw ruleError(
          BUSINESS_RULES.DUPLICATE_SUPPLIER_INVOICE,
          `Invoice ${current.supplierInvoiceNo} of this supplier is already on receipt ${duplicate.number ?? ""}`,
          {
            supplierInvoiceNo: current.supplierInvoiceNo,
            goodsReceiptId: duplicate.id,
            goodsReceiptNumber: duplicate.number,
          },
        );
      }
    }
    const items = await receiptsRepository.receiptItems(tx, id);
    // PUR-12: unchecked or non-compliant labels may stop the posting; else they are quarantined.
    const toQuarantine = await labelChecks.assertPostable(tx, current, items);
    // Restrictions may have been set since the draft (CAT-22: banned packaging is never received).
    await checkLineVariants(
      tx,
      items.map((item) => ({
        variantId: item.variantId,
        quantities: [item.qtyMilli, item.freeQtyMilli],
      })),
      { purchasable: false },
    );
    const variants = await lineVariants(
      tx,
      items.map((item) => item.variantId),
    );
    for (const item of items) {
      const variant = requireLineVariant(variants, item.variantId);
      if (variant.trackExpiry && item.expiryDate === null) {
        throw ruleError(BUSINESS_RULES.EXPIRY_REQUIRED, `${variant.sku} needs an expiry date`, {
          variantId: item.variantId,
          sku: variant.sku,
          line: item.lineNo,
        });
      }
    }
    await pharmacy.assertReceivable(tx, {
      branchId: current.branchId,
      supplierId: current.supplierId,
      businessDate: current.businessDate,
      items,
    });
    const vat = await vatContextOf(tx, current);
    const totals = billTotals(items, current);
    if (consignment && (totals.vatPaisa > 0 || (current.mushakVatPaisa ?? 0) > 0)) {
      throw ruleError(
        BUSINESS_RULES.CONSIGNMENT_VAT,
        "Consignment goods are received without VAT; it is billed with the settlement",
        { vatPaisa: totals.vatPaisa },
      );
    }
    const landed = landedCosts(items, current, vat.claimable);

    const costs = await ledger.lockVariants(
      tx,
      current.branchId,
      items.map((item) => item.variantId),
    );
    const warnings = await computeWarnings(tx, current, items, costs);
    if (warnings.length > 0 && !options.acknowledgeWarnings) {
      const withCost = canSeeCost(context);
      throw ruleError(
        BUSINESS_RULES.COST_WARNINGS_UNACKNOWLEDGED,
        "Check the cost and price warnings and confirm them to post this receipt",
        { warnings: warnings.map((warning) => toWarningDto(warning, withCost)) },
      );
    }

    const ref = { refType: OWNER_TYPE, refId: id, businessDate: current.businessDate };
    const now = new Date();
    let stockValuePaisa = paisa(0);
    for (const [index, item] of items.entries()) {
      const line = landed[index];
      if (!line) throw new Error("goods receipt: a line has no landed cost");
      const variant = requireLineVariant(variants, item.variantId);
      const hasBatchData =
        item.batchNo !== null ||
        item.expiryDate !== null ||
        item.mrpPaisa !== null ||
        item.manufactureDate !== null;
      const received = await ledger.receive(tx, context, {
        branchId: current.branchId,
        locationId: current.locationId,
        variantId: item.variantId,
        type: "purchase",
        qtyMilli: item.qtyMilli + item.freeQtyMilli,
        valuePaisa: line.netValuePaisa,
        newBatch:
          variant.trackExpiry || hasBatchData || consignment
            ? {
                batchNo: item.batchNo,
                expiryDate: item.expiryDate,
                manufactureDate: item.manufactureDate,
                mrpPaisa: item.mrpPaisa,
                ...(consignment
                  ? { ownership: "consignment", consignmentSupplierId: current.supplierId }
                  : {}),
              }
            : null,
        setLastCost: true,
        ref,
      });
      await receiptsRepository.setItemPosted(tx, item.id, {
        netValuePaisa: line.netValuePaisa,
        batchId: received.batchId,
      });
      // WMS-03: goods received into a location laid out in bins wait there to be put away.
      await putaway.openTask(tx, context, {
        branchId: current.branchId,
        locationId: current.locationId,
        variantId: item.variantId,
        batchId: received.batchId,
        qtyMilli: item.qtyMilli + item.freeQtyMilli,
        goodsReceiptItemId: item.id,
      });
      stockValuePaisa = addPaisa(stockValuePaisa, line.netValuePaisa);
    }

    const serialCount = await serials.receive(tx, context, {
      branchId: current.branchId,
      goodsReceiptId: id,
      items: items.map((item) => ({
        id: item.id,
        lineNo: item.lineNo,
        variantId: item.variantId,
        qtyMilli: item.qtyMilli + item.freeQtyMilli,
      })),
      serials: options.serials ?? [],
    });

    let order: { status: string; number: string | null } | null = null;
    if (current.purchaseOrderId) {
      order = await purchaseOrders.applyReceipt(tx, {
        purchaseOrderId: current.purchaseOrderId,
        supplierId: current.supplierId,
        branchId: current.branchId,
        lines: items.flatMap((item) =>
          item.purchaseOrderItemId
            ? [{ purchaseOrderItemId: item.purchaseOrderItemId, qtyMilli: item.qtyMilli }]
            : [],
        ),
      });
    }
    // The supplier's last cost is the bill's unit cost, before bill-level discount and charges.
    for (const item of items) {
      await recordLastCost(tx, current.supplierId, item.variantId, paisa(item.costPaisa), now);
    }
    if (!consignment) {
      await supplierLedger.post(tx, context, {
        supplierId: current.supplierId,
        branchId: current.branchId,
        businessDate: current.businessDate,
        type: "purchase",
        refType: "goods_receipt",
        refId: id,
        creditPaisa: totals.totalPaisa,
        note: current.supplierInvoiceNo ? `Invoice ${current.supplierInvoiceNo}` : null,
      });
    }
    const number = await issueNumber(tx, {
      branchId: current.branchId,
      docType: "goods_receipt",
      businessDate: current.businessDate,
    });
    // ACC-02: inventory and input VAT against the supplier's bill (docs/07 §12).
    await posting.post(tx, context, {
      sourceType: "goods_receipt",
      sourceId: id,
      businessDate: current.businessDate,
      branchId: current.branchId,
      memo: `Goods receipt ${number}`,
      lines: consignment
        ? consignmentReceiptLines(stockValuePaisa)
        : goodsReceiptLines({ totalPaisa: totals.totalPaisa, stockValuePaisa }),
    });
    const posted = await receiptsRepository.updateReceipt(tx, id, {
      ...totals,
      consignment,
      status: "posted",
      number,
      supplierBin: vat.supplierBin,
      supplierBinStatus: vat.binStatus,
      vatClaimable: vat.claimable,
      postedBy: context.actor.id,
      postedAt: now,
      updatedAt: now,
    });
    // SRM-07: the notices this receipt was made from are now received.
    await asnLinks.markAsnsReceived(tx, id);
    await labelChecks.quarantineFailing(tx, context, toQuarantine);
    await audit.record(tx, context, {
      action: "goods_receipt.posted",
      entityType: "goods_receipt",
      entityId: id,
      branchId: current.branchId,
      before: snapshot(current, items.length),
      after: {
        ...snapshot(posted, items.length),
        stockValuePaisa,
        inputVatRecoverable: vat.recoverable,
        vatClaimable: vat.claimable,
        supplierBinStatus: vat.binStatus,
        acknowledgedWarnings: warnings.map((warning) => ({
          lineNo: warning.lineNo,
          kind: warning.kind,
        })),
        purchaseOrder: order,
        ...(serialCount > 0 ? { serials: serialCount } : {}),
      },
    });
    return posted;
  });
  return toDto(context, row);
}

// ---------------------------------------------------------------------------------------------
// Attachments (PUR-09)

/**
 * Attaches an uploaded challan or invoice file (purpose `document_attachment`, not used
 * elsewhere). Allowed on posted receipts too: the paper often arrives after the goods.
 */
export async function attach(
  context: AuthedContext,
  id: string,
  fileId: string,
): Promise<GoodsReceiptDto> {
  const row = await db.transaction(async (tx) => {
    const current = await lockVisible(tx, context, id);
    if (await receiptsRepository.hasAttachment(tx, id, fileId)) return current;
    const file = await filesService.requireFreeFileFor(
      fileId,
      "document_attachment",
      "fileId",
      { type: OWNER_TYPE, id },
      tx,
    );
    const existing = await receiptsRepository.attachments(tx, id);
    if (existing.length >= MAX_ATTACHMENTS) {
      throw fieldError("fileId", `A receipt takes at most ${MAX_ATTACHMENTS} attachments`);
    }
    await receiptsRepository.insertAttachment(tx, {
      goodsReceiptId: id,
      fileId: file.id,
      createdAt: new Date(),
      createdBy: context.actor.id,
    });
    await filesService.attachToOwner(tx, file.id, OWNER_TYPE, id);
    await audit.record(tx, context, {
      action: "goods_receipt.attachment_added",
      entityType: "goods_receipt",
      entityId: id,
      branchId: current.branchId,
      after: { fileId: file.id, name: file.originalName, mime: file.mime, size: file.size },
    });
    return current;
  });
  return toDto(context, row);
}

/** Removes an attachment from a draft; on a posted receipt the papers stay (VAT-08). */
export async function detach(context: AuthedContext, id: string, fileId: string): Promise<void> {
  await db.transaction(async (tx) => {
    const current = await lockVisible(tx, context, id);
    if (!(await receiptsRepository.hasAttachment(tx, id, fileId))) throw notFound("Attachment");
    assertDraft(current, "goods receipt");
    await receiptsRepository.deleteAttachment(tx, id, fileId);
    await filesService.detachFromOwner(tx, fileId, OWNER_TYPE, id);
    await audit.record(tx, context, {
      action: "goods_receipt.attachment_removed",
      entityType: "goods_receipt",
      entityId: id,
      branchId: current.branchId,
      before: { fileId },
    });
  });
}

// ---------------------------------------------------------------------------------------------
// For purchase returns

export function findReceipt(database: DbOrTx, id: string): Promise<GoodsReceiptRow | undefined> {
  return receiptsRepository.findReceipt(database, id);
}

export function receiptLines(database: DbOrTx, receiptId: string): Promise<GoodsReceiptItemRow[]> {
  return receiptsRepository.receiptItems(database, receiptId);
}

export function findReceiptLines(
  database: DbOrTx,
  itemIds: readonly string[],
): Promise<GoodsReceiptItemRow[]> {
  return receiptsRepository.findReceiptItems(database, itemIds);
}

/**
 * What the supplier was paid per unit of each line of these posted receipts (D-064): the line's
 * bill total less its share of the bill discount, VAT included, supplier charges left out, over
 * charged and free units together, so returning a whole line never credits more than was billed.
 */
export async function billedUnitValues(
  database: DbOrTx,
  receiptIds: readonly string[],
): Promise<Map<string, Paisa>> {
  const values = new Map<string, Paisa>();
  for (const receiptId of new Set(receiptIds)) {
    const receipt = await receiptsRepository.findReceipt(database, receiptId);
    if (!receipt || receipt.status !== "posted") continue;
    const items = await receiptsRepository.receiptItems(database, receiptId);
    const discounts = spreadOverLines(
      receipt.discountPaisa,
      items.map((item) => ({
        valuePaisa: item.lineTotalPaisa,
        qtyMilli: item.qtyMilli + item.freeQtyMilli,
      })),
    );
    items.forEach((item, index) => {
      const billed = subtractPaisa(paisa(item.lineTotalPaisa), discounts[index] ?? paisa(0));
      values.set(item.id, unitCostOf(billed, item.qtyMilli + item.freeQtyMilli));
    });
  }
  return values;
}

export interface ReturnAgainstReceipt {
  readonly goodsReceiptItemId: string;
  readonly variantId: string;
  readonly qtyMilli: number;
  readonly lineNo: number;
}

/**
 * A receipt line never returns more than it received (charged + free) less what was already
 * returned: `RETURN_QTY_EXCEEDED`. Returns the quantity being returned per receipt line.
 */
export function assertReturnable(
  lines: readonly ReturnAgainstReceipt[],
  items: ReadonlyMap<string, GoodsReceiptItemRow>,
): Map<string, number> {
  const returning = new Map<string, number>();
  for (const line of lines) {
    const item = items.get(line.goodsReceiptItemId);
    if (!item || item.variantId !== line.variantId) throw notFound("Goods receipt line");
    const total = (returning.get(item.id) ?? 0) + line.qtyMilli;
    const returnableMilli = item.qtyMilli + item.freeQtyMilli - item.returnedMilli;
    if (total > returnableMilli) {
      throw ruleError(
        BUSINESS_RULES.RETURN_QTY_EXCEEDED,
        `Line ${line.lineNo} returns more than is left of what was received`,
        {
          goodsReceiptItemId: item.id,
          variantId: item.variantId,
          receivedMilli: item.qtyMilli + item.freeQtyMilli,
          returnedMilli: item.returnedMilli,
          returnableMilli,
          returningMilli: total,
          line: line.lineNo,
        },
      );
    }
    returning.set(item.id, total);
  }
  return returning;
}

/**
 * Books a posted purchase return on the receipt lines it names: under a row lock, the quantity
 * is checked against what is left to return and `returned_milli` is raised. The lines must be of
 * posted receipts of the return's supplier and branch.
 */
export async function applyReturn(
  tx: Tx,
  scope: { readonly supplierId: string; readonly branchId: string },
  lines: readonly ReturnAgainstReceipt[],
): Promise<void> {
  if (lines.length === 0) return;
  const items = await receiptsRepository.lockReceiptItems(
    tx,
    lines.map((line) => line.goodsReceiptItemId),
  );
  const byId = new Map(items.map((item) => [item.id, item]));
  for (const receiptId of new Set(items.map((item) => item.goodsReceiptId))) {
    const receipt = await receiptsRepository.findReceipt(tx, receiptId);
    if (
      !receipt ||
      receipt.status !== "posted" ||
      receipt.branchId !== scope.branchId ||
      receipt.supplierId !== scope.supplierId
    ) {
      throw notFound("Goods receipt line");
    }
  }
  for (const [itemId, qtyMilli] of assertReturnable(lines, byId)) {
    const item = byId.get(itemId);
    if (item) await receiptsRepository.setReturned(tx, itemId, item.returnedMilli + qtyMilli);
  }
}

/** A receipt's number (null while a draft). */
export async function receiptNumber(database: DbOrTx, id: string): Promise<string | null> {
  return (await receiptsRepository.findReceipt(database, id))?.number ?? null;
}

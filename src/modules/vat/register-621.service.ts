/**
 * VAT-09: Mushak-6.2.1, the combined purchase–sales register a trader keeps per product and
 * branch: the opening stock, then every movement in date order — purchases with the supplier,
 * its BIN and the VAT invoice; sales with the buyer; returns, voids, transfers and adjustments —
 * with quantities in and out, the purchase or sale value without VAT and the VAT, the stock value
 * moved at cost, the running balance, and the closing stock. Built from the stock ledger and the
 * documents behind it, so it always agrees with stock on hand.
 */
import {
  addPaisa,
  formatQty,
  formatTakaPlain,
  milliQty,
  paisa,
  type Register621EntryDto,
  type Register621ProductDto,
  STOCK_MOVEMENT_TYPE_LABELS,
  type StockMovementType,
} from "@supershop/shared";
import { db } from "../../db/client";
import type { AuthedContext } from "../../lib/request-context";
import { CONTENT_TYPES, writeCsv, writeXlsx } from "../imports/tabular";
import { assertBranchInScope, lineVariants, requireLineVariant } from "../inventory/scope";
import * as documentsRepository from "./vat-documents.repository";

const DOCUMENT_TYPES: Readonly<Record<string, string>> = {
  goods_receipt: "Goods receipt",
  sale: "Sales invoice",
  sale_void: "Voided sale",
  sale_return: "Sales return",
  purchase_return: "Purchase return",
  transfer: "Branch transfer",
  adjustment: "Stock adjustment",
  stock_count: "Stock count",
  stock_relocation: "Relocation",
  repack: "Repack",
};

const PURCHASE_TYPES = new Set(["purchase", "purchase_return"]);
const SALE_TYPES = new Set(["sale", "sale_return"]);

type Scope = { branchId: string; from: string; to: string; variantId?: string | undefined };

async function build(
  scope: Scope,
  page: { limit: number; offset: number },
): Promise<{ products: Register621ProductDto[]; total: number }> {
  const { ids, total } = await documentsRepository.register621Variants(db, scope, page);
  const [variants, opening, rows] = await Promise.all([
    lineVariants(db, ids),
    documentsRepository.register621Opening(db, { ...scope, variantIds: ids }),
    documentsRepository.register621Entries(db, { ...scope, variantIds: ids }),
  ]);
  const products = ids.map((variantId): Register621ProductDto => {
    const variant = requireLineVariant(variants, variantId);
    const start = opening.get(variantId) ?? { qty: 0, value: 0 };
    let balanceQty = start.qty;
    let balanceValue = paisa(start.value);
    const totals = {
      purchasedQtyMilli: 0,
      purchaseTaxablePaisa: paisa(0),
      purchaseVatPaisa: paisa(0),
      soldQtyMilli: 0,
      salesTaxablePaisa: paisa(0),
      salesVatPaisa: paisa(0),
    };
    const entries = rows
      .filter((row) => row.variant_id === variantId)
      .map((row): Register621EntryDto => {
        const qty = Number(row.qty);
        const costValue = paisa(Number(row.cost_value));
        balanceQty += qty;
        balanceValue = addPaisa(balanceValue, costValue);
        const taxable = row.taxable === null ? null : Number(row.taxable);
        const vat = row.vat === null ? null : Number(row.vat);
        if (PURCHASE_TYPES.has(row.type)) {
          totals.purchasedQtyMilli += qty;
          totals.purchaseTaxablePaisa = addPaisa(totals.purchaseTaxablePaisa, paisa(taxable ?? 0));
          totals.purchaseVatPaisa = addPaisa(totals.purchaseVatPaisa, paisa(vat ?? 0));
        }
        if (SALE_TYPES.has(row.type) || row.ref_type === "sale_void") {
          totals.soldQtyMilli -= qty;
          totals.salesTaxablePaisa = addPaisa(totals.salesTaxablePaisa, paisa(taxable ?? 0));
          totals.salesVatPaisa = addPaisa(totals.salesVatPaisa, paisa(vat ?? 0));
        }
        return {
          businessDate: row.business_date,
          type: row.type,
          documentType: DOCUMENT_TYPES[row.ref_type] ?? row.ref_type,
          documentId: row.ref_id,
          documentNumber: row.document_number,
          documentDate: row.document_date,
          partyName: row.party_name,
          partyAddress: row.party_address,
          partyBin: row.party_bin,
          qtyInMilli: qty > 0 ? qty : 0,
          qtyOutMilli: qty < 0 ? -qty : 0,
          taxablePaisa: taxable,
          vatPaisa: vat,
          costValuePaisa: costValue,
          balanceQtyMilli: balanceQty,
          balanceValuePaisa: balanceValue,
        };
      });
    return {
      variant: {
        id: variant.id,
        sku: variant.sku,
        name:
          variant.name === "Standard"
            ? variant.productName
            : `${variant.productName} — ${variant.name}`,
        unitCode: variant.unitCode,
      },
      opening: { qtyMilli: start.qty, valuePaisa: start.value },
      entries,
      totals,
      closing: { qtyMilli: balanceQty, valuePaisa: balanceValue },
    };
  });
  return { products, total };
}

export async function register621(
  context: AuthedContext,
  query: Scope & { page: number; pageSize: number },
): Promise<{ products: Register621ProductDto[]; total: number }> {
  assertBranchInScope(context, query.branchId);
  return build(query, { limit: query.pageSize, offset: (query.page - 1) * query.pageSize });
}

/** One file holds at most this many products; a longer list is exported a product at a time. */
const EXPORT_MAX_PRODUCTS = 2_000;

export async function exportRegister621(
  context: AuthedContext,
  query: Scope & { format: "csv" | "xlsx" },
): Promise<{ bytes: Buffer; contentType: string; fileName: string }> {
  assertBranchInScope(context, query.branchId);
  const { products } = await build(query, { limit: EXPORT_MAX_PRODUCTS, offset: 0 });
  const money = (amount: number | null) => (amount === null ? "" : formatTakaPlain(paisa(amount)));
  const qty = (amount: number) => (amount === 0 ? "" : formatQty(milliQty(amount)));
  const header = [
    "SKU",
    "Product",
    "Unit",
    "Date",
    "Entry",
    "Document",
    "Document no",
    "Document date",
    "Party",
    "Address",
    "BIN",
    "Qty in",
    "Qty out",
    "Value without VAT",
    "VAT",
    "Balance qty",
    "Balance value (cost)",
  ];
  const rows: string[][] = [];
  for (const product of products) {
    const base = [product.variant.sku, product.variant.name, product.variant.unitCode];
    rows.push([
      ...base,
      "",
      "Opening stock",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      formatQty(milliQty(product.opening.qtyMilli)),
      money(product.opening.valuePaisa),
    ]);
    for (const entry of product.entries) {
      rows.push([
        ...base,
        entry.businessDate,
        STOCK_MOVEMENT_TYPE_LABELS[entry.type as StockMovementType] ?? entry.type,
        entry.documentType,
        entry.documentNumber ?? "",
        entry.documentDate ?? "",
        entry.partyName ?? "",
        entry.partyAddress ?? "",
        entry.partyBin ?? "",
        qty(entry.qtyInMilli),
        qty(entry.qtyOutMilli),
        money(entry.taxablePaisa),
        money(entry.vatPaisa),
        formatQty(milliQty(entry.balanceQtyMilli)),
        money(entry.balanceValuePaisa),
      ]);
    }
    rows.push([
      ...base,
      "",
      "Closing stock",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      formatQty(milliQty(product.closing.qtyMilli)),
      money(product.closing.valuePaisa),
    ]);
  }
  const bytes =
    query.format === "csv"
      ? writeCsv(header, rows)
      : await writeXlsx([{ name: "Mushak-6.2.1", header, rows }]);
  return {
    bytes,
    contentType: CONTENT_TYPES[query.format],
    fileName: `mushak-6.2.1-${query.from}-to-${query.to}.${query.format}`,
  };
}

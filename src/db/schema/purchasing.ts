import {
  GOODS_RECEIPT_STATUSES,
  PO_SUPPLIER_RESPONSES,
  PURCHASE_ORDER_STATUSES,
  PURCHASE_RETURN_REASONS,
  PURCHASE_RETURN_STATUSES,
  SUPPLIER_BIN_STATUSES,
  SUPPLIER_INVOICE_SOURCES,
  SUPPLIER_INVOICE_STATUSES,
} from "@supershop/shared";
import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  date,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { variantPacks, variants } from "./catalog";
import {
  createdAt,
  id,
  milliColumn,
  paisaColumn,
  restrict,
  timestamptz,
  updatedAt,
} from "./columns";
import { files } from "./files";
import { locations, stockBatches } from "./inventory";
import { branches } from "./org";
import { suppliers } from "./suppliers";
import { users } from "./users";

export const purchaseOrderStatus = pgEnum("purchase_order_status", PURCHASE_ORDER_STATUSES);
export const goodsReceiptStatus = pgEnum("goods_receipt_status", GOODS_RECEIPT_STATUSES);
export const purchaseReturnStatus = pgEnum("purchase_return_status", PURCHASE_RETURN_STATUSES);
export const purchaseReturnReason = pgEnum("purchase_return_reason", PURCHASE_RETURN_REASONS);
export const supplierBinStatus = pgEnum("supplier_bin_status", SUPPLIER_BIN_STATUSES);

/** Purchase orders (PUR-03). Numbered at approval (D-042); drafts can be deleted. */
/** SRM-08 */
export const poSupplierResponse = pgEnum("po_supplier_response", PO_SUPPLIER_RESPONSES);

export const purchaseOrders = pgTable(
  "purchase_orders",
  {
    id: id(),
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    supplierId: uuid()
      .notNull()
      .references(() => suppliers.id, restrict),
    number: text().unique("purchase_orders_number_uq"),
    status: purchaseOrderStatus().notNull().default("draft"),
    orderDate: date({ mode: "string" }).notNull(),
    expectedDate: date({ mode: "string" }),
    notes: text(),
    subtotalPaisa: paisaColumn().notNull().default(0),
    totalPaisa: paisaColumn().notNull().default(0),
    /** SHA-256 of the share-link token (PUR-03); the token itself is never stored. */
    shareTokenHash: text().unique("purchase_orders_share_token_hash_uq"),
    shareExpiresAt: timestamptz(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    createdBy: uuid().references(() => users.id, restrict),
    approvedBy: uuid().references(() => users.id, restrict),
    approvedAt: timestamptz(),
    cancelledBy: uuid().references(() => users.id, restrict),
    cancelledAt: timestamptz(),
    cancelReason: text(),
    closedBy: uuid().references(() => users.id, restrict),
    closedAt: timestamptz(),
    closeReason: text(),
    /** SRM-08: the supplier's answer in the portal. */
    supplierResponse: poSupplierResponse(),
    supplierResponseNote: text(),
    /** SRM-08: the lines and date the supplier proposes instead (task 6.8). */
    supplierProposal: jsonb().$type<{
      expectedDate: string | null;
      lines: { itemId: string; qtyMilli: number | null; costPaisa: number | null }[];
    }>(),
    supplierRespondedAt: timestamptz(),
    supplierRespondedBy: uuid().references(() => users.id, restrict),
  },
  (t) => [
    index("purchase_orders_branch_idx").on(t.branchId, t.createdAt),
    index("purchase_orders_supplier_idx").on(t.supplierId, t.createdAt),
    index("purchase_orders_status_idx").on(t.status),
    index("purchase_orders_created_by_idx").on(t.createdBy),
    index("purchase_orders_approved_by_idx").on(t.approvedBy),
    index("purchase_orders_cancelled_by_idx").on(t.cancelledBy),
    index("purchase_orders_closed_by_idx").on(t.closedBy),
    check("purchase_orders_totals_ck", sql`${t.subtotalPaisa} >= 0 and ${t.totalPaisa} >= 0`),
    check(
      "purchase_orders_number_ck",
      sql`${t.status} in ('draft', 'cancelled') or ${t.number} is not null`,
    ),
    check(
      "purchase_orders_share_ck",
      sql`(${t.shareTokenHash} is null) = (${t.shareExpiresAt} is null)`,
    ),
  ],
);

export const purchaseOrderItems = pgTable(
  "purchase_order_items",
  {
    id: id(),
    purchaseOrderId: uuid()
      .notNull()
      .references(() => purchaseOrders.id, restrict),
    lineNo: integer().notNull(),
    variantId: uuid()
      .notNull()
      .references(() => variants.id, restrict),
    packId: uuid().references(() => variantPacks.id, restrict),
    qtyMilli: milliColumn().notNull(),
    receivedMilli: milliColumn().notNull().default(0),
    /** Cost per whole base unit; the line total is authoritative (D-043). */
    costPaisa: paisaColumn().notNull(),
    lineTotalPaisa: paisaColumn().notNull(),
    notes: text(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique("purchase_order_items_line_uq").on(t.purchaseOrderId, t.lineNo),
    unique("purchase_order_items_variant_uq").on(t.purchaseOrderId, t.variantId),
    index("purchase_order_items_variant_id_idx").on(t.variantId),
    index("purchase_order_items_pack_id_idx").on(t.packId),
    check("purchase_order_items_qty_ck", sql`${t.qtyMilli} > 0 and ${t.receivedMilli} >= 0`),
    check("purchase_order_items_cost_ck", sql`${t.costPaisa} >= 0 and ${t.lineTotalPaisa} >= 0`),
  ],
);

/** Goods receipts (PUR-05). Posting writes stock, cost and the supplier ledger; numbered then. */
export const goodsReceipts = pgTable(
  "goods_receipts",
  {
    id: id(),
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    supplierId: uuid()
      .notNull()
      .references(() => suppliers.id, restrict),
    purchaseOrderId: uuid().references(() => purchaseOrders.id, restrict),
    number: text().unique("goods_receipts_number_uq"),
    /** SRM-09 (D-137): goods of a consignment supplier — carried, not owed, until sold. */
    consignment: boolean().notNull().default(false),
    status: goodsReceiptStatus().notNull().default("draft"),
    supplierInvoiceNo: text(),
    supplierInvoiceDate: date({ mode: "string" }),
    // The supplier's VAT invoice (PUR-11); BIN status and VAT claim are fixed when posted.
    mushakNo: text(),
    mushakDate: date({ mode: "string" }),
    mushakVatPaisa: paisaColumn(),
    mushakBin: text(),
    supplierBin: text(),
    supplierBinStatus: supplierBinStatus(),
    vatClaimable: boolean(),
    businessDate: date({ mode: "string" }).notNull(),
    locationId: uuid()
      .notNull()
      .references(() => locations.id, restrict),
    subtotalPaisa: paisaColumn().notNull().default(0),
    discountPaisa: paisaColumn().notNull().default(0),
    chargesPaisa: paisaColumn().notNull().default(0),
    vatPaisa: paisaColumn().notNull().default(0),
    totalPaisa: paisaColumn().notNull().default(0),
    notes: text(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    createdBy: uuid().references(() => users.id, restrict),
    postedBy: uuid().references(() => users.id, restrict),
    postedAt: timestamptz(),
  },
  (t) => [
    index("goods_receipts_branch_idx").on(t.branchId, t.createdAt),
    index("goods_receipts_supplier_idx").on(t.supplierId, t.createdAt),
    index("goods_receipts_purchase_order_id_idx").on(t.purchaseOrderId),
    index("goods_receipts_location_id_idx").on(t.locationId),
    index("goods_receipts_business_date_idx").on(t.branchId, t.businessDate),
    index("goods_receipts_created_by_idx").on(t.createdBy),
    index("goods_receipts_posted_by_idx").on(t.postedBy),
    // PUR-08: one supplier invoice is booked once (case and spaces at the ends ignored).
    uniqueIndex("goods_receipts_supplier_invoice_uq")
      .on(t.supplierId, sql`lower(btrim(${t.supplierInvoiceNo}))`)
      .where(sql`${t.status} = 'posted' and ${t.supplierInvoiceNo} is not null`),
    check(
      "goods_receipts_amounts_ck",
      sql`${t.subtotalPaisa} >= 0 and ${t.discountPaisa} >= 0 and ${t.chargesPaisa} >= 0 and ${t.vatPaisa} >= 0 and ${t.totalPaisa} >= 0`,
    ),
    check(
      "goods_receipts_total_ck",
      sql`${t.totalPaisa} = ${t.subtotalPaisa} - ${t.discountPaisa} + ${t.chargesPaisa}`,
    ),
    check("goods_receipts_mushak_vat_ck", sql`${t.mushakVatPaisa} >= 0`),
    check(
      "goods_receipts_posted_vat_ck",
      sql`(${t.status} = 'posted') = (${t.vatClaimable} is not null and ${t.supplierBinStatus} is not null)`,
    ),
    check(
      "goods_receipts_posted_ck",
      sql`(${t.status} = 'posted') = (${t.postedAt} is not null) and (${t.status} = 'posted') = (${t.number} is not null)`,
    ),
  ],
);

export const goodsReceiptItems = pgTable(
  "goods_receipt_items",
  {
    id: id(),
    goodsReceiptId: uuid()
      .notNull()
      .references(() => goodsReceipts.id, restrict),
    lineNo: integer().notNull(),
    variantId: uuid()
      .notNull()
      .references(() => variants.id, restrict),
    purchaseOrderItemId: uuid().references(() => purchaseOrderItems.id, restrict),
    qtyMilli: milliColumn().notNull(),
    freeQtyMilli: milliColumn().notNull().default(0),
    costPaisa: paisaColumn().notNull(),
    lineTotalPaisa: paisaColumn().notNull(),
    vatPaisa: paisaColumn().notNull().default(0),
    /** What the line added to stock value after discount, charges and VAT treatment (posted). */
    netValuePaisa: paisaColumn(),
    mrpPaisa: paisaColumn(),
    batchNo: text(),
    expiryDate: date({ mode: "string" }),
    manufactureDate: date({ mode: "string" }),
    batchId: uuid().references(() => stockBatches.id, restrict),
    returnedMilli: milliColumn().notNull().default(0),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique("goods_receipt_items_line_uq").on(t.goodsReceiptId, t.lineNo),
    index("goods_receipt_items_variant_id_idx").on(t.variantId),
    index("goods_receipt_items_purchase_order_item_id_idx").on(t.purchaseOrderItemId),
    index("goods_receipt_items_batch_id_idx").on(t.batchId),
    check(
      "goods_receipt_items_qty_ck",
      sql`${t.qtyMilli} > 0 and ${t.freeQtyMilli} >= 0 and ${t.returnedMilli} >= 0 and ${t.returnedMilli} <= ${t.qtyMilli} + ${t.freeQtyMilli}`,
    ),
    check(
      "goods_receipt_items_amounts_ck",
      sql`${t.costPaisa} >= 0 and ${t.lineTotalPaisa} >= 0 and ${t.vatPaisa} >= 0 and ${t.vatPaisa} <= ${t.lineTotalPaisa} and ${t.netValuePaisa} >= 0`,
    ),
    check("goods_receipt_items_mrp_ck", sql`${t.mrpPaisa} > 0`),
    check(
      "goods_receipt_items_dates_ck",
      sql`${t.manufactureDate} is null or ${t.expiryDate} is null or ${t.manufactureDate} <= ${t.expiryDate}`,
    ),
  ],
);

/** Supplier challan or invoice photos attached to a receipt (PUR-09). */
export const goodsReceiptAttachments = pgTable(
  "goods_receipt_attachments",
  {
    goodsReceiptId: uuid()
      .notNull()
      .references(() => goodsReceipts.id, restrict),
    fileId: uuid()
      .notNull()
      .references(() => files.id, restrict),
    createdAt: createdAt(),
    createdBy: uuid().references(() => users.id, restrict),
  },
  (t) => [
    primaryKey({ columns: [t.goodsReceiptId, t.fileId] }),
    unique("goods_receipt_attachments_file_id_uq").on(t.fileId),
    index("goods_receipt_attachments_created_by_idx").on(t.createdBy),
  ],
);

/** Returns to the supplier (PUR-07). Numbered and immutable once posted. */
export const purchaseReturns = pgTable(
  "purchase_returns",
  {
    id: id(),
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    supplierId: uuid()
      .notNull()
      .references(() => suppliers.id, restrict),
    goodsReceiptId: uuid().references(() => goodsReceipts.id, restrict),
    number: text().unique("purchase_returns_number_uq"),
    /** SRM-09 (D-137): consignment goods sent back — nothing is owed back on the ledger. */
    consignment: boolean().notNull().default(false),
    status: purchaseReturnStatus().notNull().default("draft"),
    reason: purchaseReturnReason().notNull(),
    businessDate: date({ mode: "string" }).notNull(),
    locationId: uuid()
      .notNull()
      .references(() => locations.id, restrict),
    totalPaisa: paisaColumn().notNull().default(0),
    /** VAT-05: Σ line VAT (set when posted). */
    vatPaisa: paisaColumn().notNull().default(0),
    notes: text(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    createdBy: uuid().references(() => users.id, restrict),
    postedBy: uuid().references(() => users.id, restrict),
    postedAt: timestamptz(),
  },
  (t) => [
    index("purchase_returns_branch_idx").on(t.branchId, t.createdAt),
    index("purchase_returns_supplier_idx").on(t.supplierId, t.createdAt),
    index("purchase_returns_goods_receipt_id_idx").on(t.goodsReceiptId),
    index("purchase_returns_location_id_idx").on(t.locationId),
    index("purchase_returns_created_by_idx").on(t.createdBy),
    index("purchase_returns_posted_by_idx").on(t.postedBy),
    check("purchase_returns_total_ck", sql`${t.totalPaisa} >= 0`),
    check(
      "purchase_returns_posted_ck",
      sql`(${t.status} = 'posted') = (${t.postedAt} is not null) and (${t.status} = 'posted') = (${t.number} is not null)`,
    ),
  ],
);

export const purchaseReturnItems = pgTable(
  "purchase_return_items",
  {
    id: id(),
    purchaseReturnId: uuid()
      .notNull()
      .references(() => purchaseReturns.id, restrict),
    lineNo: integer().notNull(),
    variantId: uuid()
      .notNull()
      .references(() => variants.id, restrict),
    goodsReceiptItemId: uuid().references(() => goodsReceiptItems.id, restrict),
    batchId: uuid().references(() => stockBatches.id, restrict),
    qtyMilli: milliColumn().notNull(),
    /** What the supplier credits per whole base unit; the line total is authoritative. */
    costPaisa: paisaColumn().notNull(),
    lineTotalPaisa: paisaColumn().notNull(),
    /** Average cost at which the stock left (posted). */
    stockCostPaisa: paisaColumn(),
    /** VAT-05: the receipt line's VAT in proportion to the value returned (set when posted). */
    vatPaisa: paisaColumn().notNull().default(0),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique("purchase_return_items_line_uq").on(t.purchaseReturnId, t.lineNo),
    index("purchase_return_items_variant_id_idx").on(t.variantId),
    index("purchase_return_items_goods_receipt_item_id_idx").on(t.goodsReceiptItemId),
    index("purchase_return_items_batch_id_idx").on(t.batchId),
    check("purchase_return_items_qty_ck", sql`${t.qtyMilli} > 0`),
    check(
      "purchase_return_items_amounts_ck",
      sql`${t.costPaisa} >= 0 and ${t.lineTotalPaisa} >= 0 and ${t.stockCostPaisa} >= 0`,
    ),
    check(
      "purchase_return_items_vat_ck",
      sql`${t.vatPaisa} >= 0 and ${t.vatPaisa} <= ${t.lineTotalPaisa}`,
    ),
  ],
);

/**
 * PUR-12 (D-148): what a receipt line's label says, checked against the product master while
 * the receipt is a draft; `issues` lists what is non-compliant (shared `labelIssues`).
 */
export const goodsReceiptLabelChecks = pgTable(
  "goods_receipt_label_checks",
  {
    goodsReceiptItemId: uuid()
      .primaryKey()
      .references(() => goodsReceiptItems.id, restrict),
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    mrpPaisa: paisaColumn(),
    mfgDate: date({ mode: "string" }),
    expiryDate: date({ mode: "string" }),
    bstiNo: text(),
    bfsaNo: text(),
    note: text(),
    issues: jsonb().$type<string[]>().notNull().default([]),
    checkedAt: timestamptz().notNull().defaultNow(),
    checkedBy: uuid()
      .notNull()
      .references(() => users.id, restrict),
  },
  (t) => [
    index("goods_receipt_label_checks_branch_id_idx").on(t.branchId),
    index("goods_receipt_label_checks_checked_by_idx").on(t.checkedBy),
    check("goods_receipt_label_checks_mrp_ck", sql`${t.mrpPaisa} is null or ${t.mrpPaisa} > 0`),
  ],
);

export const supplierInvoiceStatus = pgEnum("supplier_invoice_status", SUPPLIER_INVOICE_STATUSES);
export const supplierInvoiceSource = pgEnum("supplier_invoice_source", SUPPLIER_INVOICE_SOURCES);

/**
 * SUP-17 (D-152): the supplier's invoice for one posted goods receipt, as the supplier states
 * it (portal) or as staff key it from paper. It never changes the receipt: the three-way match
 * (SUP-08) compares it with the receipt; staff accept or dispute it. At most one live
 * (not withdrawn) invoice per receipt; invoice numbers are unique per supplier.
 */
export const supplierInvoices = pgTable(
  "supplier_invoices",
  {
    id: id(),
    supplierId: uuid()
      .notNull()
      .references(() => suppliers.id, restrict),
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    goodsReceiptId: uuid()
      .notNull()
      .references(() => goodsReceipts.id, restrict),
    invoiceNo: text().notNull(),
    invoiceDate: date({ mode: "string" }).notNull(),
    subtotalPaisa: paisaColumn().notNull(),
    vatPaisa: paisaColumn().notNull(),
    totalPaisa: paisaColumn().notNull(),
    mushakNo: text(),
    fileId: uuid().references(() => files.id, restrict),
    note: text(),
    source: supplierInvoiceSource().notNull(),
    status: supplierInvoiceStatus().notNull().default("submitted"),
    decisionNote: text(),
    decidedAt: timestamptz(),
    decidedBy: uuid().references(() => users.id, restrict),
    createdAt: createdAt(),
    createdBy: uuid()
      .notNull()
      .references(() => users.id, restrict),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex("supplier_invoices_number_uq")
      .on(t.supplierId, sql`lower(${t.invoiceNo})`)
      .where(sql`${t.status} <> 'withdrawn'`),
    uniqueIndex("supplier_invoices_live_uq")
      .on(t.goodsReceiptId)
      .where(sql`${t.status} <> 'withdrawn'`),
    index("supplier_invoices_supplier_idx").on(t.supplierId, t.status),
    index("supplier_invoices_branch_id_idx").on(t.branchId),
    index("supplier_invoices_file_id_idx").on(t.fileId),
    index("supplier_invoices_decided_by_idx").on(t.decidedBy),
    index("supplier_invoices_created_by_idx").on(t.createdBy),
    check(
      "supplier_invoices_amounts_ck",
      sql`${t.subtotalPaisa} >= 0 and ${t.vatPaisa} >= 0 and ${t.totalPaisa} = ${t.subtotalPaisa} + ${t.vatPaisa}`,
    ),
  ],
);

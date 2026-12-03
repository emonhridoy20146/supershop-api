/**
 * Procurement and supplier collaboration (SRM-01…11, phase 6; task 6.2): requisitions, RFQs and
 * quotations, trade terms and rebates, claims and debit notes, advance shipping notices, supplier
 * price lists, documents and consignment settlements.
 */
import {
  ASN_STATUSES,
  DOCK_APPOINTMENT_STATUSES,
  PRODUCT_PROPOSAL_STATUSES,
  REQUISITION_STATUSES,
  RFQ_STATUSES,
  SUPPLIER_CLAIM_STATUSES,
  SUPPLIER_CLAIM_TYPES,
  SUPPLIER_DOCUMENT_TYPES,
  SUPPLIER_PRICE_LIST_STATUSES,
  SUPPLIER_TERM_TYPES,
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
  smallint,
  text,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { journalEntries } from "./accounting";
import { variants } from "./catalog";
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
import { branches } from "./org";
import { goodsReceipts, purchaseOrderItems, purchaseOrders } from "./purchasing";
import { suppliers } from "./suppliers";
import { users } from "./users";

export const requisitionStatus = pgEnum("requisition_status", REQUISITION_STATUSES);
export const rfqStatus = pgEnum("rfq_status", RFQ_STATUSES);
export const supplierTermType = pgEnum("supplier_term_type", SUPPLIER_TERM_TYPES);
export const supplierClaimType = pgEnum("supplier_claim_type", SUPPLIER_CLAIM_TYPES);
export const supplierClaimStatus = pgEnum("supplier_claim_status", SUPPLIER_CLAIM_STATUSES);
export const asnStatus = pgEnum("asn_status", ASN_STATUSES);
export const supplierPriceListStatus = pgEnum(
  "supplier_price_list_status",
  SUPPLIER_PRICE_LIST_STATUSES,
);
export const supplierDocumentType = pgEnum("supplier_document_type", SUPPLIER_DOCUMENT_TYPES);

/** SRM-01: what a branch needs; approved lines become purchase orders. */
export const requisitions = pgTable(
  "requisitions",
  {
    id: id(),
    number: text().unique("requisitions_number_uq"),
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    status: requisitionStatus().notNull().default("draft"),
    neededBy: date({ mode: "string" }),
    note: text(),
    requestedBy: uuid()
      .notNull()
      .references(() => users.id, restrict),
    submittedAt: timestamptz(),
    decidedAt: timestamptz(),
    decidedBy: uuid().references(() => users.id, restrict),
    decisionNote: text(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("requisitions_branch_status_idx").on(t.branchId, t.status),
    index("requisitions_requested_by_idx").on(t.requestedBy),
    index("requisitions_decided_by_idx").on(t.decidedBy),
  ],
);

export const requisitionItems = pgTable(
  "requisition_items",
  {
    id: id(),
    requisitionId: uuid()
      .notNull()
      .references(() => requisitions.id, restrict),
    lineNo: smallint().notNull(),
    variantId: uuid()
      .notNull()
      .references(() => variants.id, restrict),
    qtyMilli: milliColumn().notNull(),
    approvedMilli: milliColumn(),
    /** The purchase order the line was put on. */
    purchaseOrderId: uuid().references(() => purchaseOrders.id, restrict),
    note: text(),
  },
  (t) => [
    unique("requisition_items_line_uq").on(t.requisitionId, t.lineNo),
    index("requisition_items_variant_id_idx").on(t.variantId),
    index("requisition_items_purchase_order_id_idx").on(t.purchaseOrderId),
    check(
      "requisition_items_qty_ck",
      sql`${t.qtyMilli} > 0 and (${t.approvedMilli} is null or ${t.approvedMilli} >= 0)`,
    ),
  ],
);

/** SRM-02 */
export const rfqs = pgTable(
  "rfqs",
  {
    id: id(),
    number: text().notNull().unique("rfqs_number_uq"),
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    status: rfqStatus().notNull().default("draft"),
    deadline: timestamptz(),
    note: text(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    createdBy: uuid().references(() => users.id, restrict),
    awardedAt: timestamptz(),
    awardedBy: uuid().references(() => users.id, restrict),
  },
  (t) => [
    index("rfqs_branch_status_idx").on(t.branchId, t.status),
    index("rfqs_created_by_idx").on(t.createdBy),
    index("rfqs_awarded_by_idx").on(t.awardedBy),
  ],
);

export const rfqItems = pgTable(
  "rfq_items",
  {
    id: id(),
    rfqId: uuid()
      .notNull()
      .references(() => rfqs.id, restrict),
    lineNo: smallint().notNull(),
    variantId: uuid()
      .notNull()
      .references(() => variants.id, restrict),
    qtyMilli: milliColumn().notNull(),
  },
  (t) => [
    unique("rfq_items_line_uq").on(t.rfqId, t.lineNo),
    index("rfq_items_variant_id_idx").on(t.variantId),
    check("rfq_items_qty_ck", sql`${t.qtyMilli} > 0`),
  ],
);

export const rfqSuppliers = pgTable(
  "rfq_suppliers",
  {
    id: id(),
    rfqId: uuid()
      .notNull()
      .references(() => rfqs.id, restrict),
    supplierId: uuid()
      .notNull()
      .references(() => suppliers.id, restrict),
    invitedAt: timestamptz().notNull().defaultNow(),
  },
  (t) => [
    unique("rfq_suppliers_uq").on(t.rfqId, t.supplierId),
    index("rfq_suppliers_supplier_id_idx").on(t.supplierId),
  ],
);

/** A supplier's answer to an RFQ (entered by staff or the supplier in the portal). */
export const quotations = pgTable(
  "quotations",
  {
    id: id(),
    rfqId: uuid()
      .notNull()
      .references(() => rfqs.id, restrict),
    supplierId: uuid()
      .notNull()
      .references(() => suppliers.id, restrict),
    validUntil: date({ mode: "string" }),
    note: text(),
    receivedAt: timestamptz().notNull().defaultNow(),
    enteredBy: uuid().references(() => users.id, restrict),
  },
  (t) => [
    unique("quotations_rfq_supplier_uq").on(t.rfqId, t.supplierId),
    index("quotations_supplier_id_idx").on(t.supplierId),
    index("quotations_entered_by_idx").on(t.enteredBy),
  ],
);

export const quotationItems = pgTable(
  "quotation_items",
  {
    id: id(),
    quotationId: uuid()
      .notNull()
      .references(() => quotations.id, restrict),
    rfqItemId: uuid()
      .notNull()
      .references(() => rfqItems.id, restrict),
    costPaisa: paisaColumn().notNull(),
    leadDays: integer(),
    /** SRM-02: the line went to this supplier. */
    awarded: boolean().notNull().default(false),
  },
  (t) => [
    unique("quotation_items_uq").on(t.quotationId, t.rfqItemId),
    index("quotation_items_rfq_item_id_idx").on(t.rfqItemId),
    check(
      "quotation_items_ck",
      sql`${t.costPaisa} >= 0 and (${t.leadDays} is null or ${t.leadDays} between 0 and 365)`,
    ),
  ],
);

/** SRM-03: one trade term of a supplier, its parameters by type in `config`. */
export const supplierTerms = pgTable(
  "supplier_terms",
  {
    id: id(),
    supplierId: uuid()
      .notNull()
      .references(() => suppliers.id, restrict),
    type: supplierTermType().notNull(),
    name: text().notNull(),
    config: jsonb().$type<Record<string, unknown>>().notNull(),
    validFrom: date({ mode: "string" }).notNull(),
    validTo: date({ mode: "string" }),
    isActive: boolean().notNull().default(true),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    createdBy: uuid().references(() => users.id, restrict),
    updatedBy: uuid().references(() => users.id, restrict),
  },
  (t) => [
    index("supplier_terms_supplier_idx").on(t.supplierId, t.type),
    index("supplier_terms_created_by_idx").on(t.createdBy),
    index("supplier_terms_updated_by_idx").on(t.updatedBy),
    check("supplier_terms_dates_ck", sql`${t.validTo} is null or ${t.validTo} >= ${t.validFrom}`),
  ],
);

/** SRM-04: a rebate earned for a period, and how much has been settled. */
export const rebateAccruals = pgTable(
  "rebate_accruals",
  {
    id: id(),
    supplierId: uuid()
      .notNull()
      .references(() => suppliers.id, restrict),
    termId: uuid()
      .notNull()
      .references(() => supplierTerms.id, restrict),
    periodFrom: date({ mode: "string" }).notNull(),
    periodTo: date({ mode: "string" }).notNull(),
    basisPaisa: paisaColumn().notNull(),
    amountPaisa: paisaColumn().notNull(),
    settledPaisa: paisaColumn().notNull().default(0),
    journalEntryId: uuid().references(() => journalEntries.id, restrict),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique("rebate_accruals_period_uq").on(t.termId, t.periodFrom, t.periodTo),
    index("rebate_accruals_supplier_idx").on(t.supplierId, t.periodTo),
    index("rebate_accruals_journal_entry_id_idx").on(t.journalEntryId),
    check(
      "rebate_accruals_amounts_ck",
      sql`${t.basisPaisa} >= 0 and ${t.amountPaisa} >= 0 and ${t.settledPaisa} between 0 and ${t.amountPaisa} and ${t.periodTo} >= ${t.periodFrom}`,
    ),
  ],
);

/** SRM-05 */
export const supplierClaims = pgTable(
  "supplier_claims",
  {
    id: id(),
    number: text().notNull().unique("supplier_claims_number_uq"),
    supplierId: uuid()
      .notNull()
      .references(() => suppliers.id, restrict),
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    type: supplierClaimType().notNull(),
    refType: text(),
    refId: uuid(),
    amountPaisa: paisaColumn().notNull(),
    acceptedPaisa: paisaColumn(),
    /** D-159 (Q-SRM1): input VAT given back on a price-difference claim (Mushak-6.8). */
    vatPaisa: paisaColumn(),
    status: supplierClaimStatus().notNull().default("raised"),
    description: text().notNull(),
    raisedAt: timestamptz().notNull().defaultNow(),
    raisedBy: uuid()
      .notNull()
      .references(() => users.id, restrict),
    decidedAt: timestamptz(),
    decidedBy: uuid().references(() => users.id, restrict),
    settledAt: timestamptz(),
    settledBy: uuid().references(() => users.id, restrict),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("supplier_claims_supplier_status_idx").on(t.supplierId, t.status),
    index("supplier_claims_branch_idx").on(t.branchId, t.raisedAt),
    index("supplier_claims_ref_idx").on(t.refType, t.refId),
    index("supplier_claims_raised_by_idx").on(t.raisedBy),
    index("supplier_claims_decided_by_idx").on(t.decidedBy),
    index("supplier_claims_settled_by_idx").on(t.settledBy),
    check(
      "supplier_claims_amounts_ck",
      sql`${t.amountPaisa} > 0 and (${t.acceptedPaisa} is null or ${t.acceptedPaisa} between 0 and ${t.amountPaisa})`,
    ),
  ],
);

/** SRM-04/05: a debit note to a supplier (claim, rebate, price difference). Posted, immutable. */
export const debitNotes = pgTable(
  "debit_notes",
  {
    id: id(),
    number: text().notNull().unique("debit_notes_number_uq"),
    supplierId: uuid()
      .notNull()
      .references(() => suppliers.id, restrict),
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    reason: text().notNull(),
    amountPaisa: paisaColumn().notNull(),
    claimId: uuid().references(() => supplierClaims.id, restrict),
    rebateAccrualId: uuid().references(() => rebateAccruals.id, restrict),
    businessDate: date({ mode: "string" }).notNull(),
    journalEntryId: uuid().references(() => journalEntries.id, restrict),
    createdAt: createdAt(),
    createdBy: uuid()
      .notNull()
      .references(() => users.id, restrict),
  },
  (t) => [
    index("debit_notes_supplier_idx").on(t.supplierId, t.businessDate),
    index("debit_notes_branch_id_idx").on(t.branchId),
    index("debit_notes_claim_id_idx").on(t.claimId),
    index("debit_notes_rebate_accrual_id_idx").on(t.rebateAccrualId),
    index("debit_notes_journal_entry_id_idx").on(t.journalEntryId),
    index("debit_notes_created_by_idx").on(t.createdBy),
    check("debit_notes_amount_ck", sql`${t.amountPaisa} > 0`),
  ],
);

/** SRM-07: what the supplier says is on its way, entered in the portal. */
export const asns = pgTable(
  "asns",
  {
    id: id(),
    number: text().notNull().unique("asns_number_uq"),
    supplierId: uuid()
      .notNull()
      .references(() => suppliers.id, restrict),
    purchaseOrderId: uuid()
      .notNull()
      .references(() => purchaseOrders.id, restrict),
    expectedAt: timestamptz(),
    vehicleNo: text(),
    note: text(),
    status: asnStatus().notNull().default("submitted"),
    goodsReceiptId: uuid().references(() => goodsReceipts.id, restrict),
    submittedAt: timestamptz().notNull().defaultNow(),
    submittedBy: uuid().references(() => users.id, restrict),
  },
  (t) => [
    index("asns_supplier_idx").on(t.supplierId, t.status),
    index("asns_purchase_order_id_idx").on(t.purchaseOrderId),
    index("asns_goods_receipt_id_idx").on(t.goodsReceiptId),
    index("asns_submitted_by_idx").on(t.submittedBy),
  ],
);

export const asnItems = pgTable(
  "asn_items",
  {
    id: id(),
    asnId: uuid()
      .notNull()
      .references(() => asns.id, restrict),
    lineNo: smallint().notNull(),
    /** The order line it ships against (task 6.8). */
    purchaseOrderItemId: uuid().references(() => purchaseOrderItems.id, restrict),
    variantId: uuid()
      .notNull()
      .references(() => variants.id, restrict),
    qtyMilli: milliColumn().notNull(),
    batchNo: text(),
    expiryDate: date({ mode: "string" }),
  },
  (t) => [
    unique("asn_items_line_uq").on(t.asnId, t.lineNo),
    index("asn_items_purchase_order_item_id_idx").on(t.purchaseOrderItemId),
    index("asn_items_variant_id_idx").on(t.variantId),
    check("asn_items_qty_ck", sql`${t.qtyMilli} > 0`),
  ],
);

/** SRM-11: a supplier's prices from a date, approved before they become the cost to expect. */
export const supplierPriceLists = pgTable(
  "supplier_price_lists",
  {
    id: id(),
    supplierId: uuid()
      .notNull()
      .references(() => suppliers.id, restrict),
    effectiveFrom: date({ mode: "string" }).notNull(),
    status: supplierPriceListStatus().notNull().default("draft"),
    note: text(),
    fileId: uuid().references(() => files.id, restrict),
    /** SUP-17: sent by the supplier from the portal (a cost-change proposal). */
    proposedBySupplier: boolean().notNull().default(false),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    createdBy: uuid().references(() => users.id, restrict),
    decidedAt: timestamptz(),
    decidedBy: uuid().references(() => users.id, restrict),
    decisionNote: text(),
  },
  (t) => [
    index("supplier_price_lists_supplier_idx").on(t.supplierId, t.effectiveFrom),
    index("supplier_price_lists_file_id_idx").on(t.fileId),
    index("supplier_price_lists_created_by_idx").on(t.createdBy),
    index("supplier_price_lists_decided_by_idx").on(t.decidedBy),
  ],
);

export const supplierPriceListItems = pgTable(
  "supplier_price_list_items",
  {
    id: id(),
    priceListId: uuid()
      .notNull()
      .references(() => supplierPriceLists.id, restrict),
    variantId: uuid()
      .notNull()
      .references(() => variants.id, restrict),
    costPaisa: paisaColumn().notNull(),
    /** The cost before this list, to show the change for approval. */
    previousCostPaisa: paisaColumn(),
  },
  (t) => [
    unique("supplier_price_list_items_uq").on(t.priceListId, t.variantId),
    index("supplier_price_list_items_variant_id_idx").on(t.variantId),
    check("supplier_price_list_items_cost_ck", sql`${t.costPaisa} >= 0`),
  ],
);

/** SRM-10: contracts and certificates with their expiry. */
export const supplierDocuments = pgTable(
  "supplier_documents",
  {
    id: id(),
    supplierId: uuid()
      .notNull()
      .references(() => suppliers.id, restrict),
    type: supplierDocumentType().notNull(),
    title: text().notNull(),
    fileId: uuid()
      .notNull()
      .references(() => files.id, restrict),
    issuedOn: date({ mode: "string" }),
    expiresOn: date({ mode: "string" }),
    uploadedAt: timestamptz().notNull().defaultNow(),
    uploadedBy: uuid().references(() => users.id, restrict),
    isActive: boolean().notNull().default(true),
  },
  (t) => [
    index("supplier_documents_supplier_idx").on(t.supplierId, t.type),
    index("supplier_documents_expires_idx").on(t.expiresOn),
    index("supplier_documents_file_id_idx").on(t.fileId),
    index("supplier_documents_uploaded_by_idx").on(t.uploadedBy),
  ],
);

/** SRM-09: what was sold of a consignment supplier's goods in a period, and is owed to them. */
export const consignmentSettlements = pgTable(
  "consignment_settlements",
  {
    id: id(),
    number: text().notNull().unique("consignment_settlements_number_uq"),
    supplierId: uuid()
      .notNull()
      .references(() => suppliers.id, restrict),
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    periodFrom: date({ mode: "string" }).notNull(),
    periodTo: date({ mode: "string" }).notNull(),
    amountPaisa: paisaColumn().notNull(),
    note: text(),
    /** D-159 (Q-SRM2): losses the supplier bears (not billed). */
    supplierBornePaisa: paisaColumn().notNull().default(0),
    /** The supplier's Mushak-6.3 for the settlement, if any. */
    mushakNo: text(),
    mushakDate: date({ mode: "string" }),
    mushakBin: text(),
    vatPaisa: paisaColumn().notNull().default(0),
    vatClaimable: boolean().notNull().default(false),
    journalEntryId: uuid().references(() => journalEntries.id, restrict),
    createdAt: createdAt(),
    createdBy: uuid()
      .notNull()
      .references(() => users.id, restrict),
  },
  (t) => [
    unique("consignment_settlements_period_uq").on(
      t.supplierId,
      t.branchId,
      t.periodFrom,
      t.periodTo,
    ),
    index("consignment_settlements_branch_id_idx").on(t.branchId),
    index("consignment_settlements_journal_entry_id_idx").on(t.journalEntryId),
    index("consignment_settlements_created_by_idx").on(t.createdBy),
    check(
      "consignment_settlements_ck",
      sql`${t.amountPaisa} >= 0 and ${t.periodTo} >= ${t.periodFrom}`,
    ),
  ],
);

export const consignmentSettlementItems = pgTable(
  "consignment_settlement_items",
  {
    id: id(),
    settlementId: uuid()
      .notNull()
      .references(() => consignmentSettlements.id, restrict),
    variantId: uuid()
      .notNull()
      .references(() => variants.id, restrict),
    soldMilli: milliColumn().notNull(),
    costPaisa: paisaColumn().notNull(),
    amountPaisa: paisaColumn().notNull(),
    /** D-159 (Q-SRM2): units lost, net, and the part of their value the supplier bears. */
    lostMilli: milliColumn().notNull().default(0),
    supplierBornePaisa: paisaColumn().notNull().default(0),
  },
  (t) => [
    unique("consignment_settlement_items_uq").on(t.settlementId, t.variantId),
    index("consignment_settlement_items_variant_id_idx").on(t.variantId),
    check(
      "consignment_settlement_items_ck",
      sql`${t.soldMilli} >= 0 and ${t.costPaisa} >= 0 and ${t.amountPaisa} >= 0`,
    ),
  ],
);

/**
 * SRM-09 (D-137): the stock movements a settlement paid for. A movement is settled at most once,
 * so movements dated into an already-settled period (late offline sales) go into the next one.
 * Append-only.
 */
export const consignmentSettlementMovements = pgTable(
  "consignment_settlement_movements",
  {
    id: id(),
    settlementId: uuid()
      .notNull()
      .references(() => consignmentSettlements.id, restrict),
    movementId: uuid().notNull(),
    movementCreatedAt: timestamptz().notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    unique("consignment_settlement_movements_movement_uq").on(t.movementId),
    index("consignment_settlement_movements_settlement_idx").on(t.settlementId),
  ],
);

export const dockAppointmentStatus = pgEnum("dock_appointment_status", DOCK_APPOINTMENT_STATUSES);
export const productProposalStatus = pgEnum("product_proposal_status", PRODUCT_PROPOSAL_STATUSES);

/**
 * SUP-16 (D-152): a supplier's delivery slot at a branch's receiving dock. Times are Bangladesh
 * clock times on `date`; `starts_at` is the instant, for ordering and "is it past". Capacity
 * (`purchasing.dock`) is checked under an advisory lock per branch and day.
 */
export const dockAppointments = pgTable(
  "dock_appointments",
  {
    id: id(),
    number: text().notNull().unique("dock_appointments_number_uq"),
    supplierId: uuid()
      .notNull()
      .references(() => suppliers.id, restrict),
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    date: date({ mode: "string" }).notNull(),
    startTime: text().notNull(),
    endTime: text().notNull(),
    startsAt: timestamptz().notNull(),
    status: dockAppointmentStatus().notNull().default("booked"),
    asnId: uuid().references(() => asns.id, restrict),
    purchaseOrderId: uuid().references(() => purchaseOrders.id, restrict),
    vehicleNo: text(),
    driverName: text(),
    driverPhone: text(),
    note: text(),
    cancelReason: text(),
    statusChangedAt: timestamptz(),
    statusChangedBy: uuid().references(() => users.id, restrict),
    createdAt: createdAt(),
    createdBy: uuid()
      .notNull()
      .references(() => users.id, restrict),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("dock_appointments_branch_date_idx").on(t.branchId, t.date),
    index("dock_appointments_supplier_idx").on(t.supplierId, t.startsAt),
    index("dock_appointments_asn_id_idx").on(t.asnId),
    index("dock_appointments_purchase_order_id_idx").on(t.purchaseOrderId),
    index("dock_appointments_status_changed_by_idx").on(t.statusChangedBy),
    index("dock_appointments_created_by_idx").on(t.createdBy),
    check(
      "dock_appointments_time_ck",
      sql`${t.startTime} ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$' and ${t.endTime} > ${t.startTime}`,
    ),
  ],
);

/**
 * SUP-13 (D-152): a supplier's proposal of a new product. Staff create (or choose) the catalog
 * item and approve the proposal against it; the supplier is then linked to the item.
 */
export const productProposals = pgTable(
  "product_proposals",
  {
    id: id(),
    number: text().notNull().unique("product_proposals_number_uq"),
    supplierId: uuid()
      .notNull()
      .references(() => suppliers.id, restrict),
    name: text().notNull(),
    brand: text(),
    barcode: text(),
    supplierSku: text(),
    packDescription: text().notNull(),
    shelfLifeDays: integer(),
    proposedCostPaisa: paisaColumn().notNull(),
    proposedMrpPaisa: paisaColumn(),
    categoryHint: text(),
    description: text(),
    imageFileIds: jsonb().$type<string[]>().notNull().default([]),
    status: productProposalStatus().notNull().default("submitted"),
    variantId: uuid().references(() => variants.id, restrict),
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
    index("product_proposals_supplier_idx").on(t.supplierId, t.status),
    index("product_proposals_variant_id_idx").on(t.variantId),
    index("product_proposals_decided_by_idx").on(t.decidedBy),
    index("product_proposals_created_by_idx").on(t.createdBy),
    uniqueIndex("product_proposals_open_barcode_uq")
      .on(t.supplierId, t.barcode)
      .where(sql`${t.status} = 'submitted' and ${t.barcode} is not null`),
    check(
      "product_proposals_ck",
      sql`${t.proposedCostPaisa} > 0 and (${t.status} = 'approved') = (${t.variantId} is not null)`,
    ),
  ],
);

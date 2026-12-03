import {
  ADJUSTMENT_REASONS,
  STOCK_OWNERSHIPS,
  ADJUSTMENT_STATUSES,
  DESTRUCTION_METHODS,
  DESTRUCTION_REASONS,
  DESTRUCTION_STATUSES,
  IMPORT_FORMATS,
  IMPORT_STATUSES,
  IMPORT_TYPES,
  LOCATION_TYPES,
  STOCK_COUNT_STATUSES,
  STOCK_COUNT_TYPES,
  STOCK_MOVEMENT_TYPES,
  TRANSFER_STATUSES,
  UNCOUNTED_POLICIES,
} from "@supershop/shared";
import { sql } from "drizzle-orm";
import {
  type AnyPgColumn,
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
import { units, variants } from "./catalog";
import {
  createdAt,
  id,
  milliColumn,
  paisaColumn,
  restrict,
  syncVersion,
  timestamptz,
  updatedAt,
} from "./columns";
import { files } from "./files";
import { branches, legalEntities } from "./org";
import { users } from "./users";

export const locationType = pgEnum("location_type", LOCATION_TYPES);
export const stockMovementType = pgEnum("stock_movement_type", STOCK_MOVEMENT_TYPES);
export const transferStatus = pgEnum("transfer_status", TRANSFER_STATUSES);
export const adjustmentReason = pgEnum("adjustment_reason", ADJUSTMENT_REASONS);
export const adjustmentStatus = pgEnum("adjustment_status", ADJUSTMENT_STATUSES);
export const stockCountType = pgEnum("stock_count_type", STOCK_COUNT_TYPES);
export const stockCountStatus = pgEnum("stock_count_status", STOCK_COUNT_STATUSES);
export const uncountedPolicy = pgEnum("uncounted_policy", UNCOUNTED_POLICIES);
export const repackDirection = pgEnum("repack_direction", ["in", "out"]);
export const importType = pgEnum("import_type", IMPORT_TYPES);
export const destructionStatus = pgEnum("destruction_status", DESTRUCTION_STATUSES);
export const destructionReason = pgEnum("destruction_reason", DESTRUCTION_REASONS);
export const destructionMethod = pgEnum("destruction_method", DESTRUCTION_METHODS);
export const importStatus = pgEnum("import_status", IMPORT_STATUSES);
export const importFormat = pgEnum("import_format", IMPORT_FORMATS);

/** Places inside a branch (INV-02). One default sellable location per branch takes sales and receipts. */
export const locations = pgTable(
  "locations",
  {
    id: id(),
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    code: text().notNull(),
    name: text().notNull(),
    type: locationType().notNull(),
    isSellable: boolean().notNull(),
    isDefault: boolean().notNull().default(false),
    isActive: boolean().notNull().default(true),
    syncVersion: syncVersion(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    createdBy: uuid().references(() => users.id, restrict),
    updatedBy: uuid().references(() => users.id, restrict),
  },
  (t) => [
    unique("locations_branch_code_uq").on(t.branchId, t.code),
    uniqueIndex("locations_branch_default_uq")
      .on(t.branchId)
      .where(sql`${t.isDefault}`),
    index("locations_created_by_idx").on(t.createdBy),
    index("locations_updated_by_idx").on(t.updatedBy),
    check("locations_code_ck", sql`${t.code} ~ '^[A-Z0-9][A-Z0-9-]{0,11}$'`),
    check("locations_damaged_ck", sql`not (${t.type} = 'damaged' and ${t.isSellable})`),
    check("locations_default_ck", sql`not ${t.isDefault} or (${t.isSellable} and ${t.isActive})`),
  ],
);

/** One row per received batch of an expiry- or batch-tracked SKU (INV-03, CAT-18). */
/** SRM-09 */
export const stockOwnership = pgEnum("stock_ownership", STOCK_OWNERSHIPS);

export const stockBatches = pgTable(
  "stock_batches",
  {
    id: id(),
    variantId: uuid()
      .notNull()
      .references(() => variants.id, restrict),
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    batchNo: text(),
    expiryDate: date({ mode: "string" }),
    manufactureDate: date({ mode: "string" }),
    costPaisa: paisaColumn().notNull(),
    mrpPaisa: paisaColumn(),
    receivedAt: timestamptz().notNull(),
    /** The document that brought the batch in (`goods_receipt`, `opening`, `transfer`, `repack` …). */
    sourceType: text().notNull(),
    sourceId: uuid().notNull(),
    /** SRM-09: a consignment supplier's goods until sold. */
    ownership: stockOwnership().notNull().default("own"),
    consignmentSupplierId: uuid(),
    createdAt: createdAt(),
    createdBy: uuid().references(() => users.id, restrict),
  },
  (t) => [
    index("stock_batches_consignment_supplier_idx").on(t.consignmentSupplierId),
    check(
      "stock_batches_ownership_ck",
      sql`(${t.ownership} = 'consignment') = (${t.consignmentSupplierId} is not null)`,
    ),
    index("stock_batches_variant_branch_idx").on(t.variantId, t.branchId, t.expiryDate),
    index("stock_batches_branch_expiry_idx").on(t.branchId, t.expiryDate),
    index("stock_batches_source_idx").on(t.sourceType, t.sourceId),
    index("stock_batches_created_by_idx").on(t.createdBy),
    check("stock_batches_cost_ck", sql`${t.costPaisa} >= 0`),
    check("stock_batches_mrp_ck", sql`${t.mrpPaisa} > 0`),
    check(
      "stock_batches_dates_ck",
      sql`${t.manufactureDate} is null or ${t.expiryDate} is null or ${t.manufactureDate} <= ${t.expiryDate}`,
    ),
  ],
);

/**
 * Cached stock per SKU, location and batch; always equals the sum of its `stock_movements`
 * (docs/03-database.md §3.1). Written only by the stock ledger service.
 */
export const stockLevels = pgTable(
  "stock_levels",
  {
    id: id(),
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    variantId: uuid()
      .notNull()
      .references(() => variants.id, restrict),
    locationId: uuid()
      .notNull()
      .references(() => locations.id, restrict),
    batchId: uuid().references(() => stockBatches.id, restrict),
    qtyMilli: milliColumn().notNull().default(0),
    syncVersion: syncVersion(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique("stock_levels_variant_location_batch_uq")
      .on(t.variantId, t.locationId, t.batchId)
      .nullsNotDistinct(),
    index("stock_levels_branch_variant_idx").on(t.branchId, t.variantId),
    index("stock_levels_location_id_idx").on(t.locationId),
    index("stock_levels_batch_id_idx").on(t.batchId),
  ],
);

/**
 * Weighted-average cost and total stock of a SKU in a branch (docs/07 §7.2). The stock ledger
 * locks this row before any stock change of the SKU in the branch, so receipts and sales
 * serialise and the average is exact. `on_hand_milli` = sum of the branch's `stock_levels`.
 */
export const variantCosts = pgTable(
  "variant_costs",
  {
    id: id(),
    variantId: uuid()
      .notNull()
      .references(() => variants.id, restrict),
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    avgCostPaisa: paisaColumn().notNull().default(0),
    lastCostPaisa: paisaColumn(),
    onHandMilli: milliColumn().notNull().default(0),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique("variant_costs_variant_branch_uq").on(t.variantId, t.branchId),
    index("variant_costs_branch_id_idx").on(t.branchId),
    check("variant_costs_cost_ck", sql`${t.avgCostPaisa} >= 0 and ${t.lastCostPaisa} >= 0`),
  ],
);

/**
 * The stock ledger (INV-01): append-only, range-partitioned by month on `created_at`
 * (`PARTITION BY RANGE` is added by hand in the migration). `qty_milli` is signed;
 * `balance_after_milli` is the SKU's branch stock after the row.
 */
export const stockMovements = pgTable(
  "stock_movements",
  {
    id: uuid().notNull(),
    createdAt: timestamptz().notNull().defaultNow(),
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    locationId: uuid()
      .notNull()
      .references(() => locations.id, restrict),
    variantId: uuid()
      .notNull()
      .references(() => variants.id, restrict),
    batchId: uuid().references(() => stockBatches.id, restrict),
    type: stockMovementType().notNull(),
    qtyMilli: milliColumn().notNull(),
    unitCostPaisa: paisaColumn().notNull(),
    balanceAfterMilli: milliColumn().notNull(),
    wentNegative: boolean().notNull().default(false),
    refType: text().notNull(),
    refId: uuid().notNull(),
    businessDate: date({ mode: "string" }).notNull(),
    note: text(),
    createdBy: uuid().references(() => users.id, restrict),
  },
  (t) => [
    primaryKey({ columns: [t.id, t.createdAt] }),
    index("stock_movements_variant_branch_idx").on(t.variantId, t.branchId, t.createdAt),
    index("stock_movements_branch_date_idx").on(t.branchId, t.businessDate),
    index("stock_movements_ref_idx").on(t.refType, t.refId),
    index("stock_movements_location_id_idx").on(t.locationId),
    index("stock_movements_batch_id_idx").on(t.batchId),
    index("stock_movements_created_by_idx").on(t.createdBy),
    check("stock_movements_qty_ck", sql`${t.qtyMilli} <> 0`),
    check("stock_movements_cost_ck", sql`${t.unitCostPaisa} >= 0`),
  ],
);

/** A move between two locations of one branch (INV-02); posted at once, never edited. */
export const stockRelocations = pgTable(
  "stock_relocations",
  {
    id: id(),
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    fromLocationId: uuid()
      .notNull()
      .references(() => locations.id, restrict),
    toLocationId: uuid()
      .notNull()
      .references(() => locations.id, restrict),
    reason: text().notNull(),
    businessDate: date({ mode: "string" }).notNull(),
    createdAt: createdAt(),
    createdBy: uuid().references(() => users.id, restrict),
  },
  (t) => [
    index("stock_relocations_branch_idx").on(t.branchId, t.createdAt),
    index("stock_relocations_from_location_id_idx").on(t.fromLocationId),
    index("stock_relocations_to_location_id_idx").on(t.toLocationId),
    index("stock_relocations_created_by_idx").on(t.createdBy),
    check("stock_relocations_locations_ck", sql`${t.fromLocationId} <> ${t.toLocationId}`),
  ],
);

export const stockRelocationItems = pgTable(
  "stock_relocation_items",
  {
    id: id(),
    relocationId: uuid()
      .notNull()
      .references(() => stockRelocations.id, restrict),
    lineNo: integer().notNull(),
    variantId: uuid()
      .notNull()
      .references(() => variants.id, restrict),
    batchId: uuid().references(() => stockBatches.id, restrict),
    qtyMilli: milliColumn().notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    unique("stock_relocation_items_line_uq").on(t.relocationId, t.lineNo),
    index("stock_relocation_items_variant_id_idx").on(t.variantId),
    index("stock_relocation_items_batch_id_idx").on(t.batchId),
    check("stock_relocation_items_qty_ck", sql`${t.qtyMilli} > 0`),
  ],
);

/** Stock adjustments with reason and approval (INV-05). Numbered when submitted (D-042). */
export const adjustments = pgTable(
  "adjustments",
  {
    id: id(),
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    number: text().unique("adjustments_number_uq"),
    reason: adjustmentReason().notNull(),
    status: adjustmentStatus().notNull().default("draft"),
    businessDate: date({ mode: "string" }).notNull(),
    notes: text(),
    attachmentFileId: uuid().references(() => files.id, restrict),
    /** Absolute value at average cost, fixed at submission. */
    valuePaisa: paisaColumn().notNull().default(0),
    requiresApproval: boolean().notNull().default(false),
    /** The document that raised it (a transfer received short). */
    refType: text(),
    refId: uuid(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    createdBy: uuid().references(() => users.id, restrict),
    submittedBy: uuid().references(() => users.id, restrict),
    submittedAt: timestamptz(),
    approvedBy: uuid().references(() => users.id, restrict),
    approvedAt: timestamptz(),
    approvalNote: text(),
    rejectedBy: uuid().references(() => users.id, restrict),
    rejectedAt: timestamptz(),
    rejectReason: text(),
    postedAt: timestamptz(),
  },
  (t) => [
    index("adjustments_branch_idx").on(t.branchId, t.createdAt),
    index("adjustments_status_idx").on(t.status),
    index("adjustments_ref_idx").on(t.refType, t.refId),
    index("adjustments_attachment_file_id_idx").on(t.attachmentFileId),
    index("adjustments_created_by_idx").on(t.createdBy),
    index("adjustments_submitted_by_idx").on(t.submittedBy),
    index("adjustments_approved_by_idx").on(t.approvedBy),
    index("adjustments_rejected_by_idx").on(t.rejectedBy),
    check("adjustments_value_ck", sql`${t.valuePaisa} >= 0`),
    check("adjustments_number_ck", sql`${t.status} = 'draft' or ${t.number} is not null`),
    check("adjustments_posted_ck", sql`(${t.status} = 'posted') = (${t.postedAt} is not null)`),
    check("adjustments_ref_ck", sql`(${t.refType} is null) = (${t.refId} is null)`),
  ],
);

export const adjustmentItems = pgTable(
  "adjustment_items",
  {
    id: id(),
    adjustmentId: uuid()
      .notNull()
      .references(() => adjustments.id, restrict),
    lineNo: integer().notNull(),
    variantId: uuid()
      .notNull()
      .references(() => variants.id, restrict),
    locationId: uuid()
      .notNull()
      .references(() => locations.id, restrict),
    batchId: uuid().references(() => stockBatches.id, restrict),
    qtyMilli: milliColumn().notNull(),
    unitCostPaisa: paisaColumn(),
    note: text(),
    /** D-159 (Q-SER1): the serials of a serial-tracked line, one per piece. */
    serialNos: jsonb().$type<string[]>().notNull().default([]),
    createdAt: createdAt(),
  },
  (t) => [
    unique("adjustment_items_line_uq").on(t.adjustmentId, t.lineNo),
    index("adjustment_items_variant_id_idx").on(t.variantId),
    index("adjustment_items_location_id_idx").on(t.locationId),
    index("adjustment_items_batch_id_idx").on(t.batchId),
    check("adjustment_items_qty_ck", sql`${t.qtyMilli} <> 0`),
    check("adjustment_items_cost_ck", sql`${t.unitCostPaisa} >= 0`),
  ],
);

/**
 * Destruction register (INV-12): goods destroyed (expired, unsafe, recalled), with method,
 * witnesses and evidence; posted (stock out) when someone other than the recorder approves.
 */
export const destructions = pgTable(
  "destructions",
  {
    id: id(),
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    number: text().unique("destructions_number_uq"),
    status: destructionStatus().notNull().default("draft"),
    reason: destructionReason().notNull(),
    method: destructionMethod().notNull(),
    methodNote: text(),
    destroyedOn: date({ mode: "string" }).notNull(),
    witnesses: jsonb().$type<string[]>().notNull(),
    authorityRef: text(),
    locationId: uuid()
      .notNull()
      .references(() => locations.id, restrict),
    attachmentFileId: uuid().references(() => files.id, restrict),
    notes: text(),
    /** The business date the stock left: the approval's. */
    businessDate: date({ mode: "string" }),
    valuePaisa: paisaColumn(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    createdBy: uuid().references(() => users.id, restrict),
    approvedBy: uuid().references(() => users.id, restrict),
    approvedAt: timestamptz(),
    approvalNote: text(),
    rejectedBy: uuid().references(() => users.id, restrict),
    rejectedAt: timestamptz(),
    rejectReason: text(),
  },
  (t) => [
    index("destructions_branch_idx").on(t.branchId, t.createdAt),
    index("destructions_destroyed_on_idx").on(t.branchId, t.destroyedOn),
    index("destructions_location_id_idx").on(t.locationId),
    index("destructions_attachment_file_id_idx").on(t.attachmentFileId),
    index("destructions_created_by_idx").on(t.createdBy),
    index("destructions_approved_by_idx").on(t.approvedBy),
    index("destructions_rejected_by_idx").on(t.rejectedBy),
    check(
      "destructions_posted_ck",
      sql`(${t.status} = 'posted') = (${t.number} is not null and ${t.approvedAt} is not null and ${t.businessDate} is not null and ${t.valuePaisa} is not null)`,
    ),
    check("destructions_value_ck", sql`${t.valuePaisa} >= 0`),
  ],
);

export const destructionItems = pgTable(
  "destruction_items",
  {
    id: id(),
    destructionId: uuid()
      .notNull()
      .references(() => destructions.id, restrict),
    lineNo: integer().notNull(),
    variantId: uuid()
      .notNull()
      .references(() => variants.id, restrict),
    batchId: uuid().references(() => stockBatches.id, restrict),
    qtyMilli: milliColumn().notNull(),
    unitCostPaisa: paisaColumn(),
    valuePaisa: paisaColumn(),
    note: text(),
    /** D-159 (Q-SER1): the serials of a serial-tracked line, one per piece. */
    serialNos: jsonb().$type<string[]>().notNull().default([]),
    createdAt: createdAt(),
  },
  (t) => [
    unique("destruction_items_line_uq").on(t.destructionId, t.lineNo),
    index("destruction_items_variant_id_idx").on(t.variantId),
    index("destruction_items_batch_id_idx").on(t.batchId),
    check("destruction_items_qty_ck", sql`${t.qtyMilli} > 0`),
    check("destruction_items_cost_ck", sql`${t.unitCostPaisa} >= 0 and ${t.valuePaisa} >= 0`),
  ],
);

/** Branch-to-branch transfer (INV-04): requested → dispatched (in transit) → received. */
export const transfers = pgTable(
  "transfers",
  {
    id: id(),
    number: text().notNull().unique("transfers_number_uq"),
    fromBranchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    toBranchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    status: transferStatus().notNull().default("requested"),
    notes: text(),
    fromLocationId: uuid().references(() => locations.id, restrict),
    toLocationId: uuid().references(() => locations.id, restrict),
    dispatchDate: date({ mode: "string" }),
    receiveDate: date({ mode: "string" }),
    receiveNote: text(),
    /** VAT-10: Mushak-6.5 challan, numbered at dispatch. */
    challanNo: text().unique("transfers_challan_no_uq"),
    vehicleNo: text(),
    carrierName: text(),
    shortageAdjustmentId: uuid().references((): AnyPgColumn => adjustments.id, restrict),
    /**
     * D-159 (Q-ORG13): the branches belong to different legal entities, so the transfer is a sale
     * from the seller entity to the buyer entity, with the seller's Mushak-6.3 issued at dispatch.
     */
    sellerEntityId: uuid().references(() => legalEntities.id, restrict),
    buyerEntityId: uuid().references(() => legalEntities.id, restrict),
    invoiceNo: text().unique("transfers_invoice_no_uq"),
    taxablePaisa: paisaColumn(),
    vatPaisa: paisaColumn(),
    totalPaisa: paisaColumn(),
    /** The buyer claims the VAT as input VAT. */
    vatClaimable: boolean(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    requestedBy: uuid().references(() => users.id, restrict),
    dispatchedBy: uuid().references(() => users.id, restrict),
    dispatchedAt: timestamptz(),
    receivedBy: uuid().references(() => users.id, restrict),
    receivedAt: timestamptz(),
    cancelledBy: uuid().references(() => users.id, restrict),
    cancelledAt: timestamptz(),
    cancelReason: text(),
  },
  (t) => [
    index("transfers_from_branch_idx").on(t.fromBranchId, t.createdAt),
    index("transfers_to_branch_idx").on(t.toBranchId, t.createdAt),
    index("transfers_status_idx").on(t.status),
    index("transfers_from_location_id_idx").on(t.fromLocationId),
    index("transfers_to_location_id_idx").on(t.toLocationId),
    index("transfers_shortage_adjustment_id_idx").on(t.shortageAdjustmentId),
    index("transfers_requested_by_idx").on(t.requestedBy),
    index("transfers_dispatched_by_idx").on(t.dispatchedBy),
    index("transfers_received_by_idx").on(t.receivedBy),
    index("transfers_cancelled_by_idx").on(t.cancelledBy),
    check("transfers_branches_ck", sql`${t.fromBranchId} <> ${t.toBranchId}`),
    check(
      "transfers_intercompany_ck",
      sql`(${t.sellerEntityId} is null) = (${t.buyerEntityId} is null) and (${t.sellerEntityId} is null or ${t.sellerEntityId} <> ${t.buyerEntityId})`,
    ),
    index("transfers_seller_entity_id_idx").on(t.sellerEntityId),
    index("transfers_buyer_entity_id_idx").on(t.buyerEntityId),
  ],
);

export const transferItems = pgTable(
  "transfer_items",
  {
    id: id(),
    transferId: uuid()
      .notNull()
      .references(() => transfers.id, restrict),
    lineNo: integer().notNull(),
    variantId: uuid()
      .notNull()
      .references(() => variants.id, restrict),
    /** Requested quantity. */
    qtyMilli: milliColumn().notNull(),
    dispatchedMilli: milliColumn(),
    receivedMilli: milliColumn(),
    /** The sender's average cost at dispatch. */
    unitCostPaisa: paisaColumn(),
    /** D-159 (Q-ORG13), inter-company only: price excluding VAT (set at request or dispatch). */
    unitPricePaisa: paisaColumn(),
    vatRateBp: integer(),
    netPaisa: paisaColumn(),
    vatPaisa: paisaColumn(),
    /** What the buyer's stock is worth: the net, plus the VAT when it is not claimable. */
    buyerValuePaisa: paisaColumn(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique("transfer_items_line_uq").on(t.transferId, t.lineNo),
    unique("transfer_items_variant_uq").on(t.transferId, t.variantId),
    index("transfer_items_variant_id_idx").on(t.variantId),
    check("transfer_items_qty_ck", sql`${t.qtyMilli} > 0`),
    check("transfer_items_dispatched_ck", sql`${t.dispatchedMilli} >= 0`),
    check(
      "transfer_items_received_ck",
      sql`${t.receivedMilli} >= 0 and ${t.receivedMilli} <= ${t.dispatchedMilli}`,
    ),
    check("transfer_items_cost_ck", sql`${t.unitCostPaisa} >= 0`),
  ],
);

/** Which sender batches a dispatched line took, and the batch they became at the receiver. */
export const transferItemBatches = pgTable(
  "transfer_item_batches",
  {
    id: id(),
    transferItemId: uuid()
      .notNull()
      .references(() => transferItems.id, restrict),
    batchId: uuid().references(() => stockBatches.id, restrict),
    qtyMilli: milliColumn().notNull(),
    receivedBatchId: uuid().references(() => stockBatches.id, restrict),
    createdAt: createdAt(),
  },
  (t) => [
    index("transfer_item_batches_item_idx").on(t.transferItemId),
    index("transfer_item_batches_batch_id_idx").on(t.batchId),
    index("transfer_item_batches_received_batch_id_idx").on(t.receivedBatchId),
    check("transfer_item_batches_qty_ck", sql`${t.qtyMilli} > 0`),
  ],
);

/** A count sheet for one location (INV-06). One open count per location (D-043). */
export const stockCounts = pgTable(
  "stock_counts",
  {
    id: id(),
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    number: text().notNull().unique("stock_counts_number_uq"),
    type: stockCountType().notNull(),
    status: stockCountStatus().notNull().default("open"),
    locationId: uuid()
      .notNull()
      .references(() => locations.id, restrict),
    scope: jsonb()
      .$type<{ categoryIds: string[]; variantIds: string[] }>()
      .notNull()
      .default({ categoryIds: [], variantIds: [] }),
    snapshotAt: timestamptz().notNull(),
    businessDate: date({ mode: "string" }).notNull(),
    notes: text(),
    uncountedPolicy: uncountedPolicy(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    createdBy: uuid().references(() => users.id, restrict),
    reviewedBy: uuid().references(() => users.id, restrict),
    reviewedAt: timestamptz(),
    postedBy: uuid().references(() => users.id, restrict),
    postedAt: timestamptz(),
    cancelledBy: uuid().references(() => users.id, restrict),
    cancelledAt: timestamptz(),
    cancelReason: text(),
  },
  (t) => [
    uniqueIndex("stock_counts_open_location_uq")
      .on(t.locationId)
      .where(sql`${t.status} in ('open', 'review')`),
    index("stock_counts_branch_idx").on(t.branchId, t.createdAt),
    index("stock_counts_location_id_idx").on(t.locationId),
    index("stock_counts_created_by_idx").on(t.createdBy),
    index("stock_counts_reviewed_by_idx").on(t.reviewedBy),
    index("stock_counts_posted_by_idx").on(t.postedBy),
    index("stock_counts_cancelled_by_idx").on(t.cancelledBy),
    check("stock_counts_posted_ck", sql`(${t.status} = 'posted') = (${t.postedAt} is not null)`),
  ],
);

export const stockCountItems = pgTable(
  "stock_count_items",
  {
    id: id(),
    stockCountId: uuid()
      .notNull()
      .references(() => stockCounts.id, restrict),
    variantId: uuid()
      .notNull()
      .references(() => variants.id, restrict),
    batchId: uuid().references(() => stockBatches.id, restrict),
    /** Stock at the snapshot. */
    expectedMilli: milliColumn().notNull(),
    countedMilli: milliColumn(),
    /** Average cost at the snapshot, for the variance value. */
    unitCostPaisa: paisaColumn().notNull().default(0),
    countedBy: uuid().references(() => users.id, restrict),
    countedAt: timestamptz(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique("stock_count_items_line_uq")
      .on(t.stockCountId, t.variantId, t.batchId)
      .nullsNotDistinct(),
    index("stock_count_items_variant_id_idx").on(t.variantId),
    index("stock_count_items_batch_id_idx").on(t.batchId),
    index("stock_count_items_counted_by_idx").on(t.countedBy),
    check("stock_count_items_counted_ck", sql`${t.countedMilli} >= 0`),
    check(
      "stock_count_items_counted_by_ck",
      sql`(${t.countedMilli} is null) = (${t.countedAt} is null)`,
    ),
  ],
);

/** Repacking a bulk SKU into retail SKUs (CAT-10); posted at once. */
export const repacks = pgTable(
  "repacks",
  {
    id: id(),
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    number: text().notNull().unique("repacks_number_uq"),
    businessDate: date({ mode: "string" }).notNull(),
    locationId: uuid()
      .notNull()
      .references(() => locations.id, restrict),
    /** Input not found in the outputs, in the input's milli-units. */
    wastageMilli: milliColumn().notNull().default(0),
    notes: text(),
    createdAt: createdAt(),
    createdBy: uuid().references(() => users.id, restrict),
  },
  (t) => [
    index("repacks_branch_idx").on(t.branchId, t.createdAt),
    index("repacks_location_id_idx").on(t.locationId),
    index("repacks_created_by_idx").on(t.createdBy),
    check("repacks_wastage_ck", sql`${t.wastageMilli} >= 0`),
  ],
);

export const repackItems = pgTable(
  "repack_items",
  {
    id: id(),
    repackId: uuid()
      .notNull()
      .references(() => repacks.id, restrict),
    lineNo: integer().notNull(),
    direction: repackDirection().notNull(),
    variantId: uuid()
      .notNull()
      .references(() => variants.id, restrict),
    batchId: uuid().references(() => stockBatches.id, restrict),
    qtyMilli: milliColumn().notNull(),
    /** Outputs: input used per whole output unit, in the input's milli-units. */
    contentMilli: milliColumn(),
    /**
     * Outputs: net quantity printed on each pack in a measure unit (kg, l…), for packs cut from
     * an input counted in pieces (CAT-25); otherwise the content in the input's unit is printed.
     */
    labelNetMilli: milliColumn(),
    labelNetUnitId: uuid().references(() => units.id, restrict),
    unitCostPaisa: paisaColumn().notNull(),
    valuePaisa: paisaColumn().notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    unique("repack_items_line_uq").on(t.repackId, t.lineNo),
    index("repack_items_variant_id_idx").on(t.variantId),
    index("repack_items_batch_id_idx").on(t.batchId),
    index("repack_items_label_net_unit_id_idx").on(t.labelNetUnitId),
    check(
      "repack_items_label_net_ck",
      sql`(${t.labelNetMilli} is null) = (${t.labelNetUnitId} is null) and (${t.labelNetMilli} is null or (${t.direction} = 'in' and ${t.labelNetMilli} > 0))`,
    ),
    check("repack_items_qty_ck", sql`${t.qtyMilli} > 0`),
    check("repack_items_content_ck", sql`(${t.direction} = 'out') = (${t.contentMilli} is null)`),
    check("repack_items_value_ck", sql`${t.unitCostPaisa} >= 0 and ${t.valuePaisa} >= 0`),
  ],
);

/** A validated import preview waiting to be committed (CAT-11, INV-10). */
export const importJobs = pgTable(
  "import_jobs",
  {
    id: id(),
    type: importType().notNull(),
    status: importStatus().notNull().default("preview"),
    format: importFormat().notNull(),
    fileName: text(),
    branchId: uuid().references(() => branches.id, restrict),
    rowCount: integer().notNull(),
    validCount: integer().notNull(),
    errorCount: integer().notNull(),
    errors: jsonb().$type<{ row: number; column: string | null; message: string }[]>().notNull(),
    summary: jsonb().$type<Record<string, number>>().notNull(),
    /** The parsed valid rows, kept until the preview is committed, discarded or expires. */
    payload: jsonb(),
    expiresAt: timestamptz().notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    createdBy: uuid().references(() => users.id, restrict),
    committedBy: uuid().references(() => users.id, restrict),
    committedAt: timestamptz(),
  },
  (t) => [
    index("import_jobs_created_by_idx").on(t.createdBy, t.createdAt),
    index("import_jobs_branch_id_idx").on(t.branchId),
    index("import_jobs_committed_by_idx").on(t.committedBy),
    check(
      "import_jobs_counts_ck",
      sql`${t.rowCount} >= 0 and ${t.validCount} >= 0 and ${t.errorCount} >= 0`,
    ),
    check(
      "import_jobs_committed_ck",
      sql`(${t.status} = 'committed') = (${t.committedAt} is not null)`,
    ),
  ],
);

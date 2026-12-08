/**
 * Warehouse and distribution (WMS-01…11, phase 6; task 6.2). Bins hold stock inside a location;
 * `bin_movements` is the append-only ledger of bin stock, `bin_stock` its cached balance (which
 * sums, per variant and batch, to the location's `stock_levels`).
 */
import {
  ABC_CLASSES,
  PICK_LIST_REF_TYPES,
  PICK_LIST_STATUSES,
  PUTAWAY_STATUSES,
  QUALITY_RESULTS,
  QUARANTINE_RELEASE_TO,
  REPLENISHMENT_SOURCES,
  REPLENISHMENT_STATUSES,
  SERIAL_EVENTS,
  SERIAL_STATUSES,
  SHIPMENT_STATUSES,
  VEHICLE_TYPES,
} from "@supershop/shared";
import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  date,
  foreignKey,
  index,
  integer,
  pgEnum,
  pgTable,
  smallint,
  text,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { categories, variants } from "./catalog";
import { createdAt, id, milliColumn, restrict, timestamptz, updatedAt } from "./columns";
import { locations, stockBatches, transfers } from "./inventory";
import { branches } from "./org";
import { goodsReceiptItems } from "./purchasing";
import { saleItems } from "./sales";
import { users } from "./users";

export const putawayStatus = pgEnum("putaway_status", PUTAWAY_STATUSES);
export const replenishmentStatus = pgEnum("replenishment_status", REPLENISHMENT_STATUSES);
export const replenishmentSource = pgEnum("replenishment_source", REPLENISHMENT_SOURCES);
export const pickListStatus = pgEnum("pick_list_status", PICK_LIST_STATUSES);
export const pickListRefType = pgEnum("pick_list_ref_type", PICK_LIST_REF_TYPES);
export const shipmentStatus = pgEnum("shipment_status", SHIPMENT_STATUSES);
export const vehicleType = pgEnum("vehicle_type", VEHICLE_TYPES);
export const qualityResult = pgEnum("quality_result", QUALITY_RESULTS);
export const abcClass = pgEnum("abc_class", ABC_CLASSES);
export const serialStatus = pgEnum("serial_status", SERIAL_STATUSES);
export const serialEvent = pgEnum("serial_event", SERIAL_EVENTS);
export const quarantineReleaseTo = pgEnum("quarantine_release_to", QUARANTINE_RELEASE_TO);

/** WMS-02: zone → aisle → rack → shelf → bin, inside one location of a branch. */
export const bins = pgTable(
  "bins",
  {
    id: id(),
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    locationId: uuid()
      .notNull()
      .references(() => locations.id, restrict),
    /** Printed as the bin's barcode label; unique within the branch. */
    code: text().notNull(),
    zone: text().notNull(),
    aisle: text(),
    rack: text(),
    shelf: text(),
    /** Base units × 1000 the bin holds; null = not limited. */
    capacityMilli: milliColumn(),
    isPickable: boolean().notNull().default(true),
    isActive: boolean().notNull().default(true),
    sortOrder: integer().notNull().default(0),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    createdBy: uuid().references(() => users.id, restrict),
    updatedBy: uuid().references(() => users.id, restrict),
  },
  (t) => [
    unique("bins_branch_code_uq").on(t.branchId, t.code),
    index("bins_location_idx").on(t.locationId),
    index("bins_created_by_idx").on(t.createdBy),
    index("bins_updated_by_idx").on(t.updatedBy),
    check("bins_code_ck", sql`${t.code} ~ '^[A-Z0-9][A-Z0-9-]{0,23}$'`),
    check("bins_capacity_ck", sql`${t.capacityMilli} is null or ${t.capacityMilli} > 0`),
  ],
);

/** WMS-02: every change of bin stock, signed. Append-only. */
export const binMovements = pgTable(
  "bin_movements",
  {
    id: id(),
    binId: uuid()
      .notNull()
      .references(() => bins.id, restrict),
    variantId: uuid()
      .notNull()
      .references(() => variants.id, restrict),
    batchId: uuid().references(() => stockBatches.id, restrict),
    qtyMilli: milliColumn().notNull(),
    refType: text().notNull(),
    refId: uuid().notNull(),
    at: timestamptz().notNull().defaultNow(),
    createdBy: uuid().references(() => users.id, restrict),
  },
  (t) => [
    index("bin_movements_bin_variant_idx").on(t.binId, t.variantId),
    index("bin_movements_ref_idx").on(t.refType, t.refId),
    index("bin_movements_variant_id_idx").on(t.variantId),
    index("bin_movements_batch_id_idx").on(t.batchId),
    index("bin_movements_created_by_idx").on(t.createdBy),
    check("bin_movements_qty_ck", sql`${t.qtyMilli} <> 0`),
  ],
);

/** Cached balance of `bin_movements` per bin, variant and batch. */
export const binStock = pgTable(
  "bin_stock",
  {
    id: id(),
    binId: uuid()
      .notNull()
      .references(() => bins.id, restrict),
    variantId: uuid()
      .notNull()
      .references(() => variants.id, restrict),
    batchId: uuid().references(() => stockBatches.id, restrict),
    qtyMilli: milliColumn().notNull().default(0),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex("bin_stock_uq").on(
      t.binId,
      t.variantId,
      sql`coalesce(${t.batchId}, '00000000-0000-0000-0000-000000000000'::uuid)`,
    ),
    index("bin_stock_variant_idx").on(t.variantId),
    index("bin_stock_batch_id_idx").on(t.batchId),
    check("bin_stock_qty_ck", sql`${t.qtyMilli} >= 0`),
  ],
);

/** WMS-03: directed put-away of received goods. */
export const putawayTasks = pgTable(
  "putaway_tasks",
  {
    id: id(),
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    goodsReceiptItemId: uuid().references(() => goodsReceiptItems.id, restrict),
    /** Cross-dock and returns put away without a receipt line. */
    refType: text(),
    refId: uuid(),
    /** The location the goods wait in, unbinned, until put away (task 6.3). */
    locationId: uuid()
      .notNull()
      .references(() => locations.id, restrict),
    variantId: uuid()
      .notNull()
      .references(() => variants.id, restrict),
    batchId: uuid().references(() => stockBatches.id, restrict),
    qtyMilli: milliColumn().notNull(),
    suggestedBinId: uuid().references(() => bins.id, restrict),
    doneBinId: uuid().references(() => bins.id, restrict),
    status: putawayStatus().notNull().default("open"),
    doneAt: timestamptz(),
    doneBy: uuid().references(() => users.id, restrict),
    createdAt: createdAt(),
    createdBy: uuid().references(() => users.id, restrict),
  },
  (t) => [
    index("putaway_tasks_branch_status_idx").on(t.branchId, t.status),
    index("putaway_tasks_goods_receipt_item_id_idx").on(t.goodsReceiptItemId),
    index("putaway_tasks_location_id_idx").on(t.locationId),
    index("putaway_tasks_variant_id_idx").on(t.variantId),
    index("putaway_tasks_batch_id_idx").on(t.batchId),
    index("putaway_tasks_suggested_bin_id_idx").on(t.suggestedBinId),
    index("putaway_tasks_done_bin_id_idx").on(t.doneBinId),
    index("putaway_tasks_done_by_idx").on(t.doneBy),
    index("putaway_tasks_created_by_idx").on(t.createdBy),
    check("putaway_tasks_qty_ck", sql`${t.qtyMilli} > 0`),
    check(
      "putaway_tasks_done_ck",
      sql`(${t.status} = 'done') = (${t.doneBinId} is not null and ${t.doneAt} is not null)`,
    ),
  ],
);

/** WMS-03: the zone of a branch where a category's products are put away. */
export const putawayZoneRules = pgTable(
  "putaway_zone_rules",
  {
    id: id(),
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    categoryId: uuid()
      .notNull()
      .references(() => categories.id, restrict),
    zone: text().notNull(),
    createdAt: createdAt(),
    createdBy: uuid().references(() => users.id, restrict),
  },
  (t) => [
    unique("putaway_zone_rules_uq").on(t.branchId, t.categoryId),
    index("putaway_zone_rules_category_id_idx").on(t.categoryId),
    index("putaway_zone_rules_created_by_idx").on(t.createdBy),
    check("putaway_zone_rules_zone_ck", sql`${t.zone} ~ '^[A-Z0-9]{1,6}$'`),
  ],
);

/** WMS-04: a branch asks the warehouse for stock; the warehouse approves and allocates. */
export const replenishmentRequests = pgTable(
  "replenishment_requests",
  {
    id: id(),
    number: text().unique("replenishment_requests_number_uq"),
    fromBranchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    toBranchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    status: replenishmentStatus().notNull().default("draft"),
    source: replenishmentSource().notNull(),
    transferId: uuid().references(() => transfers.id, restrict),
    note: text(),
    requestedAt: timestamptz(),
    requestedBy: uuid().references(() => users.id, restrict),
    approvedAt: timestamptz(),
    approvedBy: uuid().references(() => users.id, restrict),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("replenishment_requests_to_status_idx").on(t.toBranchId, t.status),
    index("replenishment_requests_from_status_idx").on(t.fromBranchId, t.status),
    index("replenishment_requests_transfer_id_idx").on(t.transferId),
    index("replenishment_requests_requested_by_idx").on(t.requestedBy),
    index("replenishment_requests_approved_by_idx").on(t.approvedBy),
    check("replenishment_requests_branches_ck", sql`${t.fromBranchId} <> ${t.toBranchId}`),
  ],
);

export const replenishmentItems = pgTable(
  "replenishment_items",
  {
    id: id(),
    requestId: uuid()
      .notNull()
      .references(() => replenishmentRequests.id, restrict),
    variantId: uuid()
      .notNull()
      .references(() => variants.id, restrict),
    requestedMilli: milliColumn().notNull(),
    approvedMilli: milliColumn(),
    /** Why the system suggested it (min/max, velocity), for the approver. */
    reason: text(),
  },
  (t) => [
    unique("replenishment_items_variant_uq").on(t.requestId, t.variantId),
    index("replenishment_items_variant_id_idx").on(t.variantId),
    check(
      "replenishment_items_qty_ck",
      sql`${t.requestedMilli} > 0 and (${t.approvedMilli} is null or ${t.approvedMilli} >= 0)`,
    ),
  ],
);

/** WMS-05: a pick list (one wave may hold many). */
export const pickLists = pgTable(
  "pick_lists",
  {
    id: id(),
    number: text().notNull().unique("pick_lists_number_uq"),
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    /** Where the goods are picked from (task 6.4). */
    locationId: uuid()
      .notNull()
      .references(() => locations.id, restrict),
    waveNo: integer(),
    refType: pickListRefType().notNull(),
    refId: uuid().notNull(),
    status: pickListStatus().notNull().default("open"),
    assignedTo: uuid().references(() => users.id, restrict),
    pickedAt: timestamptz(),
    packedAt: timestamptz(),
    createdAt: createdAt(),
    createdBy: uuid().references(() => users.id, restrict),
  },
  (t) => [
    index("pick_lists_branch_status_idx").on(t.branchId, t.status),
    index("pick_lists_wave_idx").on(t.branchId, t.waveNo),
    index("pick_lists_ref_idx").on(t.refType, t.refId),
    index("pick_lists_location_id_idx").on(t.locationId),
    /** One live pick list per document (task 6.4). */
    uniqueIndex("pick_lists_live_ref_uq")
      .on(t.refType, t.refId)
      .where(sql`${t.status} <> 'cancelled'`),
    index("pick_lists_assigned_to_idx").on(t.assignedTo),
    index("pick_lists_created_by_idx").on(t.createdBy),
  ],
);

export const pickListItems = pgTable(
  "pick_list_items",
  {
    id: id(),
    pickListId: uuid()
      .notNull()
      .references(() => pickLists.id, restrict),
    lineNo: smallint().notNull(),
    variantId: uuid()
      .notNull()
      .references(() => variants.id, restrict),
    batchId: uuid().references(() => stockBatches.id, restrict),
    binId: uuid().references(() => bins.id, restrict),
    qtyMilli: milliColumn().notNull(),
    pickedMilli: milliColumn(),
    pickedBy: uuid().references(() => users.id, restrict),
    pickedAt: timestamptz(),
  },
  (t) => [
    unique("pick_list_items_line_uq").on(t.pickListId, t.lineNo),
    index("pick_list_items_variant_id_idx").on(t.variantId),
    index("pick_list_items_batch_id_idx").on(t.batchId),
    index("pick_list_items_bin_id_idx").on(t.binId),
    index("pick_list_items_picked_by_idx").on(t.pickedBy),
    check(
      "pick_list_items_qty_ck",
      sql`${t.qtyMilli} > 0 and (${t.pickedMilli} is null or ${t.pickedMilli} >= 0)`,
    ),
  ],
);

/** WMS-06 */
export const vehicles = pgTable(
  "vehicles",
  {
    id: id(),
    regNo: text().notNull().unique("vehicles_reg_no_uq"),
    type: vehicleType().notNull(),
    capacityKg: integer(),
    branchId: uuid().references(() => branches.id, restrict),
    isActive: boolean().notNull().default(true),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("vehicles_branch_id_idx").on(t.branchId),
    check("vehicles_capacity_ck", sql`${t.capacityKg} is null or ${t.capacityKg} > 0`),
  ],
);

/** WMS-06/07/08: a dispatched transfer with its vehicle, driver, gate pass and receipt. */
export const shipments = pgTable(
  "shipments",
  {
    id: id(),
    number: text().notNull().unique("shipments_number_uq"),
    fromBranchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    toBranchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    transferId: uuid().references(() => transfers.id, restrict),
    /** Other documents shipped (B2B orders, phase 7). */
    refType: text(),
    refId: uuid(),
    vehicleId: uuid().references(() => vehicles.id, restrict),
    driverId: uuid().references(() => users.id, restrict),
    /** Driver who is not a user (hired transport). */
    driverName: text(),
    driverPhone: text(),
    gatePassNo: text().unique("shipments_gate_pass_no_uq"),
    /** WMS-08: received at the DC and sent on without put-away. */
    crossDock: boolean().notNull().default(false),
    status: shipmentStatus().notNull().default("packed"),
    dispatchedAt: timestamptz(),
    dispatchedBy: uuid().references(() => users.id, restrict),
    receivedAt: timestamptz(),
    receivedBy: uuid().references(() => users.id, restrict),
    createdAt: createdAt(),
  },
  (t) => [
    index("shipments_to_status_idx").on(t.toBranchId, t.status),
    index("shipments_from_status_idx").on(t.fromBranchId, t.status),
    /** A transfer ships once (task 6.4). */
    uniqueIndex("shipments_transfer_uq").on(t.transferId),
    index("shipments_vehicle_id_idx").on(t.vehicleId),
    index("shipments_driver_id_idx").on(t.driverId),
    index("shipments_dispatched_by_idx").on(t.dispatchedBy),
    index("shipments_received_by_idx").on(t.receivedBy),
    check("shipments_branches_ck", sql`${t.fromBranchId} <> ${t.toBranchId}`),
  ],
);

/** WMS-07: what a branch found short, over or damaged against the dispatch note. */
export const shipmentDiscrepancies = pgTable(
  "shipment_discrepancies",
  {
    id: id(),
    shipmentId: uuid()
      .notNull()
      .references(() => shipments.id, restrict),
    variantId: uuid()
      .notNull()
      .references(() => variants.id, restrict),
    batchId: uuid().references(() => stockBatches.id, restrict),
    expectedMilli: milliColumn().notNull(),
    receivedMilli: milliColumn().notNull(),
    damagedMilli: milliColumn().notNull().default(0),
    note: text(),
    createdAt: createdAt(),
    createdBy: uuid().references(() => users.id, restrict),
  },
  (t) => [
    index("shipment_discrepancies_shipment_idx").on(t.shipmentId),
    index("shipment_discrepancies_variant_id_idx").on(t.variantId),
    index("shipment_discrepancies_batch_id_idx").on(t.batchId),
    index("shipment_discrepancies_created_by_idx").on(t.createdBy),
    check(
      "shipment_discrepancies_qty_ck",
      sql`${t.expectedMilli} >= 0 and ${t.receivedMilli} >= 0 and ${t.damagedMilli} >= 0`,
    ),
  ],
);

/** WMS-09: quality check of a receipt line; quarantine until released. */
export const qualityChecks = pgTable(
  "quality_checks",
  {
    id: id(),
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    goodsReceiptItemId: uuid()
      .notNull()
      .references(() => goodsReceiptItems.id, restrict),
    result: qualityResult().notNull(),
    qtyMilli: milliColumn().notNull(),
    reason: text(),
    checkedAt: timestamptz().notNull().defaultNow(),
    checkedBy: uuid()
      .notNull()
      .references(() => users.id, restrict),
    releasedAt: timestamptz(),
    releasedBy: uuid().references(() => users.id, restrict),
    releaseNote: text(),
    /** Where a released quarantine went (task 6.3). */
    releasedTo: quarantineReleaseTo(),
  },
  (t) => [
    index("quality_checks_branch_result_idx").on(t.branchId, t.result),
    index("quality_checks_goods_receipt_item_id_idx").on(t.goodsReceiptItemId),
    index("quality_checks_checked_by_idx").on(t.checkedBy),
    index("quality_checks_released_by_idx").on(t.releasedBy),
    check("quality_checks_qty_ck", sql`${t.qtyMilli} > 0`),
    check(
      "quality_checks_reason_ck",
      sql`${t.result} = 'accept' or nullif(btrim(${t.reason}), '') is not null`,
    ),
    check("quality_checks_release_ck", sql`${t.releasedAt} is null or ${t.result} = 'quarantine'`),
    check(
      "quality_checks_released_to_ck",
      sql`(${t.releasedAt} is null) = (${t.releasedTo} is null) and (${t.releasedAt} is null) = (${t.releasedBy} is null)`,
    ),
  ],
);

/** WMS-11 / CAT-15 / POS-24: one physical unit of a serial-tracked SKU. */
export const serials = pgTable(
  "serials",
  {
    id: id(),
    variantId: uuid()
      .notNull()
      .references(() => variants.id, restrict),
    serialNo: text().notNull(),
    status: serialStatus().notNull().default("in_stock"),
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    goodsReceiptItemId: uuid().references(() => goodsReceiptItems.id, restrict),
    saleItemId: uuid(),
    saleSoldAt: timestamptz(),
    soldOn: date({ mode: "string" }),
    warrantyUntil: date({ mode: "string" }),
    /** D-159 (Q-SER1): the transfer the unit travels with while `in_transit`. */
    transferId: uuid(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique("serials_variant_serial_uq").on(t.variantId, t.serialNo),
    index("serials_serial_no_idx").on(t.serialNo),
    index("serials_branch_status_idx").on(t.branchId, t.status),
    index("serials_goods_receipt_item_id_idx").on(t.goodsReceiptItemId),
    index("serials_sale_item_idx").on(t.saleItemId),
    index("serials_transfer_idx").on(t.transferId),
    foreignKey({
      name: "serials_sale_item_fk",
      columns: [t.saleItemId, t.saleSoldAt],
      foreignColumns: [saleItems.id, saleItems.soldAt],
    })
      .onDelete("restrict")
      .onUpdate("restrict"),
    check("serials_sale_ck", sql`(${t.saleItemId} is null) = (${t.saleSoldAt} is null)`),
    check("serials_no_ck", sql`btrim(${t.serialNo}) <> ''`),
  ],
);

/** WMS-11: what happened to a serialised unit, in order. Append-only (task 6.5). */
export const serialEvents = pgTable(
  "serial_events",
  {
    id: id(),
    serialId: uuid()
      .notNull()
      .references(() => serials.id, restrict),
    event: serialEvent().notNull(),
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    refType: text(),
    refId: uuid(),
    note: text(),
    at: timestamptz().notNull().defaultNow(),
    createdBy: uuid().references(() => users.id, restrict),
  },
  (t) => [
    index("serial_events_serial_idx").on(t.serialId, t.at),
    index("serial_events_branch_id_idx").on(t.branchId),
    index("serial_events_ref_idx").on(t.refType, t.refId),
    index("serial_events_created_by_idx").on(t.createdBy),
  ],
);

/** WMS-10: how often bins of an ABC class are counted. */
export const countPlans = pgTable(
  "count_plans",
  {
    id: id(),
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    abcClass: abcClass().notNull(),
    frequencyDays: integer().notNull(),
    isActive: boolean().notNull().default(true),
    lastRunAt: timestamptz(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique("count_plans_branch_class_uq").on(t.branchId, t.abcClass),
    check("count_plans_frequency_ck", sql`${t.frequencyDays} between 1 and 366`),
  ],
);

/** ONL-27 (D-209): the bin a product is picked from in a dark store (its slot). */
export const darkStoreSlots = pgTable(
  "dark_store_slots",
  {
    id: id(),
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    variantId: uuid()
      .notNull()
      .references(() => variants.id, restrict),
    binId: uuid()
      .notNull()
      .references(() => bins.id, restrict),
    updatedAt: updatedAt(),
    updatedBy: uuid().references(() => users.id, restrict),
  },
  (t) => [
    unique("dark_store_slots_variant_uq").on(t.branchId, t.variantId),
    index("dark_store_slots_bin_idx").on(t.binId),
    index("dark_store_slots_variant_id_idx").on(t.variantId),
    index("dark_store_slots_updated_by_idx").on(t.updatedBy),
  ],
);

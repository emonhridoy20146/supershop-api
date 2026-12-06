import { DISPENSE_KINDS } from "@supershop/shared";
import { sql } from "drizzle-orm";
import {
  check,
  date,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  text,
  unique,
  uuid,
} from "drizzle-orm/pg-core";
import { milliColumn, createdAt, id, restrict, timestamptz } from "./columns";
import { customers } from "./customers";
import { drugClass, variants } from "./catalog";
import { branches } from "./org";
import { users } from "./users";

export const dispenseKind = pgEnum("dispense_kind", DISPENSE_KINDS);

/** 7.X1 (D-161): a prescription recorded by a pharmacist before prescription-only medicines are sold. */
export const prescriptions = pgTable(
  "prescriptions",
  {
    id: id(),
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    customerId: uuid().references(() => customers.id, restrict),
    patientName: text().notNull(),
    patientAge: integer(),
    prescriberName: text().notNull(),
    prescriberRegNo: text().notNull(),
    issuedOn: date({ mode: "string" }).notNull(),
    validUntil: date({ mode: "string" }).notNull(),
    fileIds: jsonb().$type<string[]>().notNull().default([]),
    note: text(),
    recordedAt: createdAt(),
    recordedBy: uuid()
      .notNull()
      .references(() => users.id, restrict),
    cancelledAt: timestamptz(),
    cancelledBy: uuid().references(() => users.id, restrict),
    cancelReason: text(),
  },
  (t) => [
    index("prescriptions_branch_recorded_idx").on(t.branchId, t.recordedAt),
    index("prescriptions_customer_id_idx").on(t.customerId),
    index("prescriptions_recorded_by_idx").on(t.recordedBy),
    index("prescriptions_cancelled_by_idx").on(t.cancelledBy),
    check("prescriptions_age_ck", sql`${t.patientAge} between 0 and 130`),
    check("prescriptions_valid_ck", sql`${t.validUntil} >= ${t.issuedOn}`),
    check(
      "prescriptions_cancel_ck",
      sql`(${t.cancelledAt} is null) = (${t.cancelledBy} is null) and (${t.cancelledAt} is null) = (${t.cancelReason} is null)`,
    ),
  ],
);

export const prescriptionItems = pgTable(
  "prescription_items",
  {
    id: id(),
    prescriptionId: uuid()
      .notNull()
      .references(() => prescriptions.id, restrict),
    lineNo: integer().notNull(),
    variantId: uuid()
      .notNull()
      .references(() => variants.id, restrict),
    qtyMilli: milliColumn().notNull(),
  },
  (t) => [
    unique("prescription_items_variant_uq").on(t.prescriptionId, t.variantId),
    index("prescription_items_variant_id_idx").on(t.variantId),
    check("prescription_items_qty_ck", sql`${t.qtyMilli} > 0`),
  ],
);

/**
 * 7.X1: the dispensing register — every sale (and return) of a prescription-only or controlled
 * medicine. Append-only (trigger); a return is a negative row.
 */
export const dispenseEntries = pgTable(
  "dispense_entries",
  {
    id: id(),
    kind: dispenseKind().notNull(),
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    variantId: uuid()
      .notNull()
      .references(() => variants.id, restrict),
    drugClass: drugClass().notNull(),
    qtyMilli: milliColumn().notNull(),
    prescriptionId: uuid().references(() => prescriptions.id, restrict),
    /** Sales are partitioned: no foreign key, the anchor `sale_invoices` holds the id. */
    saleId: uuid().notNull(),
    saleReturnId: uuid(),
    businessDate: date({ mode: "string" }).notNull(),
    dispensedAt: timestamptz().notNull().defaultNow(),
    dispensedBy: uuid()
      .notNull()
      .references(() => users.id, restrict),
  },
  (t) => [
    index("dispense_entries_branch_at_idx").on(t.branchId, t.dispensedAt),
    index("dispense_entries_variant_id_idx").on(t.variantId),
    index("dispense_entries_prescription_id_idx").on(t.prescriptionId),
    index("dispense_entries_sale_id_idx").on(t.saleId),
    index("dispense_entries_dispensed_by_idx").on(t.dispensedBy),
    check(
      "dispense_entries_sign_ck",
      sql`(${t.kind} = 'sale' and ${t.qtyMilli} > 0 and ${t.saleReturnId} is null) or (${t.kind} = 'return' and ${t.qtyMilli} < 0 and ${t.saleReturnId} is not null)`,
    ),
  ],
);

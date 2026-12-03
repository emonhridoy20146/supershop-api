import {
  VALUE_ADDITION_KINDS,
  VAT_ADJUSTMENT_KINDS,
  VAT_COEFFICIENT_STATUSES,
  VAT_ADJUSTMENT_REASONS,
  VAT_NOTE_KINDS,
  VAT_NOTE_SOURCES,
  type VatNoteLineDto,
} from "@supershop/shared";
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
import { branches } from "./org";
import { goodsReceipts } from "./purchasing";
import { users } from "./users";

export const vatNoteKind = pgEnum("vat_note_kind", VAT_NOTE_KINDS);
export const vatNoteSource = pgEnum("vat_note_source", VAT_NOTE_SOURCES);

/**
 * VAT-05: a credit note (sale return, 6.7 style) or debit note (purchase return, 6.8 style).
 * One per return; immutable. The figures are copied from the return when the note is issued.
 */
export const vatNotes = pgTable(
  "vat_notes",
  {
    id: id(),
    number: text().notNull().unique("vat_notes_number_uq"),
    kind: vatNoteKind().notNull(),
    sourceType: vatNoteSource().notNull(),
    sourceId: uuid().notNull(),
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    businessDate: date({ mode: "string" }).notNull(),
    partyName: text(),
    partyBin: text(),
    /** VAT-14 */
    partyAddress: text(),
    originalDocumentNo: text(),
    originalDocumentDate: date({ mode: "string" }),
    reason: text().notNull(),
    /** By VAT rate: `[{ vatRateBp, taxablePaisa, vatPaisa }]`. */
    lines: jsonb().$type<VatNoteLineDto[]>().notNull(),
    taxablePaisa: paisaColumn().notNull(),
    vatPaisa: paisaColumn().notNull(),
    totalPaisa: paisaColumn().notNull(),
    createdAt: createdAt(),
    createdBy: uuid().references(() => users.id, restrict),
  },
  (t) => [
    unique("vat_notes_source_uq").on(t.sourceType, t.sourceId),
    index("vat_notes_branch_date_idx").on(t.branchId, t.businessDate),
    index("vat_notes_created_by_idx").on(t.createdBy),
    check(
      "vat_notes_amounts_ck",
      sql`${t.vatPaisa} > 0 and ${t.taxablePaisa} >= 0 and ${t.totalPaisa} = ${t.taxablePaisa} + ${t.vatPaisa}`,
    ),
  ],
);

export const vatAdjustmentKind = pgEnum("vat_adjustment_kind", VAT_ADJUSTMENT_KINDS);
export const vatAdjustmentReason = pgEnum("vat_adjustment_reason", VAT_ADJUSTMENT_REASONS);

/**
 * VAT-15/16: increasing adjustments (input credit taken back when a large purchase was not paid
 * through a bank in time) and decreasing adjustments (input VAT claimed late, once the Mushak-6.3
 * arrives). One per purchase and reason; immutable; each carries its journal entry.
 */
export const vatAdjustments = pgTable(
  "vat_adjustments",
  {
    id: id(),
    number: text().notNull().unique("vat_adjustments_number_uq"),
    kind: vatAdjustmentKind().notNull(),
    reason: vatAdjustmentReason().notNull(),
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    businessDate: date({ mode: "string" }).notNull(),
    goodsReceiptId: uuid()
      .notNull()
      .references(() => goodsReceipts.id, restrict),
    vatPaisa: paisaColumn().notNull(),
    mushakNo: text(),
    mushakDate: date({ mode: "string" }),
    note: text().notNull(),
    journalEntryId: uuid()
      .notNull()
      .references(() => journalEntries.id, restrict),
    createdAt: createdAt(),
    createdBy: uuid().references(() => users.id, restrict),
  },
  (t) => [
    unique("vat_adjustments_receipt_reason_uq").on(t.goodsReceiptId, t.reason),
    index("vat_adjustments_branch_date_idx").on(t.branchId, t.businessDate),
    index("vat_adjustments_journal_entry_idx").on(t.journalEntryId),
    index("vat_adjustments_created_by_idx").on(t.createdBy),
    check("vat_adjustments_vat_ck", sql`${t.vatPaisa} > 0`),
    check(
      "vat_adjustments_kind_ck",
      sql`(${t.reason} = 'late_claim') = (${t.kind} = 'decreasing')
        and (${t.reason} = 'late_claim') = (${t.mushakNo} is not null and ${t.mushakDate} is not null)`,
    ),
  ],
);

export const vatCoefficientStatus = pgEnum("vat_coefficient_status", VAT_COEFFICIENT_STATUSES);
export const valueAdditionKind = pgEnum("value_addition_kind", VALUE_ADDITION_KINDS);

/**
 * VAT-13: a Mushak-4.3 input–output coefficient declaration for an item produced in-house at a
 * branch, for a batch of `output_qty_milli` units. Figures are computed by the API (shared
 * `coefficientTotals`) and frozen once submitted; a newer submitted declaration of the same
 * item at the same branch supersedes the older one (D-151).
 */
export const vatCoefficients = pgTable(
  "vat_coefficients",
  {
    id: id(),
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    outputVariantId: uuid()
      .notNull()
      .references(() => variants.id, restrict),
    outputQtyMilli: milliColumn().notNull(),
    vatRateBp: integer().notNull(),
    effectiveFrom: date({ mode: "string" }).notNull(),
    status: vatCoefficientStatus().notNull().default("draft"),
    inputTotalPaisa: paisaColumn().notNull(),
    valueAdditionTotalPaisa: paisaColumn().notNull(),
    batchTotalPaisa: paisaColumn().notNull(),
    unitPricePaisa: paisaColumn().notNull(),
    valueAdditionBp: integer().notNull(),
    note: text(),
    submittedOn: date({ mode: "string" }),
    submissionRef: text(),
    submittedAt: timestamptz(),
    submittedBy: uuid().references(() => users.id, restrict),
    supersededById: uuid(),
    cancelReason: text(),
    createdAt: createdAt(),
    createdBy: uuid()
      .notNull()
      .references(() => users.id, restrict),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("vat_coefficients_branch_output_idx").on(t.branchId, t.outputVariantId),
    index("vat_coefficients_output_variant_id_idx").on(t.outputVariantId),
    index("vat_coefficients_submitted_by_idx").on(t.submittedBy),
    index("vat_coefficients_created_by_idx").on(t.createdBy),
    check(
      "vat_coefficients_ck",
      sql`${t.outputQtyMilli} > 0 and ${t.unitPricePaisa} >= 0 and ${t.vatRateBp} between 0 and 10000`,
    ),
    check(
      "vat_coefficients_submitted_ck",
      // A cancelled declaration keeps its submission data if it had any (D-151).
      sql`${t.status} = 'cancelled' or (${t.status} in ('submitted', 'superseded')) = (${t.submittedOn} is not null)`,
    ),
  ],
);

export const vatCoefficientInputs = pgTable(
  "vat_coefficient_inputs",
  {
    id: id(),
    coefficientId: uuid()
      .notNull()
      .references(() => vatCoefficients.id, restrict),
    lineNo: integer().notNull(),
    variantId: uuid()
      .notNull()
      .references(() => variants.id, restrict),
    qtyMilli: milliColumn().notNull(),
    wastageBp: integer().notNull(),
    grossQtyMilli: milliColumn().notNull(),
    unitCostPaisa: paisaColumn().notNull(),
    amountPaisa: paisaColumn().notNull(),
  },
  (t) => [
    unique("vat_coefficient_inputs_line_uq").on(t.coefficientId, t.lineNo),
    unique("vat_coefficient_inputs_variant_uq").on(t.coefficientId, t.variantId),
    index("vat_coefficient_inputs_variant_id_idx").on(t.variantId),
    check(
      "vat_coefficient_inputs_ck",
      sql`${t.qtyMilli} > 0 and ${t.wastageBp} between 0 and 5000 and ${t.unitCostPaisa} >= 0`,
    ),
  ],
);

export const vatCoefficientValueAdditions = pgTable(
  "vat_coefficient_value_additions",
  {
    id: id(),
    coefficientId: uuid()
      .notNull()
      .references(() => vatCoefficients.id, restrict),
    lineNo: integer().notNull(),
    kind: valueAdditionKind().notNull(),
    description: text(),
    amountPaisa: paisaColumn().notNull(),
  },
  (t) => [
    unique("vat_coefficient_value_additions_line_uq").on(t.coefficientId, t.lineNo),
    check("vat_coefficient_value_additions_ck", sql`${t.amountPaisa} >= 0`),
  ],
);

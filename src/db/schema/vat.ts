import {
  VAT_ADJUSTMENT_KINDS,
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
  jsonb,
  pgEnum,
  pgTable,
  text,
  unique,
  uuid,
} from "drizzle-orm/pg-core";
import { journalEntries } from "./accounting";
import { createdAt, id, paisaColumn, restrict } from "./columns";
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

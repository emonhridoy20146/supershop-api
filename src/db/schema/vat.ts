import { VAT_NOTE_KINDS, VAT_NOTE_SOURCES, type VatNoteLineDto } from "@supershop/shared";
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
import { createdAt, id, paisaColumn, restrict } from "./columns";
import { branches } from "./org";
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

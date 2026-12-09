import { LEGAL_HOLD_DOCUMENT_TYPES, LEGAL_HOLD_SUBJECTS } from "@supershop/shared";
import { sql } from "drizzle-orm";
import { check, date, index, pgEnum, pgTable, text, uuid } from "drizzle-orm/pg-core";
import { createdAt, id, restrict, timestamptz, updatedAt } from "./columns";
import { branches } from "./org";
import { users } from "./users";

export const legalHoldSubject = pgEnum("legal_hold_subject", LEGAL_HOLD_SUBJECTS);
export const legalHoldDocumentType = pgEnum("legal_hold_document_type", LEGAL_HOLD_DOCUMENT_TYPES);

/**
 * VAT-21 (D-241): a legal hold keeps the records of its subject dated in its period out of every
 * deletion, redaction, anonymisation and archive move until released. Never deleted; once
 * released it does not change (trigger `legal_holds_guard`).
 */
export const legalHolds = pgTable(
  "legal_holds",
  {
    id: id(),
    subjectType: legalHoldSubject().notNull(),
    /** No foreign key: the subject is a customer, user, supplier, branch or any document. */
    subjectId: uuid(),
    documentType: legalHoldDocumentType(),
    /** The subject's branch (a branch, or a document's branch); null when not about one branch. */
    branchId: uuid().references(() => branches.id, restrict),
    periodFrom: date({ mode: "string" }).notNull(),
    periodTo: date({ mode: "string" }),
    reference: text().notNull(),
    reason: text().notNull(),
    placedBy: uuid()
      .notNull()
      .references(() => users.id, restrict),
    placedAt: timestamptz().notNull().defaultNow(),
    releasedBy: uuid().references(() => users.id, restrict),
    releasedAt: timestamptz(),
    releaseReason: text(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("legal_holds_active_idx")
      .on(t.subjectType, t.subjectId)
      .where(sql`${t.releasedAt} is null`),
    index("legal_holds_branch_id_idx").on(t.branchId),
    index("legal_holds_placed_by_idx").on(t.placedBy),
    index("legal_holds_released_by_idx").on(t.releasedBy),
    check(
      "legal_holds_subject_ck",
      sql`(${t.subjectType} = 'business') = (${t.subjectId} is null)
        and (${t.subjectType} = 'document') = (${t.documentType} is not null)`,
    ),
    check("legal_holds_period_ck", sql`${t.periodTo} is null or ${t.periodTo} >= ${t.periodFrom}`),
    check(
      "legal_holds_release_ck",
      sql`(${t.releasedAt} is null) = (${t.releasedBy} is null)
        and (${t.releasedAt} is null) = (${t.releaseReason} is null)`,
    ),
  ],
);

import {
  STORED_VALUE_HOLD_METHODS,
  STORED_VALUE_HOLD_STATUSES,
  SYNC_DOCUMENT_TYPES,
  SYNC_FLAG_KINDS,
  SYNC_FLAG_STATUSES,
  SYNC_REJECT_REASONS,
} from "@supershop/shared";
import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  index,
  jsonb,
  pgEnum,
  pgTable,
  text,
  unique,
  uuid,
} from "drizzle-orm/pg-core";
import { createdAt, id, paisaColumn, restrict, timestamptz } from "./columns";
import { customers } from "./customers";
import { branches, terminals } from "./org";
import { giftCards } from "./stored-value";
import { users } from "./users";

export const syncDocumentType = pgEnum("sync_document_type", SYNC_DOCUMENT_TYPES);
export const syncInboxStatus = pgEnum("sync_inbox_status", ["accepted", "rejected"]);
export const syncRejectReason = pgEnum("sync_reject_reason", SYNC_REJECT_REASONS);
export const syncFlagKind = pgEnum("sync_flag_kind", SYNC_FLAG_KINDS);
export const syncFlagStatus = pgEnum("sync_flag_status", SYNC_FLAG_STATUSES);
export const storedValueHoldMethod = pgEnum("stored_value_hold_method", STORED_VALUE_HOLD_METHODS);
export const storedValueHoldStatus = pgEnum("stored_value_hold_status", STORED_VALUE_HOLD_STATUSES);

/**
 * docs/08 §2 (D-252): one-time codes a manager issues so a desktop counter can register. Only the
 * SHA-256 of the code is kept; a code works once, within 15 minutes, for one terminal. Issuing a
 * new code for the terminal voids the earlier unused ones.
 */
export const terminalRegistrationCodes = pgTable(
  "terminal_registration_codes",
  {
    id: id(),
    terminalId: uuid()
      .notNull()
      .references(() => terminals.id, restrict),
    codeHash: text().notNull().unique("terminal_registration_codes_code_hash_uq"),
    expiresAt: timestamptz().notNull(),
    usedAt: timestamptz(),
    voidedAt: timestamptz(),
    /** Issued although the counter had unsent documents (docs/08 §7), with the reason. */
    forced: boolean().notNull().default(false),
    reason: text(),
    createdBy: uuid()
      .notNull()
      .references(() => users.id, restrict),
    createdAt: createdAt(),
  },
  (t) => [
    index("terminal_registration_codes_terminal_idx").on(t.terminalId, t.createdAt),
    index("terminal_registration_codes_created_by_idx").on(t.createdBy),
    check("terminal_registration_codes_forced_ck", sql`not ${t.forced} or ${t.reason} is not null`),
  ],
);

/**
 * docs/08 §5: every document a desktop counter pushed, by its client id. A repeated id answers
 * the earlier result (`duplicate`); the same id with other content is refused. Rows are never
 * changed or deleted (trigger `sync_inbox_append_only`).
 */
export const syncInbox = pgTable(
  "sync_inbox",
  {
    documentId: uuid().primaryKey(),
    terminalId: uuid()
      .notNull()
      .references(() => terminals.id, restrict),
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    documentType: syncDocumentType().notNull(),
    /** SHA-256 of the canonical document (signature left out). */
    payloadHash: text().notNull(),
    cashierId: uuid().references(() => users.id, restrict),
    status: syncInboxStatus().notNull(),
    reason: syncRejectReason(),
    message: text(),
    /** What the counter needs back: numbers, a customer mapping, the flags raised. */
    result: jsonb().$type<Record<string, unknown>>().notNull(),
    /** The document's own time (server clock as the counter estimated it). */
    documentAt: timestamptz().notNull(),
    receivedAt: timestamptz().notNull().defaultNow(),
  },
  (t) => [
    index("sync_inbox_terminal_idx").on(t.terminalId, t.receivedAt),
    index("sync_inbox_branch_idx").on(t.branchId, t.receivedAt),
    index("sync_inbox_cashier_id_idx").on(t.cashierId),
    index("sync_inbox_rejected_idx")
      .on(t.terminalId)
      .where(sql`${t.status} = 'rejected'`),
    check("sync_inbox_reason_ck", sql`(${t.status} = 'rejected') = (${t.reason} is not null)`),
  ],
);

/**
 * docs/08 §5–6 (D-252): what an offline document did that a rule would now refuse — accepted,
 * and kept here for a manager. One row per document and kind; resolved with a note, never
 * deleted.
 */
export const syncFlags = pgTable(
  "sync_flags",
  {
    id: id(),
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    terminalId: uuid()
      .notNull()
      .references(() => terminals.id, restrict),
    documentType: syncDocumentType().notNull(),
    documentId: uuid().notNull(),
    /** The sale's invoice number, a shift's or return's number. */
    documentRef: text(),
    cashierId: uuid().references(() => users.id, restrict),
    kind: syncFlagKind().notNull(),
    message: text().notNull(),
    details: jsonb().$type<Record<string, unknown>>().notNull(),
    documentAt: timestamptz().notNull(),
    status: syncFlagStatus().notNull().default("open"),
    resolvedAt: timestamptz(),
    resolvedBy: uuid().references(() => users.id, restrict),
    resolution: text(),
    createdAt: createdAt(),
  },
  (t) => [
    unique("sync_flags_document_kind_uq").on(t.documentId, t.kind),
    index("sync_flags_open_idx")
      .on(t.branchId, t.createdAt)
      .where(sql`${t.status} = 'open'`),
    index("sync_flags_terminal_idx").on(t.terminalId, t.createdAt),
    index("sync_flags_cashier_id_idx").on(t.cashierId),
    index("sync_flags_resolved_by_idx").on(t.resolvedBy),
    check(
      "sync_flags_resolved_ck",
      sql`(${t.status} = 'resolved') = (${t.resolvedAt} is not null)
        and (${t.resolvedAt} is null) = (${t.resolvedBy} is null)
        and (${t.resolvedAt} is null) = (${t.resolution} is null)`,
    ),
  ],
);

/**
 * docs/08 §4 (D-252): the change feed's safe horizon. Each pull records the version sequence's
 * last value and the next transaction id. A version is safe to hand out once a sample that
 * covers it is older than every transaction still running (current `xmin` ≥ the sample's
 * `next_xid`) and at least a second old: a transaction that took a lower version has then
 * committed or rolled back, so no row can appear below the horizon later.
 */
export const syncHorizonSamples = pgTable(
  "sync_horizon_samples",
  {
    id: bigint({ mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    takenAt: timestamptz().notNull().defaultNow(),
    seqValue: bigint({ mode: "number" }).notNull(),
    nextXid: bigint({ mode: "number" }).notNull(),
  },
  (t) => [index("sync_horizon_samples_taken_at_idx").on(t.takenAt)],
);

/**
 * D-254: a desktop counter, while online, takes the amount a gift card or a customer's wallet
 * pays off its spendable balance before the sale commits; the sale names the hold and uses it.
 * A hold changes no balance: spending elsewhere sees `balance − open holds`. An unused hold is
 * given back by the counter (`stored_value_release`) or stops counting after
 * `STORED_VALUE_HOLD_HOURS`. A release that arrives before its hold leaves a `released` row so
 * the hold cannot be taken later (gift card and customer then unknown).
 */
export const storedValueHolds = pgTable(
  "stored_value_holds",
  {
    id: id(),
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    terminalId: uuid()
      .notNull()
      .references(() => terminals.id, restrict),
    saleId: uuid(),
    cashierId: uuid().references(() => users.id, restrict),
    method: storedValueHoldMethod().notNull(),
    giftCardId: uuid().references(() => giftCards.id, restrict),
    customerId: uuid().references(() => customers.id, restrict),
    amountPaisa: paisaColumn().notNull(),
    status: storedValueHoldStatus().notNull(),
    createdAt: createdAt(),
    usedAt: timestamptz(),
    releasedAt: timestamptz(),
  },
  (t) => [
    index("stored_value_holds_gift_card_idx")
      .on(t.giftCardId, t.createdAt)
      .where(sql`${t.status} = 'held'`),
    index("stored_value_holds_customer_idx")
      .on(t.customerId, t.createdAt)
      .where(sql`${t.status} = 'held'`),
    index("stored_value_holds_sale_idx").on(t.saleId),
    index("stored_value_holds_terminal_idx").on(t.terminalId, t.createdAt),
    index("stored_value_holds_branch_id_idx").on(t.branchId),
    index("stored_value_holds_cashier_id_idx").on(t.cashierId),
    check("stored_value_holds_amount_ck", sql`${t.amountPaisa} > 0`),
    check(
      "stored_value_holds_status_ck",
      sql`(${t.status} = 'used') = (${t.usedAt} is not null)
        and (${t.status} = 'released') = (${t.releasedAt} is not null)
        and (${t.status} = 'released' or ${t.saleId} is not null)
        and (${t.status} = 'released' or (${t.method} = 'gift_card') = (${t.giftCardId} is not null))
        and (${t.status} = 'released' or (${t.method} = 'store_credit') = (${t.customerId} is not null))`,
    ),
  ],
);

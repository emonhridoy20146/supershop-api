/** POS-27 rounding ledger and POS-33 receipt captures (D-195). */
import { RECEIPT_CAPTURE_STATUSES, ROUNDING_ENTRY_KINDS } from "@supershop/shared";
import { sql } from "drizzle-orm";
import {
  check,
  date,
  foreignKey,
  index,
  integer,
  pgEnum,
  pgTable,
  text,
  uuid,
} from "drizzle-orm/pg-core";
import { createdAt, id, paisaColumn, restrict, timestamptz } from "./columns";
import { customers } from "./customers";
import { branches, terminals } from "./org";
import { saleReturns, sales } from "./sales";
import { shifts } from "./tills";
import { users } from "./users";

export const roundingEntryKind = pgEnum("rounding_entry_kind", ROUNDING_ENTRY_KINDS);

/** Append-only (trigger): every cash rounding and every piece of change kept for a customer. */
export const roundingEntries = pgTable(
  "rounding_entries",
  {
    id: id(),
    kind: roundingEntryKind().notNull(),
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    businessDate: date({ mode: "string" }).notNull(),
    shiftId: uuid().references(() => shifts.id, restrict),
    saleId: uuid(),
    saleSoldAt: timestamptz(),
    saleReturnId: uuid().references(() => saleReturns.id, restrict),
    customerId: uuid().references(() => customers.id, restrict),
    /** Rounding: + gained by the shop, − given. Change: credited to the customer (> 0). */
    amountPaisa: paisaColumn().notNull(),
    points: integer(),
    createdBy: uuid().references(() => users.id, restrict),
    createdAt: createdAt(),
  },
  (t) => [
    foreignKey({
      name: "rounding_entries_sale_fk",
      columns: [t.saleId, t.saleSoldAt],
      foreignColumns: [sales.id, sales.soldAt],
    })
      .onDelete("restrict")
      .onUpdate("restrict"),
    index("rounding_entries_branch_idx").on(t.branchId, t.businessDate),
    index("rounding_entries_shift_id_idx").on(t.shiftId),
    index("rounding_entries_sale_idx").on(t.saleId),
    index("rounding_entries_sale_return_id_idx").on(t.saleReturnId),
    index("rounding_entries_customer_id_idx").on(t.customerId),
    index("rounding_entries_created_by_idx").on(t.createdBy),
    check("rounding_entries_amount_ck", sql`${t.amountPaisa} <> 0`),
    check(
      "rounding_entries_source_ck",
      sql`(${t.saleId} is null) = (${t.saleSoldAt} is null) and (${t.saleId} is not null or ${t.saleReturnId} is not null)`,
    ),
    check(
      "rounding_entries_change_ck",
      sql`${t.kind} not in ('change_to_wallet', 'change_to_points') or (${t.amountPaisa} > 0 and ${t.customerId} is not null)`,
    ),
    check(
      "rounding_entries_points_ck",
      sql`(${t.points} is not null) = (${t.kind} = 'change_to_points')`,
    ),
  ],
);

export const receiptCaptureStatus = pgEnum("receipt_capture_status", RECEIPT_CAPTURE_STATUSES);

/** A customer display's QR page: the customer leaves a number or e-mail for the e-receipt. */
export const receiptCaptures = pgTable(
  "receipt_captures",
  {
    id: id(),
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    terminalId: uuid().references(() => terminals.id, restrict),
    tokenHash: text().notNull().unique("receipt_captures_token_hash_uq"),
    status: receiptCaptureStatus().notNull().default("open"),
    channel: text(),
    phone: text(),
    email: text(),
    expiresAt: timestamptz().notNull(),
    capturedAt: timestamptz(),
    usedAt: timestamptz(),
    saleId: uuid(),
    createdBy: uuid()
      .notNull()
      .references(() => users.id, restrict),
    createdAt: createdAt(),
  },
  (t) => [
    index("receipt_captures_branch_idx").on(t.branchId, t.createdAt),
    index("receipt_captures_terminal_id_idx").on(t.terminalId),
    index("receipt_captures_created_by_idx").on(t.createdBy),
    check(
      "receipt_captures_channel_ck",
      sql`${t.channel} is null or ${t.channel} in ('whatsapp', 'email', 'sms')`,
    ),
    check(
      "receipt_captures_captured_ck",
      sql`(${t.status} = 'open') = (${t.capturedAt} is null) or ${t.status} = 'expired'`,
    ),
  ],
);

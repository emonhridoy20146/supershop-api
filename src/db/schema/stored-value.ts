import {
  COLLECTION_METHODS,
  GIFT_CARD_MOVEMENT_KINDS,
  GIFT_CARD_SOURCES,
  GIFT_CARD_STATUSES,
  STORED_VALUE_KINDS,
} from "@supershop/shared";
import { sql } from "drizzle-orm";
import { check, date, index, integer, pgEnum, pgTable, text, uuid } from "drizzle-orm/pg-core";
import { createdAt, id, paisaColumn, restrict, timestamptz, updatedAt } from "./columns";
import { customers } from "./customers";
import { branches, terminals } from "./org";
import { shifts } from "./tills";
import { users } from "./users";

export const giftCardStatus = pgEnum("gift_card_status", GIFT_CARD_STATUSES);
export const giftCardSource = pgEnum("gift_card_source", GIFT_CARD_SOURCES);
export const giftCardMovementKind = pgEnum("gift_card_movement_kind", GIFT_CARD_MOVEMENT_KINDS);
export const storedValueKind = pgEnum("stored_value_kind", STORED_VALUE_KINDS);
export const storedValueMethod = pgEnum("stored_value_method", COLLECTION_METHODS);

/** MKT-05 (task 7.7, D-169): printed card stock made in one go. */
export const giftCardBatches = pgTable(
  "gift_card_batches",
  {
    id: id(),
    count: integer().notNull(),
    note: text(),
    createdAt: createdAt(),
    createdBy: uuid().references(() => users.id, restrict),
  },
  (t) => [
    index("gift_card_batches_created_by_idx").on(t.createdBy),
    check("gift_card_batches_count_ck", sql`${t.count} between 1 and 1000`),
  ],
);

/**
 * A gift card. The number is never stored: only its SHA-256 (lookups hash what is typed) and
 * the last four digits. The balance is a cache of `gift_card_ledger`, changed only with a ledger
 * row under a lock on this row.
 */
export const giftCards = pgTable(
  "gift_cards",
  {
    id: id(),
    codeHash: text().notNull().unique("gift_cards_code_hash_uq"),
    last4: text().notNull(),
    batchId: uuid().references(() => giftCardBatches.id, restrict),
    status: giftCardStatus().notNull().default("inactive"),
    source: giftCardSource(),
    initialPaisa: paisaColumn().notNull().default(0),
    balancePaisa: paisaColumn().notNull().default(0),
    expiresOn: date({ mode: "string" }),
    customerId: uuid().references(() => customers.id, restrict),
    soldAt: timestamptz(),
    soldBranchId: uuid().references(() => branches.id, restrict),
    blockedReason: text(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("gift_cards_status_idx").on(t.status, t.expiresOn),
    index("gift_cards_last4_idx").on(t.last4),
    index("gift_cards_batch_id_idx").on(t.batchId),
    index("gift_cards_customer_id_idx").on(t.customerId),
    index("gift_cards_sold_branch_id_idx").on(t.soldBranchId),
    check(
      "gift_cards_values_ck",
      sql`${t.balancePaisa} >= 0 and ${t.initialPaisa} >= 0 and ${t.last4} ~ '^[0-9]{4}$' and (${t.status} = 'inactive') = (${t.source} is null)`,
    ),
  ],
);

/** Every change to a card's balance, append-only (trigger). */
export const giftCardLedger = pgTable(
  "gift_card_ledger",
  {
    id: id(),
    giftCardId: uuid()
      .notNull()
      .references(() => giftCards.id, restrict),
    kind: giftCardMovementKind().notNull(),
    amountPaisa: paisaColumn().notNull(),
    balanceAfterPaisa: paisaColumn().notNull(),
    branchId: uuid().references(() => branches.id, restrict),
    businessDate: date({ mode: "string" }).notNull(),
    refType: text(),
    refId: uuid(),
    note: text(),
    createdAt: createdAt(),
    createdBy: uuid().references(() => users.id, restrict),
  },
  (t) => [
    index("gift_card_ledger_card_idx").on(t.giftCardId, t.createdAt),
    index("gift_card_ledger_ref_idx").on(t.refType, t.refId),
    index("gift_card_ledger_branch_idx").on(t.branchId, t.businessDate),
    index("gift_card_ledger_created_by_idx").on(t.createdBy),
    check(
      "gift_card_ledger_amounts_ck",
      sql`${t.amountPaisa} <> 0 and ${t.balanceAfterPaisa} >= 0`,
    ),
  ],
);

/**
 * Money documents of stored value (D-169): gift cards sold or issued free, wallet top-ups and
 * pay-outs. Posted, never changed (MFS ones are only stamped verified, PAY-05).
 */
export const storedValueTransactions = pgTable(
  "stored_value_transactions",
  {
    id: id(),
    number: text().notNull().unique("stored_value_transactions_number_uq"),
    kind: storedValueKind().notNull(),
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    terminalId: uuid().references(() => terminals.id, restrict),
    shiftId: uuid().references(() => shifts.id, restrict),
    businessDate: date({ mode: "string" }).notNull(),
    customerId: uuid().references(() => customers.id, restrict),
    /** Null for a complimentary card (no money). */
    method: storedValueMethod(),
    amountPaisa: paisaColumn().notNull(),
    reference: text(),
    note: text(),
    verifiedAt: timestamptz(),
    verifiedBy: uuid().references(() => users.id, restrict),
    createdAt: createdAt(),
    createdBy: uuid().references(() => users.id, restrict),
  },
  (t) => [
    index("stored_value_transactions_branch_idx").on(t.branchId, t.businessDate),
    index("stored_value_transactions_customer_idx").on(t.customerId, t.createdAt),
    index("stored_value_transactions_terminal_id_idx").on(t.terminalId),
    index("stored_value_transactions_shift_id_idx").on(t.shiftId),
    index("stored_value_transactions_verified_by_idx").on(t.verifiedBy),
    index("stored_value_transactions_created_by_idx").on(t.createdBy),
    index("stored_value_transactions_unverified_idx")
      .on(t.businessDate)
      .where(
        sql`${t.verifiedAt} is null and ${t.method} in ('bkash', 'nagad', 'rocket', 'bangla_qr')`,
      ),
    check(
      "stored_value_transactions_values_ck",
      sql`${t.amountPaisa} > 0 and ((${t.kind} = 'gift_card_issue') = (${t.method} is null)) and (${t.kind} not in ('wallet_topup', 'wallet_withdraw') or ${t.customerId} is not null)`,
    ),
  ],
);

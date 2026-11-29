import {
  CASH_MOVEMENT_TYPES,
  PAYMENT_METHODS,
  SHIFT_STATUSES,
  type ShiftReportDto,
} from "@supershop/shared";
import { sql } from "drizzle-orm";
import {
  check,
  date,
  index,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { createdAt, id, paisaColumn, restrict, timestamptz, updatedAt } from "./columns";
import { branches, terminals } from "./org";
import { users } from "./users";

export const paymentMethod = pgEnum("payment_method", PAYMENT_METHODS);
export const shiftStatus = pgEnum("shift_status", SHIFT_STATUSES);
export const cashMovementType = pgEnum("cash_movement_type", CASH_MOVEMENT_TYPES);

/** POS-11: a cashier's shift at one terminal; at most one open shift per terminal. */
export const shifts = pgTable(
  "shifts",
  {
    id: id(),
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    terminalId: uuid()
      .notNull()
      .references(() => terminals.id, restrict),
    cashierId: uuid()
      .notNull()
      .references(() => users.id, restrict),
    /** Gapless per branch, issued when the shift opens. */
    number: text().notNull().unique("shifts_number_uq"),
    status: shiftStatus().notNull().default("open"),
    businessDate: date({ mode: "string" }).notNull(),
    openedAt: timestamptz().notNull(),
    openingFloatPaisa: paisaColumn().notNull(),
    openingNote: text(),
    closedAt: timestamptz(),
    closedBy: uuid().references(() => users.id, restrict),
    expectedCashPaisa: paisaColumn(),
    countedCashPaisa: paisaColumn(),
    variancePaisa: paisaColumn(),
    denominations: jsonb().$type<Record<string, number>>(),
    closeNote: text(),
    /** The Z report as printed at close (POS-12), kept unchanged. */
    zReport: jsonb().$type<ShiftReportDto>(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex("shifts_open_terminal_uq")
      .on(t.terminalId)
      .where(sql`${t.status} = 'open'`),
    index("shifts_branch_idx").on(t.branchId, t.businessDate),
    index("shifts_cashier_idx").on(t.cashierId, t.openedAt),
    index("shifts_closed_by_idx").on(t.closedBy),
    check("shifts_float_ck", sql`${t.openingFloatPaisa} >= 0 and ${t.countedCashPaisa} >= 0`),
    check(
      "shifts_closed_ck",
      sql`(${t.status} = 'closed') = (${t.closedAt} is not null and ${t.countedCashPaisa} is not null and ${t.expectedCashPaisa} is not null and ${t.variancePaisa} is not null)`,
    ),
  ],
);

/**
 * Cash in and out of a shift's drawer (docs/07 §10), append-only. Signed: into the drawer is
 * positive. `expected cash` = Σ amounts of the shift. Range-partitioned by month on `created_at`
 * (docs/03 §2a). The till's cash account (`cash_account_id`) arrives with `cash_accounts` (4.x).
 */
export const cashMovements = pgTable(
  "cash_movements",
  {
    id: uuid().notNull(),
    shiftId: uuid()
      .notNull()
      .references(() => shifts.id, restrict),
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    terminalId: uuid()
      .notNull()
      .references(() => terminals.id, restrict),
    type: cashMovementType().notNull(),
    amountPaisa: paisaColumn().notNull(),
    businessDate: date({ mode: "string" }).notNull(),
    refType: text(),
    refId: uuid(),
    reason: text(),
    createdAt: createdAt(),
    createdBy: uuid().references(() => users.id, restrict),
  },
  (t) => [
    primaryKey({ columns: [t.id, t.createdAt] }),
    index("cash_movements_shift_idx").on(t.shiftId, t.createdAt),
    index("cash_movements_branch_idx").on(t.branchId, t.businessDate),
    index("cash_movements_terminal_id_idx").on(t.terminalId),
    index("cash_movements_ref_idx").on(t.refType, t.refId),
    index("cash_movements_created_by_idx").on(t.createdBy),
    check("cash_movements_amount_ck", sql`${t.amountPaisa} <> 0`),
  ],
);

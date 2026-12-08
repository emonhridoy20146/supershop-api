/** PUR-15 (D-194): open-to-buy budgets and allocation plans. */
import { ALLOCATION_PLAN_STATUSES } from "@supershop/shared";
import { sql } from "drizzle-orm";
import {
  check,
  index,
  integer,
  pgEnum,
  pgTable,
  text,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { categories, variants } from "./catalog";
import {
  createdAt,
  id,
  milliColumn,
  paisaColumn,
  restrict,
  timestamptz,
  updatedAt,
} from "./columns";
import { transfers } from "./inventory";
import { branches } from "./org";
import { users } from "./users";

export const otbBudgets = pgTable(
  "otb_budgets",
  {
    id: id(),
    /** `YYYY-MM`. */
    period: text().notNull(),
    branchId: uuid().references(() => branches.id, restrict),
    categoryId: uuid().references(() => categories.id, restrict),
    budgetPaisa: paisaColumn().notNull(),
    notes: text(),
    createdBy: uuid()
      .notNull()
      .references(() => users.id, restrict),
    updatedBy: uuid()
      .notNull()
      .references(() => users.id, restrict),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex("otb_budgets_scope_uq").on(
      t.period,
      sql`coalesce(${t.branchId}, '00000000-0000-0000-0000-000000000000'::uuid)`,
      sql`coalesce(${t.categoryId}, '00000000-0000-0000-0000-000000000000'::uuid)`,
    ),
    index("otb_budgets_branch_id_idx").on(t.branchId),
    index("otb_budgets_category_id_idx").on(t.categoryId),
    index("otb_budgets_created_by_idx").on(t.createdBy),
    index("otb_budgets_updated_by_idx").on(t.updatedBy),
    check("otb_budgets_period_ck", sql`${t.period} ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'`),
    check("otb_budgets_amount_ck", sql`${t.budgetPaisa} > 0`),
  ],
);

export const allocationPlanStatus = pgEnum("allocation_plan_status", ALLOCATION_PLAN_STATUSES);

export const allocationPlans = pgTable(
  "allocation_plans",
  {
    id: id(),
    sourceBranchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    status: allocationPlanStatus().notNull().default("draft"),
    notes: text(),
    createdBy: uuid()
      .notNull()
      .references(() => users.id, restrict),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    releasedAt: timestamptz(),
    releasedBy: uuid().references(() => users.id, restrict),
  },
  (t) => [
    index("allocation_plans_source_idx").on(t.sourceBranchId, t.createdAt),
    index("allocation_plans_created_by_idx").on(t.createdBy),
    index("allocation_plans_released_by_idx").on(t.releasedBy),
  ],
);

export const allocationPlanLines = pgTable(
  "allocation_plan_lines",
  {
    id: id(),
    planId: uuid()
      .notNull()
      .references(() => allocationPlans.id, restrict),
    lineNo: integer().notNull(),
    variantId: uuid()
      .notNull()
      .references(() => variants.id, restrict),
    toBranchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    qtyMilli: milliColumn().notNull(),
    transferId: uuid().references(() => transfers.id, restrict),
    createdAt: createdAt(),
  },
  (t) => [
    unique("allocation_plan_lines_line_uq").on(t.planId, t.lineNo),
    unique("allocation_plan_lines_target_uq").on(t.planId, t.variantId, t.toBranchId),
    index("allocation_plan_lines_variant_id_idx").on(t.variantId),
    index("allocation_plan_lines_to_branch_id_idx").on(t.toBranchId),
    index("allocation_plan_lines_transfer_id_idx").on(t.transferId),
    check("allocation_plan_lines_qty_ck", sql`${t.qtyMilli} > 0`),
  ],
);

import { PRODUCTION_ORDER_STATUSES, RECIPE_STATUSES } from "@supershop/shared";
import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  date,
  index,
  integer,
  pgEnum,
  pgTable,
  smallint,
  text,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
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
import { locations, stockBatches } from "./inventory";
import { branches } from "./org";
import { users } from "./users";

export const recipeStatus = pgEnum("recipe_status", RECIPE_STATUSES);
export const productionOrderStatus = pgEnum("production_order_status", PRODUCTION_ORDER_STATUSES);

/** PRD-01 (D-157): a versioned recipe (bill of materials) for one output SKU, business-wide. */
export const recipes = pgTable(
  "recipes",
  {
    id: id(),
    code: text().notNull(),
    version: integer().notNull().default(1),
    name: text().notNull(),
    status: recipeStatus().notNull().default("draft"),
    outputVariantId: uuid()
      .notNull()
      .references(() => variants.id, restrict),
    batchOutputQtyMilli: milliColumn().notNull(),
    shelfLifeDays: integer(),
    instructions: text(),
    revisesRecipeId: uuid(),
    activatedAt: timestamptz(),
    retiredAt: timestamptz(),
    retireReason: text(),
    createdAt: createdAt(),
    createdBy: uuid().references(() => users.id, restrict),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique("recipes_code_version_uq").on(t.code, t.version),
    uniqueIndex("recipes_active_output_uq")
      .on(t.outputVariantId)
      .where(sql`${t.status} = 'active'`),
    index("recipes_output_variant_id_idx").on(t.outputVariantId),
    index("recipes_created_by_idx").on(t.createdBy),
    check("recipes_batch_ck", sql`${t.batchOutputQtyMilli} > 0`),
  ],
);

export const recipeItems = pgTable(
  "recipe_items",
  {
    id: id(),
    recipeId: uuid()
      .notNull()
      .references(() => recipes.id, restrict),
    lineNo: smallint().notNull(),
    variantId: uuid()
      .notNull()
      .references(() => variants.id, restrict),
    qtyMilli: milliColumn().notNull(),
    wastageBp: integer().notNull().default(0),
    note: text(),
  },
  (t) => [
    unique("recipe_items_variant_uq").on(t.recipeId, t.variantId),
    unique("recipe_items_line_uq").on(t.recipeId, t.lineNo),
    index("recipe_items_variant_id_idx").on(t.variantId),
    check("recipe_items_ck", sql`${t.qtyMilli} > 0 and ${t.wastageBp} between 0 and 5000`),
  ],
);

/** PRD-01 / PRD-02 (D-157): one production run of a recipe at a branch. */
export const productionOrders = pgTable(
  "production_orders",
  {
    id: id(),
    number: text().notNull(),
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    recipeId: uuid()
      .notNull()
      .references(() => recipes.id, restrict),
    outputVariantId: uuid()
      .notNull()
      .references(() => variants.id, restrict),
    status: productionOrderStatus().notNull().default("planned"),
    plannedQtyMilli: milliColumn().notNull(),
    plannedDate: date({ mode: "string" }).notNull(),
    locationId: uuid()
      .notNull()
      .references(() => locations.id, restrict),
    notes: text(),
    startedAt: timestamptz(),
    startedBy: uuid().references(() => users.id, restrict),
    businessDate: date({ mode: "string" }),
    outputQtyMilli: milliColumn(),
    rejectedQtyMilli: milliColumn(),
    outputBatchId: uuid().references(() => stockBatches.id, restrict),
    outputUnitCostPaisa: paisaColumn(),
    outputValuePaisa: paisaColumn(),
    completedAt: timestamptz(),
    completedBy: uuid().references(() => users.id, restrict),
    cancelledAt: timestamptz(),
    cancelledBy: uuid().references(() => users.id, restrict),
    cancelReason: text(),
    createdAt: createdAt(),
    createdBy: uuid().references(() => users.id, restrict),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique("production_orders_number_uq").on(t.number),
    index("production_orders_branch_date_idx").on(t.branchId, t.plannedDate, t.status),
    index("production_orders_recipe_id_idx").on(t.recipeId),
    index("production_orders_output_variant_id_idx").on(t.outputVariantId),
    index("production_orders_location_id_idx").on(t.locationId),
    index("production_orders_output_batch_id_idx").on(t.outputBatchId),
    index("production_orders_started_by_idx").on(t.startedBy),
    index("production_orders_completed_by_idx").on(t.completedBy),
    index("production_orders_cancelled_by_idx").on(t.cancelledBy),
    index("production_orders_created_by_idx").on(t.createdBy),
    check("production_orders_planned_ck", sql`${t.plannedQtyMilli} > 0`),
    check(
      "production_orders_completed_ck",
      sql`(${t.status} = 'completed') = (${t.completedAt} is not null and ${t.outputQtyMilli} is not null and ${t.businessDate} is not null and ${t.outputValuePaisa} is not null)
        and (${t.outputQtyMilli} is null or ${t.outputQtyMilli} > 0) and coalesce(${t.rejectedQtyMilli}, 0) >= 0`,
    ),
    check(
      "production_orders_cancelled_ck",
      sql`(${t.status} = 'cancelled') = (${t.cancelledAt} is not null and ${t.cancelReason} is not null)`,
    ),
  ],
);

export const productionOrderItems = pgTable(
  "production_order_items",
  {
    id: id(),
    orderId: uuid()
      .notNull()
      .references(() => productionOrders.id, restrict),
    lineNo: smallint().notNull(),
    variantId: uuid()
      .notNull()
      .references(() => variants.id, restrict),
    inRecipe: boolean().notNull().default(true),
    plannedQtyMilli: milliColumn().notNull(),
    standardQtyMilli: milliColumn(),
    actualQtyMilli: milliColumn(),
    batchId: uuid().references(() => stockBatches.id, restrict),
    unitCostPaisa: paisaColumn(),
    valuePaisa: paisaColumn(),
  },
  (t) => [
    unique("production_order_items_variant_uq").on(t.orderId, t.variantId),
    unique("production_order_items_line_uq").on(t.orderId, t.lineNo),
    index("production_order_items_variant_id_idx").on(t.variantId),
    index("production_order_items_batch_id_idx").on(t.batchId),
    check(
      "production_order_items_ck",
      sql`${t.plannedQtyMilli} >= 0 and coalesce(${t.actualQtyMilli}, 0) >= 0`,
    ),
  ],
);

import { and, asc, desc, eq, inArray, sql, type SQL } from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import {
  productionOrderItems,
  productionOrders,
  products,
  recipeItems,
  recipes,
  variantCosts,
  variants,
  vatCoefficientInputs,
  vatCoefficients,
} from "../../db/schema";

export type RecipeRow = typeof recipes.$inferSelect;
export type RecipeItemRow = typeof recipeItems.$inferSelect;
export type OrderRow = typeof productionOrders.$inferSelect;
export type OrderItemRow = typeof productionOrderItems.$inferSelect;

type Window = { limit: number; offset: number };

async function page<T>(
  rows: Promise<T[]>,
  count: Promise<{ total: number }[]>,
): Promise<{ rows: T[]; total: number }> {
  const [list, [counted]] = await Promise.all([rows, count]);
  return { rows: list, total: counted?.total ?? 0 };
}

// Recipes ----------------------------------------------------------------------------------------

export async function findRecipe(database: DbOrTx, id: string) {
  const [row] = await database.select().from(recipes).where(eq(recipes.id, id));
  return row;
}

export async function lockRecipe(tx: Tx, id: string) {
  const [row] = await tx.select().from(recipes).where(eq(recipes.id, id)).for("update");
  return row;
}

export async function findRecipeByCode(database: DbOrTx, code: string) {
  const [row] = await database
    .select()
    .from(recipes)
    .where(sql`lower(${recipes.code}) = lower(${code})`)
    .orderBy(desc(recipes.version))
    .limit(1);
  return row;
}

export async function activeRecipeOf(database: DbOrTx, outputVariantId: string) {
  const [row] = await database
    .select()
    .from(recipes)
    .where(and(eq(recipes.outputVariantId, outputVariantId), eq(recipes.status, "active")));
  return row;
}

export function activeRecipes(database: DbOrTx) {
  return database
    .select()
    .from(recipes)
    .where(eq(recipes.status, "active"))
    .orderBy(asc(recipes.code));
}

export async function insertRecipe(
  tx: Tx,
  row: typeof recipes.$inferInsert,
  items: (typeof recipeItems.$inferInsert)[],
) {
  await tx.insert(recipes).values(row);
  if (items.length) await tx.insert(recipeItems).values(items);
}

export async function updateRecipe(
  tx: Tx,
  id: string,
  changes: Partial<typeof recipes.$inferInsert>,
) {
  await tx
    .update(recipes)
    .set({ ...changes, updatedAt: new Date() })
    .where(eq(recipes.id, id));
}

/** Only a draft's lines are replaced. */
export async function replaceRecipeItems(
  tx: Tx,
  recipeId: string,
  items: (typeof recipeItems.$inferInsert)[],
) {
  await tx.delete(recipeItems).where(eq(recipeItems.recipeId, recipeId));
  if (items.length) await tx.insert(recipeItems).values(items);
}

export function recipeItemsOf(database: DbOrTx, recipeIds: readonly string[]) {
  if (recipeIds.length === 0) return Promise.resolve([] as RecipeItemRow[]);
  return database
    .select()
    .from(recipeItems)
    .where(inArray(recipeItems.recipeId, [...new Set(recipeIds)]))
    .orderBy(recipeItems.recipeId, recipeItems.lineNo);
}

export function recipesByIds(database: DbOrTx, ids: readonly string[]) {
  if (ids.length === 0) return Promise.resolve([] as RecipeRow[]);
  return database
    .select()
    .from(recipes)
    .where(inArray(recipes.id, [...new Set(ids)]));
}

export function listRecipes(
  database: DbOrTx,
  where: SQL | undefined,
  order: SQL[],
  window: Window | null,
) {
  const base = database
    .select()
    .from(recipes)
    .where(where)
    .orderBy(...order);
  return page(
    window ? base.limit(window.limit).offset(window.offset) : base,
    database
      .select({ total: sql<number>`count(*)::int` })
      .from(recipes)
      .where(where),
  );
}

export async function maxVersion(tx: Tx, code: string): Promise<number> {
  const [row] = await tx
    .select({ version: sql<number>`coalesce(max(${recipes.version}), 0)::int` })
    .from(recipes)
    .where(eq(recipes.code, code));
  return row?.version ?? 0;
}

/** Variant facts the recipe needs: product status, kind and price. */
export async function variantFacts(database: DbOrTx, ids: readonly string[]) {
  if (ids.length === 0) return new Map<string, VariantFact>();
  const rows = await database
    .select({
      id: variants.id,
      sku: variants.sku,
      name: variants.name,
      productName: products.name,
      isActive: sql<boolean>`${variants.status} = 'active'`,
      productStatus: products.status,
      pricePaisa: variants.pricePaisa,
      shelfLifeDays: products.shelfLifeDays,
      trackExpiry: products.trackExpiry,
      isBundle: sql<boolean>`exists (select 1 from bundle_components bc where bc.bundle_variant_id = ${variants.id} and bc.is_active)`,
    })
    .from(variants)
    .innerJoin(products, eq(products.id, variants.productId))
    .where(inArray(variants.id, [...new Set(ids)]));
  return new Map(rows.map((row) => [row.id, row]));
}
export type VariantFact = {
  id: string;
  sku: string;
  name: string;
  productName: string;
  isActive: boolean;
  productStatus: string;
  pricePaisa: number;
  shelfLifeDays: number | null;
  trackExpiry: boolean;
  isBundle: boolean;
};

/** Average (else last) cost and stock on hand per SKU at a branch. */
export async function branchStock(
  database: DbOrTx,
  branchId: string,
  variantIds: readonly string[],
): Promise<Map<string, { costPaisa: number | null; onHandMilli: number }>> {
  if (variantIds.length === 0) return new Map();
  const rows = await database
    .select({
      variantId: variantCosts.variantId,
      avg: variantCosts.avgCostPaisa,
      last: variantCosts.lastCostPaisa,
      onHand: variantCosts.onHandMilli,
    })
    .from(variantCosts)
    .where(
      and(
        eq(variantCosts.branchId, branchId),
        inArray(variantCosts.variantId, [...new Set(variantIds)]),
      ),
    );
  return new Map(
    rows.map((row) => {
      const cost = row.avg > 0 ? row.avg : (row.last ?? 0);
      return [row.variantId, { costPaisa: cost > 0 ? cost : null, onHandMilli: row.onHand }];
    }),
  );
}

// Production orders ------------------------------------------------------------------------------

export async function findOrder(database: DbOrTx, id: string) {
  const [row] = await database.select().from(productionOrders).where(eq(productionOrders.id, id));
  return row;
}

export async function lockOrder(tx: Tx, id: string) {
  const [row] = await tx
    .select()
    .from(productionOrders)
    .where(eq(productionOrders.id, id))
    .for("update");
  return row;
}

export async function insertOrder(
  tx: Tx,
  row: typeof productionOrders.$inferInsert,
  items: (typeof productionOrderItems.$inferInsert)[],
) {
  await tx.insert(productionOrders).values(row);
  if (items.length) await tx.insert(productionOrderItems).values(items);
}

export async function updateOrder(
  tx: Tx,
  id: string,
  changes: Partial<typeof productionOrders.$inferInsert>,
) {
  await tx
    .update(productionOrders)
    .set({ ...changes, updatedAt: new Date() })
    .where(eq(productionOrders.id, id));
}

export async function updateOrderItem(
  tx: Tx,
  id: string,
  changes: Partial<typeof productionOrderItems.$inferInsert>,
) {
  await tx.update(productionOrderItems).set(changes).where(eq(productionOrderItems.id, id));
}

export async function insertOrderItems(
  tx: Tx,
  items: (typeof productionOrderItems.$inferInsert)[],
) {
  if (items.length) await tx.insert(productionOrderItems).values(items);
}

export function orderItemsOf(database: DbOrTx, orderIds: readonly string[]) {
  if (orderIds.length === 0) return Promise.resolve([] as OrderItemRow[]);
  return database
    .select()
    .from(productionOrderItems)
    .where(inArray(productionOrderItems.orderId, [...new Set(orderIds)]))
    .orderBy(productionOrderItems.orderId, productionOrderItems.lineNo);
}

export function listOrders(
  database: DbOrTx,
  where: SQL | undefined,
  order: SQL[],
  window: Window | null,
) {
  const base = database
    .select()
    .from(productionOrders)
    .where(where)
    .orderBy(...order);
  return page(
    window ? base.limit(window.limit).offset(window.offset) : base,
    database
      .select({ total: sql<number>`count(*)::int` })
      .from(productionOrders)
      .where(where),
  );
}

/** Output still to come for a date per output SKU (planned and in-progress orders). */
export async function plannedOutput(
  database: DbOrTx,
  branchId: string,
  date: string,
): Promise<Map<string, number>> {
  const rows = await database
    .select({
      variantId: productionOrders.outputVariantId,
      qty: sql<string>`sum(${productionOrders.plannedQtyMilli})::text`,
    })
    .from(productionOrders)
    .where(
      and(
        eq(productionOrders.branchId, branchId),
        eq(productionOrders.plannedDate, date),
        inArray(productionOrders.status, ["planned", "in_progress"]),
      ),
    )
    .groupBy(productionOrders.outputVariantId);
  return new Map(rows.map((row) => [row.variantId, Number(row.qty)]));
}

/** Net sales (sales less returns) per SKU and business date over a window. */
export async function dailySales(
  database: DbOrTx,
  branchId: string,
  variantIds: readonly string[],
  from: string,
  to: string,
): Promise<Map<string, Map<string, number>>> {
  const result = new Map<string, Map<string, number>>();
  if (variantIds.length === 0) return result;
  const rows = await database.execute<{ variant_id: string; day: string; sold: string }>(sql`
    select m.variant_id, m.business_date::text as day, (-sum(m.qty_milli))::text as sold
    from stock_movements m
    where m.branch_id = ${branchId}::uuid
      and m.variant_id in (${sql.join(
        [...new Set(variantIds)].map((id) => sql`${id}::uuid`),
        sql`, `,
      )})
      and m.type in ('sale', 'sale_return')
      and m.business_date between ${from}::date and ${to}::date
    group by m.variant_id, m.business_date`);
  for (const row of rows.rows) {
    const days = result.get(row.variant_id) ?? new Map<string, number>();
    days.set(row.day, Number(row.sold));
    result.set(row.variant_id, days);
  }
  return result;
}

/** The submitted Mushak-4.3 declaration in force for an output at a branch, with its inputs. */
export async function declarationInForce(
  database: DbOrTx,
  branchId: string,
  outputVariantId: string,
) {
  const [row] = await database
    .select()
    .from(vatCoefficients)
    .where(
      and(
        eq(vatCoefficients.branchId, branchId),
        eq(vatCoefficients.outputVariantId, outputVariantId),
        eq(vatCoefficients.status, "submitted"),
      ),
    );
  if (!row) return undefined;
  const inputs = await database
    .select()
    .from(vatCoefficientInputs)
    .where(eq(vatCoefficientInputs.coefficientId, row.id));
  return { declaration: row, inputs };
}

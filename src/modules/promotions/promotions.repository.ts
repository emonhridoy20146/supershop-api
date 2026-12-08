import type { PromotionStatus, PromotionTarget, PromotionTargetType } from "@supershop/shared";
import { and, asc, desc, eq, ilike, inArray, sql, type SQL } from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import {
  branches,
  brands,
  categories,
  coupons,
  customerGroups,
  products,
  promotionBranches,
  promotions,
  promotionTargets,
  salePromotions,
  promotionFunders,
  suppliers,
  tiers,
  users,
  variants,
} from "../../db/schema";
import { newId } from "../../lib/ids";
import { likePattern, pageWindow } from "../../lib/pagination";

export type PromotionRow = typeof promotions.$inferSelect;

export async function findPromotion(
  database: DbOrTx,
  id: string,
): Promise<PromotionRow | undefined> {
  const [row] = await database.select().from(promotions).where(eq(promotions.id, id));
  return row;
}

export async function lockPromotion(tx: Tx, id: string): Promise<PromotionRow | undefined> {
  const [row] = await tx.select().from(promotions).where(eq(promotions.id, id)).for("update");
  return row;
}

export async function insertPromotion(
  tx: Tx,
  row: typeof promotions.$inferInsert,
): Promise<PromotionRow> {
  const [promotion] = await tx.insert(promotions).values(row).returning();
  if (!promotion) throw new Error("promotion insert returned nothing");
  return promotion;
}

export async function updatePromotion(
  tx: Tx,
  id: string,
  values: Partial<typeof promotions.$inferInsert>,
): Promise<PromotionRow> {
  const [promotion] = await tx
    .update(promotions)
    .set(values)
    .where(eq(promotions.id, id))
    .returning();
  if (!promotion) throw new Error("promotion update returned nothing");
  return promotion;
}

// ---------------------------------------------------------------------------------------------
// Branches and targets

export function branchesOf(database: DbOrTx, promotionIds: readonly string[]) {
  if (promotionIds.length === 0) return Promise.resolve([]);
  return database
    .select({
      promotionId: promotionBranches.promotionId,
      id: branches.id,
      code: branches.code,
      name: branches.name,
    })
    .from(promotionBranches)
    .innerJoin(branches, eq(branches.id, promotionBranches.branchId))
    .where(inArray(promotionBranches.promotionId, [...promotionIds]))
    .orderBy(asc(branches.code));
}

export function targetsOf(database: DbOrTx, promotionIds: readonly string[]) {
  if (promotionIds.length === 0) return Promise.resolve([]);
  return database
    .select({
      promotionId: promotionTargets.promotionId,
      targetType: promotionTargets.targetType,
      targetId: promotionTargets.targetId,
      isExclusion: promotionTargets.isExclusion,
    })
    .from(promotionTargets)
    .where(inArray(promotionTargets.promotionId, [...promotionIds]))
    .orderBy(asc(promotionTargets.targetType), asc(promotionTargets.targetId));
}

export async function replaceBranches(
  tx: Tx,
  promotionId: string,
  branchIds: readonly string[],
): Promise<void> {
  await tx.delete(promotionBranches).where(eq(promotionBranches.promotionId, promotionId));
  if (branchIds.length === 0) return;
  await tx
    .insert(promotionBranches)
    .values(branchIds.map((branchId) => ({ id: newId(), promotionId, branchId })));
}

export async function replaceTargets(
  tx: Tx,
  promotionId: string,
  targets: readonly PromotionTarget[],
  exclusions: readonly PromotionTarget[],
): Promise<void> {
  await tx.delete(promotionTargets).where(eq(promotionTargets.promotionId, promotionId));
  const rows = [
    ...targets.map((target) => ({ target, isExclusion: false })),
    ...exclusions.map((target) => ({ target, isExclusion: true })),
  ];
  if (rows.length === 0) return;
  await tx.insert(promotionTargets).values(
    rows.map(({ target, isExclusion }) => ({
      id: newId(),
      promotionId,
      targetType: target.type,
      targetId: target.id,
      isExclusion,
    })),
  );
}

/** Display names of targets, by `type:id`. */
export async function targetNames(
  database: DbOrTx,
  targets: readonly { readonly type: PromotionTargetType; readonly id: string }[],
): Promise<Map<string, string>> {
  const ids = (type: PromotionTargetType) => [
    ...new Set(targets.filter((t) => t.type === type).map((t) => t.id)),
  ];
  const names = new Map<string, string>();
  const variantIds = ids("variant");
  const productIds = ids("product");
  const categoryIds = ids("category");
  const brandIds = ids("brand");
  // Sequential: `database` may be a transaction, which runs one query at a time.
  const variantRows =
    variantIds.length === 0
      ? []
      : await database
          .select({
            id: variants.id,
            name: sql<string>`${variants.sku} || ' · ' || ${variants.name}`,
          })
          .from(variants)
          .where(inArray(variants.id, variantIds));
  const productRows =
    productIds.length === 0
      ? []
      : await database
          .select({ id: products.id, name: products.name })
          .from(products)
          .where(inArray(products.id, productIds));
  const categoryRows =
    categoryIds.length === 0
      ? []
      : await database
          .select({ id: categories.id, name: categories.name })
          .from(categories)
          .where(inArray(categories.id, categoryIds));
  const brandRows =
    brandIds.length === 0
      ? []
      : await database
          .select({ id: brands.id, name: brands.name })
          .from(brands)
          .where(inArray(brands.id, brandIds));

  for (const row of variantRows) names.set(`variant:${row.id}`, row.name);
  for (const row of productRows) names.set(`product:${row.id}`, row.name);
  for (const row of categoryRows) names.set(`category:${row.id}`, row.name);
  for (const row of brandRows) names.set(`brand:${row.id}`, row.name);
  return names;
}

// ---------------------------------------------------------------------------------------------
// Reference checks

/** Which of these targets exist, by `type:id`. */
export async function existingTargets(
  database: DbOrTx,
  targets: readonly { readonly type: PromotionTargetType; readonly id: string }[],
): Promise<Set<string>> {
  return new Set((await targetNames(database, targets)).keys());
}

/**
 * The variants and products among these direct targets that are infant formula (PRC-18). A
 * category or brand target is allowed: the engine never discounts restricted items.
 */
export async function infantFormulaTargets(
  database: DbOrTx,
  targets: readonly { readonly type: PromotionTargetType; readonly id: string }[],
): Promise<string[]> {
  const variantIds = targets.filter((t) => t.type === "variant").map((t) => t.id);
  const productIds = targets.filter((t) => t.type === "product").map((t) => t.id);
  if (variantIds.length === 0 && productIds.length === 0) return [];
  const conditions: SQL[] = [];
  if (variantIds.length > 0) conditions.push(inArray(variants.id, variantIds));
  if (productIds.length > 0) conditions.push(inArray(products.id, productIds));
  const rows = await database
    .select({ variantId: variants.id, productId: products.id, sku: variants.sku })
    .from(variants)
    .innerJoin(products, eq(products.id, variants.productId))
    .where(
      and(
        eq(products.restrictedClass, "infant_formula"),
        sql`(${sql.join(conditions, sql` or `)})`,
      ),
    );
  return [...new Set(rows.map((row) => row.sku))].sort();
}

export async function activeBranchIds(
  database: DbOrTx,
  ids: readonly string[],
): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const rows = await database
    .select({ id: branches.id })
    .from(branches)
    .where(and(inArray(branches.id, [...ids]), eq(branches.isActive, true)));
  return new Set(rows.map((row) => row.id));
}

export async function activeCustomerGroupIds(
  database: DbOrTx,
  ids: readonly string[],
): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const rows = await database
    .select({ id: customerGroups.id })
    .from(customerGroups)
    .where(and(inArray(customerGroups.id, [...ids]), eq(customerGroups.isActive, true)));
  return new Set(rows.map((row) => row.id));
}

/** MKT-01: tiers a promotion may be limited to (tier pricing). */
export async function activeTierIds(
  database: DbOrTx,
  ids: readonly string[],
): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const rows = await database
    .select({ id: tiers.id })
    .from(tiers)
    .where(and(inArray(tiers.id, [...ids]), eq(tiers.isActive, true)));
  return new Set(rows.map((row) => row.id));
}

export async function funderExists(
  database: DbOrTx,
  source: "supplier" | "brand" | "bank" | "mfs",
  id: string,
): Promise<boolean> {
  if (source === "bank" || source === "mfs") {
    const [funder] = await database
      .select({ id: promotionFunders.id })
      .from(promotionFunders)
      .where(
        and(
          eq(promotionFunders.id, id),
          eq(promotionFunders.kind, source),
          eq(promotionFunders.isActive, true),
        ),
      );
    return funder !== undefined;
  }
  const table = source === "supplier" ? suppliers : brands;
  const [row] = await database.select({ id: table.id }).from(table).where(eq(table.id, id));
  return row !== undefined;
}

// ---------------------------------------------------------------------------------------------
// Coupons and usage

export async function couponCounts(
  database: DbOrTx,
  promotionIds: readonly string[],
  activeOnly = false,
): Promise<Map<string, number>> {
  if (promotionIds.length === 0) return new Map();
  const rows = await database
    .select({ promotionId: coupons.promotionId, count: sql<number>`count(*)::int` })
    .from(coupons)
    .where(
      and(
        inArray(coupons.promotionId, [...promotionIds]),
        activeOnly ? eq(coupons.isActive, true) : undefined,
      ),
    )
    .groupBy(coupons.promotionId);
  return new Map(rows.map((row) => [row.promotionId, row.count]));
}

/** Counted uses and discount given (voided sales give theirs back). */
export async function usage(
  database: DbOrTx,
  promotionIds: readonly string[],
): Promise<Map<string, { uses: number; discountPaisa: number }>> {
  if (promotionIds.length === 0) return new Map();
  const rows = await database
    .select({
      promotionId: salePromotions.promotionId,
      uses: sql<number>`count(*)::int`,
      discountPaisa: sql<string>`coalesce(sum(${salePromotions.discountPaisa}), 0)::text`,
    })
    .from(salePromotions)
    .where(
      and(
        inArray(salePromotions.promotionId, [...promotionIds]),
        eq(salePromotions.isCounted, true),
      ),
    )
    .groupBy(salePromotions.promotionId);
  return new Map(
    rows.map((row) => [
      row.promotionId,
      { uses: row.uses, discountPaisa: Number(row.discountPaisa) },
    ]),
  );
}

export async function userNames(
  database: DbOrTx,
  ids: readonly (string | null)[],
): Promise<Map<string, string>> {
  const wanted = [...new Set(ids.filter((id): id is string => id !== null))];
  if (wanted.length === 0) return new Map();
  const rows = await database
    .select({ id: users.id, name: users.name })
    .from(users)
    .where(inArray(users.id, wanted));
  return new Map(rows.map((row) => [row.id, row.name]));
}

// ---------------------------------------------------------------------------------------------
// List

export interface PromotionListFilters {
  readonly status: PromotionStatus | "all";
  readonly type?: PromotionRow["type"] | undefined;
  readonly branchId?: string | undefined;
  readonly variantId?: string | undefined;
  readonly couponOnly?: boolean | undefined;
  readonly q?: string | undefined;
  /** Branch-scoped readers see company-wide promotions and those of their branches. */
  readonly visibleBranchIds: readonly string[] | "all";
}

function statusCondition(status: PromotionStatus, now: Date): SQL {
  switch (status) {
    case "inactive":
      return sql`not ${promotions.isActive}`;
    case "scheduled":
      return sql`${promotions.isActive} and ${promotions.startsAt} > ${now}`;
    case "ended":
      return sql`${promotions.isActive} and ${promotions.endsAt} <= ${now}`;
    case "running":
      return sql`${promotions.isActive} and ${promotions.startsAt} <= ${now} and (${promotions.endsAt} is null or ${promotions.endsAt} > ${now})`;
  }
}

/** Company-wide (no branch rows) or listing one of these branches. */
function branchCondition(branchIds: readonly string[]): SQL {
  const noBranches = sql`not exists (select 1 from ${promotionBranches} pb where pb.promotion_id = ${promotions.id})`;
  if (branchIds.length === 0) return noBranches;
  return sql`(${noBranches} or exists (select 1 from ${promotionBranches} pb where pb.promotion_id = ${promotions.id} and pb.branch_id in (${sql.join(
    branchIds.map((id) => sql`${id}::uuid`),
    sql`, `,
  )})))`;
}

/**
 * Promotions that can touch the SKU: through a target (the SKU, its product, brand, or its
 * category or one above), all items, or a bundle component / reward target in the config —
 * and not excluded (PRC-17).
 */
function variantCondition(variantId: string): SQL {
  const facts = sql`(select v.id as variant_id, v.product_id, p.brand_id, c1.id as c1, c1.parent_id as c2, c2.parent_id as c3
    from ${variants} v join ${products} p on p.id = v.product_id
    join ${categories} c1 on c1.id = p.category_id left join ${categories} c2 on c2.id = c1.parent_id
    where v.id = ${variantId}::uuid)`;
  const matches = (type: string, id: string) =>
    sql.raw(`((${type} = 'variant' and ${id} = f.variant_id) or (${type} = 'product' and ${id} = f.product_id)
      or (${type} = 'brand' and ${id} = f.brand_id) or (${type} = 'category' and ${id} in (f.c1, f.c2, f.c3)))`);
  const targetHit = (exclusion: boolean) =>
    sql`exists (select 1 from ${promotionTargets} t, ${facts} f where t.promotion_id = ${promotions.id}
      and t.is_exclusion = ${exclusion} and ${matches("t.target_type::text", "t.target_id")})`;
  const configHit = sql`exists (select 1 from jsonb_array_elements(
      coalesce(${promotions.config} -> 'components', '[]'::jsonb) || coalesce(${promotions.config} -> 'rewardTargets', '[]'::jsonb)) e,
      ${facts} f
    where ${matches("coalesce(e -> 'target', e) ->> 'type'", "(coalesce(e -> 'target', e) ->> 'id')::uuid")})`;
  return sql`((${promotions.appliesToAll} or ${targetHit(false)} or ${configHit}) and not ${targetHit(true)})`;
}

export async function listPromotions(
  database: DbOrTx,
  filters: PromotionListFilters,
  page: {
    readonly page: number;
    readonly pageSize: number;
    readonly sort: {
      readonly field: "name" | "startsAt" | "endsAt" | "priority" | "createdAt";
      readonly direction: "asc" | "desc";
    };
  },
  now: Date,
): Promise<{ rows: PromotionRow[]; total: number }> {
  const where = and(
    filters.status === "all" ? undefined : statusCondition(filters.status, now),
    filters.type ? eq(promotions.type, filters.type) : undefined,
    filters.couponOnly === undefined ? undefined : eq(promotions.couponOnly, filters.couponOnly),
    filters.q ? ilike(promotions.name, likePattern(filters.q)) : undefined,
    filters.branchId ? branchCondition([filters.branchId]) : undefined,
    filters.visibleBranchIds === "all" ? undefined : branchCondition(filters.visibleBranchIds),
    filters.variantId ? variantCondition(filters.variantId) : undefined,
  );
  const column = {
    name: promotions.name,
    startsAt: promotions.startsAt,
    endsAt: promotions.endsAt,
    priority: promotions.priority,
    createdAt: promotions.createdAt,
  }[page.sort.field];
  const order = page.sort.direction === "asc" ? asc(column) : desc(column);
  const { limit, offset } = pageWindow(page);
  const [rows, [count]] = await Promise.all([
    database
      .select()
      .from(promotions)
      .where(where)
      .orderBy(sql`${order} nulls last`, asc(promotions.id))
      .limit(limit)
      .offset(offset),
    database
      .select({ total: sql<number>`count(*)::int` })
      .from(promotions)
      .where(where),
  ]);
  return { rows, total: count?.total ?? 0 };
}

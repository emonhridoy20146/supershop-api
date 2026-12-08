import { and, asc, desc, eq, gt, inArray, isNull, lte, or, sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { DbOrTx } from "../../db/client";
import {
  barcodes,
  branches,
  businessCustomers,
  bundleComponents,
  categories,
  coupons,
  creditAccounts,
  customerGroups,
  customerPoints,
  customers,
  customerTiers,
  governmentPrices,
  locations,
  priceListItems,
  priceLists,
  priceTiers,
  products,
  promotionBranches,
  promotions,
  promotionTargets,
  purchaseLimits,
  roles,
  saleItems,
  salePromotions,
  sales,
  settings,
  stockBatches,
  stockLevels,
  tiers,
  units,
  userRoles,
  variantBranch,
  variants,
  priceGroupPrices,
} from "../../db/schema";
import { sellerIdentity } from "../org/seller-identity";

const parent = alias(categories, "parent_category");
const grandparent = alias(categories, "grandparent_category");

/** Sellable SKUs at the branch (not unlisted there), with their category chain. */
export function items(database: DbOrTx, branchId: string, variantIds: readonly string[] | "all") {
  const scope: SQL | undefined =
    variantIds === "all" ? undefined : inArray(variants.id, [...variantIds]);
  return database
    .select({
      variantId: variants.id,
      productId: products.id,
      sku: variants.sku,
      name: variants.name,
      variantStatus: variants.status,
      productStatus: products.status,
      categoryId: products.categoryId,
      parentId: parent.id,
      grandparentId: grandparent.id,
      pointsExcluded: sql<boolean>`(${categories.pointsExcluded} or coalesce(${parent.pointsExcluded}, false) or coalesce(${grandparent.pointsExcluded}, false))`,
      promotionExcluded: sql<boolean>`(${products.promotionExcluded} or ${categories.promotionExcluded} or coalesce(${parent.promotionExcluded}, false) or coalesce(${grandparent.promotionExcluded}, false))`,
      brandId: products.brandId,
      saleType: products.saleType,
      trackSerial: products.trackSerial,
      warrantyMonths: products.warrantyMonths,
      vatRateBp: products.vatRateBp,
      vatExempt: products.vatExempt,
      restrictedClass: products.restrictedClass,
      drugClass: products.drugClass,
      basePricePaisa: variants.pricePaisa,
      mrpPaisa: variants.mrpPaisa,
      branchPricePaisa: variantBranch.pricePaisa,
      unitCode: units.code,
      scaleCode: variants.scaleCode,
      contentCount: variants.contentCount,
    })
    .from(variants)
    .innerJoin(products, eq(products.id, variants.productId))
    .innerJoin(units, eq(units.id, products.baseUnitId))
    .innerJoin(categories, eq(categories.id, products.categoryId))
    .leftJoin(parent, eq(parent.id, categories.parentId))
    .leftJoin(grandparent, eq(grandparent.id, parent.parentId))
    .leftJoin(
      variantBranch,
      and(eq(variantBranch.variantId, variants.id), eq(variantBranch.branchId, branchId)),
    )
    .where(and(scope, or(isNull(variantBranch.isListed), eq(variantBranch.isListed, true))))
    .orderBy(asc(variants.sku));
}

export function barcodesOf(database: DbOrTx, variantIds: readonly string[]) {
  if (variantIds.length === 0) return Promise.resolve([]);
  return database
    .select({
      variantId: barcodes.variantId,
      code: barcodes.code,
      packQtyMilli: barcodes.packQtyMilli,
    })
    .from(barcodes)
    .where(and(inArray(barcodes.variantId, [...variantIds]), eq(barcodes.isActive, true)))
    .orderBy(desc(barcodes.isPrimary), asc(barcodes.code));
}

export function tiersOf(database: DbOrTx, variantIds: readonly string[]) {
  if (variantIds.length === 0) return Promise.resolve([]);
  return database
    .select({
      variantId: priceTiers.variantId,
      minQtyMilli: priceTiers.minQtyMilli,
      pricePaisa: priceTiers.pricePaisa,
    })
    .from(priceTiers)
    .where(and(inArray(priceTiers.variantId, [...variantIds]), eq(priceTiers.isActive, true)))
    .orderBy(asc(priceTiers.minQtyMilli));
}

/** The government maximum in force on `today` per SKU (the latest active row from that date). */
export function governmentMaxima(database: DbOrTx, variantIds: readonly string[], today: string) {
  if (variantIds.length === 0) return Promise.resolve([]);
  return database
    .selectDistinctOn([governmentPrices.variantId], {
      variantId: governmentPrices.variantId,
      maxPricePaisa: governmentPrices.maxPricePaisa,
    })
    .from(governmentPrices)
    .where(
      and(
        inArray(governmentPrices.variantId, [...variantIds]),
        eq(governmentPrices.isActive, true),
        lte(governmentPrices.effectiveFrom, today),
      ),
    )
    .orderBy(governmentPrices.variantId, desc(governmentPrices.effectiveFrom));
}

/** Active purchase limits; a branch's own row wins over the company-wide one. */
export function purchaseLimitsOf(
  database: DbOrTx,
  variantIds: readonly string[],
  branchId: string,
) {
  if (variantIds.length === 0) return Promise.resolve([]);
  return database
    .select({
      variantId: purchaseLimits.variantId,
      branchId: purchaseLimits.branchId,
      limitMilli: purchaseLimits.limitMilli,
      period: purchaseLimits.period,
    })
    .from(purchaseLimits)
    .where(
      and(
        inArray(purchaseLimits.variantId, [...variantIds]),
        eq(purchaseLimits.isActive, true),
        or(isNull(purchaseLimits.branchId), eq(purchaseLimits.branchId, branchId)),
      ),
    );
}

export function bundlesOf(database: DbOrTx, variantIds: readonly string[]) {
  if (variantIds.length === 0) return Promise.resolve([]);
  return database
    .select({
      bundleVariantId: bundleComponents.bundleVariantId,
      componentVariantId: bundleComponents.componentVariantId,
      qtyMilli: bundleComponents.qtyMilli,
    })
    .from(bundleComponents)
    .where(
      and(
        inArray(bundleComponents.bundleVariantId, [...variantIds]),
        eq(bundleComponents.isActive, true),
      ),
    );
}

/** Batches with stock at the branch's sellable locations (expiry and batch MRP, CAT-18). */
export function sellableBatches(database: DbOrTx, variantIds: readonly string[], branchId: string) {
  if (variantIds.length === 0) return Promise.resolve([]);
  return database
    .selectDistinct({
      variantId: stockBatches.variantId,
      batchId: stockBatches.id,
      expiryDate: stockBatches.expiryDate,
      mrpPaisa: stockBatches.mrpPaisa,
    })
    .from(stockLevels)
    .innerJoin(stockBatches, eq(stockBatches.id, stockLevels.batchId))
    .innerJoin(locations, eq(locations.id, stockLevels.locationId))
    .where(
      and(
        inArray(stockLevels.variantId, [...variantIds]),
        eq(stockLevels.branchId, branchId),
        eq(locations.isSellable, true),
        gt(stockLevels.qtyMilli, 0),
      ),
    );
}

export function onHand(database: DbOrTx, variantIds: readonly string[], branchId: string) {
  if (variantIds.length === 0) return Promise.resolve([]);
  return database
    .select({
      variantId: stockLevels.variantId,
      qtyMilli: sql<string>`sum(${stockLevels.qtyMilli})::text`,
    })
    .from(stockLevels)
    .innerJoin(locations, eq(locations.id, stockLevels.locationId))
    .where(
      and(
        inArray(stockLevels.variantId, [...variantIds]),
        eq(stockLevels.branchId, branchId),
        eq(locations.isSellable, true),
      ),
    )
    .groupBy(stockLevels.variantId);
}

// ---------------------------------------------------------------------------------------------
// Promotions and coupons

/** Active promotions of the branch that have not ended and start before `until`. */
export function promotionsFor(database: DbOrTx, branchId: string, now: Date, until: Date) {
  return database
    .select()
    .from(promotions)
    .where(
      and(
        eq(promotions.isActive, true),
        lte(promotions.startsAt, until),
        or(isNull(promotions.endsAt), gt(promotions.endsAt, now)),
        sql`(not exists (select 1 from ${promotionBranches} pb where pb.promotion_id = ${promotions.id})
          or exists (select 1 from ${promotionBranches} pb where pb.promotion_id = ${promotions.id} and pb.branch_id = ${branchId}))`,
      ),
    )
    .orderBy(asc(promotions.id));
}

export function promotionScope(database: DbOrTx, promotionIds: readonly string[]) {
  if (promotionIds.length === 0) return Promise.resolve({ branches: [], targets: [] });
  return (async () => ({
    branches: await database
      .select({ promotionId: promotionBranches.promotionId, branchId: promotionBranches.branchId })
      .from(promotionBranches)
      .where(inArray(promotionBranches.promotionId, [...promotionIds])),
    targets: await database
      .select({
        promotionId: promotionTargets.promotionId,
        type: promotionTargets.targetType,
        id: promotionTargets.targetId,
        isExclusion: promotionTargets.isExclusion,
      })
      .from(promotionTargets)
      .where(inArray(promotionTargets.promotionId, [...promotionIds]))
      .orderBy(asc(promotionTargets.targetType), asc(promotionTargets.targetId)),
  }))();
}

/** Counted uses and discount per promotion, overall or for one customer. */
export function promotionUsage(
  database: DbOrTx,
  promotionIds: readonly string[],
  customerId?: string,
) {
  if (promotionIds.length === 0) return Promise.resolve([]);
  return database
    .select({
      promotionId: salePromotions.promotionId,
      uses: sql<number>`count(*)::int`,
      discountPaisa: sql<string>`coalesce(sum(${salePromotions.discountPaisa}), 0)::text`,
      fundedPaisa: sql<string>`coalesce(sum(${salePromotions.fundedPaisa}), 0)::text`,
    })
    .from(salePromotions)
    .where(
      and(
        inArray(salePromotions.promotionId, [...promotionIds]),
        eq(salePromotions.isCounted, true),
        customerId ? eq(salePromotions.customerId, customerId) : undefined,
      ),
    )
    .groupBy(salePromotions.promotionId);
}

export function couponsByCode(database: DbOrTx, codes: readonly string[]) {
  if (codes.length === 0) return Promise.resolve([]);
  return database
    .select()
    .from(coupons)
    .where(inArray(coupons.code, [...codes]));
}

export async function couponUsesBy(
  database: DbOrTx,
  couponIds: readonly string[],
  customerId: string,
): Promise<Map<string, number>> {
  if (couponIds.length === 0) return new Map();
  const rows = await database
    .select({ couponId: salePromotions.couponId, uses: sql<number>`count(*)::int` })
    .from(salePromotions)
    .where(
      and(
        inArray(salePromotions.couponId, [...couponIds]),
        eq(salePromotions.customerId, customerId),
        eq(salePromotions.isCounted, true),
      ),
    )
    .groupBy(salePromotions.couponId);
  return new Map(rows.flatMap((row) => (row.couponId ? [[row.couponId, row.uses] as const] : [])));
}

// ---------------------------------------------------------------------------------------------
// Customer, rules, version

export async function customerFacts(database: DbOrTx, customerId: string) {
  const [row] = await database
    .select({
      id: customers.id,
      isActive: customers.isActive,
      groupId: customers.groupId,
      groupActive: customerGroups.isActive,
      groupDiscountBp: customerGroups.discountBp,
      pointsBalance: customerPoints.balance,
      creditStatus: creditAccounts.status,
      creditLimitPaisa: creditAccounts.limitPaisa,
      creditBalancePaisa: creditAccounts.balancePaisa,
      creditBranchIds: creditAccounts.allowedBranchIds,
      creditChannels: creditAccounts.allowedChannels,
      tierId: customerTiers.tierId,
      tierValidUntil: customerTiers.validUntil,
      tierActive: tiers.isActive,
      tierEarnMultiplierBp: tiers.earnMultiplierBp,
      businessStatus: businessCustomers.status,
      priceListId: businessCustomers.priceListId,
    })
    .from(customers)
    .leftJoin(customerGroups, eq(customerGroups.id, customers.groupId))
    .leftJoin(customerPoints, eq(customerPoints.customerId, customers.id))
    .leftJoin(creditAccounts, eq(creditAccounts.customerId, customers.id))
    .leftJoin(customerTiers, eq(customerTiers.customerId, customers.id))
    .leftJoin(tiers, eq(tiers.id, customerTiers.tierId))
    .leftJoin(businessCustomers, eq(businessCustomers.customerId, customers.id))
    .where(eq(customers.id, customerId));
  return row;
}

/** The price list in force today (active, in its dates), or none. */
export async function livePriceList(
  database: DbOrTx,
  priceListId: string,
  today: string,
): Promise<string | null> {
  const [row] = await database
    .select({ id: priceLists.id })
    .from(priceLists)
    .where(
      and(
        eq(priceLists.id, priceListId),
        eq(priceLists.isActive, true),
        or(isNull(priceLists.validFrom), lte(priceLists.validFrom, today)),
        or(isNull(priceLists.validTo), sql`${priceLists.validTo} >= ${today}`),
      ),
    );
  return row?.id ?? null;
}

/** B2B-02: contract prices of the SKUs from every price list in force today. */
export function contractPrices(
  database: DbOrTx,
  variantIds: readonly string[] | "all",
  today: string,
) {
  if (variantIds !== "all" && variantIds.length === 0) return Promise.resolve([]);
  return database
    .select({
      variantId: priceListItems.variantId,
      priceListId: priceListItems.priceListId,
      minQtyMilli: priceListItems.minQtyMilli,
      pricePaisa: priceListItems.pricePaisa,
    })
    .from(priceListItems)
    .innerJoin(priceLists, eq(priceLists.id, priceListItems.priceListId))
    .where(
      and(
        variantIds === "all" ? undefined : inArray(priceListItems.variantId, [...variantIds]),
        eq(priceLists.isActive, true),
        or(isNull(priceLists.validFrom), lte(priceLists.validFrom, today)),
        or(isNull(priceLists.validTo), sql`${priceLists.validTo} >= ${today}`),
      ),
    )
    .orderBy(asc(priceListItems.variantId), asc(priceListItems.minQtyMilli));
}

/** What the customer bought of each SKU from `fromDate` (completed sales, returns taken off). */
export function purchasedSince(
  database: DbOrTx,
  customerId: string,
  variantIds: readonly string[],
  fromDate: string,
) {
  if (variantIds.length === 0) return Promise.resolve([]);
  return database
    .select({
      variantId: saleItems.variantId,
      qtyMilli: sql<string>`coalesce(sum(${saleItems.qtyMilli} - ${saleItems.returnedMilli}), 0)::text`,
    })
    .from(saleItems)
    .innerJoin(sales, and(eq(sales.id, saleItems.saleId), eq(sales.soldAt, saleItems.soldAt)))
    .where(
      and(
        eq(sales.customerId, customerId),
        eq(sales.status, "completed"),
        sql`${sales.businessDate} >= ${fromDate}`,
        inArray(saleItems.variantId, [...variantIds]),
      ),
    )
    .groupBy(saleItems.variantId);
}

/** ORG-13: VAT registration of the legal entity the branch trades under. */
export async function vatRegistered(database: DbOrTx, branchId: string): Promise<boolean> {
  return (await sellerIdentity(database, branchId)).vatRegistered;
}

/** The most generous discount limits among the user's active roles (D-068). */
export async function discountLimitsOf(database: DbOrTx, userId: string) {
  const [row] = await database
    .select({
      lineBp: sql<number>`coalesce(max(${roles.maxLineDiscountBp}), 0)::int`,
      billBp: sql<number>`coalesce(max(${roles.maxBillDiscountBp}), 0)::int`,
      linePaisa: sql<string | null>`max(${roles.maxLineDiscountPaisa})::text`,
      billPaisa: sql<string | null>`max(${roles.maxBillDiscountPaisa})::text`,
      unlimitedLine: sql<boolean>`bool_or(${roles.maxLineDiscountBp} > 0 and ${roles.maxLineDiscountPaisa} is null)`,
      unlimitedBill: sql<boolean>`bool_or(${roles.maxBillDiscountBp} > 0 and ${roles.maxBillDiscountPaisa} is null)`,
    })
    .from(userRoles)
    .innerJoin(roles, eq(roles.id, userRoles.roleId))
    .where(and(eq(userRoles.userId, userId), eq(roles.isActive, true)));
  return row;
}

/** The highest change-feed version among everything the catalog snapshot is built from. */
export async function catalogVersion(database: DbOrTx): Promise<string> {
  const tables = [
    branches,
    variants,
    products,
    categories,
    barcodes,
    variantBranch,
    priceGroupPrices,
    priceTiers,
    governmentPrices,
    purchaseLimits,
    bundleComponents,
    promotions,
    settings,
    roles,
  ] as const;
  const parts = tables.map((table) => sql`select max(${table.syncVersion}) as v from ${table}`);
  const result = await database.execute<{ v: string | null }>(
    sql`select max(v)::text as v from (${sql.join(parts, sql` union all `)}) versions`,
  );
  return result.rows[0]?.v ?? "0";
}

/** Every active purchase limit that applies at the branch (a branch row wins). */
export async function branchPurchaseLimits(database: DbOrTx, branchId: string) {
  const rows = await database
    .select({
      variantId: purchaseLimits.variantId,
      branchId: purchaseLimits.branchId,
      period: purchaseLimits.period,
    })
    .from(purchaseLimits)
    .where(
      and(
        eq(purchaseLimits.isActive, true),
        or(isNull(purchaseLimits.branchId), eq(purchaseLimits.branchId, branchId)),
      ),
    );
  const byVariant = new Map<string, (typeof rows)[number]>();
  for (const row of rows) {
    const seen = byVariant.get(row.variantId);
    if (!seen || seen.branchId === null) byVariant.set(row.variantId, row);
  }
  return [...byVariant.values()];
}

/** CAT-21: whether the branch is near a school, hospital or playground. */
export async function branchSensitiveSite(database: DbOrTx, branchId: string) {
  const [row] = await database
    .select({ site: branches.nearSensitiveSite })
    .from(branches)
    .where(eq(branches.id, branchId));
  return row?.site ?? null;
}

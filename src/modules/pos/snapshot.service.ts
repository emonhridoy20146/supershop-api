/**
 * The pricing snapshot builder (shared/HANDOFF-pricing.md §3): turns the database into what
 * `priceCart()` needs, so the engine stays free of database logic. The POS data endpoint (3.8)
 * sends the whole branch catalog to a web POS; the sale service (3.9) builds the same rows for
 * just the SKUs of a cart and prices it again on the server.
 */
import {
  discountAllowedByFunderCap,
  addBusinessDays,
  addPaisa,
  tobaccoSaleBlock,
  businessDateOf,
  paisa,
  subtractPaisa,
  type PosCatalogItemDto,
  type PricingCoupon,
  type PricingCustomer,
  type PricingPromotion,
  type PricingRules,
  type ProductStatus,
  type PurchaseLimitPeriod,
  type SaleChannel,
} from "@supershop/shared";
import type { DbOrTx } from "../../db/client";
import { heldCreditOf } from "../credit/credit-ledger.repository";
import { getSetting } from "../org/settings.service";
import { saleBlockFor } from "../pharmacy/pharmacy.service";
import { branchGroupPrices } from "../pricing/price-groups.service";
import { earnsPoints } from "../messaging/consents.service";
import * as snapshotRepository from "./snapshot.repository";

const STATUS_RANK: Readonly<Record<ProductStatus, number>> = {
  active: 0,
  discontinued: 1,
  blocked: 2,
};

function stricter(a: ProductStatus, b: ProductStatus): ProductStatus {
  return STATUS_RANK[a] >= STATUS_RANK[b] ? a : b;
}

export interface ItemsOptions {
  readonly branchId: string;
  /** `all` for the POS catalog; the cart's SKUs for a sale. */
  readonly variantIds: readonly string[] | "all";
  readonly today: string;
  readonly withStock: boolean;
}

/** Engine items (plus barcodes, unit and bundle) for the branch; queries run one after another. */
export async function pricingItems(
  database: DbOrTx,
  options: ItemsOptions,
): Promise<{ items: PosCatalogItemDto[]; limitPeriods: Map<string, PurchaseLimitPeriod> }> {
  const rows = await snapshotRepository.items(database, options.branchId, options.variantIds);
  const ids = rows.map((row) => row.variantId);
  const nearSite = await snapshotRepository.branchSensitiveSite(database, options.branchId);
  const tobaccoMinPack = await getSetting("sales.tobaccoMinPackCount", undefined, database);
  const drugBlock = rows.some((row) => row.drugClass !== null)
    ? await saleBlockFor(database, options.branchId, options.today)
    : null;
  const codes = await snapshotRepository.barcodesOf(database, ids);
  const tiers = await snapshotRepository.tiersOf(database, ids);
  const maxima = await snapshotRepository.governmentMaxima(database, ids, options.today);
  const limits = await snapshotRepository.purchaseLimitsOf(database, ids, options.branchId);
  const bundles = await snapshotRepository.bundlesOf(database, ids);
  const batches = await snapshotRepository.sellableBatches(database, ids, options.branchId);
  const stock = options.withStock
    ? await snapshotRepository.onHand(database, ids, options.branchId)
    : [];
  const groups = await branchGroupPrices(database, options.branchId, ids);
  const contracts = await snapshotRepository.contractPrices(
    database,
    options.variantIds === "all" ? "all" : ids,
    options.today,
  );

  const group = <T extends { variantId: string }>(list: readonly T[]) => {
    const map = new Map<string, T[]>();
    for (const row of list) map.set(row.variantId, [...(map.get(row.variantId) ?? []), row]);
    return map;
  };
  const codesBy = group(codes);
  const tiersBy = group(tiers);
  const batchesBy = group(batches);
  const contractsBy = group(contracts);
  const maximaBy = new Map(maxima.map((row) => [row.variantId, row.maxPricePaisa]));
  const stockBy = new Map(stock.map((row) => [row.variantId, Number(row.qtyMilli)]));
  const bundlesBy = new Map<string, { variantId: string; qtyMilli: number }[]>();
  for (const row of bundles) {
    bundlesBy.set(row.bundleVariantId, [
      ...(bundlesBy.get(row.bundleVariantId) ?? []),
      { variantId: row.componentVariantId, qtyMilli: row.qtyMilli },
    ]);
  }
  const limitPeriods = new Map<string, PurchaseLimitPeriod>();
  const limitBy = new Map<string, number>();
  for (const row of [...limits].sort((a, b) =>
    a.branchId === null ? -1 : b.branchId === null ? 1 : 0,
  )) {
    // Company-wide first, so a branch's own limit overwrites it.
    limitBy.set(row.variantId, row.limitMilli);
    limitPeriods.set(row.variantId, row.period);
  }

  const items = rows.map((row): PosCatalogItemDto => {
    const restricted = row.restrictedClass === "infant_formula";
    const item: PosCatalogItemDto = {
      variantId: row.variantId,
      productId: row.productId,
      sku: row.sku,
      name: row.name,
      categoryIds: [row.categoryId, row.parentId, row.grandparentId].filter(
        (id): id is string => id !== null,
      ),
      brandId: row.brandId,
      saleType: row.saleType,
      status: stricter(row.productStatus, row.variantStatus),
      saleBlockedReason:
        tobaccoSaleBlock(row, nearSite, tobaccoMinPack) ??
        (row.drugClass !== null ? drugBlock : null),
      vatRateBp: row.vatRateBp,
      vatExempt: row.vatExempt,
      basePricePaisa: row.basePricePaisa,
      zonePricePaisa: groups.prices.get(row.variantId) ?? null,
      branchPricePaisa: row.branchPricePaisa,
      mrpPaisa: row.mrpPaisa,
      governmentMaxPricePaisa: maximaBy.get(row.variantId) ?? null,
      tiers: (tiersBy.get(row.variantId) ?? []).map((tier) => ({
        minQtyMilli: tier.minQtyMilli,
        pricePaisa: tier.pricePaisa,
      })),
      groupPrices: [],
      priceListPrices: (contractsBy.get(row.variantId) ?? []).map((price) => ({
        priceListId: price.priceListId,
        minQtyMilli: price.minQtyMilli,
        pricePaisa: price.pricePaisa,
      })),
      promotionExcluded: row.promotionExcluded,
      discountRestricted: restricted,
      pointsExcluded: row.pointsExcluded,
      purchaseLimitMilli: limitBy.get(row.variantId) ?? null,
      batches: (batchesBy.get(row.variantId) ?? []).map((batch) => ({
        batchId: batch.batchId,
        expiryDate: batch.expiryDate,
        mrpPaisa: batch.mrpPaisa,
        markdownPricePaisa: null,
      })),
      barcodes: (codesBy.get(row.variantId) ?? []).map((code) => ({
        code: code.code,
        packQtyMilli: code.packQtyMilli,
      })),
      unitCode: row.unitCode,
      scaleCode: row.scaleCode,
      trackSerial: row.trackSerial,
      warrantyMonths: row.warrantyMonths,
      drugClass: row.drugClass,
      bundle: bundlesBy.has(row.variantId)
        ? { components: bundlesBy.get(row.variantId) ?? [] }
        : null,
    };
    return options.withStock ? { ...item, onHandMilli: stockBy.get(row.variantId) ?? 0 } : item;
  });
  return { items, limitPeriods };
}

/**
 * Promotions of the branch as the engine sees them, with what is left of their budgets and
 * uses — per campaign, and also for the customer when one is given.
 */
export async function pricingPromotions(
  database: DbOrTx,
  options: {
    readonly branchId: string;
    readonly now: Date;
    readonly until: Date;
    readonly customerId?: string | null;
  },
): Promise<PricingPromotion[]> {
  const rows = await snapshotRepository.promotionsFor(
    database,
    options.branchId,
    options.now,
    options.until,
  );
  const ids = rows.map((row) => row.id);
  const scope = await snapshotRepository.promotionScope(database, ids);
  const overall = new Map(
    (await snapshotRepository.promotionUsage(database, ids)).map((row) => [row.promotionId, row]),
  );
  const mine = options.customerId
    ? new Map(
        (await snapshotRepository.promotionUsage(database, ids, options.customerId)).map((row) => [
          row.promotionId,
          row,
        ]),
      )
    : new Map<string, { uses: number; discountPaisa: string; fundedPaisa: string }>();
  return rows.map((row) => {
    const used = overall.get(row.id);
    const usedByMe = mine.get(row.id);
    // Budgets are money, uses are counts; both are left at zero, never below.
    const remaining = (limit: number | null, spent: number) =>
      limit === null ? null : Math.max(0, subtractPaisa(paisa(limit), paisa(spent)));
    const budgets = [
      remaining(row.campaignBudgetPaisa, Number(used?.discountPaisa ?? 0)),
      options.customerId
        ? remaining(row.perCustomerBudgetPaisa, Number(usedByMe?.discountPaisa ?? 0))
        : null,
      // PRC-15 (D-191): the funder's caps limit the discount through the funder's share.
      ...(row.fundingSource === "shop"
        ? []
        : [
            row.funderCampaignCapPaisa === null
              ? null
              : discountAllowedByFunderCap(
                  remaining(row.funderCampaignCapPaisa, Number(used?.fundedPaisa ?? 0)) ?? 0,
                  row.funderShareBp,
                ),
            row.funderPerCustomerCapPaisa === null || !options.customerId
              ? null
              : discountAllowedByFunderCap(
                  remaining(row.funderPerCustomerCapPaisa, Number(usedByMe?.fundedPaisa ?? 0)) ?? 0,
                  row.funderShareBp,
                ),
          ]),
    ].filter((value): value is number => value !== null);
    const uses = [
      remaining(row.maxUses, used?.uses ?? 0),
      options.customerId ? remaining(row.maxUsesPerCustomer, usedByMe?.uses ?? 0) : null,
    ].filter((value): value is number => value !== null);
    const targets = scope.targets.filter((target) => target.promotionId === row.id);
    return {
      id: row.id,
      name: row.name,
      config: row.config,
      startsAt: row.startsAt.toISOString(),
      endsAt: row.endsAt?.toISOString() ?? null,
      schedule: row.schedule,
      priority: row.priority,
      branchIds: scope.branches.filter((b) => b.promotionId === row.id).map((b) => b.branchId),
      channels: row.channels,
      appliesToAll: row.appliesToAll,
      targets: targets.filter((t) => !t.isExclusion).map((t) => ({ type: t.type, id: t.id })),
      exclusions: targets.filter((t) => t.isExclusion).map((t) => ({ type: t.type, id: t.id })),
      eligibility: {
        memberOnly: row.memberOnly,
        customerGroupIds: row.customerGroupIds,
        tierIds: row.tierIds,
      },
      couponOnly: row.couponOnly,
      tender: row.tender,
      maxDiscountPerBillPaisa: row.maxDiscountPerBillPaisa,
      remainingBudgetPaisa: budgets.length === 0 ? null : Math.min(...budgets),
      remainingUses: uses.length === 0 ? null : Math.min(...uses),
      funding: { source: row.fundingSource, funderId: row.funderId, shareBp: row.funderShareBp },
    };
  });
}

/** The entered coupons (unknown codes are left out: the engine reports them). */
export async function pricingCoupons(
  database: DbOrTx,
  codes: readonly string[],
  customerId: string | null,
): Promise<PricingCoupon[]> {
  const rows = await snapshotRepository.couponsByCode(database, codes);
  const mine = customerId
    ? await snapshotRepository.couponUsesBy(
        database,
        rows.map((row) => row.id),
        customerId,
      )
    : new Map<string, number>();
  return rows.map((row) => ({
    code: row.code,
    promotionId: row.promotionId,
    minBillPaisa: row.minBillPaisa,
    validFrom: row.validFrom?.toISOString() ?? null,
    validTo: row.validTo?.toISOString() ?? null,
    isActive: row.isActive,
    remainingUses: row.maxUses === null ? null : Math.max(0, row.maxUses - row.usedCount),
    remainingUsesForCustomer:
      row.maxUsesPerCustomer === null || customerId === null
        ? null
        : Math.max(0, row.maxUsesPerCustomer - (mine.get(row.id) ?? 0)),
    requiresCustomer: row.maxUsesPerCustomer !== null || row.customerId !== null,
    customerId: row.customerId,
  }));
}

/** The first business date of a purchase-limit period that ends `today` (D-075). */
export function periodStart(period: PurchaseLimitPeriod, today: string): string | null {
  switch (period) {
    case "bill":
      return null;
    case "day":
      return today;
    case "week":
      return addBusinessDays(today, -6);
    case "month":
      return `${today.slice(0, 7)}-01`;
  }
}

/** The customer as the engine sees them; null for an unknown or deactivated customer. */
export async function pricingCustomer(
  database: DbOrTx,
  options: {
    readonly customerId: string;
    readonly today: string;
    /** SKUs of the cart that have a purchase limit, with the limit's period. */
    readonly limitPeriods: ReadonlyMap<string, PurchaseLimitPeriod>;
    /** CRD-14: the counter's branch; credit is 0 where the account may not buy. */
    readonly branchId?: string;
    /** CRD-14: where the sale is made (default the counter). */
    readonly channel?: SaleChannel;
  },
): Promise<PricingCustomer | null> {
  const row = await snapshotRepository.customerFacts(database, options.customerId);
  if (!row || !row.isActive) return null;
  // CRD-15: credit held by bills put aside at counters is not available.
  const heldPaisa =
    row.creditStatus === null || row.creditStatus === undefined
      ? 0
      : await heldCreditOf(database, options.customerId);
  const creditHere =
    (options.branchId === undefined ||
      !row.creditBranchIds ||
      row.creditBranchIds.length === 0 ||
      row.creditBranchIds.includes(options.branchId)) &&
    (!row.creditChannels || row.creditChannels.includes(options.channel ?? "pos"));
  const purchasedMilli: Record<string, number> = {};
  const byStart = new Map<string, string[]>();
  for (const [variantId, period] of options.limitPeriods) {
    const start = periodStart(period, options.today);
    if (start === null) continue;
    byStart.set(start, [...(byStart.get(start) ?? []), variantId]);
  }
  for (const [start, variantIds] of byStart) {
    for (const bought of await snapshotRepository.purchasedSince(
      database,
      options.customerId,
      variantIds,
      start,
    )) {
      purchasedMilli[bought.variantId] = Number(bought.qtyMilli);
    }
  }
  const groupActive = row.groupId !== null && row.groupActive === true;
  const creditOpen = row.creditStatus === "active" && creditHere;
  // MKT-01: the tier counts while it is active and has not run out.
  const tierHeld =
    row.tierId !== null &&
    row.tierActive === true &&
    row.tierValidUntil !== null &&
    row.tierValidUntil >= options.today;
  return {
    id: row.id,
    groupId: groupActive ? row.groupId : null,
    groupDiscountBp: groupActive ? (row.groupDiscountBp ?? null) : null,
    tierId: tierHeld ? row.tierId : null,
    earnMultiplierBp: tierHeld ? (row.tierEarnMultiplierBp ?? null) : null,
    // CUS-07 (D-197): points only after the customer said yes to the loyalty programme.
    earnsPoints: await earnsPoints(database, row.id),
    // B2B-02: a company on hold or closed buys at the shelf price.
    priceListId:
      row.priceListId && row.businessStatus === "active"
        ? await snapshotRepository.livePriceList(database, row.priceListId, options.today)
        : null,
    pointsBalance: row.pointsBalance ?? 0,
    creditAvailablePaisa:
      row.creditStatus === null || row.creditStatus === undefined
        ? null
        : creditOpen
          ? Math.max(
              0,
              subtractPaisa(
                paisa(row.creditLimitPaisa ?? 0),
                addPaisa(paisa(row.creditBalancePaisa ?? 0), paisa(heldPaisa)),
              ),
            )
          : 0,
    purchasedMilli,
  };
}

/** VAT, rounding and loyalty settings of the branch and the acting user's discount limits. */
export async function pricingRules(
  database: DbOrTx,
  /** `userId: null` for a shopper (storefront): no manual discounts. */
  options: { readonly branchId: string; readonly userId: string | null },
): Promise<PricingRules> {
  const vatRegistered = await snapshotRepository.vatRegistered(database, options.branchId);
  const cashRoundingStepPaisa = await getSetting(
    "sales.cashRoundingStepPaisa",
    options.branchId,
    database,
  );
  const limits = options.userId
    ? await snapshotRepository.discountLimitsOf(database, options.userId)
    : undefined;
  const loyaltyOn = await getSetting("loyalty.enabled", undefined, database);
  const loyalty = loyaltyOn
    ? {
        earnUnitPaisa: await getSetting("loyalty.earnUnitPaisa", undefined, database),
        pointsPerUnit: await getSetting("loyalty.pointsPerUnit", undefined, database),
        redeemValuePaisa: await getSetting("loyalty.redeemValuePaisa", undefined, database),
        minRedeemPoints: await getSetting("loyalty.minRedeemPoints", undefined, database),
        expiryMonths: (await getSetting("loyalty.expiryMonths", undefined, database)) || null,
      }
    : null;
  return {
    vatRegistered,
    cashRoundingStepPaisa,
    discountLimits: {
      lineBp: limits?.lineBp ?? 0,
      billBp: limits?.billBp ?? 0,
      linePaisa:
        limits?.unlimitedLine || limits?.linePaisa == null ? null : Number(limits.linePaisa),
      billPaisa:
        limits?.unlimitedBill || limits?.billPaisa == null ? null : Number(limits.billPaisa),
    },
    loyalty,
  };
}

export const PROMOTION_LOOKAHEAD_DAYS = 7;

export function todayOf(now: Date): string {
  return businessDateOf(now);
}

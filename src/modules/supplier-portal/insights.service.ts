/**
 * Supplier-portal insights (7.E13, D-211): sell-through and near-expiry stock (SUP-11, while the
 * owner shares stock and sales), funded promotion results and bill-back claims (SUP-12), the
 * supplier's own scorecard (SUP-15) and, when shared, forecast and order plan (SUP-18). The
 * supplier and its products are decided inside `asSupplier()` (RLS); sums over shop-wide tables
 * then run over exactly that scope. Quantities and the supplier's own funding only.
 */
import {
  addBusinessDays,
  addMonths,
  businessDateOf,
  businessDaysBetween,
  divRoundHalfUp,
  paisa,
  PORTAL_INSIGHT_MAX_DAYS,
  PORTAL_SELL_THROUGH_DEFAULT_DAYS,
  PORTAL_SELL_THROUGH_MAX_DAYS,
  PROMOTION_BASELINE_DAYS,
  subtractPaisa,
  type BranchRefDto,
  type FunderClaimStatus,
  type OrderProposalDecision,
  type PortalFunderClaimDetailDto,
  type PortalFunderClaimDto,
  type PortalForecastDto,
  type PortalNearExpiryDto,
  type PortalOrderPlanDto,
  type PortalPromotionResultDto,
  type PortalScorecardDto,
  type PortalScorecardMonthDto,
  type PortalSellThroughDto,
  type PortalVariantRefDto,
  type PromotionFundingSource,
  type PromotionType,
  type portalForecastQuerySchema,
  type portalFunderClaimListQuerySchema,
  type portalNearExpiryQuerySchema,
  type portalPromotionResultsQuerySchema,
  type portalScorecardQuerySchema,
  type portalSellThroughQuerySchema,
} from "@supershop/shared";
import type { z } from "zod";
import { db, type Tx } from "../../db/client";
import { AppError, forbidden, notFound } from "../../lib/errors";
import { pageWindow } from "../../lib/pagination";
import type { AuthedContext } from "../../lib/request-context";
import { promotionFacts } from "../analytics/effectiveness.repository";
import { supplierRows } from "../analytics/scorecards.service";
import { getSetting } from "../org/settings.service";
import { num, type SqlRow } from "../reports/report-kit";
import * as repo from "./insights.repository";
import * as portalRepository from "./portal.repository";
import { supplierIdOf } from "./portal.service";
import { asSupplier } from "./scope";

const BP_BIG = 10_000n;
/** Default promotion-results and scorecard period: the last quarter. */
const DEFAULT_INSIGHT_DAYS = 90;
const MONTHS_PER_YEAR = 12;

type SupplierRow = NonNullable<Awaited<ReturnType<typeof portalRepository.supplier>>>;

const today = () => businessDateOf(new Date());

function ratioBp(part: number, whole: number): number | null {
  if (whole <= 0) return null;
  return Number(divRoundHalfUp(BigInt(Math.max(part, 0)) * BP_BIG, BigInt(whole)));
}

const perDay = (total: number, days: number): number =>
  days <= 0 ? 0 : Number(divRoundHalfUp(BigInt(total), BigInt(days)));

/** The asked period, else the last `defaultDays` up to `to` (or today); never over `maxDays`. */
function periodOf(
  query: { readonly from?: string | undefined; readonly to?: string | undefined },
  defaultDays: number,
  maxDays: number,
): { from: string; to: string } {
  const to = query.to ?? today();
  const from = query.from ?? addBusinessDays(to, 1 - defaultDays);
  if (from > to || businessDaysBetween(from, to) >= maxDays) {
    throw new AppError("VALIDATION_FAILED", "Check the highlighted fields", [
      { path: "from", message: `Choose a period of at most ${maxDays} days` },
    ]);
  }
  return { from, to };
}

/** The supplier's row and products, read under RLS. */
async function ownScope(context: AuthedContext): Promise<{
  supplierId: string;
  supplier: SupplierRow;
  variants: Map<string, PortalVariantRefDto>;
}> {
  const supplierId = await supplierIdOf(context);
  return asSupplier(supplierId, async (tx) => {
    const supplier = await portalRepository.supplier(tx, supplierId);
    if (!supplier) throw forbidden("This account is not linked to a supplier");
    const rows = await repo.ownVariants(tx, supplierId);
    const variants = new Map(
      rows.map((row) => [
        String(row.id),
        {
          id: String(row.id),
          sku: String(row.sku),
          name: String(row.name),
          productName: String(row.product_name),
          unitCode: String(row.unit_code),
          supplierSku: row.supplier_sku === null ? null : String(row.supplier_sku),
        },
      ]),
    );
    return { supplierId, supplier, variants };
  });
}

/** The supplier's variants, or the one asked for (404 if not the supplier's). */
function variantIdsOf(
  variants: ReadonlyMap<string, PortalVariantRefDto>,
  variantId: string | undefined,
): string[] {
  if (variantId === undefined) return [...variants.keys()];
  if (!variants.has(variantId)) throw notFound("Product");
  return [variantId];
}

async function branchMap(ids: readonly string[]): Promise<Map<string, BranchRefDto>> {
  const unique = [...new Set(ids)];
  const rows = unique.length === 0 ? [] : await repo.branchRefs(db, unique);
  return new Map(
    rows.map((row) => [
      String(row.id),
      { id: String(row.id), code: String(row.code), name: String(row.name) },
    ]),
  );
}

function refOf<T>(map: ReadonlyMap<string, T>, id: string, what: string): T {
  const found = map.get(id);
  if (!found) throw new AppError("INTERNAL", `${what} ${id} is missing`);
  return found;
}

/** Sums `value(row)` by `key(row)`. */
function sumBy(
  rows: readonly SqlRow[],
  key: (row: SqlRow) => string,
  value: (row: SqlRow) => number,
): Map<string, number> {
  return rows.reduce((sums, row) => {
    const k = key(row);
    sums.set(k, (sums.get(k) ?? 0) + value(row));
    return sums;
  }, new Map<string, number>());
}

// SUP-11 -----------------------------------------------------------------------------------------

function assertStockShared(supplier: SupplierRow): void {
  if (!supplier.portal_show_stock) {
    throw forbidden("The shop has not shared stock and sales with you");
  }
}

export async function sellThrough(
  context: AuthedContext,
  query: z.output<typeof portalSellThroughQuerySchema>,
): Promise<PortalSellThroughDto> {
  const { supplier, variants } = await ownScope(context);
  assertStockShared(supplier);
  const { from, to } = periodOf(
    query,
    PORTAL_SELL_THROUGH_DEFAULT_DAYS,
    PORTAL_SELL_THROUGH_MAX_DAYS,
  );
  const variantIds = variantIdsOf(variants, query.variantId);
  const days = await repo.sellThroughDays(db, { variantIds, from, to, branchId: query.branchId });
  const stock = await repo.stockNow(db, variantIds, query.branchId);
  const branches = await branchMap([
    ...days.map((row) => String(row.branch_id)),
    ...stock.map((row) => String(row.branch_id)),
  ]);
  const net = (row: SqlRow) => num(row.sold) - num(row.returned);
  const dayKey = (row: SqlRow) => `${String(row.day)}|${String(row.branch_id)}`;
  const sold = sumBy(days, dayKey, (row) => num(row.sold));
  const returned = sumBy(days, dayKey, (row) => num(row.returned));
  const byBranch = sumBy(days, (row) => String(row.branch_id), net);
  const byVariant = sumBy(days, (row) => String(row.variant_id), net);
  const stockByBranch = sumBy(
    stock,
    (row) => String(row.branch_id),
    (row) => num(row.qty),
  );
  const stockByVariant = sumBy(
    stock,
    (row) => String(row.variant_id),
    (row) => num(row.qty),
  );
  const branchIds = [...new Set([...byBranch.keys(), ...stockByBranch.keys()])];
  const shown = [...new Set([...byVariant.keys(), ...stockByVariant.keys()])];
  const rate = (sales: number, onHand: number) =>
    ratioBp(sales, Math.max(sales, 0) + Math.max(onHand, 0));
  return {
    from,
    to,
    days: [...sold.keys()]
      .map((key) => {
        const [date = "", branchId = ""] = key.split("|");
        const soldMilli = sold.get(key) ?? 0;
        const returnedMilli = returned.get(key) ?? 0;
        return {
          date,
          branch: refOf(branches, branchId, "Branch"),
          soldMilli,
          returnedMilli,
          netMilli: soldMilli - returnedMilli,
        };
      })
      .sort((a, b) => a.date.localeCompare(b.date) || a.branch.code.localeCompare(b.branch.code)),
    branches: branchIds
      .map((id) => {
        const netMilli = byBranch.get(id) ?? 0;
        const stockMilli = stockByBranch.get(id) ?? 0;
        return {
          branch: refOf(branches, id, "Branch"),
          netMilli,
          stockMilli,
          sellThroughBp: rate(netMilli, stockMilli),
        };
      })
      .sort((a, b) => a.branch.code.localeCompare(b.branch.code)),
    variants: shown
      .map((id) => {
        const netMilli = byVariant.get(id) ?? 0;
        const stockMilli = stockByVariant.get(id) ?? 0;
        return {
          variant: refOf(variants, id, "Variant"),
          netMilli,
          stockMilli,
          sellThroughBp: rate(netMilli, stockMilli),
        };
      })
      .sort((a, b) => b.netMilli - a.netMilli || a.variant.sku.localeCompare(b.variant.sku)),
  };
}

export async function nearExpiry(
  context: AuthedContext,
  query: z.output<typeof portalNearExpiryQuerySchema>,
): Promise<PortalNearExpiryDto> {
  const { supplier, variants } = await ownScope(context);
  assertStockShared(supplier);
  const asOf = today();
  const withinDays = query.withinDays ?? (await getSetting("inventory.nearExpiryDays"));
  const rows = await repo.nearExpiry(db, {
    variantIds: [...variants.keys()],
    through: addBusinessDays(asOf, withinDays),
    branchId: query.branchId,
  });
  const branches = await branchMap(rows.map((row) => String(row.branch_id)));
  return {
    asOf,
    withinDays,
    rows: rows.map((row) => {
      const daysLeft = businessDaysBetween(asOf, String(row.expiry_date));
      return {
        branch: refOf(branches, String(row.branch_id), "Branch"),
        variant: refOf(variants, String(row.variant_id), "Variant"),
        batchNo: row.batch_no === null ? null : String(row.batch_no),
        expiryDate: String(row.expiry_date),
        daysLeft,
        expired: daysLeft < 0,
        qtyMilli: num(row.qty),
      };
    }),
  };
}

// SUP-12 -----------------------------------------------------------------------------------------

const nullableNum = (value: unknown): number | null => (value === null ? null : num(value));

export async function promotionResults(
  context: AuthedContext,
  query: z.output<typeof portalPromotionResultsQuerySchema>,
): Promise<PortalPromotionResultDto[]> {
  const { supplierId } = await ownScope(context);
  const { from, to } = periodOf(query, DEFAULT_INSIGHT_DAYS, PORTAL_INSIGHT_MAX_DAYS);
  const now = today();
  const promotions = await repo.fundedPromotions(db, { supplierId, from, to });
  if (promotions.length === 0) return [];
  const promotionIds = promotions.map((row) => String(row.id));
  const facts = new Map(
    (
      await promotionFacts(db, {
        from,
        to,
        today: now,
        branchIds: "all",
        promotionId: undefined,
        promotionIds,
      })
    ).map((row) => [String(row.id), row]),
  );
  const funding = new Map(
    (await repo.fundingToDate(db, { supplierId, promotionIds, from, to })).map((row) => [
      String(row.id),
      row,
    ]),
  );
  return promotions.map((promotion) => {
    const id = String(promotion.id);
    const fact = facts.get(id);
    const money = funding.get(id);
    const windowFrom = from > String(promotion.start_day) ? from : String(promotion.start_day);
    const ends = [to, now, ...(promotion.end_day === null ? [] : [String(promotion.end_day)])];
    const windowTo = ends.reduce((least, day) => (day < least ? day : least));
    const days = Math.max(businessDaysBetween(windowFrom, windowTo) + 1, 0);
    const baselineDailyMilli = perDay(num(fact?.before_qty), PROMOTION_BASELINE_DAYS);
    const dailyMilli = perDay(num(fact?.during_qty), days);
    const fundedToDate = subtractPaisa(paisa(num(money?.funded)), paisa(num(money?.given_back)));
    const claimed = paisa(num(money?.claimed));
    const cap = nullableNum(promotion.campaign_cap);
    return {
      promotion: {
        id,
        name: String(promotion.name),
        type: String(promotion.type) as PromotionType,
      },
      fundingSource: String(promotion.funding_source) as PromotionFundingSource,
      funderShareBp: num(promotion.funder_share_bp),
      startsAt: new Date(String(promotion.starts_at)).toISOString(),
      endsAt: promotion.ends_at === null ? null : new Date(String(promotion.ends_at)).toISOString(),
      isActive: Boolean(promotion.is_active),
      campaignCapPaisa: cap,
      perCustomerCapPaisa: nullableNum(promotion.customer_cap),
      from: windowFrom,
      to: windowTo,
      days,
      bills: num(fact?.bills),
      discountPaisa: num(fact?.discount),
      fundedPaisa: num(fact?.funded),
      givenBackPaisa: num(money?.given_back_period),
      qtyMilli: num(fact?.qty),
      baselineDailyMilli,
      dailyMilli,
      upliftBp:
        baselineDailyMilli === 0
          ? null
          : Number(
              divRoundHalfUp(
                BigInt(dailyMilli - baselineDailyMilli) * BP_BIG,
                BigInt(baselineDailyMilli),
              ),
            ),
      fundedToDatePaisa: fundedToDate,
      claimedToDatePaisa: claimed,
      unclaimedPaisa: subtractPaisa(fundedToDate, claimed),
      capLeftPaisa: cap === null ? null : Math.max(subtractPaisa(paisa(cap), fundedToDate), 0),
    };
  });
}

function claimDto(row: SqlRow): PortalFunderClaimDto {
  return {
    id: String(row.id),
    number: String(row.number),
    branch: {
      id: String(row.branch_id),
      code: String(row.branch_code),
      name: String(row.branch_name),
    },
    source: String(row.source) as Exclude<PromotionFundingSource, "shop">,
    periodFrom: String(row.period_from),
    periodTo: String(row.period_to),
    claimedPaisa: num(row.claimed_paisa),
    receivedPaisa: num(row.received_paisa),
    writtenOffPaisa: num(row.written_off_paisa),
    status: String(row.status) as FunderClaimStatus,
    supplierClaimId: row.supplier_claim_id === null ? null : String(row.supplier_claim_id),
    lineCount: num(row.line_count),
    createdAt: new Date(String(row.created_at)).toISOString(),
  };
}

export async function funderClaims(
  context: AuthedContext,
  query: z.output<typeof portalFunderClaimListQuerySchema>,
): Promise<{ rows: PortalFunderClaimDto[]; total: number }> {
  const supplierId = await supplierIdOf(context);
  const { rows, total } = await repo.funderClaims(db, {
    supplierId,
    from: query.from,
    to: query.to,
    ...pageWindow(query),
  });
  return { rows: rows.map(claimDto), total };
}

export async function funderClaim(
  context: AuthedContext,
  id: string,
): Promise<PortalFunderClaimDetailDto> {
  const supplierId = await supplierIdOf(context);
  const row = await repo.funderClaim(db, supplierId, id);
  if (!row) throw notFound("Claim");
  const lines = await repo.funderClaimLines(db, id);
  return {
    ...claimDto(row),
    lines: lines.map((line) => ({
      lineNo: num(line.line_no),
      businessDate: String(line.business_date),
      documentNumber: String(line.document_number),
      promotion:
        line.promotion_id === null
          ? null
          : { id: String(line.promotion_id), name: String(line.promotion_name) },
      amountPaisa: num(line.amount),
    })),
  };
}

// SUP-15 -----------------------------------------------------------------------------------------

/** The calendar months the period touches, each cut to the period. */
function monthsOf(from: string, to: string): { from: string; to: string }[] {
  const [fromYear = 0, fromMonth = 0] = from.split("-").map(Number);
  const [toYear = 0, toMonth = 0] = to.split("-").map(Number);
  const first = addBusinessDays(from, 1 - Number(from.split("-")[2]));
  const count = (toYear - fromYear) * MONTHS_PER_YEAR + (toMonth - fromMonth) + 1;
  return Array.from({ length: count }, (_, i) => {
    const start = addMonths(first, i);
    const end = addBusinessDays(addMonths(first, i + 1), -1);
    return { from: start < from ? from : start, to: end > to ? to : end };
  });
}

export async function scorecard(
  context: AuthedContext,
  query: z.output<typeof portalScorecardQuerySchema>,
): Promise<PortalScorecardDto> {
  const supplierId = await supplierIdOf(context);
  const { from, to } = periodOf(query, DEFAULT_INSIGHT_DAYS, PORTAL_INSIGHT_MAX_DAYS);
  const weights = await getSetting("purchasing.supplierScoreWeights");
  const cardOf = async (tx: Tx, period: { from: string; to: string }) => {
    const rows = await supplierRows({ ...period, branchIds: "all", supplierId }, tx);
    return rows.find((row) => row.supplier.id === supplierId) ?? null;
  };
  return asSupplier(supplierId, async (tx) => {
    const whole = await cardOf(tx, { from, to });
    const months = await monthsOf(from, to).reduce<Promise<PortalScorecardMonthDto[]>>(
      async (previous, month) => {
        const done = await previous;
        const card = await cardOf(tx, month);
        return [
          ...done,
          {
            ...month,
            score: card?.score ?? null,
            onTimeBp: card?.onTimeBp ?? null,
            fillRateBp: card?.fillRateBp ?? null,
            rejectBp: card?.rejectBp ?? null,
          },
        ];
      },
      Promise.resolve([]),
    );
    const card = whole === null ? null : (({ supplier: _supplier, ...rest }) => rest)(whole);
    return { from, to, card, weights, months };
  });
}

// SUP-18 -----------------------------------------------------------------------------------------

function assertForecastShared(supplier: SupplierRow): void {
  if (!supplier.portal_share_forecast) {
    throw forbidden("The shop has not shared its forecast and order plan with you");
  }
}

export async function forecast(
  context: AuthedContext,
  query: z.output<typeof portalForecastQuerySchema>,
): Promise<PortalForecastDto> {
  const { supplier, variants } = await ownScope(context);
  assertForecastShared(supplier);
  const from = today();
  const to = addBusinessDays(from, query.days - 1);
  const rows = await repo.forecastRows(db, {
    variantIds: variantIdsOf(variants, query.variantId),
    from,
    to,
    branchId: query.branchId,
  });
  const branches = await branchMap(rows.map((row) => String(row.branch_id)));
  const groups = rows.reduce((map, row) => {
    const key = `${String(row.variant_id)}|${String(row.branch_id)}`;
    map.set(key, [...(map.get(key) ?? []), row]);
    return map;
  }, new Map<string, SqlRow[]>());
  return {
    from,
    to,
    rows: [...groups.values()].map((group) => {
      const [head] = group;
      const days = group.map((row) => ({ date: String(row.day), qtyMilli: num(row.qty) }));
      return {
        variant: refOf(variants, String(head?.variant_id), "Variant"),
        branch: refOf(branches, String(head?.branch_id), "Branch"),
        totalMilli: days.reduce((sum, day) => sum + day.qtyMilli, 0),
        days,
      };
    }),
  };
}

export async function orderPlan(context: AuthedContext): Promise<PortalOrderPlanDto> {
  const { supplierId, supplier } = await ownScope(context);
  assertForecastShared(supplier);
  const rows = await repo.orderPlanLines(db, supplierId);
  const branches = await branchMap(rows.map((row) => String(row.branch_id)));
  const groups = rows.reduce((map, row) => {
    const key = String(row.proposal_id);
    map.set(key, [...(map.get(key) ?? []), row]);
    return map;
  }, new Map<string, SqlRow[]>());
  return {
    proposals: [...groups.values()].map((group) => {
      const [head] = group;
      const lines = group.map((row) => ({
        lineNo: num(row.line_no),
        variant: {
          id: String(row.variant_id),
          sku: String(row.sku),
          name: String(row.name),
          productName: String(row.product_name),
          unitCode: String(row.unit_code),
          supplierSku: row.supplier_sku === null ? null : String(row.supplier_sku),
        },
        qtyMilli: num(row.qty),
        decision: String(row.decision) as OrderProposalDecision,
        leadTimeDays: num(row.lead_time_days),
        packFactorMilli: nullableNum(row.pack_factor),
      }));
      return {
        id: String(head?.proposal_id),
        branch: refOf(branches, String(head?.branch_id), "Branch"),
        createdAt: new Date(String(head?.created_at)).toISOString(),
        totalQtyMilli: lines.reduce((sum, line) => sum + line.qtyMilli, 0),
        lines,
      };
    }),
  };
}

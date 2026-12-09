/**
 * Business insights (task 7.13, D-176): loss-prevention scores (BIZ-06), like-for-like, category
 * contribution and price elasticity (BIZ-07), cohorts and churn risk (BIZ-09), and one customer's
 * buying pattern (MKT-11). Integer arithmetic throughout; rates are basis points.
 */
import {
  addBusinessDays,
  businessDateOf,
  businessDaysBetween,
  divRoundHalfUp,
  LOSS_INDICATOR_BASES,
  LOSS_INDICATOR_LABELS,
  LOSS_INDICATORS,
  type categoryContributionQuerySchema,
  type CategoryContributionRowDto,
  type ChurnRisk,
  type churnListQuerySchema,
  type ChurnRowDto,
  type cohortQuerySchema,
  type CohortRowDto,
  type CustomerInsightsDto,
  type ElasticityHint,
  type likeForLikeQuerySchema,
  type LikeForLikeDto,
  type LossIndicator,
  type LossPreventionDto,
  type LossPreventionRowDto,
  type lossPreventionQuerySchema,
  type priceElasticityQuerySchema,
  type PriceElasticityRowDto,
  type SaleChannel,
} from "@supershop/shared";
import type { z } from "zod";
import { reportDb } from "../../db/replica";
import { notFound } from "../../lib/errors";
import { likePattern, pageWindow } from "../../lib/pagination";
import type { AuthedContext } from "../../lib/request-context";
import { assertBranchInScope } from "../inventory/scope";
import { listBranchScope } from "../purchasing/common";
import { num, shareBp, type SqlRow } from "../reports/report-kit";
import * as repo from "./insights.repository";

const BP = 10_000;
const BP_BIG = 10_000n;
const PERCENT = 100;
const today = () => businessDateOf(new Date());

/** The branches a question covers: the one named (if the caller has it), else all of theirs. */
function branchesOf(context: AuthedContext, branchId: string | undefined) {
  if (branchId) assertBranchInScope(context, branchId);
  return listBranchScope(context, branchId);
}

/** `part × 10 000 ÷ whole`, half up; null when the whole is 0. */
function ratioBp(part: number, whole: number): number | null {
  if (whole === 0) return null;
  return Number(divRoundHalfUp(BigInt(part) * BP_BIG, BigInt(whole)));
}

/** `(now − before) ÷ before` in basis points; null without a base. */
function changeBp(now: number, before: number): number | null {
  return before === 0 ? null : ratioBp(now - before, before);
}

// BIZ-06 loss prevention -------------------------------------------------------------------------

/** A ratio is capped at this (5×) so one extreme indicator does not drown the rest. */
const LOSS_RATIO_CAP = 50_000;
/** Flag an indicator at twice the usual rate … */
const LOSS_FLAG_RATIO = 20_000;
/** … and, for counted indicators, at least this many events. */
const LOSS_FLAG_MIN_COUNT = 2;
const LOSS_LOW_VOLUME_BILLS = 20;
const LOSS_SCORE_MAX = 100;

interface LossTally {
  readonly name: string;
  readonly bills: number;
  readonly sales: number;
  readonly values: Record<LossIndicator, number>;
}

const zeroValues = (): Record<LossIndicator, number> =>
  Object.fromEntries(LOSS_INDICATORS.map((key) => [key, 0])) as Record<LossIndicator, number>;

function lossRates(tally: Pick<LossTally, "bills" | "sales" | "values">) {
  return Object.fromEntries(
    LOSS_INDICATORS.map((key) => {
      const base = LOSS_INDICATOR_BASES[key] === "bills" ? tally.bills : tally.sales;
      return [key, ratioBp(tally.values[key], base)];
    }),
  ) as Record<LossIndicator, number | null>;
}

/** `2.4×` from a ratio in basis points, without floating point. */
const DECIMAL = 10;
function times(ratio: number): string {
  const tenths = Number(divRoundHalfUp(BigInt(ratio), BigInt(BP / DECIMAL)));
  return `${String(Math.trunc(tenths / DECIMAL))}.${String(tenths % DECIMAL)}×`;
}

/** How a fact row adds to a subject's tally: its bills, its sales, or one indicator. */
function withFact(tally: LossTally, key: string, value: number): LossTally {
  if (key === "bills") return { ...tally, bills: value };
  if (key === "sales") return { ...tally, sales: value };
  return { ...tally, values: { ...tally.values, [key]: value } };
}

function tallies(rows: readonly SqlRow[]): Map<string, LossTally> {
  return rows.reduce((map, row) => {
    const id = String(row.subject);
    const current = map.get(id) ?? {
      name: row.name === null ? "Unknown" : String(row.name),
      bills: 0,
      sales: 0,
      values: zeroValues(),
    };
    return map.set(id, withFact(current, String(row.key), num(row.value)));
  }, new Map<string, LossTally>());
}

export async function lossPrevention(
  context: AuthedContext,
  query: z.output<typeof lossPreventionQuerySchema>,
): Promise<LossPreventionDto> {
  const branchIds = branchesOf(context, query.branchId);
  const subjects = tallies(
    await repo.lossFacts(await reportDb(), {
      by: query.by,
      from: query.from,
      to: query.to,
      branchIds,
    }),
  );
  const all = [...subjects.values()];
  const overall = lossRates({
    bills: all.reduce((sum, tally) => sum + tally.bills, 0),
    sales: all.reduce((sum, tally) => sum + tally.sales, 0),
    values: Object.fromEntries(
      LOSS_INDICATORS.map((key) => [key, all.reduce((sum, tally) => sum + tally.values[key], 0)]),
    ) as Record<LossIndicator, number>,
  });
  const rows = [...subjects.entries()].map(([id, tally]): LossPreventionRowDto => {
    const rates = lossRates(tally);
    const ratios = Object.fromEntries(
      LOSS_INDICATORS.map((key) => {
        const rate = rates[key];
        const usual = overall[key];
        return [key, rate === null || usual === null || usual === 0 ? null : ratioBp(rate, usual)];
      }),
    ) as Record<LossIndicator, number | null>;
    const measured = LOSS_INDICATORS.flatMap((key) => {
      const ratio = ratios[key];
      return ratio === null ? [] : [Math.min(ratio, LOSS_RATIO_CAP)];
    });
    const score =
      measured.length === 0
        ? 0
        : Number(
            divRoundHalfUp(
              BigInt(measured.reduce((sum, ratio) => sum + ratio, 0) * LOSS_SCORE_MAX),
              BigInt(measured.length * LOSS_RATIO_CAP),
            ),
          );
    const flags = LOSS_INDICATORS.flatMap((key) => {
      const ratio = ratios[key];
      const enough =
        LOSS_INDICATOR_BASES[key] === "bills"
          ? tally.values[key] >= LOSS_FLAG_MIN_COUNT
          : tally.values[key] > 0;
      return ratio !== null && ratio >= LOSS_FLAG_RATIO && enough
        ? [
            {
              indicator: key,
              message: `${LOSS_INDICATOR_LABELS[key]}: ${times(ratio)} the usual rate`,
            },
          ]
        : [];
    });
    return {
      subject: { id, name: tally.name },
      bills: tally.bills,
      salesPaisa: tally.sales,
      values: tally.values,
      ratesBp: rates,
      ratiosBp: ratios,
      score,
      flags,
      lowVolume: tally.bills < LOSS_LOW_VOLUME_BILLS,
    };
  });
  return {
    by: query.by,
    from: query.from,
    to: query.to,
    overallRatesBp: overall,
    rows: rows.sort((a, b) => b.score - a.score || a.subject.name.localeCompare(b.subject.name)),
  };
}

// BIZ-07 like-for-like, contribution, elasticity -------------------------------------------------

/** The same day a year earlier (29 February becomes the 28th). */
function yearEarlier(date: string): string {
  const [year = "", ...monthDay] = date.split("-");
  const shifted = `${String(Number(year) - 1)}-${monthDay.join("-")}`;
  const leapDay = "-02-29";
  return shifted.endsWith(leapDay) ? shifted.replace(leapDay, "-02-28") : shifted;
}

export function priorPeriod(
  from: string,
  to: string,
  compare: "previous_year" | "previous_period",
): { priorFrom: string; priorTo: string } {
  if (compare === "previous_year")
    return { priorFrom: yearEarlier(from), priorTo: yearEarlier(to) };
  const days = businessDaysBetween(from, to) + 1;
  return { priorFrom: addBusinessDays(from, -days), priorTo: addBusinessDays(from, -1) };
}

export async function likeForLike(
  context: AuthedContext,
  query: z.output<typeof likeForLikeQuerySchema>,
): Promise<LikeForLikeDto> {
  const branchIds = listBranchScope(context, undefined);
  const { priorFrom, priorTo } = priorPeriod(query.from, query.to, query.compare);
  const [current, prior] = await Promise.all([
    repo.branchSales(await reportDb(), { from: query.from, to: query.to, branchIds }),
    repo.branchSales(await reportDb(), { from: priorFrom, to: priorTo, branchIds }),
  ]);
  const priorById = new Map(prior.map((row) => [String(row.id), row]));
  const rows = current.map((row) => {
    const before = priorById.get(String(row.id));
    const sales = num(row.sales);
    const priorSales = num(before?.sales);
    const firstDay = row.first_day === null ? null : String(row.first_day);
    return {
      branch: { id: String(row.id), name: String(row.name) },
      salesPaisa: sales,
      priorSalesPaisa: priorSales,
      bills: num(row.bills),
      priorBills: num(before?.bills),
      changeBp: changeBp(sales, priorSales),
      // Comparable: trading before the earlier period began, so both periods are full.
      comparable: firstDay !== null && firstDay <= priorFrom && priorSales > 0,
    };
  });
  const comparable = rows.filter((row) => row.comparable);
  const salesPaisa = comparable.reduce((sum, row) => sum + row.salesPaisa, 0);
  const priorSalesPaisa = comparable.reduce((sum, row) => sum + row.priorSalesPaisa, 0);
  return {
    from: query.from,
    to: query.to,
    priorFrom,
    priorTo,
    rows,
    comparable: { salesPaisa, priorSalesPaisa, changeBp: changeBp(salesPaisa, priorSalesPaisa) },
  };
}

export async function categoryContribution(
  context: AuthedContext,
  query: z.output<typeof categoryContributionQuerySchema>,
): Promise<CategoryContributionRowDto[]> {
  const branchIds = branchesOf(context, query.branchId);
  const seesCost = context.actor.permissions.has("report.profit");
  const rows = await repo.categorySales(await reportDb(), {
    from: query.from,
    to: query.to,
    branchIds,
    level: query.level,
  });
  const totalSales = rows.reduce((sum, row) => sum + num(row.sales), 0);
  const totalMargin = rows.reduce((sum, row) => sum + num(row.margin), 0);
  return rows.map((row) => {
    const sales = num(row.sales);
    const margin = num(row.margin);
    return {
      category: { id: row.id === null ? "" : String(row.id), name: String(row.name) },
      salesPaisa: sales,
      qtyMilli: num(row.qty),
      shareBp: shareBp(sales, totalSales),
      marginPaisa: seesCost ? margin : null,
      marginShareBp: seesCost ? shareBp(margin, totalMargin) : null,
      marginBp: seesCost ? shareBp(margin, sales) : null,
    };
  });
}

/** Up to this many days before and after a price change are compared. */
const ELASTICITY_WINDOW_DAYS = 28;
const ELASTICITY_MIN_DAYS = 7;
/** Elasticity × 100 at or below −1: sales moved more than the price. */
const ELASTIC_AT = -100;
/** Between this and 0 (or positive) the price shows no clear effect. */
const NO_EFFECT_ABOVE = -20;

function elasticityHint(days: number, elasticity: number | null): ElasticityHint {
  if (days < ELASTICITY_MIN_DAYS) return "too_early";
  if (elasticity === null || elasticity > NO_EFFECT_ABOVE) return "no_effect";
  return elasticity <= ELASTIC_AT ? "elastic" : "inelastic";
}

export async function priceElasticity(
  context: AuthedContext,
  query: z.output<typeof priceElasticityQuerySchema>,
): Promise<PriceElasticityRowDto[]> {
  const branchIds = branchesOf(context, query.branchId);
  const now = today();
  const rows = await repo.priceChangeEffects(await reportDb(), {
    since: addBusinessDays(now, -query.days),
    today: now,
    window: ELASTICITY_WINDOW_DAYS,
    branchIds,
  });
  return rows.map((row) => {
    const days = num(row.days);
    const before = num(row.qty_before);
    const after = num(row.qty_after);
    const oldPrice = num(row.old_price);
    const newPrice = num(row.new_price);
    // ((after − before) ÷ before) ÷ ((new − old) ÷ old) × 100, over equal windows.
    const elasticity =
      days < ELASTICITY_MIN_DAYS || before === 0
        ? null
        : Number(
            divRoundHalfUp(
              BigInt(after - before) * BigInt(oldPrice) * BigInt(PERCENT),
              BigInt(before) * BigInt(newPrice - oldPrice),
            ),
          );
    const daily = (qty: number) =>
      days === 0 ? 0 : Number(divRoundHalfUp(BigInt(qty), BigInt(days)));
    return {
      variant: { id: String(row.variant_id), sku: String(row.sku), name: String(row.name) },
      changedOn: String(row.changed_on),
      oldPricePaisa: oldPrice,
      newPricePaisa: newPrice,
      dailyBeforeMilli: daily(before),
      dailyAfterMilli: daily(after),
      days,
      elasticityCenti: elasticity,
      hint: elasticityHint(days, elasticity),
    };
  });
}

// BIZ-09 cohorts and churn -----------------------------------------------------------------------

const MONTHS_IN_YEAR = 12;

const MONTH_DIGITS = 2;

/** Months since year 0 of a `YYYY-MM` or `YYYY-MM-DD` (January of year 0 is 0). */
function monthIndex(value: string): number {
  const [year = 0, month = 1] = value.split("-").map(Number);
  return year * MONTHS_IN_YEAR + month - 1;
}

/** `YYYY-MM` shifted by whole months. */
export function shiftMonth(month: string, by: number): string {
  const index = monthIndex(month) + by;
  const year = Math.floor(index / MONTHS_IN_YEAR);
  return `${String(year)}-${String((index % MONTHS_IN_YEAR) + 1).padStart(MONTH_DIGITS, "0")}`;
}

export async function cohorts(
  context: AuthedContext,
  query: z.output<typeof cohortQuerySchema>,
): Promise<CohortRowDto[]> {
  const branchIds = branchesOf(context, query.branchId);
  const current = shiftMonth(today(), 0);
  const first = shiftMonth(current, 1 - query.months);
  const rows = await repo.cohortActivity(await reportDb(), { since: `${first}-01`, branchIds });
  const byCohort = rows.reduce((map, row) => {
    const cohort = String(row.cohort);
    return map.set(cohort, [...(map.get(cohort) ?? []), row]);
  }, new Map<string, SqlRow[]>());
  return [...byCohort.entries()].map(([cohort, cells]) => {
    const customers = num(cells[0]?.customers);
    const span = monthIndex(current) - monthIndex(cohort) + 1;
    const months = Array.from({ length: span }, (_, offset) => {
      const cell = cells.find((row) => num(row.month_offset) === offset);
      const active = num(cell?.active);
      return {
        offset,
        active,
        retentionBp: ratioBp(active, customers) ?? 0,
        salesPaisa: num(cell?.sales),
      };
    });
    const spent = months.reduce((sum, month) => sum + month.salesPaisa, 0);
    return {
      cohort,
      customers,
      months,
      lifetimeValuePaisa:
        customers === 0 ? 0 : Number(divRoundHalfUp(BigInt(spent), BigInt(customers))),
    };
  });
}

function churnRow(row: SqlRow): ChurnRowDto {
  return {
    customer: {
      id: String(row.id),
      name: String(row.name),
      phone: row.phone === null ? null : String(row.phone),
    },
    purchases: num(row.purchases),
    firstPurchaseOn: String(row.first_day),
    lastPurchaseOn: String(row.last_day),
    daysSinceLast: num(row.since_last),
    usualGapDays: row.usual_gap === null ? null : num(row.usual_gap),
    lifetimeValuePaisa: num(row.lifetime),
    last12MonthsPaisa: num(row.last_year),
    risk: String(row.risk) as ChurnRisk,
  };
}

export async function churn(
  context: AuthedContext,
  query: z.output<typeof churnListQuerySchema>,
): Promise<{ rows: ChurnRowDto[]; total: number }> {
  const branchIds = branchesOf(context, query.branchId);
  const { limit, offset } = pageWindow(query);
  const { rows, total } = await repo.churnRows(await reportDb(), {
    today: today(),
    branchIds,
    risk: query.risk,
    q: query.q ? likePattern(query.q) : undefined,
    qText: query.q,
    customerId: undefined,
    sort: query.sort.field,
    desc: query.sort.direction === "desc",
    limit,
    offset,
  });
  return { rows: rows.map(churnRow), total };
}

// MKT-11 customer insights -----------------------------------------------------------------------

const TOP_ITEMS = 5;
const YEAR_DAYS = 365;

export async function customerInsights(
  context: AuthedContext,
  customerId: string,
): Promise<CustomerInsightsDto> {
  const branchIds = listBranchScope(context, undefined);
  const now = today();
  if (!(await repo.customerExists(await reportDb(), customerId))) throw notFound("Customer");
  const pattern =
    (await repo.customerPattern(await reportDb(), { customerId, today: now, branchIds })) ?? {};
  const yearAgo = addBusinessDays(now, 1 - YEAR_DAYS);
  const [top, risk] = await Promise.all([
    repo.customerTopItems(await reportDb(), {
      customerId,
      since: yearAgo,
      branchIds,
      limit: TOP_ITEMS,
    }),
    repo.churnRows(await reportDb(), {
      today: now,
      branchIds,
      risk: undefined,
      q: undefined,
      customerId,
      sort: "value",
      desc: true,
      limit: 1,
      offset: 0,
    }),
  ]);
  const bills = num(pattern.bills);
  const churnFacts = risk.rows[0];
  const channels = (pattern.channels ?? []) as readonly {
    channel: SaleChannel;
    bills: number;
    sales: string;
  }[];
  const preferred = pattern.preferred_branch as { id: string; name: string } | null;
  return {
    customerId,
    visits: { days30: num(pattern.d30), days90: num(pattern.d90), days365: num(pattern.d365) },
    lastVisitOn: pattern.last_day === null ? null : String(pattern.last_day),
    averageBasketPaisa:
      bills === 0 ? null : Number(divRoundHalfUp(BigInt(num(pattern.total_value)), BigInt(bills))),
    averageItemsMilli:
      bills === 0 ? null : Number(divRoundHalfUp(BigInt(num(pattern.total_qty)), BigInt(bills))),
    last12MonthsPaisa: churnFacts ? num(churnFacts.last_year) : 0,
    lifetimeValuePaisa: churnFacts ? num(churnFacts.lifetime) : 0,
    topCategories: top.categories.map((row) => ({
      id: String(row.id),
      name: String(row.name),
      salesPaisa: num(row.sales),
    })),
    topProducts: top.products.map((row) => ({
      id: String(row.id),
      sku: String(row.sku),
      name: String(row.name),
      qtyMilli: num(row.qty),
      salesPaisa: num(row.sales),
    })),
    channels: channels.map((entry) => ({
      channel: entry.channel,
      bills: entry.bills,
      salesPaisa: num(entry.sales),
    })),
    preferredBranch: preferred,
    churnRisk: churnFacts ? (String(churnFacts.risk) as ChurnRisk) : null,
  };
}

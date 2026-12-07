/**
 * BIZ-04 ABC / XYZ classes with an assortment suggestion, and BIZ-05 basket affinity (task 7.13,
 * D-175). ABC ranks products by sales value (A = the first `aShareBp` of value, B up to
 * `bShareBp`); XYZ by weekly demand variability (X below `xCvBp`, Y below `yCvBp`).
 */
import {
  ASSORTMENT_ACTION_LABELS,
  addBusinessDays,
  businessDateOf,
  type AbcClass,
  type AffinityPairDto,
  type AssortmentAction,
  type AssortmentRules,
  type VariantClassDto,
  type XyzClass,
  type affinityListQuerySchema,
  type assortmentListQuerySchema,
} from "@supershop/shared";
import { asc, desc } from "drizzle-orm";
import type { z } from "zod";
import { db } from "../../db/client";
import { likePattern, pageWindow } from "../../lib/pagination";
import type { AuthedContext } from "../../lib/request-context";
import { assertBranchInScope } from "../inventory/scope";
import { getSetting } from "../org/settings.service";
import { num } from "../reports/report-kit";
import { BP, variabilityBp } from "./forecast-model";
import * as repo from "./forecasting.repository";

type ListQuery = z.output<typeof assortmentListQuerySchema>;
type AffinityQuery = z.output<typeof affinityListQuerySchema>;

const DAYS_PER_WEEK = 7;

interface Facts {
  readonly variantId: string;
  readonly salesPaisa: number;
  readonly exVatPaisa: number;
  readonly costPaisa: number;
  readonly qtyMilli: number;
  readonly weeks: readonly number[];
  readonly onHandMilli: number;
  readonly stockoutDays: number;
  readonly lastSoldOn: string | null;
  readonly createdOn: string;
}

/** A from the top of the value ranking down to `aShareBp` of the total, B to `bShareBp`. */
function abcClasses(facts: readonly Facts[], rules: AssortmentRules): Map<string, AbcClass> {
  const ranked = [...facts].sort(
    (a, b) => b.salesPaisa - a.salesPaisa || a.variantId.localeCompare(b.variantId),
  );
  const total = BigInt(ranked.reduce((sum, row) => sum + Math.max(row.salesPaisa, 0), 0));
  const classes = new Map<string, AbcClass>();
  ranked.reduce((before, row) => {
    const value = BigInt(Math.max(row.salesPaisa, 0));
    const shareBefore = before * BigInt(BP);
    const within = (limitBp: number) => value > 0n && shareBefore < total * BigInt(limitBp);
    const abc = (["A", "B"] as const).find((candidate) =>
      within(candidate === "A" ? rules.aShareBp : rules.bShareBp),
    );
    classes.set(row.variantId, abc ?? "C");
    return before + value;
  }, 0n);
  return classes;
}

function xyzOf(cvBp: number | null, rules: AssortmentRules): XyzClass {
  if (cvBp === null) return "Z";
  if (cvBp < rules.xCvBp) return "X";
  return cvBp < rules.yCvBp ? "Y" : "Z";
}

/** The suggestion and its reason, first rule that fits. */
function actionOf(
  row: Facts,
  abc: AbcClass,
  xyz: XyzClass,
  context: { readonly from: string; readonly weeks: number },
): { action: AssortmentAction; reason: string } {
  if (row.createdOn >= context.from) {
    return { action: "keep", reason: `New within the last ${String(context.weeks)} weeks` };
  }
  if (row.qtyMilli <= 0) {
    return { action: "delist", reason: `No sales in the last ${String(context.weeks)} weeks` };
  }
  if (row.exVatPaisa < row.costPaisa) return { action: "review", reason: "Sold below cost" };
  if (abc === "C" && xyz === "Z") {
    return { action: "delist", reason: "Low sales value and erratic demand" };
  }
  if (abc === "A" && xyz !== "Z" && row.stockoutDays > 0) {
    return {
      action: "expand",
      reason: `Top seller with steady demand, out of stock on ${String(row.stockoutDays)} day(s)`,
    };
  }
  if (xyz === "Z" || (abc === "C" && xyz === "Y")) {
    return { action: "review", reason: "Erratic demand for its value" };
  }
  return { action: "keep", reason: `${abc}${xyz}: ${ASSORTMENT_ACTION_LABELS.keep}` };
}

async function classifyBranch(branchId: string): Promise<number> {
  const rules = await getSetting("inventory.assortmentRules", branchId);
  const to = addBusinessDays(businessDateOf(new Date()), -1);
  const from = addBusinessDays(to, 1 - rules.windowWeeks * DAYS_PER_WEEK);
  const rows = await repo.assortmentFacts(db, { branchId, from, to, weeks: rules.windowWeeks });
  const facts: Facts[] = rows.map((row) => ({
    variantId: String(row.variant_id),
    salesPaisa: num(row.sales),
    exVatPaisa: num(row.ex_vat),
    costPaisa: num(row.cost),
    qtyMilli: num(row.qty),
    weeks: Array.isArray(row.weeks) ? row.weeks.map((week) => num(week)) : [],
    onHandMilli: num(row.on_hand),
    stockoutDays: num(row.stockout_days),
    lastSoldOn: row.last_sold === null ? null : String(row.last_sold),
    createdOn: String(row.created_on),
  }));
  const abc = abcClasses(facts, rules);
  const computedAt = new Date();
  const inserts: repo.VariantClassInsert[] = facts.map((row) => {
    const cvBp = variabilityBp(row.weeks);
    const rowAbc = abc.get(row.variantId) ?? "C";
    const xyz = xyzOf(cvBp, rules);
    return {
      branchId,
      variantId: row.variantId,
      abc: rowAbc,
      xyz,
      salesPaisa: row.salesPaisa,
      qtyMilli: row.qtyMilli,
      marginPaisa: row.exVatPaisa - row.costPaisa,
      cvBp,
      stockoutDays: row.stockoutDays,
      lastSoldOn: row.lastSoldOn,
      onHandMilli: row.onHandMilli,
      ...actionOf(row, rowAbc, xyz, { from, weeks: rules.windowWeeks }),
      computedAt,
    };
  });
  await db.transaction(async (tx) => repo.replaceClasses(tx, branchId, inserts));
  return inserts.length;
}

/** The `assortment-classes` job, or a rebuild on demand. */
export async function classify(
  branchIds?: readonly string[],
): Promise<{ branches: number; variants: number }> {
  const ids = branchIds ?? (await repo.activeBranchIds(db));
  return ids.reduce<Promise<{ branches: number; variants: number }>>(
    async (previous, branchId) => {
      const total = await previous;
      return {
        branches: total.branches + 1,
        variants: total.variants + (await classifyBranch(branchId)),
      };
    },
    Promise.resolve({ branches: 0, variants: 0 }),
  );
}

/** A rebuild on demand: one branch, or every branch the caller works in. */
export async function classifyFor(
  context: AuthedContext,
  branchId: string | null,
): Promise<{ branches: number; variants: number }> {
  if (branchId) {
    assertBranchInScope(context, branchId);
    return classify([branchId]);
  }
  const scope = context.actor.branchIds;
  if (scope === "all") return classify();
  const active = new Set(await repo.activeBranchIds(db));
  return classify([...scope].filter((id) => active.has(id)));
}

export async function list(
  context: AuthedContext,
  query: ListQuery,
): Promise<{ rows: VariantClassDto[]; total: number }> {
  assertBranchInScope(context, query.branchId);
  const seesCost = context.actor.permissions.has("report.profit");
  const field = !seesCost && query.sort.field === "margin" ? "sales" : query.sort.field;
  const column = repo.CLASS_SORT[field];
  const { limit, offset } = pageWindow(query);
  const rows = await repo.classList(db, {
    branchId: query.branchId,
    abc: query.abc,
    xyz: query.xyz,
    action: query.action,
    categoryId: query.categoryId,
    q: query.q ? likePattern(query.q) : undefined,
    order: query.sort.direction === "asc" ? asc(column) : desc(column),
    limit,
    offset,
  });
  return {
    total: num(rows[0]?.total_rows),
    rows: rows.map((row) => ({
      variant: { id: String(row.variant_id), sku: String(row.sku), name: String(row.name) },
      category: { id: String(row.category_id), name: String(row.category_name) },
      branchId: query.branchId,
      abc: String(row.abc) as AbcClass,
      xyz: String(row.xyz) as XyzClass,
      salesPaisa: num(row.sales_paisa),
      qtyMilli: num(row.qty_milli),
      marginBp: seesCost && row.margin_bp !== null ? num(row.margin_bp) : null,
      cvBp: row.cv_bp === null ? null : num(row.cv_bp),
      stockoutDays: num(row.stockout_days),
      lastSoldOn: row.last_sold_on === null ? null : String(row.last_sold_on),
      onHandMilli: num(row.on_hand_milli),
      action: String(row.action) as AssortmentAction,
      reason: String(row.reason),
      computedAt: new Date(String(row.computed_at)).toISOString(),
    })),
  };
}

export async function affinity(
  query: AffinityQuery,
): Promise<{ rows: AffinityPairDto[]; total: number }> {
  const { limit, offset } = pageWindow(query);
  const column = repo.AFFINITY_SORT[query.sort.field];
  const rows = await repo.affinityList(db, {
    productId: query.productId,
    minLiftBp: query.minLiftBp,
    minPairs: query.minPairs,
    order: query.sort.direction === "asc" ? asc(column) : desc(column),
    limit,
    offset,
  });
  return {
    total: num(rows[0]?.total_rows),
    rows: rows.map((row) => ({
      product: { id: String(row.product_id), name: String(row.product_name) },
      related: { id: String(row.related_id), name: String(row.related_name) },
      pairCount: num(row.pair_count),
      confidenceBp: num(row.confidence_bp),
      liftBp: num(row.lift_bp),
      computedAt: new Date(String(row.computed_at)).toISOString(),
    })),
  };
}

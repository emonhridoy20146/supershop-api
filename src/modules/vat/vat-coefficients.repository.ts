import { and, asc, desc, eq, gt, inArray, isNotNull, lte, or, sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { DbOrTx, Tx } from "../../db/client";
import {
  products,
  units,
  variantBranch,
  variantCosts,
  variants,
  vatCoefficientInputs,
  vatCoefficients,
  vatCoefficientValueAdditions,
} from "../../db/schema";

export type CoefficientRow = typeof vatCoefficients.$inferSelect;
export type CoefficientInputRow = typeof vatCoefficientInputs.$inferSelect;
export type CoefficientValueAdditionRow = typeof vatCoefficientValueAdditions.$inferSelect;

export async function findCoefficient(
  database: DbOrTx,
  id: string,
): Promise<CoefficientRow | undefined> {
  const [row] = await database.select().from(vatCoefficients).where(eq(vatCoefficients.id, id));
  return row;
}

export async function lockCoefficient(tx: Tx, id: string): Promise<CoefficientRow | undefined> {
  const [row] = await tx
    .select()
    .from(vatCoefficients)
    .where(eq(vatCoefficients.id, id))
    .for("update");
  return row;
}

/** The declaration in force for an item at a branch, locked. */
export async function lockInForce(
  tx: Tx,
  branchId: string,
  outputVariantId: string,
): Promise<CoefficientRow | undefined> {
  const [row] = await tx
    .select()
    .from(vatCoefficients)
    .where(
      and(
        eq(vatCoefficients.branchId, branchId),
        eq(vatCoefficients.outputVariantId, outputVariantId),
        eq(vatCoefficients.status, "submitted"),
      ),
    )
    .for("update");
  return row;
}

export async function linesOf(database: DbOrTx, ids: readonly string[]) {
  if (ids.length === 0) return { inputs: [], valueAdditions: [] };
  const [inputs, valueAdditions] = await Promise.all([
    database
      .select()
      .from(vatCoefficientInputs)
      .where(inArray(vatCoefficientInputs.coefficientId, [...ids]))
      .orderBy(asc(vatCoefficientInputs.lineNo)),
    database
      .select()
      .from(vatCoefficientValueAdditions)
      .where(inArray(vatCoefficientValueAdditions.coefficientId, [...ids]))
      .orderBy(asc(vatCoefficientValueAdditions.lineNo)),
  ]);
  return { inputs, valueAdditions };
}

export async function replaceLines(
  tx: Tx,
  coefficientId: string,
  inputs: readonly (typeof vatCoefficientInputs.$inferInsert)[],
  valueAdditions: readonly (typeof vatCoefficientValueAdditions.$inferInsert)[],
): Promise<void> {
  // Draft lines only: a submitted declaration's lines are never touched (D-151).
  await tx
    .delete(vatCoefficientInputs)
    .where(eq(vatCoefficientInputs.coefficientId, coefficientId));
  await tx
    .delete(vatCoefficientValueAdditions)
    .where(eq(vatCoefficientValueAdditions.coefficientId, coefficientId));
  if (inputs.length > 0) await tx.insert(vatCoefficientInputs).values([...inputs]);
  if (valueAdditions.length > 0) {
    await tx.insert(vatCoefficientValueAdditions).values([...valueAdditions]);
  }
}

export interface VariantFacts {
  readonly id: string;
  readonly sku: string;
  readonly name: string;
  readonly unit: string | null;
  readonly vatRateBp: number;
  readonly isActive: boolean;
}

export async function variantFacts(
  database: DbOrTx,
  ids: readonly string[],
): Promise<Map<string, VariantFacts>> {
  if (ids.length === 0) return new Map();
  const rows = await database
    .select({
      id: variants.id,
      sku: variants.sku,
      name: variants.name,
      unit: units.code,
      vatRateBp: products.vatRateBp,
      isActive: sql<boolean>`${variants.status} = 'active' and ${products.status} = 'active'`,
    })
    .from(variants)
    .innerJoin(products, eq(products.id, variants.productId))
    .leftJoin(units, eq(units.id, products.baseUnitId))
    .where(inArray(variants.id, [...new Set(ids)]));
  return new Map(rows.map((row) => [row.id, row]));
}

/** Average cost (else last cost) of each variant at a branch, when it has one. */
export async function branchCosts(
  database: DbOrTx,
  branchId: string,
  variantIds: readonly string[],
): Promise<Map<string, number>> {
  if (variantIds.length === 0) return new Map();
  const rows = await database
    .select({
      variantId: variantCosts.variantId,
      avg: variantCosts.avgCostPaisa,
      last: variantCosts.lastCostPaisa,
    })
    .from(variantCosts)
    .where(
      and(eq(variantCosts.branchId, branchId), inArray(variantCosts.variantId, [...variantIds])),
    );
  return new Map(
    rows.flatMap((row) => {
      const cost = row.avg > 0 ? row.avg : (row.last ?? 0);
      return cost > 0 ? [[row.variantId, cost] as const] : [];
    }),
  );
}

export async function listCoefficients(
  database: DbOrTx,
  where: SQL | undefined,
  order: { field: "effectiveFrom" | "createdAt"; direction: "asc" | "desc" },
  window: { limit: number; offset: number },
): Promise<{ rows: CoefficientRow[]; total: number }> {
  const column =
    order.field === "effectiveFrom" ? vatCoefficients.effectiveFrom : vatCoefficients.createdAt;
  const by = order.direction === "asc" ? asc : desc;
  const [rows, [count]] = await Promise.all([
    database
      .select()
      .from(vatCoefficients)
      .where(where)
      .orderBy(by(column), by(vatCoefficients.createdAt))
      .limit(window.limit)
      .offset(window.offset),
    database
      .select({ total: sql<number>`count(*)::int` })
      .from(vatCoefficients)
      .where(where),
  ]);
  return { rows, total: count?.total ?? 0 };
}

/** The selling price (VAT included) of each item at each branch: branch override, else base. */
export async function sellingPrices(
  database: DbOrTx,
  pairs: readonly { branchId: string; variantId: string }[],
): Promise<Map<string, number>> {
  if (pairs.length === 0) return new Map();
  const variantIds = [...new Set(pairs.map((pair) => pair.variantId))];
  const [base, overrides] = await Promise.all([
    database
      .select({ id: variants.id, price: variants.pricePaisa })
      .from(variants)
      .where(inArray(variants.id, variantIds)),
    database
      .select({
        variantId: variantBranch.variantId,
        branchId: variantBranch.branchId,
        price: variantBranch.pricePaisa,
      })
      .from(variantBranch)
      .where(inArray(variantBranch.variantId, variantIds)),
  ]);
  const result = new Map<string, number>();
  for (const pair of pairs) {
    const override = overrides.find(
      (row) => row.variantId === pair.variantId && row.branchId === pair.branchId,
    )?.price;
    const price = override ?? base.find((row) => row.id === pair.variantId)?.price;
    if (price !== undefined) result.set(`${pair.branchId}:${pair.variantId}`, price);
  }
  return result;
}

/**
 * The declarations of these SKUs in force on `date`, per branch and SKU: submitted and started,
 * or superseded by one that has not started by then.
 */
export async function inForceOn(
  database: DbOrTx,
  variantIds: readonly string[],
  date: string,
): Promise<{ id: string; branchId: string; outputVariantId: string; unitPricePaisa: number }[]> {
  if (variantIds.length === 0) return [];
  const successor = alias(vatCoefficients, "successor");
  return database
    .selectDistinctOn([vatCoefficients.branchId, vatCoefficients.outputVariantId], {
      id: vatCoefficients.id,
      branchId: vatCoefficients.branchId,
      outputVariantId: vatCoefficients.outputVariantId,
      unitPricePaisa: vatCoefficients.unitPricePaisa,
    })
    .from(vatCoefficients)
    .leftJoin(successor, eq(successor.id, vatCoefficients.supersededById))
    .where(
      and(
        inArray(vatCoefficients.outputVariantId, [...new Set(variantIds)]),
        lte(vatCoefficients.effectiveFrom, date),
        or(
          eq(vatCoefficients.status, "submitted"),
          and(eq(vatCoefficients.status, "superseded"), gt(successor.effectiveFrom, date)),
        ),
      ),
    )
    .orderBy(
      vatCoefficients.branchId,
      vatCoefficients.outputVariantId,
      desc(vatCoefficients.effectiveFrom),
    );
}

/** The SKU's branch price overrides that are set. */
export async function overriddenBranches(
  database: DbOrTx,
  variantId: string,
): Promise<Set<string>> {
  const rows = await database
    .select({ branchId: variantBranch.branchId })
    .from(variantBranch)
    .where(and(eq(variantBranch.variantId, variantId), isNotNull(variantBranch.pricePaisa)));
  return new Set(rows.map((row) => row.branchId));
}

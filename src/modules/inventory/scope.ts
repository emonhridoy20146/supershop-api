import type { BranchRefDto, LineVariantDto } from "@supershop/shared";
import { eq, inArray } from "drizzle-orm";
import type { DbOrTx } from "../../db/client";
import { branches, products, units, variants } from "../../db/schema";
import { AppError, forbidden, notFound } from "../../lib/errors";
import type { AuthedContext } from "../../lib/request-context";

/**
 * The branch a request is about: the `branchId` filter if given, else the acting branch
 * (`X-Branch-Id`). It must be one of the actor's branches (docs/06-security.md §3, check 2).
 */
export function resolveBranchId(context: AuthedContext, requested?: string | undefined): string {
  const branchId = requested ?? context.branchId;
  if (!branchId) {
    throw new AppError("VALIDATION_FAILED", "Choose a branch first", [
      { path: "header.x-branch-id", message: "Required" },
    ]);
  }
  assertBranchInScope(context, branchId);
  return branchId;
}

export function assertBranchInScope(context: AuthedContext, branchId: string): void {
  const scope = context.actor.branchIds;
  if (scope !== "all" && !scope.has(branchId)) {
    throw forbidden("You do not have access to this branch");
  }
}

/** Whether a row of `branchId` is visible to the actor; used to answer 404 instead of 403. */
export function isBranchVisible(context: AuthedContext, branchId: string): boolean {
  const scope = context.actor.branchIds;
  return scope === "all" || scope.has(branchId);
}

export async function branchRef(database: DbOrTx, branchId: string): Promise<BranchRefDto> {
  const [row] = await database
    .select({ id: branches.id, code: branches.code, name: branches.name })
    .from(branches)
    .where(eq(branches.id, branchId));
  if (!row) throw notFound("Branch");
  return row;
}

export async function branchRefs(
  database: DbOrTx,
  branchIds: readonly string[],
): Promise<Map<string, BranchRefDto>> {
  if (branchIds.length === 0) return new Map();
  const rows = await database
    .select({ id: branches.id, code: branches.code, name: branches.name })
    .from(branches)
    .where(inArray(branches.id, [...new Set(branchIds)]));
  return new Map(rows.map((row) => [row.id, row]));
}

/** The variant summary shown on every document and stock line. */
export async function lineVariants(
  database: DbOrTx,
  variantIds: readonly string[],
): Promise<Map<string, LineVariantDto>> {
  if (variantIds.length === 0) return new Map();
  const rows = await database
    .select({
      id: variants.id,
      sku: variants.sku,
      name: variants.name,
      productName: products.name,
      unitCode: units.code,
      trackExpiry: products.trackExpiry,
    })
    .from(variants)
    .innerJoin(products, eq(products.id, variants.productId))
    .innerJoin(units, eq(units.id, products.baseUnitId))
    .where(inArray(variants.id, [...new Set(variantIds)]));
  return new Map(rows.map((row) => [row.id, row]));
}

export function requireLineVariant(
  map: ReadonlyMap<string, LineVariantDto>,
  variantId: string,
): LineVariantDto {
  const variant = map.get(variantId);
  if (!variant) throw notFound("Product");
  return variant;
}

/**
 * Small helpers shared by the inventory documents (transfers, adjustments, stock counts,
 * repacks): reference DTOs, state errors and the cost-visibility check.
 */
import {
  BUSINESS_RULES,
  businessDateOf,
  CONFLICT_REASONS,
  MILLI,
  type BatchRefDto,
  type LocationRefDto,
  type StockOwnership,
  type UserRefDto,
} from "@supershop/shared";
import { eq, inArray } from "drizzle-orm";
import type { DbOrTx } from "../../db/client";
import { locations, products, stockBatches, users, variants } from "../../db/schema";
import { conflictError, forbidden, notFound, ruleError, type AppError } from "../../lib/errors";
import type { AuthedContext } from "../../lib/request-context";
import { isBranchVisible } from "./scope";

export const canSeeCost = (context: AuthedContext): boolean =>
  context.actor.permissions.has("cost.view");

/** `business_date` of a document written now (docs/07-business-rules.md §14). */
export const today = (): string => businessDateOf(new Date());

/** `409 CONFLICT` for an action the document's status does not allow. */
export function invalidState(message: string, status: string): AppError {
  return conflictError(CONFLICT_REASONS.INVALID_STATE, message, { status });
}

/** The id a client reused belongs to a document the caller may not see. */
export function idTaken(): AppError {
  return conflictError(CONFLICT_REASONS.ID_MISMATCH, "Another document already has this id");
}

const present = (ids: readonly (string | null | undefined)[]): string[] => [
  ...new Set(ids.filter((id): id is string => typeof id === "string")),
];

export async function userRefs(
  database: DbOrTx,
  ids: readonly (string | null | undefined)[],
): Promise<(id: string | null) => UserRefDto | null> {
  const wanted = present(ids);
  const rows =
    wanted.length === 0
      ? []
      : await database
          .select({ id: users.id, name: users.name })
          .from(users)
          .where(inArray(users.id, wanted));
  const map = new Map(rows.map((row) => [row.id, row]));
  return (id) => (id ? (map.get(id) ?? null) : null);
}

export interface BatchInfo extends BatchRefDto {
  readonly variantId: string;
  readonly branchId: string;
  readonly manufactureDate: string | null;
  readonly mrpPaisa: number | null;
  /** SRM-09 */
  readonly ownership: StockOwnership;
  readonly consignmentSupplierId: string | null;
  readonly costPaisa: number;
}

export async function batchInfos(
  database: DbOrTx,
  ids: readonly (string | null | undefined)[],
): Promise<Map<string, BatchInfo>> {
  const wanted = present(ids);
  if (wanted.length === 0) return new Map();
  const rows = await database
    .select({
      id: stockBatches.id,
      batchNo: stockBatches.batchNo,
      expiryDate: stockBatches.expiryDate,
      variantId: stockBatches.variantId,
      branchId: stockBatches.branchId,
      manufactureDate: stockBatches.manufactureDate,
      mrpPaisa: stockBatches.mrpPaisa,
      ownership: stockBatches.ownership,
      consignmentSupplierId: stockBatches.consignmentSupplierId,
      costPaisa: stockBatches.costPaisa,
    })
    .from(stockBatches)
    .where(inArray(stockBatches.id, wanted));
  return new Map(rows.map((row) => [row.id, row]));
}

export function toBatchRef(
  map: ReadonlyMap<string, BatchInfo>,
  batchId: string | null,
): BatchRefDto | null {
  if (!batchId) return null;
  const batch = map.get(batchId);
  return batch ? { id: batch.id, batchNo: batch.batchNo, expiryDate: batch.expiryDate } : null;
}

export async function locationRefs(
  database: DbOrTx,
  ids: readonly (string | null | undefined)[],
): Promise<(id: string) => LocationRefDto> {
  const wanted = present(ids);
  const rows =
    wanted.length === 0
      ? []
      : await database
          .select({ id: locations.id, code: locations.code, name: locations.name })
          .from(locations)
          .where(inArray(locations.id, wanted));
  const map = new Map(rows.map((row) => [row.id, row]));
  return (id) => {
    const row = map.get(id);
    if (!row) throw notFound("Location");
    return row;
  };
}

export interface StockVariantInfo {
  readonly id: string;
  readonly sku: string;
  readonly saleType: "piece" | "weight" | "volume";
  readonly trackExpiry: boolean;
  readonly categoryId: string;
  readonly pricePaisa: number;
}

/** What documents need to know about a SKU before they reach the stock ledger. */
export async function stockVariants(
  database: DbOrTx,
  ids: readonly string[],
): Promise<Map<string, StockVariantInfo>> {
  const wanted = present(ids);
  if (wanted.length === 0) return new Map();
  const rows = await database
    .select({
      id: variants.id,
      sku: variants.sku,
      saleType: products.saleType,
      trackExpiry: products.trackExpiry,
      categoryId: products.categoryId,
      pricePaisa: variants.pricePaisa,
    })
    .from(variants)
    .innerJoin(products, eq(products.id, variants.productId))
    .where(inArray(variants.id, wanted));
  return new Map(rows.map((row) => [row.id, row]));
}

export function requireStockVariant(
  map: ReadonlyMap<string, StockVariantInfo>,
  variantId: string,
): StockVariantInfo {
  const variant = map.get(variantId);
  if (!variant) throw notFound("Product");
  return variant;
}

/** Piece goods move in whole units only (docs/07-business-rules.md §2.2). */
export function assertWholeQty(variant: StockVariantInfo, qtyMilli: number): void {
  if (variant.saleType === "piece" && qtyMilli % MILLI !== 0) {
    throw ruleError(BUSINESS_RULES.QTY_NOT_WHOLE, `${variant.sku} is counted in whole pieces`, {
      variantId: variant.id,
      sku: variant.sku,
    });
  }
}

/** The branches a list covers: the one asked for, else every branch of the actor (null = all). */
export function listScope(
  context: AuthedContext,
  requested: string | undefined,
): readonly string[] | null {
  if (requested) {
    if (!isBranchVisible(context, requested)) {
      throw forbidden("You do not have access to this branch");
    }
    return [requested];
  }
  const scope = context.actor.branchIds;
  return scope === "all" ? null : [...scope];
}

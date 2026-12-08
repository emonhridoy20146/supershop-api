/**
 * Helpers shared by the purchasing documents (purchase orders, goods receipts, purchase returns):
 * line cost resolution (D-043), product checks, references and the draft guards.
 */
import {
  addPaisa,
  BUSINESS_RULES,
  businessDateOf,
  CONFLICT_REASONS,
  lineAmount,
  MAX_AMOUNT_PAISA,
  MILLI,
  milliQty,
  paisa,
  unitCostOf,
  type Paisa,
  type RestrictedClass,
  type SupplierRefDto,
  type UserRefDto,
  type SaleType,
} from "@supershop/shared";
import { eq, inArray, sql } from "drizzle-orm";
import type { DbOrTx } from "../../db/client";
import { bundleComponents, products, suppliers, units, users, variants } from "../../db/schema";
import { AppError, conflictError, notFound, ruleError } from "../../lib/errors";
import type { AuthedContext } from "../../lib/request-context";

export const canSeeCost = (context: AuthedContext): boolean =>
  context.actor.permissions.has("cost.view");

/** A validation error on one field of a document line (`lines.3.qtyMilli`). */
export function lineError(index: number, field: string, message: string): AppError {
  return new AppError("VALIDATION_FAILED", "Check the highlighted fields", [
    { path: `lines.${index}.${field}`, message },
  ]);
}

export function fieldError(path: string, message: string): AppError {
  return new AppError("VALIDATION_FAILED", "Check the highlighted fields", [{ path, message }]);
}

export interface ResolvedCost {
  readonly costPaisa: Paisa;
  readonly lineTotalPaisa: Paisa;
}

/**
 * A line's unit cost and total from whichever one was entered (D-043). The total is
 * authoritative: when it is given, the unit cost is derived from it (rounded half-up) and the
 * total is stored as it stands on the supplier's bill.
 */
export function resolveLineCost(
  index: number,
  line: {
    readonly qtyMilli: number;
    readonly costPaisa?: number | undefined;
    readonly lineTotalPaisa?: number | undefined;
  },
): ResolvedCost {
  if (line.lineTotalPaisa !== undefined) {
    const costPaisa = unitCostOf(line.lineTotalPaisa, line.qtyMilli);
    if (costPaisa > MAX_AMOUNT_PAISA) throw lineError(index, "lineTotalPaisa", "Too large");
    return { costPaisa, lineTotalPaisa: paisa(line.lineTotalPaisa) };
  }
  const costPaisa = line.costPaisa ?? 0;
  // Checked in BigInt first: unit cost × quantity may not fit a safe integer.
  if ((BigInt(costPaisa) * BigInt(line.qtyMilli)) / BigInt(MILLI) > BigInt(MAX_AMOUNT_PAISA)) {
    throw lineError(index, "costPaisa", "The line total is too large");
  }
  return {
    costPaisa: paisa(costPaisa),
    lineTotalPaisa: lineAmount(paisa(costPaisa), milliQty(line.qtyMilli)),
  };
}

/** The sum of line amounts; refuses a document total beyond the largest storable amount. */
export function sumPaisa(amounts: readonly number[], path = "lines"): Paisa {
  const total = amounts.reduce((sum, amount) => sum + BigInt(amount), 0n);
  if (total > BigInt(MAX_AMOUNT_PAISA)) throw fieldError(path, "The document total is too large");
  return addPaisa(...amounts.map((amount) => paisa(amount)));
}

export interface PurchaseVariant {
  readonly id: string;
  readonly sku: string;
  readonly saleType: "piece" | "weight" | "volume";
  readonly trackExpiry: boolean;
  readonly status: "active" | "discontinued" | "blocked";
  readonly productStatus: "active" | "discontinued" | "blocked";
  readonly restrictedClass: RestrictedClass | null;
  readonly pricePaisa: number;
  /** A bundle (CAT-09) is never bought: its components are. */
  readonly isBundle: boolean;
}

export async function purchaseVariants(
  database: DbOrTx,
  variantIds: readonly string[],
): Promise<Map<string, PurchaseVariant>> {
  if (variantIds.length === 0) return new Map();
  const rows = await database
    .select({
      id: variants.id,
      sku: variants.sku,
      saleType: products.saleType,
      trackExpiry: products.trackExpiry,
      status: variants.status,
      productStatus: products.status,
      restrictedClass: products.restrictedClass,
      pricePaisa: variants.pricePaisa,
      isBundle: sql<boolean>`exists (select 1 from ${bundleComponents} where ${bundleComponents.bundleVariantId} = ${variants.id} and ${bundleComponents.isActive})`,
    })
    .from(variants)
    .innerJoin(products, eq(products.id, variants.productId))
    .where(inArray(variants.id, [...new Set(variantIds)]));
  return new Map(rows.map((row) => [row.id, row]));
}

/**
 * Checks the products of a document's lines: they exist, piece-type SKUs come in whole pieces,
 * and — for new purchasing (`purchasable`) — neither the product nor the SKU is discontinued
 * (CAT-13: discontinued = no purchase; blocked = no sale, purchasing stays possible). Goods in
 * banned packaging are never bought (`inbound`, CAT-22), not even against an older order.
 */
export async function checkLineVariants(
  database: DbOrTx,
  lines: readonly { readonly variantId: string; readonly quantities: readonly number[] }[],
  options: {
    readonly purchasable: boolean | ((index: number) => boolean);
    /** Orders and receipts; returns to the supplier take banned goods back out. */
    readonly inbound?: boolean;
  },
): Promise<Map<string, PurchaseVariant>> {
  const found = await purchaseVariants(
    database,
    lines.map((line) => line.variantId),
  );
  lines.forEach((line, index) => {
    const variant = found.get(line.variantId);
    if (!variant) throw lineError(index, "variantId", "Product not found");
    if (variant.isBundle) {
      throw ruleError(
        BUSINESS_RULES.BUNDLE_NOT_STOCKED,
        `${variant.sku} is a bundle: buy its components instead`,
        { variantId: variant.id, sku: variant.sku, line: index + 1 },
      );
    }
    if (variant.saleType === "piece" && line.quantities.some((qty) => qty % MILLI !== 0)) {
      throw ruleError(BUSINESS_RULES.QTY_NOT_WHOLE, `${variant.sku} is counted in whole pieces`, {
        variantId: variant.id,
        sku: variant.sku,
        line: index + 1,
      });
    }
    if (options.inbound !== false && variant.restrictedClass === "banned_packaging") {
      throw ruleError(
        BUSINESS_RULES.PRODUCT_RESTRICTED,
        `${variant.sku} is in banned packaging and cannot be ordered or received`,
        {
          variantId: variant.id,
          sku: variant.sku,
          line: index + 1,
          restrictedClass: variant.restrictedClass,
        },
      );
    }
    const purchasable =
      typeof options.purchasable === "function" ? options.purchasable(index) : options.purchasable;
    if (
      purchasable &&
      (variant.status === "discontinued" || variant.productStatus === "discontinued")
    ) {
      throw ruleError(
        BUSINESS_RULES.PRODUCT_DISCONTINUED,
        `${variant.sku} is discontinued and cannot be purchased`,
        { variantId: variant.id, sku: variant.sku, line: index + 1 },
      );
    }
  });
  return found;
}

export async function supplierRefs(
  database: DbOrTx,
  supplierIds: readonly string[],
): Promise<Map<string, SupplierRefDto>> {
  if (supplierIds.length === 0) return new Map();
  const rows = await database
    .select({ id: suppliers.id, code: suppliers.code, name: suppliers.name })
    .from(suppliers)
    .where(inArray(suppliers.id, [...new Set(supplierIds)]));
  return new Map(rows.map((row) => [row.id, row]));
}

export async function userRefs(
  database: DbOrTx,
  userIds: readonly (string | null)[],
): Promise<(id: string | null) => UserRefDto | null> {
  const ids = [...new Set(userIds.filter((id): id is string => id !== null))];
  const rows =
    ids.length === 0
      ? []
      : await database
          .select({ id: users.id, name: users.name })
          .from(users)
          .where(inArray(users.id, ids));
  const byId = new Map(rows.map((row) => [row.id, row]));
  return (id) => (id ? (byId.get(id) ?? null) : null);
}

export function requireRef<T>(map: ReadonlyMap<string, T>, id: string, what: string): T {
  const value = map.get(id);
  if (!value) throw notFound(what);
  return value;
}

/** `ifUnmodifiedSince` (docs/04-api-conventions.md §6). */
export function assertNotStale(
  row: { readonly updatedAt: Date },
  ifUnmodifiedSince: string | undefined,
  what: string,
): void {
  if (ifUnmodifiedSince && row.updatedAt.getTime() > Date.parse(ifUnmodifiedSince)) {
    throw conflictError(
      CONFLICT_REASONS.STALE,
      `Someone else changed this ${what}. Reload and try again.`,
    );
  }
}

/** Posted receipts and returns are immutable (hard rule 10). */
export function assertDraft(row: { readonly status: string }, what: string): void {
  if (row.status !== "draft") {
    throw ruleError(
      BUSINESS_RULES.DOCUMENT_POSTED,
      `This ${what} is posted and can no longer be changed; correct it with a return`,
    );
  }
}

/** A document's business date: today (Asia/Dhaka) unless given; never in the future. */
export function resolveBusinessDate(requested: string | undefined): string {
  const today = businessDateOf(new Date());
  if (requested !== undefined && requested > today) {
    throw fieldError("businessDate", "The date cannot be in the future");
  }
  return requested ?? today;
}

/** The branch filter of a list: the one asked for, else every branch of the actor. */
export function listBranchScope(
  context: AuthedContext,
  branchId: string | undefined,
): readonly string[] | "all" {
  if (branchId) return [branchId];
  const scope = context.actor.branchIds;
  return scope === "all" ? "all" : [...scope];
}

/** As `variantRefs`, with the base unit and sale type (whole or fractional quantities). */
export async function variantUnitRefs(database: DbOrTx, ids: readonly string[]) {
  if (ids.length === 0) {
    return new Map<
      string,
      { id: string; sku: string; name: string; unitCode: string; saleType: SaleType }
    >();
  }
  const rows = await database
    .select({
      id: variants.id,
      sku: variants.sku,
      name: sql<string>`${products.name} || case when ${variants.name} = 'Standard' then '' else ' — ' || ${variants.name} end`,
      unitCode: units.code,
      saleType: products.saleType,
    })
    .from(variants)
    .innerJoin(products, eq(products.id, variants.productId))
    .innerJoin(units, eq(units.id, products.baseUnitId))
    .where(inArray(variants.id, [...ids]));
  return new Map(rows.map((row) => [row.id, row]));
}

/** SKU and display name ("Product — Variant") of each variant. */
export async function variantRefs(database: DbOrTx, ids: readonly string[]) {
  if (ids.length === 0) return new Map<string, { id: string; sku: string; name: string }>();
  const rows = await database
    .select({
      id: variants.id,
      sku: variants.sku,
      name: sql<string>`${products.name} || case when ${variants.name} = 'Standard' then '' else ' — ' || ${variants.name} end`,
    })
    .from(variants)
    .innerJoin(products, eq(products.id, variants.productId))
    .where(inArray(variants.id, [...ids]));
  return new Map(rows.map((row) => [row.id, row]));
}

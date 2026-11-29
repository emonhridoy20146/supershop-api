/**
 * The supplier–product list (PUR-02, PUR-10): which supplier sells which SKU, under what code,
 * in which pack, with what minimum order and lead time, and what the last receipt cost.
 */
import {
  CONFLICT_REASONS,
  MILLI,
  type Paisa,
  type supplierProductBodySchema,
  type SupplierProductDto,
  type supplierProductListQuerySchema,
  type VariantSupplierDto,
} from "@supershop/shared";
import type { z } from "zod";
import { db, type DbOrTx, type Tx } from "../../db/client";
import { AppError, conflictError, notFound } from "../../lib/errors";
import { newId } from "../../lib/ids";
import type { AuthedContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import * as productsRepository from "./supplier-products.repository";
import type { SupplierProductRow, SupplierProductView } from "./supplier-products.repository";
import * as suppliersRepository from "./suppliers.repository";
import { requireActiveSupplier } from "./suppliers.service";

type TermsInput = z.output<typeof supplierProductBodySchema>;
type ProductListInput = z.output<typeof supplierProductListQuerySchema>;

/** Cost fields are stripped for callers without `cost.view` (docs/06-security.md §3). */
function seesCost(context: AuthedContext): boolean {
  return context.actor.permissions.has("cost.view");
}

function toDto(view: SupplierProductView, withCost: boolean): SupplierProductDto {
  const { terms } = view;
  return {
    variant: {
      id: terms.variantId,
      sku: view.variantSku,
      name: view.variantName,
      productName: view.productName,
    },
    supplierSku: terms.supplierSku,
    pack:
      terms.packId && view.packUnitCode !== null && view.packFactorMilli !== null
        ? { id: terms.packId, unitCode: view.packUnitCode, factorMilli: view.packFactorMilli }
        : null,
    minOrderMilli: terms.minOrderMilli,
    leadTimeDays: terms.leadTimeDays,
    isPreferred: terms.isPreferred,
    ...(withCost ? { lastCostPaisa: terms.lastCostPaisa } : {}),
    lastCostAt: terms.lastCostAt ? terms.lastCostAt.toISOString() : null,
    updatedAt: terms.updatedAt.toISOString(),
  };
}

function snapshot(row: SupplierProductRow) {
  return {
    variantId: row.variantId,
    supplierSku: row.supplierSku,
    packId: row.packId,
    minOrderMilli: row.minOrderMilli,
    leadTimeDays: row.leadTimeDays,
    isPreferred: row.isPreferred,
    isActive: row.isActive,
  };
}

export async function list(
  context: AuthedContext,
  supplierId: string,
  query: ProductListInput,
): Promise<{ rows: SupplierProductDto[]; total: number }> {
  if (!(await suppliersRepository.findSupplier(db, supplierId))) throw notFound("Supplier");
  const { page, pageSize, sort, ...filters } = query;
  const result = await productsRepository.listForSupplier(db, supplierId, filters, {
    page,
    pageSize,
    sort,
  });
  const withCost = seesCost(context);
  return { rows: result.rows.map((view) => toDto(view, withCost)), total: result.total };
}

/** The suppliers of one SKU, the preferred one first (product page, order proposals). */
export async function listForVariant(
  context: AuthedContext,
  query: { variantId: string; status: "active" | "inactive" | "all" },
): Promise<VariantSupplierDto[]> {
  if (!(await productsRepository.findVariant(db, query.variantId))) {
    throw notFound("Product variant");
  }
  const withCost = seesCost(context);
  const views = await productsRepository.listForVariant(db, query.variantId, query.status);
  return views.map((view) => ({
    ...toDto(view, withCost),
    supplier: {
      id: view.terms.supplierId,
      code: view.supplierCode,
      name: view.supplierName,
      isActive: view.supplierIsActive,
    },
  }));
}

function invalid(path: string, message: string): AppError {
  return new AppError("VALIDATION_FAILED", "Check the highlighted fields", [{ path, message }]);
}

/**
 * Sets a supplier's terms for a SKU, listing the SKU for the supplier when it was not (or was
 * removed). One supplier is preferred per SKU: preferring this one takes the flag from the other
 * in the same transaction.
 */
export async function upsert(
  context: AuthedContext,
  supplierId: string,
  variantId: string,
  body: TermsInput,
): Promise<{ product: SupplierProductDto; created: boolean }> {
  await requireActiveSupplier(db, supplierId);
  const variant = await productsRepository.findVariant(db, variantId);
  if (!variant) throw notFound("Product variant");
  if (body.packId && !(await productsRepository.isActivePackOf(db, body.packId, variantId))) {
    throw invalid("packId", "Choose an active pack of this product");
  }
  // Piece-type SKUs are ordered in whole units (docs/07-business-rules.md §2.2).
  if (body.minOrderMilli !== null && !variant.allowsFraction && body.minOrderMilli % MILLI !== 0) {
    throw invalid("minOrderMilli", "This product is ordered in whole units");
  }

  const { ifUnmodifiedSince, ...terms } = body;
  let created = false;
  await db.transaction(async (tx) => {
    await productsRepository.lockVariantSuppliers(tx, variantId);
    const current = await productsRepository.lockTerms(tx, supplierId, variantId);
    if (
      current &&
      ifUnmodifiedSince &&
      current.updatedAt.getTime() > Date.parse(ifUnmodifiedSince)
    ) {
      throw conflictError(
        CONFLICT_REASONS.STALE,
        "Someone else changed these terms. Reload and try again.",
      );
    }
    const now = new Date();
    const stamp = { updatedAt: now, updatedBy: context.actor.id };
    const replacedPreferred = terms.isPreferred
      ? await productsRepository.clearPreferred(tx, variantId, supplierId, stamp)
      : [];
    const saved = current
      ? await productsRepository.updateTerms(tx, current.id, { ...terms, isActive: true, ...stamp })
      : await productsRepository.insertTerms(tx, {
          ...terms,
          id: newId(),
          supplierId,
          variantId,
          createdAt: now,
          createdBy: context.actor.id,
          ...stamp,
        });
    created = !current;
    await audit.record(tx, context, {
      action: "supplier.product_updated",
      entityType: "supplier",
      entityId: supplierId,
      branchId: null,
      before: current ? snapshot(current) : null,
      after: {
        ...snapshot(saved),
        ...(replacedPreferred.length > 0
          ? { replacedPreferredSupplierIds: replacedPreferred }
          : {}),
      },
    });
  });
  const view = await productsRepository.findView(db, supplierId, variantId);
  if (!view) throw notFound("Supplier product");
  return { product: toDto(view, seesCost(context)), created };
}

/** Takes a SKU off a supplier's list. The row stays (inactive) with its last cost. */
export async function remove(
  context: AuthedContext,
  supplierId: string,
  variantId: string,
): Promise<void> {
  if (!(await suppliersRepository.findSupplier(db, supplierId))) throw notFound("Supplier");
  await db.transaction(async (tx) => {
    await productsRepository.lockVariantSuppliers(tx, variantId);
    const current = await productsRepository.lockTerms(tx, supplierId, variantId);
    if (!current?.isActive) throw notFound("Supplier product");
    const saved = await productsRepository.updateTerms(tx, current.id, {
      isActive: false,
      isPreferred: false,
      updatedAt: new Date(),
      updatedBy: context.actor.id,
    });
    await audit.record(tx, context, {
      action: "supplier.product_removed",
      entityType: "supplier",
      entityId: supplierId,
      branchId: null,
      before: snapshot(current),
      after: snapshot(saved),
    });
  });
}

/**
 * Remembers what a SKU last cost from a supplier (PUR-02). Called by goods-receipt posting inside
 * its transaction, once per received line, with the unit cost per base unit and the posting time.
 * Lists the SKU for the supplier when it was not listed; an older receipt posted late does not
 * replace a newer cost.
 */
export async function recordLastCost(
  tx: Tx,
  supplierId: string,
  variantId: string,
  costPaisa: Paisa,
  at: Date,
): Promise<void> {
  if (!Number.isSafeInteger(costPaisa) || costPaisa < 0) {
    throw new Error("a last cost is a whole, non-negative number of paisa");
  }
  await productsRepository.upsertLastCost(tx, {
    id: newId(),
    supplierId,
    variantId,
    costPaisa,
    at,
  });
}

export interface SupplierOrderTerms {
  readonly minOrderMilli: number | null;
  readonly packMilli: number | null;
  readonly packUnitCode: string | null;
}

/** The supplier's minimum order and pack size per SKU, where they are set (PUR-10). */
export async function orderTermsOf(
  database: DbOrTx,
  supplierId: string,
  variantIds: readonly string[],
): Promise<Map<string, SupplierOrderTerms>> {
  const rows = await productsRepository.orderTerms(database, supplierId, variantIds);
  return new Map(
    rows.map((row) => [
      row.variantId,
      {
        minOrderMilli: row.minOrderMilli,
        packMilli: row.packMilli,
        packUnitCode: row.packUnitCode,
      },
    ]),
  );
}

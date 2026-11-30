import {
  BUSINESS_RULES,
  CONFLICT_REASONS,
  formatBDT,
  MAX_BARCODES_PER_VARIANT,
  MILLI,
  paisa,
  type ProductStatus,
  type VariantBranchDto,
  type VariantDto,
} from "@supershop/shared";
import { db, type Tx } from "../../db/client";
import { isPgError, PG_ERROR } from "../../db/errors";
import { AppError, conflictError, forbidden, notFound, ruleError } from "../../lib/errors";
import { newId } from "../../lib/ids";
import { changesOf } from "../../lib/objects";
import type { AuthedContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import { checkBranchAccess } from "../users/access.service";
import { assertFresh, fieldError } from "./common";
import * as productsRepository from "./products.repository";
import type { ProductRow } from "./products.repository";
import { useActiveUnit } from "./units.service";
import { variantBranchDto, variantDtos, variantSnapshot } from "./variant-view";
import {
  assertCodesFree,
  barcodeKindOf,
  InHouseBarcodes,
  mapVariantUniqueViolation,
} from "./variant-writer";
import { branchGroupPrices, groupPriceAbove } from "../pricing/price-groups.service";
import * as variantsRepository from "./variants.repository";
import type { BarcodeRow, PackRow, VariantRow } from "./variants.repository";

/**
 * SKUs after creation (CAT-02, 03, 05, 08, 13): details and MRP, status, barcodes, packs and the
 * per-branch settings. The selling price is not edited here; it changes only through price
 * changes (PRC-01, 02), which keep the history.
 */

async function dtoOf(context: AuthedContext, id: string): Promise<VariantDto> {
  const row = await variantsRepository.findVariant(db, id);
  const [dto] = row ? await variantDtos(context, [row]) : [];
  if (!dto) throw notFound("Variant");
  return dto;
}

export function get(context: AuthedContext, id: string): Promise<VariantDto> {
  return dtoOf(context, id);
}

/** Locks the product and then the SKU (always in this order) for a change to the SKU. */
async function lockForChange(
  tx: Tx,
  id: string,
): Promise<{ product: ProductRow; variant: VariantRow }> {
  const found = await variantsRepository.findVariant(tx, id);
  if (!found) throw notFound("Variant");
  const product = await productsRepository.lockProduct(tx, found.productId);
  const variant = await variantsRepository.lockVariant(tx, id);
  if (!product || !variant) throw notFound("Variant");
  return { product, variant };
}

async function touchProduct(tx: Tx, context: AuthedContext, productId: string, at: Date) {
  await productsRepository.updateProduct(tx, productId, {
    updatedAt: at,
    updatedBy: context.actor.id,
  });
}

/**
 * A new MRP must stay at or above every price of the SKU that is in force (base price, branch
 * overrides) or scheduled (docs/07 §3.2).
 */
async function assertMrpCoversPrices(tx: Tx, variant: VariantRow, mrpPaisa: number): Promise<void> {
  const refuse = (pricePaisa: number, what: string, details: Record<string, unknown>) =>
    ruleError(
      BUSINESS_RULES.PRICE_ABOVE_MRP,
      `${what} ${formatBDT(paisa(pricePaisa))} would be above the MRP ${formatBDT(paisa(mrpPaisa))}; lower the price first`,
      { field: "mrpPaisa", mrpPaisa, pricePaisa, ...details },
    );
  if (variant.pricePaisa > mrpPaisa) throw refuse(variant.pricePaisa, "The selling price", {});
  const override = await variantsRepository.overrideAbove(tx, variant.id, mrpPaisa);
  if (override) {
    throw refuse(override.pricePaisa, "A branch price", { branchId: override.branchId });
  }
  const groupPrice = await groupPriceAbove(tx, variant.id, mrpPaisa);
  if (groupPrice) {
    throw refuse(groupPrice.pricePaisa, "A price group's price", {
      priceGroupId: groupPrice.priceGroupId,
    });
  }
  const scheduled = await variantsRepository.scheduledPriceAbove(tx, variant.id, mrpPaisa);
  if (scheduled) {
    throw refuse(scheduled.newPricePaisa, "A scheduled price", {
      priceChangeId: scheduled.id,
      effectiveAt: scheduled.effectiveAt.toISOString(),
    });
  }
}

export async function update(
  context: AuthedContext,
  id: string,
  body: {
    name?: string | undefined;
    attributes?: Record<string, string> | undefined;
    mrpPaisa?: number | null | undefined;
    isDefault?: true | undefined;
    sortOrder?: number | undefined;
    scaleCode?: string | null | undefined;
    contentCount?: number | null | undefined;
    ifUnmodifiedSince?: string | undefined;
  },
): Promise<VariantDto> {
  const changes = changesOf(body);
  await db
    .transaction(async (tx) => {
      const { variant: current } = await lockForChange(tx, id);
      assertFresh(current, body.ifUnmodifiedSince, "variant");
      if (
        changes.mrpPaisa !== undefined &&
        changes.mrpPaisa !== null &&
        changes.mrpPaisa !== current.mrpPaisa
      ) {
        await assertMrpCoversPrices(tx, current, changes.mrpPaisa);
      }
      const now = new Date();
      if (changes.isDefault && !current.isDefault) {
        if (current.status === "blocked") {
          throw ruleError(
            BUSINESS_RULES.LAST_VARIANT,
            "A blocked variant cannot be the default; unblock it first",
            { field: "isDefault" },
          );
        }
        await variantsRepository.clearDefault(tx, current.productId, now);
      }
      const updated = await variantsRepository.updateVariant(tx, id, {
        ...changes,
        updatedAt: now,
        updatedBy: context.actor.id,
      });
      await touchProduct(tx, context, current.productId, now);
      await audit.record(tx, context, {
        action: "variant.updated",
        entityType: "variant",
        entityId: id,
        branchId: null,
        before: variantSnapshot(current),
        after: variantSnapshot(updated),
      });
    })
    .catch((error: unknown) => {
      // CAT-06: one scale code stands for one SKU.
      if (isPgError(error, PG_ERROR.UNIQUE_VIOLATION, "variants_scale_code_uq")) {
        throw conflictError(CONFLICT_REASONS.DUPLICATE, "Another SKU already has this scale code", {
          field: "scaleCode",
        });
      }
      throw error;
    });
  return dtoOf(context, id);
}

/**
 * CAT-13 for one SKU. A product keeps at least one active SKU, and its default SKU cannot be
 * blocked: choose another default first, or change the status of the whole product.
 */
export async function setStatus(
  context: AuthedContext,
  id: string,
  body: { status: ProductStatus; reason: string },
): Promise<VariantDto> {
  await db.transaction(async (tx) => {
    const { variant: current } = await lockForChange(tx, id);
    if (current.status === body.status) return;
    if (body.status !== "active") {
      const others = await variantsRepository.countOtherActiveVariants(tx, current.productId, id);
      if (others === 0) {
        throw ruleError(
          BUSINESS_RULES.LAST_VARIANT,
          "This is the last active variant; change the status of the product instead",
        );
      }
      if (body.status === "blocked" && current.isDefault) {
        throw ruleError(
          BUSINESS_RULES.LAST_VARIANT,
          "The default variant cannot be blocked; make another variant the default first",
        );
      }
    }
    const now = new Date();
    await variantsRepository.updateVariant(tx, id, {
      status: body.status,
      updatedAt: now,
      updatedBy: context.actor.id,
    });
    await touchProduct(tx, context, current.productId, now);
    await audit.record(tx, context, {
      action: "variant.status_changed",
      entityType: "variant",
      entityId: id,
      branchId: null,
      before: { status: current.status },
      after: { status: body.status },
      reason: body.reason,
    });
  });
  return dtoOf(context, id);
}

// ---------------------------------------------------------------------------------------------
// Barcodes (CAT-03)

function activeOf<T extends { isActive: boolean }>(rows: readonly T[]): T[] {
  return rows.filter((row) => row.isActive);
}

/** Adds a printed or generated barcode to a SKU. Idempotent on the barcode `id`. */
export async function addBarcode(
  context: AuthedContext,
  variantId: string,
  body: {
    id: string;
    code?: string | undefined;
    generate?: true | undefined;
    packQtyMilli: number;
    packId: string | null;
    isPrimary: boolean;
  },
): Promise<{ variant: VariantDto; created: boolean }> {
  const existing = await variantsRepository.findBarcode(db, body.id);
  if (existing) {
    if (
      existing.variantId !== variantId ||
      (body.code !== undefined && existing.code !== body.code)
    ) {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "A different barcode already has this id");
    }
    return { variant: await dtoOf(context, variantId), created: false };
  }
  try {
    await db.transaction(async (tx) => {
      const { product, variant } = await lockForChange(tx, variantId);
      const current = activeOf(await variantsRepository.barcodesOf(tx, [variantId]));
      if (current.length >= MAX_BARCODES_PER_VARIANT) {
        throw fieldError("id", `A SKU has at most ${MAX_BARCODES_PER_VARIANT} barcodes`);
      }
      if (product.saleType === "piece" && body.packQtyMilli % MILLI !== 0) {
        throw fieldError("packQtyMilli", "Pieces are sold whole");
      }
      if (body.packId) {
        const pack = await variantsRepository.findPack(tx, body.packId);
        if (!pack || pack.variantId !== variantId || !pack.isActive) {
          throw fieldError("packId", "This pack does not belong to the SKU");
        }
        if (pack.factorMilli !== body.packQtyMilli) {
          throw fieldError("packQtyMilli", "A pack barcode sells exactly the pack's quantity");
        }
      }
      if (body.code !== undefined) await assertCodesFree(tx, [{ code: body.code, path: "code" }]);
      const code = body.code ?? (await new InHouseBarcodes(tx).issue());
      const now = new Date();
      // One primary barcode per SKU: the first unit barcode becomes it when there is none.
      const isPrimary =
        body.isPrimary || (body.packId === null && !current.some((barcode) => barcode.isPrimary));
      if (isPrimary) await variantsRepository.clearPrimaryBarcode(tx, variantId, now);
      const [row] = await variantsRepository.insertBarcodes(tx, [
        {
          id: body.id,
          variantId,
          code,
          kind: body.code === undefined ? "inhouse" : barcodeKindOf(code),
          packQtyMilli: body.packQtyMilli,
          packId: body.packId,
          isPrimary,
          createdAt: now,
          updatedAt: now,
          createdBy: context.actor.id,
          updatedBy: context.actor.id,
        },
      ]);
      await touchProduct(tx, context, variant.productId, now);
      await audit.record(tx, context, {
        action: "barcode.added",
        entityType: "variant",
        entityId: variantId,
        branchId: null,
        after: {
          barcodeId: body.id,
          code,
          kind: row?.kind,
          packQtyMilli: body.packQtyMilli,
          packId: body.packId,
          isPrimary,
        },
      });
    });
  } catch (error) {
    mapVariantUniqueViolation(error);
  }
  return { variant: await dtoOf(context, variantId), created: true };
}

async function loadBarcode(tx: Tx, variantId: string, barcodeId: string): Promise<BarcodeRow> {
  const row = await variantsRepository.findBarcode(tx, barcodeId);
  if (!row || row.variantId !== variantId) throw notFound("Barcode");
  return row;
}

/**
 * Removes a barcode from use. The row is kept (old documents and labels refer to it) and the
 * code becomes free for another SKU. When the primary barcode goes, the oldest remaining unit
 * barcode takes its place.
 */
export async function removeBarcode(
  context: AuthedContext,
  variantId: string,
  barcodeId: string,
): Promise<VariantDto> {
  await db.transaction(async (tx) => {
    const { variant } = await lockForChange(tx, variantId);
    const barcode = await loadBarcode(tx, variantId, barcodeId);
    if (!barcode.isActive) return;
    const now = new Date();
    await variantsRepository.updateBarcode(tx, barcodeId, {
      isActive: false,
      isPrimary: false,
      updatedAt: now,
      updatedBy: context.actor.id,
    });
    let promoted: string | null = null;
    if (barcode.isPrimary) {
      const next = activeOf(await variantsRepository.barcodesOf(tx, [variantId]))
        .filter((row) => row.packId === null)
        .sort(
          (a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id),
        )[0];
      if (next) {
        await variantsRepository.updateBarcode(tx, next.id, { isPrimary: true, updatedAt: now });
        promoted = next.code;
      }
    }
    await touchProduct(tx, context, variant.productId, now);
    await audit.record(tx, context, {
      action: "barcode.removed",
      entityType: "variant",
      entityId: variantId,
      branchId: null,
      before: { barcodeId, code: barcode.code, isPrimary: barcode.isPrimary },
      after: { isActive: false, newPrimary: promoted },
    });
  });
  return dtoOf(context, variantId);
}

// ---------------------------------------------------------------------------------------------
// Packs (CAT-05)

function packSnapshot(row: PackRow) {
  return {
    packId: row.id,
    unitId: row.unitId,
    factorMilli: row.factorMilli,
    isPurchaseDefault: row.isPurchaseDefault,
    isActive: row.isActive,
  };
}

/** Adds a pack unit (and optionally its barcode) to a SKU. Idempotent on the pack `id`. */
export async function addPack(
  context: AuthedContext,
  variantId: string,
  body: {
    id: string;
    unitId: string;
    factorMilli: number;
    isPurchaseDefault: boolean;
    barcode: string | null;
  },
): Promise<{ variant: VariantDto; created: boolean }> {
  const existing = await variantsRepository.findPack(db, body.id);
  if (existing) {
    if (
      existing.variantId !== variantId ||
      existing.unitId !== body.unitId ||
      existing.factorMilli !== body.factorMilli
    ) {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "A different pack already has this id");
    }
    return { variant: await dtoOf(context, variantId), created: false };
  }
  try {
    await db.transaction(async (tx) => {
      const { product, variant } = await lockForChange(tx, variantId);
      if (body.unitId === product.baseUnitId) {
        throw fieldError("unitId", "A pack needs its own unit (carton, dozen …)");
      }
      if (product.saleType === "piece" && body.factorMilli % MILLI !== 0) {
        throw fieldError("factorMilli", "A pack holds whole pieces");
      }
      await useActiveUnit(tx, body.unitId, "unitId");
      const sameShape = await variantsRepository.findPackByShape(
        tx,
        variantId,
        body.unitId,
        body.factorMilli,
      );
      if (sameShape) {
        throw new AppError(
          "CONFLICT",
          sameShape.isActive
            ? "This SKU already has a pack of this unit and size"
            : "This SKU has a deactivated pack of this unit and size; reactivate it instead",
          { reason: CONFLICT_REASONS.DUPLICATE, field: "factorMilli", packId: sameShape.id },
        );
      }
      if (body.barcode !== null) {
        await assertCodesFree(tx, [{ code: body.barcode, path: "barcode" }]);
      }
      const now = new Date();
      const stamp = {
        createdAt: now,
        updatedAt: now,
        createdBy: context.actor.id,
        updatedBy: context.actor.id,
      };
      if (body.isPurchaseDefault) await variantsRepository.clearPurchaseDefault(tx, variantId, now);
      const [pack] = await variantsRepository.insertPacks(tx, [
        {
          id: body.id,
          variantId,
          unitId: body.unitId,
          factorMilli: body.factorMilli,
          isPurchaseDefault: body.isPurchaseDefault,
          ...stamp,
        },
      ]);
      if (!pack) throw new Error("pack insert returned nothing");
      if (body.barcode !== null) {
        await variantsRepository.insertBarcodes(tx, [
          {
            id: newId(),
            variantId,
            code: body.barcode,
            kind: barcodeKindOf(body.barcode),
            packQtyMilli: body.factorMilli,
            packId: pack.id,
            isPrimary: false,
            ...stamp,
          },
        ]);
      }
      await touchProduct(tx, context, variant.productId, now);
      await audit.record(tx, context, {
        action: "pack.added",
        entityType: "variant",
        entityId: variantId,
        branchId: null,
        after: { ...packSnapshot(pack), barcode: body.barcode },
      });
    });
  } catch (error) {
    mapVariantUniqueViolation(error);
  }
  return { variant: await dtoOf(context, variantId), created: true };
}

async function loadPack(tx: Tx, variantId: string, packId: string): Promise<PackRow> {
  const row = await variantsRepository.findPack(tx, packId);
  if (!row || row.variantId !== variantId) throw notFound("Pack");
  return row;
}

/** Makes a pack the SKU's default purchase unit, or takes that role away. */
export async function updatePack(
  context: AuthedContext,
  variantId: string,
  packId: string,
  body: { isPurchaseDefault: boolean; ifUnmodifiedSince?: string | undefined },
): Promise<VariantDto> {
  await db.transaction(async (tx) => {
    const { variant } = await lockForChange(tx, variantId);
    const current = await loadPack(tx, variantId, packId);
    assertFresh(current, body.ifUnmodifiedSince, "pack");
    if (current.isPurchaseDefault === body.isPurchaseDefault) return;
    if (body.isPurchaseDefault && !current.isActive) {
      throw conflictError(CONFLICT_REASONS.INVALID_STATE, "This pack is deactivated");
    }
    const now = new Date();
    if (body.isPurchaseDefault) await variantsRepository.clearPurchaseDefault(tx, variantId, now);
    const updated = await variantsRepository.updatePack(tx, packId, {
      isPurchaseDefault: body.isPurchaseDefault,
      updatedAt: now,
      updatedBy: context.actor.id,
    });
    await touchProduct(tx, context, variant.productId, now);
    await audit.record(tx, context, {
      action: "pack.updated",
      entityType: "variant",
      entityId: variantId,
      branchId: null,
      before: packSnapshot(current),
      after: packSnapshot(updated),
    });
  });
  return dtoOf(context, variantId);
}

/**
 * Deactivates a pack (its barcodes stop scanning with it) or brings it back. Packs are never
 * deleted: purchase documents refer to them.
 */
export async function setPackActive(
  context: AuthedContext,
  variantId: string,
  packId: string,
  isActive: boolean,
): Promise<VariantDto> {
  await db.transaction(async (tx) => {
    const { variant } = await lockForChange(tx, variantId);
    const current = await loadPack(tx, variantId, packId);
    if (current.isActive === isActive) return;
    const now = new Date();
    if (isActive) await useActiveUnit(tx, current.unitId, "unitId");
    const updated = await variantsRepository.updatePack(tx, packId, {
      isActive,
      // A returning pack does not take the purchase default back by itself.
      isPurchaseDefault: false,
      updatedAt: now,
      updatedBy: context.actor.id,
    });
    const removedBarcodes = isActive
      ? []
      : await variantsRepository.deactivatePackBarcodes(tx, packId, now, context.actor.id);
    await touchProduct(tx, context, variant.productId, now);
    await audit.record(tx, context, {
      action: isActive ? "pack.updated" : "pack.removed",
      entityType: "variant",
      entityId: variantId,
      branchId: null,
      before: packSnapshot(current),
      after: { ...packSnapshot(updated), removedBarcodes },
    });
  });
  return dtoOf(context, variantId);
}

// ---------------------------------------------------------------------------------------------
// Per-branch settings (CAT-08)

/** The branch must be one of the actor's branches (docs/06-security.md §3, check 2). */
async function assertBranch(context: AuthedContext, branchId: string, forWrite: boolean) {
  const access = await checkBranchAccess(context.actor, branchId);
  if (access === "forbidden") throw forbidden("You do not have access to this branch");
  if (access === "inactive" && forWrite) {
    throw ruleError(BUSINESS_RULES.BRANCH_INACTIVE, "This branch is deactivated");
  }
}

async function branchDto(variant: VariantRow, branchId: string): Promise<VariantBranchDto> {
  const [row, costs] = await Promise.all([
    variantsRepository.findVariantBranch(db, variant.id, branchId),
    variantsRepository.costRows(db, [variant.id], branchId),
  ]);
  const group = await branchGroupPrices(db, branchId, [variant.id]);
  return variantBranchDto(
    variant,
    branchId,
    row,
    costs[0]?.onHandMilli ?? 0,
    group.prices.get(variant.id) ?? null,
  );
}

export async function getBranchSettings(
  context: AuthedContext,
  variantId: string,
  branchId: string,
): Promise<VariantBranchDto> {
  await assertBranch(context, branchId, false);
  const variant = await variantsRepository.findVariant(db, variantId);
  if (!variant) throw notFound("Variant");
  return branchDto(variant, branchId);
}

/** Sets listing and min/max/reorder levels of a SKU in a branch; the override price is kept. */
export async function putBranchSettings(
  context: AuthedContext,
  variantId: string,
  branchId: string,
  body: {
    isListed: boolean;
    minQtyMilli: number | null;
    maxQtyMilli: number | null;
    reorderQtyMilli: number | null;
    legalMaxQtyMilli?: number | null | undefined;
    ifUnmodifiedSince?: string | undefined;
  },
): Promise<VariantBranchDto> {
  await assertBranch(context, branchId, true);
  const variant = await db.transaction(async (tx) => {
    const locked = await variantsRepository.lockVariant(tx, variantId);
    if (!locked) throw notFound("Variant");
    const current = await variantsRepository.findVariantBranch(tx, variantId, branchId);
    if (current) assertFresh(current, body.ifUnmodifiedSince, "branch setting");
    const settings = {
      isListed: body.isListed,
      minQtyMilli: body.minQtyMilli,
      maxQtyMilli: body.maxQtyMilli,
      reorderQtyMilli: body.reorderQtyMilli,
      // INV-11: left out keeps the stored legal maximum.
      legalMaxQtyMilli:
        body.legalMaxQtyMilli === undefined
          ? (current?.legalMaxQtyMilli ?? null)
          : body.legalMaxQtyMilli,
    };
    await variantsRepository.upsertVariantBranchSettings(tx, {
      id: newId(),
      variantId,
      branchId,
      ...settings,
      updatedAt: new Date(),
      updatedBy: context.actor.id,
    });
    await audit.record(tx, context, {
      action: "variant.branch_updated",
      entityType: "variant",
      entityId: variantId,
      branchId,
      before: current
        ? {
            isListed: current.isListed,
            minQtyMilli: current.minQtyMilli,
            maxQtyMilli: current.maxQtyMilli,
            reorderQtyMilli: current.reorderQtyMilli,
            legalMaxQtyMilli: current.legalMaxQtyMilli,
          }
        : null,
      after: settings,
    });
    return locked;
  });
  return branchDto(variant, branchId);
}

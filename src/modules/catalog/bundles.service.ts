/**
 * Bundles (CAT-09): a bundle SKU is sold as one line at its own price; when it sells, its
 * components leave stock (the sale service issues them). The bundle itself holds no stock: the
 * stock ledger and purchasing refuse it (`BUNDLE_NOT_STOCKED`). A bundle cannot contain a bundle,
 * and no infant-formula product can be bundled (PRC-18, a bundle is a price offer).
 */
import {
  addPaisa,
  BUSINESS_RULES,
  CONFLICT_REASONS,
  lineAmount,
  MILLI,
  milliQty,
  paisa,
  type BundleComponentInput,
  type BundleDto,
} from "@supershop/shared";
import { db } from "../../db/client";
import { AppError, conflictError, notFound, ruleError } from "../../lib/errors";
import { newId } from "../../lib/ids";
import type { AuthedContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import * as bundlesRepository from "./bundles.repository";

type ComponentRow = Awaited<ReturnType<typeof bundlesRepository.componentsOf>>[number];

function toDto(
  variant: { readonly id: string; readonly pricePaisa: number },
  rows: readonly ComponentRow[],
): BundleDto {
  const active = rows.filter((row) => row.isActive);
  const updated = rows.reduce<Date | null>(
    (latest, row) => (latest === null || row.updatedAt > latest ? row.updatedAt : latest),
    null,
  );
  return {
    variantId: variant.id,
    isBundle: active.length > 0,
    components: active.map((row) => ({
      variant: {
        id: row.componentVariantId,
        sku: row.sku,
        name: row.name,
        unitCode: row.unitCode,
        pricePaisa: row.pricePaisa,
      },
      qtyMilli: row.qtyMilli,
    })),
    componentsValuePaisa: addPaisa(
      ...active.map((row) => lineAmount(paisa(row.pricePaisa), milliQty(row.qtyMilli))),
    ),
    pricePaisa: variant.pricePaisa,
    updatedAt: updated?.toISOString() ?? null,
  };
}

export async function get(_context: AuthedContext, variantId: string): Promise<BundleDto> {
  const variant = await bundlesRepository.findVariant(db, variantId);
  if (!variant) throw notFound("Product");
  return toDto(variant, await bundlesRepository.componentsOf(db, variantId));
}

function componentError(index: number, message: string): AppError {
  return new AppError("VALIDATION_FAILED", "Check the highlighted fields", [
    { path: `components.${index}.variantId`, message },
  ]);
}

export async function set(
  context: AuthedContext,
  variantId: string,
  body: {
    readonly components: readonly BundleComponentInput[];
    readonly ifUnmodifiedSince?: string | undefined;
  },
): Promise<BundleDto> {
  const now = new Date();
  await db.transaction(async (tx) => {
    const locked = await bundlesRepository.lockVariants(tx, [
      variantId,
      ...body.components.map((component) => component.variantId),
    ]);
    const bundle = locked.get(variantId);
    if (!bundle) throw notFound("Product");
    const current = await bundlesRepository.componentsOf(tx, variantId);
    const lastChange = current.reduce(
      (latest, row) => Math.max(latest, row.updatedAt.getTime()),
      0,
    );
    if (body.ifUnmodifiedSince && lastChange > Date.parse(body.ifUnmodifiedSince)) {
      throw conflictError(
        CONFLICT_REASONS.STALE,
        "Someone else changed this bundle. Reload and try again.",
      );
    }
    const wasBundle = current.some((row) => row.isActive);

    if (body.components.length > 0) {
      if (bundle.saleType !== "piece") {
        throw ruleError(
          BUSINESS_RULES.SALE_TYPE_UNIT,
          `${bundle.sku} must be sold by the piece to be a bundle`,
          {
            variantId,
          },
        );
      }
      if (bundle.restrictedClass === "infant_formula") {
        throw ruleError(
          BUSINESS_RULES.PROMOTION_RESTRICTED_ITEM,
          `${bundle.sku} is infant formula and cannot be sold as a bundle`,
          { variantIds: [variantId] },
        );
      }
      const usedIn = await bundlesRepository.bundlesUsing(tx, variantId, variantId);
      if (usedIn.length > 0) {
        throw ruleError(
          BUSINESS_RULES.BUNDLE_NESTED,
          `${bundle.sku} is a component of another bundle and cannot be a bundle itself`,
          { bundles: usedIn },
        );
      }
      if (!wasBundle && (await bundlesRepository.hasStock(tx, variantId))) {
        throw ruleError(
          BUSINESS_RULES.BUNDLE_HAS_STOCK,
          `${bundle.sku} has stock; sell or adjust it to zero before making it a bundle`,
          { variantId },
        );
      }
      const nested = await bundlesRepository.bundlesAmong(
        tx,
        body.components.map((component) => component.variantId),
      );
      const restricted: string[] = [];
      body.components.forEach((component, index) => {
        const variant = locked.get(component.variantId);
        if (!variant) throw componentError(index, "Product not found");
        if (component.variantId === variantId || nested.has(component.variantId)) {
          throw ruleError(
            BUSINESS_RULES.BUNDLE_NESTED,
            `${variant.sku} is a bundle and cannot be a component`,
            { variantId: component.variantId, line: index + 1 },
          );
        }
        if (variant.status === "blocked" || variant.productStatus === "blocked") {
          throw ruleError(BUSINESS_RULES.PRODUCT_BLOCKED, `${variant.sku} is blocked from sale`, {
            variantId: component.variantId,
            line: index + 1,
          });
        }
        if (variant.saleType === "piece" && component.qtyMilli % MILLI !== 0) {
          throw ruleError(
            BUSINESS_RULES.QTY_NOT_WHOLE,
            `${variant.sku} is counted in whole pieces`,
            {
              variantId: component.variantId,
              line: index + 1,
            },
          );
        }
        if (variant.restrictedClass === "infant_formula") restricted.push(component.variantId);
      });
      if (restricted.length > 0) {
        throw ruleError(
          BUSINESS_RULES.PROMOTION_RESTRICTED_ITEM,
          "Infant formula cannot be part of a bundle",
          { variantIds: restricted },
        );
      }
    }

    const wanted = new Map(body.components.map((c) => [c.variantId, c.qtyMilli]));
    const before = current
      .filter((row) => row.isActive)
      .map((row) => ({ variantId: row.componentVariantId, qtyMilli: row.qtyMilli }));
    const unchanged =
      before.length === wanted.size &&
      before.every((row) => wanted.get(row.variantId) === row.qtyMilli);
    if (unchanged) return;

    for (const component of body.components) {
      await bundlesRepository.upsertComponent(tx, {
        id: newId(),
        bundleVariantId: variantId,
        componentVariantId: component.variantId,
        qtyMilli: component.qtyMilli,
        actorId: context.actor.id,
        now,
      });
    }
    await bundlesRepository.deactivateComponents(
      tx,
      current
        .filter((row) => row.isActive && !wanted.has(row.componentVariantId))
        .map((row) => row.id),
      context.actor.id,
      now,
    );
    await audit.record(tx, context, {
      action: "bundle.changed",
      entityType: "variant",
      entityId: variantId,
      branchId: null,
      before: { components: before },
      after: {
        components: body.components.map((c) => ({ variantId: c.variantId, qtyMilli: c.qtyMilli })),
      },
    });
  });
  return get(context, variantId);
}

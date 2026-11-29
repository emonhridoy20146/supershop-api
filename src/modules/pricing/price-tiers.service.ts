/**
 * Quantity price tiers (PRC-08): with at least `minQtyMilli` of a SKU on the bill, each unit
 * costs the tier price. Tiers are company-wide and replaced as a whole; a tier must be cheaper
 * than the SKU's base price and within its MRP, and larger quantities never cost more (the shared
 * schema checks the order). No tier for infant formula (PRC-18: a quantity discount is a price
 * offer). Removed tiers are kept inactive so terminals see the removal (docs/08 §4).
 */
import {
  BUSINESS_RULES,
  CONFLICT_REASONS,
  MILLI,
  type PriceTier,
  type PriceTierDto,
} from "@supershop/shared";
import { db } from "../../db/client";
import { conflictError, notFound, ruleError } from "../../lib/errors";
import { newId } from "../../lib/ids";
import type { AuthedContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import * as tiersRepository from "./price-tiers.repository";
import type { PriceTierRow } from "./price-tiers.repository";

function toDtos(rows: readonly PriceTierRow[]): PriceTierDto[] {
  return rows
    .filter((row) => row.isActive)
    .map((row) => ({ minQtyMilli: row.minQtyMilli, pricePaisa: row.pricePaisa }));
}

export async function list(_context: AuthedContext, variantId: string): Promise<PriceTierDto[]> {
  if (!(await tiersRepository.variantExists(db, variantId))) throw notFound("Product");
  return toDtos(await tiersRepository.tiersOf(db, variantId));
}

export async function set(
  context: AuthedContext,
  variantId: string,
  body: { readonly tiers: readonly PriceTier[]; readonly ifUnmodifiedSince?: string | undefined },
): Promise<PriceTierDto[]> {
  const now = new Date();
  await db.transaction(async (tx) => {
    const variant = await tiersRepository.lockVariant(tx, variantId);
    if (!variant) throw notFound("Product");
    const current = await tiersRepository.tiersOf(tx, variantId);
    const lastChange = current.reduce(
      (latest, row) => Math.max(latest, row.updatedAt.getTime()),
      0,
    );
    if (body.ifUnmodifiedSince && lastChange > Date.parse(body.ifUnmodifiedSince)) {
      throw conflictError(
        CONFLICT_REASONS.STALE,
        "Someone else changed these price tiers. Reload and try again.",
      );
    }
    if (body.tiers.length > 0 && variant.restrictedClass === "infant_formula") {
      throw ruleError(
        BUSINESS_RULES.PROMOTION_RESTRICTED_ITEM,
        `${variant.sku} is infant formula: no quantity discounts`,
        { variantIds: [variantId] },
      );
    }
    body.tiers.forEach((tier, index) => {
      if (variant.saleType === "piece" && tier.minQtyMilli % MILLI !== 0) {
        throw ruleError(BUSINESS_RULES.QTY_NOT_WHOLE, `${variant.sku} is counted in whole pieces`, {
          variantId,
          tier: index + 1,
        });
      }
      if (tier.pricePaisa >= variant.pricePaisa) {
        throw ruleError(
          BUSINESS_RULES.PRICE_TIER_NOT_LOWER,
          "A tier price must be lower than the SKU's price",
          { tier: index + 1, pricePaisa: variant.pricePaisa },
        );
      }
      if (variant.mrpPaisa !== null && tier.pricePaisa > variant.mrpPaisa) {
        throw ruleError(BUSINESS_RULES.PRICE_ABOVE_MRP, "A tier price cannot exceed the MRP", {
          tier: index + 1,
          mrpPaisa: variant.mrpPaisa,
        });
      }
    });

    const before = toDtos(current);
    const unchanged =
      before.length === body.tiers.length &&
      before.every(
        (row, index) =>
          row.minQtyMilli === body.tiers[index]?.minQtyMilli &&
          row.pricePaisa === body.tiers[index]?.pricePaisa,
      );
    if (unchanged) return;

    for (const tier of body.tiers) {
      await tiersRepository.upsertTier(tx, {
        id: newId(),
        variantId,
        minQtyMilli: tier.minQtyMilli,
        pricePaisa: tier.pricePaisa,
        actorId: context.actor.id,
        now,
      });
    }
    const kept = new Set<number>(body.tiers.map((tier) => tier.minQtyMilli));
    await tiersRepository.deactivateTiers(
      tx,
      current.filter((row) => row.isActive && !kept.has(row.minQtyMilli)).map((row) => row.id),
      context.actor.id,
      now,
    );
    await audit.record(tx, context, {
      action: "price_tiers.changed",
      entityType: "variant",
      entityId: variantId,
      branchId: null,
      before: { tiers: before },
      after: {
        tiers: body.tiers.map((t) => ({ minQtyMilli: t.minQtyMilli, pricePaisa: t.pricePaisa })),
      },
    });
  });
  return list(context, variantId);
}

/**
 * Price controls: government-fixed maximum prices (PRC-10), which the engine treats as a hard
 * block at the counter, and per-customer purchase limits during shortages (PRC-20), company-wide
 * or for one branch. Both are synced to counters, so rows are switched off, never deleted.
 */
import {
  CONFLICT_REASONS,
  type governmentPriceListQuerySchema,
  type GovernmentPriceDto,
  type PurchaseLimitDto,
  type purchaseLimitListQuerySchema,
  type PurchaseLimitPeriod,
} from "@supershop/shared";
import type { z } from "zod";
import { db } from "../../db/client";
import { isPgError, PG_ERROR } from "../../db/errors";
import { conflictError, forbidden, notFound } from "../../lib/errors";
import { newId } from "../../lib/ids";
import type { AuthedContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import { assertBranchInScope } from "../inventory/scope";
import * as controlsRepository from "./price-controls.repository";

type GovernmentView = NonNullable<
  Awaited<ReturnType<typeof controlsRepository.findGovernmentPrice>>
>;
type LimitView = NonNullable<Awaited<ReturnType<typeof controlsRepository.findLimitView>>>;

function governmentDto(row: GovernmentView): GovernmentPriceDto {
  const { price } = row;
  return {
    id: price.id,
    variantId: price.variantId,
    variant: { id: price.variantId, sku: row.variantSku, name: row.variantName },
    maxPricePaisa: price.maxPricePaisa,
    effectiveFrom: price.effectiveFrom,
    reference: price.reference,
    isActive: price.isActive,
    createdAt: price.createdAt.toISOString(),
  };
}

function limitDto(row: LimitView): PurchaseLimitDto {
  const { limit } = row;
  return {
    id: limit.id,
    variant: { id: limit.variantId, sku: row.variantSku, name: row.variantName },
    branch:
      limit.branchId && row.branchCode && row.branchName
        ? { id: limit.branchId, code: row.branchCode, name: row.branchName }
        : null,
    limitMilli: limit.limitMilli,
    period: limit.period,
    reason: limit.reason,
    isActive: limit.isActive,
    updatedAt: limit.updatedAt.toISOString(),
  };
}

export async function listGovernmentPrices(
  _context: AuthedContext,
  query: z.output<typeof governmentPriceListQuerySchema>,
): Promise<{ rows: GovernmentPriceDto[]; total: number }> {
  const result = await controlsRepository.listGovernmentPrices(db, query, query);
  return { rows: result.rows.map(governmentDto), total: result.total };
}

export async function createGovernmentPrice(
  context: AuthedContext,
  body: {
    readonly id: string;
    readonly variantId: string;
    readonly maxPricePaisa: number;
    readonly effectiveFrom: string;
    readonly reference: string;
  },
): Promise<{ price: GovernmentPriceDto; created: boolean }> {
  const existing = await controlsRepository.findGovernmentPrice(db, body.id);
  if (existing) {
    if (existing.price.variantId !== body.variantId) {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "A different price has this id");
    }
    return { price: governmentDto(existing), created: false };
  }
  if (!(await controlsRepository.variantRefOf(db, body.variantId))) throw notFound("Product");
  try {
    await db.transaction(async (tx) => {
      await controlsRepository.insertGovernmentPrice(tx, {
        ...body,
        createdBy: context.actor.id,
        updatedBy: context.actor.id,
      });
      await audit.record(tx, context, {
        action: "government_price.created",
        entityType: "variant",
        entityId: body.variantId,
        branchId: null,
        after: body,
      });
    });
  } catch (error) {
    if (isPgError(error, PG_ERROR.UNIQUE_VIOLATION, "government_prices_variant_date_uq")) {
      throw conflictError(
        CONFLICT_REASONS.DUPLICATE,
        "This SKU already has a government price from that date",
        { field: "effectiveFrom" },
      );
    }
    throw error;
  }
  const created = await controlsRepository.findGovernmentPrice(db, body.id);
  if (!created) throw notFound("Government price");
  return { price: governmentDto(created), created: true };
}

export async function deactivateGovernmentPrice(
  context: AuthedContext,
  id: string,
  reason: string,
): Promise<GovernmentPriceDto> {
  const current = await controlsRepository.findGovernmentPrice(db, id);
  if (!current) throw notFound("Government price");
  await db.transaction(async (tx) => {
    if (await controlsRepository.deactivateGovernmentPrice(tx, id, context.actor.id)) {
      await audit.record(tx, context, {
        action: "government_price.deactivated",
        entityType: "variant",
        entityId: current.price.variantId,
        branchId: null,
        before: { id, maxPricePaisa: current.price.maxPricePaisa },
        reason,
      });
    }
  });
  const updated = await controlsRepository.findGovernmentPrice(db, id);
  if (!updated) throw notFound("Government price");
  return governmentDto(updated);
}

export async function listLimits(
  context: AuthedContext,
  query: z.output<typeof purchaseLimitListQuerySchema>,
): Promise<{ rows: PurchaseLimitDto[]; total: number }> {
  if (query.branchId) assertBranchInScope(context, query.branchId);
  const scope = context.actor.branchIds;
  const result = await controlsRepository.listLimits(
    db,
    { ...query, branchIds: scope === "all" ? "all" : [...scope] },
    query,
  );
  return { rows: result.rows.map(limitDto), total: result.total };
}

/**
 * Sets (or with `limitMilli: null` switches off) a SKU's purchase limit for one branch or, with
 * no branch, for all of them. Company-wide limits need access to every branch.
 */
export async function setLimit(
  context: AuthedContext,
  variantId: string,
  branchId: string | null,
  body: {
    readonly limitMilli: number | null;
    readonly period: PurchaseLimitPeriod;
    readonly reason: string | null;
  },
): Promise<PurchaseLimitDto | null> {
  if (branchId) assertBranchInScope(context, branchId);
  else if (context.actor.branchIds !== "all") {
    throw forbidden("Only users with access to every branch can set a company-wide limit");
  }
  if (!(await controlsRepository.variantRefOf(db, variantId))) throw notFound("Product");
  const id = await db.transaction(async (tx) => {
    const current = await controlsRepository.lockLimit(tx, variantId, branchId);
    const now = new Date();
    let rowId = current?.id ?? null;
    if (body.limitMilli === null) {
      if (!current || !current.isActive) return rowId;
      await controlsRepository.updateLimit(tx, current.id, {
        isActive: false,
        reason: body.reason ?? current.reason,
        updatedAt: now,
        updatedBy: context.actor.id,
      });
    } else if (current) {
      await controlsRepository.updateLimit(tx, current.id, {
        limitMilli: body.limitMilli,
        period: body.period,
        reason: body.reason,
        isActive: true,
        updatedAt: now,
        updatedBy: context.actor.id,
      });
    } else {
      rowId = newId();
      await controlsRepository.insertLimit(tx, {
        id: rowId,
        variantId,
        branchId,
        limitMilli: body.limitMilli,
        period: body.period,
        reason: body.reason,
        updatedBy: context.actor.id,
      });
    }
    await audit.record(tx, context, {
      action: "purchase_limit.set",
      entityType: "variant",
      entityId: variantId,
      branchId,
      before: current
        ? { limitMilli: current.limitMilli, period: current.period, isActive: current.isActive }
        : null,
      after: { limitMilli: body.limitMilli, period: body.period },
      reason: body.reason,
    });
    return rowId;
  });
  if (!id) return null;
  const view = await controlsRepository.findLimitView(db, id);
  return view ? limitDto(view) : null;
}

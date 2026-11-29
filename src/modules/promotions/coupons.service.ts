/**
 * Coupons (PRC-07): codes for coupon-only promotions, with usage limits, a minimum bill and an
 * optional validity window; a coupon may be issued to one customer (MKT-08). `used_count` is
 * kept by the sale service. Coupons are never deleted (they are synced to terminals): they are
 * deactivated.
 */
import {
  BUSINESS_RULES,
  CONFLICT_REASONS,
  normalizeCouponCode,
  type CouponDto,
  type couponListQuerySchema,
} from "@supershop/shared";
import type { z } from "zod";
import { db } from "../../db/client";
import { isPgError, PG_ERROR } from "../../db/errors";
import { AppError, conflictError, duplicateError, notFound, ruleError } from "../../lib/errors";
import type { AuthedContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import * as couponsRepository from "./coupons.repository";
import type { CouponWithNames } from "./coupons.repository";
import { assertCanManage, visiblePromotion } from "./promotions.service";

type ListQuery = z.output<typeof couponListQuerySchema>;

function toDto({ coupon, promotionName, customerName }: CouponWithNames): CouponDto {
  return {
    id: coupon.id,
    code: coupon.code,
    promotion: { id: coupon.promotionId, name: promotionName },
    maxUses: coupon.maxUses,
    maxUsesPerCustomer: coupon.maxUsesPerCustomer,
    usedCount: coupon.usedCount,
    minBillPaisa: coupon.minBillPaisa,
    validFrom: coupon.validFrom?.toISOString() ?? null,
    validTo: coupon.validTo?.toISOString() ?? null,
    customer:
      coupon.customerId === null ? null : { id: coupon.customerId, name: customerName ?? "" },
    isActive: coupon.isActive,
    createdAt: coupon.createdAt.toISOString(),
    updatedAt: coupon.updatedAt.toISOString(),
  };
}

export async function list(
  context: AuthedContext,
  query: ListQuery,
): Promise<{ rows: CouponDto[]; total: number }> {
  const scope = context.actor.branchIds;
  const result = await couponsRepository.listCoupons(
    db,
    {
      promotionId: query.promotionId,
      customerId: query.customerId,
      status: query.status,
      q: query.q,
      visibleBranchIds: scope === "all" ? "all" : [...scope],
    },
    query,
  );
  return { rows: result.rows.map(toDto), total: result.total };
}

export async function get(context: AuthedContext, id: string): Promise<CouponDto> {
  const row = await couponsRepository.findCoupon(db, id);
  if (!row) throw notFound("Coupon");
  try {
    await visiblePromotion(db, context, row.coupon.promotionId);
  } catch {
    throw notFound("Coupon");
  }
  return toDto(row);
}

function windowIssue(validFrom: Date | null, validTo: Date | null): void {
  if (validFrom !== null && validTo !== null && validTo <= validFrom) {
    throw new AppError("VALIDATION_FAILED", "Check the highlighted fields", [
      { path: "validTo", message: "The coupon must stop being valid after it starts" },
    ]);
  }
}

export async function create(
  context: AuthedContext,
  body: {
    readonly id: string;
    readonly code: string;
    readonly promotionId: string;
    readonly maxUses: number | null;
    readonly maxUsesPerCustomer: number | null;
    readonly minBillPaisa: number;
    readonly validFrom: string | null;
    readonly validTo: string | null;
    readonly customerId: string | null;
  },
): Promise<{ coupon: CouponDto; created: boolean }> {
  const code = normalizeCouponCode(body.code);
  const existing = await couponsRepository.findCoupon(db, body.id);
  if (existing) {
    if (existing.coupon.code !== code) {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "A different coupon has this id");
    }
    return { coupon: await get(context, body.id), created: false };
  }
  const { row: promotion, branchIds } = await visiblePromotion(db, context, body.promotionId);
  assertCanManage(context.actor, branchIds);
  if (!promotion.couponOnly) {
    throw ruleError(
      BUSINESS_RULES.COUPON_PROMOTION,
      "Coupons belong to coupon-only promotions; make the promotion coupon-only first",
    );
  }
  const now = new Date();
  if (!promotion.isActive || (promotion.endsAt !== null && promotion.endsAt <= now)) {
    throw ruleError(
      BUSINESS_RULES.PROMOTION_INACTIVE,
      "This promotion has ended or is switched off and takes no new coupons",
    );
  }
  if (
    body.customerId !== null &&
    !(await couponsRepository.activeCustomerExists(db, body.customerId))
  ) {
    throw new AppError("VALIDATION_FAILED", "Check the highlighted fields", [
      { path: "customerId", message: "This customer does not exist or is deactivated" },
    ]);
  }
  if (await couponsRepository.codeTaken(db, code)) {
    throw duplicateError("code", "Another coupon has this code");
  }
  try {
    await db.transaction(async (tx) => {
      await couponsRepository.insertCoupon(tx, {
        id: body.id,
        code,
        promotionId: body.promotionId,
        maxUses: body.maxUses,
        maxUsesPerCustomer: body.maxUsesPerCustomer,
        minBillPaisa: body.minBillPaisa,
        validFrom: body.validFrom === null ? null : new Date(body.validFrom),
        validTo: body.validTo === null ? null : new Date(body.validTo),
        customerId: body.customerId,
        createdAt: now,
        updatedAt: now,
        createdBy: context.actor.id,
        updatedBy: context.actor.id,
      });
      await audit.record(tx, context, {
        action: "coupon.created",
        entityType: "coupon",
        entityId: body.id,
        branchId: null,
        after: { ...body, code },
      });
    });
  } catch (error) {
    if (isPgError(error, PG_ERROR.UNIQUE_VIOLATION, "coupons_code_uq")) {
      throw duplicateError("code", "Another coupon has this code");
    }
    throw error;
  }
  return { coupon: await get(context, body.id), created: true };
}

export async function update(
  context: AuthedContext,
  id: string,
  body: {
    readonly maxUses?: number | null | undefined;
    readonly maxUsesPerCustomer?: number | null | undefined;
    readonly minBillPaisa?: number | undefined;
    readonly validFrom?: string | null | undefined;
    readonly validTo?: string | null | undefined;
    readonly isActive?: boolean | undefined;
    readonly ifUnmodifiedSince?: string | undefined;
  },
): Promise<CouponDto> {
  await db.transaction(async (tx) => {
    const current = await couponsRepository.lockCoupon(tx, id);
    if (!current) throw notFound("Coupon");
    let scope: readonly string[];
    try {
      scope = (await visiblePromotion(tx, context, current.promotionId)).branchIds;
    } catch {
      throw notFound("Coupon");
    }
    assertCanManage(context.actor, scope);
    if (
      body.ifUnmodifiedSince &&
      current.updatedAt.getTime() > Date.parse(body.ifUnmodifiedSince)
    ) {
      throw conflictError(
        CONFLICT_REASONS.STALE,
        "Someone else changed this coupon. Reload and try again.",
      );
    }
    const next = {
      maxUses: body.maxUses === undefined ? current.maxUses : body.maxUses,
      maxUsesPerCustomer:
        body.maxUsesPerCustomer === undefined
          ? current.maxUsesPerCustomer
          : body.maxUsesPerCustomer,
      minBillPaisa: body.minBillPaisa ?? current.minBillPaisa,
      validFrom:
        body.validFrom === undefined
          ? current.validFrom
          : body.validFrom === null
            ? null
            : new Date(body.validFrom),
      validTo:
        body.validTo === undefined
          ? current.validTo
          : body.validTo === null
            ? null
            : new Date(body.validTo),
      isActive: body.isActive ?? current.isActive,
    };
    windowIssue(next.validFrom, next.validTo);
    if (next.maxUses !== null && next.maxUses < current.usedCount) {
      throw new AppError("VALIDATION_FAILED", "Check the highlighted fields", [
        { path: "maxUses", message: `The coupon has already been used ${current.usedCount} times` },
      ]);
    }
    const keys = Object.keys(next) as (keyof typeof next)[];
    const changed = keys.filter(
      (key) => JSON.stringify(next[key]) !== JSON.stringify(current[key]),
    );
    if (changed.length === 0) return;
    await couponsRepository.updateCoupon(tx, id, {
      ...next,
      updatedAt: new Date(),
      updatedBy: context.actor.id,
    });
    await audit.record(tx, context, {
      action:
        changed.length === 1 && changed[0] === "isActive"
          ? "coupon.status_changed"
          : "coupon.updated",
      entityType: "coupon",
      entityId: id,
      branchId: null,
      before: Object.fromEntries(changed.map((key) => [key, current[key]])),
      after: Object.fromEntries(changed.map((key) => [key, next[key]])),
    });
  });
  return get(context, id);
}

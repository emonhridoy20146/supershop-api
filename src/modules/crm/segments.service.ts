/**
 * MKT-02 (task 7.6, D-168): customer segments. A dynamic segment's members follow its rules: job
 * `segment-refresh` rebuilds every active dynamic segment each night, `POST /segments/:id/refresh`
 * on demand. A static segment is a fixed list, filled once from its rules (if any) and then by
 * hand. MKT-08: `POST /segments/:id/coupons` issues one personal coupon per member for a
 * coupon-only promotion (idempotent per batch).
 */
import {
  BUSINESS_RULES,
  CONFLICT_REASONS,
  businessDateOf,
  maskPhone,
  segmentRulesSchema,
  type SegmentCouponsResultDto,
  type SegmentDto,
  type SegmentMemberDto,
  type SegmentPreviewDto,
  type SegmentRules,
  type createSegmentBodySchema,
  type segmentBodySchema,
  type segmentCouponsBodySchema,
  type segmentListQuerySchema,
  type segmentMemberQuerySchema,
  type segmentMembersBodySchema,
} from "@supershop/shared";
import { asc, desc, eq, and, ilike, type SQL } from "drizzle-orm";
import type { z } from "zod";
import { db, type DbOrTx, type Tx } from "../../db/client";
import { segments } from "../../db/schema";
import { AppError, conflictError, notFound, ruleError } from "../../lib/errors";
import { newId } from "../../lib/ids";
import { pageWindow } from "../../lib/pagination";
import type { AuthedContext, RequestContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import { getSetting } from "../org/settings.service";
import { assertCanManage, visiblePromotion } from "../promotions/promotions.service";
import { randomCode, uniqueCodes } from "./personal-coupons";
import * as repository from "./segments.repository";
import type { MemberRow, SegmentRow } from "./segments.repository";

type Body = z.output<typeof segmentBodySchema>;

function rulesOf(row: SegmentRow): SegmentRules {
  return segmentRulesSchema.parse(row.rules);
}

async function toDtos(database: DbOrTx, rows: readonly SegmentRow[]): Promise<SegmentDto[]> {
  const names = await repository.userNames(
    database,
    rows.flatMap((row) => (row.createdBy ? [row.createdBy] : [])),
  );
  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    description: row.description,
    isDynamic: row.isDynamic,
    rules: rulesOf(row),
    isActive: row.isActive,
    members: row.memberCount,
    refreshedAt: row.refreshedAt?.toISOString() ?? null,
    createdBy: row.createdBy ? { id: row.createdBy, name: names.get(row.createdBy) ?? "" } : null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  }));
}

function memberDto(context: AuthedContext, row: MemberRow): SegmentMemberDto {
  const details = context.actor.permissions.has("customer.view_details");
  return {
    customerId: row.customerId,
    code: row.code,
    name: row.name,
    phone: row.phone === null ? null : details ? row.phone : maskPhone(row.phone),
    tier: row.tierId && row.tierName ? { id: row.tierId, name: row.tierName } : null,
    lastVisitAt: row.lastVisitAt?.toISOString() ?? null,
    addedAt: row.addedAt.toISOString(),
  };
}

export async function list(
  query: z.output<typeof segmentListQuerySchema>,
): Promise<{ rows: SegmentDto[]; total: number }> {
  const filters: (SQL | undefined)[] = [
    query.active === "all" ? undefined : eq(segments.isActive, query.active === "active"),
    query.q ? ilike(segments.name, `%${query.q}%`) : undefined,
  ];
  const by = query.sort.direction === "asc" ? asc : desc;
  const column =
    query.sort.field === "members"
      ? segments.memberCount
      : query.sort.field === "refreshedAt"
        ? segments.refreshedAt
        : segments.name;
  const { rows, total } = await repository.listSegments(
    db,
    and(...filters),
    [by(column)],
    pageWindow(query),
  );
  return { rows: await toDtos(db, rows), total };
}

export async function get(id: string, database: DbOrTx = db): Promise<SegmentDto> {
  const row = await repository.findSegment(database, id);
  if (!row) throw notFound("Segment");
  const [dto] = await toDtos(database, [row]);
  if (!dto) throw notFound("Segment");
  return dto;
}

async function rfmWindow(): Promise<number> {
  return getSetting("loyalty.rfmWindowDays", undefined, db);
}

/** Rebuilds a segment's members from its rules, inside the caller's transaction. */
async function rebuild(tx: Tx, row: SegmentRow, now: Date): Promise<number> {
  const ids = await repository.matchingCustomerIds(
    tx,
    rulesOf(row),
    businessDateOf(now),
    await rfmWindow(),
  );
  const count = await repository.replaceMembers(tx, row.id, ids);
  await repository.updateSegment(tx, row.id, { memberCount: count, refreshedAt: now });
  return count;
}

export async function create(
  context: AuthedContext,
  body: z.output<typeof createSegmentBodySchema>,
): Promise<{ segment: SegmentDto; created: boolean }> {
  const { id, ...values } = body;
  const existing = await repository.findSegment(db, id);
  if (existing) {
    if (existing.name !== values.name) {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "A different segment has this id");
    }
    return { segment: await get(id), created: false };
  }
  const now = new Date();
  await db.transaction(async (tx) => {
    await repository.insertSegment(tx, {
      id,
      ...values,
      createdBy: context.actor.id,
      updatedBy: context.actor.id,
    });
    const row = await repository.lockSegment(tx, id);
    if (row && values.rules.conditions.length > 0) await rebuild(tx, row, now);
    await audit.record(tx, context, {
      action: "segment.created",
      entityType: "segment",
      entityId: id,
      branchId: null,
      after: values,
    });
  });
  return { segment: await get(id), created: true };
}

export async function update(context: AuthedContext, id: string, body: Body): Promise<SegmentDto> {
  await db.transaction(async (tx) => {
    const row = await repository.lockSegment(tx, id);
    if (!row) throw notFound("Segment");
    if (row.isDynamic !== body.isDynamic) {
      throw new AppError("VALIDATION_FAILED", "Check the highlighted fields", [
        { path: "isDynamic", message: "A segment stays dynamic or static; make a new one instead" },
      ]);
    }
    await repository.updateSegment(tx, id, {
      ...body,
      updatedAt: new Date(),
      updatedBy: context.actor.id,
    });
    if (body.isDynamic && body.isActive) {
      const next = await repository.lockSegment(tx, id);
      if (next) await rebuild(tx, next, new Date());
    }
    await audit.record(tx, context, {
      action: "segment.updated",
      entityType: "segment",
      entityId: id,
      branchId: null,
      before: {
        name: row.name,
        description: row.description,
        rules: row.rules,
        isActive: row.isActive,
      },
      after: body,
    });
  });
  return get(id);
}

export async function refresh(id: string): Promise<SegmentDto> {
  await db.transaction(async (tx) => {
    const row = await repository.lockSegment(tx, id);
    if (!row) throw notFound("Segment");
    if (!row.isDynamic) {
      throw ruleError(
        BUSINESS_RULES.SEGMENT_STATIC,
        "A static segment keeps its list; add or remove customers instead",
      );
    }
    await rebuild(tx, row, new Date());
  });
  return get(id);
}

/** Job `segment-refresh`: every active dynamic segment, one transaction each. */
export async function refreshAll(now = new Date()): Promise<{ segments: number; members: number }> {
  let members = 0;
  const ids = await repository.activeDynamicSegmentIds(db);
  for (const { id } of ids) {
    members += await db.transaction(async (tx) => {
      const row = await repository.lockSegment(tx, id);
      return row ? rebuild(tx, row, now) : 0;
    });
  }
  return { segments: ids.length, members };
}

export async function preview(
  context: AuthedContext,
  rules: SegmentRules,
): Promise<SegmentPreviewDto> {
  const today = businessDateOf(new Date());
  const window = await rfmWindow();
  const [count, sampleIds] = await Promise.all([
    repository.countMatching(db, rules, today, window),
    repository.matchingCustomerIds(db, rules, today, window, 20),
  ]);
  const sample = await repository.customerBriefs(db, sampleIds, today);
  return { count, sample: sample.map((row) => memberDto(context, row)) };
}

export async function members(
  context: AuthedContext,
  id: string,
  query: z.output<typeof segmentMemberQuerySchema>,
): Promise<{ rows: SegmentMemberDto[]; total: number }> {
  if (!(await repository.findSegment(db, id))) throw notFound("Segment");
  const { rows, total } = await repository.listMembers(
    db,
    id,
    {
      q: query.q,
      sort: query.sort.field,
      asc: query.sort.direction === "asc",
      today: businessDateOf(new Date()),
    },
    pageWindow(query),
  );
  return { rows: rows.map((row) => memberDto(context, row)), total };
}

export async function changeMembers(
  context: AuthedContext,
  id: string,
  body: z.output<typeof segmentMembersBodySchema>,
): Promise<SegmentDto> {
  await db.transaction(async (tx) => {
    const row = await repository.lockSegment(tx, id);
    if (!row) throw notFound("Segment");
    if (row.isDynamic) {
      throw ruleError(
        BUSINESS_RULES.SEGMENT_STATIC,
        "A dynamic segment's members follow its rules; change the rules instead",
      );
    }
    const ids = [...new Set(body.customerIds)];
    if (body.action === "add") {
      const known = await repository.activeCustomerIds(tx, ids);
      const issues = ids.flatMap((customerId) =>
        known.has(customerId)
          ? []
          : [
              {
                path: `customerIds.${String(body.customerIds.indexOf(customerId))}`,
                message: "This customer does not exist or is deactivated",
              },
            ],
      );
      if (issues.length > 0) {
        throw new AppError("VALIDATION_FAILED", "Check the highlighted fields", issues);
      }
      await repository.addMembers(tx, id, ids);
    } else {
      await repository.removeMembers(tx, id, ids);
    }
    await repository.updateSegment(tx, id, {
      memberCount: await repository.countMembers(tx, id),
      updatedAt: new Date(),
      updatedBy: context.actor.id,
    });
    await audit.record(tx, context, {
      action: "segment.members_changed",
      entityType: "segment",
      entityId: id,
      branchId: null,
      after: { action: body.action, customerIds: ids },
    });
  });
  return get(id);
}

// Targeted coupons (MKT-08) ----------------------------------------------------------------------

export async function issueCoupons(
  context: AuthedContext | RequestContext,
  segmentId: string,
  body: z.output<typeof segmentCouponsBodySchema>,
  actorId: string | null,
): Promise<SegmentCouponsResultDto & { readonly codes: ReadonlyMap<string, string> }> {
  const segment = await repository.findSegment(db, segmentId);
  if (!segment) throw notFound("Segment");
  const earlier = await repository.batchPromotion(db, body.batchId);
  if (earlier !== null && earlier !== body.promotionId) {
    throw conflictError(
      CONFLICT_REASONS.ID_MISMATCH,
      "This batch issued coupons of another promotion",
    );
  }
  const now = new Date();
  const result = await db.transaction(async (tx) => {
    await repository.lockSegment(tx, segmentId);
    const done = await repository.batchCustomers(tx, body.batchId);
    const memberList = (await repository.memberIds(tx, segmentId)).map((row) => row.customerId);
    const todo = memberList.filter((customerId) => !done.has(customerId));
    const codes = await uniqueCodes(tx, body.prefix, todo.length);
    const issued = new Map<string, string>();
    await repository.insertCoupons(
      tx,
      todo.map((customerId, i) => {
        const code = codes[i] ?? randomCode(body.prefix);
        issued.set(customerId, code);
        return {
          id: newId(),
          code,
          promotionId: body.promotionId,
          batchId: body.batchId,
          customerId,
          maxUses: body.maxUsesPerCoupon,
          maxUsesPerCustomer: body.maxUsesPerCoupon,
          minBillPaisa: body.minBillPaisa,
          validFrom: body.validFrom === null ? null : new Date(body.validFrom),
          validTo: new Date(body.validTo),
          createdAt: now,
          updatedAt: now,
          createdBy: actorId,
          updatedBy: actorId,
        };
      }),
    );
    if (todo.length > 0) {
      await audit.record(tx, context, {
        action: "segment.coupons_issued",
        entityType: "segment",
        entityId: segmentId,
        branchId: null,
        after: {
          batchId: body.batchId,
          promotionId: body.promotionId,
          issued: todo.length,
          validTo: body.validTo,
        },
      });
    }
    return { issued, skipped: memberList.length - todo.length };
  });
  return {
    batchId: body.batchId,
    promotionId: body.promotionId,
    issued: result.issued.size,
    skipped: result.skipped,
    codes: result.issued,
  };
}

/** The promotion checks of a coupon batch made by staff (coupon-only, running, in their branches). */
export async function checkCouponPromotion(
  context: AuthedContext,
  promotionId: string,
): Promise<void> {
  const { row, branchIds } = await visiblePromotion(db, context, promotionId);
  assertCanManage(context.actor, branchIds);
  if (!row.couponOnly) {
    throw ruleError(
      BUSINESS_RULES.COUPON_PROMOTION,
      "Coupons belong to coupon-only promotions; make the promotion coupon-only first",
    );
  }
  if (!row.isActive || (row.endsAt !== null && row.endsAt <= new Date())) {
    throw ruleError(
      BUSINESS_RULES.PROMOTION_INACTIVE,
      "This promotion has ended or is switched off and takes no new coupons",
    );
  }
}

export async function issueSegmentCoupons(
  context: AuthedContext,
  segmentId: string,
  body: z.output<typeof segmentCouponsBodySchema>,
): Promise<SegmentCouponsResultDto> {
  await checkCouponPromotion(context, body.promotionId);
  const result = await issueCoupons(context, segmentId, body, context.actor.id);
  return {
    batchId: result.batchId,
    promotionId: result.promotionId,
    issued: result.issued,
    skipped: result.skipped,
  };
}

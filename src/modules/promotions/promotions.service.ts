/**
 * Promotions (PRC-03…05, 07, 13…15, 17…19). The shared schema checks a promotion's own shape;
 * this service checks what it refers to (branches, items, groups, funders), keeps infant formula
 * out of every offer (PRC-18), scopes promotions to the branches a manager works in, and keeps
 * history honest: an ended promotion is never edited, a started one keeps its start and type.
 */
import {
  BUSINESS_RULES,
  CONFLICT_REASONS,
  paisa,
  promotionDefinitionSchema,
  promotionStatus,
  type Paisa,
  type PromotionDefinition,
  type PromotionDto,
  type promotionListQuerySchema,
  type PromotionTarget,
  type PromotionTargetDto,
  type UpdatePromotionBody,
} from "@supershop/shared";
import type { z } from "zod";
import { db, type DbOrTx, type Tx } from "../../db/client";
import { AppError, conflictError, forbidden, notFound, ruleError } from "../../lib/errors";
import type { Actor, AuthedContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import * as promotionsRepository from "./promotions.repository";
import type { PromotionRow } from "./promotions.repository";

type ListQuery = z.output<typeof promotionListQuerySchema>;
type Issue = { path: string; message: string };

// ---------------------------------------------------------------------------------------------
// Scope

function visibleTo(actor: Actor, branchIds: readonly string[]): boolean {
  const scope = actor.branchIds;
  return scope === "all" || branchIds.length === 0 || branchIds.some((id) => scope.has(id));
}

/** Company-wide promotions need access to every branch; others only the branches they name. */
export function assertCanManage(actor: Actor, branchIds: readonly string[]): void {
  const scope = actor.branchIds;
  if (scope === "all") return;
  if (branchIds.length === 0) {
    throw forbidden("A promotion for every branch needs access to every branch");
  }
  const outside = branchIds.filter((id) => !scope.has(id));
  if (outside.length > 0) {
    throw forbidden("You can only run promotions in branches you have access to", { outside });
  }
}

// ---------------------------------------------------------------------------------------------
// Rows ↔ definitions

interface Loaded {
  readonly row: PromotionRow;
  readonly branchIds: string[];
  readonly targets: PromotionTarget[];
  readonly exclusions: PromotionTarget[];
}

function nullablePaisa(value: number | null): Paisa | null {
  return value === null ? null : paisa(value);
}

function definitionOf(loaded: Loaded): PromotionDefinition {
  const { row } = loaded;
  return {
    name: row.name,
    description: row.description,
    config: row.config,
    startsAt: row.startsAt.toISOString(),
    endsAt: row.endsAt?.toISOString() ?? null,
    schedule: row.schedule,
    priority: row.priority,
    branchIds: loaded.branchIds,
    channels: row.channels,
    appliesToAll: row.appliesToAll,
    targets: loaded.targets,
    exclusions: loaded.exclusions,
    eligibility: {
      memberOnly: row.memberOnly,
      customerGroupIds: row.customerGroupIds,
      tierIds: row.tierIds,
    },
    couponOnly: row.couponOnly,
    tender: row.tender,
    limits: {
      maxDiscountPerBillPaisa: nullablePaisa(row.maxDiscountPerBillPaisa),
      campaignBudgetPaisa: nullablePaisa(row.campaignBudgetPaisa),
      perCustomerBudgetPaisa: nullablePaisa(row.perCustomerBudgetPaisa),
      maxUses: row.maxUses,
      maxUsesPerCustomer: row.maxUsesPerCustomer,
    },
    funding: {
      source: row.fundingSource,
      funderId: row.funderId,
      shareBp: row.funderShareBp,
      campaignCapPaisa: nullablePaisa(row.funderCampaignCapPaisa),
      perCustomerCapPaisa: nullablePaisa(row.funderPerCustomerCapPaisa),
    },
    isActive: row.isActive,
  };
}

function columnsOf(definition: PromotionDefinition) {
  return {
    name: definition.name,
    description: definition.description,
    type: definition.config.type,
    config: definition.config,
    startsAt: new Date(definition.startsAt),
    endsAt: definition.endsAt === null ? null : new Date(definition.endsAt),
    schedule: definition.schedule,
    priority: definition.priority,
    channels: definition.channels,
    appliesToAll: definition.appliesToAll,
    memberOnly: definition.eligibility.memberOnly,
    customerGroupIds: definition.eligibility.customerGroupIds,
    tierIds: definition.eligibility.tierIds,
    couponOnly: definition.couponOnly,
    tender: definition.tender,
    maxDiscountPerBillPaisa: definition.limits.maxDiscountPerBillPaisa,
    campaignBudgetPaisa: definition.limits.campaignBudgetPaisa,
    perCustomerBudgetPaisa: definition.limits.perCustomerBudgetPaisa,
    maxUses: definition.limits.maxUses,
    maxUsesPerCustomer: definition.limits.maxUsesPerCustomer,
    fundingSource: definition.funding.source,
    funderId: definition.funding.funderId,
    funderShareBp: definition.funding.shareBp,
    funderCampaignCapPaisa: definition.funding.campaignCapPaisa,
    funderPerCustomerCapPaisa: definition.funding.perCustomerCapPaisa,
    isActive: definition.isActive,
  };
}

async function load(database: DbOrTx, rows: readonly PromotionRow[]): Promise<Loaded[]> {
  const ids = rows.map((row) => row.id);
  // Sequential: `database` may be a transaction, which runs one query at a time.
  const branchRows = await promotionsRepository.branchesOf(database, ids);
  const targetRows = await promotionsRepository.targetsOf(database, ids);
  return rows.map((row) => {
    const own = targetRows.filter((target) => target.promotionId === row.id);
    const pick = (exclusion: boolean) =>
      own
        .filter((target) => target.isExclusion === exclusion)
        .map((target) => ({ type: target.targetType, id: target.targetId }));
    return {
      row,
      branchIds: branchRows.filter((b) => b.promotionId === row.id).map((b) => b.id),
      targets: pick(false),
      exclusions: pick(true),
    };
  });
}

async function toDtos(database: DbOrTx, rows: readonly PromotionRow[]): Promise<PromotionDto[]> {
  const ids = rows.map((row) => row.id);
  const [loaded, branchRows, couponCounts, usage, creators] = await Promise.all([
    load(database, rows),
    promotionsRepository.branchesOf(database, ids),
    promotionsRepository.couponCounts(database, ids),
    promotionsRepository.usage(database, ids),
    promotionsRepository.userNames(
      database,
      rows.map((row) => row.createdBy),
    ),
  ]);
  const names = await promotionsRepository.targetNames(
    database,
    loaded.flatMap((item) => [...item.targets, ...item.exclusions]),
  );
  const named = (targets: readonly PromotionTarget[]): PromotionTargetDto[] =>
    targets.map((target) => ({
      type: target.type,
      id: target.id,
      name: names.get(`${target.type}:${target.id}`) ?? "",
    }));
  const now = new Date().toISOString();
  return loaded.map(({ row, targets, exclusions }) => {
    const definition = definitionOf({ row, branchIds: [], targets, exclusions });
    return {
      id: row.id,
      name: row.name,
      description: row.description,
      type: row.type,
      config: row.config,
      startsAt: definition.startsAt,
      endsAt: definition.endsAt,
      schedule: row.schedule,
      priority: row.priority,
      status: promotionStatus(definition, now),
      branches: branchRows
        .filter((branch) => branch.promotionId === row.id)
        .map((branch) => ({ id: branch.id, code: branch.code, name: branch.name })),
      channels: row.channels,
      appliesToAll: row.appliesToAll,
      targets: named(targets),
      exclusions: named(exclusions),
      eligibility: definition.eligibility,
      couponOnly: row.couponOnly,
      couponCount: couponCounts.get(row.id) ?? 0,
      tender: row.tender,
      limits: definition.limits,
      funding: definition.funding,
      usage: usage.get(row.id) ?? { uses: 0, discountPaisa: 0 },
      isActive: row.isActive,
      createdBy:
        row.createdBy === null
          ? null
          : { id: row.createdBy, name: creators.get(row.createdBy) ?? "" },
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    };
  });
}

async function loadVisible(database: DbOrTx, context: AuthedContext, id: string): Promise<Loaded> {
  const row = await promotionsRepository.findPromotion(database, id);
  if (!row) throw notFound("Promotion");
  const [loaded] = await load(database, [row]);
  if (!loaded || !visibleTo(context.actor, loaded.branchIds)) throw notFound("Promotion");
  return loaded;
}

/** The promotion and its branches, when the actor may see it (coupons check through this). */
export async function visiblePromotion(
  database: DbOrTx,
  context: AuthedContext,
  id: string,
): Promise<{ row: PromotionRow; branchIds: readonly string[] }> {
  const loaded = await loadVisible(database, context, id);
  return { row: loaded.row, branchIds: loaded.branchIds };
}

async function dtoOf(database: DbOrTx, id: string): Promise<PromotionDto> {
  const row = await promotionsRepository.findPromotion(database, id);
  if (!row) throw notFound("Promotion");
  const [dto] = await toDtos(database, [row]);
  if (!dto) throw notFound("Promotion");
  return dto;
}

// ---------------------------------------------------------------------------------------------
// Checks of what a promotion refers to

/** Every SKU the promotion names directly, with the path to report a problem on. */
function namedItems(definition: PromotionDefinition) {
  const items: { path: string; target: PromotionTarget }[] = [];
  definition.targets.forEach((target, i) => items.push({ path: `targets.${i}.id`, target }));
  const { config } = definition;
  if (config.type === "buy_x_get_y") {
    config.rewardTargets.forEach((target, i) =>
      items.push({ path: `config.rewardTargets.${i}.id`, target }),
    );
    if (config.autoAddRewardVariantId !== null) {
      items.push({
        path: "config.autoAddRewardVariantId",
        target: { type: "variant", id: config.autoAddRewardVariantId },
      });
    }
  }
  if (config.type === "bundle_price") {
    config.components.forEach((component, i) =>
      items.push({ path: `config.components.${i}.target.id`, target: component.target }),
    );
  }
  if (config.type === "bill_discount") {
    config.tiers.forEach((tier, i) => {
      if (tier.reward.kind === "free_item") {
        items.push({
          path: `config.tiers.${i}.reward.variantId`,
          target: { type: "variant", id: tier.reward.variantId },
        });
      }
    });
  }
  return items;
}

async function checkReferences(database: DbOrTx, definition: PromotionDefinition): Promise<void> {
  const items = namedItems(definition);
  const exclusions = definition.exclusions.map((target, i) => ({
    path: `exclusions.${i}.id`,
    target,
  }));
  const all = [...items, ...exclusions];
  const existing = await promotionsRepository.existingTargets(
    database,
    all.map((item) => item.target),
  );
  const branchIds = await promotionsRepository.activeBranchIds(database, definition.branchIds);
  const groupIds = await promotionsRepository.activeCustomerGroupIds(
    database,
    definition.eligibility.customerGroupIds,
  );
  const issues: Issue[] = [];
  for (const item of all) {
    if (!existing.has(`${item.target.type}:${item.target.id}`)) {
      issues.push({ path: item.path, message: `This ${item.target.type} does not exist` });
    }
  }
  definition.branchIds.forEach((id, i) => {
    if (!branchIds.has(id)) {
      issues.push({ path: `branchIds.${i}`, message: "This branch does not exist or is closed" });
    }
  });
  definition.eligibility.customerGroupIds.forEach((id, i) => {
    if (!groupIds.has(id)) {
      issues.push({
        path: `eligibility.customerGroupIds.${i}`,
        message: "This customer group does not exist or is deactivated",
      });
    }
  });
  const tierIds = await promotionsRepository.activeTierIds(
    database,
    definition.eligibility.tierIds,
  );
  definition.eligibility.tierIds.forEach((id, i) => {
    if (!tierIds.has(id)) {
      issues.push({
        path: `eligibility.tierIds.${i}`,
        message: "This membership tier does not exist or is closed",
      });
    }
  });
  if (issues.length > 0)
    throw new AppError("VALIDATION_FAILED", "Check the highlighted fields", issues);

  const restricted = await promotionsRepository.infantFormulaTargets(
    database,
    items.map((item) => item.target),
  );
  if (restricted.length > 0) {
    throw ruleError(
      BUSINESS_RULES.PROMOTION_RESTRICTED_ITEM,
      "Infant formula cannot be promoted, discounted or given free",
      { skus: restricted },
    );
  }

  const { funding } = definition;
  // Suppliers and brands are their own registers; banks and MFS providers are in the funder
  // register (PRC-15, D-191) and must be active there.
  if (
    funding.source !== "shop" &&
    (funding.funderId === null ||
      !(await promotionsRepository.funderExists(database, funding.source, funding.funderId)))
  ) {
    throw ruleError(
      BUSINESS_RULES.FUNDER_UNKNOWN,
      funding.source === "bank" || funding.source === "mfs"
        ? `This ${funding.source === "bank" ? "bank" : "MFS provider"} is not an active funder in the register`
        : `This ${funding.source} does not exist`,
      { source: funding.source },
    );
  }
}

// ---------------------------------------------------------------------------------------------
// Read

export async function list(
  context: AuthedContext,
  query: ListQuery,
): Promise<{ rows: PromotionDto[]; total: number }> {
  const scope = context.actor.branchIds;
  const result = await promotionsRepository.listPromotions(
    db,
    {
      status: query.status,
      type: query.type,
      branchId: query.branchId,
      variantId: query.variantId,
      couponOnly: query.couponOnly,
      q: query.q,
      visibleBranchIds: scope === "all" ? "all" : [...scope],
    },
    query,
    new Date(),
  );
  return { rows: await toDtos(db, result.rows), total: result.total };
}

export async function get(context: AuthedContext, id: string): Promise<PromotionDto> {
  await loadVisible(db, context, id);
  return dtoOf(db, id);
}

// ---------------------------------------------------------------------------------------------
// Write

export async function create(
  context: AuthedContext,
  body: PromotionDefinition & { readonly id: string },
): Promise<{ promotion: PromotionDto; created: boolean }> {
  const { id, ...definition } = body;
  assertCanManage(context.actor, definition.branchIds);
  const existing = await promotionsRepository.findPromotion(db, id);
  if (existing) {
    if (existing.name !== definition.name || existing.type !== definition.config.type) {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "A different promotion has this id");
    }
    return { promotion: await get(context, id), created: false };
  }
  await checkReferences(db, definition);
  await db.transaction(async (tx) => {
    const now = new Date();
    await promotionsRepository.insertPromotion(tx, {
      id,
      ...columnsOf(definition),
      createdAt: now,
      updatedAt: now,
      createdBy: context.actor.id,
      updatedBy: context.actor.id,
    });
    await promotionsRepository.replaceBranches(tx, id, definition.branchIds);
    await promotionsRepository.replaceTargets(tx, id, definition.targets, definition.exclusions);
    await audit.record(tx, context, {
      action: "promotion.created",
      entityType: "promotion",
      entityId: id,
      branchId: null,
      after: { ...definition },
    });
  });
  return { promotion: await dtoOf(db, id), created: true };
}

async function lockForChange(
  tx: Tx,
  context: AuthedContext,
  id: string,
  ifUnmodifiedSince?: string,
): Promise<Loaded> {
  const row = await promotionsRepository.lockPromotion(tx, id);
  if (!row) throw notFound("Promotion");
  const [loaded] = await load(tx, [row]);
  if (!loaded || !visibleTo(context.actor, loaded.branchIds)) throw notFound("Promotion");
  assertCanManage(context.actor, loaded.branchIds);
  if (ifUnmodifiedSince && row.updatedAt.getTime() > Date.parse(ifUnmodifiedSince)) {
    throw conflictError(
      CONFLICT_REASONS.STALE,
      "Someone else changed this promotion. Reload and try again.",
    );
  }
  return loaded;
}

function assertNotEnded(row: PromotionRow, now: Date): void {
  if (row.endsAt !== null && row.endsAt <= now) {
    throw ruleError(
      BUSINESS_RULES.PROMOTION_ENDED,
      "This promotion has ended and is kept as it ran; create a new one instead",
    );
  }
}

/** The fields of a PATCH merged into the stored promotion. */
function merge(current: PromotionDefinition, body: UpdatePromotionBody): unknown {
  const merged: Record<string, unknown> = { ...current };
  for (const [key, value] of Object.entries(body)) {
    if (key !== "ifUnmodifiedSince" && value !== undefined) merged[key] = value;
  }
  return merged;
}

/** Top-level fields whose value differs, for the audit row. */
function changedFields(before: PromotionDefinition, after: PromotionDefinition) {
  const keys = Object.keys(after) as (keyof PromotionDefinition)[];
  const changed = keys.filter((key) => JSON.stringify(before[key]) !== JSON.stringify(after[key]));
  return {
    before: Object.fromEntries(changed.map((key) => [key, before[key]])),
    after: Object.fromEntries(changed.map((key) => [key, after[key]])),
  };
}

export async function update(
  context: AuthedContext,
  id: string,
  body: UpdatePromotionBody,
): Promise<PromotionDto> {
  await db.transaction(async (tx) => {
    const now = new Date();
    const current = await lockForChange(tx, context, id, body.ifUnmodifiedSince);
    assertNotEnded(current.row, now);
    const before = definitionOf(current);
    const started = current.row.startsAt <= now;
    if (
      started &&
      body.startsAt !== undefined &&
      Date.parse(body.startsAt) !== current.row.startsAt.getTime()
    ) {
      throw ruleError(BUSINESS_RULES.PROMOTION_STARTED, "A running promotion keeps its start time");
    }
    if (started && body.config !== undefined && body.config.type !== current.row.type) {
      throw ruleError(
        BUSINESS_RULES.PROMOTION_STARTED,
        "A running promotion keeps its type; end it and create a new one",
      );
    }
    const parsed = promotionDefinitionSchema.safeParse(merge(before, body));
    if (!parsed.success) {
      throw new AppError(
        "VALIDATION_FAILED",
        "Check the highlighted fields",
        parsed.error.issues.map((issue) => ({
          path: issue.path.join("."),
          message: issue.message,
        })),
      );
    }
    const after = parsed.data;
    if (after.endsAt !== null && Date.parse(after.endsAt) <= now.getTime()) {
      throw new AppError("VALIDATION_FAILED", "Check the highlighted fields", [
        { path: "endsAt", message: "The end must be in the future; use End to stop it now" },
      ]);
    }
    if (before.couponOnly && !after.couponOnly) {
      const active = (await promotionsRepository.couponCounts(tx, [id], true)).get(id) ?? 0;
      if (active > 0) {
        throw ruleError(
          BUSINESS_RULES.COUPON_PROMOTION,
          "Deactivate this promotion's coupons before it stops being coupon-only",
          { activeCoupons: active },
        );
      }
    }
    assertCanManage(context.actor, after.branchIds);
    await checkReferences(tx, after);
    const diff = changedFields(before, after);
    if (Object.keys(diff.after).length === 0) return;
    await promotionsRepository.updatePromotion(tx, id, {
      ...columnsOf(after),
      updatedAt: now,
      updatedBy: context.actor.id,
    });
    if ("branchIds" in diff.after) {
      await promotionsRepository.replaceBranches(tx, id, after.branchIds);
    }
    if ("targets" in diff.after || "exclusions" in diff.after) {
      await promotionsRepository.replaceTargets(tx, id, after.targets, after.exclusions);
    }
    await audit.record(tx, context, {
      action: "promotion.updated",
      entityType: "promotion",
      entityId: id,
      branchId: null,
      before: diff.before,
      after: diff.after,
    });
  });
  return dtoOf(db, id);
}

/**
 * Ends a promotion now (or at a later instant). One that has not started yet is switched off
 * instead, so it never runs.
 */
export async function end(
  context: AuthedContext,
  id: string,
  body: { readonly endsAt?: string | undefined; readonly reason: string },
): Promise<PromotionDto> {
  await db.transaction(async (tx) => {
    const now = new Date();
    const { row } = await lockForChange(tx, context, id);
    assertNotEnded(row, now);
    const at = body.endsAt === undefined ? now : new Date(body.endsAt);
    if (at.getTime() < now.getTime()) {
      throw new AppError("VALIDATION_FAILED", "Check the highlighted fields", [
        { path: "endsAt", message: "The end cannot be in the past" },
      ]);
    }
    const cancelled = at <= row.startsAt;
    await promotionsRepository.updatePromotion(tx, id, {
      ...(cancelled ? { isActive: false } : { endsAt: at }),
      endReason: body.reason,
      updatedAt: now,
      updatedBy: context.actor.id,
    });
    await audit.record(tx, context, {
      action: "promotion.ended",
      entityType: "promotion",
      entityId: id,
      branchId: null,
      before: { endsAt: row.endsAt?.toISOString() ?? null, isActive: row.isActive },
      after: cancelled
        ? { isActive: false, cancelledBeforeStart: true }
        : { endsAt: at.toISOString() },
      reason: body.reason,
    });
  });
  return dtoOf(db, id);
}

export async function setActive(
  context: AuthedContext,
  id: string,
  isActive: boolean,
): Promise<PromotionDto> {
  await db.transaction(async (tx) => {
    const now = new Date();
    const { row } = await lockForChange(tx, context, id);
    if (row.isActive === isActive) return;
    if (isActive) assertNotEnded(row, now);
    await promotionsRepository.updatePromotion(tx, id, {
      isActive,
      updatedAt: now,
      updatedBy: context.actor.id,
    });
    await audit.record(tx, context, {
      action: "promotion.status_changed",
      entityType: "promotion",
      entityId: id,
      branchId: null,
      before: { isActive: row.isActive },
      after: { isActive },
    });
  });
  return dtoOf(db, id);
}

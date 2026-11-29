import {
  BUSINESS_RULES,
  businessDateEnd,
  businessDateStart,
  CONFLICT_REASONS,
  formatBDT,
  paisa,
  type PriceChangeDto,
  type PriceChangeStatus,
} from "@supershop/shared";
import { db, type Tx } from "../../db/client";
import { AppError, conflictError, forbidden, notFound, ruleError } from "../../lib/errors";
import { newId } from "../../lib/ids";
import type { AuthedContext, RequestContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import * as variantsRepository from "../catalog/variants.repository";
import type { VariantRow } from "../catalog/variants.repository";
import { checkBranchAccess } from "../users/access.service";
import * as priceChangesRepository from "./price-changes.repository";
import type { PriceChangeRow, PriceChangeView } from "./price-changes.repository";

/**
 * Selling prices (PRC-01, PRC-02). Every change of a base price or of a branch override is a
 * `price_changes` row: applied at once, or scheduled and applied by the job in
 * `jobs/price-changes.ts`. A price never exceeds the MRP of its SKU (docs/07 §3.2); the check
 * is made when a change is requested and again when a scheduled change is applied.
 */

export interface PriceChangeLine {
  readonly id: string;
  readonly variantId: string;
  /** Null changes the base price; a branch id changes that branch's override. */
  readonly branchId: string | null;
  /** Null removes a branch override. */
  readonly newPricePaisa: number | null;
}

function toDto(view: PriceChangeView): PriceChangeDto {
  const { change } = view;
  return {
    id: change.id,
    variant: {
      id: change.variantId,
      sku: view.sku,
      name: view.variantName,
      productId: view.productId,
      productName: view.productName,
    },
    branch:
      change.branchId && view.branchCode !== null && view.branchName !== null
        ? { id: change.branchId, code: view.branchCode, name: view.branchName }
        : null,
    oldPricePaisa: change.oldPricePaisa,
    newPricePaisa: change.newPricePaisa,
    effectiveAt: change.effectiveAt.toISOString(),
    status: change.status,
    appliedAt: change.appliedAt ? change.appliedAt.toISOString() : null,
    reason: change.reason,
    failureReason: change.failureReason,
    createdBy: change.createdBy
      ? { id: change.createdBy, name: view.creatorName ?? "Unknown user" }
      : null,
    cancelledBy: change.cancelledBy
      ? { id: change.cancelledBy, name: view.cancellerName ?? "Unknown user" }
      : null,
    createdAt: change.createdAt.toISOString(),
  };
}

async function dtosOf(ids: readonly string[]): Promise<PriceChangeDto[]> {
  return (await priceChangesRepository.findViews(db, ids)).map(toDto);
}

/** A branch override may be changed only in one of the actor's own, active branches. */
async function assertBranches(
  context: AuthedContext,
  branchIds: readonly (string | null)[],
): Promise<void> {
  for (const branchId of new Set(branchIds)) {
    if (branchId === null) continue;
    const access = await checkBranchAccess(context.actor, branchId);
    if (access === "forbidden") throw forbidden("You do not have access to this branch");
    if (access === "inactive") {
      throw ruleError(BUSINESS_RULES.BRANCH_INACTIVE, "This branch is deactivated");
    }
  }
}

function sameLine(row: PriceChangeRow, line: PriceChangeLine): boolean {
  return (
    row.variantId === line.variantId &&
    row.branchId === line.branchId &&
    row.newPricePaisa === line.newPricePaisa
  );
}

function mrpProblem(variant: VariantRow, newPricePaisa: number | null): string | null {
  if (newPricePaisa === null || variant.mrpPaisa === null || newPricePaisa <= variant.mrpPaisa) {
    return null;
  }
  return `The price ${formatBDT(paisa(newPricePaisa))} is above the MRP ${formatBDT(paisa(variant.mrpPaisa))} of ${variant.sku}`;
}

/** The price a change replaces: the base price, or the branch override (null when none). */
async function currentPrice(
  tx: Tx,
  variant: VariantRow,
  branchId: string | null,
): Promise<number | null> {
  if (branchId === null) return variant.pricePaisa;
  const row = await variantsRepository.findVariantBranch(tx, variant.id, branchId);
  return row?.pricePaisa ?? null;
}

/** Writes the new price where it lives. The caller holds the lock on the SKU row. */
async function writePrice(
  tx: Tx,
  variant: VariantRow,
  branchId: string | null,
  newPricePaisa: number | null,
  at: Date,
  actorId: string | null,
): Promise<void> {
  if (branchId === null) {
    if (newPricePaisa === null) throw new Error("a base price cannot be removed");
    await variantsRepository.updateVariant(tx, variant.id, {
      pricePaisa: newPricePaisa,
      updatedAt: at,
      updatedBy: actorId ?? variant.updatedBy,
    });
    return;
  }
  await variantsRepository.upsertVariantBranchPrice(tx, {
    id: newId(),
    variantId: variant.id,
    branchId,
    pricePaisa: newPricePaisa,
    updatedAt: at,
    updatedBy: actorId,
  });
}

/**
 * One change inside the caller's transaction: locks the SKU, checks the MRP, and either applies
 * the price now or stores it as scheduled. Returns false when the change already exists.
 */
async function writeChange(
  tx: Tx,
  context: AuthedContext,
  line: PriceChangeLine,
  options: { effectiveAt: Date | null; reason: string | null; now: Date; path: string },
): Promise<boolean> {
  const variant = await variantsRepository.lockVariant(tx, line.variantId);
  if (!variant) {
    throw new AppError("VALIDATION_FAILED", "Check the highlighted fields", [
      { path: `${options.path}variantId`, message: "This SKU does not exist" },
    ]);
  }
  // Checked under the SKU lock, so a repeated request never writes twice.
  const existing = await priceChangesRepository.findChange(tx, line.id);
  if (existing) {
    if (!sameLine(existing, line)) {
      throw conflictError(
        CONFLICT_REASONS.ID_MISMATCH,
        "A different price change already has this id",
      );
    }
    return false;
  }
  const problem = mrpProblem(variant, line.newPricePaisa);
  if (problem) {
    throw ruleError(BUSINESS_RULES.PRICE_ABOVE_MRP, problem, {
      field: `${options.path}newPricePaisa`,
      variantId: variant.id,
      sku: variant.sku,
      mrpPaisa: variant.mrpPaisa,
      pricePaisa: line.newPricePaisa,
    });
  }
  const base = {
    id: line.id,
    variantId: line.variantId,
    branchId: line.branchId,
    newPricePaisa: line.newPricePaisa,
    reason: options.reason,
    createdAt: options.now,
    updatedAt: options.now,
    createdBy: context.actor.id,
  };

  if (options.effectiveAt !== null) {
    await priceChangesRepository.insertChange(tx, {
      ...base,
      // What the change replaces is known only when it is applied.
      oldPricePaisa: null,
      effectiveAt: options.effectiveAt,
      status: "scheduled",
    });
    await audit.record(tx, context, {
      action: "price.scheduled",
      entityType: "price_change",
      entityId: line.id,
      branchId: line.branchId,
      after: {
        variantId: variant.id,
        sku: variant.sku,
        branchId: line.branchId,
        newPricePaisa: line.newPricePaisa,
        effectiveAt: options.effectiveAt.toISOString(),
      },
      reason: options.reason,
    });
    return true;
  }

  const oldPricePaisa = await currentPrice(tx, variant, line.branchId);
  await priceChangesRepository.insertChange(tx, {
    ...base,
    oldPricePaisa,
    effectiveAt: options.now,
    status: "applied",
    appliedAt: options.now,
  });
  await writePrice(tx, variant, line.branchId, line.newPricePaisa, options.now, context.actor.id);
  await audit.record(tx, context, {
    action: "price.changed",
    entityType: "price_change",
    entityId: line.id,
    branchId: line.branchId,
    before: { variantId: variant.id, sku: variant.sku, pricePaisa: oldPricePaisa },
    after: {
      variantId: variant.id,
      sku: variant.sku,
      branchId: line.branchId,
      pricePaisa: line.newPricePaisa,
    },
    reason: options.reason,
  });
  return true;
}

/** `effectiveAt` in the future schedules the change; none, or a past one, means now. */
function scheduleOf(effectiveAt: string | undefined, now: Date): Date | null {
  if (effectiveAt === undefined) return null;
  const at = new Date(effectiveAt);
  return at.getTime() > now.getTime() ? at : null;
}

/** Changes one price now or schedules it (PRC-01, 02). Idempotent on `id`. */
export async function create(
  context: AuthedContext,
  body: PriceChangeLine & { effectiveAt?: string | undefined; reason: string | null },
): Promise<{ change: PriceChangeDto; created: boolean }> {
  await assertBranches(context, [body.branchId]);
  const now = new Date();
  const created = await db.transaction((tx) =>
    writeChange(tx, context, body, {
      effectiveAt: scheduleOf(body.effectiveAt, now),
      reason: body.reason,
      now,
      path: "",
    }),
  );
  const [change] = await dtosOf([body.id]);
  if (!change) throw notFound("Price change");
  return { change, created };
}

/**
 * Price changes applied now inside the caller's transaction (imports, CAT-11): the same history,
 * MRP guard and audit rows as `create()`. SKUs are locked in id order. Returns how many were
 * written (a repeated id writes nothing).
 */
export async function applyNowInTransaction(
  tx: Tx,
  context: AuthedContext,
  changes: readonly PriceChangeLine[],
  options: { readonly reason: string | null; readonly now?: Date },
): Promise<number> {
  const now = options.now ?? new Date();
  const ordered = changes
    .map((line, index) => ({ line, index }))
    .sort((a, b) => a.line.variantId.localeCompare(b.line.variantId) || a.index - b.index);
  let count = 0;
  for (const { line, index } of ordered) {
    const wrote = await writeChange(tx, context, line, {
      effectiveAt: null,
      reason: options.reason,
      now,
      path: `changes.${index}.`,
    });
    if (wrote) count += 1;
  }
  return count;
}

/**
 * Many prices at once (bulk edit grid, price lists): all of them or none, in one transaction.
 * Each line keeps its own id, so repeating the request writes nothing twice.
 */
export async function createBulk(
  context: AuthedContext,
  body: {
    changes: readonly PriceChangeLine[];
    effectiveAt?: string | undefined;
    reason: string | null;
  },
): Promise<{ changes: PriceChangeDto[]; created: number }> {
  await assertBranches(
    context,
    body.changes.map((line) => line.branchId),
  );
  const now = new Date();
  const effectiveAt = scheduleOf(body.effectiveAt, now);
  // SKUs are locked in one global order, so two bulk requests cannot deadlock each other.
  const ordered = body.changes
    .map((line, index) => ({ line, index }))
    .sort((a, b) => a.line.variantId.localeCompare(b.line.variantId) || a.index - b.index);
  const created = await db.transaction(async (tx) => {
    let count = 0;
    for (const { line, index } of ordered) {
      const wrote = await writeChange(tx, context, line, {
        effectiveAt,
        reason: body.reason,
        now,
        path: `changes.${index}.`,
      });
      if (wrote) count += 1;
    }
    return count;
  });
  return { changes: await dtosOf(body.changes.map((line) => line.id)), created };
}

export async function list(
  context: AuthedContext,
  query: {
    page: number;
    pageSize: number;
    sort: { field: "effectiveAt" | "createdAt"; direction: "asc" | "desc" };
    q?: string | undefined;
    variantId?: string | undefined;
    productId?: string | undefined;
    branchId?: string | undefined;
    status?: PriceChangeStatus | undefined;
    from?: string | undefined;
    to?: string | undefined;
  },
): Promise<{ rows: PriceChangeDto[]; total: number }> {
  const { page, pageSize, sort, from, to, ...filters } = query;
  const result = await priceChangesRepository.listChanges(
    db,
    {
      ...filters,
      from: from ? businessDateStart(from) : undefined,
      before: to ? businessDateEnd(to) : undefined,
      scope: context.actor.branchIds,
    },
    { page, pageSize, sort },
  );
  return { rows: result.rows.map(toDto), total: result.total };
}

/** Cancels a change that is still scheduled; applied changes are history and stay. */
export async function cancel(context: AuthedContext, id: string): Promise<PriceChangeDto> {
  const found = await priceChangesRepository.findChange(db, id);
  // A branch override of someone else's branch is not shown to exist.
  if (
    !found ||
    (found.branchId !== null &&
      context.actor.branchIds !== "all" &&
      !context.actor.branchIds.has(found.branchId))
  ) {
    throw notFound("Price change");
  }
  await db.transaction(async (tx) => {
    const current = await priceChangesRepository.lockChange(tx, id);
    if (!current) throw notFound("Price change");
    if (current.status === "cancelled") return;
    if (current.status !== "scheduled") {
      throw conflictError(
        CONFLICT_REASONS.INVALID_STATE,
        current.status === "applied"
          ? "This price change is already in force; change the price again instead"
          : "Only a scheduled price change can be cancelled",
        { status: current.status },
      );
    }
    const now = new Date();
    await priceChangesRepository.updateChange(tx, id, {
      status: "cancelled",
      cancelledBy: context.actor.id,
      cancelledAt: now,
      updatedAt: now,
    });
    await audit.record(tx, context, {
      action: "price.change_cancelled",
      entityType: "price_change",
      entityId: id,
      branchId: current.branchId,
      before: { status: current.status },
      after: {
        status: "cancelled",
        variantId: current.variantId,
        newPricePaisa: current.newPricePaisa,
        effectiveAt: current.effectiveAt.toISOString(),
      },
    });
  });
  const [change] = await dtosOf([id]);
  if (!change) throw notFound("Price change");
  return change;
}

// ---------------------------------------------------------------------------------------------
// Scheduled changes (jobs/price-changes.ts)

const DUE_BATCH = 200;

export interface DueRunResult {
  readonly applied: number;
  readonly failed: number;
}

/**
 * Applies one due change in its own transaction. Returns null when another worker has it or it
 * is no longer scheduled. A change whose price is now above the MRP is marked failed instead.
 */
async function applyOne(
  context: RequestContext,
  id: string,
  now: Date,
): Promise<"applied" | "failed" | null> {
  return db.transaction(async (tx) => {
    const change = await priceChangesRepository.lockChange(tx, id, { skipLocked: true });
    if (!change || change.status !== "scheduled" || change.effectiveAt.getTime() > now.getTime()) {
      return null;
    }
    const variant = await variantsRepository.lockVariant(tx, change.variantId);
    if (!variant) throw new Error(`price change ${id} points at a missing SKU`);
    const problem = mrpProblem(variant, change.newPricePaisa);
    if (problem) {
      await priceChangesRepository.updateChange(tx, id, {
        status: "failed",
        failureReason: problem,
        updatedAt: now,
      });
      await audit.record(tx, context, {
        action: "price.change_failed",
        entityType: "price_change",
        entityId: id,
        branchId: change.branchId,
        before: { status: "scheduled" },
        after: {
          status: "failed",
          variantId: variant.id,
          sku: variant.sku,
          newPricePaisa: change.newPricePaisa,
          mrpPaisa: variant.mrpPaisa,
        },
        reason: problem,
        // Recorded for the person who scheduled the change; the system did the work.
        actor: null,
      });
      return "failed";
    }
    const oldPricePaisa = await currentPrice(tx, variant, change.branchId);
    await writePrice(tx, variant, change.branchId, change.newPricePaisa, now, change.createdBy);
    await priceChangesRepository.updateChange(tx, id, {
      status: "applied",
      oldPricePaisa,
      appliedAt: now,
      updatedAt: now,
    });
    await audit.record(tx, context, {
      action: "price.changed",
      entityType: "price_change",
      entityId: id,
      branchId: change.branchId,
      before: { variantId: variant.id, sku: variant.sku, pricePaisa: oldPricePaisa },
      after: {
        variantId: variant.id,
        sku: variant.sku,
        branchId: change.branchId,
        pricePaisa: change.newPricePaisa,
        scheduledBy: change.createdBy,
      },
      reason: change.reason,
      actor: null,
    });
    return "applied";
  });
}

/**
 * Applies every scheduled change whose time has come, in order of effective time, so that two
 * changes of the same price land in the order they were meant to. Safe on several instances:
 * each change is taken with `SKIP LOCKED` and re-checked under its lock.
 */
export async function applyDue(context: RequestContext, now = new Date()): Promise<DueRunResult> {
  let applied = 0;
  let failed = 0;
  for (;;) {
    const ids = await priceChangesRepository.dueChangeIds(db, now, DUE_BATCH);
    let progressed = 0;
    for (const id of ids) {
      const outcome = await applyOne(context, id, now);
      if (outcome === "applied") applied += 1;
      if (outcome === "failed") failed += 1;
      if (outcome !== null) progressed += 1;
    }
    // Stop when the batch was the last one, or when other workers hold everything that is left.
    if (ids.length < DUE_BATCH || progressed === 0) break;
  }
  return { applied, failed };
}

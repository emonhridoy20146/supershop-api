/**
 * Directed put-away (WMS-03). Received goods wait unbinned in the receiving location; a task
 * suggests a bin — one already holding the product with room, else a bin in the zone of the
 * product's category with room, else an empty bin — and the worker confirms the bin by scanning
 * it. Completing a task moves the units into the bin (bin ledger); branch stock does not change.
 */
import {
  BUSINESS_RULES,
  CONFLICT_REASONS,
  type PutawaySuggestionReason,
  type PutawayTaskDto,
  type PutawayZoneRuleDto,
  type completePutawayBodySchema,
  type createPutawayTaskBodySchema,
  type putawayListQuerySchema,
  type putawayZoneRulesBodySchema,
} from "@supershop/shared";
import type { z } from "zod";
import { db, type DbOrTx, type Tx } from "../../db/client";
import { AppError, conflictError, notFound, ruleError } from "../../lib/errors";
import { newId } from "../../lib/ids";
import type { AuthedContext, RequestContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import { toLocationRef } from "../inventory/locations.service";
import {
  assertBranchInScope,
  branchRefs,
  isBranchVisible,
  lineVariants,
  requireLineVariant,
} from "../inventory/scope";
import { lockVariants } from "../inventory/stock-ledger.service";
import * as binLedger from "./bin-ledger.service";
import { batchRef, binIn, binRef, loadWorkLocation } from "./bins.service";
import * as repository from "./warehouse.repository";
import type { PutawayTaskRow } from "./warehouse.repository";

type ListQuery = z.output<typeof putawayListQuerySchema>;

interface Suggestion {
  readonly binId: string;
  readonly reason: PutawaySuggestionReason;
}

/**
 * The bin to suggest for `qtyMilli` units of a SKU in a location, or null when no pickable bin
 * has room. Bins are walked in their sort order.
 */
export async function suggestBin(
  database: DbOrTx,
  input: { branchId: string; locationId: string; variantId: string; qtyMilli: number },
): Promise<Suggestion | null> {
  const candidates = await repository.candidateBins(database, input.locationId);
  if (candidates.length === 0) return null;
  const fits = (bin: (typeof candidates)[number]) =>
    bin.capacityMilli === null || bin.capacityMilli - bin.usedMilli >= input.qtyMilli;
  const holding = await repository.binsHolding(database, input.locationId, input.variantId);
  const same = candidates.find((bin) => holding.has(bin.id) && fits(bin));
  if (same) return { binId: same.id, reason: "same_product" };
  const zone = await repository.zoneOfVariant(database, input.branchId, input.variantId);
  if (zone !== null) {
    const inZone =
      candidates.find((bin) => bin.zone === zone && bin.usedMilli === 0 && fits(bin)) ??
      candidates.find((bin) => bin.zone === zone && fits(bin));
    if (inZone) return { binId: inZone.id, reason: "category_zone" };
  }
  const empty = candidates.find((bin) => bin.usedMilli === 0 && fits(bin));
  return empty ? { binId: empty.id, reason: "empty_bin" } : null;
}

/** Recomputes the reason of a stored suggestion for display (the bin may have filled since). */
async function suggestionReasons(
  database: DbOrTx,
  rows: readonly PutawayTaskRow[],
): Promise<Map<string, PutawaySuggestionReason>> {
  const reasons = new Map<string, PutawaySuggestionReason>();
  for (const row of rows) {
    if (row.status !== "open" || row.suggestedBinId === null) continue;
    const holding = await repository.binsHolding(database, row.locationId, row.variantId);
    if (holding.has(row.suggestedBinId)) {
      reasons.set(row.id, "same_product");
      continue;
    }
    const zone = await repository.zoneOfVariant(database, row.branchId, row.variantId);
    const [bin] = await repository.findBinsByIds(database, [row.suggestedBinId]);
    reasons.set(row.id, zone !== null && bin?.zone === zone ? "category_zone" : "empty_bin");
  }
  return reasons;
}

async function toDtos(
  database: DbOrTx,
  rows: readonly PutawayTaskRow[],
): Promise<PutawayTaskDto[]> {
  const binIds = rows.flatMap((row) =>
    [row.suggestedBinId, row.doneBinId].filter((id): id is string => id !== null),
  );
  const [branchMap, locationMap, variantMap, batchMap, binRows, usage, lines, people, reasons] =
    await Promise.all([
      branchRefs(
        database,
        rows.map((row) => row.branchId),
      ),
      repository.locationRefs(
        database,
        rows.map((row) => row.locationId),
      ),
      lineVariants(
        database,
        rows.map((row) => row.variantId),
      ),
      repository.batchRefs(
        database,
        rows.map((row) => row.batchId),
      ),
      repository.findBinsByIds(database, binIds),
      repository.binUsage(database, binIds),
      repository.receiptLines(
        database,
        rows.map((row) => row.goodsReceiptItemId),
      ),
      repository.userRefs(
        database,
        rows.map((row) => row.doneBy),
      ),
      suggestionReasons(database, rows),
    ]);
  const binMap = new Map(binRows.map((row) => [row.id, row]));
  return rows.map((row) => {
    const branch = branchMap.get(row.branchId);
    const location = locationMap.get(row.locationId);
    if (!branch || !location) throw notFound("Put-away task");
    const suggested = row.suggestedBinId ? binMap.get(row.suggestedBinId) : undefined;
    const done = row.doneBinId ? binMap.get(row.doneBinId) : undefined;
    const line = row.goodsReceiptItemId ? lines.get(row.goodsReceiptItemId) : undefined;
    const used = suggested ? (usage.get(suggested.id)?.usedMilli ?? 0) : 0;
    return {
      id: row.id,
      branch,
      location: toLocationRef(location),
      variant: requireLineVariant(variantMap, row.variantId),
      batch: batchRef(batchMap, row.batchId),
      qtyMilli: row.qtyMilli,
      status: row.status,
      goodsReceipt: line ? { id: line.receiptId, number: line.number, lineNo: line.lineNo } : null,
      refType: row.refType,
      suggestedBin: suggested
        ? {
            ...binRef(suggested),
            freeMilli:
              suggested.capacityMilli === null ? null : Math.max(suggested.capacityMilli - used, 0),
          }
        : null,
      suggestionReason: suggested ? (reasons.get(row.id) ?? null) : null,
      doneBin: done ? binRef(done) : null,
      doneAt: row.doneAt?.toISOString() ?? null,
      doneBy: row.doneBy ? (people.get(row.doneBy) ?? null) : null,
      createdAt: row.createdAt.toISOString(),
    };
  });
}

async function toDto(database: DbOrTx, row: PutawayTaskRow): Promise<PutawayTaskDto> {
  const [dto] = await toDtos(database, [row]);
  if (!dto) throw notFound("Put-away task");
  return dto;
}

async function loadVisible(context: AuthedContext, id: string): Promise<PutawayTaskRow> {
  const row = await repository.findPutawayTask(db, id);
  if (!row || !isBranchVisible(context, row.branchId)) throw notFound("Put-away task");
  return row;
}

export async function list(
  context: AuthedContext,
  query: ListQuery,
): Promise<{ rows: PutawayTaskDto[]; total: number }> {
  if (query.branchId) assertBranchInScope(context, query.branchId);
  const { page, pageSize, sort, ...filters } = query;
  const result = await repository.listPutawayTasks(
    db,
    { ...filters, scope: context.actor.branchIds },
    { page, pageSize, sort },
  );
  return { rows: await toDtos(db, result.rows), total: result.total };
}

export async function get(context: AuthedContext, id: string): Promise<PutawayTaskDto> {
  return toDto(db, await loadVisible(context, id));
}

/**
 * Opens a put-away task for units waiting in a location, when the location is laid out in bins
 * (a location without bins needs no put-away). Used by goods receipts, released quarantines and
 * the manual endpoint.
 */
export async function openTask(
  tx: Tx,
  context: RequestContext,
  input: {
    id?: string;
    branchId: string;
    locationId: string;
    variantId: string;
    batchId: string | null;
    qtyMilli: number;
    goodsReceiptItemId?: string | null;
    refType?: string | null;
    refId?: string | null;
  },
): Promise<PutawayTaskRow | null> {
  if (!(await repository.hasActiveBins(tx, input.locationId))) return null;
  const suggestion = await suggestBin(tx, input);
  return repository.insertPutawayTask(tx, {
    id: input.id ?? newId(),
    branchId: input.branchId,
    locationId: input.locationId,
    goodsReceiptItemId: input.goodsReceiptItemId ?? null,
    refType: input.refType ?? null,
    refId: input.refId ?? null,
    variantId: input.variantId,
    batchId: input.batchId,
    qtyMilli: input.qtyMilli,
    suggestedBinId: suggestion?.binId ?? null,
    status: "open",
    createdAt: new Date(),
    createdBy: context.actor?.id ?? null,
  });
}

/** A put-away for stock that came without a receipt line (found stock, returns). */
export async function create(
  context: AuthedContext,
  body: z.output<typeof createPutawayTaskBodySchema>,
): Promise<{ task: PutawayTaskDto; created: boolean }> {
  const existing = await repository.findPutawayTask(db, body.id);
  if (existing) {
    if (
      existing.locationId !== body.locationId ||
      existing.variantId !== body.variantId ||
      existing.qtyMilli !== body.qtyMilli
    ) {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "A different task already has this id");
    }
    if (!isBranchVisible(context, existing.branchId)) throw notFound("Put-away task");
    return { task: await toDto(db, existing), created: false };
  }
  const location = await loadWorkLocation(context, body.locationId);
  if (body.batchId) {
    const batch = await repository.findBatch(db, body.batchId);
    if (!batch || batch.variantId !== body.variantId || batch.branchId !== location.branchId) {
      throw notFound("Batch");
    }
  }
  const row = await db.transaction(async (tx) => {
    await lockVariants(tx, location.branchId, [body.variantId]);
    // Units already on open tasks are spoken for: a manual task takes only what is left.
    const key = { locationId: location.id, variantId: body.variantId, batchId: body.batchId };
    await binLedger.assertUnbinned(tx, {
      ...key,
      qtyMilli: body.qtyMilli,
      locationLevelMilli:
        (await repository.locationLevel(tx, key)) - (await repository.openTaskQty(tx, key)),
    });
    const task = await openTask(tx, context, {
      id: body.id,
      branchId: location.branchId,
      locationId: location.id,
      variantId: body.variantId,
      batchId: body.batchId,
      qtyMilli: body.qtyMilli,
      refType: "manual",
    });
    if (!task) {
      throw ruleError(
        BUSINESS_RULES.BIN_UNAVAILABLE,
        `Location ${location.code} has no bins to put goods away into`,
        { locationId: location.id },
      );
    }
    await audit.record(tx, context, {
      action: "putaway.created",
      entityType: "putaway_task",
      entityId: task.id,
      branchId: task.branchId,
      after: {
        locationId: task.locationId,
        variantId: task.variantId,
        batchId: task.batchId,
        qtyMilli: task.qtyMilli,
        suggestedBinId: task.suggestedBinId,
      },
    });
    return task;
  });
  return { task: await toDto(db, row), created: true };
}

/**
 * Puts the task's units (or part of them) into the scanned bin. A part leaves the rest open as a
 * new task with a fresh suggestion. Completing a done task into the same bin again is a no-op.
 */
export async function complete(
  context: AuthedContext,
  id: string,
  body: z.output<typeof completePutawayBodySchema>,
): Promise<PutawayTaskDto> {
  const visible = await loadVisible(context, id);
  assertBranchInScope(context, visible.branchId);
  if (visible.status === "done" && visible.doneBinId === body.binId) return toDto(db, visible);
  const row = await db.transaction(async (tx) => {
    await lockVariants(tx, visible.branchId, [visible.variantId]);
    const task = await repository.lockPutawayTask(tx, id);
    if (!task) throw notFound("Put-away task");
    if (task.status !== "open") {
      throw ruleError(BUSINESS_RULES.PUTAWAY_CLOSED, `This task is already ${task.status}`, {
        status: task.status,
      });
    }
    const qtyMilli = body.qtyMilli ?? task.qtyMilli;
    if (qtyMilli > task.qtyMilli) {
      throw new AppError("VALIDATION_FAILED", "Check the highlighted fields", [
        { path: "qtyMilli", message: "More than the task holds" },
      ]);
    }
    const bin = await binIn(tx, context, {
      binId: body.binId,
      locationId: task.locationId,
      variantId: task.variantId,
      batchId: task.batchId,
      qtyMilli,
      ref: { refType: "putaway", refId: task.id },
    });
    const now = new Date();
    const done = await repository.updatePutawayTask(tx, id, {
      qtyMilli,
      status: "done",
      doneBinId: bin.id,
      doneAt: now,
      doneBy: context.actor.id,
    });
    const rest =
      qtyMilli < task.qtyMilli
        ? await openTask(tx, context, {
            branchId: task.branchId,
            locationId: task.locationId,
            variantId: task.variantId,
            batchId: task.batchId,
            qtyMilli: task.qtyMilli - qtyMilli,
            goodsReceiptItemId: task.goodsReceiptItemId,
            refType: task.refType,
            refId: task.refId,
          })
        : null;
    await audit.record(tx, context, {
      action: "putaway.completed",
      entityType: "putaway_task",
      entityId: id,
      branchId: task.branchId,
      before: { status: task.status, qtyMilli: task.qtyMilli, suggestedBinId: task.suggestedBinId },
      after: {
        status: done.status,
        qtyMilli,
        bin: bin.code,
        followedSuggestion: bin.id === task.suggestedBinId,
        remainderTaskId: rest?.id ?? null,
      },
    });
    return done;
  });
  return toDto(db, row);
}

export async function cancel(
  context: AuthedContext,
  id: string,
  reason: string,
): Promise<PutawayTaskDto> {
  const visible = await loadVisible(context, id);
  assertBranchInScope(context, visible.branchId);
  if (visible.status === "cancelled") return toDto(db, visible);
  const row = await db.transaction(async (tx) => {
    const task = await repository.lockPutawayTask(tx, id);
    if (!task) throw notFound("Put-away task");
    if (task.status !== "open") {
      throw ruleError(BUSINESS_RULES.PUTAWAY_CLOSED, `This task is already ${task.status}`, {
        status: task.status,
      });
    }
    const cancelled = await repository.updatePutawayTask(tx, id, { status: "cancelled" });
    await audit.record(tx, context, {
      action: "putaway.cancelled",
      entityType: "putaway_task",
      entityId: id,
      branchId: task.branchId,
      before: { status: task.status },
      after: { status: cancelled.status },
      reason,
    });
    return cancelled;
  });
  return toDto(db, row);
}

/**
 * Units of a receipt line that left the receiving location after a quality check need no
 * put-away: shrinks (and, at zero, cancels) its open tasks, oldest first.
 */
export async function reduceForReceiptItem(
  tx: Tx,
  goodsReceiptItemId: string,
  qtyMilli: number,
): Promise<void> {
  let left = qtyMilli;
  for (const task of await repository.openTasksOfReceiptItem(tx, goodsReceiptItemId)) {
    if (left <= 0) break;
    const take = Math.min(left, task.qtyMilli);
    await repository.updatePutawayTask(
      tx,
      task.id,
      take === task.qtyMilli ? { status: "cancelled" } : { qtyMilli: task.qtyMilli - take },
    );
    left -= take;
  }
}

// ---------------------------------------------------------------------------------------------
// Zones by category

export async function zoneRules(
  context: AuthedContext,
  branchId: string,
): Promise<PutawayZoneRuleDto[]> {
  assertBranchInScope(context, branchId);
  return repository.zoneRules(db, branchId);
}

/** Replaces the branch's category → zone list. */
export async function setZoneRules(
  context: AuthedContext,
  branchId: string,
  body: z.output<typeof putawayZoneRulesBodySchema>,
): Promise<PutawayZoneRuleDto[]> {
  assertBranchInScope(context, branchId);
  const known = await repository.existingCategoryIds(
    db,
    body.rules.map((rule) => rule.categoryId),
  );
  const unknown = body.rules.findIndex((rule) => !known.has(rule.categoryId));
  if (unknown >= 0) {
    throw new AppError("VALIDATION_FAILED", "Check the highlighted fields", [
      { path: `rules.${unknown}.categoryId`, message: "No such category" },
    ]);
  }
  await db.transaction(async (tx) => {
    const before = await repository.zoneRules(tx, branchId);
    const now = new Date();
    await repository.replaceZoneRules(
      tx,
      branchId,
      body.rules.map((rule) => ({
        id: newId(),
        branchId,
        categoryId: rule.categoryId,
        zone: rule.zone,
        createdAt: now,
        createdBy: context.actor.id,
      })),
    );
    await audit.record(tx, context, {
      action: "putaway.zones_updated",
      entityType: "branch",
      entityId: branchId,
      branchId,
      before: { rules: before.map(({ categoryId, zone }) => ({ categoryId, zone })) },
      after: { rules: body.rules },
    });
  });
  return repository.zoneRules(db, branchId);
}

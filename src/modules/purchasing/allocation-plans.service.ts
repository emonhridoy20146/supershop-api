/**
 * PUR-15 (D-194): allocation plans, the buyer's push. A plan sends quantities of SKUs from a
 * warehouse, DC or branch to other branches; releasing it checks the source holds enough of every
 * SKU and requests one transfer per receiving branch, which then runs its usual dispatch and
 * receipt. A suggestion splits a quantity between branches by what each sold.
 */
import {
  BUSINESS_RULES,
  CONFLICT_REASONS,
  allocate,
  paisa,
  type AllocationPlanDto,
  type AllocationSuggestionDto,
  type allocationPlanListQuerySchema,
  type allocationSuggestQuerySchema,
  type createAllocationPlanBodySchema,
  type updateAllocationPlanBodySchema,
} from "@supershop/shared";
import { and, asc, desc, eq, inArray } from "drizzle-orm";
import type { z } from "zod";
import { db, type DbOrTx, type Tx } from "../../db/client";
import { allocationPlans } from "../../db/schema";
import { conflictError, notFound, ruleError } from "../../lib/errors";
import { newId } from "../../lib/ids";
import { pageWindow } from "../../lib/pagination";
import type { AuthedContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import { invalidState } from "../inventory/doc-support";
import { assertBranchInScope, branchRefs, isBranchVisible } from "../inventory/scope";
import * as transfers from "../inventory/transfers.service";
import { assertNotStale, fieldError, lineError, userRefs, variantUnitRefs } from "./common";
import * as repository from "./allocation-plans.repository";
import type { PlanLineInsert, PlanRow } from "./allocation-plans.repository";

type PlanLines = z.output<typeof createAllocationPlanBodySchema>["lines"];

interface ReleasedTransfer {
  readonly toBranchId: string;
  readonly transferId: string;
  readonly number: string;
}

/** One whole piece in milli-units. */
const ONE_UNIT = 1000;

async function dtos(database: DbOrTx, rows: readonly PlanRow[]): Promise<AllocationPlanDto[]> {
  const lines = await repository.linesOf(
    database,
    rows.map((row) => row.id),
  );
  const [branches, variants, people, numbers] = await Promise.all([
    branchRefs(database, [
      ...rows.map((row) => row.sourceBranchId),
      ...lines.map((line) => line.toBranchId),
    ]),
    variantUnitRefs(database, [...new Set(lines.map((line) => line.variantId))]),
    userRefs(
      database,
      rows.flatMap((row) => [row.createdBy, row.releasedBy]),
    ),
    repository.transferNumbers(
      database,
      lines.flatMap((line) => (line.transferId ? [line.transferId] : [])),
    ),
  ]);
  const branchOf = (id: string) => branches.get(id) ?? { id, code: "", name: "" };
  return rows.map((row) => {
    const own = lines.filter((line) => line.planId === row.id);
    return {
      id: row.id,
      sourceBranch: branchOf(row.sourceBranchId),
      status: row.status,
      notes: row.notes,
      lineCount: own.length,
      totalQtyMilli: own.reduce((sum, line) => sum + line.qtyMilli, 0),
      createdAt: row.createdAt.toISOString(),
      createdBy: people(row.createdBy) ?? { id: row.createdBy, name: "" },
      updatedAt: row.updatedAt.toISOString(),
      releasedAt: row.releasedAt?.toISOString() ?? null,
      releasedBy: people(row.releasedBy),
      lines: own.map((line) => ({
        lineNo: line.lineNo,
        variant: variants.get(line.variantId) ?? {
          id: line.variantId,
          sku: "",
          name: "",
          unitCode: "",
          saleType: "piece" as const,
        },
        toBranch: branchOf(line.toBranchId),
        qtyMilli: line.qtyMilli,
        transfer: line.transferId
          ? { id: line.transferId, number: numbers.get(line.transferId) ?? null }
          : null,
      })),
    };
  });
}

async function dtoOf(database: DbOrTx, row: PlanRow): Promise<AllocationPlanDto> {
  const [dto] = await dtos(database, [row]);
  if (!dto) throw notFound("Allocation plan");
  return dto;
}

function assertVisible(context: AuthedContext, row: PlanRow | undefined): PlanRow {
  if (!row || !isBranchVisible(context, row.sourceBranchId)) throw notFound("Allocation plan");
  return row;
}

export async function get(context: AuthedContext, id: string): Promise<AllocationPlanDto> {
  return dtoOf(db, assertVisible(context, await repository.findPlan(db, id)));
}

export async function list(
  context: AuthedContext,
  query: z.output<typeof allocationPlanListQuerySchema>,
): Promise<{ rows: AllocationPlanDto[]; total: number }> {
  if (query.sourceBranchId) assertBranchInScope(context, query.sourceBranchId);
  const scope = context.actor.branchIds;
  const where = and(
    scope === "all" ? undefined : inArray(allocationPlans.sourceBranchId, [...scope]),
    query.sourceBranchId ? eq(allocationPlans.sourceBranchId, query.sourceBranchId) : undefined,
    query.status ? eq(allocationPlans.status, query.status) : undefined,
  );
  const direction = query.sort.direction === "asc" ? asc : desc;
  const result = await repository.listPlans(
    db,
    where,
    direction(allocationPlans.createdAt),
    pageWindow(query),
  );
  return { rows: await dtos(db, result.rows), total: result.total };
}

/** Receiving branches must be active and not the source; SKUs must exist; pieces stay whole. */
async function checkLines(database: DbOrTx, sourceBranchId: string, lines: PlanLines) {
  const branchIds = [...new Set(lines.map((line) => line.toBranchId))];
  const active = new Set(await repository.activeBranchIds(database, branchIds));
  const whole = await repository.wholeUnitVariants(database, [
    ...new Set(lines.map((line) => line.variantId)),
  ]);
  lines.forEach((line, index) => {
    if (line.toBranchId === sourceBranchId) {
      throw lineError(index, "toBranchId", "A plan cannot send goods to its own source");
    }
    if (!active.has(line.toBranchId)) {
      throw lineError(index, "toBranchId", "This branch does not exist or is closed");
    }
    const wholeUnits = whole.get(line.variantId);
    if (wholeUnits === undefined) throw lineError(index, "variantId", "This SKU does not exist");
    if (wholeUnits && line.qtyMilli % ONE_UNIT !== 0) {
      throw lineError(index, "qtyMilli", "This SKU is counted in whole pieces");
    }
  });
}

function lineRows(planId: string, lines: PlanLines): PlanLineInsert[] {
  return lines.map((line, index) => ({
    id: newId(),
    planId,
    lineNo: index + 1,
    variantId: line.variantId,
    toBranchId: line.toBranchId,
    qtyMilli: line.qtyMilli,
  }));
}

export async function create(
  context: AuthedContext,
  body: z.output<typeof createAllocationPlanBodySchema>,
): Promise<{ plan: AllocationPlanDto; created: boolean }> {
  const existing = await repository.findPlan(db, body.id);
  if (existing) {
    if (
      existing.sourceBranchId !== body.sourceBranchId ||
      !isBranchVisible(context, existing.sourceBranchId)
    ) {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "A different plan already has this id");
    }
    return { plan: await dtoOf(db, existing), created: false };
  }
  assertBranchInScope(context, body.sourceBranchId);
  const [source] = await repository.activeBranchIds(db, [body.sourceBranchId]);
  if (!source) throw fieldError("sourceBranchId", "This branch does not exist or is closed");
  await checkLines(db, body.sourceBranchId, body.lines);
  await db.transaction(async (tx) => {
    await repository.insertPlan(
      tx,
      {
        id: body.id,
        sourceBranchId: body.sourceBranchId,
        notes: body.notes,
        createdBy: context.actor.id,
      },
      lineRows(body.id, body.lines),
    );
    await audit.record(tx, context, {
      action: "allocation_plan.created",
      entityType: "allocation_plan",
      entityId: body.id,
      branchId: body.sourceBranchId,
      after: { lineCount: body.lines.length },
    });
  });
  return { plan: await get(context, body.id), created: true };
}

async function lockDraft(tx: Tx, context: AuthedContext, id: string): Promise<PlanRow> {
  const row = assertVisible(context, await repository.lockPlan(tx, id));
  assertBranchInScope(context, row.sourceBranchId);
  if (row.status !== "draft") {
    throw invalidState("Only a draft allocation plan can be changed", row.status);
  }
  return row;
}

export async function update(
  context: AuthedContext,
  id: string,
  body: z.output<typeof updateAllocationPlanBodySchema>,
): Promise<AllocationPlanDto> {
  await db.transaction(async (tx) => {
    const current = await lockDraft(tx, context, id);
    assertNotStale(current, body.ifUnmodifiedSince, "allocation plan");
    if (body.lines) {
      await checkLines(tx, current.sourceBranchId, body.lines);
      await repository.replaceLines(tx, id, lineRows(id, body.lines));
    }
    const notes = body.notes === undefined ? current.notes : body.notes;
    await repository.updatePlan(tx, id, { notes });
    await audit.record(tx, context, {
      action: "allocation_plan.updated",
      entityType: "allocation_plan",
      entityId: id,
      branchId: current.sourceBranchId,
      before: { notes: current.notes },
      after: { notes, ...(body.lines ? { lineCount: body.lines.length } : {}) },
    });
  });
  return get(context, id);
}

export async function cancel(context: AuthedContext, id: string): Promise<AllocationPlanDto> {
  await db.transaction(async (tx) => {
    const current = await lockDraft(tx, context, id);
    await repository.updatePlan(tx, id, { status: "cancelled" });
    await audit.record(tx, context, {
      action: "allocation_plan.cancelled",
      entityType: "allocation_plan",
      entityId: id,
      branchId: current.sourceBranchId,
      before: { status: current.status },
      after: { status: "cancelled" },
    });
  });
  return get(context, id);
}

/** Releases a draft: the source must hold every SKU's total; one transfer per receiving branch. */
export async function release(context: AuthedContext, id: string): Promise<AllocationPlanDto> {
  await db.transaction(async (tx) => {
    const current = await lockDraft(tx, context, id);
    const lines = await repository.linesOf(tx, [id]);
    const needed = lines.reduce(
      (totals, line) =>
        totals.set(line.variantId, (totals.get(line.variantId) ?? 0) + line.qtyMilli),
      new Map<string, number>(),
    );
    const onHand = await repository.lockOnHand(tx, current.sourceBranchId, [...needed.keys()]);
    const shortages = [...needed].flatMap(([variantId, qtyMilli]) => {
      const heldMilli = onHand.get(variantId) ?? 0;
      return heldMilli < qtyMilli
        ? [{ variantId, neededMilli: qtyMilli, onHandMilli: heldMilli }]
        : [];
    });
    if (shortages.length > 0) {
      throw ruleError(
        BUSINESS_RULES.ALLOCATION_SHORT,
        "The source does not hold enough of some SKUs to release this plan",
        { shortages },
      );
    }
    const toBranches = [...new Set(lines.map((line) => line.toBranchId))];
    // One after another: they share the caller's transaction and the number series.
    const released = await toBranches.reduce<Promise<ReleasedTransfer[]>>(
      async (previous, toBranchId) => {
        const done = await previous;
        const transferId = newId();
        const { number } = await transfers.createIn(tx, context, {
          id: transferId,
          fromBranchId: current.sourceBranchId,
          toBranchId,
          notes: current.notes ? `Allocation plan: ${current.notes}` : "Allocation plan",
          lines: lines
            .filter((line) => line.toBranchId === toBranchId)
            .map((line) => ({ variantId: line.variantId, qtyMilli: line.qtyMilli })),
        });
        await repository.setLineTransfer(tx, id, toBranchId, transferId);
        return [...done, { toBranchId, transferId, number }];
      },
      Promise.resolve([]),
    );
    const now = new Date();
    await repository.updatePlan(tx, id, {
      status: "released",
      releasedAt: now,
      releasedBy: context.actor.id,
    });
    await audit.record(tx, context, {
      action: "allocation_plan.released",
      entityType: "allocation_plan",
      entityId: id,
      branchId: current.sourceBranchId,
      before: { status: current.status },
      after: { status: "released", transfers: released },
    });
  });
  return get(context, id);
}

/**
 * Splits a quantity of one SKU between branches by what each sold over `days` (evenly when none
 * sold). Pieces are split whole. `allocate` is a largest-remainder split of any integer.
 */
export async function suggest(
  context: AuthedContext,
  query: z.output<typeof allocationSuggestQuerySchema>,
): Promise<AllocationSuggestionDto[]> {
  assertBranchInScope(context, query.sourceBranchId);
  const wholeUnits = (await repository.wholeUnitVariants(db, [query.variantId])).get(
    query.variantId,
  );
  if (wholeUnits === undefined) throw notFound("SKU");
  if (wholeUnits && query.qtyMilli % ONE_UNIT !== 0) {
    throw fieldError("qtyMilli", "This SKU is counted in whole pieces");
  }
  const targets = (await repository.activeBranchIds(db, query.branchIds)).filter(
    (branchId) => branchId !== query.sourceBranchId,
  );
  if (targets.length === 0) return [];
  const [demand, refs] = await Promise.all([
    repository.branchDemand(db, query.variantId, targets, query.days),
    branchRefs(db, targets),
  ]);
  const sold = targets.map((branchId) => demand.get(branchId)?.soldMilli ?? 0);
  const weights = sold.some((value) => value > 0) ? sold : targets.map(() => 1);
  const step = wholeUnits ? ONE_UNIT : 1;
  const shares = allocate(paisa(query.qtyMilli / step), weights);
  return targets.map((branchId, index) => ({
    branch: refs.get(branchId) ?? { id: branchId, code: "", name: "" },
    soldMilli: sold[index] ?? 0,
    onHandMilli: demand.get(branchId)?.onHandMilli ?? 0,
    qtyMilli: (shares[index] ?? 0) * step,
  }));
}

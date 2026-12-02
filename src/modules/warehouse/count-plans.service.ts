/**
 * Bin cycle-count plans (WMS-10). A branch counts each ABC class every so many days. Running a
 * plan opens one cycle stock count per binned location, covering the class's SKUs held there;
 * the count sheet lists them bin by bin in walking order. Counting, review and posting are the
 * stock-count module's (INV-07): a shortfall posted later leaves the bins too, a surplus waits
 * outside them for put-away (D-133).
 */
import {
  ABC_CLASSES,
  businessDateOf,
  type AbcClass,
  type BinCountSheetDto,
  type CountPlanDto,
  type CountPlanRunDto,
  type countPlansBodySchema,
} from "@supershop/shared";
import type { z } from "zod";
import { db } from "../../db/client";
import { notFound } from "../../lib/errors";
import { newId } from "../../lib/ids";
import type { AuthedContext, RequestContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import { resolveLocation, toLocationRef } from "../inventory/locations.service";
import {
  assertBranchInScope,
  branchRef,
  isBranchVisible,
  lineVariants,
  requireLineVariant,
} from "../inventory/scope";
import * as countsRepository from "../inventory/stock-counts.repository";
import * as counts from "../inventory/stock-counts.service";
import { getSetting } from "../org/settings.service";
import { batchRef, binRef } from "./bins.service";
import * as repository from "./count-plans.repository";
import type { CountPlanRow } from "./count-plans.repository";
import * as warehouseRepository from "./warehouse.repository";

const DAY_MS = 86_400_000;

async function classesOf(branchId: string): Promise<Map<string, AbcClass>> {
  const windowDays = await getSetting("inventory.abcWindowDays", branchId);
  return repository.classify(db, { branchId, windowDays, today: businessDateOf(new Date()) });
}

function nextDue(row: CountPlanRow): Date {
  return row.lastRunAt
    ? new Date(row.lastRunAt.getTime() + row.frequencyDays * DAY_MS)
    : row.createdAt;
}

async function toDtos(rows: readonly CountPlanRow[], classes: ReadonlyMap<string, AbcClass>) {
  const tally = new Map<AbcClass, number>(ABC_CLASSES.map((value) => [value, 0]));
  for (const value of classes.values()) tally.set(value, (tally.get(value) ?? 0) + 1);
  const out: CountPlanDto[] = [];
  for (const row of rows) {
    out.push({
      id: row.id,
      branch: await branchRef(db, row.branchId),
      abcClass: row.abcClass,
      frequencyDays: row.frequencyDays,
      isActive: row.isActive,
      lastRunAt: row.lastRunAt?.toISOString() ?? null,
      nextDueAt: nextDue(row).toISOString(),
      productCount: tally.get(row.abcClass) ?? 0,
    });
  }
  return out;
}

export async function list(context: AuthedContext, branchId: string): Promise<CountPlanDto[]> {
  assertBranchInScope(context, branchId);
  const [rows, classes] = await Promise.all([
    repository.plansOf(db, branchId),
    classesOf(branchId),
  ]);
  return toDtos(rows, classes);
}

/** Replaces the branch's plans (one per class). */
export async function set(
  context: AuthedContext,
  branchId: string,
  body: z.output<typeof countPlansBodySchema>,
): Promise<CountPlanDto[]> {
  assertBranchInScope(context, branchId);
  await db.transaction(async (tx) => {
    const before = await repository.plansOf(tx, branchId);
    await repository.deletePlansExcept(
      tx,
      branchId,
      body.plans.map((plan) => plan.abcClass),
    );
    for (const plan of body.plans) {
      await repository.upsertPlan(tx, { id: newId(), branchId, ...plan });
    }
    await audit.record(tx, context, {
      action: "count_plan.updated",
      entityType: "branch",
      entityId: branchId,
      branchId,
      before: {
        plans: before.map(({ abcClass, frequencyDays, isActive }) => ({
          abcClass,
          frequencyDays,
          isActive,
        })),
      },
      after: { plans: body.plans },
    });
  });
  return list(context, branchId);
}

async function runPlan(
  context: RequestContext,
  plan: CountPlanRow,
  locationId: string | null,
): Promise<Omit<CountPlanRunDto, "plan">> {
  const classes = await classesOf(plan.branchId);
  const inClass = [...classes].filter(([, value]) => value === plan.abcClass).map(([id]) => id);
  const locations = locationId
    ? [await resolveLocation(db, plan.branchId, locationId)]
    : await repository.binnedLocations(db, plan.branchId);
  const opened: CountPlanRunDto["stockCounts"][number][] = [];
  const skipped: CountPlanRunDto["skippedLocations"][number][] = [];
  for (const location of locations) {
    const held = await repository.stockedVariants(db, location.id);
    const variantIds = inClass.filter((id) => held.has(id));
    if (variantIds.length === 0) continue;
    if (await countsRepository.activeCountAt(db, location.id)) {
      skipped.push(toLocationRef(location));
      continue;
    }
    const id = newId();
    await counts.createIn(context, {
      id,
      branchId: plan.branchId,
      location,
      type: "cycle",
      categoryIds: [],
      variantIds,
      notes: `Cycle count plan: class ${plan.abcClass}, every ${plan.frequencyDays} day(s)`,
    });
    const created = await countsRepository.findCount(db, id);
    const items = await countsRepository.allItems(db, id);
    if (created) {
      opened.push({
        id,
        number: created.number,
        location: toLocationRef(location),
        lineCount: items.length,
      });
    }
  }
  const at = new Date();
  await db.transaction(async (tx) => {
    await repository.setLastRun(tx, plan.id, at);
    await audit.record(tx, context, {
      action: "count_plan.run",
      entityType: "count_plan",
      entityId: plan.id,
      branchId: plan.branchId,
      after: {
        abcClass: plan.abcClass,
        stockCounts: opened.map((count) => count.number),
        skipped: skipped.map((location) => location.code),
      },
    });
  });
  return { stockCounts: opened, skippedLocations: skipped };
}

/** Runs a plan now (WMS-10). */
export async function run(
  context: AuthedContext,
  id: string,
  locationId: string | null,
): Promise<CountPlanRunDto> {
  const plan = await repository.findPlan(db, id);
  if (!plan || !isBranchVisible(context, plan.branchId)) throw notFound("Count plan");
  assertBranchInScope(context, plan.branchId);
  const result = await runPlan(context, plan, locationId);
  const refreshed = await repository.findPlan(db, id);
  if (!refreshed) throw notFound("Count plan");
  const [dto] = await toDtos([refreshed], await classesOf(plan.branchId));
  if (!dto) throw notFound("Count plan");
  return { plan: dto, ...result };
}

/** Daily (job `count-plans`): runs every active plan that is due. */
export async function runDue(context: RequestContext): Promise<{ plans: number; counts: number }> {
  const now = Date.now();
  let plans = 0;
  let opened = 0;
  for (const plan of await repository.activePlans(db)) {
    if (nextDue(plan).getTime() > now) continue;
    const result = await runPlan(context, plan, null);
    plans += 1;
    opened += result.stockCounts.length;
  }
  return { plans, counts: opened };
}

/** WMS-10: a count's lines bin by bin, in walking order; stock outside the bins last. */
export async function sheet(
  context: AuthedContext,
  stockCountId: string,
): Promise<BinCountSheetDto> {
  const count = await countsRepository.findCount(db, stockCountId);
  if (!count || !isBranchVisible(context, count.branchId)) throw notFound("Stock count");
  const items = await countsRepository.allItems(db, stockCountId);
  const variantIds = [...new Set(items.map((item) => item.variantId))];
  const [binRows, variantMap, batchMap, locationMap] = await Promise.all([
    repository.binLines(db, count.locationId, variantIds),
    lineVariants(db, variantIds),
    warehouseRepository.batchRefs(
      db,
      items.map((item) => item.batchId),
    ),
    warehouseRepository.locationRefs(db, [count.locationId]),
  ]);
  const location = locationMap.get(count.locationId);
  if (!location) throw notFound("Location");
  const lines: BinCountSheetDto["lines"][number][] = [];
  const binnedOf = new Map<string, number>();
  for (const row of binRows) {
    const item = items.find(
      (candidate) => candidate.variantId === row.variantId && candidate.batchId === row.batchId,
    );
    if (!item) continue;
    lines.push({
      bin: binRef({ id: row.binId, code: row.code, zone: row.zone }),
      variant: requireLineVariant(variantMap, row.variantId),
      batch: batchRef(batchMap, row.batchId),
      expectedMilli: row.qtyMilli,
    });
    const key = `${row.variantId}:${row.batchId ?? "-"}`;
    binnedOf.set(key, (binnedOf.get(key) ?? 0) + row.qtyMilli);
  }
  for (const item of items) {
    const outside =
      item.expectedMilli - (binnedOf.get(`${item.variantId}:${item.batchId ?? "-"}`) ?? 0);
    if (outside <= 0) continue;
    lines.push({
      bin: null,
      variant: requireLineVariant(variantMap, item.variantId),
      batch: batchRef(batchMap, item.batchId),
      expectedMilli: outside,
    });
  }
  return {
    stockCountId,
    number: count.number,
    location: toLocationRef(location),
    lines,
  };
}

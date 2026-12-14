/**
 * Stock counts (INV-06): a count sheet freezes what one location held when it was started, people
 * count against it (typing or scanning), a reviewer looks at the variances, and posting writes
 * `count` movements for the variance only — counted minus the snapshot — on top of whatever has
 * moved since (D-043). One open or in-review count per location.
 */
import {
  addPaisa,
  BUSINESS_RULES,
  lineAmount,
  milliQty,
  paisa,
  type Paisa,
  type StockCountDto,
  type StockCountLineDto,
  type StockCountStatus,
  type StockCountType,
  type UncountedPolicy,
} from "@supershop/shared";
import { db, type Tx } from "../../db/client";
import { isPgError, PG_ERROR } from "../../db/errors";
import { AppError, notFound, ruleError } from "../../lib/errors";
import { newId } from "../../lib/ids";
import type { AuthedContext, RequestContext } from "../../lib/request-context";
import { stockValueLines } from "../accounting/document-postings";
import * as posting from "../accounting/posting.service";
import * as audit from "../audit/audit.service";
import { issueNumber } from "../org/number-series.service";
import { averageCosts } from "./adjustments.repository";
import {
  assertWholeQty,
  batchInfos,
  canSeeCost,
  idTaken,
  invalidState,
  listScope,
  locationRefs,
  requireStockVariant,
  stockVariants,
  today,
  userRefs,
  type StockVariantInfo,
} from "./doc-support";
import { resolveLocation } from "./locations.service";
import {
  branchRefs,
  isBranchVisible,
  lineVariants,
  requireLineVariant,
  resolveBranchId,
} from "./scope";
import * as countsRepository from "./stock-counts.repository";
import type { StockCountItemRow, StockCountRow } from "./stock-counts.repository";
import * as ledger from "./stock-ledger.service";
import { assertNotOwnDocument } from "../workflow/self-approval";

const variance = (item: { expectedMilli: number; countedMilli: number | null }): number | null =>
  item.countedMilli === null ? null : item.countedMilli - item.expectedMilli;

/** Value of a (signed) variance at the snapshot's average cost. */
const varianceValue = (unitCostPaisa: number, varianceMilli: number): Paisa =>
  lineAmount(paisa(unitCostPaisa), milliQty(varianceMilli));

function countInProgress(locationCode: string, existing?: StockCountRow): AppError {
  return ruleError(
    BUSINESS_RULES.COUNT_IN_PROGRESS,
    `Location ${locationCode} is already being counted`,
    existing ? { stockCountId: existing.id, number: existing.number } : {},
  );
}

async function toDtos(context: AuthedContext, rows: readonly StockCountRow[]) {
  const ids = rows.map((row) => row.id);
  const withCost = canSeeCost(context);
  const [branches, location, user, totals, variances] = await Promise.all([
    branchRefs(
      db,
      rows.map((row) => row.branchId),
    ),
    locationRefs(
      db,
      rows.map((row) => row.locationId),
    ),
    userRefs(
      db,
      rows.flatMap((row) => [row.createdBy, row.reviewedBy, row.postedBy, row.cancelledBy]),
    ),
    countsRepository.totalsOf(db, ids),
    withCost ? countsRepository.varianceItems(db, ids) : Promise.resolve([]),
  ]);
  const values = new Map<string, Paisa[]>();
  for (const item of variances) {
    const list = values.get(item.stockCountId) ?? [];
    list.push(varianceValue(item.unitCostPaisa, variance(item) ?? 0));
    values.set(item.stockCountId, list);
  }
  return rows.map((row): StockCountDto => {
    const branch = branches.get(row.branchId);
    if (!branch) throw notFound("Branch");
    const total = totals.get(row.id) ?? { lines: 0, counted: 0, varianceLines: 0 };
    return {
      id: row.id,
      number: row.number,
      type: row.type,
      status: row.status,
      branch,
      location: location(row.locationId),
      scope: row.scope,
      snapshotAt: row.snapshotAt.toISOString(),
      businessDate: row.businessDate,
      notes: row.notes,
      summary: {
        lines: total.lines,
        counted: total.counted,
        uncounted: total.lines - total.counted,
        varianceLines: total.varianceLines,
        ...(withCost ? { varianceValuePaisa: addPaisa(...(values.get(row.id) ?? [])) } : {}),
      },
      uncountedPolicy: row.uncountedPolicy,
      createdBy: user(row.createdBy),
      reviewedBy: user(row.reviewedBy),
      reviewedAt: row.reviewedAt?.toISOString() ?? null,
      postedBy: user(row.postedBy),
      postedAt: row.postedAt?.toISOString() ?? null,
      cancelledBy: user(row.cancelledBy),
      cancelledAt: row.cancelledAt?.toISOString() ?? null,
      cancelReason: row.cancelReason,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    };
  });
}

async function loadVisible(context: AuthedContext, id: string): Promise<StockCountRow> {
  const row = await countsRepository.findCount(db, id);
  if (!row || !isBranchVisible(context, row.branchId)) throw notFound("Stock count");
  return row;
}

async function reload(context: AuthedContext, id: string): Promise<StockCountDto> {
  const [dto] = await toDtos(context, [await loadVisible(context, id)]);
  if (!dto) throw notFound("Stock count");
  return dto;
}

async function lockVisible(tx: Tx, context: AuthedContext, id: string): Promise<StockCountRow> {
  const row = await countsRepository.lockCount(tx, id);
  if (!row || !isBranchVisible(context, row.branchId)) throw notFound("Stock count");
  return row;
}

function assertStatus(
  row: StockCountRow,
  allowed: readonly StockCountStatus[],
  message: string,
): void {
  if (!allowed.includes(row.status)) throw invalidState(message, row.status);
}

export async function list(
  context: AuthedContext,
  query: Omit<countsRepository.CountListFilters, "branchIds"> & { branchId?: string | undefined },
): Promise<{ rows: StockCountDto[]; total: number }> {
  const { branchId, ...filters } = query;
  const result = await countsRepository.listCounts(db, {
    ...filters,
    branchIds: listScope(context, branchId ?? context.branchId ?? undefined),
  });
  return { rows: await toDtos(context, result.rows), total: result.total };
}

export function get(context: AuthedContext, id: string): Promise<StockCountDto> {
  return reload(context, id);
}

/**
 * Starts a count of one location of the acting branch and freezes its stock per SKU and batch.
 * A cycle count covers the SKUs named and those filed under the categories given (with their
 * sub-categories); SKUs named explicitly are on the sheet even when the books show none.
 * Idempotent on `id`.
 */
export async function create(
  context: AuthedContext,
  body: {
    id: string;
    type: StockCountType;
    locationId: string | null;
    categoryIds: readonly string[];
    variantIds: readonly string[];
    notes: string | null;
  },
): Promise<{ count: StockCountDto; created: boolean }> {
  const branchId = resolveBranchId(context);
  const existing = await countsRepository.findCount(db, body.id);
  if (existing) {
    if (!isBranchVisible(context, existing.branchId)) throw idTaken();
    return { count: await reload(context, body.id), created: false };
  }
  const location = await resolveLocation(db, branchId, body.locationId);
  await createIn(context, { ...body, branchId, location });
  return { count: await reload(context, body.id), created: true };
}

/**
 * Opens a count of one location (also used by count plans, WMS-10, where the system may be the
 * actor). Refuses a location that already has a count in progress.
 */
export async function createIn(
  context: RequestContext,
  body: {
    id: string;
    branchId: string;
    location: { id: string; code: string };
    type: StockCountType;
    categoryIds: readonly string[];
    variantIds: readonly string[];
    notes: string | null;
  },
): Promise<void> {
  const { branchId, location } = body;
  const active = await countsRepository.activeCountAt(db, location.id);
  if (active) throw countInProgress(location.code, active);

  const categoryIds = [...new Set(body.categoryIds)];
  const variantIds = [...new Set(body.variantIds)];
  const subtree = await countsRepository.categorySubtree(db, categoryIds);
  if (categoryIds.some((id) => !subtree.includes(id))) throw notFound("Category");
  const named = await stockVariants(db, variantIds);
  for (const id of variantIds) requireStockVariant(named, id);

  const businessDate = today();
  try {
    await db.transaction(async (tx) => {
      const number = await issueNumber(tx, { branchId, docType: "stock_count", businessDate });
      const snapshotAt = new Date();
      const levels = await countsRepository.snapshotLevels(tx, {
        branchId,
        locationId: location.id,
        scope: body.type === "full" ? null : { variantIds, categoryIds: subtree },
      });
      const items = levels.map((level) => ({
        id: newId(),
        stockCountId: body.id,
        variantId: level.variant_id,
        batchId: level.batch_id,
        expectedMilli: Number(level.qty),
        unitCostPaisa: Number(level.avg_cost ?? 0),
      }));
      const onSheet = new Set(items.map((item) => item.variantId));
      const absent = variantIds.filter(
        (id) => !onSheet.has(id) && !requireStockVariant(named, id).trackExpiry,
      );
      const costs = await averageCosts(tx, branchId, absent);
      for (const variantId of absent) {
        items.push({
          id: newId(),
          stockCountId: body.id,
          variantId,
          batchId: null,
          expectedMilli: 0,
          unitCostPaisa: costs.get(variantId) ?? 0,
        });
      }
      await countsRepository.insertCount(
        tx,
        {
          id: body.id,
          branchId,
          number,
          type: body.type,
          status: "open",
          locationId: location.id,
          scope: { categoryIds, variantIds },
          snapshotAt,
          businessDate,
          notes: body.notes,
          createdBy: context.actor?.id ?? null,
        },
        items,
      );
      await audit.record(tx, context, {
        action: "stock_count.created",
        entityType: "stock_count",
        entityId: body.id,
        branchId,
        after: { number, type: body.type, location: location.code, lines: items.length },
      });
    });
  } catch (error) {
    if (isPgError(error, PG_ERROR.UNIQUE_VIOLATION, "stock_counts_open_location_uq")) {
      throw countInProgress(location.code);
    }
    throw error;
  }
}

type NamedItem = NonNullable<Awaited<ReturnType<typeof countsRepository.itemWithNames>>>;

async function toLineDtos(
  context: AuthedContext,
  rows: readonly NamedItem[],
): Promise<StockCountLineDto[]> {
  const variants = await lineVariants(
    db,
    rows.map((row) => row.item.variantId),
  );
  const withCost = canSeeCost(context);
  return rows.map(({ item, batchNo, expiryDate, countedByName }) => {
    const varianceMilli = variance(item);
    return {
      id: item.id,
      variant: requireLineVariant(variants, item.variantId),
      batch: item.batchId ? { id: item.batchId, batchNo, expiryDate } : null,
      expectedMilli: item.expectedMilli,
      countedMilli: item.countedMilli,
      varianceMilli,
      ...(withCost
        ? {
            varianceValuePaisa:
              varianceMilli === null ? null : varianceValue(item.unitCostPaisa, varianceMilli),
          }
        : {}),
      countedBy:
        item.countedBy && countedByName ? { id: item.countedBy, name: countedByName } : null,
      countedAt: item.countedAt?.toISOString() ?? null,
    };
  });
}

export async function lines(
  context: AuthedContext,
  id: string,
  query: countsRepository.CountLineFilters,
): Promise<{ rows: StockCountLineDto[]; total: number }> {
  await loadVisible(context, id);
  const result = await countsRepository.listItems(db, id, query);
  return { rows: await toLineDtos(context, result.rows), total: result.total };
}

/**
 * The line a count belongs on: the snapshot's line, or a new one (expected 0) for stock found
 * that the books did not show — if the SKU is inside the count's scope.
 */
async function lineFor(
  tx: Tx,
  count: StockCountRow,
  variant: StockVariantInfo,
  batchId: string | null,
  path: string,
): Promise<StockCountItemRow> {
  const existing = await countsRepository.findItem(tx, count.id, variant.id, batchId);
  if (existing) return existing;
  if (count.type === "cycle" && !count.scope.variantIds.includes(variant.id)) {
    const subtree = await countsRepository.categorySubtree(tx, count.scope.categoryIds);
    if (!subtree.includes(variant.categoryId)) {
      throw new AppError("VALIDATION_FAILED", "Check the highlighted fields", [
        { path, message: `${variant.sku} is not part of this count` },
      ]);
    }
  }
  if (batchId) {
    const batch = (await batchInfos(tx, [batchId])).get(batchId);
    if (!batch || batch.variantId !== variant.id || batch.branchId !== count.branchId) {
      throw notFound("Batch");
    }
  } else if (variant.trackExpiry) {
    throw ruleError(
      BUSINESS_RULES.EXPIRY_REQUIRED,
      `${variant.sku} is tracked by expiry date: choose the batch that was counted`,
      { variantId: variant.id, sku: variant.sku },
    );
  }
  const costs = await averageCosts(tx, count.branchId, [variant.id]);
  return countsRepository.insertItem(tx, {
    id: newId(),
    stockCountId: count.id,
    variantId: variant.id,
    batchId,
    expectedMilli: 0,
    unitCostPaisa: costs.get(variant.id) ?? 0,
  });
}

/** Sets the counted quantity of lines (each replaces an earlier count of the same line). */
export async function setLines(
  context: AuthedContext,
  id: string,
  body: {
    lines: readonly { variantId: string; batchId: string | null; countedMilli: number }[];
  },
): Promise<StockCountDto> {
  const keys = new Set<string>();
  for (const [index, line] of body.lines.entries()) {
    const key = `${line.variantId}:${line.batchId ?? "-"}`;
    if (keys.has(key)) {
      throw new AppError("VALIDATION_FAILED", "Check the highlighted fields", [
        { path: `lines.${index}`, message: "This line is listed twice" },
      ]);
    }
    keys.add(key);
  }
  await db.transaction(async (tx) => {
    const count = await lockVisible(tx, context, id);
    assertStatus(count, ["open"], "Only an open count can be counted; reopen it first");
    const variants = await stockVariants(
      tx,
      body.lines.map((line) => line.variantId),
    );
    for (const [index, line] of body.lines.entries()) {
      const variant = requireStockVariant(variants, line.variantId);
      assertWholeQty(variant, line.countedMilli);
      const item = await lineFor(tx, count, variant, line.batchId, `lines.${index}.variantId`);
      await countsRepository.recordCount(
        tx,
        item.id,
        "replace",
        line.countedMilli,
        context.actor.id,
      );
    }
    await countsRepository.updateCount(tx, id, {});
  });
  return reload(context, id);
}

/**
 * One scan on the count sheet: finds the SKU by barcode (or SKU code) and adds the barcode's pack
 * quantity — or the quantity given — to what has been counted on its line.
 */
export async function scan(
  context: AuthedContext,
  id: string,
  body: { code: string; qtyMilli?: number | undefined; batchId: string | null },
): Promise<StockCountLineDto> {
  const itemId = await db.transaction(async (tx) => {
    const count = await lockVisible(tx, context, id);
    assertStatus(count, ["open"], "Only an open count can be counted; reopen it first");
    const scanned = await countsRepository.findScanned(tx, body.code);
    if (!scanned) throw notFound("Barcode");
    const variant = requireStockVariant(
      await stockVariants(tx, [scanned.variantId]),
      scanned.variantId,
    );
    const qtyMilli = body.qtyMilli ?? scanned.packQtyMilli;
    assertWholeQty(variant, qtyMilli);
    let item: StockCountItemRow;
    if (body.batchId) {
      item = await lineFor(tx, count, variant, body.batchId, "code");
    } else {
      const candidates = await countsRepository.itemsOfVariants(tx, id, [variant.id]);
      const [only] = candidates;
      if (candidates.length > 1) {
        throw new AppError("VALIDATION_FAILED", `${variant.sku} has several batches here`, [
          { path: "batchId", message: "Choose the batch that was counted" },
        ]);
      }
      item = only ?? (await lineFor(tx, count, variant, null, "code"));
    }
    await countsRepository.recordCount(tx, item.id, "add", qtyMilli, context.actor.id);
    return item.id;
  });
  const row = await countsRepository.itemWithNames(db, itemId);
  if (!row) throw notFound("Stock count line");
  const [dto] = await toLineDtos(context, [row]);
  if (!dto) throw notFound("Stock count line");
  return dto;
}

async function changeStatus(
  context: AuthedContext,
  id: string,
  change: {
    from: readonly StockCountStatus[];
    refusal: string;
    action: "stock_count.reviewed" | "stock_count.reopened" | "stock_count.cancelled";
    values: (now: Date) => Parameters<typeof countsRepository.updateCount>[2] & {
      status: StockCountStatus;
    };
    reason?: string;
  },
): Promise<StockCountDto> {
  await db.transaction(async (tx) => {
    const count = await lockVisible(tx, context, id);
    assertStatus(count, change.from, change.refusal);
    const values = change.values(new Date());
    await countsRepository.updateCount(tx, id, values);
    await audit.record(tx, context, {
      action: change.action,
      entityType: "stock_count",
      entityId: id,
      branchId: count.branchId,
      before: { status: count.status },
      after: { status: values.status, number: count.number },
      reason: change.reason ?? null,
    });
  });
  return reload(context, id);
}

/** Closes counting and hands the sheet to the reviewer. */
export function review(context: AuthedContext, id: string): Promise<StockCountDto> {
  return changeStatus(context, id, {
    from: ["open"],
    refusal: "Only an open count can be sent to review",
    action: "stock_count.reviewed",
    values: (now) => ({ status: "review", reviewedBy: context.actor.id, reviewedAt: now }),
  });
}

/** Sends a count in review back to the counters (a recount). */
export function reopen(context: AuthedContext, id: string): Promise<StockCountDto> {
  return changeStatus(context, id, {
    from: ["review"],
    refusal: "Only a count in review can be reopened",
    action: "stock_count.reopened",
    values: () => ({ status: "open", reviewedBy: null, reviewedAt: null }),
  });
}

export function cancel(context: AuthedContext, id: string, reason: string): Promise<StockCountDto> {
  return changeStatus(context, id, {
    from: ["open", "review"],
    refusal: "Only a count that has not been posted can be cancelled",
    action: "stock_count.cancelled",
    values: (now) => ({
      status: "cancelled",
      cancelledBy: context.actor.id,
      cancelledAt: now,
      cancelReason: reason,
    }),
    reason,
  });
}

/**
 * Posts a reviewed count: one `count` movement per line whose counted quantity differs from the
 * snapshot, for the difference only (docs/07 §7.7). Gains come in at the average cost, losses
 * leave at it. Lines nobody counted are left alone, or counted as zero when asked.
 */
export async function post(
  context: AuthedContext,
  id: string,
  uncounted: UncountedPolicy,
): Promise<StockCountDto> {
  await db.transaction(async (tx) => {
    const count = await lockVisible(tx, context, id);
    assertStatus(count, ["review"], "Review the count before posting it");
    // D-159 (Q-P2e, docs/07 §12a): the person who started a count never posts it.
    await assertNotOwnDocument(tx, context, {
      makers: [count.createdBy],
      rule: BUSINESS_RULES.SELF_APPROVAL,
      message: "Someone else posts the count you started",
      details: { startedBy: count.createdBy },
      entityType: "stock_count",
      entityId: id,
      branchId: count.branchId,
    });
    const businessDate = today();
    await ledger.assertPeriodOpen(tx, businessDate);
    if (uncounted === "zero") await countsRepository.zeroUncounted(tx, id, context.actor.id);
    const items = await countsRepository.allItems(tx, id);
    const changed = items.flatMap((item) => {
      const delta = variance(item);
      return delta === null || delta === 0 ? [] : [{ item, delta }];
    });
    await ledger.lockVariants(
      tx,
      count.branchId,
      changed.map(({ item }) => item.variantId),
    );
    const ref = { refType: "stock_count", refId: id, businessDate };
    const moved: Paisa[] = [];
    for (const { item, delta } of changed) {
      const base = {
        branchId: count.branchId,
        locationId: count.locationId,
        variantId: item.variantId,
        type: "count" as const,
        batchId: item.batchId,
        ref,
      };
      if (delta > 0) {
        const result = await ledger.receive(tx, context, {
          ...base,
          qtyMilli: delta,
          valuePaisa: "at_average",
        });
        moved.push(paisa(result.valuePaisa));
      } else {
        // A count corrects what is on the shelf, expired or not.
        const result = await ledger.issue(tx, context, {
          ...base,
          qtyMilli: -delta,
          allowExpired: true,
        });
        moved.push(paisa(-result.valuePaisa));
      }
    }
    // ACC-02: the count's net difference against shrinkage (found stock reduces it).
    const valueInPaisa = addPaisa(...moved.filter((value) => value > 0));
    const valueOutPaisa = addPaisa(
      ...moved.filter((value) => value < 0).map((value) => paisa(-value)),
    );
    const countLines = stockValueLines({
      valueOutPaisa,
      valueInPaisa,
      counterAccount: "shrinkage",
      memo: "Stock count difference",
    });
    if (countLines.length > 0) {
      await posting.post(tx, context, {
        sourceType: "stock_count",
        sourceId: id,
        businessDate,
        branchId: count.branchId,
        memo: `Stock count ${count.number ?? ""}`.trim(),
        lines: countLines,
      });
    }
    const now = new Date();
    await countsRepository.updateCount(tx, id, {
      status: "posted",
      businessDate,
      uncountedPolicy: uncounted,
      postedBy: context.actor.id,
      postedAt: now,
    });
    await audit.record(tx, context, {
      action: "stock_count.posted",
      entityType: "stock_count",
      entityId: id,
      branchId: count.branchId,
      before: { status: count.status },
      after: {
        status: "posted",
        number: count.number,
        uncounted,
        lines: items.length,
        varianceLines: changed.length,
        varianceValuePaisa: addPaisa(...moved),
      },
    });
  });
  return reload(context, id);
}

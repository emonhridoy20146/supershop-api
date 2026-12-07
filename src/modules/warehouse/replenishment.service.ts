/**
 * Branch replenishment from the warehouse (WMS-04). A branch (or the nightly job) drafts a
 * request from its min/max and sales velocity, sends it, and the warehouse approves what it can
 * spare: the approved lines become a requested transfer from the warehouse, which pick lists and
 * a shipment then carry (D-132). The request follows its transfer: picking → dispatched →
 * received.
 *
 * Need per SKU, with daily = sold over the history window ÷ its days:
 *   reorder point = max(min, daily × lead days); when on hand + incoming is at or below it (or
 *   nothing is on hand), ask for max(max, daily × (lead + cover)) − (on hand + incoming).
 */
import {
  BUSINESS_RULES,
  CONFLICT_REASONS,
  divRoundHalfUp,
  formatQty,
  milliQty,
  type ReplenishmentDto,
  type approveReplenishmentBodySchema,
  type createReplenishmentBodySchema,
  type replenishmentListQuerySchema,
  type updateReplenishmentBodySchema,
} from "@supershop/shared";
import type { z } from "zod";
import { db, type DbOrTx, type Tx } from "../../db/client";
import { AppError, conflictError, forbidden, notFound, ruleError } from "../../lib/errors";
import { newId } from "../../lib/ids";
import type { AuthedContext, RequestContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import { idTaken, invalidState, today } from "../inventory/doc-support";
import {
  assertBranchInScope,
  branchRefs,
  isBranchVisible,
  lineVariants,
  requireLineVariant,
} from "../inventory/scope";
import * as transfers from "../inventory/transfers.service";
import { issueNumber } from "../org/number-series.service";
import { forecastDaily } from "../forecasting/forecasting.service";
import { getSetting } from "../org/settings.service";
import * as repository from "./replenishment.repository";
import type { ReplenishmentItemRow, ReplenishmentRow } from "./replenishment.repository";
import * as warehouseRepository from "./warehouse.repository";

type ListQuery = z.output<typeof replenishmentListQuerySchema>;

const isVisible = (context: AuthedContext, row: ReplenishmentRow) =>
  isBranchVisible(context, row.fromBranchId) || isBranchVisible(context, row.toBranchId);

function invalid(path: string, message: string): AppError {
  return new AppError("VALIDATION_FAILED", "Check the highlighted fields", [{ path, message }]);
}

async function toDtos(
  database: DbOrTx,
  rows: readonly ReplenishmentRow[],
): Promise<ReplenishmentDto[]> {
  const items = await repository.itemsOf(
    database,
    rows.map((row) => row.id),
  );
  const [branchMap, variantMap, transferMap, people] = await Promise.all([
    branchRefs(
      database,
      rows.flatMap((row) => [row.fromBranchId, row.toBranchId]),
    ),
    lineVariants(
      database,
      items.map((item) => item.variantId),
    ),
    repository.transferRefs(
      database,
      rows.map((row) => row.transferId),
    ),
    warehouseRepository.userRefs(
      database,
      rows.flatMap((row) => [row.requestedBy, row.approvedBy]),
    ),
  ]);
  const out: ReplenishmentDto[] = [];
  for (const row of rows) {
    const fromBranch = branchMap.get(row.fromBranchId);
    const toBranch = branchMap.get(row.toBranchId);
    if (!fromBranch || !toBranch) throw notFound("Branch");
    const own = items.filter((item) => item.requestId === row.id);
    const variantIds = own.map((item) => item.variantId);
    const [available, branchStock] = await Promise.all([
      repository.warehouseAvailable(database, row.fromBranchId, variantIds),
      repository.onHand(database, row.toBranchId, variantIds),
    ]);
    out.push({
      id: row.id,
      number: row.number,
      fromBranch,
      toBranch,
      status: row.status,
      source: row.source,
      note: row.note,
      transfer: row.transferId ? (transferMap.get(row.transferId) ?? null) : null,
      lines: own.map((item) => ({
        id: item.id,
        variant: requireLineVariant(variantMap, item.variantId),
        requestedMilli: item.requestedMilli,
        approvedMilli: item.approvedMilli,
        reason: item.reason,
        warehouseAvailableMilli: available.get(item.variantId) ?? 0,
        branchOnHandMilli: branchStock.get(item.variantId) ?? 0,
      })),
      requestedAt: row.requestedAt?.toISOString() ?? null,
      requestedBy: row.requestedBy ? (people.get(row.requestedBy) ?? null) : null,
      approvedAt: row.approvedAt?.toISOString() ?? null,
      approvedBy: row.approvedBy ? (people.get(row.approvedBy) ?? null) : null,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    });
  }
  return out;
}

async function reload(context: AuthedContext, id: string): Promise<ReplenishmentDto> {
  const row = await repository.findRequest(db, id);
  if (!row || !isVisible(context, row)) throw notFound("Replenishment request");
  const [dto] = await toDtos(db, [row]);
  if (!dto) throw notFound("Replenishment request");
  return dto;
}

async function lockVisible(tx: Tx, context: AuthedContext, id: string) {
  const row = await repository.lockRequest(tx, id);
  if (!row || !isVisible(context, row)) throw notFound("Replenishment request");
  return row;
}

export async function list(
  context: AuthedContext,
  query: ListQuery,
): Promise<{ rows: ReplenishmentDto[]; total: number }> {
  const branchId = query.branchId ?? context.branchId ?? undefined;
  if (branchId) assertBranchInScope(context, branchId);
  if (query.direction !== "all" && !branchId) {
    throw invalid("query.branchId", "Choose a branch to list incoming or outgoing requests");
  }
  const { page, pageSize, sort, ...filters } = query;
  const result = await repository.listRequests(
    db,
    { ...filters, branchId, scope: context.actor.branchIds },
    { page, pageSize, sort },
  );
  return { rows: await toDtos(db, result.rows), total: result.total };
}

export function get(context: AuthedContext, id: string): Promise<ReplenishmentDto> {
  return reload(context, id);
}

/** Both branches active, the sender a warehouse, and not the same branch. */
async function requirePair(database: DbOrTx, fromBranchId: string, toBranchId: string) {
  if (fromBranchId === toBranchId) {
    throw invalid("fromBranchId", "A branch cannot replenish itself");
  }
  const [from, to] = await Promise.all([
    repository.branchInfo(database, fromBranchId),
    repository.branchInfo(database, toBranchId),
  ]);
  if (!from || !to) throw notFound("Branch");
  for (const branch of [from, to]) {
    if (!branch.isActive) {
      throw ruleError(BUSINESS_RULES.BRANCH_INACTIVE, `Branch ${branch.code} is deactivated`, {
        branchId: branch.id,
      });
    }
  }
  if (from.type !== "warehouse") {
    throw ruleError(BUSINESS_RULES.NOT_A_WAREHOUSE, `${from.code} is not a warehouse`, {
      branchId: from.id,
    });
  }
  return { from, to };
}

interface Suggested {
  variantId: string;
  requestedMilli: number;
  reason: string;
}

/** The lines a branch needs from the warehouse today (see the header). */
export async function suggest(
  database: DbOrTx,
  toBranchId: string,
  fromBranchId: string,
): Promise<Suggested[]> {
  const [historyDays, lead, cover] = await Promise.all([
    getSetting("purchasing.reorderVelocityDays", toBranchId, database),
    getSetting("inventory.replenishLeadDays", toBranchId, database),
    getSetting("inventory.replenishCoverDays", toBranchId, database),
  ]);
  const rows = await repository.needs(database, { toBranchId, fromBranchId, historyDays });
  // BIZ-03 (D-175): the branch's demand forecast over lead + cover replaces the plain average.
  const forecast = await forecastDaily(database, toBranchId);
  const out: Suggested[] = [];
  for (const row of rows) {
    const forecastRate = forecast?.(row.variantId, lead + cover) ?? null;
    const daily =
      forecastRate === null
        ? divRoundHalfUp(BigInt(row.sold), BigInt(historyDays))
        : BigInt(forecastRate);
    const onHand = BigInt(row.onHand);
    const available = onHand + BigInt(row.incoming);
    const min = row.minQty === null ? null : BigInt(row.minQty);
    const max = row.maxQty === null ? null : BigInt(row.maxQty);
    if (daily === 0n && min === null) continue;
    const pointByRate = daily * BigInt(lead);
    const reorderPoint = min !== null && min > pointByRate ? min : pointByRate;
    if (available > reorderPoint && onHand > 0n) continue;
    const coverTarget = daily * BigInt(lead + cover);
    const target = max !== null && max > coverTarget ? max : coverTarget;
    const qty = target - available;
    if (qty <= 0n) continue;
    const shown = (value: bigint) => formatQty(milliQty(Number(value)));
    const reason =
      onHand <= 0n
        ? `Out of stock; selling ${shown(daily)} a day`
        : min !== null && available <= min
          ? `Below minimum: ${shown(available)} on hand and coming, minimum ${shown(min)}`
          : `${shown(available)} on hand and coming covers under ${lead} day(s) at ${shown(daily)} a day`;
    out.push({ variantId: row.variantId, requestedMilli: Number(qty), reason });
  }
  return out;
}

async function insertDraft(
  tx: Tx,
  context: RequestContext,
  input: {
    id: string;
    fromBranchId: string;
    toBranchId: string;
    source: "auto" | "manual";
    note: string | null;
    lines: readonly { variantId: string; requestedMilli: number; reason?: string | null }[];
  },
): Promise<string> {
  const number = await issueNumber(tx, {
    branchId: input.toBranchId,
    docType: "replenishment",
    businessDate: today(),
  });
  const now = new Date();
  await repository.insertRequest(
    tx,
    {
      id: input.id,
      number,
      fromBranchId: input.fromBranchId,
      toBranchId: input.toBranchId,
      status: "draft",
      source: input.source,
      note: input.note,
      createdAt: now,
      updatedAt: now,
    },
    input.lines.map((line) => ({
      id: newId(),
      requestId: input.id,
      variantId: line.variantId,
      requestedMilli: line.requestedMilli,
      reason: line.reason ?? null,
    })),
  );
  await audit.record(tx, context, {
    action: "replenishment.created",
    entityType: "replenishment",
    entityId: input.id,
    branchId: input.toBranchId,
    after: {
      number,
      source: input.source,
      fromBranchId: input.fromBranchId,
      lines: input.lines.length,
    },
  });
  return number;
}

async function existing(context: AuthedContext, id: string) {
  const row = await repository.findRequest(db, id);
  if (!row) return null;
  if (!isVisible(context, row)) throw idTaken();
  return reload(context, id);
}

async function assertKnownVariants(variantIds: readonly string[]) {
  const known = await lineVariants(db, variantIds);
  const index = variantIds.findIndex((id) => !known.has(id));
  if (index >= 0) throw invalid(`lines.${index}.variantId`, "No such product");
}

/** A request typed by the branch (manual). Idempotent on `id`. */
export async function create(
  context: AuthedContext,
  body: z.output<typeof createReplenishmentBodySchema>,
): Promise<{ request: ReplenishmentDto; created: boolean }> {
  const found = await existing(context, body.id);
  if (found) return { request: found, created: false };
  const toBranchId = body.toBranchId ?? context.branchId;
  if (!toBranchId) throw invalid("toBranchId", "Choose the branch that needs the stock");
  assertBranchInScope(context, toBranchId);
  await requirePair(db, body.fromBranchId, toBranchId);
  await assertKnownVariants(body.lines.map((line) => line.variantId));
  await db.transaction((tx) =>
    insertDraft(tx, context, {
      id: body.id,
      fromBranchId: body.fromBranchId,
      toBranchId,
      source: "manual",
      note: body.note,
      lines: body.lines,
    }),
  );
  return { request: await reload(context, body.id), created: true };
}

async function sourceWarehouse(toBranchId: string, named: string | undefined) {
  if (named) return named;
  const setting = await getSetting("inventory.replenishFromWarehouseId", toBranchId);
  if (setting === "") {
    throw invalid(
      "fromBranchId",
      'Choose the warehouse, or set the branch\'s "Replenished from warehouse" setting',
    );
  }
  return setting;
}

/** Drafts a request from the branch's levels and sales (WMS-04). Idempotent on `id`. */
export async function generate(
  context: AuthedContext,
  body: { id: string; toBranchId?: string | undefined; fromBranchId?: string | undefined },
): Promise<{ request: ReplenishmentDto; created: boolean }> {
  const found = await existing(context, body.id);
  if (found) return { request: found, created: false };
  const toBranchId = body.toBranchId ?? context.branchId;
  if (!toBranchId) throw invalid("toBranchId", "Choose the branch that needs the stock");
  assertBranchInScope(context, toBranchId);
  const fromBranchId = await sourceWarehouse(toBranchId, body.fromBranchId);
  await requirePair(db, fromBranchId, toBranchId);
  const lines = await suggest(db, toBranchId, fromBranchId);
  if (lines.length === 0) {
    throw ruleError(
      BUSINESS_RULES.NOTHING_TO_REPLENISH,
      "The branch has enough of everything the warehouse holds",
    );
  }
  await db.transaction((tx) =>
    insertDraft(tx, context, {
      id: body.id,
      fromBranchId,
      toBranchId,
      source: "auto",
      note: null,
      lines,
    }),
  );
  return { request: await reload(context, body.id), created: true };
}

/**
 * Nightly (job `replenishment-auto`): a draft for every active store that names its warehouse
 * and has none waiting, for the branch manager to check and send.
 */
export async function generateAll(context: RequestContext): Promise<{ drafted: number }> {
  let drafted = 0;
  for (const toBranchId of await repository.activeStoreIds(db)) {
    const fromBranchId = await getSetting("inventory.replenishFromWarehouseId", toBranchId);
    if (fromBranchId === "") continue;
    const from = await repository.branchInfo(db, fromBranchId);
    if (!from || !from.isActive || from.type !== "warehouse") continue;
    if (await repository.openAutoRequest(db, fromBranchId, toBranchId)) continue;
    const lines = await suggest(db, toBranchId, fromBranchId);
    if (lines.length === 0) continue;
    await db.transaction((tx) =>
      insertDraft(tx, context, {
        id: newId(),
        fromBranchId,
        toBranchId,
        source: "auto",
        note: "Drafted overnight from the branch's levels and sales",
        lines,
      }),
    );
    drafted += 1;
  }
  return { drafted };
}

function assertRequester(context: AuthedContext, row: ReplenishmentRow) {
  if (!isBranchVisible(context, row.toBranchId)) {
    throw forbidden("Only the requesting branch can do this");
  }
}

function assertWarehouse(context: AuthedContext, row: ReplenishmentRow) {
  if (!isBranchVisible(context, row.fromBranchId)) {
    throw forbidden("Only the warehouse can do this");
  }
}

export async function update(
  context: AuthedContext,
  id: string,
  body: z.output<typeof updateReplenishmentBodySchema>,
): Promise<ReplenishmentDto> {
  if (body.lines) await assertKnownVariants(body.lines.map((line) => line.variantId));
  await db.transaction(async (tx) => {
    const row = await lockVisible(tx, context, id);
    assertRequester(context, row);
    if (row.status !== "draft") throw invalidState("Only a draft can be changed", row.status);
    if (body.ifUnmodifiedSince && row.updatedAt.getTime() > Date.parse(body.ifUnmodifiedSince)) {
      throw conflictError(
        CONFLICT_REASONS.STALE,
        "Someone else changed this request. Reload and try again.",
      );
    }
    if (body.lines) {
      const before = new Map(
        (await repository.itemsOf(tx, [id])).map((item) => [item.variantId, item.reason]),
      );
      await repository.replaceItems(
        tx,
        id,
        body.lines.map((line) => ({
          id: newId(),
          requestId: id,
          variantId: line.variantId,
          requestedMilli: line.requestedMilli,
          reason: before.get(line.variantId) ?? null,
        })),
      );
    }
    await repository.updateRequest(tx, id, body.note !== undefined ? { note: body.note } : {});
    await audit.record(tx, context, {
      action: "replenishment.updated",
      entityType: "replenishment",
      entityId: id,
      branchId: row.toBranchId,
      after: { note: body.note, lines: body.lines?.length },
    });
  });
  return reload(context, id);
}

/** Sends a draft to the warehouse. */
export async function submit(context: AuthedContext, id: string): Promise<ReplenishmentDto> {
  await db.transaction(async (tx) => {
    const row = await lockVisible(tx, context, id);
    assertRequester(context, row);
    if (row.status === "requested") return;
    if (row.status !== "draft") throw invalidState("Only a draft can be sent", row.status);
    await requirePair(tx, row.fromBranchId, row.toBranchId);
    await repository.updateRequest(tx, id, {
      status: "requested",
      requestedAt: new Date(),
      requestedBy: context.actor.id,
    });
    await audit.record(tx, context, {
      action: "replenishment.requested",
      entityType: "replenishment",
      entityId: id,
      branchId: row.toBranchId,
      before: { status: row.status },
      after: { status: "requested", number: row.number },
    });
  });
  return reload(context, id);
}

/**
 * The warehouse approves what it can spare (never more than asked, nor more than it has free)
 * and the approved lines become a requested transfer to the branch.
 */
export async function approve(
  context: AuthedContext,
  id: string,
  body: z.output<typeof approveReplenishmentBodySchema>,
): Promise<ReplenishmentDto> {
  await db.transaction(async (tx) => {
    const row = await lockVisible(tx, context, id);
    assertWarehouse(context, row);
    if (row.status !== "requested") {
      throw invalidState("Only a sent request can be approved", row.status);
    }
    const items = await repository.itemsOf(tx, [id]);
    const byId = new Map(items.map((item) => [item.id, item]));
    for (const [index, line] of body.lines.entries()) {
      const item = byId.get(line.itemId);
      if (!item) throw invalid(`lines.${index}.itemId`, "This line is not on the request");
      if (line.approvedMilli > item.requestedMilli) {
        throw invalid(`lines.${index}.approvedMilli`, "More than was asked for");
      }
    }
    const given = new Map(body.lines.map((line) => [line.itemId, line.approvedMilli]));
    const missing = items.filter((item) => !given.has(item.id));
    if (missing.length > 0) throw invalid("lines", "Every line needs an approved quantity");
    const approved = items.filter((item) => (given.get(item.id) ?? 0) > 0);
    if (approved.length === 0) throw invalid("lines", "Nothing is approved; reject it instead");
    const available = await repository.warehouseAvailable(
      tx,
      row.fromBranchId,
      approved.map((item) => item.variantId),
    );
    const variants = await lineVariants(
      tx,
      approved.map((item) => item.variantId),
    );
    for (const item of approved) {
      const qty = given.get(item.id) ?? 0;
      const free = available.get(item.variantId) ?? 0;
      if (qty > free) {
        throw ruleError(
          BUSINESS_RULES.WAREHOUSE_STOCK_SHORT,
          `Only ${formatQty(milliQty(free))} of ${requireLineVariant(variants, item.variantId).sku} is free to send`,
          { itemId: item.id, availableMilli: free },
        );
      }
    }
    for (const item of items) await repository.setApproved(tx, item.id, given.get(item.id) ?? 0);
    const transferId = newId();
    const transfer = await transfers.createIn(tx, context, {
      id: transferId,
      fromBranchId: row.fromBranchId,
      toBranchId: row.toBranchId,
      notes: `Replenishment ${row.number ?? ""}${body.note ? ` — ${body.note}` : ""}`.trim(),
      lines: approved.map((item: ReplenishmentItemRow) => ({
        variantId: item.variantId,
        qtyMilli: given.get(item.id) ?? 0,
      })),
    });
    await repository.updateRequest(tx, id, {
      status: "approved",
      transferId,
      approvedAt: new Date(),
      approvedBy: context.actor.id,
    });
    await audit.record(tx, context, {
      action: "replenishment.approved",
      entityType: "replenishment",
      entityId: id,
      branchId: row.fromBranchId,
      before: { status: row.status },
      after: {
        status: "approved",
        transferNumber: transfer.number,
        approvedLines: approved.length,
        declinedLines: items.length - approved.length,
      },
      reason: body.note,
    });
  });
  return reload(context, id);
}

export async function reject(
  context: AuthedContext,
  id: string,
  reason: string,
): Promise<ReplenishmentDto> {
  await db.transaction(async (tx) => {
    const row = await lockVisible(tx, context, id);
    assertWarehouse(context, row);
    if (row.status !== "requested") {
      throw invalidState("Only a sent request can be rejected", row.status);
    }
    await repository.updateRequest(tx, id, { status: "rejected" });
    await audit.record(tx, context, {
      action: "replenishment.rejected",
      entityType: "replenishment",
      entityId: id,
      branchId: row.fromBranchId,
      before: { status: row.status },
      after: { status: "rejected" },
      reason,
    });
  });
  return reload(context, id);
}

/** The requesting branch withdraws a draft or a request the warehouse has not approved. */
export async function cancel(
  context: AuthedContext,
  id: string,
  reason: string,
): Promise<ReplenishmentDto> {
  await db.transaction(async (tx) => {
    const row = await lockVisible(tx, context, id);
    assertRequester(context, row);
    if (row.status !== "draft" && row.status !== "requested") {
      throw invalidState(
        "Only a draft or a request not yet approved can be cancelled; cancel its transfer instead",
        row.status,
      );
    }
    await repository.updateRequest(tx, id, { status: "cancelled" });
    await audit.record(tx, context, {
      action: "replenishment.cancelled",
      entityType: "replenishment",
      entityId: id,
      branchId: row.toBranchId,
      before: { status: row.status },
      after: { status: "cancelled" },
      reason,
    });
  });
  return reload(context, id);
}

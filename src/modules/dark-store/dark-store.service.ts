/**
 * ONL-27 (D-209): dark-store mode. Slotting keeps each product in one pick bin and suggests the
 * bins nearest the start of the walk for the fastest online movers; the pick path walks one or
 * several orders bin by bin (each order into its own tote); the board times every open order
 * against the branch's SLA per stage, and a job records each stage that runs late once and
 * alerts the branch's managers. Packed orders wait in a handover bay for their rider's trip.
 */
import {
  BUSINESS_RULES,
  CONFLICT_REASONS,
  DARK_STORE_STAGES,
  DARK_STORE_STAGE_LABELS,
  businessDateOf,
  businessDateStart,
  type BinRefDto,
  type DarkStoreBoardDto,
  type DarkStoreBoardOrderDto,
  type DarkStoreSla,
  type DarkStoreSlotDto,
  type DarkStoreStage,
  type PickPathDto,
  type SlottingSuggestionDto,
  type darkStoreSlotListQuerySchema,
  type setDarkStoreSlotsBodySchema,
} from "@supershop/shared";
import { asc, desc } from "drizzle-orm";
import type { z } from "zod";
import { db } from "../../db/client";
import { bins, variants } from "../../db/schema";
import { AppError, conflictError, notFound, ruleError } from "../../lib/errors";
import { newId } from "../../lib/ids";
import { pageWindow } from "../../lib/pagination";
import type { AuthedContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import { assertBranchInScope, isBranchVisible } from "../inventory/scope";
import { notify } from "../notifications/notify";
import * as ordersRepository from "../orders/orders.repository";
import type { OrderRow } from "../orders/orders.repository";
import { getSetting } from "../org/settings.service";
import * as repository from "./dark-store.repository";
import type { BinRow } from "./dark-store.repository";

const MS_PER_MINUTE = 60_000;
const MS_PER_SECOND = 1_000;
const MS_PER_DAY = 86_400_000;
const TOTE_LETTERS = "ABCDEFGHIJKL";
/** Digits a bin's walking order is padded to, so bins sort as text. */
const SORT_KEY_WIDTH = 10;

const binRef = (bin: Pick<BinRow, "id" | "code" | "zone">): BinRefDto => ({
  id: bin.id,
  code: bin.code,
  zone: bin.zone,
});

// Slots ------------------------------------------------------------------------------------------

export async function listSlots(
  context: AuthedContext,
  query: z.output<typeof darkStoreSlotListQuerySchema>,
): Promise<{ rows: DarkStoreSlotDto[]; total: number }> {
  assertBranchInScope(context, query.branchId);
  const by = query.sort.direction === "asc" ? asc : desc;
  const order =
    query.sort.field === "sku" ? [by(variants.sku)] : [by(bins.sortOrder), by(bins.code)];
  const rows = await repository.listSlots(db, query.branchId, order, pageWindow(query));
  const sold = await soldMap(query.branchId);
  return {
    rows: rows.map((row) => ({
      variant: { id: row.slot.variantId, sku: row.sku, name: row.name },
      bin: { ...binRef(row.bin), sortOrder: row.bin.sortOrder },
      soldMilli: sold.get(row.slot.variantId) ?? 0,
      updatedAt: row.slot.updatedAt.toISOString(),
    })),
    total: await repository.countSlots(db, query.branchId),
  };
}

async function soldMap(branchId: string): Promise<Map<string, number>> {
  const days = await getSetting("online.slottingVelocityDays", branchId);
  const sold = await repository.soldOnline(db, branchId, new Date(Date.now() - days * MS_PER_DAY));
  return new Map(sold.map((row) => [row.variantId, row.soldMilli]));
}

function slotProblem(bin: BinRow | undefined, branchId: string): string | null {
  if (!bin || bin.branchId !== branchId) return "This bin is not in the branch";
  if (!bin.isActive || !bin.isPickable) return "Pick from an active, pickable bin";
  return null;
}

/** Puts products in their pick bins (or takes them out); all or nothing. */
export async function setSlots(
  context: AuthedContext,
  body: z.output<typeof setDarkStoreSlotsBodySchema>,
): Promise<{ changed: number }> {
  assertBranchInScope(context, body.branchId);
  await db.transaction(async (tx) => {
    const binIds = body.slots.flatMap((slot) => (slot.binId ? [slot.binId] : []));
    const found = new Map((await repository.findBins(tx, binIds)).map((bin) => [bin.id, bin]));
    const known = new Set(
      (
        await repository.variantRefs(
          tx,
          body.slots.map((slot) => slot.variantId),
        )
      ).map((variant) => variant.id),
    );
    const errors = body.slots.flatMap((slot, index) => {
      if (!known.has(slot.variantId)) {
        return [{ path: `slots.${index}.variantId`, message: "No such product" }];
      }
      const problem = slot.binId ? slotProblem(found.get(slot.binId), body.branchId) : null;
      return problem ? [{ path: `slots.${index}.binId`, message: problem }] : [];
    });
    if (errors.length > 0) {
      throw ruleError(BUSINESS_RULES.DARK_STORE_SLOT_INVALID, "Check the highlighted slots", {
        errors,
      });
    }
    await body.slots.reduce<Promise<void>>(async (prev, slot) => {
      await prev;
      if (slot.binId) {
        await repository.upsertSlot(tx, {
          id: newId(),
          branchId: body.branchId,
          variantId: slot.variantId,
          binId: slot.binId,
          updatedBy: context.actor.id,
        });
      } else {
        await repository.deleteSlot(tx, body.branchId, slot.variantId);
      }
    }, Promise.resolve());
    await audit.record(tx, context, {
      action: "dark_store.slots_set",
      entityType: "branch",
      entityId: body.branchId,
      branchId: body.branchId,
      after: { slots: body.slots },
    });
  });
  return { changed: body.slots.length };
}

/** The fastest online movers into the first bins of the walk, one product per bin. */
export async function slotting(
  context: AuthedContext,
  branchId: string,
): Promise<SlottingSuggestionDto> {
  assertBranchInScope(context, branchId);
  const velocityDays = await getSetting("online.slottingVelocityDays", branchId);
  const sold = await repository.soldOnline(
    db,
    branchId,
    new Date(Date.now() - velocityDays * MS_PER_DAY),
  );
  const walk = await repository.pickBinsOf(db, branchId);
  const placed = sold.slice(0, walk.length);
  const variantIds = placed.map((row) => row.variantId);
  const refs = new Map(
    (await repository.variantRefs(db, variantIds)).map((variant) => [variant.id, variant]),
  );
  const current = new Map(
    (await repository.slotsOf(db, branchId, variantIds)).map((row) => [
      row.slot.variantId,
      row.bin,
    ]),
  );
  const lines = placed.flatMap((row, index) => {
    const variant = refs.get(row.variantId);
    const suggested = walk[index];
    if (!variant || !suggested) return [];
    const now = current.get(row.variantId) ?? null;
    return [
      {
        rank: index + 1,
        variant,
        soldMilli: row.soldMilli,
        currentBin: now ? binRef(now) : null,
        suggestedBin: binRef(suggested),
        moves: now?.id !== suggested.id,
      },
    ];
  });
  return { velocityDays, lines, unplaced: Math.max(0, sold.length - walk.length) };
}

// Pick path --------------------------------------------------------------------------------------

const PATH_STATUSES: ReadonlySet<string> = new Set(["placed", "confirmed", "picking", "packed"]);

/** One or several orders of a branch, walked bin by bin; products without a bin come last. */
export async function pickPath(
  context: AuthedContext,
  orderIds: readonly string[],
): Promise<PickPathDto> {
  const found = await orderIds.reduce<Promise<OrderRow[]>>(async (prev, id) => {
    const done = await prev;
    const order = await ordersRepository.findOrder(db, id);
    if (!order || !isBranchVisible(context, order.branchId)) throw notFound("Online order");
    return [...done, order];
  }, Promise.resolve([]));
  const [first] = found;
  if (!first) throw notFound("Online order");
  if (found.some((order) => order.branchId !== first.branchId)) {
    throw new AppError("VALIDATION_FAILED", "Pick orders of one branch together", [
      { path: "orderIds", message: "Orders of different branches" },
    ]);
  }
  const closed = found.filter((order) => !PATH_STATUSES.has(order.status));
  if (closed.length > 0) {
    throw conflictError(CONFLICT_REASONS.INVALID_STATE, "These orders are past picking", {
      orders: closed.map((order) => order.number),
    });
  }
  const tote = new Map(found.map((order, index) => [order.id, TOTE_LETTERS[index] ?? "?"]));
  const lines = await repository.pickLines(db, orderIds);
  const variantIds = [...new Set(lines.map((line) => line.item.variantId))];
  const slotted = new Map(
    (await repository.slotsOf(db, first.branchId, variantIds)).map((row) => [
      row.slot.variantId,
      row.bin,
    ]),
  );
  const stocked = (await repository.stockedBins(db, first.branchId, variantIds)).reduce(
    (byVariant, row) =>
      byVariant.has(row.variantId) ? byVariant : byVariant.set(row.variantId, row.bin),
    new Map<string, BinRow>(),
  );
  const binOf = (variantId: string) => slotted.get(variantId) ?? stocked.get(variantId) ?? null;
  const walkKey = (bin: BinRow | null) =>
    bin ? `0${String(bin.sortOrder).padStart(SORT_KEY_WIDTH, "0")}${bin.code}` : "1";
  const grouped = lines.reduce((byBin, line) => {
    const bin = binOf(line.item.variantId);
    const key = walkKey(bin);
    const entry = byBin.get(key) ?? { bin, lines: [] };
    entry.lines.push({
      orderId: line.item.orderId,
      orderNumber: line.orderNumber,
      tote: tote.get(line.item.orderId) ?? "?",
      itemId: line.item.id,
      variant: { id: line.item.variantId, sku: line.sku, name: line.name },
      qtyMilli: line.item.qtyMilli,
      pickedMilli: line.item.pickedMilli,
    });
    return byBin.set(key, entry);
  }, new Map<string, { bin: BinRow | null; lines: PickPathDto["stops"][number]["lines"][number][] }>());
  const stops = [...grouped.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([, entry], index) => ({
      sequence: index + 1,
      bin: entry.bin ? binRef(entry.bin) : null,
      lines: entry.lines,
    }));
  return {
    orders: found.map((order) => ({
      id: order.id,
      number: order.number,
      tote: tote.get(order.id) ?? "?",
    })),
    stops,
  };
}

// Handover bay -----------------------------------------------------------------------------------

/** A packed order is put in a bay to wait for its rider (or the bay is cleared). */
export async function setBay(
  context: AuthedContext,
  orderId: string,
  bay: string | null,
): Promise<{ id: string; bay: string | null }> {
  await db.transaction(async (tx) => {
    const order = await ordersRepository.lockOrder(tx, orderId);
    if (!order || !isBranchVisible(context, order.branchId)) throw notFound("Online order");
    if (order.status !== "packed") {
      throw conflictError(CONFLICT_REASONS.INVALID_STATE, "Only a packed order waits in a bay", {
        status: order.status,
      });
    }
    await ordersRepository.updateOrder(tx, orderId, { handoverBay: bay });
    await audit.record(tx, context, {
      action: "order.bay_set",
      entityType: "order",
      entityId: orderId,
      branchId: order.branchId,
      before: { bay: order.handoverBay },
      after: { bay, number: order.number },
    });
  });
  return { id: orderId, bay };
}

// SLA timers -------------------------------------------------------------------------------------

interface Timer {
  readonly stage: DarkStoreStage;
  readonly startedAt: Date;
  readonly dueAt: Date;
}

const STAGE_MINUTES: Readonly<Record<DarkStoreStage, keyof DarkStoreSla>> = {
  accept: "acceptMinutes",
  pick: "pickMinutes",
  handover: "handoverMinutes",
};

function stageOf(order: OrderRow): DarkStoreStage | null {
  if (order.status === "placed" || order.status === "confirmed") return "accept";
  if (order.status === "picking") return "pick";
  // A pickup order then waits for its customer, not for a rider.
  return order.status === "packed" && order.fulfilment === "delivery" ? "handover" : null;
}

function startOf(
  stage: DarkStoreStage,
  order: OrderRow,
  sla: DarkStoreSla,
  pickingAt: Date | undefined,
): Date {
  const accept = () => {
    const lead =
      order.speed !== "express" && order.etaAt
        ? order.etaAt.getTime() - sla.scheduledLeadMinutes * MS_PER_MINUTE
        : 0;
    return new Date(Math.max(order.placedAt.getTime(), lead));
  };
  const starts: Readonly<Record<DarkStoreStage, () => Date>> = {
    accept,
    pick: () => pickingAt ?? order.updatedAt,
    handover: () => order.packedAt ?? order.updatedAt,
  };
  return starts[stage]();
}

function timerOf(order: OrderRow, sla: DarkStoreSla, pickingAt: Date | undefined): Timer | null {
  const stage = stageOf(order);
  if (!stage) return null;
  const startedAt = startOf(stage, order, sla, pickingAt);
  return {
    stage,
    startedAt,
    dueAt: new Date(startedAt.getTime() + sla[STAGE_MINUTES[stage]] * MS_PER_MINUTE),
  };
}

async function timersOf(branchId: string, sla: DarkStoreSla) {
  const rows = await repository.openOrders(db, branchId);
  const picking = await repository.pickingSince(
    db,
    rows.filter((row) => row.order.status === "picking").map((row) => row.order.id),
  );
  return rows.flatMap((row) => {
    const timer = timerOf(row.order, sla, picking.get(row.order.id));
    return timer ? [{ ...row, timer }] : [];
  });
}

export async function board(
  context: AuthedContext,
  branchId: string,
  now = new Date(),
): Promise<DarkStoreBoardDto> {
  assertBranchInScope(context, branchId);
  const [branch] = await repository.branchRef(db, branchId);
  if (!branch) throw notFound("Branch");
  const sla = await getSetting("online.darkStoreSla", branchId);
  const timed = await timersOf(branchId, sla);
  const orders = timed
    .map(({ order, assigneeName, tripNumber, timer }): DarkStoreBoardOrderDto => {
      const secondsLeft = Math.floor((timer.dueAt.getTime() - now.getTime()) / MS_PER_SECOND);
      return {
        id: order.id,
        number: order.number,
        status: order.status,
        speed: order.speed,
        fulfilment: order.fulfilment,
        placedAt: order.placedAt.toISOString(),
        stage: timer.stage,
        stageStartedAt: timer.startedAt.toISOString(),
        dueAt: timer.dueAt.toISOString(),
        secondsLeft,
        late: secondsLeft < 0,
        bay: order.handoverBay,
        assignedTo:
          order.assignedTo && assigneeName ? { id: order.assignedTo, name: assigneeName } : null,
        trip: order.tripId && tripNumber ? { id: order.tripId, number: tripNumber } : null,
      };
    })
    .sort((a, b) => a.dueAt.localeCompare(b.dueAt));
  const finished = await repository.finishedSince(
    db,
    branchId,
    businessDateStart(businessDateOf(now)),
  );
  const today = Object.fromEntries(
    DARK_STORE_STAGES.map((stage) => {
      const row = finished.find((candidate) => candidate.stage === stage);
      return [stage, { onTime: (row?.finished ?? 0) - (row?.late ?? 0), late: row?.late ?? 0 }];
    }),
  ) as DarkStoreBoardDto["today"];
  return {
    branch,
    darkStore: await getSetting("online.darkStore", branchId),
    sla,
    generatedAt: now.toISOString(),
    orders,
    today,
  };
}

/**
 * JOB (every minute): in dark-store branches, each stage that ran past its SLA is recorded once
 * and the branch's managers are alerted.
 */
export async function checkSla(now = new Date()): Promise<{ late: number }> {
  const branches = await repository.activeBranchIds(db);
  const counts = await branches.reduce<Promise<number>>(async (prev, branch) => {
    const total = await prev;
    if (!(await getSetting("online.darkStore", branch.id))) return total;
    const sla = await getSetting("online.darkStoreSla", branch.id);
    const late = (await timersOf(branch.id, sla)).filter(
      (row) => row.timer.dueAt.getTime() < now.getTime(),
    );
    const created = await late.reduce<Promise<number>>(async (count, row) => {
      const so = await count;
      const fresh = await db.transaction((tx) =>
        repository.insertBreach(tx, {
          id: newId(),
          orderId: row.order.id,
          branchId: branch.id,
          stage: row.timer.stage,
          dueAt: row.timer.dueAt,
          detectedAt: now,
        }),
      );
      if (!fresh) return so;
      await notify(db, {
        audience: { roleKey: "manager" },
        branchId: branch.id,
        type: "order.sla_late",
        title: `Order ${row.order.number} is late: ${DARK_STORE_STAGE_LABELS[row.timer.stage].toLowerCase()}`,
        link: `/online-orders/${row.order.id}`,
        data: {
          orderId: row.order.id,
          stage: row.timer.stage,
          dueAt: row.timer.dueAt.toISOString(),
        },
        key: `order.sla_late:${row.order.id}:${row.timer.stage}`,
      });
      return so + 1;
    }, Promise.resolve(0));
    return total + created;
  }, Promise.resolve(0));
  return { late: counts };
}

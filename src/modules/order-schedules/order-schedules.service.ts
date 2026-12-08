/**
 * Scheduled and recurring orders (ONL-17, task 7.10, D-172). A customer keeps a basket that the
 * shop places for them on set days — once, weekly, fortnightly or monthly. Each run places an
 * ordinary online order (source `schedule`) at that day's prices, offers and stock, priced by the
 * same checkout engine as the storefront: products no longer sold or out of stock are left out
 * (and named in the SMS); when nothing can be placed the run fails and the schedule moves on.
 */
import { isEnabled } from "../platform/feature-flags.service";
import {
  addBusinessDays,
  addMonths,
  BUSINESS_RULES,
  businessDateOf,
  CONFLICT_REASONS,
  formatBDT,
  maskPhone,
  paisa,
  type CheckoutProblem,
  type OrderScheduleDto,
  type OrderScheduleFrequency,
  type OrderScheduleRunOutcome,
  type StoreAddress,
  type createOrderScheduleBodySchema,
  type orderScheduleListQuerySchema,
  type updateOrderScheduleBodySchema,
} from "@supershop/shared";
import { and, asc, desc, eq, ilike, inArray, or, type SQL } from "drizzle-orm";
import type { z } from "zod";
import { db, type DbOrTx, type Tx } from "../../db/client";
import { customers, orderSchedules } from "../../db/schema";
import { conflictError, notFound, ruleError } from "../../lib/errors";
import { newId } from "../../lib/ids";
import { likePattern, pageWindow } from "../../lib/pagination";
import { systemContext, type AuthedContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import { findUser } from "../auth/auth.repository";
import { findCustomer } from "../customers/customers.repository";
import { assertBranchInScope, isBranchVisible, lineVariants } from "../inventory/scope";
import { findBranches } from "../org/branches.repository";
import { issueNumber } from "../org/number-series.service";
import { getSetting } from "../org/settings.service";
import { sendServiceUpdate } from "../messaging/messaging.service";
import { slots as openSlots } from "../store/catalog.service";
import { customerOf, evaluate, placeOrder, type CheckoutInput } from "../store/checkout.service";
import { lockSlot } from "../store/store.repository";
import * as repository from "./order-schedules.repository";
import type { ScheduleLineRow, ScheduleRow } from "./order-schedules.repository";

type CreateBody = z.output<typeof createOrderScheduleBodySchema>;
type UpdateBody = z.output<typeof updateOrderScheduleBodySchema>;
type ListQuery = z.output<typeof orderScheduleListQuerySchema>;

const DAYS_PER_WEEK = 7;
const DAYS_PER_FORTNIGHT = 14;
/** Re-pricing rounds when lines drop out (each round removes at least one line). */
const MAX_PRICING_ROUNDS = 5;
/** Problems that mean the schedule itself cannot work (checked when it is set up or changed). */
const SETUP_PROBLEMS: ReadonlySet<CheckoutProblem> = new Set([
  "branch_offline",
  "unavailable",
  "zone_not_served",
  "pickup_unavailable",
  "online_payment_unavailable",
  "courier_unavailable",
  "speed_unavailable",
]);
/** Line problems a run gets past by leaving the product out. */
const LINE_PROBLEMS: ReadonlySet<CheckoutProblem> = new Set([
  "unavailable",
  "out_of_stock",
  "pricing",
]);

// Dates -------------------------------------------------------------------------------------------

const weekdayOf = (date: string) => new Date(`${date}T00:00:00Z`).getUTCDay();

/** The run after `date`; null for a one-off. */
export function stepOf(frequency: OrderScheduleFrequency, date: string): string | null {
  switch (frequency) {
    case "once":
      return null;
    case "weekly":
      return addBusinessDays(date, DAYS_PER_WEEK);
    case "fortnightly":
      return addBusinessDays(date, DAYS_PER_FORTNIGHT);
    case "monthly":
      return addMonths(date, 1);
  }
}

/**
 * The first run day after `after` (strictly), stepping from `from`; ended when there is none
 * before the end date.
 */
export function nextAfter(
  schedule: Pick<ScheduleRow, "frequency" | "endsOn">,
  from: string,
  after: string,
): { nextRunOn: string | null; status?: "ended" } {
  let next: string | null = from;
  while (next !== null && next <= after) next = stepOf(schedule.frequency, next);
  if (next === null || (schedule.endsOn !== null && next > schedule.endsOn)) {
    return { nextRunOn: null, status: "ended" };
  }
  return { nextRunOn: next };
}

// DTO --------------------------------------------------------------------------------------------

async function scheduleDto(
  schedule: ScheduleRow,
  database: DbOrTx = db,
): Promise<OrderScheduleDto> {
  const lines = await repository.linesOf(database, [schedule.id]);
  const [variants, customer, [branch], slot, runs] = await Promise.all([
    lineVariants(
      database,
      lines.map((line) => line.variantId),
    ),
    findCustomer(database, schedule.customerId),
    findBranches(database, [schedule.branchId]),
    schedule.slotId ? repository.findSlot(database, schedule.slotId) : Promise.resolve(null),
    repository.runsOf(database, schedule.id),
  ]);
  return {
    id: schedule.id,
    name: schedule.name,
    customer: customer
      ? { id: customer.id, code: customer.code, name: customer.name }
      : { id: schedule.customerId, code: "", name: "" },
    branch: branch
      ? { id: branch.id, code: branch.code, name: branch.name }
      : { id: schedule.branchId, code: "", name: "" },
    fulfilment: schedule.fulfilment,
    address: (schedule.address as StoreAddress | null) ?? null,
    slot: slot
      ? {
          id: slot.id,
          weekday: slot.weekday,
          startTime: slot.startTime.slice(0, 5),
          endTime: slot.endTime.slice(0, 5),
        }
      : null,
    paymentMethod: schedule.paymentMethod,
    substitutionPreference: schedule.substitutionPreference,
    note: schedule.note,
    frequency: schedule.frequency,
    status: schedule.status,
    nextRunOn: schedule.nextRunOn,
    endsOn: schedule.endsOn,
    skipNext: schedule.skipNext,
    lines: lines.map((line) => {
      const variant = variants.get(line.variantId);
      return {
        variantId: line.variantId,
        name: variant ? `${variant.productName} — ${variant.name}` : "",
        sku: variant?.sku ?? "",
        qtyMilli: line.qtyMilli,
        substitution: line.substitution,
      };
    }),
    runs: runs.map(({ run, orderNumber }) => ({
      runOn: run.runOn,
      outcome: run.outcome,
      order: run.orderId ? { id: run.orderId, number: orderNumber ?? "" } : null,
      message: run.message,
      at: run.createdAt.toISOString(),
    })),
    createdAt: schedule.createdAt.toISOString(),
    updatedAt: schedule.updatedAt.toISOString(),
  };
}

// Checks -----------------------------------------------------------------------------------------

const invalid = (message: string, details?: Record<string, unknown>) =>
  ruleError(BUSINESS_RULES.ORDER_SCHEDULE_INVALID, message, details);

interface Shape {
  readonly branchId: string;
  readonly fulfilment: ScheduleRow["fulfilment"];
  readonly address: StoreAddress | null;
  readonly slotId: string | null;
  readonly paymentMethod: ScheduleRow["paymentMethod"];
  readonly substitutionPreference: ScheduleRow["substitutionPreference"];
  readonly note: string | null;
  readonly frequency: OrderScheduleFrequency;
  readonly nextRunOn: string;
  readonly endsOn: string | null;
  readonly lines: readonly {
    variantId: string;
    qtyMilli: number;
    substitution?: ScheduleLineRow["substitution"] | undefined;
  }[];
}

/**
 * The schedule must be placeable as set up: the branch sells online and serves the address the
 * chosen way, takes that payment, and sells each product online. Stock is the day's matter.
 */
async function assertWorkable(
  tx: Tx,
  context: AuthedContext,
  customerId: string,
  shape: Shape,
  now: Date,
): Promise<void> {
  const tomorrow = addBusinessDays(businessDateOf(now), 1);
  if (shape.nextRunOn < tomorrow) {
    throw invalid("The first order can be placed tomorrow at the earliest", { earliest: tomorrow });
  }
  if (shape.endsOn !== null && shape.endsOn < shape.nextRunOn) {
    throw invalid("The end is before the next order");
  }
  if (shape.fulfilment !== "pickup" && !shape.address) throw invalid("Delivery needs an address");
  if (shape.slotId) {
    const slot = await repository.findSlot(tx, shape.slotId);
    if (!slot || !slot.isActive || slot.branchId !== shape.branchId) {
      throw invalid("That delivery slot is not offered by this branch");
    }
    if (shape.fulfilment !== "delivery") throw invalid("Only home delivery takes a slot");
    // Weekly and fortnightly runs keep their weekday; a monthly one uses any open slot that day.
    if (shape.frequency !== "monthly" && slot.weekday !== weekdayOf(shape.nextRunOn)) {
      throw invalid("The slot is on another day of the week than the order");
    }
  }
  const { quote } = await evaluate(
    tx,
    context,
    customerId,
    quoteInput(shape, shape.lines, null),
    now,
  );
  const blocking = quote.problems.filter((problem) => SETUP_PROBLEMS.has(problem.code));
  if (blocking.length > 0) {
    throw invalid(blocking[0]?.message ?? "This order cannot be scheduled", {
      problems: blocking,
    });
  }
}

function quoteInput(
  shape: Pick<
    Shape,
    "branchId" | "fulfilment" | "address" | "paymentMethod" | "note" | "substitutionPreference"
  >,
  lines: Shape["lines"],
  slot: { slotId: string; date: string } | null,
): CheckoutInput {
  return {
    branchId: shape.branchId,
    fulfilment: shape.fulfilment,
    address: shape.fulfilment === "pickup" ? undefined : (shape.address ?? undefined),
    slotId: slot?.slotId,
    slotDate: slot?.date,
    paymentMethod: shape.paymentMethod,
    couponCodes: [],
    pointsToRedeem: 0,
    note: shape.note ?? undefined,
    substitutionPreference: shape.substitutionPreference,
    speed: "scheduled",
    lines: lines.map((line) => ({
      variantId: line.variantId,
      qtyMilli: line.qtyMilli,
      substitution: line.substitution ?? undefined,
    })),
  };
}

const lineRows = (scheduleId: string, lines: Shape["lines"]) =>
  lines.map((line, index) => ({
    id: newId(),
    scheduleId,
    lineNo: index + 1,
    variantId: line.variantId,
    qtyMilli: line.qtyMilli,
    substitution: line.substitution ?? null,
  }));

// The customer's side ----------------------------------------------------------------------------

async function ownSchedule(tx: Tx, customerId: string, id: string): Promise<ScheduleRow> {
  const schedule = await repository.lockSchedule(tx, id);
  // Another customer's schedule is "not found" (docs/06 §3).
  if (!schedule || schedule.customerId !== customerId) throw notFound("Scheduled order");
  return schedule;
}

export async function mySchedules(context: AuthedContext): Promise<OrderScheduleDto[]> {
  const customerId = await customerOf(context);
  const { ids } = await repository.listSchedules(
    db,
    eq(orderSchedules.customerId, customerId),
    [asc(orderSchedules.status), asc(orderSchedules.nextRunOn)],
    { limit: 100, offset: 0 },
  );
  return Promise.all(
    ids.map(async (id) => {
      const row = await repository.findSchedule(db, id);
      if (!row) throw notFound("Scheduled order");
      return scheduleDto(row);
    }),
  );
}

export async function mine(context: AuthedContext, id: string): Promise<OrderScheduleDto> {
  const customerId = await customerOf(context);
  const schedule = await repository.findSchedule(db, id);
  if (!schedule || schedule.customerId !== customerId) throw notFound("Scheduled order");
  return scheduleDto(schedule);
}

/** Sets up a schedule. Idempotent on `id`. */
export async function create(
  context: AuthedContext,
  body: CreateBody,
  now = new Date(),
): Promise<{ schedule: OrderScheduleDto; created: boolean }> {
  const customerId = await customerOf(context);
  const existing = await repository.findSchedule(db, body.id);
  if (existing) {
    if (existing.customerId !== customerId) {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "Another scheduled order has this id");
    }
    return { schedule: await scheduleDto(existing), created: false };
  }
  if (!(await isEnabled("store.scheduledOrders", body.branchId))) {
    throw ruleError(
      BUSINESS_RULES.FEATURE_DISABLED,
      "Scheduled orders are not available from this branch",
      { feature: "store.scheduledOrders" },
    );
  }
  await db.transaction(async (tx) => {
    const limit = await getSetting("online.scheduleMaxActive", undefined, tx);
    if ((await repository.liveCountOf(tx, customerId)) >= limit) {
      throw ruleError(
        BUSINESS_RULES.ORDER_SCHEDULE_LIMIT,
        `You can keep at most ${limit} scheduled orders`,
        { limit },
      );
    }
    const shape: Shape = { ...body, nextRunOn: body.firstDate };
    await assertWorkable(tx, context, customerId, shape, now);
    await repository.insertSchedule(
      tx,
      {
        id: body.id,
        customerId,
        branchId: body.branchId,
        name: body.name,
        fulfilment: body.fulfilment,
        address: body.fulfilment === "pickup" ? null : body.address,
        slotId: body.slotId,
        paymentMethod: body.paymentMethod,
        substitutionPreference: body.substitutionPreference,
        note: body.note,
        frequency: body.frequency,
        status: "active",
        nextRunOn: body.firstDate,
        endsOn: body.endsOn,
        createdBy: context.actor.id,
      },
      lineRows(body.id, body.lines),
    );
    await audit.record(tx, context, {
      action: "order_schedule.created",
      entityType: "order_schedule",
      entityId: body.id,
      branchId: body.branchId,
      after: {
        name: body.name,
        frequency: body.frequency,
        firstDate: body.firstDate,
        endsOn: body.endsOn,
        fulfilment: body.fulfilment,
        lines: body.lines.length,
      },
    });
  });
  const created = await repository.findSchedule(db, body.id);
  if (!created) throw notFound("Scheduled order");
  return { schedule: await scheduleDto(created), created: true };
}

export async function update(
  context: AuthedContext,
  id: string,
  body: UpdateBody,
  now = new Date(),
): Promise<OrderScheduleDto> {
  const customerId = await customerOf(context);
  await db.transaction(async (tx) => {
    const current = await ownSchedule(tx, customerId, id);
    if (current.status !== "active" && current.status !== "paused") {
      throw conflictError(CONFLICT_REASONS.INVALID_STATE, "This scheduled order has ended", {
        status: current.status,
      });
    }
    const lines =
      body.lines ??
      (await repository.linesOf(tx, [id])).map((line) => ({
        variantId: line.variantId,
        qtyMilli: line.qtyMilli,
        substitution: line.substitution,
      }));
    const fulfilment = body.fulfilment ?? current.fulfilment;
    const shape: Shape = {
      branchId: current.branchId,
      fulfilment,
      address:
        fulfilment === "pickup"
          ? null
          : body.address !== undefined
            ? body.address
            : ((current.address as StoreAddress | null) ?? null),
      slotId:
        body.slotId !== undefined ? body.slotId : fulfilment === "delivery" ? current.slotId : null,
      paymentMethod: body.paymentMethod ?? current.paymentMethod,
      substitutionPreference: body.substitutionPreference ?? current.substitutionPreference,
      note: body.note !== undefined ? body.note : current.note,
      frequency: body.frequency ?? current.frequency,
      nextRunOn: body.nextRunOn ?? current.nextRunOn ?? addBusinessDays(businessDateOf(now), 1),
      endsOn: body.endsOn !== undefined ? body.endsOn : current.endsOn,
      lines,
    };
    // A next run left in the past (paused a while) is checked from its next real day.
    const checked =
      body.nextRunOn === undefined && shape.nextRunOn <= businessDateOf(now)
        ? {
            ...shape,
            nextRunOn:
              nextAfter(shape, shape.nextRunOn, businessDateOf(now)).nextRunOn ??
              addBusinessDays(businessDateOf(now), 1),
          }
        : shape;
    await assertWorkable(tx, context, customerId, checked, now);
    await repository.updateSchedule(tx, id, {
      name: body.name ?? current.name,
      fulfilment: checked.fulfilment,
      address: checked.address,
      slotId: checked.slotId,
      paymentMethod: checked.paymentMethod,
      substitutionPreference: checked.substitutionPreference,
      note: checked.note,
      frequency: checked.frequency,
      nextRunOn: checked.nextRunOn,
      endsOn: checked.endsOn,
    });
    if (body.lines) await repository.replaceLines(tx, id, lineRows(id, body.lines));
    await audit.record(tx, context, {
      action: "order_schedule.updated",
      entityType: "order_schedule",
      entityId: id,
      branchId: current.branchId,
      before: {
        frequency: current.frequency,
        nextRunOn: current.nextRunOn,
        endsOn: current.endsOn,
        fulfilment: current.fulfilment,
      },
      after: {
        changed: Object.keys(body),
        frequency: checked.frequency,
        nextRunOn: checked.nextRunOn,
        endsOn: checked.endsOn,
        fulfilment: checked.fulfilment,
      },
    });
  });
  return mine(context, id);
}

// Pause, resume, cancel, skip — by the customer or by staff ---------------------------------------

export type ScheduleAction = "pause" | "resume" | "cancel" | "skip" | "unskip";

const ACTION_AUDIT = {
  pause: "order_schedule.paused",
  resume: "order_schedule.resumed",
  cancel: "order_schedule.cancelled",
  skip: "order_schedule.skipped",
  unskip: "order_schedule.updated",
} as const;

async function applyAction(
  tx: Tx,
  context: AuthedContext,
  current: ScheduleRow,
  action: ScheduleAction,
  reason: string | undefined,
  now: Date,
): Promise<void> {
  const live = current.status === "active" || current.status === "paused";
  const refuse = (message: string) =>
    conflictError(CONFLICT_REASONS.INVALID_STATE, message, { status: current.status });
  const today = businessDateOf(now);
  let values: Partial<ScheduleRow>;
  switch (action) {
    case "pause":
      if (current.status !== "active") throw refuse("Only an active scheduled order can be paused");
      values = { status: "paused" };
      break;
    case "resume": {
      if (current.status !== "paused") throw refuse("Only a paused scheduled order can be resumed");
      // Runs missed while paused are not placed late: it resumes on its next day after today.
      const next =
        current.nextRunOn && current.nextRunOn > today
          ? { nextRunOn: current.nextRunOn }
          : current.frequency === "once"
            ? { nextRunOn: addBusinessDays(today, 1) }
            : nextAfter(current, current.nextRunOn ?? today, today);
      values =
        next.status === "ended"
          ? { status: "ended", nextRunOn: null }
          : { status: "active", nextRunOn: next.nextRunOn };
      break;
    }
    case "cancel":
      if (!live) throw refuse("This scheduled order has already ended");
      values = { status: "cancelled", nextRunOn: null, skipNext: false };
      break;
    case "skip":
    case "unskip":
      if (!live) throw refuse("This scheduled order has ended");
      values = { skipNext: action === "skip" };
      break;
  }
  await repository.updateSchedule(tx, current.id, values);
  await audit.record(tx, context, {
    action: ACTION_AUDIT[action],
    entityType: "order_schedule",
    entityId: current.id,
    branchId: current.branchId,
    before: { status: current.status, nextRunOn: current.nextRunOn, skipNext: current.skipNext },
    after: { ...values, ...(reason ? { reason } : {}) },
    ...(reason ? { reason } : {}),
  });
}

export async function actOnMine(
  context: AuthedContext,
  id: string,
  action: ScheduleAction,
  now = new Date(),
): Promise<OrderScheduleDto> {
  const customerId = await customerOf(context);
  await db.transaction(async (tx) => {
    const current = await ownSchedule(tx, customerId, id);
    await applyAction(tx, context, current, action, undefined, now);
  });
  return mine(context, id);
}

// The staff side ---------------------------------------------------------------------------------

const SORT_COLUMNS = {
  nextRunOn: orderSchedules.nextRunOn,
  createdAt: orderSchedules.createdAt,
} as const;

export async function list(
  context: AuthedContext,
  query: ListQuery,
): Promise<{ rows: OrderScheduleDto[]; total: number }> {
  const conditions: SQL[] = [];
  if (context.actor.branchIds !== "all") {
    conditions.push(inArray(orderSchedules.branchId, [...context.actor.branchIds]));
  }
  if (query.branchId) {
    assertBranchInScope(context, query.branchId);
    conditions.push(eq(orderSchedules.branchId, query.branchId));
  }
  if (query.customerId) conditions.push(eq(orderSchedules.customerId, query.customerId));
  if (query.status) conditions.push(eq(orderSchedules.status, query.status));
  if (query.frequency) conditions.push(eq(orderSchedules.frequency, query.frequency));
  if (query.q) {
    const term = likePattern(query.q);
    const found = or(
      ilike(orderSchedules.name, term),
      ilike(customers.name, term),
      ilike(customers.code, term),
    );
    if (found) conditions.push(found);
  }
  const by = query.sort.direction === "asc" ? asc : desc;
  const { ids, total } = await repository.listSchedules(
    db,
    conditions.length > 0 ? and(...conditions) : undefined,
    [by(SORT_COLUMNS[query.sort.field])],
    pageWindow(query),
  );
  const rows: OrderScheduleDto[] = [];
  for (const id of ids) {
    const row = await repository.findSchedule(db, id);
    if (row) rows.push(await scheduleDto(row));
  }
  return { rows, total };
}

async function visible(database: DbOrTx, context: AuthedContext, id: string) {
  const schedule = await repository.findSchedule(database, id);
  if (!schedule || !isBranchVisible(context, schedule.branchId)) throw notFound("Scheduled order");
  return schedule;
}

export async function get(context: AuthedContext, id: string): Promise<OrderScheduleDto> {
  return scheduleDto(await visible(db, context, id));
}

export async function actAsStaff(
  context: AuthedContext,
  id: string,
  action: ScheduleAction,
  reason: string,
  now = new Date(),
): Promise<OrderScheduleDto> {
  await db.transaction(async (tx) => {
    await visible(tx, context, id);
    const current = await repository.lockSchedule(tx, id);
    if (!current) throw notFound("Scheduled order");
    await applyAction(tx, context, current, action, reason, now);
  });
  return get(context, id);
}

// The runner -------------------------------------------------------------------------------------

/** The customer's own account, as the checkout engine prices for it (no staff discounts). */
async function customerContext(
  schedule: ScheduleRow,
  requestId: string,
): Promise<AuthedContext | null> {
  const user = await findUser(db, schedule.createdBy);
  if (!user || user.customerId !== schedule.customerId || !user.isActive) return null;
  return {
    ...systemContext(requestId),
    actor: {
      id: user.id,
      type: "customer",
      name: user.name,
      roleKeys: [],
      permissions: new Set(),
      isOwner: false,
      branchIds: "all",
      sessionId: "",
    },
  };
}

interface RunResult {
  readonly outcome: OrderScheduleRunOutcome;
  readonly orderId: string | null;
  readonly number: string | null;
  readonly totalPaisa: number;
  readonly missing: readonly string[];
  readonly message: string | null;
}

/** Places the day's order, leaving out what cannot be sold today. */
async function placeRun(
  tx: Tx,
  schedule: ScheduleRow,
  context: AuthedContext,
  today: string,
  now: Date,
): Promise<RunResult> {
  const failed = (message: string): RunResult => ({
    outcome: "failed",
    orderId: null,
    number: null,
    totalPaisa: 0,
    missing: [],
    message,
  });
  const scheduleLines = await repository.linesOf(tx, [schedule.id]);
  const names = await lineVariants(
    tx,
    scheduleLines.map((line) => line.variantId),
  );
  const nameOf = (variantId: string) => {
    const variant = names.get(variantId);
    return variant ? `${variant.productName} ${variant.name}`.trim() : "A product";
  };

  // The slot: the schedule's own when open today, else the earliest open one with room.
  let slot: { slotId: string; date: string } | null = null;
  if (schedule.fulfilment === "delivery") {
    const open = (await openSlots(schedule.branchId, today, now, tx).catch(() => [])).filter(
      (row) => row.date === today && row.remaining > 0,
    );
    const chosen = open.find((row) => row.slotId === schedule.slotId) ?? open[0];
    slot = chosen ? { slotId: chosen.slotId, date: chosen.date } : null;
  }

  const shape = {
    branchId: schedule.branchId,
    fulfilment: schedule.fulfilment,
    address: (schedule.address as StoreAddress | null) ?? null,
    paymentMethod: schedule.paymentMethod,
    note: schedule.note,
    substitutionPreference: schedule.substitutionPreference,
  };
  let lines = scheduleLines.map((line) => ({
    variantId: line.variantId,
    qtyMilli: line.qtyMilli,
    substitution: line.substitution,
  }));
  const missing: string[] = [];
  for (let round = 0; round < MAX_PRICING_ROUNDS; round += 1) {
    if (lines.length === 0) return failed("None of the products can be sold today");
    // The same slot lock as checkout, so two orders never take the last place.
    if (slot) await lockSlot(tx, slot.slotId);
    const evaluation = await evaluate(
      tx,
      context,
      schedule.customerId,
      quoteInput(shape, lines, slot),
      now,
    );
    const { quote, priced, zone } = evaluation;
    const dropped = new Set(
      quote.problems.flatMap((problem) =>
        problem.variantId && LINE_PROBLEMS.has(problem.code) ? [problem.variantId] : [],
      ),
    );
    if (dropped.size > 0) {
      missing.push(...[...dropped].map(nameOf));
      lines = lines.filter((line) => !dropped.has(line.variantId));
      continue;
    }
    if (!quote.canPlace || !priced) {
      return failed(quote.problems[0]?.message ?? "The order could not be placed");
    }
    const customer = await findCustomer(tx, schedule.customerId);
    if (!customer) return failed("The customer account is closed");
    const orderId = newId();
    const number = await issueNumber(tx, {
      branchId: schedule.branchId,
      docType: "online_order",
      businessDate: today,
    });
    await placeOrder(tx, {
      id: orderId,
      number,
      input: quoteInput(shape, lines, slot),
      customer,
      priced,
      quote,
      zone,
      slot: evaluation.slot,
      now,
      enteredBy: null,
      source: "schedule",
      scheduleId: schedule.id,
      substitutions: new Map(
        lines.flatMap((line) =>
          line.substitution ? [[line.variantId, line.substitution] as const] : [],
        ),
      ),
    });
    await audit.record(tx, systemContext(`job-scheduled-orders-${schedule.id}`), {
      action: "order.placed",
      entityType: "order",
      entityId: orderId,
      branchId: schedule.branchId,
      after: {
        number,
        totalPaisa: quote.totalPaisa,
        fulfilment: schedule.fulfilment,
        paymentMethod: schedule.paymentMethod,
        contact: maskPhone(customer.phone ?? ""),
        scheduleId: schedule.id,
        missing,
      },
    });
    return {
      outcome: missing.length > 0 ? "partial" : "placed",
      orderId,
      number,
      totalPaisa: quote.totalPaisa,
      missing,
      message: missing.length > 0 ? `Left out: ${missing.join(", ")}` : null,
    };
  }
  return failed("The order could not be priced");
}

/**
 * Runs one schedule for the day: places its order (or records the skip or the failure), moves
 * it to its next day, and tells the customer. Safe to call twice: a day runs once.
 */
export async function runOne(
  id: string,
  now = new Date(),
): Promise<OrderScheduleRunOutcome | null> {
  const today = businessDateOf(now);
  const first = await repository.findSchedule(db, id);
  if (!first || first.status !== "active" || !first.nextRunOn || first.nextRunOn > today)
    return null;
  const context = await customerContext(first, `job-scheduled-orders-${id}`);
  const outcome = await db.transaction(async (tx) => {
    const schedule = await repository.lockSchedule(tx, id);
    if (
      !schedule ||
      schedule.status !== "active" ||
      !schedule.nextRunOn ||
      schedule.nextRunOn > today
    ) {
      return null;
    }
    const result: RunResult = schedule.skipNext
      ? {
          outcome: "skipped",
          orderId: null,
          number: null,
          totalPaisa: 0,
          missing: [],
          message: null,
        }
      : context
        ? await placeRun(tx, schedule, context, today, now)
        : {
            outcome: "failed",
            orderId: null,
            number: null,
            totalPaisa: 0,
            missing: [],
            message: "The customer's account is not active",
          };
    await repository.insertRun(tx, {
      id: newId(),
      scheduleId: schedule.id,
      runOn: today,
      outcome: result.outcome,
      orderId: result.orderId,
      message: result.message,
    });
    const next = nextAfter(schedule, schedule.nextRunOn, today);
    await repository.updateSchedule(tx, schedule.id, {
      skipNext: false,
      nextRunOn: next.nextRunOn,
      ...(next.status ? { status: next.status } : {}),
    });
    await audit.record(tx, systemContext(`job-scheduled-orders-${schedule.id}`), {
      action: "order_schedule.run",
      entityType: "order_schedule",
      entityId: schedule.id,
      branchId: schedule.branchId,
      after: {
        runOn: today,
        outcome: result.outcome,
        orderId: result.orderId,
        missing: result.missing,
        nextRunOn: next.nextRunOn,
      },
    });
    return { schedule, result };
  });
  if (!outcome) return null;
  const { schedule, result } = outcome;
  const customer = await findCustomer(db, schedule.customerId);
  const phone = customer?.phone;
  if (phone && result.outcome !== "skipped") {
    await sendServiceUpdate({
      phone,
      customerId: schedule.customerId,
      template: result.orderId ? "order_schedule_placed" : "order_schedule_failed",
      values: result.orderId
        ? {
            name: customer.name,
            order: result.number ?? "",
            total: formatBDT(paisa(result.totalPaisa)),
            schedule: schedule.name,
            missing: result.missing.length > 0 ? result.missing.join(", ") : "nothing",
          }
        : { name: customer.name, schedule: schedule.name, reason: result.message ?? "" },
      branchId: schedule.branchId,
      related: result.orderId
        ? { type: "order", id: result.orderId }
        : { type: "order_schedule", id: schedule.id },
    });
  }
  return result.outcome;
}

/** The daily job: every active schedule due today (or missed) runs once. */
export async function runDue(now = new Date()): Promise<Record<OrderScheduleRunOutcome, number>> {
  const counts: Record<OrderScheduleRunOutcome, number> = {
    placed: 0,
    partial: 0,
    failed: 0,
    skipped: 0,
  };
  for (const { id } of await repository.dueOn(db, businessDateOf(now))) {
    const outcome = await runOne(id, now);
    if (outcome) counts[outcome] += 1;
  }
  return counts;
}

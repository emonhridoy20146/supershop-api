/**
 * SUP-16 (D-152): delivery appointments at a branch's receiving dock. A branch's dock
 * (`purchasing.dock`, per branch) has bays, a slot length, hours, closed weekdays and a booking
 * horizon. A supplier books one to four consecutive slots from the portal (staff can book for a
 * supplier); a slot takes as many deliveries as there are bays. Bookings are checked under an
 * advisory lock per branch and day. Staff record the arrival, completion or a no-show; a booking
 * is cancelled (with a reason) before it starts.
 */
import {
  BUSINESS_RULES,
  CONFLICT_REASONS,
  addBusinessDays,
  businessDateOf,
  dockSlots,
  type DockAppointmentDto,
  type DockBranchDto,
  type DockSlot,
  type bookDockAppointmentBodySchema,
  type dockAppointmentListQuerySchema,
} from "@supershop/shared";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import type { z } from "zod";
import { db, type DbOrTx, type Tx } from "../../db/client";
import { asns, branches, dockAppointments, purchaseOrders } from "../../db/schema";
import { AppError, conflictError, notFound, ruleError } from "../../lib/errors";
import { pageWindow } from "../../lib/pagination";
import type { AuthedContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import { branchRefs } from "../inventory/scope";
import { notify } from "../notifications/notify";
import { getSetting } from "../org/settings.service";
import { supplierRefs } from "../purchasing/common";

type Row = typeof dockAppointments.$inferSelect;
type BookBody = z.output<typeof bookDockAppointmentBodySchema>;

function invalid(path: string, message: string): AppError {
  return new AppError("VALIDATION_FAILED", "Check the highlighted fields", [{ path, message }]);
}

function unavailable(message: string, details?: Record<string, unknown>): AppError {
  return ruleError(BUSINESS_RULES.DOCK_SLOT_UNAVAILABLE, message, details);
}

/** The instant a Bangladesh clock time on a date starts (UTC+6, no daylight saving). */
function instantOf(date: string, time: string): Date {
  return new Date(`${date}T${time}:00+06:00`);
}

async function dayBookings(database: DbOrTx, branchId: string, date: string) {
  return database
    .select({ startTime: dockAppointments.startTime, endTime: dockAppointments.endTime })
    .from(dockAppointments)
    .where(
      and(
        eq(dockAppointments.branchId, branchId),
        eq(dockAppointments.date, date),
        inArray(dockAppointments.status, ["booked", "arrived"]),
      ),
    );
}

/** The day's slots at a branch with the bays still free (empty when the dock is closed). */
export async function slots(branchId: string, date: string): Promise<DockSlot[]> {
  const [branch] = await db
    .select({ id: branches.id, isActive: branches.isActive })
    .from(branches)
    .where(eq(branches.id, branchId));
  if (!branch?.isActive) throw notFound("Branch");
  const config = await getSetting("purchasing.dock", branchId);
  return dockSlots(config, date, await dayBookings(db, branchId, date));
}

/** Active branches whose dock takes bookings (reference data: no supplier rows). */
export async function bookableBranches(): Promise<DockBranchDto[]> {
  const rows = await db
    .select({ id: branches.id, code: branches.code, name: branches.name })
    .from(branches)
    .where(eq(branches.isActive, true))
    .orderBy(asc(branches.code));
  const out: DockBranchDto[] = [];
  for (const row of rows) {
    const config = await getSetting("purchasing.dock", row.id);
    if (!config.enabled) continue;
    out.push({
      ...row,
      slotMinutes: config.slotMinutes,
      opensAt: config.opensAt,
      closesAt: config.closesAt,
      closedWeekdays: config.closedWeekdays,
      bookAheadDays: config.bookAheadDays,
    });
  }
  return out;
}

export async function dtos(database: DbOrTx, rows: readonly Row[]): Promise<DockAppointmentDto[]> {
  if (rows.length === 0) return [];
  const asnIds = rows.flatMap((row) => (row.asnId ? [row.asnId] : []));
  const orderIds = rows.flatMap((row) => (row.purchaseOrderId ? [row.purchaseOrderId] : []));
  const [supplierMap, branchMap, asnRows, orderRows] = await Promise.all([
    supplierRefs(
      database,
      rows.map((row) => row.supplierId),
    ),
    branchRefs(
      database,
      rows.map((row) => row.branchId),
    ),
    asnIds.length
      ? database
          .select({ id: asns.id, number: asns.number })
          .from(asns)
          .where(inArray(asns.id, asnIds))
      : [],
    orderIds.length
      ? database
          .select({ id: purchaseOrders.id, number: purchaseOrders.number })
          .from(purchaseOrders)
          .where(inArray(purchaseOrders.id, orderIds))
      : [],
  ]);
  return rows.map((row) => {
    const supplier = supplierMap.get(row.supplierId);
    const branch = branchMap.get(row.branchId);
    if (!supplier || !branch) throw notFound("Delivery appointment");
    const asn = row.asnId ? asnRows.find((candidate) => candidate.id === row.asnId) : undefined;
    const order = row.purchaseOrderId
      ? orderRows.find((candidate) => candidate.id === row.purchaseOrderId)
      : undefined;
    return {
      id: row.id,
      number: row.number,
      supplier,
      branch,
      date: row.date,
      startTime: row.startTime,
      endTime: row.endTime,
      status: row.status,
      asn: asn ? { id: asn.id, number: asn.number } : null,
      purchaseOrder: order ? { id: order.id, number: order.number } : null,
      vehicleNo: row.vehicleNo,
      driverName: row.driverName,
      driverPhone: row.driverPhone,
      note: row.note,
      cancelReason: row.cancelReason,
      createdAt: row.createdAt.toISOString(),
    };
  });
}

export async function findAppointment(database: DbOrTx, id: string): Promise<Row | undefined> {
  const [row] = await database.select().from(dockAppointments).where(eq(dockAppointments.id, id));
  return row;
}

export async function one(database: DbOrTx, row: Row): Promise<DockAppointmentDto> {
  const [dto] = await dtos(database, [row]);
  if (!dto) throw notFound("Delivery appointment");
  return dto;
}

export async function listIn(
  database: DbOrTx,
  scope: "all" | readonly string[],
  query: z.output<typeof dockAppointmentListQuerySchema>,
): Promise<{ rows: DockAppointmentDto[]; total: number }> {
  if (scope !== "all" && scope.length === 0) return { rows: [], total: 0 };
  const where = and(
    scope === "all" ? undefined : inArray(dockAppointments.branchId, [...scope]),
    query.branchId ? eq(dockAppointments.branchId, query.branchId) : undefined,
    query.supplierId ? eq(dockAppointments.supplierId, query.supplierId) : undefined,
    query.date ? eq(dockAppointments.date, query.date) : undefined,
    query.status ? eq(dockAppointments.status, query.status) : undefined,
  );
  const by = query.sort.direction === "asc" ? asc : desc;
  const { limit, offset } = pageWindow(query);
  const [rows, [count]] = await Promise.all([
    database
      .select()
      .from(dockAppointments)
      .where(where)
      .orderBy(by(dockAppointments.startsAt), by(dockAppointments.number))
      .limit(limit)
      .offset(offset),
    database
      .select({ total: sql<number>`count(*)::int` })
      .from(dockAppointments)
      .where(where),
  ]);
  return { rows: await dtos(database, rows), total: count?.total ?? 0 };
}

/** Books a delivery for `supplierId` (portal: the signed-in supplier). Idempotent on `id`. */
export async function book(
  context: AuthedContext,
  supplierId: string,
  body: BookBody,
): Promise<{ appointment: Row; created: boolean }> {
  const existing = await findAppointment(db, body.id);
  if (existing) {
    if (existing.supplierId !== supplierId || existing.branchId !== body.branchId) {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "A different booking has this id");
    }
    return { appointment: existing, created: false };
  }
  const config = await getSetting("purchasing.dock", body.branchId);
  const today = businessDateOf(new Date());
  if (!config.enabled) throw unavailable("This branch does not take delivery bookings");
  if (body.date < today || body.date > addBusinessDays(today, config.bookAheadDays)) {
    throw unavailable(`Book from today up to ${config.bookAheadDays} days ahead`);
  }
  if (instantOf(body.date, body.startTime) <= new Date()) {
    throw unavailable("That time has passed");
  }
  if (body.asnId) {
    const [asn] = await db.select().from(asns).where(eq(asns.id, body.asnId));
    if (!asn || asn.supplierId !== supplierId || asn.status !== "submitted") {
      throw invalid("asnId", "Choose an open delivery note of this supplier");
    }
  }
  if (body.purchaseOrderId) {
    const [order] = await db
      .select()
      .from(purchaseOrders)
      .where(eq(purchaseOrders.id, body.purchaseOrderId));
    if (
      !order ||
      order.supplierId !== supplierId ||
      order.branchId !== body.branchId ||
      !["approved", "partial"].includes(order.status)
    ) {
      throw invalid("purchaseOrderId", "Choose an open order of this supplier for this branch");
    }
  }
  await db.transaction(async (tx) => {
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtext(${`supershop.dock:${body.branchId}:${body.date}`}))`,
    );
    const day = dockSlots(config, body.date, await dayBookings(tx, body.branchId, body.date));
    const first = day.findIndex((slot) => slot.startTime === body.startTime);
    const wanted = first < 0 ? [] : day.slice(first, first + body.slots);
    if (wanted.length < body.slots) {
      throw unavailable("Choose a start time on the dock's slots, within its hours", {
        slots: day.map((slot) => slot.startTime),
      });
    }
    const full = wanted.filter((slot) => slot.free === 0);
    if (full.length > 0) {
      throw unavailable("Those slots are full", { full: full.map((slot) => slot.startTime) });
    }
    const last = wanted.at(-1);
    if (!last) throw unavailable("No slot chosen");
    const [{ next } = { next: "0" }] = (
      await tx.execute<{ next: string }>(
        sql`select nextval('dock_appointment_number_seq')::text as next`,
      )
    ).rows;
    await tx.insert(dockAppointments).values({
      id: body.id,
      number: `DA-${next.padStart(6, "0")}`,
      supplierId,
      branchId: body.branchId,
      date: body.date,
      startTime: body.startTime,
      endTime: last.endTime,
      startsAt: instantOf(body.date, body.startTime),
      asnId: body.asnId,
      purchaseOrderId: body.purchaseOrderId,
      vehicleNo: body.vehicleNo,
      driverName: body.driverName,
      driverPhone: body.driverPhone,
      note: body.note,
      createdBy: context.actor.id,
    });
    if (context.actor.type === "supplier") {
      await notify(tx, {
        audience: { roleKey: "purchaser" },
        branchId: body.branchId,
        type: "dock_appointment.booked",
        title: `Delivery booked for ${body.date} ${body.startTime}–${last.endTime}`,
        body: body.vehicleNo ? `Vehicle ${body.vehicleNo}` : null,
        link: `/purchasing/deliveries?date=${body.date}`,
        data: { appointmentId: body.id },
      });
    }
    await audit.record(tx, context, {
      action: "dock_appointment.booked",
      entityType: "dock_appointment",
      entityId: body.id,
      branchId: body.branchId,
      after: { ...body, supplierId, endTime: last.endTime },
    });
  });
  const row = await findAppointment(db, body.id);
  if (!row) throw notFound("Delivery appointment");
  return { appointment: row, created: true };
}

async function lock(tx: Tx, id: string): Promise<Row | undefined> {
  const [row] = await tx
    .select()
    .from(dockAppointments)
    .where(eq(dockAppointments.id, id))
    .for("update");
  return row;
}

function wrongState(message: string, status: string): AppError {
  return ruleError(BUSINESS_RULES.DOCK_APPOINTMENT_STATE, message, { status });
}

/** Cancels a booking before it starts; `canSee` limits whose bookings the caller may cancel. */
export async function cancel(
  context: AuthedContext,
  id: string,
  reason: string,
  canSee: (row: Row) => boolean,
): Promise<Row> {
  await db.transaction(async (tx) => {
    const row = await lock(tx, id);
    if (!row || !canSee(row)) throw notFound("Delivery appointment");
    if (row.status !== "booked")
      throw wrongState("Only a booking not yet started is cancelled", row.status);
    if (context.actor.type === "supplier" && row.startsAt <= new Date()) {
      throw wrongState("The slot has started; ask the branch", row.status);
    }
    await tx
      .update(dockAppointments)
      .set({ status: "cancelled", cancelReason: reason, updatedAt: new Date() })
      .where(eq(dockAppointments.id, id));
    await audit.record(tx, context, {
      action: "dock_appointment.cancelled",
      entityType: "dock_appointment",
      entityId: id,
      branchId: row.branchId,
      before: { status: row.status },
      after: { status: "cancelled" },
      reason,
    });
  });
  const row = await findAppointment(db, id);
  if (!row) throw notFound("Delivery appointment");
  return row;
}

const NEXT: Readonly<Record<string, readonly string[]>> = {
  booked: ["arrived", "no_show"],
  arrived: ["completed"],
};

/** Staff record the arrival, the end of unloading, or a no-show. */
export async function setStatus(
  context: AuthedContext,
  id: string,
  status: "arrived" | "completed" | "no_show",
  canSee: (row: Row) => boolean,
): Promise<Row> {
  await db.transaction(async (tx) => {
    const row = await lock(tx, id);
    if (!row || !canSee(row)) throw notFound("Delivery appointment");
    if (!(NEXT[row.status] ?? []).includes(status)) {
      throw wrongState(
        `A ${row.status.replace("_", " ")} delivery cannot become ${status}`,
        row.status,
      );
    }
    await tx
      .update(dockAppointments)
      .set({
        status,
        statusChangedAt: new Date(),
        statusChangedBy: context.actor.id,
        updatedAt: new Date(),
      })
      .where(eq(dockAppointments.id, id));
    await audit.record(tx, context, {
      action: "dock_appointment.status_changed",
      entityType: "dock_appointment",
      entityId: id,
      branchId: row.branchId,
      before: { status: row.status },
      after: { status },
    });
  });
  const row = await findAppointment(db, id);
  if (!row) throw notFound("Delivery appointment");
  return row;
}

/** Staff side: list within branch scope. */
export function scopeOf(context: AuthedContext): "all" | string[] {
  const scope = context.actor.branchIds;
  return scope === "all" ? "all" : [...scope];
}

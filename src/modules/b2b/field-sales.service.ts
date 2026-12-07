/**
 * Field sales (B2B-06; task 7.11, D-173): beats (a rep's round of customers on given weekdays),
 * the rep's day with what each stop owes, and the visit log with where the rep stood.
 */
import type {
  beatBodySchema,
  beatListQuerySchema,
  updateBeatBodySchema,
  visitBodySchema,
  visitListQuerySchema,
} from "@supershop/shared";
import {
  CONFLICT_REASONS,
  businessDateOf,
  distanceMetres,
  type BeatDto,
  type FieldDayDto,
  type GeoPoint,
  type StoreAddress,
  type VisitDto,
} from "@supershop/shared";
import { and, asc, desc, eq, gte, inArray, lte, sql, type SQL } from "drizzle-orm";
import type { PgColumn } from "drizzle-orm/pg-core";
import type { z } from "zod";
import { db, type DbOrTx } from "../../db/client";
import { beats, beatVisits } from "../../db/schema";
import { AppError, conflictError, notFound } from "../../lib/errors";
import { pageWindow, likePattern } from "../../lib/pagination";
import type { AuthedContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import { branchRefs } from "../inventory/scope";
import { weekdayName } from "./b2b-documents.service";
import * as repo from "./b2b.repository";

type BeatBody = z.output<typeof beatBodySchema>;
type BeatUpdate = z.output<typeof updateBeatBodySchema>;
type BeatQuery = z.output<typeof beatListQuerySchema>;
type VisitBody = z.output<typeof visitBodySchema>;
type VisitQuery = z.output<typeof visitListQuerySchema>;

function inScope(context: AuthedContext, branchId: string): boolean {
  const scope = context.actor.branchIds;
  return scope === "all" || scope.has(branchId);
}

/** Rows of the caller's branches only. */
function branchFilter(context: AuthedContext, column: PgColumn): SQL | undefined {
  const scope = context.actor.branchIds;
  if (scope === "all") return undefined;
  return scope.size === 0 ? sql`false` : inArray(column, [...scope]);
}

/** A rep without `beat.manage` sees only their own beats and visits. */
function ownOnly(context: AuthedContext): boolean {
  return !context.actor.permissions.has("beat.manage");
}

async function beatDto(database: DbOrTx, row: repo.BeatRow): Promise<BeatDto> {
  const branch = (await branchRefs(database, [row.branchId])).get(row.branchId);
  const [rep] = await repo.userRefs(database, [row.salesRepId]);
  const stops = await repo.beatStops(database, [row.id]);
  const addresses = new Map(
    (
      await repo.defaultAddresses(
        database,
        stops.map((stop) => stop.id),
      )
    ).map((address) => [address.customerId, address.address as unknown as StoreAddress]),
  );
  return {
    id: row.id,
    name: row.name,
    branch: branch ?? { id: row.branchId, code: "", name: "" },
    salesRep: { id: row.salesRepId, name: rep?.name ?? "" },
    weekdays: row.weekdays,
    isActive: row.isActive,
    customers: stops.map((stop) => ({
      position: stop.position,
      id: stop.id,
      code: stop.code,
      name: stop.name,
      legalName: stop.legalName,
      address: addresses.get(stop.id) ?? null,
    })),
  };
}

async function visibleBeat(context: AuthedContext, database: DbOrTx, id: string) {
  const row = await repo.findBeat(database, id);
  if (!row || !inScope(context, row.branchId)) throw notFound("Beat");
  if (ownOnly(context) && row.salesRepId !== context.actor.id) throw notFound("Beat");
  return row;
}

export async function listBeats(
  context: AuthedContext,
  query: BeatQuery,
): Promise<{ rows: BeatDto[]; total: number }> {
  const conditions: (SQL | undefined)[] = [branchFilter(context, beats.branchId)];
  if (ownOnly(context)) conditions.push(eq(beats.salesRepId, context.actor.id));
  if (query.branchId) conditions.push(eq(beats.branchId, query.branchId));
  if (query.salesRepId) conditions.push(eq(beats.salesRepId, query.salesRepId));
  if (query.weekday) conditions.push(sql`${beats.weekdays} ? ${query.weekday}`);
  if (query.q) conditions.push(sql`${beats.name} ilike ${likePattern(query.q)}`);
  const { ids, total } = await repo.listBeats(
    db,
    and(...conditions),
    [query.sort.direction === "asc" ? asc(beats.name) : desc(beats.name)],
    pageWindow(query),
  );
  const rows: BeatDto[] = [];
  for (const id of ids) {
    const row = await repo.findBeat(db, id);
    if (row) rows.push(await beatDto(db, row));
  }
  return { rows, total };
}

export async function getBeat(context: AuthedContext, id: string): Promise<BeatDto> {
  return beatDto(db, await visibleBeat(context, db, id));
}

async function checkBeat(
  context: AuthedContext,
  database: DbOrTx,
  beat: { branchId: string; salesRepId: string; name: string; customerIds: readonly string[] },
  exceptId?: string,
) {
  if (!inScope(context, beat.branchId)) throw notFound("Branch");
  const problems: { path: string; message: string }[] = [];
  if (!(await repo.activeStaff(database, beat.salesRepId))) {
    problems.push({ path: "salesRepId", message: "Choose an active staff member" });
  }
  const found = new Set(
    (await repo.activeCustomers(database, beat.customerIds)).map((row) => row.id),
  );
  if (beat.customerIds.some((id) => !found.has(id))) {
    problems.push({ path: "customerIds", message: "Every stop must be an active customer" });
  }
  if (problems.length > 0)
    throw new AppError("VALIDATION_FAILED", "Check the highlighted fields", problems);
  if (await repo.beatNameTaken(database, beat.branchId, beat.name, exceptId)) {
    throw conflictError(CONFLICT_REASONS.DUPLICATE, "The branch has a beat with this name", {
      field: "name",
    });
  }
}

export async function createBeat(
  context: AuthedContext,
  body: BeatBody,
): Promise<{ beat: BeatDto; created: boolean }> {
  const existing = await repo.findBeat(db, body.id);
  if (existing) {
    if (existing.name !== body.name || existing.branchId !== body.branchId) {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "A different beat has this id");
    }
    return { beat: await beatDto(db, existing), created: false };
  }
  await db.transaction(async (tx) => {
    await checkBeat(context, tx, body);
    await repo.insertBeat(tx, {
      id: body.id,
      name: body.name,
      branchId: body.branchId,
      salesRepId: body.salesRepId,
      weekdays: [...body.weekdays],
      isActive: body.isActive,
      createdBy: context.actor.id,
    });
    await repo.replaceBeatCustomers(tx, body.id, body.customerIds);
    await audit.record(tx, context, {
      action: "beat.created",
      entityType: "beat",
      entityId: body.id,
      branchId: body.branchId,
      after: { ...body, customers: body.customerIds.length },
    });
  });
  const row = await repo.findBeat(db, body.id);
  if (!row) throw notFound("Beat");
  return { beat: await beatDto(db, row), created: true };
}

export async function updateBeat(
  context: AuthedContext,
  id: string,
  body: BeatUpdate,
): Promise<BeatDto> {
  await db.transaction(async (tx) => {
    const before = await repo.lockBeat(tx, id);
    if (!before || !inScope(context, before.branchId)) throw notFound("Beat");
    const stops = body.customerIds ?? (await repo.beatStops(tx, [id])).map((stop) => stop.id);
    await checkBeat(
      context,
      tx,
      {
        branchId: body.branchId ?? before.branchId,
        salesRepId: body.salesRepId ?? before.salesRepId,
        name: body.name ?? before.name,
        customerIds: stops,
      },
      id,
    );
    await repo.updateBeat(tx, id, {
      ...(body.name !== undefined ? { name: body.name } : {}),
      ...(body.branchId !== undefined ? { branchId: body.branchId } : {}),
      ...(body.salesRepId !== undefined ? { salesRepId: body.salesRepId } : {}),
      ...(body.weekdays !== undefined ? { weekdays: [...body.weekdays] } : {}),
      ...(body.isActive !== undefined ? { isActive: body.isActive } : {}),
    });
    if (body.customerIds) await repo.replaceBeatCustomers(tx, id, body.customerIds);
    await audit.record(tx, context, {
      action: "beat.updated",
      entityType: "beat",
      entityId: id,
      branchId: body.branchId ?? before.branchId,
      before: {
        name: before.name,
        salesRepId: before.salesRepId,
        weekdays: before.weekdays,
        isActive: before.isActive,
      },
      after: body,
    });
  });
  return getBeat(context, id);
}

// Visits ------------------------------------------------------------------------------------------

async function visitDtos(database: DbOrTx, rows: readonly repo.VisitRow[]): Promise<VisitDto[]> {
  const customers = new Map(
    (
      await repo.customerRefs(
        database,
        rows.map((row) => row.customerId),
      )
    ).map((row) => [row.id, row]),
  );
  const reps = new Map(
    (
      await repo.userRefs(
        database,
        rows.map((row) => row.salesRepId),
      )
    ).map((row) => [row.id, row]),
  );
  const beatIds = [...new Set(rows.flatMap((row) => (row.beatId ? [row.beatId] : [])))];
  const beatNames = new Map<string, string>();
  for (const id of beatIds) {
    const beat = await repo.findBeat(database, id);
    if (beat) beatNames.set(id, beat.name);
  }
  const orders = new Map(
    (
      await repo.ordersByIds(
        database,
        rows.map((row) => row.salesOrderId),
      )
    ).map((row) => [row.id, row]),
  );
  const payments = new Map(
    (
      await repo.paymentsByIds(
        database,
        rows.map((row) => row.paymentId),
      )
    ).map((row) => [row.id, row]),
  );
  const pins = new Map(
    (
      await repo.defaultAddresses(
        database,
        rows.map((row) => row.customerId),
      )
    ).flatMap((address) => {
      const location = (address.address as { location?: GeoPoint }).location;
      return location ? [[address.customerId, location] as const] : [];
    }),
  );
  return rows.map((row) => {
    const customer = customers.get(row.customerId);
    const pin = pins.get(row.customerId);
    const order = row.salesOrderId ? orders.get(row.salesOrderId) : undefined;
    const payment = row.paymentId ? payments.get(row.paymentId) : undefined;
    return {
      id: row.id,
      customer: {
        id: row.customerId,
        code: customer?.code ?? "",
        name: customer?.legalName ?? customer?.name ?? "",
      },
      beat: row.beatId ? { id: row.beatId, name: beatNames.get(row.beatId) ?? "" } : null,
      salesRep: { id: row.salesRepId, name: reps.get(row.salesRepId)?.name ?? "" },
      outcome: row.outcome,
      location: row.location ?? null,
      distanceM: row.location && pin ? Math.round(distanceMetres(row.location, pin)) : null,
      note: row.note,
      salesOrder: order
        ? { id: order.id, number: order.number, totalPaisa: order.totalPaisa }
        : null,
      payment: payment
        ? { id: payment.id, number: payment.number, amountPaisa: payment.amountPaisa }
        : null,
      businessDate: row.businessDate,
      visitedAt: row.visitedAt.toISOString(),
    };
  });
}

/** B2B-06: the rep records a visit where they stand (idempotent on its id). */
export async function recordVisit(
  context: AuthedContext,
  body: VisitBody,
): Promise<{ visit: VisitDto; created: boolean }> {
  const existing = await repo.findVisit(db, body.id);
  if (existing) {
    if (existing.customerId !== body.customerId || existing.salesRepId !== context.actor.id) {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "A different visit has this id");
    }
    const [dto] = await visitDtos(db, [existing]);
    if (!dto) throw notFound("Visit");
    return { visit: dto, created: false };
  }
  const now = new Date();
  await db.transaction(async (tx) => {
    const [customer] = await repo.activeCustomers(tx, [body.customerId]);
    if (!customer) {
      throw new AppError("VALIDATION_FAILED", "Check the highlighted fields", [
        { path: "customerId", message: "Choose an active customer" },
      ]);
    }
    const beat = body.beatId ? await visibleBeat(context, tx, body.beatId) : null;
    const company = await repo.findBusiness(tx, body.customerId);
    const branchId = beat?.branchId ?? company?.branchId ?? context.branchId;
    if (!branchId) {
      throw new AppError("VALIDATION_FAILED", "Check the highlighted fields", [
        { path: "beatId", message: "Name the beat, or work from a branch" },
      ]);
    }
    if (!inScope(context, branchId)) throw notFound("Branch");
    const [order] = await repo.ordersByIds(tx, [body.salesOrderId]);
    if (body.salesOrderId && order?.customerId !== body.customerId) {
      throw new AppError("VALIDATION_FAILED", "Check the highlighted fields", [
        { path: "salesOrderId", message: "This is not an order of the customer" },
      ]);
    }
    const [payment] = await repo.paymentsByIds(tx, [body.paymentId]);
    if (body.paymentId && payment?.customerId !== body.customerId) {
      throw new AppError("VALIDATION_FAILED", "Check the highlighted fields", [
        { path: "paymentId", message: "This is not a payment of the customer" },
      ]);
    }
    await repo.insertVisit(tx, {
      id: body.id,
      branchId,
      salesRepId: context.actor.id,
      customerId: body.customerId,
      beatId: body.beatId,
      outcome: body.outcome,
      location: body.location,
      note: body.note,
      salesOrderId: body.salesOrderId,
      paymentId: body.paymentId,
      businessDate: businessDateOf(now),
      visitedAt: now,
    });
    await audit.record(tx, context, {
      action: "visit.recorded",
      entityType: "visit",
      entityId: body.id,
      branchId,
      after: {
        customerId: body.customerId,
        beatId: body.beatId,
        outcome: body.outcome,
        located: body.location !== null,
        salesOrderId: body.salesOrderId,
        paymentId: body.paymentId,
      },
    });
  });
  const row = await repo.findVisit(db, body.id);
  if (!row) throw notFound("Visit");
  const [dto] = await visitDtos(db, [row]);
  if (!dto) throw notFound("Visit");
  return { visit: dto, created: true };
}

export async function listVisits(
  context: AuthedContext,
  query: VisitQuery,
): Promise<{ rows: VisitDto[]; total: number }> {
  const conditions: (SQL | undefined)[] = [branchFilter(context, beatVisits.branchId)];
  if (ownOnly(context)) conditions.push(eq(beatVisits.salesRepId, context.actor.id));
  if (query.salesRepId) conditions.push(eq(beatVisits.salesRepId, query.salesRepId));
  if (query.customerId) conditions.push(eq(beatVisits.customerId, query.customerId));
  if (query.beatId) conditions.push(eq(beatVisits.beatId, query.beatId));
  if (query.from) conditions.push(gte(beatVisits.businessDate, query.from));
  if (query.to) conditions.push(lte(beatVisits.businessDate, query.to));
  const { rows, total } = await repo.listVisits(
    db,
    and(...conditions),
    [query.sort.direction === "asc" ? asc(beatVisits.visitedAt) : desc(beatVisits.visitedAt)],
    pageWindow(query),
  );
  return { rows: await visitDtos(db, rows), total };
}

/** B2B-06: the rep's beats for the day, each stop with what it owes and the last visit. */
export async function fieldDay(context: AuthedContext, date?: string): Promise<FieldDayDto> {
  const day = date ?? businessDateOf(new Date());
  const weekday = weekdayName(day);
  const today = businessDateOf(new Date());
  const beatsToday = (await repo.beatsOfRep(db, context.actor.id)).filter(
    (beat) => beat.weekdays.includes(weekday) && inScope(context, beat.branchId),
  );
  const stops = await repo.beatStops(
    db,
    beatsToday.map((beat) => beat.id),
  );
  const customerIds = stops.map((stop) => stop.id);
  const owed = new Map(
    (await repo.dueOf(db, customerIds, today)).map((row) => [
      row.customerId,
      { outstanding: Number(row.outstandingPaisa), overdue: Number(row.overduePaisa) },
    ]),
  );
  const last = new Map(
    (await repo.lastVisits(db, customerIds)).map((row) => [row.customerId, row]),
  );
  const visited = new Set(
    (await repo.visitsOn(db, context.actor.id, day)).map((row) => row.customerId),
  );
  const addresses = new Map(
    (await repo.defaultAddresses(db, customerIds)).map((address) => [
      address.customerId,
      address.address as unknown as StoreAddress,
    ]),
  );
  return {
    date: day,
    weekday,
    beats: beatsToday.map((beat) => ({
      id: beat.id,
      name: beat.name,
      stops: stops
        .filter((stop) => stop.beatId === beat.id)
        .map((stop) => {
          const previous = last.get(stop.id);
          return {
            position: stop.position,
            customer: {
              id: stop.id,
              code: stop.code,
              name: stop.legalName ?? stop.name,
              phone: stop.phone,
            },
            address: addresses.get(stop.id) ?? null,
            outstandingPaisa: owed.get(stop.id)?.outstanding ?? 0,
            overduePaisa: owed.get(stop.id)?.overdue ?? 0,
            lastVisit: previous
              ? { at: previous.visitedAt.toISOString(), outcome: previous.outcome }
              : null,
            visitedToday: visited.has(stop.id),
          };
        }),
    })),
  };
}

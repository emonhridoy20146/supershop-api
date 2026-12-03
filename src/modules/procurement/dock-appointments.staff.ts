/** Staff side of delivery appointments (SUP-16): branch-scoped wrappers. */
import type {
  DockAppointmentDto,
  DockSlot,
  dockAppointmentListQuerySchema,
  staffBookDockAppointmentBodySchema,
} from "@supershop/shared";
import type { z } from "zod";
import { db } from "../../db/client";
import { notFound } from "../../lib/errors";
import type { AuthedContext } from "../../lib/request-context";
import { assertBranchInScope, isBranchVisible } from "../inventory/scope";
import { requireActiveSupplier } from "../suppliers/suppliers.service";
import * as dock from "./dock-appointments.service";

export function slots(context: AuthedContext, branchId: string, date: string): Promise<DockSlot[]> {
  assertBranchInScope(context, branchId);
  return dock.slots(branchId, date);
}

export function list(
  context: AuthedContext,
  query: z.output<typeof dockAppointmentListQuerySchema>,
): Promise<{ rows: DockAppointmentDto[]; total: number }> {
  if (query.branchId) assertBranchInScope(context, query.branchId);
  return dock.listIn(db, dock.scopeOf(context), query);
}

export async function get(context: AuthedContext, id: string): Promise<DockAppointmentDto> {
  const row = await dock.findAppointment(db, id);
  if (!row || !isBranchVisible(context, row.branchId)) throw notFound("Delivery appointment");
  return dock.one(db, row);
}

export async function book(
  context: AuthedContext,
  body: z.output<typeof staffBookDockAppointmentBodySchema>,
): Promise<{ appointment: DockAppointmentDto; created: boolean }> {
  assertBranchInScope(context, body.branchId);
  await requireActiveSupplier(db, body.supplierId);
  const { supplierId, ...rest } = body;
  const { appointment, created } = await dock.book(context, supplierId, rest);
  return { appointment: await dock.one(db, appointment), created };
}

export async function setStatus(
  context: AuthedContext,
  id: string,
  status: "arrived" | "completed" | "no_show",
): Promise<DockAppointmentDto> {
  const row = await dock.setStatus(context, id, status, (candidate) =>
    isBranchVisible(context, candidate.branchId),
  );
  return dock.one(db, row);
}

export async function cancel(
  context: AuthedContext,
  id: string,
  reason: string,
): Promise<DockAppointmentDto> {
  const row = await dock.cancel(context, id, reason, (candidate) =>
    isBranchVisible(context, candidate.branchId),
  );
  return dock.one(db, row);
}

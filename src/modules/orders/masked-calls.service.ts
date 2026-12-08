/**
 * ONL-29 (D-210): masked calling. A rider (or a picker asking about a substitute) asks the API to
 * call the customer; the voice provider rings them, then the customer, both seeing the shop's
 * virtual number. A customer ringing the virtual number back is put through to the rider of their
 * order while it is out (and for a grace period after delivery), else to the branch. Only the
 * call's facts are kept, never the numbers.
 */
import {
  BUSINESS_RULES,
  CONFLICT_REASONS,
  MASKED_CALLS_PER_HOUR,
  MASKED_CALL_FINAL_STATUSES,
  normalizeBdPhone,
  type MaskedCallDto,
  type MaskedCallStatus,
  type VoiceInboundAnswerDto,
  type VoiceWebhookBody,
} from "@supershop/shared";
import { db } from "../../db/client";
import { conflictError, notFound, ruleError } from "../../lib/errors";
import { newId } from "../../lib/ids";
import { logger } from "../../lib/logger";
import type { AuthedContext } from "../../lib/request-context";
import { systemContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import { findUser } from "../auth/auth.repository";
import { isBranchVisible } from "../inventory/scope";
import { findBranches } from "../org/branches.repository";
import { getSetting } from "../org/settings.service";
import * as repository from "./masked-calls.repository";
import type { MaskedCallRow } from "./masked-calls.repository";
import * as ordersRepository from "./orders.repository";
import type { OrderRow } from "./orders.repository";
import { voiceProvider, VoiceUnavailableError } from "./voice-provider";

const MS_PER_MINUTE = 60_000;
const MS_PER_HOUR = 3_600_000;
/** The longest grace a branch may set (`online.maskedCallGraceMinutes`). */
const MAX_GRACE_MINUTES = 240;
const RIDER_STATUSES: ReadonlySet<string> = new Set(["packed", "out_for_delivery"]);

function toDto(call: MaskedCallRow, staffName: string | null): MaskedCallDto {
  return {
    id: call.id,
    orderId: call.orderId,
    direction: call.direction,
    status: call.status,
    caller: call.staffId && staffName ? { id: call.staffId, name: staffName } : null,
    virtualNumber: call.virtualNumber,
    durationSeconds: call.durationSeconds,
    failureReason: call.failureReason,
    requestedAt: call.requestedAt.toISOString(),
    endedAt: call.endedAt?.toISOString() ?? null,
  };
}

async function visibleOrder(context: AuthedContext, id: string): Promise<OrderRow> {
  const order = await ordersRepository.findOrder(db, id);
  if (!order || !isBranchVisible(context, order.branchId)) throw notFound("Online order");
  return order;
}

async function withinGrace(order: OrderRow, now: Date): Promise<boolean> {
  if (order.status !== "delivered" || !order.deliveredAt) return false;
  const minutes = await getSetting("online.maskedCallGraceMinutes", order.branchId);
  return now.getTime() - order.deliveredAt.getTime() <= minutes * MS_PER_MINUTE;
}

/** Why this person may not call this order's customer now, if they may not. */
async function callProblem(
  context: AuthedContext,
  order: OrderRow,
  now: Date,
): Promise<string | null> {
  const { actor } = context;
  if (actor.isOwner || actor.permissions.has("order.manage")) return null;
  if (order.status === "picking" && actor.permissions.has("order.pick")) return null;
  if (order.assignedTo !== actor.id)
    return "Only the order's rider or picker can call the customer";
  if (RIDER_STATUSES.has(order.status) || (await withinGrace(order, now))) return null;
  return "The order is not with you now";
}

/** Starts a masked call to the order's customer; the provider rings the caller first. */
export async function start(
  context: AuthedContext,
  orderId: string,
  callId: string,
  now = new Date(),
): Promise<MaskedCallDto> {
  const existing = await repository.findCall(db, callId);
  if (existing) {
    if (existing.orderId !== orderId || existing.staffId !== context.actor.id) {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "This id was used for another call");
    }
    return toDto(existing, null);
  }
  const order = await visibleOrder(context, orderId);
  const problem = await callProblem(context, order, now);
  if (problem) throw ruleError(BUSINESS_RULES.MASKED_CALL_NOT_ALLOWED, problem);
  const recent = await repository.countRecent(
    db,
    orderId,
    context.actor.id,
    new Date(now.getTime() - MS_PER_HOUR),
  );
  if (recent >= MASKED_CALLS_PER_HOUR) {
    throw ruleError(
      BUSINESS_RULES.MASKED_CALL_NOT_ALLOWED,
      `At most ${MASKED_CALLS_PER_HOUR} calls an hour for one order`,
    );
  }
  const [branch] = await findBranches(db, [order.branchId]);
  const virtualNumber = await getSetting("online.maskedCallNumber", order.branchId);
  const provider = voiceProvider();
  if (!provider || !virtualNumber) {
    throw ruleError(
      BUSINESS_RULES.MASKED_CALL_UNAVAILABLE,
      "Calls through the shop are not set up: call the branch",
      { branchPhone: branch?.phone ?? null },
    );
  }
  const caller = await findUser(db, context.actor.id);
  if (!caller?.phone) {
    throw ruleError(
      BUSINESS_RULES.MASKED_CALL_UNAVAILABLE,
      "Add your mobile number to your account to call customers",
    );
  }
  await db.transaction(async (tx) => {
    await repository.insertCall(tx, {
      id: callId,
      orderId,
      branchId: order.branchId,
      direction: "to_customer",
      staffId: context.actor.id,
      virtualNumber,
      requestedAt: now,
    });
    await audit.record(tx, context, {
      action: "order.masked_call",
      entityType: "order",
      entityId: orderId,
      branchId: order.branchId,
      after: { number: order.number, callId },
    });
  });
  // Outside the transaction: a provider call never holds a database transaction open.
  try {
    const { providerRef } = await provider.bridge({
      reference: callId,
      from: caller.phone,
      to: order.contactPhone,
      callerId: virtualNumber,
      maxSeconds: await getSetting("online.maskedCallMaxSeconds", order.branchId),
    });
    await repository.updateCall(db, callId, { providerRef, status: "ringing" });
  } catch (error) {
    if (!(error instanceof VoiceUnavailableError)) throw error;
    await repository.updateCall(db, callId, {
      status: "failed",
      failureReason: error.message,
      endedAt: new Date(),
    });
    throw ruleError(
      BUSINESS_RULES.MASKED_CALL_UNAVAILABLE,
      "The call could not be placed: try again or call the branch",
      { branchPhone: branch?.phone ?? null, callId },
    );
  }
  const call = await repository.findCall(db, callId);
  if (!call) throw notFound("Call");
  return toDto(call, caller.name);
}

/** The order's calls, newest first (for disputes: who called, when, how long). */
export async function list(context: AuthedContext, orderId: string): Promise<MaskedCallDto[]> {
  await visibleOrder(context, orderId);
  const rows = await repository.callsOf(db, orderId);
  return rows.map((row) => toDto(row.call, row.staffName));
}

const isFinal = (status: MaskedCallStatus) => MASKED_CALL_FINAL_STATUSES.includes(status);

/** WEBHOOK (signature checked by the route): a call changed state, or a customer rang. */
export async function handleWebhook(
  body: VoiceWebhookBody,
  now = new Date(),
): Promise<{ status: string } | VoiceInboundAnswerDto> {
  if (body.event === "status") {
    const call = await repository.findCall(db, body.reference).catch(() => undefined);
    if (!call) return { status: "unknown" };
    if (isFinal(call.status)) return { status: call.status };
    await repository.updateCall(db, call.id, {
      status: body.status,
      ...(body.providerRef ? { providerRef: body.providerRef } : {}),
      ...(body.durationSeconds === undefined ? {} : { durationSeconds: body.durationSeconds }),
      ...(isFinal(body.status) ? { endedAt: now } : {}),
    });
    return { status: body.status };
  }
  return inbound(body, now);
}

/** A customer rang the virtual number: put them through to the rider of their order. */
async function inbound(
  body: Extract<VoiceWebhookBody, { event: "inbound" }>,
  now: Date,
): Promise<VoiceInboundAnswerDto> {
  const from = normalizeBdPhone(body.from);
  const to = normalizeBdPhone(body.to);
  const noOne: VoiceInboundAnswerDto = {
    connectTo: null,
    reference: null,
    maxSeconds: 0,
    message: "This number connects you to your delivery rider. Please call the shop.",
  };
  if (!from || !to) return noOne;
  const candidates = await repository.reachableOrdersOf(
    db,
    from,
    new Date(now.getTime() - MAX_GRACE_MINUTES * MS_PER_MINUTE),
  );
  const order = await candidates.reduce<Promise<OrderRow | null>>(async (prev, candidate) => {
    const found = await prev;
    if (found) return found;
    const number = await getSetting("online.maskedCallNumber", candidate.branchId);
    if (!number || normalizeBdPhone(number) !== to) return null;
    const reachable =
      candidate.status === "out_for_delivery" || (await withinGrace(candidate, now));
    return reachable ? candidate : null;
  }, Promise.resolve(null));
  if (!order) return noOne;
  const rider = order.assignedTo ? await findUser(db, order.assignedTo) : undefined;
  const [branch] = await findBranches(db, [order.branchId]);
  const connectTo = rider?.phone ?? branch?.phone ?? null;
  if (!connectTo) return noOne;
  const id = newId();
  await db.transaction(async (tx) => {
    await repository.insertCall(tx, {
      id,
      orderId: order.id,
      branchId: order.branchId,
      direction: "from_customer",
      staffId: rider?.phone ? rider.id : null,
      virtualNumber: to,
      providerRef: body.providerRef ?? null,
      requestedAt: now,
    });
    await audit.record(tx, systemContext(`voice-inbound-${id}`), {
      action: "order.masked_call",
      entityType: "order",
      entityId: order.id,
      branchId: order.branchId,
      after: { number: order.number, callId: id, direction: "from_customer" },
    });
  });
  logger.info({ callId: id, orderId: order.id }, "masked call put through");
  return {
    connectTo,
    reference: id,
    maxSeconds: await getSetting("online.maskedCallMaxSeconds", order.branchId),
    message: rider?.phone ? null : "Connecting you to the shop.",
  };
}

/** ONL-29: the number the customer's tracking page offers while the order is out. */
export async function riderCallNumber(order: OrderRow): Promise<string | null> {
  if (order.status !== "out_for_delivery" || order.fulfilment !== "delivery") return null;
  if (!voiceProvider()) return null;
  return getSetting("online.maskedCallNumber", order.branchId);
}

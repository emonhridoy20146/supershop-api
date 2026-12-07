/**
 * INT-05 (task 7.16, D-183): outbound webhooks. An endpoint subscribes to events (audited
 * actions, see `WEBHOOK_EVENT_PERMISSIONS`), optionally for some branches; its signing secret is
 * shown when created or rotated and kept encrypted. Deliveries come from the outbox written with
 * the change itself; the `webhook-deliver` job sends them with retries (1 min … 24 h), gives up
 * after the last, and switches an endpoint off when deliveries keep giving up. An endpoint only
 * receives what the person who set it up may still see.
 */
import { randomBytes } from "node:crypto";
import {
  AUDIT_ACTIONS,
  CONFLICT_REASONS,
  type createWebhookBodySchema,
  type Permission,
  type updateWebhookBodySchema,
  WEBHOOK_DISABLE_AFTER,
  WEBHOOK_EVENT_PERMISSIONS,
  WEBHOOK_EVENTS,
  WEBHOOK_RETRY_MINUTES,
  type WebhookDeliveryDto,
  type webhookDeliveryListQuerySchema,
  type WebhookDeliveryStatus,
  type WebhookDto,
  type WebhookEvent,
  type webhookListQuerySchema,
  type WebhookWithSecretDto,
} from "@supershop/shared";
import type { z } from "zod";
import { db } from "../../db/client";
import { AppError, conflictError, forbidden, notFound } from "../../lib/errors";
import { newId } from "../../lib/ids";
import { likePattern, pageWindow } from "../../lib/pagination";
import { type AuthedContext, systemContext } from "../../lib/request-context";
import { seal, unseal } from "../../lib/secret-box";
import * as audit from "../audit/audit.service";
import { notify } from "../notifications/notify";
import { loadAccess } from "../users/access.service";
import * as repository from "./webhooks.repository";
import { refusalOf, send } from "./webhook-sender";

const SECRET_PURPOSE = "webhook-secret";
const SECRET_BYTES = 32;
const SECRET_PREFIX = "whsec_";
const MINUTE_MS = 60_000;
/** A rotated-out secret still signs (as a second signature) for a day. */
const PREVIOUS_SECRET_MS = 24 * 60 * MINUTE_MS;
const CLAIM_BATCH = 50;
/** Rounds of `CLAIM_BATCH` per job run. */
const MAX_ROUNDS = 10;
/** A claimed delivery is not picked again for this long, should the worker die mid-send. */
const LEASE_MS = 5 * MINUTE_MS;
const PING_EVENT = "ping";

const newSecret = () => `${SECRET_PREFIX}${randomBytes(SECRET_BYTES).toString("base64url")}`;
const isoOrNull = (value: unknown): string | null =>
  value === null || value === undefined ? null : new Date(String(value)).toISOString();

function dto(row: Record<string, unknown>): WebhookDto {
  return {
    id: String(row.id),
    name: String(row.name),
    url: String(row.url),
    events: row.events as WebhookEvent[],
    branches: row.branches as { id: string; name: string }[] | null,
    isActive: row.is_active === true,
    disabledReason: row.disabled_reason === null ? null : String(row.disabled_reason),
    failureStreak: Number(row.failure_streak),
    secretRotatedAt: new Date(String(row.secret_rotated_at)).toISOString(),
    lastDeliveryAt: isoOrNull(row.last_delivery_at),
    pending: Number(row.pending ?? 0),
    createdBy: { id: String(row.created_by), name: String(row.created_name) },
    createdAt: new Date(String(row.created_at)).toISOString(),
    updatedAt: new Date(String(row.updated_at)).toISOString(),
  };
}

function deliveryDto(row: Record<string, unknown>): WebhookDeliveryDto {
  return {
    id: String(row.id),
    event: String(row.event) as WebhookEvent,
    status: String(row.status) as WebhookDeliveryStatus,
    attempts: Number(row.attempts),
    nextAttemptAt: isoOrNull(row.next_attempt_at),
    lastStatusCode: row.last_status_code === null ? null : Number(row.last_status_code),
    lastError: row.last_error === null ? null : String(row.last_error),
    lastDurationMs: row.last_duration_ms === null ? null : Number(row.last_duration_ms),
    deliveredAt: isoOrNull(row.delivered_at),
    createdAt: new Date(String(row.created_at)).toISOString(),
    payload: row.payload,
  };
}

/** The event catalogue for the set-up screen. */
export function events(): { key: WebhookEvent; label: string; permission: Permission }[] {
  return WEBHOOK_EVENTS.map((key) => ({
    key,
    label: AUDIT_ACTIONS[key],
    permission: WEBHOOK_EVENT_PERMISSIONS[key],
  }));
}

export async function get(id: string): Promise<WebhookDto> {
  const row = await repository.findEndpoint(db, id);
  if (!row) throw notFound("Webhook");
  return dto(row);
}

export async function list(
  query: z.output<typeof webhookListQuerySchema>,
): Promise<{ rows: WebhookDto[]; total: number }> {
  const { rows, total } = await repository.listEndpoints(
    db,
    { status: query.status, search: query.q ? likePattern(query.q) : undefined },
    { sort: query.sort, ...pageWindow(query) },
  );
  return { rows: rows.map(dto), total };
}

function assertMayReceive(context: AuthedContext, chosen: readonly WebhookEvent[]): void {
  const missing = [...new Set(chosen.map((event) => WEBHOOK_EVENT_PERMISSIONS[event]))].filter(
    (permission) => !context.actor.permissions.has(permission),
  );
  if (missing.length > 0) {
    throw forbidden("You can only subscribe to events you may see yourself", { missing });
  }
}

async function assertReachable(url: string): Promise<void> {
  const refusal = await refusalOf(url).catch(() => "The address does not resolve");
  if (refusal) {
    throw new AppError("VALIDATION_FAILED", "Check the highlighted fields", [
      { path: "body.url", message: refusal },
    ]);
  }
}

function assertBranchesInScope(context: AuthedContext, branchIds: readonly string[] | null): void {
  const scope = context.actor.branchIds;
  if (branchIds && scope !== "all" && branchIds.some((branchId) => !scope.has(branchId))) {
    throw forbidden("You can only limit a webhook to branches you work in");
  }
}

export async function create(
  context: AuthedContext,
  body: z.output<typeof createWebhookBodySchema>,
): Promise<WebhookWithSecretDto> {
  if (await repository.findEndpointRow(db, body.id)) {
    throw conflictError(CONFLICT_REASONS.DUPLICATE, "This webhook was already added");
  }
  const chosen = [...new Set(body.events)];
  assertMayReceive(context, chosen);
  assertBranchesInScope(context, body.branchIds);
  await assertReachable(body.url);
  const secret = newSecret();
  await db.transaction(async (tx) => {
    await repository.insertEndpoint(tx, {
      id: body.id,
      name: body.name,
      url: body.url,
      events: chosen,
      branchIds: body.branchIds,
      secretEnc: seal(SECRET_PURPOSE, secret),
      isActive: body.isActive,
      createdBy: context.actor.id,
    });
    await audit.record(tx, context, {
      action: "webhook.created",
      entityType: "webhook",
      entityId: body.id,
      branchId: null,
      after: { name: body.name, url: body.url, events: chosen, branchIds: body.branchIds },
    });
  });
  return { ...(await get(body.id)), secret };
}

export async function update(
  context: AuthedContext,
  id: string,
  body: z.output<typeof updateWebhookBodySchema>,
): Promise<WebhookDto> {
  if (body.events) assertMayReceive(context, body.events);
  if (body.branchIds !== undefined) assertBranchesInScope(context, body.branchIds);
  if (body.url) await assertReachable(body.url);
  await db.transaction(async (tx) => {
    const endpoint = await repository.lockEndpoint(tx, id);
    if (!endpoint) throw notFound("Webhook");
    const set = {
      ...(body.name !== undefined ? { name: body.name } : {}),
      ...(body.url !== undefined ? { url: body.url } : {}),
      ...(body.events !== undefined ? { events: [...new Set(body.events)] } : {}),
      ...(body.branchIds !== undefined ? { branchIds: body.branchIds } : {}),
      ...(body.isActive !== undefined ? { isActive: body.isActive } : {}),
      // Switching it back on clears why the system switched it off.
      ...(body.isActive === true ? { disabledReason: null, failureStreak: 0 } : {}),
    };
    await repository.updateEndpoint(tx, id, set);
    await audit.record(tx, context, {
      action: "webhook.updated",
      entityType: "webhook",
      entityId: id,
      branchId: null,
      before: {
        name: endpoint.name,
        url: endpoint.url,
        events: endpoint.events,
        branchIds: endpoint.branchIds,
        isActive: endpoint.isActive,
      },
      after: body,
    });
  });
  return get(id);
}

export async function rotateSecret(
  context: AuthedContext,
  id: string,
): Promise<WebhookWithSecretDto> {
  const secret = newSecret();
  await db.transaction(async (tx) => {
    const endpoint = await repository.lockEndpoint(tx, id);
    if (!endpoint) throw notFound("Webhook");
    const now = new Date();
    await repository.updateEndpoint(tx, id, {
      secretEnc: seal(SECRET_PURPOSE, secret),
      previousSecretEnc: endpoint.secretEnc,
      previousSecretUntil: new Date(now.getTime() + PREVIOUS_SECRET_MS),
      secretRotatedAt: now,
    });
    await audit.record(tx, context, {
      action: "webhook.secret_rotated",
      entityType: "webhook",
      entityId: id,
      branchId: null,
      after: { previousValidUntil: new Date(now.getTime() + PREVIOUS_SECRET_MS) },
    });
  });
  return { ...(await get(id)), secret };
}

export async function deliveries(
  id: string,
  query: z.output<typeof webhookDeliveryListQuerySchema>,
): Promise<{ rows: WebhookDeliveryDto[]; total: number }> {
  if (!(await repository.findEndpointRow(db, id))) throw notFound("Webhook");
  const { rows, total } = await repository.listDeliveries(
    db,
    id,
    { status: query.status, event: query.event },
    { direction: query.sort.direction, ...pageWindow(query) },
  );
  return { rows: rows.map(deliveryDto), total };
}

async function deliveryOf(endpointId: string, id: string): Promise<WebhookDeliveryDto> {
  const row = await repository.findDelivery(db, endpointId, id);
  if (!row) throw notFound("Delivery");
  return deliveryDto({
    id: row.id,
    event: row.event,
    status: row.status,
    attempts: row.attempts,
    next_attempt_at: row.nextAttemptAt,
    last_status_code: row.lastStatusCode,
    last_error: row.lastError,
    last_duration_ms: row.lastDurationMs,
    delivered_at: row.deliveredAt,
    created_at: row.createdAt,
    payload: row.payload,
  });
}

/** Sends a `ping` to the endpoint now and answers with how it went. */
export async function test(context: AuthedContext, id: string): Promise<WebhookDeliveryDto> {
  const endpoint = await repository.findEndpointRow(db, id);
  if (!endpoint) throw notFound("Webhook");
  const deliveryId = newId();
  const now = new Date();
  await db.transaction(async (tx) => {
    await repository.insertDelivery(tx, {
      id: deliveryId,
      endpointId: id,
      event: PING_EVENT,
      payload: {
        id: deliveryId,
        event: PING_EVENT,
        occurredAt: now.toISOString(),
        branchId: null,
        entity: { type: "webhook", id },
        data: { message: "Test delivery from SuperShop" },
      },
      nextAttemptAt: now,
    });
    await audit.record(tx, context, {
      action: "webhook.tested",
      entityType: "webhook",
      entityId: id,
      branchId: null,
      after: { deliveryId },
    });
  });
  await deliverDue({ onlyId: deliveryId, force: true });
  return deliveryOf(id, deliveryId);
}

/** Queues a delivery again from its first attempt (after the receiver was fixed). */
export async function redeliver(
  context: AuthedContext,
  endpointId: string,
  id: string,
): Promise<WebhookDeliveryDto> {
  await db.transaction(async (tx) => {
    const delivery = await repository.findDelivery(tx, endpointId, id);
    if (!delivery) throw notFound("Delivery");
    if (delivery.status === "pending") {
      throw conflictError(CONFLICT_REASONS.INVALID_STATE, "This delivery is still queued");
    }
    await repository.settleDelivery(tx, id, {
      status: "pending",
      attempts: 0,
      nextAttemptAt: new Date(),
      lastError: null,
      lastStatusCode: null,
    });
    await audit.record(tx, context, {
      action: "webhook.redelivered",
      entityType: "webhook",
      entityId: endpointId,
      branchId: null,
      before: { deliveryId: id, status: delivery.status, attempts: delivery.attempts },
      after: { status: "pending" },
    });
  });
  return deliveryOf(endpointId, id);
}

/** Whether the endpoint's owner may still see this event (null = may; else why not). */
type Gate = (endpoint: repository.EndpointRow, event: string) => Promise<string | null>;

function accessGate(): Gate {
  const cache = new Map<string, Promise<ReadonlySet<Permission> | null>>();
  const permissionsOf = (userId: string) => {
    const known = cache.get(userId);
    if (known) return known;
    const loaded = repository
      .findUser(db, userId)
      .then(async (user) => (user?.isActive ? (await loadAccess(user)).permissions : null));
    cache.set(userId, loaded);
    return loaded;
  };
  return async (endpoint, event) => {
    if (event === PING_EVENT) return null;
    const permissions = await permissionsOf(endpoint.createdBy);
    if (!permissions) return "The person who set up this webhook is no longer active";
    const needed = WEBHOOK_EVENT_PERMISSIONS[event as WebhookEvent] as Permission | undefined;
    return needed && permissions.has(needed)
      ? null
      : "The person who set up this webhook may no longer see this event";
  };
}

async function disableEndpoint(endpoint: repository.EndpointRow): Promise<void> {
  const reason = `Switched off after ${String(WEBHOOK_DISABLE_AFTER)} deliveries in a row failed`;
  await db.transaction(async (tx) => {
    await repository.updateEndpoint(tx, endpoint.id, { isActive: false, disabledReason: reason });
    await audit.record(tx, systemContext(newId()), {
      action: "webhook.disabled",
      entityType: "webhook",
      entityId: endpoint.id,
      branchId: null,
      before: { isActive: true },
      after: { isActive: false },
      reason,
    });
    await notify(tx, {
      audience: { userId: endpoint.createdBy },
      branchId: null,
      type: "webhook.disabled",
      title: `Webhook "${endpoint.name}" was switched off`,
      body: reason,
      link: `/settings/webhooks/${endpoint.id}`,
      data: { webhookId: endpoint.id },
    });
  });
}

async function whyNotSend(
  endpoint: repository.EndpointRow,
  event: string,
  gate: Gate,
  force: boolean,
): Promise<string | null> {
  if (!endpoint.isActive && !force) return "The endpoint is switched off";
  return gate(endpoint, event);
}

async function deliverOne(
  delivery: repository.DeliveryRow,
  gate: Gate,
  force: boolean,
): Promise<WebhookDeliveryStatus> {
  const endpoint = await repository.findEndpointRow(db, delivery.endpointId);
  const blocked = endpoint
    ? await whyNotSend(endpoint, delivery.event, gate, force)
    : "The endpoint no longer exists";
  if (!endpoint || blocked) {
    await repository.settleDelivery(db, delivery.id, {
      status: "gave_up",
      nextAttemptAt: null,
      lastError: blocked,
    });
    return "gave_up";
  }
  const now = new Date();
  const lapsing =
    endpoint.previousSecretEnc && endpoint.previousSecretUntil && endpoint.previousSecretUntil > now
      ? [unseal(SECRET_PURPOSE, endpoint.previousSecretEnc)]
      : [];
  const result = await send(
    {
      url: endpoint.url,
      deliveryId: delivery.id,
      event: delivery.event,
      body: JSON.stringify(delivery.payload),
      secrets: [unseal(SECRET_PURPOSE, endpoint.secretEnc), ...lapsing],
    },
    now,
  );
  const attempts = delivery.attempts + 1;
  const outcome = {
    attempts,
    lastStatusCode: result.statusCode,
    lastError: result.error,
    lastDurationMs: result.durationMs,
  };
  if (result.ok) {
    await repository.settleDelivery(db, delivery.id, {
      ...outcome,
      status: "delivered",
      deliveredAt: new Date(),
      nextAttemptAt: null,
    });
    if (endpoint.failureStreak > 0) {
      await repository.updateEndpoint(db, endpoint.id, { failureStreak: 0 });
    }
    return "delivered";
  }
  const waitMinutes = WEBHOOK_RETRY_MINUTES[attempts - 1];
  if (waitMinutes !== undefined && delivery.event !== PING_EVENT) {
    await repository.settleDelivery(db, delivery.id, {
      ...outcome,
      status: "failed",
      nextAttemptAt: new Date(Date.now() + waitMinutes * MINUTE_MS),
    });
    return "failed";
  }
  await repository.settleDelivery(db, delivery.id, {
    ...outcome,
    status: "gave_up",
    nextAttemptAt: null,
  });
  if (delivery.event === PING_EVENT) return "gave_up";
  const streak = endpoint.failureStreak + 1;
  await repository.updateEndpoint(db, endpoint.id, { failureStreak: streak });
  if (streak >= WEBHOOK_DISABLE_AFTER && endpoint.isActive) await disableEndpoint(endpoint);
  return "gave_up";
}

/** The `webhook-deliver` job: sends every due delivery (up to 500 a run). */
export async function deliverDue(
  options: { readonly onlyId?: string; readonly force?: boolean } = {},
): Promise<{ delivered: number; failed: number; gaveUp: number }> {
  const gate = accessGate();
  const tally = { delivered: 0, failed: 0, gaveUp: 0 };
  const key: Readonly<Record<WebhookDeliveryStatus, keyof typeof tally | null>> = {
    delivered: "delivered",
    failed: "failed",
    gave_up: "gaveUp",
    pending: null,
  };
  const round = async (left: number): Promise<void> => {
    if (left === 0) return;
    const claimed = await db.transaction((tx) =>
      repository.claimDue(tx, {
        limit: CLAIM_BATCH,
        leaseMs: LEASE_MS,
        ...(options.onlyId ? { onlyId: options.onlyId } : {}),
      }),
    );
    const results = await Promise.all(
      claimed.map((delivery) => deliverOne(delivery, gate, options.force === true)),
    );
    results.forEach((status) => {
      const field = key[status];
      if (field) tally[field] += 1;
    });
    if (claimed.length === CLAIM_BATCH) await round(left - 1);
  };
  await round(MAX_ROUNDS);
  return tally;
}

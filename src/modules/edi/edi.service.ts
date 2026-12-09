/**
 * Supplier EDI (SRM-12, task 7.E15, D-213).
 *
 * - Connections (`supplier.edi.manage`): one a supplier, acting as one of its portal users. The
 *   EDI key (`sse_…`, shown once, stored hashed) authenticates the supplier's system; the signing
 *   secret (encrypted) signs what we push. Both can be rotated; a connection is switched off
 *   with a reason, never deleted.
 * - Inbound: order responses, despatch advice and invoices, as JSON or EDIFACT. Each message is
 *   processed once per connection and reference (a retried interchange gets the first outcome
 *   back), through the same portal services and permissions a person would use, and logged
 *   with the exact payload — accepted with the document it made, or rejected with the reason.
 * - Outbound: messages written by the outbox are pushed by the `edi-deliver` job (signed like
 *   webhooks, retried 1 minute … 24 hours, then given up with a notice to purchasing) or pulled by
 *   the supplier and acknowledged.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import {
  CONFLICT_REASONS,
  EDI_KEY_PREFIX,
  EDIFACT_CONTENT_TYPE,
  WEBHOOK_RETRY_MINUTES,
  createAsnBodySchema,
  respondPurchaseOrderBodySchema,
  submitSupplierInvoiceBodySchema,
  type EdiConnectionCredentialsDto,
  type EdiConnectionDto,
  type EdiInboundResultDto,
  type EdiMessageDetailDto,
  type EdiMessageDto,
  type EdiOutboxMessageDto,
  type Permission,
  type acknowledgeEdiMessageBodySchema,
  type createEdiConnectionBodySchema,
  type ediConnectionListQuerySchema,
  type ediMessageListQuerySchema,
  type ediOutboxQuerySchema,
  type updateEdiConnectionBodySchema,
} from "@supershop/shared";
import { sql } from "drizzle-orm";
import type { z } from "zod";
import { db } from "../../db/client";
import { AppError, conflictError, forbidden, notFound } from "../../lib/errors";
import type { Defined } from "../../lib/objects";
import { newId } from "../../lib/ids";
import { pageWindow } from "../../lib/pagination";
import type { Actor, AuthedContext } from "../../lib/request-context";
import { seal, unseal } from "../../lib/secret-box";
import * as audit from "../audit/audit.service";
import { findUser } from "../auth/auth.repository";
import { lineVariants } from "../inventory/scope";
import { notify } from "../notifications/notify";
import { refusalOf, send } from "../platform/webhook-sender";
import { recordInvoice } from "../purchasing/supplier-bills.service";
import * as ordersRepository from "../purchasing/purchase-orders.repository";
import { createAsn, respond } from "../supplier-portal/collaboration.service";
import { findSupplier } from "../suppliers/suppliers.repository";
import { loadAccess } from "../users/access.service";
import {
  EdiDocumentError,
  fromEdifact,
  fromJson,
  type InboundDocument,
  type LineRef,
  type ParsedMessage,
} from "./edi-documents";
import * as repository from "./edi.repository";

const SIGNING_PURPOSE = "edi-signing";
const LOOKUP_LENGTH = 8;
const SECRET_BYTES = 30;
const SIGNING_SECRET_BYTES = 32;
const LOOKUP_START = EDI_KEY_PREFIX.length;
const ALPHANUMERIC = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
const MINUTE_MS = 60_000;
/** A claimed message is not claimed again for this long. */
const LEASE_MINUTES = 5;
const LEASE_MS = LEASE_MINUTES * MINUTE_MS;
/** Errors from 500 up are ours, not the document's. */
const SERVER_ERROR = 500;
const CLAIM_BATCH = 100;
const MAX_ROUNDS = 5;
const MAX_ERROR = 500;
const NOTE_MAX = 1000;

/**
 * `sse_` + 8 letters or digits + `_` + 40 base64url characters. Matches
 * "sse_AbCd1234_" followed by 40 such characters; rejects "ssk_…" API keys.
 * https://regex101.com/?regex=%5Esse_%5BA-Za-z0-9%5D%7B8%7D_%5BA-Za-z0-9_-%5D%7B40%7D%24
 */
const EDI_KEY_PATTERN = /^sse_[A-Za-z0-9]{8}_[A-Za-z0-9_-]{40}$/;

const hashKey = (key: string): string => createHash("sha256").update(key).digest("hex");

function newKey(): { key: string; lookup: string; hash: string } {
  const lookup = [...randomBytes(LOOKUP_LENGTH)]
    .map((byte) => ALPHANUMERIC.charAt(byte % ALPHANUMERIC.length))
    .join("");
  const key = `${EDI_KEY_PREFIX}${lookup}_${randomBytes(SECRET_BYTES).toString("base64url")}`;
  return { key, lookup, hash: hashKey(key) };
}

const newSigningSecret = (): string => randomBytes(SIGNING_SECRET_BYTES).toString("base64url");

function invalid(path: string, message: string): AppError {
  return new AppError("VALIDATION_FAILED", "Check the highlighted fields", [{ path, message }]);
}

const iso = (value: Date | null): string | null => value?.toISOString() ?? null;
const sortOf = (sort: { field: string; direction: "asc" | "desc" }) =>
  `${sort.direction === "desc" ? "-" : ""}${sort.field}`;

// ---------------------------------------------------------------------------------------------
// Connections

function connectionDto(
  row: repository.ConnectionListed,
  backlog: { pending: number; failed: number; gaveUp: number } | undefined,
): EdiConnectionDto {
  return {
    id: row.id,
    supplier: { id: row.supplierId, code: row.supplierCode, name: row.supplierName },
    actingUser: { id: row.actingUserId, name: row.actingUserName, isActive: row.actingUserActive },
    format: row.format,
    partnerId: row.partnerId,
    ourId: row.ourId,
    outboundUrl: row.outboundUrl,
    mode: row.outboundUrl ? "push" : "pull",
    sendPrices: row.sendPrices,
    allowedIps: row.allowedIps,
    keyPrefix: `${EDI_KEY_PREFIX}${row.keyLookup}_…`,
    keyRotatedAt: row.keyRotatedAt.toISOString(),
    isActive: row.isActive,
    disabledReason: row.disabledReason,
    lastInboundAt: iso(row.lastInboundAt),
    lastOutboundAt: iso(row.lastOutboundAt),
    backlog: backlog ?? { pending: 0, failed: 0, gaveUp: 0 },
    createdBy: { id: row.createdBy, name: row.createdByName },
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function getConnection(id: string): Promise<EdiConnectionDto> {
  const row = await repository.findListed(db, id);
  if (!row) throw notFound("EDI connection");
  const backlog = await repository.backlogOf(db, [row.id]);
  return connectionDto(row, backlog.get(row.id));
}

export async function listConnections(
  query: z.output<typeof ediConnectionListQuerySchema>,
): Promise<{ rows: EdiConnectionDto[]; total: number }> {
  const { rows, total } = await repository.listConnections(
    db,
    {
      status: query.status,
      ...(query.supplierId ? { supplierId: query.supplierId } : {}),
      ...(query.q ? { q: query.q } : {}),
    },
    { ...pageWindow(query), sort: sortOf(query.sort) },
  );
  const backlog = await repository.backlogOf(
    db,
    rows.map((row) => row.id),
  );
  return { rows: rows.map((row) => connectionDto(row, backlog.get(row.id))), total };
}

/** The acting user must be an active portal user of the same supplier. */
async function assertActingUser(supplierId: string, userId: string): Promise<void> {
  const user = await findUser(db, userId);
  if (!user || user.type !== "supplier" || user.supplierId !== supplierId || !user.isActive) {
    throw invalid("actingUserId", "Choose an active portal user of this supplier");
  }
}

async function assertReachable(url: string | null): Promise<void> {
  if (url === null) return;
  const refusal = await refusalOf(url);
  if (refusal) throw invalid("outboundUrl", refusal);
}

const publicFields = (row: {
  format: string;
  partnerId: string;
  ourId: string | null;
  outboundUrl: string | null;
  sendPrices: boolean;
  allowedIps: readonly string[];
  actingUserId: string;
  isActive: boolean;
}) => ({
  format: row.format,
  partnerId: row.partnerId,
  ourId: row.ourId,
  outboundUrl: row.outboundUrl,
  sendPrices: row.sendPrices,
  allowedIps: row.allowedIps,
  actingUserId: row.actingUserId,
  isActive: row.isActive,
});

export async function createConnection(
  context: AuthedContext,
  body: z.output<typeof createEdiConnectionBodySchema>,
): Promise<EdiConnectionCredentialsDto> {
  if (await repository.findConnection(db, body.id)) {
    throw conflictError(CONFLICT_REASONS.DUPLICATE, "This EDI connection already exists");
  }
  const supplier = await findSupplier(db, body.supplierId);
  if (!supplier?.isActive) throw invalid("supplierId", "Choose an active supplier");
  await assertActingUser(body.supplierId, body.actingUserId);
  await assertReachable(body.outboundUrl);
  const key = newKey();
  const signingSecret = newSigningSecret();
  await db.transaction(async (tx) => {
    if (await repository.connectionOfSupplier(tx, body.supplierId)) {
      throw conflictError(
        CONFLICT_REASONS.DUPLICATE,
        `${supplier.name} already has an EDI connection; change that one instead`,
      );
    }
    const row = {
      id: body.id,
      supplierId: body.supplierId,
      actingUserId: body.actingUserId,
      format: body.format,
      partnerId: body.partnerId,
      ourId: body.ourId,
      outboundUrl: body.outboundUrl,
      sendPrices: body.sendPrices,
      allowedIps: body.allowedIps,
      keyLookup: key.lookup,
      keyHash: key.hash,
      secretEnc: seal(SIGNING_PURPOSE, signingSecret),
      createdBy: context.actor.id,
    };
    await repository.insertConnection(tx, row);
    await audit.record(tx, context, {
      action: "edi_connection.created",
      entityType: "edi_connection",
      entityId: body.id,
      branchId: null,
      after: { supplierId: body.supplierId, ...publicFields({ ...row, isActive: true }) },
    });
  });
  return { connection: await getConnection(body.id), key: key.key, signingSecret };
}

export async function updateConnection(
  context: AuthedContext,
  id: string,
  body: z.output<typeof updateEdiConnectionBodySchema>,
): Promise<EdiConnectionDto> {
  const current = await repository.findConnection(db, id);
  if (!current) throw notFound("EDI connection");
  if (body.actingUserId !== undefined)
    await assertActingUser(current.supplierId, body.actingUserId);
  if (body.outboundUrl !== undefined) await assertReachable(body.outboundUrl);
  await db.transaction(async (tx) => {
    const before = await repository.lockConnection(tx, id);
    if (!before) throw notFound("EDI connection");
    const { reason, ...sent } = body;
    // Members not sent are dropped; null (clear the value) is kept.
    const changes = Object.fromEntries(
      Object.entries(sent).filter(([, value]) => value !== undefined),
    ) as Defined<typeof sent>;
    const next = { ...before, ...changes };
    await repository.updateConnection(tx, id, {
      ...changes,
      disabledReason: next.isActive ? null : (reason ?? before.disabledReason),
    });
    const wasPush = before.outboundUrl !== null;
    const isPush = next.outboundUrl !== null;
    if (wasPush !== isPush) await repository.reschedulePending(tx, id, isPush ? new Date() : null);
    await audit.record(tx, context, {
      action: "edi_connection.updated",
      entityType: "edi_connection",
      entityId: id,
      branchId: null,
      before: publicFields(before),
      after: publicFields(next),
      reason: reason ?? null,
    });
  });
  return getConnection(id);
}

export async function rotateKey(
  context: AuthedContext,
  id: string,
): Promise<EdiConnectionCredentialsDto> {
  const key = newKey();
  await db.transaction(async (tx) => {
    const connection = await repository.lockConnection(tx, id);
    if (!connection) throw notFound("EDI connection");
    await repository.updateConnection(tx, id, {
      keyLookup: key.lookup,
      keyHash: key.hash,
      keyRotatedAt: new Date(),
    });
    await audit.record(tx, context, {
      action: "edi_connection.key_rotated",
      entityType: "edi_connection",
      entityId: id,
      branchId: null,
      after: { keyPrefix: `${EDI_KEY_PREFIX}${key.lookup}_…` },
    });
  });
  return { connection: await getConnection(id), key: key.key };
}

export async function rotateSecret(
  context: AuthedContext,
  id: string,
): Promise<EdiConnectionCredentialsDto> {
  const signingSecret = newSigningSecret();
  await db.transaction(async (tx) => {
    const connection = await repository.lockConnection(tx, id);
    if (!connection) throw notFound("EDI connection");
    await repository.updateConnection(tx, id, {
      secretEnc: seal(SIGNING_PURPOSE, signingSecret),
    });
    await audit.record(tx, context, {
      action: "edi_connection.secret_rotated",
      entityType: "edi_connection",
      entityId: id,
      branchId: null,
    });
  });
  return { connection: await getConnection(id), signingSecret };
}

// ---------------------------------------------------------------------------------------------
// Messages

const ENTITY_TYPES = new Set(["purchase_order", "asn", "supplier_invoice", "goods_receipt"]);

async function messageDtos(rows: readonly repository.MessageRow[]): Promise<EdiMessageDto[]> {
  const supplierIds = [...new Set(rows.map((row) => row.supplierId))];
  const suppliers = new Map(
    await Promise.all(supplierIds.map(async (id) => [id, await findSupplier(db, id)] as const)),
  );
  return rows.map((row) => {
    const supplier = suppliers.get(row.supplierId);
    return {
      id: row.id,
      connectionId: row.connectionId,
      supplier: { id: row.supplierId, code: supplier?.code ?? "", name: supplier?.name ?? "" },
      direction: row.direction,
      // A message that could not be read has no type; it is listed as what it claimed, if anything.
      documentType: row.documentType ?? (row.direction === "in" ? "invoice" : "order"),
      format: row.format,
      controlRef: row.controlRef,
      partnerDocumentNo: row.partnerDocumentNo,
      status: row.status,
      entity:
        row.entityType && row.entityId && ENTITY_TYPES.has(row.entityType)
          ? {
              type: row.entityType as NonNullable<EdiMessageDto["entity"]>["type"],
              id: row.entityId,
              number: row.entityNumber,
            }
          : null,
      purchaseOrderId: row.purchaseOrderId,
      error: row.error,
      attempts: row.attempts,
      lastStatusCode: row.lastStatusCode,
      nextAttemptAt: iso(row.nextAttemptAt),
      deliveredAt: iso(row.deliveredAt),
      acknowledgedAt: iso(row.acknowledgedAt),
      acknowledgementRef: row.acknowledgementRef,
      createdAt: row.createdAt.toISOString(),
    };
  });
}

function visibleMessage(context: AuthedContext, row: repository.MessageRow): boolean {
  const { branchIds } = context.actor;
  return branchIds === "all" || row.branchId === null || branchIds.has(row.branchId);
}

export async function listMessages(
  context: AuthedContext,
  query: z.output<typeof ediMessageListQuerySchema>,
): Promise<{ rows: EdiMessageDto[]; total: number }> {
  const { rows, total } = await repository.listMessages(
    db,
    {
      ...(query.connectionId ? { connectionId: query.connectionId } : {}),
      ...(query.supplierId ? { supplierId: query.supplierId } : {}),
      ...(query.direction ? { direction: query.direction } : {}),
      ...(query.documentType ? { documentType: query.documentType } : {}),
      ...(query.status ? { status: query.status } : {}),
      ...(query.purchaseOrderId ? { purchaseOrderId: query.purchaseOrderId } : {}),
      ...(query.q ? { q: query.q } : {}),
      branchIds: context.actor.branchIds,
    },
    { ...pageWindow(query), sort: sortOf(query.sort) },
  );
  return { rows: await messageDtos(rows), total };
}

export async function getMessage(context: AuthedContext, id: string): Promise<EdiMessageDetailDto> {
  const row = await repository.findMessage(db, id);
  if (!row || !visibleMessage(context, row)) throw notFound("EDI message");
  const [dto] = await messageDtos([row]);
  if (!dto) throw notFound("EDI message");
  return { ...dto, payload: row.payload };
}

/** Queues an outbound message again (after a fix on the supplier's side). */
export async function resend(context: AuthedContext, id: string): Promise<EdiMessageDetailDto> {
  await db.transaction(async (tx) => {
    const row = await repository.lockMessage(tx, id);
    if (!row || !visibleMessage(context, row)) throw notFound("EDI message");
    if (row.direction !== "out") {
      throw conflictError(CONFLICT_REASONS.INVALID_STATE, "Only messages we send can be resent");
    }
    if (row.status === "pending") {
      throw conflictError(CONFLICT_REASONS.INVALID_STATE, "This message is still waiting to go");
    }
    const connection = await repository.findConnection(tx, row.connectionId);
    if (!connection?.isActive) {
      throw conflictError(CONFLICT_REASONS.INVALID_STATE, "The EDI connection is switched off");
    }
    await repository.updateMessage(tx, id, {
      status: "pending",
      attempts: 0,
      error: null,
      acknowledgedAt: null,
      acknowledgementRef: null,
      nextAttemptAt: connection.outboundUrl ? new Date() : null,
    });
    await audit.record(tx, context, {
      action: "edi_message.resent",
      entityType: "edi_message",
      entityId: id,
      branchId: row.branchId,
      before: { status: row.status },
      after: { status: "pending" },
    });
  });
  return getMessage(context, id);
}

// ---------------------------------------------------------------------------------------------
// Delivery (push)

type Outcome = "delivered" | "failed" | "gave_up" | "held";

async function deliverOne(message: repository.MessageRow): Promise<Outcome> {
  const connection = await repository.findConnection(db, message.connectionId);
  if (!connection?.isActive || !connection.outboundUrl) {
    // Switched off or now pulled: the message waits, unscheduled.
    await repository.updateMessage(db, message.id, { nextAttemptAt: null });
    return "held";
  }
  const result = await send({
    url: connection.outboundUrl,
    deliveryId: message.id,
    event: `edi.${message.documentType ?? "order"}`,
    body: message.payload,
    secrets: [unseal(SIGNING_PURPOSE, connection.secretEnc)],
    contentType: message.format === "edifact" ? EDIFACT_CONTENT_TYPE : "application/json",
  });
  const attempts = message.attempts + 1;
  const outcome = {
    attempts,
    lastStatusCode: result.statusCode,
    error: result.error?.slice(0, MAX_ERROR) ?? null,
  };
  if (result.ok) {
    await repository.updateMessage(db, message.id, {
      ...outcome,
      status: "delivered",
      deliveredAt: new Date(),
      nextAttemptAt: null,
    });
    return "delivered";
  }
  const waitMinutes = WEBHOOK_RETRY_MINUTES[attempts - 1];
  if (waitMinutes !== undefined) {
    await repository.updateMessage(db, message.id, {
      ...outcome,
      status: "failed",
      nextAttemptAt: new Date(Date.now() + waitMinutes * MINUTE_MS),
    });
    return "failed";
  }
  await db.transaction(async (tx) => {
    await repository.updateMessage(tx, message.id, {
      ...outcome,
      status: "gave_up",
      nextAttemptAt: null,
    });
    await notify(tx, {
      audience: { roleKey: "purchaser" },
      branchId: message.branchId,
      type: "edi.delivery_failed",
      title: [
        "EDI",
        message.documentType ?? "message",
        message.entityNumber,
        "could not be sent to the supplier",
      ]
        .filter(Boolean)
        .join(" "),
      body: outcome.error,
      link: `/purchasing/edi/messages/${message.id}`,
      data: { ediMessageId: message.id, purchaseOrderId: message.purchaseOrderId },
    });
  });
  return "gave_up";
}

/** The `edi-deliver` job: pushes every due outbound message (up to 500 a run). */
export async function deliverDue(
  options: { readonly onlyId?: string } = {},
): Promise<{ delivered: number; failed: number; gaveUp: number }> {
  const tally = { delivered: 0, failed: 0, gaveUp: 0 };
  const field: Readonly<Record<Outcome, keyof typeof tally | null>> = {
    delivered: "delivered",
    failed: "failed",
    gave_up: "gaveUp",
    held: null,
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
    const outcomes = await Promise.all(claimed.map((message) => deliverOne(message)));
    outcomes.forEach((outcome) => {
      const key = field[outcome];
      if (key) tally[key] += 1;
    });
    if (claimed.length === CLAIM_BATCH) await round(left - 1);
  };
  await round(MAX_ROUNDS);
  return tally;
}

// ---------------------------------------------------------------------------------------------
// The supplier's side

export interface EdiPartner {
  readonly connection: repository.ConnectionRow;
  readonly actor: Actor;
}

function sameHash(left: string, right: string): boolean {
  const a = Buffer.from(left, "hex");
  const b = Buffer.from(right, "hex");
  return a.length === b.length && timingSafeEqual(a, b);
}

export function looksLikeEdiKey(token: string): boolean {
  return token.startsWith(EDI_KEY_PREFIX);
}

/**
 * The connection and the portal user behind an EDI key, or null (answer 401): unknown or wrong
 * keys, a switched-off connection, an address outside its list, or a supplier or user no longer
 * active.
 */
export async function authenticateEdiKey(
  token: string,
  ip: string | null,
): Promise<EdiPartner | null> {
  if (!EDI_KEY_PATTERN.test(token)) return null;
  const connection = await repository.findByLookup(
    db,
    token.slice(LOOKUP_START, LOOKUP_START + LOOKUP_LENGTH),
  );
  if (!connection || !sameHash(hashKey(token), connection.keyHash)) return null;
  if (!connection.isActive) return null;
  if (connection.allowedIps.length > 0 && (ip === null || !connection.allowedIps.includes(ip))) {
    return null;
  }
  const [user, supplier] = await Promise.all([
    findUser(db, connection.actingUserId),
    findSupplier(db, connection.supplierId),
  ]);
  if (!user?.isActive || user.type !== "supplier" || user.supplierId !== connection.supplierId) {
    return null;
  }
  if (!supplier?.isActive) return null;
  const access = await loadAccess(user);
  return {
    connection,
    actor: {
      id: user.id,
      type: "supplier",
      name: `${user.name} (EDI)`,
      roleKeys: access.roles.map((role) => role.key),
      permissions: access.permissions,
      isOwner: false,
      branchIds: access.branchIds,
      sessionId: connection.id,
    },
  };
}

/** What each inbound document needs the acting user to hold, as in the portal. */
const NEEDS: Readonly<Record<InboundDocument["type"], Permission>> = {
  order_response: "supplier_portal.respond",
  asn: "supplier_portal.asn",
  invoice: "supplier_portal.finance",
};

interface Applied {
  readonly entity: NonNullable<EdiMessageDto["entity"]>;
  readonly branchId: string;
  readonly purchaseOrderId: string;
}

function problemsOf(error: AppError): string {
  const details = Array.isArray(error.details)
    ? error.details
        .map((detail: unknown) =>
          typeof detail === "object" && detail !== null && "message" in detail
            ? `${"path" in detail ? String(detail.path) : ""}: ${String(detail.message)}`
            : "",
        )
        .filter(Boolean)
    : [];
  return [error.message, ...details].join(" — ").slice(0, MAX_ERROR);
}

function parsedOrFail<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (parsed.success) return parsed.data;
  throw new EdiDocumentError(
    parsed.error.issues
      .map((issue) => `${issue.path.join(".") || "document"}: ${issue.message}`)
      .join("; "),
  );
}

async function orderOf(supplierId: string, number: string) {
  const order = await repository.orderByNumber(db, supplierId, number);
  if (!order) throw new EdiDocumentError(`Purchase order ${number} is not one of yours`);
  return order;
}

/** Matches inbound lines to the order's lines: by line number, else GTIN, else SKU. */
async function lineResolver(orderId: string) {
  const items = await ordersRepository.orderItems(db, orderId);
  const variantIds = items.map((item) => item.variantId);
  const [variants, gtins] = await Promise.all([
    lineVariants(db, variantIds),
    repository.gtinsOf(db, variantIds),
  ]);
  return (ref: LineRef, position: number) => {
    const candidates =
      [
        ref.lineNo === null ? [] : items.filter((item) => item.lineNo === ref.lineNo),
        ref.gtin === null ? [] : items.filter((item) => gtins.get(item.variantId) === ref.gtin),
        ref.sku === null
          ? []
          : items.filter((item) => variants.get(item.variantId)?.sku === ref.sku),
      ].find((found) => found.length > 0) ?? [];
    const [item] = candidates;
    if (!item || candidates.length > 1) {
      const named = ref.lineNo ?? ref.gtin ?? ref.sku ?? "?";
      throw new EdiDocumentError(
        candidates.length > 1
          ? `Line ${String(position)} (${String(named)}) matches more than one order line: send RFF+LI`
          : `Line ${String(position)} (${String(named)}) is not on the order`,
      );
    }
    return item;
  };
}

async function applyOrderResponse(
  context: AuthedContext,
  supplierId: string,
  document: Extract<InboundDocument, { type: "order_response" }>,
): Promise<Applied> {
  const order = await orderOf(supplierId, document.orderNumber);
  const resolve = await lineResolver(order.id);
  const body = parsedOrFail(respondPurchaseOrderBodySchema, {
    response: document.response,
    note: document.note,
    expectedDate: document.expectedDate,
    // Lines that only echo the order change nothing and are left out.
    lines: document.lines
      .map((line, index) => ({ line, item: resolve(line, index + 1) }))
      .filter(
        ({ line, item }) =>
          (line.qtyMilli !== null && line.qtyMilli !== item.qtyMilli) ||
          (line.costPaisa !== null && line.costPaisa !== item.costPaisa),
      )
      .map(({ line, item }) => ({
        itemId: item.id,
        qtyMilli: line.qtyMilli !== null && line.qtyMilli !== item.qtyMilli ? line.qtyMilli : null,
        costPaisa:
          line.costPaisa !== null && line.costPaisa !== item.costPaisa ? line.costPaisa : null,
      })),
  });
  await respond(context, order.id, body);
  return {
    entity: { type: "purchase_order", id: order.id, number: order.number },
    branchId: order.branchId,
    purchaseOrderId: order.id,
  };
}

async function applyAsn(
  context: AuthedContext,
  supplierId: string,
  document: Extract<InboundDocument, { type: "asn" }>,
): Promise<Applied> {
  const order = await orderOf(supplierId, document.orderNumber);
  const resolve = await lineResolver(order.id);
  const note = [`EDI despatch advice ${document.despatchNo}`, document.note]
    .filter(Boolean)
    .join(" — ")
    .slice(0, NOTE_MAX);
  const body = parsedOrFail(createAsnBodySchema, {
    id: newId(),
    purchaseOrderId: order.id,
    expectedAt: document.expectedAt,
    vehicleNo: document.vehicleNo,
    note,
    lines: document.lines.map((line, index) => ({
      purchaseOrderItemId: resolve(line, index + 1).id,
      qtyMilli: line.qtyMilli,
      batchNo: line.batchNo,
      expiryDate: line.expiryDate,
    })),
  });
  const asn = await createAsn(context, body);
  return {
    entity: { type: "asn", id: asn.id, number: asn.number },
    branchId: order.branchId,
    purchaseOrderId: order.id,
  };
}

async function applyInvoice(
  context: AuthedContext,
  supplierId: string,
  document: Extract<InboundDocument, { type: "invoice" }>,
): Promise<Applied> {
  const order = await orderOf(supplierId, document.orderNumber);
  const receipts = await repository.postedReceiptsOf(db, order.id);
  const uninvoiced = receipts.filter((candidate) => !candidate.invoiced);
  const onlyUninvoiced = uninvoiced.length === 1 ? uninvoiced[0] : undefined;
  const chosen = document.receiptNumber
    ? receipts.find((candidate) => candidate.number === document.receiptNumber)
    : onlyUninvoiced;
  if (!chosen) {
    throw new EdiDocumentError(
      document.receiptNumber
        ? `Receipt ${document.receiptNumber} is not a posted receipt of order ${document.orderNumber}`
        : `Order ${document.orderNumber} has ${String(uninvoiced.length)} receipts without an invoice: name one with RFF+ALO (receiptNumber)`,
    );
  }
  const body = parsedOrFail(submitSupplierInvoiceBodySchema, {
    id: newId(),
    goodsReceiptId: chosen.id,
    invoiceNo: document.invoiceNo,
    invoiceDate: document.invoiceDate,
    subtotalPaisa: document.subtotalPaisa,
    vatPaisa: document.vatPaisa,
    mushakNo: document.mushakNo,
    fileId: null,
    note: document.note,
  });
  const { invoice } = await recordInvoice(context, supplierId, body, "edi");
  return {
    entity: { type: "supplier_invoice", id: invoice.id, number: invoice.invoiceNo },
    branchId: order.branchId,
    purchaseOrderId: order.id,
  };
}

async function apply(
  context: AuthedContext,
  supplierId: string,
  document: InboundDocument,
): Promise<Applied> {
  if (!context.actor.permissions.has(NEEDS[document.type])) {
    throw forbidden(`The EDI user may not do this in the portal (needs ${NEEDS[document.type]})`);
  }
  if (document.type === "order_response") return applyOrderResponse(context, supplierId, document);
  if (document.type === "asn") return applyAsn(context, supplierId, document);
  return applyInvoice(context, supplierId, document);
}

type Result = EdiInboundResultDto["results"][number];

function resultOf(row: repository.MessageRow, duplicate: boolean): Result {
  return {
    messageId: row.id,
    controlRef: row.controlRef,
    documentType:
      row.documentType === "order_response" ||
      row.documentType === "asn" ||
      row.documentType === "invoice"
        ? row.documentType
        : null,
    status: row.status === "accepted" ? "accepted" : "rejected",
    duplicate,
    entity:
      row.entityType && row.entityId && ENTITY_TYPES.has(row.entityType)
        ? {
            type: row.entityType as NonNullable<EdiMessageDto["entity"]>["type"],
            id: row.entityId,
            number: row.entityNumber,
          }
        : null,
    error: row.error,
  };
}

async function takeMessage(
  context: AuthedContext,
  connection: repository.ConnectionRow,
  message: ParsedMessage,
  payload: string,
): Promise<Result> {
  return db.transaction(async (lockTx) => {
    // One reference is processed once, even when the supplier retries at the same moment.
    await lockTx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${`edi:${connection.id}:${message.controlRef}`}, 0))`,
    );
    const earlier = await repository.findInbound(lockTx, connection.id, message.controlRef);
    if (earlier) return resultOf(earlier, true);
    const base = {
      id: newId(),
      connectionId: connection.id,
      supplierId: connection.supplierId,
      direction: "in" as const,
      documentType: message.documentType,
      format: connection.format,
      controlRef: message.controlRef,
      partnerDocumentNo: message.partnerDocumentNo,
      payload,
    };
    const outcome = await (async () => {
      if (!message.document) return { error: message.error ?? "The message could not be read" };
      try {
        return { applied: await apply(context, connection.supplierId, message.document) };
      } catch (error) {
        if (error instanceof EdiDocumentError) return { error: error.message.slice(0, MAX_ERROR) };
        if (error instanceof AppError && error.status < SERVER_ERROR)
          return { error: problemsOf(error) };
        throw error;
      }
    })();
    const row: repository.NewMessage =
      "applied" in outcome && outcome.applied
        ? {
            ...base,
            status: "accepted",
            branchId: outcome.applied.branchId,
            purchaseOrderId: outcome.applied.purchaseOrderId,
            entityType: outcome.applied.entity.type,
            entityId: outcome.applied.entity.id,
            entityNumber: outcome.applied.entity.number,
          }
        : {
            ...base,
            status: "rejected",
            error: "error" in outcome ? (outcome.error ?? null) : null,
          };
    await repository.insertMessage(lockTx, row);
    const [stored] = await Promise.all([repository.findMessage(lockTx, row.id ?? "")]);
    if (!stored) throw notFound("EDI message");
    return resultOf(stored, false);
  });
}

/** One message per JSON document; one per UNH message of an EDIFACT interchange. */
function messagesOf(
  connection: repository.ConnectionRow,
  body: unknown,
): { messages: ParsedMessage[]; payloads: string[] } {
  if (connection.format === "json") {
    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      return {
        messages: [
          {
            controlRef: `unread-${newId()}`,
            documentType: null,
            partnerDocumentNo: null,
            document: null,
            error: "This connection takes JSON documents (Content-Type: application/json)",
          },
        ],
        payloads: [typeof body === "string" ? body : JSON.stringify(body ?? null)],
      };
    }
    const message = fromJson(body);
    return {
      messages: [{ ...message, controlRef: message.controlRef || `unread-${newId()}` }],
      payloads: [JSON.stringify(body)],
    };
  }
  const raw = typeof body === "string" ? body : "";
  try {
    const { messages } = fromEdifact(raw, connection);
    // Each message is logged with the whole interchange it came in.
    return { messages, payloads: messages.map(() => raw) };
  } catch (error) {
    if (!(error instanceof EdiDocumentError)) throw error;
    return {
      messages: [
        {
          controlRef: `unread-${newId()}`,
          documentType: null,
          partnerDocumentNo: null,
          document: null,
          error:
            raw === ""
              ? `This connection takes EDIFACT (Content-Type: ${EDIFACT_CONTENT_TYPE})`
              : error.message,
        },
      ],
      payloads: [raw === "" ? JSON.stringify(body ?? null) : raw],
    };
  }
}

export async function receive(
  context: AuthedContext,
  partner: EdiPartner,
  body: unknown,
): Promise<EdiInboundResultDto> {
  const { connection } = partner;
  const { messages, payloads } = messagesOf(connection, body);
  // In order: a response, then its despatch advice, then its invoice may share an interchange.
  const results = await messages.reduce<Promise<Result[]>>(async (done, message, index) => {
    const earlier = await done;
    return [...earlier, await takeMessage(context, connection, message, payloads[index] ?? "")];
  }, Promise.resolve([]));
  await repository.updateConnection(db, connection.id, { lastInboundAt: new Date() });
  return { results };
}

export async function pull(
  partner: EdiPartner,
  query: z.output<typeof ediOutboxQuerySchema>,
): Promise<EdiOutboxMessageDto[]> {
  const rows = await repository.outbox(db, partner.connection.id, {
    unacknowledgedOnly: query.status === "unacknowledged",
    limit: query.limit,
  });
  const now = new Date();
  // Pulled counts as delivered; a pushed message keeps its own delivery time.
  await Promise.all(
    rows
      .filter((row) => row.status === "pending" || row.status === "failed")
      .map((row) =>
        repository.updateMessage(db, row.id, {
          status: "delivered",
          deliveredAt: now,
          nextAttemptAt: null,
        }),
      ),
  );
  return rows.map((row) => ({
    id: row.id,
    documentType:
      row.documentType === "order_cancel" || row.documentType === "receipt_advice"
        ? row.documentType
        : "order",
    format: row.format,
    controlRef: row.controlRef,
    createdAt: row.createdAt.toISOString(),
    payload: row.payload,
  }));
}

export async function acknowledge(
  partner: EdiPartner,
  id: string,
  body: z.output<typeof acknowledgeEdiMessageBodySchema>,
): Promise<{ id: string; acknowledgedAt: string }> {
  const row = await repository.findMessage(db, id);
  if (!row || row.connectionId !== partner.connection.id || row.direction !== "out") {
    throw notFound("EDI message");
  }
  const acknowledgedAt = row.acknowledgedAt ?? new Date();
  if (!row.acknowledgedAt) {
    await repository.updateMessage(db, id, {
      status: "acknowledged",
      acknowledgedAt,
      acknowledgementRef: body.reference,
      deliveredAt: row.deliveredAt ?? acknowledgedAt,
      nextAttemptAt: null,
    });
  }
  return { id, acknowledgedAt: acknowledgedAt.toISOString() };
}

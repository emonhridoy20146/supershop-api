/**
 * Push (docs/08 §5–6, D-252): documents a desktop counter created, sent in the order it made
 * them. Each is replayed through the ordinary service (shift, sale, return …) as its cashier, on
 * this counter, dated when it happened (`lib/document-time.ts`), so ledgers, journals, VAT,
 * stock and audit are written exactly as for a sale made online.
 *
 * Idempotency: `sync_inbox` keeps every document id with the hash of its content. A repeated id
 * answers the earlier result (`duplicate`); the same id with other content is refused
 * (`payload_mismatch`). The services are idempotent on the same ids too, so a document whose
 * answer was lost is never applied twice.
 *
 * A sale made offline has happened and is accepted even when a rule would now refuse it; the
 * differences become review flags (`sync_flags`). Only malformed or impossible documents are
 * refused, kept on the counter's "Sync problems" screen and reported to the branch managers.
 */
import { createHash } from "node:crypto";
import {
  BUSINESS_RULES,
  CONFLICT_REASONS,
  customerLabel,
  SYNC_DOCUMENT_TYPES,
  SYNC_FLAG_KIND_LABELS,
  SYNC_FUTURE_TOLERANCE_MS,
  syncDocumentSchema,
  syncSigningInput,
  unsentExportSigningInput,
  type ParsedSyncDocument,
  type Permission,
  type SyncDocumentType,
  type SyncFlagKind,
  type SyncPushDto,
  type SyncPushResultDto,
  type SyncRejectReason,
} from "@supershop/shared";
import { db } from "../../db/client";
import { isPgError, PG_ERROR } from "../../db/errors";
import { replayDocument } from "../../lib/document-time";
import { AppError } from "../../lib/errors";
import { newId } from "../../lib/ids";
import { logger } from "../../lib/logger";
import type { Actor, AuthedContext, RequestContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import * as authRepository from "../auth/auth.repository";
import * as collections from "../credit/collections.service";
import * as customersRepository from "../customers/customers.repository";
import * as customers from "../customers/customers.service";
import { notify } from "../notifications/notify";
import * as overrides from "../overrides/overrides.service";
import * as posEvents from "../pos/pos-events.service";
import * as salesRepository from "../sales/sales.repository";
import * as returns from "../sales/returns.service";
import * as sales from "../sales/sales.service";
import * as shifts from "../shifts/shifts.service";
import { loadAccess } from "../users/access.service";
import { signatureMatches, type DeviceContext } from "./device";
import * as holds from "./holds.service";
import * as syncRepository from "./sync.repository";

/** Each document's minimum permission; a document made without it is accepted and flagged. */
const NEEDS: Readonly<Record<SyncDocumentType, Permission>> = {
  override: "pos.access",
  shift_open: "pos.access",
  cash_movement: "pos.access",
  customer: "customer.create",
  loyalty_enrolment: "customer.create",
  sale: "pos.access",
  sale_return: "sale.return",
  sale_void: "pos.access",
  customer_payment: "credit.collect",
  pos_events: "pos.access",
  shift_close: "pos.access",
  stored_value_release: "pos.access",
};

interface FlagInput {
  readonly kind: SyncFlagKind;
  readonly message: string;
  readonly details: Record<string, unknown>;
}

interface Outcome {
  readonly number: string | null;
  readonly customerId: string | null;
  readonly flags: FlagInput[];
}

class Rejection extends Error {
  constructor(
    readonly reason: SyncRejectReason,
    message: string,
    readonly rule: string | null = null,
  ) {
    super(message);
  }
}

/** One push at a time per counter in this process (the services are idempotent besides). */
const running = new Map<string, Promise<unknown>>();

export async function push(
  device: DeviceContext,
  body: {
    documents: readonly unknown[];
    status: {
      appVersion: string;
      unsentCount: number;
      oldestUnsentAt: string | null;
      clockOffsetMs: number;
      rejectedCount: number;
    };
  },
  request: RequestContext,
): Promise<SyncPushDto> {
  const previous = running.get(device.terminalId) ?? Promise.resolve();
  const run = previous.catch(() => undefined).then(() => pushNow(device, body, request));
  running.set(device.terminalId, run);
  try {
    return await run;
  } finally {
    if (running.get(device.terminalId) === run) running.delete(device.terminalId);
  }
}

async function pushNow(
  device: DeviceContext,
  body: Parameters<typeof push>[1],
  request: RequestContext,
): Promise<SyncPushDto> {
  const received = new Date();
  const results: SyncPushResultDto[] = [];
  let stoppedAt: string | null = null;
  let rejectedNow = 0;
  for (const raw of body.documents) {
    const outcome = await handleOne(device, raw, request, received);
    if (outcome === "stop") {
      stoppedAt = idOf(raw);
      break;
    }
    if (outcome.status === "rejected" && outcome.reason !== "payload_mismatch") rejectedNow++;
    results.push(outcome);
  }
  const terminal = await syncRepository.findTerminal(db, device.terminalId);
  await syncRepository.updateTerminal(db, device.terminalId, {
    lastPushAt: received,
    lastSeenAt: received,
    lastSyncAt: stoppedAt === null ? received : (terminal?.terminal.lastSyncAt ?? null),
    appVersion: body.status.appVersion,
    // What the counter still holds after this push (it reported before sending these).
    unsentCount: Math.max(
      0,
      body.status.unsentCount - results.filter((r) => r.status !== "rejected").length,
    ),
    oldestUnsentAt: body.status.oldestUnsentAt ? new Date(body.status.oldestUnsentAt) : null,
    rejectedCount: body.status.rejectedCount + rejectedNow,
    clockOffsetMs: body.status.clockOffsetMs,
  });
  return { results, stoppedAt, serverTime: new Date().toISOString() };
}

function idOf(raw: unknown): string {
  if (typeof raw === "object" && raw !== null && "id" in raw && typeof raw.id === "string") {
    return raw.id.slice(0, 64);
  }
  return "";
}

function docTypeOf(raw: unknown): SyncDocumentType | null {
  if (typeof raw !== "object" || raw === null || !("docType" in raw)) return null;
  const type = raw.docType;
  return (SYNC_DOCUMENT_TYPES as readonly unknown[]).includes(type)
    ? (type as SyncDocumentType)
    : null;
}

function result(
  id: string,
  docType: SyncDocumentType | null,
  fields: Partial<SyncPushResultDto> & Pick<SyncPushResultDto, "status">,
): SyncPushResultDto {
  return {
    id,
    docType,
    reason: null,
    message: null,
    rule: null,
    number: null,
    customerId: null,
    flags: [],
    ...fields,
  };
}

async function handleOne(
  device: DeviceContext,
  raw: unknown,
  request: RequestContext,
  received: Date,
  /** False for an uploaded export: the file's own signature covered every document. */
  verifySignature = true,
): Promise<SyncPushResultDto | "stop"> {
  const parsed = syncDocumentSchema.safeParse(raw);
  if (!parsed.success) {
    // Malformed: nothing can be stored under an id we cannot trust.
    return result(idOf(raw), docTypeOf(raw), {
      status: "rejected",
      reason: "refused",
      message: parsed.error.issues
        .slice(0, 3)
        .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
        .join("; "),
    });
  }
  const doc = parsed.data;
  const input = raw as {
    id: string;
    docType: string;
    createdAt: string;
    cashierId: string;
    payload: unknown;
  };
  const signing = syncSigningInput(input);
  const payloadHash = createHash("sha256").update(signing).digest("hex");

  const earlier = await syncRepository.findInbox(db, doc.id);
  if (earlier) {
    if (earlier.payloadHash !== payloadHash || earlier.terminalId !== device.terminalId) {
      await alert(device, doc, "payload_mismatch", "Sent again with different content");
      return result(doc.id, doc.docType, {
        status: "rejected",
        reason: "payload_mismatch",
        message: "A document with this id was sent before with different content",
      });
    }
    const stored = earlier.result as Partial<SyncPushResultDto>;
    return result(doc.id, doc.docType, {
      ...stored,
      status: earlier.status === "accepted" ? "duplicate" : "rejected",
    });
  }

  const at = new Date(doc.createdAt);
  let outcome: Outcome;
  try {
    if (verifySignature && !signatureMatches(device.key, signing, doc.signature)) {
      throw new Rejection(
        "bad_signature",
        "The document's signature does not match this counter's key",
      );
    }
    outcome = await apply(device, doc, request, at, received);
  } catch (error) {
    const rejection = asRejection(error);
    if (!rejection) {
      logger.error({ err: error, documentId: doc.id, docType: doc.docType }, "sync push failed");
      return "stop";
    }
    const answer = result(doc.id, doc.docType, {
      status: "rejected",
      reason: rejection.reason,
      message: rejection.message,
      rule: rejection.rule,
    });
    await syncRepository.insertInbox(db, {
      documentId: doc.id,
      terminalId: device.terminalId,
      branchId: device.branchId,
      documentType: doc.docType,
      payloadHash,
      cashierId: (await userExists(doc.cashierId)) ? doc.cashierId : null,
      status: "rejected",
      reason: rejection.reason,
      message: rejection.message,
      result: { ...answer },
      documentAt: at,
      receivedAt: received,
    });
    await alert(device, doc, rejection.reason, rejection.message, rejection.rule);
    return answer;
  }

  // One flag per kind: several notes of the same kind are kept together.
  const byKind = new Map<SyncFlagKind, FlagInput>();
  for (const flag of outcome.flags) {
    const seen = byKind.get(flag.kind);
    byKind.set(
      flag.kind,
      seen
        ? { kind: flag.kind, message: seen.message, details: { ...seen.details, ...flag.details } }
        : flag,
    );
  }
  const merged = [...byKind.values()];
  const flagKinds = merged.map((flag) => flag.kind);
  const answer = result(doc.id, doc.docType, {
    status: "accepted",
    number: outcome.number,
    customerId: outcome.customerId,
    flags: flagKinds,
  });
  await db.transaction(async (tx) => {
    await syncRepository.insertInbox(tx, {
      documentId: doc.id,
      terminalId: device.terminalId,
      branchId: device.branchId,
      documentType: doc.docType,
      payloadHash,
      cashierId: doc.cashierId,
      status: "accepted",
      reason: null,
      message: null,
      result: { ...answer },
      documentAt: at,
      receivedAt: received,
    });
    await syncRepository.insertFlags(
      tx,
      merged.map((flag) => ({
        id: newId(),
        branchId: device.branchId,
        terminalId: device.terminalId,
        documentType: doc.docType,
        documentId: doc.id,
        documentRef: outcome.number,
        cashierId: doc.cashierId,
        kind: flag.kind,
        message: flag.message,
        details: flag.details,
        documentAt: at,
        createdAt: received,
      })),
    );
    const terminal = await syncRepository.lockTerminal(tx, device.terminalId);
    if (terminal && (terminal.lastDocumentAt === null || terminal.lastDocumentAt < at)) {
      await syncRepository.updateTerminal(tx, device.terminalId, { lastDocumentAt: at });
    }
  });
  return answer;
}

async function userExists(id: string): Promise<boolean> {
  return (await authRepository.findUser(db, id)) !== undefined;
}

/** Business refusals become rejections; anything else is transient (the counter retries). */
function asRejection(error: unknown): Rejection | null {
  if (error instanceof Rejection) return error;
  if (
    error instanceof AppError &&
    error.status >= 400 &&
    error.status < 500 &&
    error.status !== 429
  ) {
    const details = (error.details ?? {}) as { rule?: string; reason?: string };
    if (details.rule === BUSINESS_RULES.INVOICE_NUMBER_INVALID) {
      return new Rejection("invoice_number_invalid", error.message, details.rule);
    }
    const fields = Array.isArray(error.details)
      ? (error.details as { path?: string; message?: string }[])
          .slice(0, 3)
          .map((issue) => `${issue.path ?? ""}: ${issue.message ?? ""}`)
          .join("; ")
      : "";
    return new Rejection(
      "refused",
      fields ? `${error.message} (${fields})` : error.message,
      details.rule ?? details.reason ?? error.code,
    );
  }
  if (isPgError(error, PG_ERROR.UNIQUE_VIOLATION, "sale_invoices_pkey")) {
    return new Rejection("invoice_number_taken", "Another sale already has this invoice number");
  }
  return null;
}

/** The branch managers hear of a refused document (docs/08 §5) and it joins the flag queue. */
async function alert(
  device: DeviceContext,
  doc: ParsedSyncDocument,
  reason: SyncRejectReason,
  message: string,
  rule: string | null = null,
): Promise<void> {
  await db.transaction(async (tx) => {
    await syncRepository.insertFlags(tx, [
      {
        id: newId(),
        branchId: device.branchId,
        terminalId: device.terminalId,
        documentType: doc.docType,
        documentId: doc.id,
        documentRef: doc.docType === "sale" ? doc.payload.invoiceNo : null,
        cashierId: (await userExists(doc.cashierId)) ? doc.cashierId : null,
        kind: "rejected",
        message: `${SYNC_FLAG_KIND_LABELS.rejected}: ${message}`,
        details: { reason, rule },
        documentAt: new Date(doc.createdAt),
      },
    ]);
    await audit.record(
      tx,
      {
        requestId: newId(),
        ip: null,
        userAgent: null,
        actor: null,
        branchId: device.branchId,
        terminalId: device.terminalId,
      },
      {
        action: "sync.document_rejected",
        entityType: "sync_document",
        entityId: doc.id,
        branchId: device.branchId,
        actor: null,
        after: { docType: doc.docType, reason, rule, message },
      },
    );
    await notify(tx, {
      audience: { roleKey: "manager" },
      branchId: device.branchId,
      type: "sync.document_rejected",
      title: `Counter ${device.terminalCode}: a ${doc.docType.replace("_", " ")} was refused`,
      body: message,
      link: `/pos/sync-flags?terminalId=${device.terminalId}&status=open`,
      data: { terminalId: device.terminalId, documentId: doc.id, reason },
      key: `sync.document_rejected:${doc.id}`,
    });
  });
}

// ---------------------------------------------------------------------------------------------
// Replaying one document

async function cashierContext(
  device: DeviceContext,
  cashierId: string,
  request: RequestContext,
): Promise<{ context: AuthedContext; flags: FlagInput[] }> {
  const user = await authRepository.findUser(db, cashierId);
  if (!user || user.type !== "staff") {
    throw new Rejection("unknown_user", "The cashier is not a staff member of this business");
  }
  const access = await loadAccess(user);
  const flags: FlagInput[] = [];
  const atBranch = access.branchIds === "all" || access.branchIds.has(device.branchId);
  if (!user.isActive || !atBranch) {
    flags.push({
      kind: "permission_missing",
      message: !user.isActive
        ? `${user.name} was deactivated when this reached the server`
        : `${user.name} no longer works at this branch`,
      details: { userActive: user.isActive, atBranch },
    });
  }
  const actor: Actor = {
    id: user.id,
    type: "staff",
    name: user.name,
    roleKeys: access.roles.map((role) => role.key),
    permissions: access.permissions,
    isOwner: access.isOwner,
    // The document happened at this counter's branch; the services scope to it.
    branchIds: new Set([device.branchId]),
    sessionId: `device:${device.terminalId}`,
  };
  return {
    context: {
      requestId: request.requestId,
      ip: request.ip,
      userAgent: request.userAgent,
      actor,
      branchId: device.branchId,
      terminalId: device.terminalId,
    },
    flags,
  };
}

async function apply(
  device: DeviceContext,
  doc: ParsedSyncDocument,
  request: RequestContext,
  at: Date,
  received: Date,
): Promise<Outcome> {
  const { context, flags } = await cashierContext(device, doc.cashierId, request);
  const needed = NEEDS[doc.docType];
  if (!context.actor.permissions.has(needed)) {
    flags.push({
      kind: "permission_missing",
      message: `${context.actor.name} did not have ${needed}`,
      details: { permission: needed },
    });
  }
  // docs/08 §6: a document dated well ahead of the server, or before the counter's last one.
  if (at.getTime() > received.getTime() + SYNC_FUTURE_TOLERANCE_MS) {
    flags.push({
      kind: "future_time",
      message: "Dated in the future: check the counter's clock",
      details: { documentAt: at.toISOString(), receivedAt: received.toISOString() },
    });
  }
  const terminal = await syncRepository.findTerminal(db, device.terminalId);
  const lastAt = terminal?.terminal.lastDocumentAt ?? null;
  if (lastAt && at.getTime() < lastAt.getTime() - 60_000) {
    flags.push({
      kind: "time_out_of_order",
      message: "Dated before the counter's last document: check the counter's clock",
      details: { documentAt: at.toISOString(), lastDocumentAt: lastAt.toISOString() },
    });
  }

  const notes: Record<string, unknown> = {};
  const replay = (work: () => Promise<Outcome>, invoiceNo?: string) =>
    replayDocument(
      {
        at,
        terminalId: device.terminalId,
        notes,
        ...(invoiceNo ? { invoiceNo } : {}),
        ...(shiftId ? { shiftId } : {}),
        ...(doc.docType === "sale" && doc.payload.holds ? { holds: doc.payload.holds } : {}),
      },
      work,
    );
  const mapped = await customerMap(doc);
  const invoiceNo = doc.docType === "sale" ? doc.payload.invoiceNo : undefined;
  const shiftId =
    doc.docType === "sale" || doc.docType === "sale_return" || doc.docType === "sale_void"
      ? doc.payload.shiftId
      : doc.docType === "cash_movement" || doc.docType === "shift_close"
        ? doc.payload.shiftId
        : undefined;
  const outcome = await replay(async () => {
    switch (doc.docType) {
      case "override": {
        const done = await overrides.recordOffline(context, doc.payload, at);
        const own: FlagInput[] = [
          {
            kind: "approval_offline",
            message: `${done.override.approvedBy.name} approved ${doc.payload.type.replace("_", " ")} with a ${doc.payload.method === "card" ? "supervisor card" : "PIN"} offline`,
            details: {
              overrideId: doc.payload.id,
              type: doc.payload.type,
              method: doc.payload.method,
            },
          },
        ];
        if (!done.allowed) {
          own.push({
            kind: "permission_missing",
            message: `${done.override.approvedBy.name} may not approve this here`,
            details: { approverId: doc.payload.approverId, type: doc.payload.type },
          });
        }
        return { number: null, customerId: null, flags: own };
      }
      case "shift_open": {
        if (doc.payload.terminalId && doc.payload.terminalId !== device.terminalId) {
          throw new Rejection("wrong_terminal", "The shift names another counter");
        }
        const opened = await shifts.open(context, {
          ...doc.payload,
          terminalId: device.terminalId,
        });
        return { number: opened.shift.number, customerId: null, flags: [] };
      }
      case "cash_movement": {
        await shifts.moveCash(context, doc.payload.shiftId, doc.payload.body);
        return { number: null, customerId: null, flags: [] };
      }
      case "shift_close": {
        const report = await shifts.close(context, doc.payload.shiftId, doc.payload.body);
        return { number: report.shift.number, customerId: null, flags: [] };
      }
      case "customer":
        return createCustomer(context, doc.payload);
      case "loyalty_enrolment": {
        const customerId = mapped.get(doc.payload.customerId) ?? doc.payload.customerId;
        await customers.enrolLoyalty(context, customerId, {
          id: doc.id,
          guardian: doc.payload.guardian,
        });
        return { number: null, customerId: null, flags: [] };
      }
      case "sale": {
        const body = doc.payload.body;
        if (body.origin !== "offline") {
          throw new Rejection("refused", "A counter's sale is sent with origin offline");
        }
        const customerId = body.customerId
          ? (mapped.get(body.customerId) ?? body.customerId)
          : null;
        const { sale } = await sales.create(context, { ...body, customerId }, { now: received });
        if (sale.invoiceNo !== doc.payload.invoiceNo) {
          throw new Rejection(
            "payload_mismatch",
            "This sale was stored with another invoice number",
          );
        }
        return { number: sale.invoiceNo, customerId: null, flags: await saleFlags(sale.id) };
      }
      case "sale_return": {
        const body = await withServerItemIds(doc.payload.saleId, doc.payload.body);
        const { saleReturn } = await returns.createReturn(context, doc.payload.saleId, body);
        return { number: saleReturn.number, customerId: null, flags: [] };
      }
      case "sale_void": {
        const sale = await returns.voidSale(context, doc.payload.saleId, doc.payload.body);
        return { number: sale.invoiceNo, customerId: null, flags: [] };
      }
      case "customer_payment": {
        const customerId = mapped.get(doc.payload.customerId) ?? doc.payload.customerId;
        const { payment } = await collections.receive(context, { ...doc.payload, customerId });
        return { number: payment.number, customerId: null, flags: [] };
      }
      case "pos_events": {
        await posEvents.record(context, doc.payload);
        return { number: null, customerId: null, flags: [] };
      }
      case "stored_value_release": {
        await holds.release(device, doc.payload);
        return { number: null, customerId: null, flags: [] };
      }
    }
  }, invoiceNo);
  // Notes the services left while replaying (D-252).
  if (notes.shiftClosedBySync) {
    flags.push({
      kind: "other",
      message:
        "The counter's earlier shift was still open on the server and was closed at its expected cash: count that drawer",
      details: { closedShift: notes.shiftClosedBySync },
    });
  }
  if (notes.serials) {
    flags.push({
      kind: "serial_mismatch",
      message: SYNC_FLAG_KIND_LABELS.serial_mismatch,
      details: notes.serials as Record<string, unknown>,
    });
  }
  if (notes.cashierHadOpenShift) {
    flags.push({
      kind: "other",
      message: "The cashier also had a shift open on another counter",
      details: { otherShift: notes.cashierHadOpenShift },
    });
  }
  return { ...outcome, flags: [...flags, ...outcome.flags] };
}

/**
 * docs/08 §8 scenario 8: a counter returns from a bill it made itself, before or after it
 * synced, naming the bill's lines by the ids it gave them (the server's `line_ref`); the server
 * keeps its own sale item ids. Lines already given as server ids stay as they are.
 */
async function withServerItemIds<T extends { lines: readonly { saleItemId: string }[] }>(
  saleId: string,
  body: T,
): Promise<T> {
  const anchor = await salesRepository.findAnchor(db, saleId);
  if (!anchor) return body;
  const items = await salesRepository.itemsOf(db, saleId, anchor.soldAt);
  const byRef = new Map(items.map((item) => [item.lineRef, item.id]));
  const ids = new Set(items.map((item) => item.id));
  return {
    ...body,
    lines: body.lines.map((line) =>
      ids.has(line.saleItemId)
        ? line
        : { ...line, saleItemId: byRef.get(line.saleItemId) ?? line.saleItemId },
    ),
  };
}

/** Customers made offline and matched to existing ones, for the ids this document names. */
async function customerMap(doc: ParsedSyncDocument): Promise<Map<string, string>> {
  const ids: string[] = [];
  if (doc.docType === "sale" && doc.payload.body.customerId) ids.push(doc.payload.body.customerId);
  if (doc.docType === "loyalty_enrolment" || doc.docType === "customer_payment") {
    ids.push(doc.payload.customerId);
  }
  return syncRepository.customerMappings(db, ids);
}

/** docs/08 §6: a customer made offline with a phone that already exists is the existing one. */
async function createCustomer(
  context: AuthedContext,
  body: Extract<ParsedSyncDocument, { docType: "customer" }>["payload"],
): Promise<Outcome> {
  try {
    const { customer } = await customers.create(context, body);
    return { number: customer.code, customerId: customer.id, flags: [] };
  } catch (error) {
    const details = (error instanceof AppError ? error.details : null) as {
      reason?: string;
      field?: string;
    } | null;
    if (
      body.phone === null ||
      details?.reason !== CONFLICT_REASONS.DUPLICATE ||
      details.field !== "phone"
    ) {
      throw error;
    }
    const existing = await customersRepository.findByPhone(db, body.phone);
    if (!existing) throw error;
    return {
      number: existing.code,
      customerId: existing.id,
      flags: [
        {
          kind: "customer_merged",
          message: `The new customer ${customerLabel(body.name, body.phone)} has the phone of ${existing.code}; their bills go to ${existing.code}`,
          details: { offlineId: body.id, customerId: existing.id, code: existing.code },
        },
      ],
    };
  }
}

/** The review notes the sale service left on an offline bill, as flags (docs/08 §6). */
async function saleFlags(saleId: string): Promise<FlagInput[]> {
  const anchor = await salesRepository.findAnchor(db, saleId);
  const row = anchor ? await salesRepository.findSale(db, saleId, anchor.soldAt) : undefined;
  const notes = (row?.sale.reviewNotes ?? null) as Record<string, unknown> | null;
  if (!notes) return [];
  const flags: FlagInput[] = [];
  const add = (kind: SyncFlagKind, details: unknown) =>
    flags.push({
      kind,
      message: SYNC_FLAG_KIND_LABELS[kind],
      details: (typeof details === "object" && details !== null && !Array.isArray(details)
        ? details
        : { value: details }) as Record<string, unknown>,
    });
  if (notes.negativeStock) add("negative_stock", { negativeStock: true });
  const offline = (notes.offline ?? {}) as Record<string, unknown>;
  if (offline.priceMismatch) add("price_mismatch", { lines: offline.priceMismatch });
  if (offline.totalMismatch) add("total_mismatch", offline.totalMismatch);
  if (offline.credit) add("credit_over_limit", offline.credit);
  if (offline.pharmacy) add("pharmacy", offline.pharmacy);
  if (offline.approvalsNotUsed) add("approval_not_used", { ids: offline.approvalsNotUsed });
  if (offline.lateUpload) add("late_upload", offline.lateUpload);
  if (offline.beforeShift) add("time_out_of_order", offline.beforeShift);
  const issues = [
    ...((offline.issues as { code?: string }[] | undefined) ?? []),
    ...((offline.unapproved as { code?: string }[] | undefined) ?? []),
  ];
  const points = issues.filter((issue) => issue.code === "POINTS_INSUFFICIENT");
  // The counter's price kept as an override is the price mismatch itself.
  const others = issues.filter(
    (issue) =>
      issue.code !== "POINTS_INSUFFICIENT" &&
      !(issue.code === "PRICE_OVERRIDE" && offline.priceMismatch),
  );
  if (points.length > 0) add("points_over_balance", { issues: points });
  if (others.some((issue) => issue.code === "PRODUCT_BLOCKED" || issue.code === "UNKNOWN_ITEM")) {
    add("product_unsellable", { issues: others });
  } else if (others.length > 0) {
    add("other", { issues: others });
  }
  if (notes.changeCredit) add("other", { changeCredit: notes.changeCredit });
  return flags;
}

/**
 * docs/08 §7: a counter that cannot reach the server (a dead PC) leaves its unsent documents in
 * a signed export file; a manager uploads it here and the documents are replayed as if pushed.
 * The file is signed with the SHA-256 of the device key (the server keeps only that), so it
 * must be uploaded before the counter is registered again.
 */
export async function uploadExport(
  context: AuthedContext,
  body: {
    terminalId: string;
    exportedAt: string;
    documents: readonly unknown[];
    signature: string;
  },
): Promise<SyncPushDto> {
  const view = await syncRepository.findTerminal(db, body.terminalId);
  const scope = context.actor.branchIds;
  if (!view || (scope !== "all" && !scope.has(view.terminal.branchId))) {
    throw new AppError("NOT_FOUND", "Terminal not found");
  }
  const keyHash = view.terminal.deviceKeyHash;
  if (!keyHash || !signatureMatches(keyHash, unsentExportSigningInput(body), body.signature)) {
    throw new AppError(
      "VALIDATION_FAILED",
      "This file was not made by this counter's current registration, or it was changed",
    );
  }
  const device: DeviceContext = {
    terminalId: view.terminal.id,
    terminalCode: view.terminal.code,
    terminalName: view.terminal.name,
    branchId: view.terminal.branchId,
    branchCode: view.branchCode,
    branchName: view.branchName,
    key: "",
  };
  const received = new Date();
  const results: SyncPushResultDto[] = [];
  let stoppedAt: string | null = null;
  for (const raw of body.documents) {
    const outcome = await handleOne(device, raw, context, received, false);
    if (outcome === "stop") {
      stoppedAt = idOf(raw);
      break;
    }
    results.push(outcome);
  }
  await db.transaction((tx) =>
    audit.record(tx, context, {
      action: "sync.export_uploaded",
      entityType: "terminal",
      entityId: view.terminal.id,
      branchId: view.terminal.branchId,
      after: {
        exportedAt: body.exportedAt,
        documents: body.documents.length,
        accepted: results.filter((r) => r.status === "accepted").length,
        duplicate: results.filter((r) => r.status === "duplicate").length,
        rejected: results.filter((r) => r.status === "rejected").length,
        stoppedAt,
      },
    }),
  );
  return { results, stoppedAt, serverTime: new Date().toISOString() };
}

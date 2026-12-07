/**
 * Fiscal devices and receipts (task 7.16 part 3b, D-187; INT-09, VAT-18, VAT-19).
 *
 * Every sale, return and void of a branch with an active fiscal device gets a fiscal receipt in
 * the document's own transaction (`enqueue`), so online orders are fiscalised when the packing
 * writes their sale (VAT-19), never in a day-end batch. The device chosen is the counter's own
 * SDC, else the branch's device. PKI and simulator devices are signed by the server at once,
 * inside the same transaction; a signing error never blocks the sale — the receipt stays queued
 * and the job `fiscal-submit` retries it. SDC and EFD devices sign at the device: the counter or
 * the device's bridge pulls `GET /fiscal/queue` and reports each result. A signed receipt is
 * final (database guard) and its approval code is printed with the document.
 */
import {
  BUSINESS_RULES,
  canonicalJson,
  CONFLICT_REASONS,
  FISCAL_MAX_ATTEMPTS,
  FISCAL_RECEIPT_STATUSES,
  FISCAL_RETRY_MINUTES,
  type FiscalDeviceDto,
  type fiscalDeviceListQuerySchema,
  type FiscalDeviceMode,
  type FiscalDeviceStatus,
  type FiscalDocType,
  type FiscalDocument,
  type FiscalQueueItemDto,
  type fiscalQueueQuerySchema,
  type FiscalReceiptDetailDto,
  type FiscalReceiptDto,
  type fiscalReceiptListQuerySchema,
  type FiscalReceiptStatus,
  type FiscalResultBody,
  type FiscalStampDto,
  type FiscalSummaryDto,
  type RegisterFiscalDeviceBody,
  type rotateFiscalKeyBodySchema,
  SERVER_SIGNED_MODES,
  sha256Hex,
  type updateFiscalDeviceBodySchema,
} from "@supershop/shared";
import type { z } from "zod";
import { env } from "../../config/env";
import { db, type DbOrTx, type Tx } from "../../db/client";
import { conflictError, notFound, ruleError } from "../../lib/errors";
import { newId } from "../../lib/ids";
import { likePattern, pageWindow } from "../../lib/pagination";
import { type AuthedContext, type RequestContext, systemContext } from "../../lib/request-context";
import { seal, unseal } from "../../lib/secret-box";
import * as audit from "../audit/audit.service";
import { assertBranchInScope, isBranchVisible, resolveBranchId } from "../inventory/scope";
import { notify } from "../notifications/notify";
import { getSetting } from "../org/settings.service";
import { listBranchScope } from "../purchasing/common";
import type { SqlRow } from "../reports/report-kit";
import {
  approvalCodeOf,
  FiscalKeyError,
  KEY_PURPOSE,
  readPrivateKey,
  signWithKey,
  signWithSimulator,
} from "./fiscal-signer";
import * as repository from "./fiscal.repository";

const MINUTE_MS = 60_000;
/** Server-signed receipts handled per job run. */
const SIGN_BATCH = 200;
/** `YYYY-MM-DDTHH`: one backlog alert per branch per hour. */
const HOUR_KEY_LENGTH = 13;

const text = (value: unknown): string | null =>
  value === null || value === undefined ? null : String(value);
const iso = (value: unknown): string | null =>
  value === null || value === undefined ? null : new Date(String(value)).toISOString();
const isServerSigned = (mode: string): boolean =>
  (SERVER_SIGNED_MODES as readonly string[]).includes(mode);

// ---------------------------------------------------------------------------------- devices

function deviceDto(row: SqlRow): FiscalDeviceDto {
  const terminalId = text(row.terminal_id);
  return {
    id: String(row.id),
    branch: { id: String(row.branch_id), name: String(row.branch_name) },
    terminal: terminalId ? { id: terminalId, code: String(row.terminal_code) } : null,
    mode: String(row.mode) as FiscalDeviceMode,
    name: String(row.name),
    serialNo: String(row.serial_no),
    nbrRegistrationNo: text(row.nbr_registration_no),
    hasKey: Boolean(row.has_key),
    certificatePem: text(row.certificate_pem),
    keyRotatedAt: iso(row.key_rotated_at),
    status: String(row.status) as FiscalDeviceStatus,
    lastSeenAt: iso(row.last_seen_at),
    lastError: text(row.last_error),
    counts: {
      queued: Number(row.queued),
      signed: Number(row.signed),
      failed: Number(row.failed),
    },
    createdAt: new Date(String(row.created_at)).toISOString(),
  };
}

async function visibleDevice(context: AuthedContext, id: string): Promise<SqlRow> {
  const row = await repository.deviceById(db, id);
  if (!row || !isBranchVisible(context, String(row.branch_id))) throw notFound("Fiscal device");
  return row;
}

export async function getDevice(context: AuthedContext, id: string): Promise<FiscalDeviceDto> {
  return deviceDto(await visibleDevice(context, id));
}

export async function listDevices(
  context: AuthedContext,
  query: z.output<typeof fiscalDeviceListQuerySchema>,
): Promise<{ rows: FiscalDeviceDto[]; total: number }> {
  if (query.branchId) assertBranchInScope(context, query.branchId);
  const { rows, total } = await repository.listDevices(
    db,
    {
      branchIds: listBranchScope(context, query.branchId),
      mode: query.mode,
      status: query.status === "all" ? undefined : query.status,
      search: query.q ? likePattern(query.q) : undefined,
    },
    { sort: query.sort, ...pageWindow(query) },
  );
  return { rows: rows.map(deviceDto), total };
}

function sealKey(pem: string): string {
  try {
    readPrivateKey(pem);
  } catch (error) {
    if (error instanceof FiscalKeyError) {
      throw ruleError(BUSINESS_RULES.FISCAL_KEY_INVALID, error.message, {});
    }
    throw error;
  }
  return seal(KEY_PURPOSE, pem);
}

export async function register(
  context: AuthedContext,
  body: RegisterFiscalDeviceBody,
): Promise<{ device: FiscalDeviceDto; created: boolean }> {
  assertBranchInScope(context, body.branchId);
  const existing = await repository.deviceById(db, body.id);
  if (existing) {
    if (!isBranchVisible(context, String(existing.branch_id))) throw notFound("Fiscal device");
    return { device: deviceDto(existing), created: false };
  }
  if (body.mode === "simulator" && env.NODE_ENV === "production") {
    throw ruleError(
      BUSINESS_RULES.FISCAL_SIMULATOR_FORBIDDEN,
      "The fiscal simulator is for training only",
      {},
    );
  }
  if (body.terminalId) {
    const terminal = await repository.terminalOf(db, body.terminalId);
    if (!terminal || String(terminal.branch_id) !== body.branchId) throw notFound("Counter");
  }
  const keyEnc = body.privateKeyPem ? sealKey(body.privateKeyPem) : null;
  await db.transaction(async (tx) => {
    if (await repository.placeTaken(tx, body.branchId, body.terminalId)) {
      throw conflictError(
        CONFLICT_REASONS.DUPLICATE,
        body.terminalId
          ? "This counter already has an active fiscal device; retire it first"
          : "This branch already has an active branch-wide fiscal device; retire it first",
        { branchId: body.branchId, terminalId: body.terminalId },
      );
    }
    if (await repository.serialTaken(tx, body.mode, body.serialNo)) {
      throw conflictError(CONFLICT_REASONS.DUPLICATE, "A device with this serial is registered", {
        serialNo: body.serialNo,
      });
    }
    const now = new Date();
    await repository.insertDevice(tx, {
      id: body.id,
      branchId: body.branchId,
      terminalId: body.terminalId,
      mode: body.mode,
      name: body.name,
      serialNo: body.serialNo,
      nbrRegistrationNo: body.nbrRegistrationNo,
      keyEnc,
      certificatePem: body.certificatePem,
      keyRotatedAt: keyEnc ? now : null,
      createdBy: context.actor.id,
      updatedBy: context.actor.id,
    });
    await audit.record(tx, context, {
      action: "fiscal_device.registered",
      entityType: "fiscal_device",
      entityId: body.id,
      branchId: body.branchId,
      // The key never goes into the audit log.
      after: {
        mode: body.mode,
        name: body.name,
        serialNo: body.serialNo,
        terminalId: body.terminalId,
        nbrRegistrationNo: body.nbrRegistrationNo,
        hasKey: keyEnc !== null,
      },
    });
  });
  return { device: await getDevice(context, body.id), created: true };
}

export async function update(
  context: AuthedContext,
  id: string,
  body: z.output<typeof updateFiscalDeviceBodySchema>,
): Promise<FiscalDeviceDto> {
  const before = deviceDto(await visibleDevice(context, id));
  await db.transaction(async (tx) => {
    const locked = await repository.lockDevice(tx, id);
    if (locked?.status === "retired") {
      throw conflictError(CONFLICT_REASONS.INVALID_STATE, "The device is retired", { id });
    }
    const now = new Date();
    await repository.updateDevice(tx, id, {
      ...(body.name === undefined ? {} : { name: body.name }),
      ...(body.nbrRegistrationNo === undefined
        ? {}
        : { nbrRegistrationNo: body.nbrRegistrationNo }),
      ...(body.status === "retired"
        ? { status: "retired" as const, retiredAt: now, retireReason: body.reason }
        : {}),
      updatedBy: context.actor.id,
      updatedAt: now,
    });
    await audit.record(tx, context, {
      action: body.status === "retired" ? "fiscal_device.retired" : "fiscal_device.updated",
      entityType: "fiscal_device",
      entityId: id,
      branchId: before.branch.id,
      before: {
        name: before.name,
        nbrRegistrationNo: before.nbrRegistrationNo,
        status: before.status,
      },
      after: { name: body.name, nbrRegistrationNo: body.nbrRegistrationNo, status: body.status },
      reason: body.reason,
    });
  });
  return getDevice(context, id);
}

export async function rotateKey(
  context: AuthedContext,
  id: string,
  body: z.output<typeof rotateFiscalKeyBodySchema>,
): Promise<FiscalDeviceDto> {
  const before = deviceDto(await visibleDevice(context, id));
  if (before.mode !== "pki") {
    throw conflictError(CONFLICT_REASONS.INVALID_STATE, "Only a PKI device has a signing key", {
      mode: before.mode,
    });
  }
  const keyEnc = sealKey(body.privateKeyPem);
  await db.transaction(async (tx) => {
    const locked = await repository.lockDevice(tx, id);
    if (locked?.status === "retired") {
      throw conflictError(CONFLICT_REASONS.INVALID_STATE, "The device is retired", { id });
    }
    const now = new Date();
    await repository.updateDevice(tx, id, {
      keyEnc,
      certificatePem: body.certificatePem,
      keyRotatedAt: now,
      lastError: null,
      updatedBy: context.actor.id,
      updatedAt: now,
    });
    await audit.record(tx, context, {
      action: "fiscal_device.key_rotated",
      entityType: "fiscal_device",
      entityId: id,
      branchId: before.branch.id,
      before: { keyRotatedAt: before.keyRotatedAt },
      after: { keyRotatedAt: now.toISOString(), certificate: body.certificatePem !== null },
      reason: body.reason,
    });
  });
  return getDevice(context, id);
}

// ---------------------------------------------------------------------------------- signing

interface Signature {
  readonly approvalCode: string;
  readonly deviceRef: string;
  readonly signedPayload: string;
  readonly signedAt: Date;
}

function serverSign(
  device: { id: string; mode: string; keyEnc: string | null; serialNo: string },
  payload: FiscalDocument,
): Signature {
  const message = canonicalJson(payload);
  const signature =
    device.mode === "pki"
      ? signWithKey(unseal(KEY_PURPOSE, device.keyEnc ?? ""), message)
      : signWithSimulator(device.id, message);
  return {
    approvalCode: approvalCodeOf(signature),
    deviceRef: `${device.serialNo}/${payload.number}`,
    signedPayload: signature.toString("base64"),
    signedAt: new Date(),
  };
}

async function markSigned(
  tx: Tx,
  receipt: { id: string; deviceId: string; docType: string; docId: string; docAt: Date },
  signature: Signature,
): Promise<void> {
  await repository.updateReceipt(tx, receipt.id, {
    status: "signed",
    approvalCode: signature.approvalCode,
    deviceRef: signature.deviceRef,
    signedPayload: signature.signedPayload,
    signedAt: signature.signedAt,
    nextAttemptAt: null,
    lastError: null,
  });
  if (receipt.docType === "sale") {
    await repository.stampSale(tx, receipt.docId, receipt.docAt, {
      deviceId: receipt.deviceId,
      ref: `${signature.deviceRef} ${signature.approvalCode}`,
      signedAt: signature.signedAt,
    });
  }
  await repository.updateDevice(tx, receipt.deviceId, { lastSeenAt: new Date(), lastError: null });
}

/** One failed attempt: try again later, or fail the receipt after the last attempt. */
async function markAttemptFailed(
  tx: Tx,
  context: RequestContext,
  receipt: { id: string; branchId: string; deviceId: string; docNo: string; attempts: number },
  error: string,
): Promise<void> {
  const attempts = receipt.attempts + 1;
  const now = new Date();
  const wait = FISCAL_RETRY_MINUTES[attempts - 1];
  const giveUp = attempts >= FISCAL_MAX_ATTEMPTS || wait === undefined;
  await repository.updateReceipt(tx, receipt.id, {
    attempts,
    lastError: error,
    status: giveUp ? "failed" : "queued",
    nextAttemptAt: giveUp ? null : new Date(now.getTime() + wait * MINUTE_MS),
  });
  await repository.updateDevice(tx, receipt.deviceId, { lastError: error });
  if (!giveUp) return;
  await audit.record(tx, context, {
    action: "fiscal_receipt.failed",
    entityType: "fiscal_receipt",
    entityId: receipt.id,
    branchId: receipt.branchId,
    after: { docNo: receipt.docNo, attempts, error },
  });
  await notify(tx, {
    audience: { roleKey: "manager" },
    branchId: receipt.branchId,
    type: "fiscal.receipt_failed",
    title: `Fiscal receipt for ${receipt.docNo} could not be signed`,
    body: error,
    link: `/vat/fiscal/receipts/${receipt.id}`,
    data: { receiptId: receipt.id },
    key: `fiscal.receipt_failed:${receipt.id}:${attempts}`,
  });
}

export interface FiscalDocumentInput {
  readonly docType: FiscalDocType;
  readonly docId: string;
  readonly docNo: string;
  readonly docAt: Date;
  readonly businessDate: string;
  readonly branchId: string;
  readonly terminalId: string | null;
  readonly buyer: { readonly name: string | null; readonly bin: string | null };
  readonly refersTo: string | null;
  readonly lines: FiscalDocument["lines"];
  readonly netPaisa: number;
  readonly vatPaisa: number;
  readonly totalPaisa: number;
}

/**
 * Writes the document's fiscal receipt inside its transaction (no device → nothing) and signs it
 * at once when the server holds the key. Never throws for a signing problem.
 */
export async function enqueue(
  tx: Tx,
  context: RequestContext,
  input: FiscalDocumentInput,
): Promise<void> {
  const device = await repository.deviceFor(tx, input.branchId, input.terminalId);
  if (!device) return;
  const seller = await repository.sellerOf(tx, input.branchId);
  const payload: FiscalDocument = {
    type: input.docType,
    number: input.docNo,
    issuedAt: input.docAt.toISOString(),
    businessDate: input.businessDate,
    seller: {
      name: String(seller?.name ?? ""),
      bin: text(seller?.bin),
      branchCode: String(seller?.code ?? ""),
    },
    buyer: input.buyer,
    refersTo: input.refersTo,
    lines: input.lines,
    netPaisa: input.netPaisa,
    vatPaisa: input.vatPaisa,
    totalPaisa: input.totalPaisa,
  };
  const id = newId();
  const deviceId = String(device.id);
  await repository.insertReceipt(tx, {
    id,
    branchId: input.branchId,
    deviceId,
    docType: input.docType,
    docId: input.docId,
    docNo: input.docNo,
    docAt: input.docAt,
    payload,
    payloadHash: sha256Hex(canonicalJson(payload)),
    nextAttemptAt: new Date(),
  });
  if (!isServerSigned(String(device.mode))) return;
  const receipt = { id, deviceId, docType: input.docType, docId: input.docId, docAt: input.docAt };
  try {
    const signature = serverSign(
      {
        id: deviceId,
        mode: String(device.mode),
        keyEnc: text(device.key_enc),
        serialNo: String(device.serial_no),
      },
      payload,
    );
    await markSigned(tx, receipt, signature);
  } catch (error) {
    await markAttemptFailed(
      tx,
      context,
      { id, branchId: input.branchId, deviceId, docNo: input.docNo, attempts: 0 },
      error instanceof Error ? error.message : "Signing failed",
    );
  }
}

/** A voided sale's cancellation document, from the sale's stored lines. */
export async function enqueueVoid(
  tx: Tx,
  context: RequestContext,
  sale: {
    readonly id: string;
    readonly soldAt: Date;
    readonly invoiceNo: string;
    readonly branchId: string;
    readonly terminalId: string | null;
    readonly businessDate: string;
    readonly netPaisa: number;
    readonly vatPaisa: number;
    readonly totalPaisa: number;
    readonly buyer: { readonly name: string | null; readonly bin: string | null };
  },
): Promise<void> {
  const lines = await repository.saleDocumentLines(tx, sale.id, sale.soldAt);
  await enqueue(tx, context, {
    docType: "void",
    docId: sale.id,
    docNo: `${sale.invoiceNo}-V`,
    docAt: new Date(),
    businessDate: sale.businessDate,
    branchId: sale.branchId,
    terminalId: sale.terminalId,
    buyer: sale.buyer,
    refersTo: sale.invoiceNo,
    lines: lines.map((line) => ({
      sku: String(line.sku),
      name: String(line.name),
      qtyMilli: Number(line.qty_milli),
      netPaisa: Number(line.net_paisa),
      vatRateBp: Number(line.vat_rate_bp),
      vatPaisa: Number(line.vat_paisa),
    })),
    netPaisa: sale.netPaisa,
    vatPaisa: sale.vatPaisa,
    totalPaisa: sale.totalPaisa,
  });
}

/** Return lines as a fiscal document needs them (SKU, name and VAT rate from the sale lines). */
export async function returnLines(
  database: DbOrTx,
  lines: readonly {
    readonly saleItemId: string;
    readonly qtyMilli: number;
    readonly amountPaisa: number;
    readonly vatPaisa: number;
  }[],
): Promise<FiscalDocument["lines"]> {
  const facts = await repository.saleLinesOf(
    database,
    lines.map((line) => line.saleItemId),
  );
  return lines.map((line) => {
    const fact = facts.get(line.saleItemId);
    return {
      sku: String(fact?.sku ?? ""),
      name: String(fact?.name ?? ""),
      qtyMilli: line.qtyMilli,
      netPaisa: line.amountPaisa,
      vatRateBp: Number(fact?.vat_rate_bp ?? 0),
      vatPaisa: line.vatPaisa,
    };
  });
}

// ---------------------------------------------------------------------------------- receipts

function receiptDto(row: SqlRow): FiscalReceiptDto {
  return {
    id: String(row.id),
    branchId: String(row.branch_id),
    device: {
      id: String(row.device_id),
      name: String(row.device_name),
      mode: String(row.device_mode) as FiscalDeviceMode,
    },
    docType: String(row.doc_type) as FiscalDocType,
    docId: String(row.doc_id),
    docNo: String(row.doc_no),
    docAt: new Date(String(row.doc_at)).toISOString(),
    status: String(row.status) as FiscalReceiptStatus,
    attempts: Number(row.attempts),
    nextAttemptAt: iso(row.next_attempt_at),
    payloadHash: String(row.payload_hash),
    approvalCode: text(row.approval_code),
    deviceRef: text(row.device_ref),
    signedAt: iso(row.signed_at),
    lastError: text(row.last_error),
    createdAt: new Date(String(row.created_at)).toISOString(),
  };
}

async function visibleReceipt(context: AuthedContext, id: string): Promise<SqlRow> {
  const row = await repository.receiptById(db, id);
  if (!row || !isBranchVisible(context, String(row.branch_id))) throw notFound("Fiscal receipt");
  return row;
}

export async function getReceipt(
  context: AuthedContext,
  id: string,
): Promise<FiscalReceiptDetailDto> {
  const row = await visibleReceipt(context, id);
  return {
    ...receiptDto(row),
    payload: row.payload as FiscalDocument,
    signedPayload: text(row.signed_payload),
  };
}

export async function listReceipts(
  context: AuthedContext,
  query: z.output<typeof fiscalReceiptListQuerySchema>,
): Promise<{ rows: FiscalReceiptDto[]; total: number }> {
  if (query.branchId) assertBranchInScope(context, query.branchId);
  const { rows, total } = await repository.listReceipts(
    db,
    {
      branchIds: listBranchScope(context, query.branchId),
      deviceId: query.deviceId,
      status: query.status,
      docType: query.docType,
      from: query.from,
      to: query.to,
      search: query.q ? likePattern(query.q) : undefined,
    },
    { sort: query.sort, ...pageWindow(query) },
  );
  return { rows: rows.map(receiptDto), total };
}

/** The bridge's (or counter's) work list; also marks the device as seen. */
export async function queue(
  context: AuthedContext,
  query: z.output<typeof fiscalQueueQuerySchema>,
): Promise<FiscalQueueItemDto[]> {
  const device = await visibleDevice(context, query.deviceId);
  if (String(device.status) !== "active") {
    throw conflictError(CONFLICT_REASONS.INVALID_STATE, "The device is retired", {
      deviceId: query.deviceId,
    });
  }
  await repository.updateDevice(db, query.deviceId, { lastSeenAt: new Date() });
  const rows = await repository.queueOf(db, query.deviceId, query.limit);
  return rows.map((row) => ({
    receiptId: String(row.id),
    payload: row.payload as FiscalDocument,
    payloadHash: String(row.payload_hash),
    attempts: Number(row.attempts),
  }));
}

/** A device's result for one receipt. Reporting the same signature again is harmless. */
export async function report(
  context: AuthedContext,
  id: string,
  body: FiscalResultBody,
): Promise<FiscalReceiptDto> {
  await visibleReceipt(context, id);
  await db.transaction(async (tx) => {
    const row = await repository.lockReceipt(tx, id);
    if (!row) throw notFound("Fiscal receipt");
    const status = String(row.status);
    if (status === "signed") {
      if (body.outcome === "signed" && body.approvalCode === text(row.approval_code)) return;
      throw conflictError(CONFLICT_REASONS.INVALID_STATE, "This receipt is already signed", {
        id,
      });
    }
    if (status === "failed") {
      throw conflictError(CONFLICT_REASONS.INVALID_STATE, "Send the receipt again first", { id });
    }
    if (body.outcome === "failed") {
      await markAttemptFailed(
        tx,
        context,
        {
          id,
          branchId: String(row.branch_id),
          deviceId: String(row.device_id),
          docNo: String(row.doc_no),
          attempts: Number(row.attempts),
        },
        body.error,
      );
      return;
    }
    if (body.payloadHash !== String(row.payload_hash)) {
      throw ruleError(
        BUSINESS_RULES.FISCAL_PAYLOAD_MISMATCH,
        "The device signed a different document",
        { expected: String(row.payload_hash) },
      );
    }
    await markSigned(
      tx,
      {
        id,
        deviceId: String(row.device_id),
        docType: String(row.doc_type),
        docId: String(row.doc_id),
        docAt: new Date(String(row.doc_at)),
      },
      {
        approvalCode: body.approvalCode,
        deviceRef: body.deviceRef,
        signedPayload: body.signedPayload,
        signedAt: new Date(body.signedAt),
      },
    );
  });
  return receiptDto(await visibleReceipt(context, id));
}

/**
 * Sends a failed (or stuck) receipt again: it moves to the device now serving its counter or
 * branch, its attempts start over, and a server-signed device signs it at once.
 */
export async function retry(
  context: AuthedContext,
  id: string,
  reason: string,
): Promise<FiscalReceiptDto> {
  await visibleReceipt(context, id);
  await db.transaction(async (tx) => {
    const row = await repository.lockReceipt(tx, id);
    if (!row) throw notFound("Fiscal receipt");
    if (String(row.status) === "signed") {
      throw conflictError(CONFLICT_REASONS.INVALID_STATE, "This receipt is already signed", {
        id,
      });
    }
    const oldDevice = await repository.deviceById(tx, String(row.device_id));
    const device = await repository.deviceFor(
      tx,
      String(row.branch_id),
      text(oldDevice?.terminal_id),
    );
    if (!device) {
      throw conflictError(
        CONFLICT_REASONS.INVALID_STATE,
        "No active fiscal device serves this branch; register one first",
        { branchId: String(row.branch_id) },
      );
    }
    const deviceId = String(device.id);
    await repository.updateReceipt(tx, id, {
      deviceId,
      status: "queued",
      attempts: 0,
      nextAttemptAt: new Date(),
      lastError: null,
    });
    await audit.record(tx, context, {
      action: "fiscal_receipt.retried",
      entityType: "fiscal_receipt",
      entityId: id,
      branchId: String(row.branch_id),
      before: { status: String(row.status), deviceId: String(row.device_id) },
      after: { status: "queued", deviceId },
      reason,
    });
    if (isServerSigned(String(device.mode))) await signOne(tx, context, id);
  });
  return receiptDto(await visibleReceipt(context, id));
}

async function signOne(tx: Tx, context: RequestContext, id: string): Promise<boolean> {
  const row = await repository.lockReceipt(tx, id);
  if (!row || String(row.status) !== "queued") return false;
  const device = await repository.lockDevice(tx, String(row.device_id));
  const deviceRow = await repository.deviceById(tx, String(row.device_id));
  if (!device || !deviceRow || !isServerSigned(String(device.mode))) return false;
  const receipt = {
    id,
    deviceId: String(row.device_id),
    docType: String(row.doc_type),
    docId: String(row.doc_id),
    docAt: new Date(String(row.doc_at)),
  };
  try {
    await markSigned(
      tx,
      receipt,
      serverSign(
        {
          id: receipt.deviceId,
          mode: String(device.mode),
          keyEnc: text(device.key_enc),
          serialNo: String(deviceRow.serial_no),
        },
        row.payload as FiscalDocument,
      ),
    );
    return true;
  } catch (error) {
    await markAttemptFailed(
      tx,
      context,
      {
        id,
        branchId: String(row.branch_id),
        deviceId: receipt.deviceId,
        docNo: String(row.doc_no),
        attempts: Number(row.attempts),
      },
      error instanceof Error ? error.message : "Signing failed",
    );
    return false;
  }
}

/** Job `fiscal-submit`: signs due server-signed receipts and warns about waiting ones. */
export async function submitDue(now: Date = new Date()) {
  const context = systemContext("job:fiscal-submit");
  const signed = await db.transaction(async (tx) => {
    const due = await repository.claimDueServerSigned(tx, now, SIGN_BATCH);
    return due.reduce<Promise<number>>(async (done, row) => {
      const count = await done;
      return (await signOne(tx, context, String(row.id))) ? count + 1 : count;
    }, Promise.resolve(0));
  });
  const alerted = await alertBacklog(now);
  return { signed, alerted };
}

async function alertBacklog(now: Date): Promise<number> {
  const rows = await repository.backlog(db);
  const late = await rows.reduce<Promise<SqlRow[]>>(async (done, row) => {
    const list = await done;
    const branchId = String(row.branch_id);
    const minutes = await getSetting("sales.fiscalBacklogAlertMinutes", branchId);
    const waited = now.getTime() - new Date(String(row.oldest)).getTime();
    return waited > minutes * MINUTE_MS ? [...list, row] : list;
  }, Promise.resolve([]));
  const sent = await Promise.all(
    late.map((row) =>
      notify(db, {
        audience: { roleKey: "manager" },
        branchId: String(row.branch_id),
        type: "fiscal.backlog",
        title: `${String(row.count)} sale(s) are waiting for the fiscal device`,
        body: "Check the fiscal device or its bridge: receipts are not being signed.",
        link: "/vat/fiscal/receipts?status=queued",
        data: { count: Number(row.count) },
        key: `fiscal.backlog:${String(row.branch_id)}:${now.toISOString().slice(0, HOUR_KEY_LENGTH)}`,
      }),
    ),
  );
  return sent.filter(Boolean).length;
}

export async function summary(
  context: AuthedContext,
  branchIdQuery: string | undefined,
): Promise<FiscalSummaryDto> {
  const branchId = resolveBranchId(context, branchIdQuery);
  const { counts, devices } = await repository.summaryOf(db, branchId);
  const byStatus = new Map(counts.map((row) => [String(row.status), row]));
  return {
    branchId,
    devices,
    counts: Object.fromEntries(
      FISCAL_RECEIPT_STATUSES.map((status) => [status, Number(byStatus.get(status)?.count ?? 0)]),
    ) as Record<FiscalReceiptStatus, number>,
    oldestQueuedAt: iso(byStatus.get("queued")?.oldest),
  };
}

/** Fiscal stamps of documents, for their DTOs (null when the branch had no device). */
export async function stampsOf(
  database: DbOrTx,
  docType: FiscalDocType,
  docIds: readonly string[],
): Promise<Map<string, FiscalStampDto>> {
  const rows = await repository.stampsOf(database, docType, docIds);
  return new Map(
    [...rows.entries()].map(([docId, row]) => [
      docId,
      {
        status: String(row.status) as FiscalReceiptStatus,
        approvalCode: text(row.approval_code),
        deviceRef: text(row.device_ref),
        signedAt: iso(row.signed_at),
      },
    ]),
  );
}

/**
 * POS-33 (D-195): e-receipts. The receipt link goes by WhatsApp, e-mail or SMS (tried in order
 * until one sends) to a number or address typed at the counter, one the customer left on the
 * customer display's QR page, or the sale's customer. Receipts are service messages, so the
 * customer's marketing consent does not hold them back (D-166).
 *
 * A receipt capture is the display's QR page: the counter opens one, the customer scans it and
 * leaves a number or e-mail and a channel; the counter sees only the masked address and sends with
 * the capture's id. A capture is used once and closes after `receipt.captureMinutes`.
 */
import { createHash, randomBytes } from "node:crypto";
import {
  BUSINESS_RULES,
  CONFLICT_REASONS,
  maskEmail,
  maskPhone,
  type EReceiptChannel,
  type EReceiptDto,
  type PublicReceiptCaptureDto,
  type ReceiptCaptureDto,
  type ReceiptCaptureStatus,
  type sendEReceiptBodySchema,
  type submitReceiptCaptureBodySchema,
} from "@supershop/shared";
import type { z } from "zod";
import { env } from "../../config/env";
import { db } from "../../db/client";
import { conflictError, notFound, ruleError } from "../../lib/errors";
import type { AuthedContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import { isBranchVisible, resolveBranchId } from "../inventory/scope";
import { sendMessage } from "../messaging/messaging.service";
import { findBusiness } from "../org/business.repository";
import { getSetting } from "../org/settings.service";
import { smsMoney } from "../sms/sms.service";
import * as repository from "./e-receipts.repository";
import type { CaptureRow } from "./e-receipts.repository";
import { createLink } from "./receipts.service";
import { get as getSale } from "./sales.service";

const MS_PER_MINUTE = 60_000;
const TOKEN_BYTES = 32;

function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/**
 * The web address of a page: the base URL without a trailing slash, then the path.
 * The pattern matches one slash at the very end: "https://shop.example/" → "https://shop.example",
 * while "https://shop.example" is left as it is.
 * https://regex101.com/?regex=%2F%24&testString=https%3A%2F%2Fshop.example%2F
 */
function publicUrl(path: string): string {
  return `${env.PUBLIC_WEB_URL.replace(/\/$/, "")}${path}`;
}

/** Who the audit row says it went to, masked. */
function recipientOf(phone: string | null, email: string | null): string {
  if (phone) return maskPhone(phone);
  return email ? maskEmail(email) : "customer";
}

/** An open or filled capture past its time reads as expired; a used one stays used. */
function statusOf(row: CaptureRow, now = new Date()): ReceiptCaptureStatus {
  if (row.status === "used" || row.status === "expired") return row.status;
  return row.expiresAt <= now ? "expired" : row.status;
}

function channelOf(row: CaptureRow): EReceiptChannel | null {
  return row.channel === "whatsapp" || row.channel === "email" || row.channel === "sms"
    ? row.channel
    : null;
}

function maskedAddress(row: CaptureRow): string | null {
  if (channelOf(row) === "email") return row.email ? maskEmail(row.email) : null;
  return row.phone ? maskPhone(row.phone) : null;
}

function toDto(row: CaptureRow): ReceiptCaptureDto {
  return {
    id: row.id,
    status: statusOf(row),
    expiresAt: row.expiresAt.toISOString(),
    channel: channelOf(row),
    address: maskedAddress(row),
    capturedAt: row.capturedAt?.toISOString() ?? null,
  };
}

function visibleCapture(context: AuthedContext, row: CaptureRow | undefined): CaptureRow {
  if (!row || !isBranchVisible(context, row.branchId)) throw notFound("Receipt capture");
  return row;
}

/** Opens a capture for the display's QR code; the token is shown only now. */
export async function createCapture(
  context: AuthedContext,
  id: string,
): Promise<{ capture: ReceiptCaptureDto; created: boolean }> {
  const existing = await repository.findCapture(db, id);
  if (existing) {
    if (existing.createdBy !== context.actor.id) {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "A different capture already has this id");
    }
    return { capture: toDto(existing), created: false };
  }
  const branchId = resolveBranchId(context);
  const minutes = await getSetting("receipt.captureMinutes", branchId);
  const token = randomBytes(TOKEN_BYTES).toString("base64url");
  const row = {
    id,
    branchId,
    terminalId: context.terminalId ?? null,
    tokenHash: hashToken(token),
    expiresAt: new Date(Date.now() + minutes * MS_PER_MINUTE),
    createdBy: context.actor.id,
  };
  await db.transaction((tx) => repository.insertCapture(tx, row));
  const stored = await repository.findCapture(db, id);
  if (!stored) throw notFound("Receipt capture");
  return { capture: { ...toDto(stored), token, path: `/rc/${token}` }, created: true };
}

export async function getCapture(context: AuthedContext, id: string): Promise<ReceiptCaptureDto> {
  return toDto(visibleCapture(context, await repository.findCapture(db, id)));
}

/** PUBLIC: what the QR page shows; unknown tokens are "not found". */
export async function publicCapture(token: string): Promise<PublicReceiptCaptureDto> {
  const found = await repository.findCaptureByToken(db, hashToken(token));
  if (!found) throw notFound("Receipt capture");
  const business = await findBusiness(db);
  return {
    shopName: business?.name ?? found.branchName,
    branchName: found.branchName,
    status: statusOf(found.capture),
    expiresAt: found.capture.expiresAt.toISOString(),
  };
}

/** PUBLIC: the customer leaves a number or e-mail once, while the capture is open. */
export async function submitCapture(
  token: string,
  body: z.output<typeof submitReceiptCaptureBodySchema>,
): Promise<PublicReceiptCaptureDto> {
  await db.transaction(async (tx) => {
    const row = await repository.lockCaptureByToken(tx, hashToken(token));
    if (!row) throw notFound("Receipt capture");
    const status = statusOf(row);
    if (status !== "open") {
      throw conflictError(
        CONFLICT_REASONS.INVALID_STATE,
        "This code was already used or has closed",
        {
          status,
        },
      );
    }
    await repository.updateCapture(tx, row.id, {
      status: "captured",
      channel: body.channel,
      phone: body.phone ?? null,
      email: body.email ?? null,
      capturedAt: new Date(),
    });
  });
  return publicCapture(token);
}

/** Takes a filled capture for this sale (once) and gives its address and channel. */
async function useCapture(
  context: AuthedContext,
  captureId: string,
  saleId: string,
): Promise<{ phone: string | null; email: string | null; channel: EReceiptChannel | null }> {
  return db.transaction(async (tx) => {
    const row = visibleCapture(context, await repository.lockCapture(tx, captureId));
    const status = statusOf(row);
    if (status !== "captured") {
      throw conflictError(
        CONFLICT_REASONS.INVALID_STATE,
        status === "open"
          ? "The customer has not filled in the code yet"
          : "This code was used or has closed",
        { status },
      );
    }
    await repository.updateCapture(tx, row.id, { status: "used", usedAt: new Date(), saleId });
    return { phone: row.phone, email: row.email, channel: channelOf(row) };
  });
}

export async function send(
  context: AuthedContext,
  saleId: string,
  body: z.output<typeof sendEReceiptBodySchema>,
): Promise<EReceiptDto> {
  const sale = await getSale(context, saleId);
  const captured = body.captureId ? await useCapture(context, body.captureId, saleId) : null;
  const phone = body.phone ?? captured?.phone ?? null;
  const email = body.email ?? captured?.email ?? null;
  if (phone === null && email === null && sale.customer === null) {
    throw ruleError(
      BUSINESS_RULES.E_RECEIPT_NO_ADDRESS,
      "Give a mobile number or e-mail, or attach the customer, to send the receipt",
    );
  }
  const channels: readonly EReceiptChannel[] =
    body.channels ??
    (captured?.channel ? [captured.channel] : null) ??
    (await getSetting("receipt.eReceiptChannels", sale.branch.id));
  const link = await createLink(context, saleId, body.validDays);
  const delivery = await sendMessage({
    template: "receipt_link",
    values: {
      invoice: sale.invoiceNo,
      total: smsMoney(sale.totals.totalPaisa),
      link: publicUrl(link.path),
    },
    channels,
    customerId: sale.customer?.id ?? null,
    phone,
    email,
    branchId: sale.branch.id,
    related: { type: "sale", id: saleId },
  });
  const channel = channels.find((name) => name === delivery.channel) ?? null;
  const attempts = delivery.attempts.flatMap((attempt) => {
    const name = channels.find((candidate) => candidate === attempt.channel);
    return name ? [{ channel: name, status: attempt.status }] : [];
  });
  await db.transaction((tx) =>
    audit.record(tx, context, {
      action: "sale.e_receipt_sent",
      entityType: "sale",
      entityId: saleId,
      branchId: sale.branch.id,
      after: {
        invoiceNo: sale.invoiceNo,
        channel,
        attempts,
        to: recipientOf(phone, email),
        captureId: body.captureId ?? null,
      },
    }),
  );
  return { link, channel, attempts };
}

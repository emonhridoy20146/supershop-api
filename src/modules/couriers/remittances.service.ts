/**
 * Courier COD remittances (task 7.9, INT-03, D-171): what a courier paid into the bank for the
 * cash it collected, less its charges, one line per parcel. Lines are matched to our delivered
 * parcels by consignment id or tracking code; posting moves the cash from "cash on delivery to
 * collect" to the bank, books the courier's charges and the sub-taka rounding, and marks the
 * parcels remitted (once). Lines that are not ours or differ post only when accepted.
 */
import {
  addPaisa,
  BUSINESS_RULES,
  businessDateOf,
  CONFLICT_REASONS,
  formatBDT,
  paisa,
  type CourierProvider,
  type CourierRemittanceDto,
  type RemittanceLineMatch,
  type courierRemittanceListQuerySchema,
  type createCourierRemittanceBodySchema,
  type postCourierRemittanceBodySchema,
} from "@supershop/shared";
import { and, asc, desc, eq, gte, lte } from "drizzle-orm";
import type { z } from "zod";
import { db } from "../../db/client";
import { courierRemittances } from "../../db/schema";
import { conflictError, notFound, ruleError } from "../../lib/errors";
import { newId } from "../../lib/ids";
import { pageWindow } from "../../lib/pagination";
import type { AuthedContext } from "../../lib/request-context";
import type { PostingLine } from "../accounting/posting.service";
import * as posting from "../accounting/posting.service";
import * as audit from "../audit/audit.service";
import * as cashAccountsRepository from "../payments/cash-accounts.repository";
import * as repository from "./couriers.repository";
import type { BookingRow } from "./couriers.repository";

interface MatchedLine {
  readonly consignmentId: string;
  readonly codPaisa: number;
  readonly feePaisa: number;
  readonly match: RemittanceLineMatch;
  readonly booking: BookingRow | null;
  readonly expectedPaisa: number | null;
  readonly branchId: string | null;
}

function matchOf(line: { codPaisa: number }, booking: BookingRow | undefined): RemittanceLineMatch {
  if (!booking) return "unmatched";
  if (booking.remittanceId !== null) return "duplicate";
  if (booking.status !== "delivered") return "not_delivered";
  return booking.codPaisa === line.codPaisa ? "matched" : "amount_mismatch";
}

async function matchLines(
  courier: CourierProvider,
  lines: readonly { consignmentId: string; codPaisa: number; feePaisa: number }[],
): Promise<MatchedLine[]> {
  const bookings = await repository.findByConsignment(
    db,
    courier,
    lines.map((line) => line.consignmentId),
  );
  const byKey = new Map(
    bookings.flatMap((booking) =>
      [booking.consignmentId, booking.trackingCode].flatMap((key) =>
        key ? [[key.toUpperCase(), booking] as const] : [],
      ),
    ),
  );
  return lines.map((line) => {
    const key = line.consignmentId.trim().toUpperCase();
    const booking = byKey.get(key);
    const match = matchOf(line, booking);
    return {
      ...line,
      consignmentId: key,
      match,
      booking: booking ?? null,
      expectedPaisa: match === "amount_mismatch" && booking ? booking.codPaisa : null,
      branchId: booking?.branchId ?? null,
    };
  });
}

/** Parcels that came back to us or were never sent: the courier collected nothing for them. */
const NEVER_COLLECTED: readonly BookingRow["status"][] = ["returned", "cancelled", "failed"];

/**
 * Lines that clear a parcel's cash: matched ones and, when accepted, differing ones of ours and
 * ones our tracking has not seen delivered yet (never a parcel that came back: its sale was
 * returned, so its cash is no longer owed).
 */
const clears = (line: MatchedLine): boolean => {
  if (line.booking === null) return false;
  if (line.match === "matched" || line.match === "amount_mismatch") return true;
  return line.match === "not_delivered" && !NEVER_COLLECTED.includes(line.booking.status);
};

/** Under one taka (never collected) is rounding; any other shortfall is the courier's loss to us. */
function gapPostings(
  line: MatchedLine,
  owed: number,
  rounding: number,
  memo: string,
): PostingLine[] {
  const short = owed - line.codPaisa;
  if (short > 0) {
    const account = short === rounding ? "cash_rounding" : "courier_charges";
    return [{ account, debitPaisa: short, branchId: line.branchId, memo }];
  }
  if (short < 0) {
    return [{ account: "other_income", creditPaisa: -short, branchId: line.branchId, memo }];
  }
  return [];
}

export async function get(id: string): Promise<CourierRemittanceDto> {
  const { rows } = await repository.listRemittances(db, eq(courierRemittances.id, id), [], {
    limit: 1,
    offset: 0,
  });
  const [row] = rows;
  if (!row) throw notFound("Remittance");
  const lines = await repository.remittanceLines(db, id);
  const { remittance } = row;
  return {
    id: remittance.id,
    courier: remittance.courier,
    paidOn: remittance.paidOn,
    reference: remittance.reference,
    cashAccount: { id: remittance.cashAccountId, name: row.cashAccountName },
    status: remittance.status,
    codPaisa: remittance.codPaisa,
    feePaisa: remittance.feePaisa,
    netPaisa: remittance.netPaisa,
    matchedLines: remittance.matchedLines,
    exceptionLines: remittance.exceptionLines,
    note: remittance.note,
    journalEntryId: remittance.journalEntryId,
    createdBy: { id: remittance.createdBy, name: row.createdByName },
    postedBy: remittance.postedBy
      ? { id: remittance.postedBy, name: row.postedByName ?? "" }
      : null,
    createdAt: remittance.createdAt.toISOString(),
    postedAt: remittance.postedAt?.toISOString() ?? null,
    lines: lines.map(({ line, orderId, orderNumber, branchCode, branchName }) => ({
      id: line.id,
      lineNo: line.lineNo,
      consignmentId: line.consignmentId,
      codPaisa: line.codPaisa,
      feePaisa: line.feePaisa,
      match: line.match,
      bookingId: line.bookingId,
      order: orderId ? { id: orderId, number: orderNumber ?? "" } : null,
      expectedPaisa: line.expectedPaisa,
      branch: line.branchId
        ? { id: line.branchId, code: branchCode ?? "", name: branchName ?? "" }
        : null,
    })),
  };
}

const SORT_COLUMNS = {
  paidOn: courierRemittances.paidOn,
  createdAt: courierRemittances.createdAt,
  netPaisa: courierRemittances.netPaisa,
} as const;

export async function list(
  query: z.output<typeof courierRemittanceListQuerySchema>,
): Promise<{ rows: CourierRemittanceDto[]; total: number }> {
  const where = and(
    query.courier ? eq(courierRemittances.courier, query.courier) : undefined,
    query.status ? eq(courierRemittances.status, query.status) : undefined,
    query.from ? gte(courierRemittances.paidOn, query.from) : undefined,
    query.to ? lte(courierRemittances.paidOn, query.to) : undefined,
    query.q ? eq(courierRemittances.reference, query.q.trim()) : undefined,
  );
  const by = query.sort.direction === "asc" ? asc : desc;
  const { rows, total } = await repository.listRemittances(
    db,
    where,
    [by(SORT_COLUMNS[query.sort.field])],
    pageWindow(query),
  );
  // Each remittance's lines are read on their own (a page holds at most a few dozen).
  return { rows: await Promise.all(rows.map((row) => get(row.remittance.id))), total };
}

export async function create(
  context: AuthedContext,
  body: z.output<typeof createCourierRemittanceBodySchema>,
): Promise<{ remittance: CourierRemittanceDto; created: boolean }> {
  const existing = await repository.findRemittance(db, body.id);
  if (existing) {
    if (existing.courier !== body.courier || existing.reference !== body.reference) {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "This id was used for another remittance");
    }
    return { remittance: await get(body.id), created: false };
  }
  if (await repository.findRemittanceByReference(db, body.courier, body.reference)) {
    throw conflictError(CONFLICT_REASONS.DUPLICATE, "This remittance was entered already", {
      reference: body.reference,
    });
  }
  const account = await cashAccountsRepository.findAccount(db, body.cashAccountId);
  if (!account || account.type !== "bank" || !account.isActive) {
    throw ruleError(BUSINESS_RULES.SETTLEMENT_MISMATCH, "Choose an active bank account", {
      cashAccountId: body.cashAccountId,
    });
  }
  const cod = addPaisa(...body.lines.map((line) => paisa(line.codPaisa)));
  const fee = addPaisa(...body.lines.map((line) => paisa(line.feePaisa)));
  if (cod - fee !== body.netPaisa) {
    throw ruleError(
      BUSINESS_RULES.SETTLEMENT_MISMATCH,
      `The lines come to ${formatBDT(paisa(cod - fee))} after charges, not ${formatBDT(paisa(body.netPaisa))}`,
      { codPaisa: cod, feePaisa: fee, netPaisa: body.netPaisa },
    );
  }
  const lines = await matchLines(body.courier, body.lines);
  const matched = lines.filter((line) => line.match === "matched").length;
  await db.transaction(async (tx) => {
    await repository.insertRemittance(
      tx,
      {
        id: body.id,
        courier: body.courier,
        paidOn: body.paidOn,
        reference: body.reference,
        cashAccountId: body.cashAccountId,
        codPaisa: cod,
        feePaisa: fee,
        netPaisa: body.netPaisa,
        matchedLines: matched,
        exceptionLines: lines.length - matched,
        note: body.note,
        createdBy: context.actor.id,
      },
      lines.map((line, index) => ({
        id: newId(),
        remittanceId: body.id,
        lineNo: index + 1,
        consignmentId: line.consignmentId,
        codPaisa: line.codPaisa,
        feePaisa: line.feePaisa,
        match: line.match,
        bookingId: line.booking?.id ?? null,
        expectedPaisa: line.expectedPaisa,
        branchId: line.branchId,
      })),
    );
    await audit.record(tx, context, {
      action: "courier_remittance.created",
      entityType: "courier_remittance",
      entityId: body.id,
      branchId: null,
      after: {
        courier: body.courier,
        reference: body.reference,
        netPaisa: body.netPaisa,
        lines: lines.length,
      },
    });
  });
  return { remittance: await get(body.id), created: true };
}

/** Postings of one line. A parcel of ours clears what the courier owed for it. */
function linePostings(line: MatchedLine): PostingLine[] {
  const memo = `Courier parcel ${line.consignmentId}`;
  const fee: PostingLine[] =
    line.feePaisa > 0
      ? [{ account: "courier_charges", debitPaisa: line.feePaisa, branchId: line.branchId, memo }]
      : [];
  if (line.booking && clears(line)) {
    const owed = line.booking.codPaisa + line.booking.roundingPaisa;
    const cash: PostingLine[] =
      owed > 0
        ? [{ account: "cod_receivable", creditPaisa: owed, branchId: line.branchId, memo }]
        : [];
    return [...cash, ...gapPostings(line, owed, line.booking.roundingPaisa, memo), ...fee];
  }
  const money: PostingLine[] =
    line.codPaisa > 0
      ? [{ account: "other_income", creditPaisa: line.codPaisa, branchId: null, memo }]
      : [];
  return [...money, ...fee];
}

export async function post(
  context: AuthedContext,
  id: string,
  body: z.output<typeof postCourierRemittanceBodySchema>,
  now = new Date(),
): Promise<CourierRemittanceDto> {
  await db.transaction(async (tx) => {
    const remittance = await repository.lockRemittance(tx, id);
    if (!remittance) throw notFound("Remittance");
    if (remittance.status !== "draft") {
      throw conflictError(CONFLICT_REASONS.INVALID_STATE, "Only a draft remittance is posted", {
        status: remittance.status,
      });
    }
    const stored = await repository.remittanceLines(tx, id);
    const lines = await matchLines(
      remittance.courier,
      stored.map(({ line }) => line),
    );
    const exceptions = lines.filter((line) => line.match !== "matched");
    if (exceptions.length > 0 && !body.acceptExceptions) {
      throw ruleError(
        BUSINESS_RULES.SETTLEMENT_MISMATCH,
        `${String(exceptions.length)} lines do not match our delivered parcels; check them or accept them as exceptions`,
        { lines: exceptions.map((line) => line.consignmentId) },
      );
    }
    const account = await cashAccountsRepository.findAccount(tx, remittance.cashAccountId);
    if (!account) throw notFound("Bank account");
    const bank: PostingLine =
      remittance.netPaisa >= 0
        ? { account: { id: account.ledgerAccountId }, debitPaisa: remittance.netPaisa }
        : { account: { id: account.ledgerAccountId }, creditPaisa: -remittance.netPaisa };
    const journalEntryId = await posting.post(tx, context, {
      sourceType: "courier_remittance",
      sourceId: id,
      businessDate:
        businessDateOf(now) < remittance.paidOn ? businessDateOf(now) : remittance.paidOn,
      branchId: account.branchId,
      memo: `${remittance.courier} remittance ${remittance.reference}`,
      lines: [...(remittance.netPaisa === 0 ? [] : [bank]), ...lines.flatMap(linePostings)],
    });
    await repository.markRemitted(
      tx,
      id,
      lines.filter(clears).flatMap((line) => line.booking?.id ?? []),
    );
    await repository.updateRemittance(tx, id, {
      status: "posted",
      journalEntryId,
      postedBy: context.actor.id,
      postedAt: now,
      matchedLines: lines.length - exceptions.length,
      exceptionLines: exceptions.length,
      note: body.note ?? remittance.note,
    });
    await audit.record(tx, context, {
      action: "courier_remittance.posted",
      entityType: "courier_remittance",
      entityId: id,
      branchId: null,
      after: { netPaisa: remittance.netPaisa, exceptions: exceptions.length },
      ...(body.note ? { reason: body.note } : {}),
    });
  });
  return get(id);
}

export async function cancel(context: AuthedContext, id: string): Promise<CourierRemittanceDto> {
  await db.transaction(async (tx) => {
    const remittance = await repository.lockRemittance(tx, id);
    if (!remittance) throw notFound("Remittance");
    if (remittance.status !== "draft") {
      throw conflictError(
        CONFLICT_REASONS.INVALID_STATE,
        "A posted remittance is corrected with a journal, not cancelled",
        { status: remittance.status },
      );
    }
    await repository.updateRemittance(tx, id, { status: "cancelled", cancelledAt: new Date() });
    await audit.record(tx, context, {
      action: "courier_remittance.cancelled",
      entityType: "courier_remittance",
      entityId: id,
      branchId: null,
    });
  });
  return get(id);
}

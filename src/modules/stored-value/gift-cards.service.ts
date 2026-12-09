/**
 * Gift cards and vouchers (MKT-05, POS-23; task 7.7, D-169). A card's number is 16 digits; only
 * its SHA-256 and last four digits are kept. Printed stock is made in batches (inactive) and
 * loaded when sold; e-cards are made at the sale and their number is shown once. Money taken for
 * a card is a liability (`gift_card_liability`) until the card pays a bill, is refunded onto, or
 * expires (breakage income). The balance changes only here, with an append-only ledger row, under
 * a lock on the card; everything of one document is one transaction with its journal entry,
 * drawer row and audit row.
 */
import { createHash, randomInt } from "node:crypto";
import {
  BUSINESS_RULES,
  CONFLICT_REASONS,
  addMonths,
  businessDateOf,
  giftCardCodeSchema,
  maskGiftCardCode,
  type GiftCardAction,
  type GiftCardBalanceDto,
  type GiftCardBatchDto,
  type GiftCardDto,
  type GiftCardEntryDto,
  type GiftCardMovementKind,
  type GiftCardSaleDto,
  type GiftCardSource,
  type adjustGiftCardBodySchema,
  type createGiftCardBatchBodySchema,
  type giftCardListQuerySchema,
  type issueComplimentaryGiftCardBodySchema,
  type sellGiftCardsBodySchema,
} from "@supershop/shared";
import { and, asc, desc, eq, type SQL } from "drizzle-orm";
import type { z } from "zod";
import { db, type Tx } from "../../db/client";
import { giftCards } from "../../db/schema";
import { AppError, conflictError, notFound, ruleError } from "../../lib/errors";
import { newId } from "../../lib/ids";
import { pageWindow } from "../../lib/pagination";
import { systemContext, type AuthedContext, type RequestContext } from "../../lib/request-context";
import { PAYMENT_ACCOUNT } from "../accounting/document-postings";
import * as posting from "../accounting/posting.service";
import * as audit from "../audit/audit.service";
import { isBranchVisible, resolveBranchId } from "../inventory/scope";
import { issueNumber } from "../org/number-series.service";
import { assertMethodsEnabled, getSetting } from "../org/settings.service";
import { lockOpenShiftOf, recordCash } from "../shifts/shifts.service";
import * as holdsRepository from "../sync/holds.repository";
import * as repository from "./gift-cards.repository";
import type { GiftCardRow } from "./gift-cards.repository";

export function hashCode(code: string): string {
  return createHash("sha256").update(`gift-card:${code}`).digest("hex");
}

function newCode(): string {
  let code = String(randomInt(1, 10));
  for (let i = 1; i < 16; i += 1) code += String(randomInt(0, 10));
  return code;
}

function invalidCard(message: string, details?: Record<string, unknown>): AppError {
  return ruleError(BUSINESS_RULES.GIFT_CARD_INVALID, message, details);
}

// Ledger -----------------------------------------------------------------------------------------

const SIGN: Readonly<Record<GiftCardMovementKind, 1 | -1 | 0>> = {
  sale: 1,
  redeem: -1,
  refund: 1,
  adjust: 0,
  expire: -1,
  reversal: 1,
};

/** The one writer of a card's balance: the card must be locked by the caller. */
async function post(
  tx: Tx,
  card: GiftCardRow,
  entry: {
    readonly kind: GiftCardMovementKind;
    readonly amountPaisa: number;
    readonly branchId: string | null;
    readonly businessDate: string;
    readonly refType: string;
    readonly refId: string;
    readonly note?: string | null;
    readonly createdBy: string | null;
  },
): Promise<GiftCardRow> {
  const sign = SIGN[entry.kind];
  if (
    !Number.isSafeInteger(entry.amountPaisa) ||
    entry.amountPaisa === 0 ||
    (sign !== 0 && Math.sign(entry.amountPaisa) !== sign)
  ) {
    throw new AppError("INTERNAL", `invalid gift card ${entry.kind}: ${entry.amountPaisa}`);
  }
  const balanceAfterPaisa = card.balancePaisa + entry.amountPaisa;
  // D-254: a desktop counter's open holds are already promised to its bills.
  const heldPaisa =
    entry.kind === "redeem" ? await holdsRepository.heldOnGiftCard(tx, card.id, new Date()) : 0;
  if (balanceAfterPaisa < heldPaisa) {
    throw ruleError(
      BUSINESS_RULES.GIFT_CARD_INSUFFICIENT,
      `The gift card ${maskGiftCardCode(card.last4)} holds less than this`,
      { balancePaisa: card.balancePaisa, heldPaisa, neededPaisa: -entry.amountPaisa },
    );
  }
  await repository.insertEntry(tx, {
    id: newId(),
    giftCardId: card.id,
    kind: entry.kind,
    amountPaisa: entry.amountPaisa,
    balanceAfterPaisa,
    branchId: entry.branchId,
    businessDate: entry.businessDate,
    refType: entry.refType,
    refId: entry.refId,
    note: entry.note ?? null,
    createdBy: entry.createdBy,
  });
  await repository.updateCard(tx, card.id, { balancePaisa: balanceAfterPaisa });
  return { ...card, balancePaisa: balanceAfterPaisa };
}

// Views ------------------------------------------------------------------------------------------

type CardWithNames = Awaited<ReturnType<typeof repository.cardsWithNames>>[number];

function cardDto(row: CardWithNames): GiftCardDto {
  const { card } = row;
  return {
    id: card.id,
    maskedCode: maskGiftCardCode(card.last4),
    last4: card.last4,
    status: card.status,
    source: card.source,
    initialPaisa: card.initialPaisa,
    balancePaisa: card.balancePaisa,
    expiresOn: card.expiresOn,
    customer: card.customerId ? { id: card.customerId, name: row.customerName ?? "" } : null,
    batchId: card.batchId,
    soldAt: card.soldAt?.toISOString() ?? null,
    soldBranch: row.branch?.id ? row.branch : null,
    blockedReason: card.blockedReason,
    createdAt: card.createdAt.toISOString(),
  };
}

export async function get(id: string): Promise<GiftCardDto> {
  const [row] = await repository.cardsWithNames(db, eq(giftCards.id, id));
  if (!row) throw notFound("Gift card");
  return cardDto(row);
}

/** Staff look a card up by its number (sent in the body, never in a URL). */
export async function lookup(code: string): Promise<GiftCardDto> {
  const [row] = await repository.cardsWithNames(db, eq(giftCards.codeHash, hashCode(code)));
  if (!row) throw notFound("Gift card");
  return cardDto(row);
}

/** The public balance check: a card that was never sold is "not found" like a wrong number. */
export async function balance(code: string): Promise<GiftCardBalanceDto> {
  const card = await repository.findByHash(db, hashCode(code));
  if (!card || card.status === "inactive") throw notFound("Gift card");
  return {
    maskedCode: maskGiftCardCode(card.last4),
    status: card.status,
    balancePaisa: card.balancePaisa,
    expiresOn: card.expiresOn,
  };
}

export async function list(
  query: z.output<typeof giftCardListQuerySchema>,
): Promise<{ rows: GiftCardDto[]; total: number }> {
  const where = and(
    query.status ? eq(giftCards.status, query.status) : undefined,
    query.source ? eq(giftCards.source, query.source) : undefined,
    query.customerId ? eq(giftCards.customerId, query.customerId) : undefined,
    query.batchId ? eq(giftCards.batchId, query.batchId) : undefined,
    query.last4 ? eq(giftCards.last4, query.last4) : undefined,
  );
  const by = query.sort.direction === "asc" ? asc : desc;
  const column =
    query.sort.field === "balancePaisa"
      ? giftCards.balancePaisa
      : query.sort.field === "expiresOn"
        ? giftCards.expiresOn
        : giftCards.createdAt;
  const { rows, total } = await repository.listCards(db, where, [by(column)], pageWindow(query));
  return { rows: rows.map(cardDto), total };
}

export async function entries(
  id: string,
  query: { page: number; pageSize: number; sort: { direction: "asc" | "desc" } },
): Promise<{ rows: GiftCardEntryDto[]; total: number }> {
  await get(id);
  const { rows, total } = await repository.entriesOf(
    db,
    id,
    query.sort.direction === "asc",
    pageWindow(query),
  );
  return {
    rows: rows.map(({ entry, branch, userName }) => ({
      id: entry.id,
      kind: entry.kind,
      amountPaisa: entry.amountPaisa,
      balanceAfterPaisa: entry.balanceAfterPaisa,
      branch: branch?.id ? branch : null,
      businessDate: entry.businessDate,
      ref: entry.refType && entry.refId ? { type: entry.refType, id: entry.refId } : null,
      note: entry.note,
      createdBy: entry.createdBy ? { id: entry.createdBy, name: userName ?? "" } : null,
      createdAt: entry.createdAt.toISOString(),
    })),
    total,
  };
}

export async function getSale(
  context: AuthedContext,
  id: string,
  codes: ReadonlyMap<string, string> = new Map(),
): Promise<GiftCardSaleDto> {
  const row = await repository.findTransaction(db, id);
  if (
    !row ||
    (row.tx.kind !== "gift_card_sale" && row.tx.kind !== "gift_card_issue") ||
    !isBranchVisible(context, row.tx.branchId)
  ) {
    throw notFound("Gift card sale");
  }
  const cards = await repository.cardsOfTransaction(db, id);
  return {
    id,
    number: row.tx.number,
    branch: row.branch,
    businessDate: row.tx.businessDate,
    customer: row.tx.customerId ? { id: row.tx.customerId, name: row.customerName ?? "" } : null,
    method: row.tx.method,
    amountPaisa: row.tx.amountPaisa,
    reference: row.tx.reference,
    source: row.tx.kind === "gift_card_sale" ? "sold" : "complimentary",
    reason: row.tx.kind === "gift_card_issue" ? row.tx.note : null,
    cards: cards.map((card) => ({
      id: card.id,
      maskedCode: maskGiftCardCode(card.last4),
      amountPaisa: card.amountPaisa,
      expiresOn: card.expiresOn,
      code: codes.get(card.id) ?? null,
    })),
    createdBy: row.tx.createdBy ? { id: row.tx.createdBy, name: row.userName ?? "" } : null,
    createdAt: row.tx.createdAt.toISOString(),
  };
}

// Printed stock ----------------------------------------------------------------------------------

export async function createBatch(
  context: AuthedContext,
  body: z.output<typeof createGiftCardBatchBodySchema>,
): Promise<{ batch: GiftCardBatchDto; created: boolean }> {
  const existing = await repository.findBatch(db, body.id);
  if (existing) {
    if (existing.count !== body.count) {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "A different batch has this id");
    }
    return {
      batch: {
        id: existing.id,
        count: existing.count,
        note: existing.note,
        codes: null,
        createdAt: existing.createdAt.toISOString(),
      },
      created: false,
    };
  }
  const now = new Date();
  const codes: string[] = [];
  await db.transaction(async (tx) => {
    await repository.insertBatch(tx, {
      id: body.id,
      count: body.count,
      note: body.note,
      createdBy: context.actor.id,
      createdAt: now,
    });
    let wanted = body.count;
    while (wanted > 0) {
      const fresh = Array.from({ length: wanted }, newCode);
      const taken = await repository.insertCards(
        tx,
        fresh.map((code) => ({
          id: newId(),
          codeHash: hashCode(code),
          last4: code.slice(-4),
          batchId: body.id,
        })),
      );
      for (const code of fresh) if (!taken.has(hashCode(code))) codes.push(code);
      wanted = body.count - codes.length;
    }
    await audit.record(tx, context, {
      action: "gift_card.batch_created",
      entityType: "gift_card_batch",
      entityId: body.id,
      branchId: null,
      after: { count: body.count, note: body.note },
    });
  });
  return {
    batch: { id: body.id, count: body.count, note: body.note, codes, createdAt: now.toISOString() },
    created: true,
  };
}

// Loading cards (sale or complimentary) ----------------------------------------------------------

async function assertAmount(amountPaisa: number, index: number): Promise<void> {
  const min = await getSetting("payments.giftCardMinPaisa", undefined, db);
  const max = await getSetting("payments.giftCardMaxPaisa", undefined, db);
  if (amountPaisa < min || amountPaisa > max) {
    throw ruleError(
      BUSINESS_RULES.GIFT_CARD_AMOUNT,
      "A gift card is loaded with between the smallest and largest amounts set",
      { index, minPaisa: min, maxPaisa: max },
    );
  }
}

/** Loads cards (printed numbers or new e-cards) inside the document's transaction. */
async function loadCards(
  tx: Tx,
  context: AuthedContext,
  doc: {
    readonly id: string;
    readonly branchId: string;
    readonly businessDate: string;
    readonly source: GiftCardSource;
    readonly customerId: string | null;
    readonly now: Date;
    readonly cards: readonly { code: string | null; amountPaisa: number }[];
  },
): Promise<Map<string, string>> {
  const months = await getSetting("payments.giftCardValidityMonths", undefined, tx);
  const expiresOn = months === 0 ? null : addMonths(doc.businessDate, months);
  const newCodes = new Map<string, string>();
  const seen = new Set<string>();
  for (const [index, item] of doc.cards.entries()) {
    let card: GiftCardRow | null;
    if (item.code !== null) {
      const hash = hashCode(item.code);
      if (seen.has(hash)) throw invalidCard("A card is listed twice", { index });
      seen.add(hash);
      card = await repository.lockByHash(tx, hash);
      if (!card) throw invalidCard("No gift card has this number", { index });
      if (card.status !== "inactive") {
        throw invalidCard("This gift card was sold or issued already", { index });
      }
    } else {
      let code = newCode();
      while ((await repository.insertCards(tx, [newCardRow(code)])).size > 0) code = newCode();
      card = await repository.lockByHash(tx, hashCode(code));
      if (!card) throw new AppError("INTERNAL", "new gift card missing");
      newCodes.set(card.id, code);
    }
    await repository.updateCard(tx, card.id, {
      status: "active",
      source: doc.source,
      initialPaisa: item.amountPaisa,
      expiresOn,
      customerId: doc.customerId,
      soldAt: doc.now,
      soldBranchId: doc.branchId,
    });
    await post(
      tx,
      { ...card, status: "active" },
      {
        kind: "sale",
        amountPaisa: item.amountPaisa,
        branchId: doc.branchId,
        businessDate: doc.businessDate,
        refType: "stored_value",
        refId: doc.id,
        createdBy: context.actor.id,
      },
    );
  }
  return newCodes;
}

function newCardRow(code: string) {
  return { id: newId(), codeHash: hashCode(code), last4: code.slice(-4) };
}

async function existingDoc(
  context: AuthedContext,
  id: string,
  kind: "gift_card_sale" | "gift_card_issue",
  amountPaisa: number,
): Promise<GiftCardSaleDto | null> {
  const row = await repository.findTransaction(db, id);
  if (!row) return null;
  if (row.tx.kind !== kind || row.tx.amountPaisa !== amountPaisa) {
    throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "A different document has this id");
  }
  return getSale(context, id);
}

export async function sell(
  context: AuthedContext,
  body: z.output<typeof sellGiftCardsBodySchema>,
): Promise<{ sale: GiftCardSaleDto; created: boolean }> {
  const amountPaisa = body.cards.reduce((sum, card) => sum + card.amountPaisa, 0);
  const existing = await existingDoc(context, body.id, "gift_card_sale", amountPaisa);
  if (existing) return { sale: existing, created: false };
  for (const [index, card] of body.cards.entries()) await assertAmount(card.amountPaisa, index);
  const branchId = resolveBranchId(context);
  const now = new Date();
  const businessDate = businessDateOf(now);
  const codes = await db.transaction(async (tx) => {
    await assertMethodsEnabled(branchId, [body.method], tx);
    const shift =
      body.method === "cash"
        ? await lockOpenShiftOf(tx, context.actor.id, context.terminalId)
        : null;
    const number = await issueNumber(tx, { branchId, docType: "stored_value", businessDate });
    await repository.insertTransaction(tx, {
      id: body.id,
      number,
      kind: "gift_card_sale",
      branchId,
      terminalId: shift?.terminalId ?? context.terminalId,
      shiftId: shift?.id ?? null,
      businessDate,
      customerId: body.customerId,
      method: body.method,
      amountPaisa,
      reference: body.reference,
      note: body.notes,
      createdBy: context.actor.id,
      createdAt: now,
    });
    const made = await loadCards(tx, context, {
      id: body.id,
      branchId,
      businessDate,
      source: "sold",
      customerId: body.customerId,
      now,
      cards: body.cards,
    });
    // ACC-02: money received for value the shop still owes in goods (MKT-05).
    await posting.post(tx, context, {
      sourceType: "stored_value",
      sourceId: body.id,
      businessDate,
      branchId,
      memo: `Gift cards sold ${number}`,
      lines: [
        { account: PAYMENT_ACCOUNT[body.method], debitPaisa: amountPaisa },
        { account: "gift_card_liability", creditPaisa: amountPaisa },
      ],
    });
    if (shift) {
      await recordCash(tx, {
        shift,
        type: "gift_card",
        amountPaisa,
        refType: "stored_value",
        refId: body.id,
        createdBy: context.actor.id,
      });
    }
    await audit.record(tx, context, {
      action: "gift_card.sold",
      entityType: "stored_value",
      entityId: body.id,
      branchId,
      after: { number, method: body.method, amountPaisa, cards: body.cards.length },
    });
    return made;
  });
  return { sale: await getSale(context, body.id, codes), created: true };
}

/** A free card (promotional voucher or goodwill): a marketing cost, not money received. */
export async function issueComplimentary(
  context: AuthedContext,
  body: z.output<typeof issueComplimentaryGiftCardBodySchema>,
): Promise<{ sale: GiftCardSaleDto; created: boolean }> {
  const existing = await existingDoc(context, body.id, "gift_card_issue", body.amountPaisa);
  if (existing) return { sale: existing, created: false };
  await assertAmount(body.amountPaisa, 0);
  const branchId = resolveBranchId(context);
  const now = new Date();
  const businessDate = businessDateOf(now);
  const codes = await db.transaction(async (tx) => {
    const number = await issueNumber(tx, { branchId, docType: "stored_value", businessDate });
    await repository.insertTransaction(tx, {
      id: body.id,
      number,
      kind: "gift_card_issue",
      branchId,
      terminalId: context.terminalId,
      businessDate,
      customerId: body.customerId,
      method: null,
      amountPaisa: body.amountPaisa,
      note: body.reason,
      createdBy: context.actor.id,
      createdAt: now,
    });
    const made = await loadCards(tx, context, {
      id: body.id,
      branchId,
      businessDate,
      source: "complimentary",
      customerId: body.customerId,
      now,
      cards: [{ code: body.code, amountPaisa: body.amountPaisa }],
    });
    await posting.post(tx, context, {
      sourceType: "stored_value",
      sourceId: body.id,
      businessDate,
      branchId,
      memo: `Complimentary gift card ${number}`,
      lines: [
        { account: "loyalty_expense", debitPaisa: body.amountPaisa },
        { account: "gift_card_liability", creditPaisa: body.amountPaisa },
      ],
    });
    await audit.record(tx, context, {
      action: "gift_card.issued",
      entityType: "stored_value",
      entityId: body.id,
      branchId,
      after: { number, amountPaisa: body.amountPaisa, reason: body.reason },
    });
    return made;
  });
  return { sale: await getSale(context, body.id, codes), created: true };
}

// Staff actions ----------------------------------------------------------------------------------

export async function act(
  context: AuthedContext,
  id: string,
  body: { action: GiftCardAction; reason: string },
): Promise<GiftCardDto> {
  await db.transaction(async (tx) => {
    const card = await repository.lockById(tx, id);
    if (!card) throw notFound("Gift card");
    const today = businessDateOf(new Date());
    let status: GiftCardRow["status"];
    if (body.action === "block") {
      if (card.status !== "active") {
        throw conflictError(CONFLICT_REASONS.INVALID_STATE, "Only an active card can be blocked");
      }
      status = "blocked";
    } else {
      if (card.status !== "blocked") {
        throw conflictError(CONFLICT_REASONS.INVALID_STATE, "This card is not blocked");
      }
      status = card.expiresOn !== null && card.expiresOn < today ? "expired" : "active";
    }
    await repository.updateCard(tx, id, {
      status,
      blockedReason: body.action === "block" ? body.reason : null,
    });
    await audit.record(tx, context, {
      action: body.action === "block" ? "gift_card.blocked" : "gift_card.unblocked",
      entityType: "gift_card",
      entityId: id,
      branchId: null,
      before: { status: card.status },
      after: { status, reason: body.reason },
    });
  });
  return get(id);
}

/** A correction by hand: up is a marketing cost, down is other income. */
export async function adjust(
  context: AuthedContext,
  id: string,
  body: z.output<typeof adjustGiftCardBodySchema>,
): Promise<GiftCardDto> {
  if (await repository.entryExists(db, "gift_card_adjustment", body.id)) return get(id);
  const branchId = resolveBranchId(context);
  await db.transaction(async (tx) => {
    const card = await repository.lockById(tx, id);
    if (!card) throw notFound("Gift card");
    if (card.status === "inactive") throw invalidCard("This card was never sold or issued");
    const businessDate = businessDateOf(new Date());
    const after = await post(tx, card, {
      kind: "adjust",
      amountPaisa: body.amountPaisa,
      branchId,
      businessDate,
      refType: "gift_card_adjustment",
      refId: body.id,
      note: body.reason,
      createdBy: context.actor.id,
    });
    const amount = Math.abs(body.amountPaisa);
    await posting.post(tx, context, {
      sourceType: "gift_card_adjustment",
      sourceId: body.id,
      businessDate,
      branchId,
      memo: `Gift card ${maskGiftCardCode(card.last4)} adjusted: ${body.reason}`,
      lines:
        body.amountPaisa > 0
          ? [
              { account: "loyalty_expense", debitPaisa: amount },
              { account: "gift_card_liability", creditPaisa: amount },
            ]
          : [
              { account: "gift_card_liability", debitPaisa: amount },
              { account: "other_income", creditPaisa: amount },
            ],
    });
    await audit.record(tx, context, {
      action: "gift_card.adjusted",
      entityType: "gift_card",
      entityId: id,
      branchId,
      before: { balancePaisa: card.balancePaisa },
      after: { balancePaisa: after.balancePaisa, reason: body.reason },
    });
  });
  return get(id);
}

// Paying with a card (POS-23) --------------------------------------------------------------------

/**
 * Takes a sale's gift card payments off their cards (inside the sale's transaction). Each
 * payment's reference is the card number; returns the masked numbers to store instead.
 */
export async function redeemForSale(
  tx: Tx,
  sale: {
    readonly saleId: string;
    readonly branchId: string;
    readonly businessDate: string;
    readonly createdBy: string;
    readonly payments: readonly {
      reference: string | null;
      amountPaisa: number;
      /** D-254: the card a desktop counter's hold named (the counter never keeps the number). */
      giftCardId?: string;
    }[];
  },
): Promise<string[]> {
  const masked: string[] = [];
  for (const [index, payment] of sale.payments.entries()) {
    let card: GiftCardRow | null;
    if (payment.giftCardId) {
      card = await repository.lockById(tx, payment.giftCardId);
    } else {
      const parsed = giftCardCodeSchema.safeParse(payment.reference ?? "");
      if (!parsed.success) throw invalidCard("Enter the gift card's 16-digit number", { index });
      card = await repository.lockByHash(tx, hashCode(parsed.data));
    }
    assertUsable(card, sale.businessDate, index);
    await post(tx, card, {
      kind: "redeem",
      amountPaisa: -payment.amountPaisa,
      branchId: sale.branchId,
      businessDate: sale.businessDate,
      refType: "sale",
      refId: sale.saleId,
      createdBy: sale.createdBy,
    });
    masked.push(maskGiftCardCode(card.last4));
  }
  return masked;
}

/** A card pays only when sold, not blocked and not past its expiry (07 §15). */
export function assertUsable(
  card: GiftCardRow | null,
  businessDate: string,
  index = 0,
): asserts card is GiftCardRow {
  if (!card || card.status === "inactive") {
    throw invalidCard("No sold gift card has this number", { index });
  }
  if (card.status === "blocked") throw invalidCard("This gift card is blocked", { index });
  if (card.status === "expired" || (card.expiresOn !== null && card.expiresOn < businessDate)) {
    throw invalidCard("This gift card has expired", { index, expiresOn: card.expiresOn });
  }
}

/** A void gives each card back what the sale took from it. */
export async function restoreForVoid(
  tx: Tx,
  sale: { saleId: string; branchId: string; businessDate: string; createdBy: string },
): Promise<number> {
  let total = 0;
  for (const row of await repository.saleCardBalances(tx, sale.saleId)) {
    const amount = row.redeemedPaisa - row.refundedPaisa;
    if (amount <= 0) continue;
    const card = await repository.lockById(tx, row.giftCardId);
    if (!card) continue;
    await post(tx, card, {
      kind: "reversal",
      amountPaisa: amount,
      branchId: sale.branchId,
      businessDate: sale.businessDate,
      refType: "sale_void",
      refId: sale.saleId,
      createdBy: sale.createdBy,
    });
    total += amount;
  }
  return total;
}

/** A return puts its gift card share back on the sale's cards, in the order they paid. */
export async function refundForReturn(
  tx: Tx,
  ret: {
    readonly saleId: string;
    readonly returnId: string;
    readonly amountPaisa: number;
    readonly branchId: string;
    readonly businessDate: string;
    readonly createdBy: string;
  },
): Promise<void> {
  let left = ret.amountPaisa;
  for (const row of await repository.saleCardBalances(tx, ret.saleId)) {
    if (left <= 0) break;
    const room = row.redeemedPaisa - row.refundedPaisa;
    const amount = Math.min(room, left);
    if (amount <= 0) continue;
    const card = await repository.lockById(tx, row.giftCardId);
    if (!card) continue;
    await post(tx, card, {
      kind: "refund",
      amountPaisa: amount,
      branchId: ret.branchId,
      businessDate: ret.businessDate,
      refType: "sale_return",
      refId: ret.returnId,
      createdBy: ret.createdBy,
    });
    left -= amount;
  }
  if (left > 0) throw new AppError("INTERNAL", "gift card refund exceeds what the cards paid");
}

// Expiry (job) -----------------------------------------------------------------------------------

/** Job `gift-card-expiry`: balances past their date become breakage income. */
export async function expireDue(
  now = new Date(),
  context: RequestContext = systemContext(`job:gift-card-expiry:${newId()}`),
): Promise<{ cards: number; amountPaisa: number }> {
  const today = businessDateOf(now);
  let cards = 0;
  let amountPaisa = 0;
  for (const id of await repository.dueForExpiry(db, today)) {
    await db.transaction(async (tx) => {
      const card = await repository.lockById(tx, id);
      if (!card || card.balancePaisa <= 0 || card.expiresOn === null || card.expiresOn >= today) {
        return;
      }
      const amount = card.balancePaisa;
      const entryId = newId();
      await post(tx, card, {
        kind: "expire",
        amountPaisa: -amount,
        branchId: card.soldBranchId,
        businessDate: today,
        refType: "gift_card_expiry",
        refId: entryId,
        createdBy: null,
      });
      await repository.updateCard(tx, id, {
        status: card.status === "active" ? "expired" : card.status,
      });
      await posting.post(tx, context, {
        sourceType: "gift_card_expiry",
        sourceId: entryId,
        businessDate: today,
        branchId: card.soldBranchId,
        memo: `Gift card ${maskGiftCardCode(card.last4)} expired`,
        lines: [
          { account: "gift_card_liability", debitPaisa: amount },
          { account: "gift_card_breakage", creditPaisa: amount },
        ],
      });
      await audit.record(tx, context, {
        action: "gift_card.expired",
        entityType: "gift_card",
        entityId: id,
        branchId: card.soldBranchId,
        before: { balancePaisa: amount, status: card.status },
        after: { balancePaisa: 0 },
      });
      cards += 1;
      amountPaisa += amount;
    });
  }
  return { cards, amountPaisa };
}

export type { SQL };

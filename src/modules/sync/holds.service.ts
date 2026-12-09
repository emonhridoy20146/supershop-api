/**
 * D-254: gift card and wallet holds of desktop counters. Gift cards and the wallet need the
 * server's balance, so a counter that is online takes the amount off the spendable balance before
 * the sale commits; the pushed sale names its holds and uses them. Offline, the counter refuses
 * these methods. An unused hold is given back by a `stored_value_release` document.
 */
import {
  BUSINESS_RULES,
  businessDateOf,
  maskGiftCardCode,
  paisa,
  subtractPaisa,
  type GiftCardBalanceDto,
  type storedValueHoldBodySchema,
  type StoredValueHoldDto,
  type StoredValueHoldMethod,
} from "@supershop/shared";
import type { z } from "zod";
import { db, type Tx } from "../../db/client";
import { notFound, ruleError } from "../../lib/errors";
import * as authRepository from "../auth/auth.repository";
import * as customersRepository from "../customers/customers.repository";
import * as storeCreditRepository from "../customers/store-credit.repository";
import * as giftCards from "../stored-value/gift-cards.service";
import * as giftCardsRepository from "../stored-value/gift-cards.repository";
import type { DeviceContext } from "./device";
import * as holdsRepository from "./holds.repository";
import type { HoldRow } from "./holds.repository";

type HoldBody = z.output<typeof storedValueHoldBodySchema>;

function invalidHold(message: string, details?: Record<string, unknown>) {
  return ruleError(BUSINESS_RULES.STORED_VALUE_HOLD_INVALID, message, details);
}

const WALLET_REFERENCE = "Wallet";

/** What is left of a balance once the holds are taken off it (never below zero). */
function spendable(balancePaisa: number, ...heldPaisa: number[]): number {
  return heldPaisa.reduce<number>(
    (left, held) => Math.max(0, subtractPaisa(paisa(left), paisa(held))),
    balancePaisa,
  );
}

async function referenceOf(tx: Tx, hold: HoldRow): Promise<string> {
  if (hold.method !== "gift_card" || !hold.giftCardId) return WALLET_REFERENCE;
  const card = await giftCardsRepository.lockById(tx, hold.giftCardId);
  return card ? maskGiftCardCode(card.last4) : WALLET_REFERENCE;
}

/** What a gift card can still pay: its balance less the counters' open holds on it. */
export async function giftCardBalance(code: string): Promise<GiftCardBalanceDto> {
  const shown = await giftCards.balance(code);
  return db.transaction(async (tx) => {
    const card = await giftCardsRepository.lockByHash(tx, giftCards.hashCode(code));
    if (!card) throw notFound("Gift card");
    const held = await holdsRepository.heldOnGiftCard(tx, card.id, new Date());
    return { ...shown, balancePaisa: spendable(shown.balancePaisa, held) };
  });
}

/**
 * Takes a hold for the counter. A retry with the same id answers the same hold; an id the counter
 * already gave back, or that names something else, is refused.
 */
export async function take(device: DeviceContext, body: HoldBody): Promise<StoredValueHoldDto> {
  const cashier = await authRepository.findUser(db, body.cashierId);
  if (!cashier || cashier.type !== "staff" || !cashier.isActive) {
    throw invalidHold("The cashier cannot take a hold", { cashierId: body.cashierId });
  }
  const now = new Date();
  return db.transaction(async (tx) => {
    const existing = await holdsRepository.lockHold(tx, body.id);
    if (existing) return answerRetry(tx, device, existing, body);

    let availablePaisa: number;
    let reference: string;
    let giftCardId: string | null = null;
    let customerId: string | null = null;
    if (body.method === "gift_card") {
      const card = await giftCardsRepository.lockByHash(
        tx,
        giftCards.hashCode(body.giftCardCode ?? ""),
      );
      giftCards.assertUsable(card, businessDateOf(now));
      const held = await holdsRepository.heldOnGiftCard(tx, card.id, now);
      availablePaisa = spendable(card.balancePaisa, held);
      if (availablePaisa < body.amountPaisa) {
        throw ruleError(
          BUSINESS_RULES.GIFT_CARD_INSUFFICIENT,
          `The gift card ${maskGiftCardCode(card.last4)} holds less than this`,
          { balancePaisa: card.balancePaisa, heldPaisa: held, neededPaisa: body.amountPaisa },
        );
      }
      giftCardId = card.id;
      reference = maskGiftCardCode(card.last4);
    } else {
      const customer = await customersRepository.findCustomer(tx, body.customerId ?? "");
      if (!customer || !customer.isActive) {
        throw invalidHold("This customer is not on the server yet: sync, then try again");
      }
      const balance = await storeCreditRepository.lockBalance(tx, customer.id);
      const held = await holdsRepository.heldOnWallet(tx, customer.id, now);
      availablePaisa = spendable(balance, held);
      if (availablePaisa < body.amountPaisa) {
        throw ruleError(
          BUSINESS_RULES.STORE_CREDIT_INSUFFICIENT,
          "The customer's store credit does not cover this",
          { balancePaisa: balance, heldPaisa: held, neededPaisa: body.amountPaisa },
        );
      }
      customerId = customer.id;
      reference = WALLET_REFERENCE;
    }
    await holdsRepository.insertHold(tx, {
      id: body.id,
      branchId: device.branchId,
      terminalId: device.terminalId,
      saleId: body.saleId,
      cashierId: cashier.id,
      method: body.method,
      giftCardId,
      customerId,
      amountPaisa: body.amountPaisa,
      status: "held",
      createdAt: now,
    });
    return {
      id: body.id,
      method: body.method,
      amountPaisa: body.amountPaisa,
      reference,
      availableAfterPaisa: spendable(availablePaisa, body.amountPaisa),
    };
  });
}

async function answerRetry(
  tx: Tx,
  device: DeviceContext,
  hold: HoldRow,
  body: HoldBody,
): Promise<StoredValueHoldDto> {
  if (hold.status === "released") throw invalidHold("This hold was given back");
  const same =
    hold.terminalId === device.terminalId &&
    hold.saleId === body.saleId &&
    hold.method === body.method &&
    hold.amountPaisa === body.amountPaisa &&
    (body.method !== "store_credit" || hold.customerId === body.customerId);
  if (!same) throw invalidHold("Another hold has this id");
  const card =
    hold.giftCardId !== null ? await giftCardsRepository.lockById(tx, hold.giftCardId) : null;
  if (
    body.method === "gift_card" &&
    card?.codeHash !== giftCards.hashCode(body.giftCardCode ?? "")
  ) {
    throw invalidHold("Another hold has this id");
  }
  const held =
    hold.giftCardId !== null
      ? await holdsRepository.heldOnGiftCard(tx, hold.giftCardId, new Date(), [hold.id])
      : await holdsRepository.heldOnWallet(tx, hold.customerId ?? "", new Date(), [hold.id]);
  const balance = card
    ? card.balancePaisa
    : await storeCreditRepository.lockBalance(tx, hold.customerId ?? "");
  return {
    id: hold.id,
    method: hold.method,
    amountPaisa: hold.amountPaisa,
    reference: await referenceOf(tx, hold),
    availableAfterPaisa: spendable(balance, held, hold.amountPaisa),
  };
}

/**
 * A `stored_value_release` document: the counter did not use the hold. Giving back a hold the
 * server never saw leaves a released row, so the hold cannot be taken afterwards.
 */
export async function release(
  device: DeviceContext,
  payload: { holdId: string; method: StoredValueHoldMethod; amountPaisa: number },
): Promise<void> {
  const now = new Date();
  await db.transaction(async (tx) => {
    const hold = await holdsRepository.lockHold(tx, payload.holdId);
    if (!hold) {
      await holdsRepository.insertHold(tx, {
        id: payload.holdId,
        branchId: device.branchId,
        terminalId: device.terminalId,
        saleId: null,
        cashierId: null,
        method: payload.method,
        amountPaisa: payload.amountPaisa,
        status: "released",
        createdAt: now,
        releasedAt: now,
      });
      return;
    }
    if (hold.terminalId !== device.terminalId) throw invalidHold("Another counter's hold");
    if (hold.status === "used")
      throw invalidHold("This hold paid its sale and cannot be given back");
    if (hold.status === "held") {
      await holdsRepository.updateHold(tx, hold.id, { status: "released", releasedAt: now });
    }
  });
}

/**
 * The pushed sale uses its holds (inside the sale's transaction, before the card and wallet
 * postings): each must be this counter's open hold for this sale, of the payment's method and
 * amount. Returns the card each gift card payment comes off and the wallet's customer.
 */
export async function useForSale(
  tx: Tx,
  sale: {
    readonly saleId: string;
    readonly terminalId: string;
    readonly customerId: string | null;
    readonly payments: readonly { method: string; amountPaisa: number }[];
    readonly holds: readonly { paymentIndex: number; holdId: string }[];
  },
): Promise<Map<number, string>> {
  const giftCardOf = new Map<number, string>();
  const now = new Date();
  for (const { paymentIndex, holdId } of sale.holds) {
    const payment = sale.payments[paymentIndex];
    const hold = await holdsRepository.lockHold(tx, holdId);
    if (
      !payment ||
      !hold ||
      hold.status !== "held" ||
      hold.terminalId !== sale.terminalId ||
      hold.saleId !== sale.saleId ||
      hold.method !== payment.method ||
      hold.amountPaisa !== payment.amountPaisa ||
      (hold.method === "store_credit" && hold.customerId !== sale.customerId)
    ) {
      throw invalidHold("The sale does not match the hold its counter took", {
        paymentIndex,
        holdId,
        holdStatus: hold?.status ?? null,
      });
    }
    await holdsRepository.updateHold(tx, hold.id, { status: "used", usedAt: now });
    if (hold.giftCardId) giftCardOf.set(paymentIndex, hold.giftCardId);
  }
  return giftCardOf;
}

/**
 * POS-27 (D-195): small change kept for the customer. When the counter has no coins for the
 * change, part of it (at most `pos.changeCreditMaxPaisa`) is credited to the customer's wallet or
 * as loyalty points instead, inside the sale's transaction, and written to the rounding ledger.
 */
import {
  BUSINESS_RULES,
  paisa,
  subtractPaisa,
  wholePointsFor,
  type ChangeCreditTarget,
  type SystemAccountKey,
} from "@supershop/shared";
import type { Tx } from "../../db/client";
import { ruleError } from "../../lib/errors";
import * as pointsService from "../customers/points.service";
import * as storeCreditService from "../customers/store-credit.service";
import { getSetting } from "../org/settings.service";

export interface ChangeCredit {
  readonly to: ChangeCreditTarget;
  readonly amountPaisa: number;
  /** Points credited (to `points` only). */
  readonly points: number | null;
}

/** Where the kept change is owed: the wallet is store credit; points are a loyalty cost given back. */
export const CHANGE_CREDIT_ACCOUNT: Readonly<Record<ChangeCreditTarget, SystemAccountKey>> = {
  wallet: "store_credit",
  points: "loyalty_expense",
};

async function reasonRefused(
  tx: Tx,
  input: {
    readonly branchId: string;
    readonly customerId: string | null;
    readonly to: ChangeCreditTarget;
    readonly amountPaisa: number;
    readonly changePaisa: number;
  },
): Promise<{ message: string; details?: Record<string, number> } | { points: number | null }> {
  if (!(await getSetting("pos.changeCreditEnabled", input.branchId, tx))) {
    return { message: "This branch hands all change back in cash" };
  }
  if (input.customerId === null) {
    return { message: "Change can be kept only for a customer: attach the customer first" };
  }
  if (input.amountPaisa > input.changePaisa) {
    return {
      message: "More change is kept than the bill gives back",
      details: { changePaisa: input.changePaisa },
    };
  }
  const maxPaisa = await getSetting("pos.changeCreditMaxPaisa", input.branchId, tx);
  if (input.amountPaisa > maxPaisa) {
    return {
      message: "Hand back the rest in cash: this is more than may be kept",
      details: { maxPaisa },
    };
  }
  if (input.to === "wallet") return { points: null };
  if (!(await getSetting("loyalty.enabled", undefined, tx))) {
    return { message: "The loyalty programme is off" };
  }
  const redeemValuePaisa = await getSetting("loyalty.redeemValuePaisa", undefined, tx);
  const points = wholePointsFor(input.amountPaisa, redeemValuePaisa);
  if (points === null) {
    return {
      message: "Points are kept in whole points; keep a multiple of one point's value",
      details: { redeemValuePaisa },
    };
  }
  return { points };
}

/**
 * Checks what the counter asked to keep. A refused request stops an online sale; an offline
 * upload (the customer already left) keeps the sale, hands nothing to the customer's account and
 * gives back a note for its review.
 */
export async function resolve(
  tx: Tx,
  input: {
    readonly branchId: string;
    readonly customerId: string | null;
    readonly request: { readonly to: ChangeCreditTarget; readonly amountPaisa: number } | null;
    readonly changePaisa: number;
    readonly offline: boolean;
  },
): Promise<{ credit: ChangeCredit | null; reviewNote: Record<string, unknown> | null }> {
  if (input.request === null) return { credit: null, reviewNote: null };
  const checked = await reasonRefused(tx, { ...input, ...input.request });
  if ("points" in checked) {
    return { credit: { ...input.request, points: checked.points }, reviewNote: null };
  }
  if (input.offline) {
    return { credit: null, reviewNote: { ...input.request, refused: checked.message } };
  }
  throw ruleError(BUSINESS_RULES.CHANGE_CREDIT_INVALID, checked.message, checked.details);
}

/** Credits the kept change to the wallet or as points (points kept from change never expire). */
export async function post(
  tx: Tx,
  input: {
    readonly credit: ChangeCredit;
    readonly customerId: string;
    readonly branchId: string;
    readonly businessDate: string;
    readonly saleId: string;
    readonly offline: boolean;
    readonly createdBy: string;
  },
): Promise<void> {
  const ref = { refType: "sale", refId: input.saleId, businessDate: input.businessDate };
  if (input.credit.to === "points") {
    await pointsService.post(tx, {
      ...ref,
      customerId: input.customerId,
      branchId: input.branchId,
      type: "change",
      points: input.credit.points ?? 0,
      expiresOn: null,
      createdBy: input.createdBy,
    });
    return;
  }
  const posted = await storeCreditService.post(tx, {
    ...ref,
    customerId: input.customerId,
    branchId: input.branchId,
    type: "change",
    amountPaisa: input.credit.amountPaisa,
    createdBy: input.createdBy,
  });
  const maxBalancePaisa = await getSetting("payments.walletMaxBalancePaisa", undefined, tx);
  if (!input.offline && posted.balanceAfterPaisa > maxBalancePaisa) {
    throw ruleError(BUSINESS_RULES.WALLET_LIMIT, "The wallet would hold more than allowed", {
      maxBalancePaisa,
      balancePaisa: subtractPaisa(paisa(posted.balanceAfterPaisa), paisa(input.credit.amountPaisa)),
    });
  }
}

/** A void takes the kept change back; refused when the customer has already spent it. */
export async function reverse(
  tx: Tx,
  input: {
    readonly sale: {
      readonly id: string;
      readonly customerId: string | null;
      readonly changeCreditTo: ChangeCreditTarget | null;
      readonly changeCreditPaisa: number;
      readonly changeCreditPoints: number | null;
    };
    readonly branchId: string;
    readonly businessDate: string;
    readonly createdBy: string;
  },
): Promise<void> {
  const { sale } = input;
  if (sale.customerId === null || sale.changeCreditTo === null) return;
  const ref = { refType: "sale_void", refId: sale.id, businessDate: input.businessDate };
  if (sale.changeCreditTo === "points") {
    await pointsService.post(tx, {
      ...ref,
      customerId: sale.customerId,
      branchId: input.branchId,
      type: "change",
      points: -(sale.changeCreditPoints ?? 0),
      createdBy: input.createdBy,
    });
    return;
  }
  await storeCreditService.post(tx, {
    ...ref,
    customerId: sale.customerId,
    branchId: input.branchId,
    type: "change",
    amountPaisa: -sale.changeCreditPaisa,
    createdBy: input.createdBy,
  });
}

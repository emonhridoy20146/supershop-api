/**
 * Store credit (POS-09): refunds kept for the customer's next purchase. The only writer of
 * `store_credit_ledger` and the cached `customer_store_credit` balance, always together under a
 * lock on the balance row; the balance never goes below zero.
 */
import { addPaisa, BUSINESS_RULES, paisa, type StoreCreditEntryType } from "@supershop/shared";
import type { DbOrTx, Tx } from "../../db/client";
import { AppError, ruleError } from "../../lib/errors";
import { newId } from "../../lib/ids";
import * as holdsRepository from "../sync/holds.repository";
import * as storeCreditRepository from "./store-credit.repository";

const SIGN: Readonly<Record<StoreCreditEntryType, 1 | -1 | 0>> = {
  refund: 1,
  spend: -1,
  restore: 1,
  adjust: 0,
  change: 0,
  topup: 1,
  withdraw: -1,
  cashback: 1,
  goodwill: 1,
};

export function balanceOf(database: DbOrTx, customerId: string): Promise<number> {
  return storeCreditRepository.balanceOf(database, customerId);
}

export async function post(
  tx: Tx,
  posting: {
    readonly customerId: string;
    readonly branchId: string | null;
    readonly type: StoreCreditEntryType;
    /** Signed: refunds and restores add, spending takes away. */
    readonly amountPaisa: number;
    readonly businessDate: string;
    readonly refType: string;
    readonly refId: string;
    readonly note?: string | null;
    readonly createdBy: string | null;
  },
): Promise<{ balanceAfterPaisa: number }> {
  const sign = SIGN[posting.type];
  if (
    !Number.isSafeInteger(posting.amountPaisa) ||
    posting.amountPaisa === 0 ||
    (sign !== 0 && Math.sign(posting.amountPaisa) !== sign)
  ) {
    throw new AppError("INTERNAL", `invalid store credit ${posting.type}: ${posting.amountPaisa}`);
  }
  const balance = await storeCreditRepository.lockBalance(tx, posting.customerId);
  const balanceAfterPaisa = addPaisa(paisa(balance), paisa(posting.amountPaisa));
  // D-254: a desktop counter's open wallet holds are already promised to its bills.
  const heldPaisa =
    posting.type === "spend" || posting.type === "withdraw"
      ? await holdsRepository.heldOnWallet(tx, posting.customerId, new Date())
      : 0;
  if (balanceAfterPaisa < heldPaisa) {
    throw ruleError(
      BUSINESS_RULES.STORE_CREDIT_INSUFFICIENT,
      "The customer's store credit does not cover this",
      { balancePaisa: balance, heldPaisa, neededPaisa: -posting.amountPaisa },
    );
  }
  await storeCreditRepository.insertEntry(tx, {
    id: newId(),
    customerId: posting.customerId,
    branchId: posting.branchId,
    type: posting.type,
    amountPaisa: posting.amountPaisa,
    balanceAfterPaisa,
    businessDate: posting.businessDate,
    refType: posting.refType,
    refId: posting.refId,
    note: posting.note ?? null,
    createdBy: posting.createdBy,
  });
  await storeCreditRepository.setBalance(tx, posting.customerId, balanceAfterPaisa);
  return { balanceAfterPaisa };
}

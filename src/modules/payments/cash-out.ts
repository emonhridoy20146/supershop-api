/**
 * Paying money out of (or into) a branch's cash account for a document — expenses, owner
 * drawings and capital. Checks the account suits the branch and is in use; cash from a till
 * leaves through the payer's open drawer; a safe or wallet never goes below zero.
 */
import { BUSINESS_RULES, formatBDT, paisa } from "@supershop/shared";
import type { DbOrTx, Tx } from "../../db/client";
import { notFound, ruleError } from "../../lib/errors";
import { expectedCashOf, lockOpenShiftOf, recordCash } from "../shifts/shifts.service";
import * as cashRepository from "./cash-accounts.repository";
import type { CashAccountRow } from "./cash-accounts.repository";
import { sellerIdentity } from "../org/seller-identity";

export async function usableAccount(
  tx: Tx,
  cashAccountId: string,
  branchId: string,
  options: { readonly allowTill: boolean },
): Promise<CashAccountRow> {
  const [account] = await cashRepository.lockAccounts(tx, [cashAccountId]);
  if (!account) throw notFound("Cash account");
  if (!account.isActive) {
    throw ruleError(BUSINESS_RULES.PAYMENT_ACCOUNT_INVALID, `${account.name} is not in use`, {
      field: "cashAccountId",
    });
  }
  if (account.branchId !== null && account.branchId !== branchId) {
    throw ruleError(
      BUSINESS_RULES.PAYMENT_ACCOUNT_INVALID,
      `${account.name} belongs to another branch`,
      {
        field: "cashAccountId",
      },
    );
  }
  await assertAccountEntity(tx, account, branchId);
  if (account.type === "till" && !options.allowTill) {
    throw ruleError(
      BUSINESS_RULES.PAYMENT_ACCOUNT_INVALID,
      "Drawer cash moves through the shift; use the safe or a bank account",
      { field: "cashAccountId" },
    );
  }
  return account;
}

/**
 * ORG-13 (D-146): a company-level account (no branch) belongs to the main legal entity; a branch
 * of another entity uses its own accounts.
 */
export async function assertAccountEntity(
  database: DbOrTx,
  account: CashAccountRow,
  branchId: string,
): Promise<void> {
  if (account.branchId !== null || branchId === "") return;
  const identity = await sellerIdentity(database, branchId);
  if (!identity.isDefault) {
    throw ruleError(
      BUSINESS_RULES.LEGAL_ENTITY_MISMATCH,
      `${account.name} belongs to the main entity; use an account of ${identity.name}`,
      { field: "cashAccountId" },
    );
  }
}

/** Takes the money out; the caller posts the journal entry and the audit row. */
export async function payOut(
  tx: Tx,
  input: {
    readonly account: CashAccountRow;
    readonly branchId: string;
    readonly amountPaisa: number;
    readonly actorId: string | null;
    readonly refType: string;
    readonly refId: string;
    readonly reason: string;
  },
): Promise<void> {
  const { account } = input;
  if (account.type === "till") {
    if (!input.actorId) throw ruleError(BUSINESS_RULES.SHIFT_NOT_OPEN, "Open a shift first");
    const shift = await lockOpenShiftOf(tx, input.actorId);
    if (shift.branchId !== input.branchId) {
      throw ruleError(BUSINESS_RULES.SHIFT_NOT_OPEN, "Open a shift at this branch first");
    }
    const inDrawer = await expectedCashOf(tx, shift.id);
    if (inDrawer < input.amountPaisa) {
      throw ruleError(
        BUSINESS_RULES.CASH_INSUFFICIENT,
        `The drawer holds only ${formatBDT(paisa(inDrawer))}`,
        { expectedCashPaisa: inDrawer },
      );
    }
    await recordCash(tx, {
      shift,
      type: "cash_out",
      amountPaisa: -input.amountPaisa,
      refType: input.refType,
      refId: input.refId,
      reason: input.reason,
      createdBy: input.actorId,
    });
    return;
  }
  if (account.type === "safe" || account.type === "mfs") {
    const balance = await cashRepository.balanceOf(tx, account.id);
    if (balance < input.amountPaisa) {
      throw ruleError(
        BUSINESS_RULES.CASH_INSUFFICIENT,
        `${account.name} holds only ${formatBDT(paisa(Math.max(balance, 0)))}`,
        { balancePaisa: balance },
      );
    }
  }
}

/** Puts money back (a reversal): till cash goes into the actor's open drawer at the branch. */
export async function payBack(
  tx: Tx,
  input: {
    readonly account: CashAccountRow;
    readonly branchId: string;
    readonly amountPaisa: number;
    readonly actorId: string | null;
    readonly refType: string;
    readonly refId: string;
    readonly reason: string;
  },
): Promise<void> {
  if (input.account.type !== "till") return;
  if (!input.actorId) throw ruleError(BUSINESS_RULES.SHIFT_NOT_OPEN, "Open a shift first");
  const shift = await lockOpenShiftOf(tx, input.actorId);
  if (shift.branchId !== input.branchId) {
    throw ruleError(BUSINESS_RULES.SHIFT_NOT_OPEN, "Open a shift at this branch first");
  }
  await recordCash(tx, {
    shift,
    type: "cash_in",
    amountPaisa: input.amountPaisa,
    refType: input.refType,
    refId: input.refId,
    reason: input.reason,
    createdBy: input.actorId,
  });
}

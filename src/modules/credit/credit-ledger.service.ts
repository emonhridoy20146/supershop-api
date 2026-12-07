/**
 * The credit (baki) ledger (CRD-03…05, 10, docs/07 §8): the only writer of `customer_ledger`,
 * the cached `credit_accounts.balance_paisa` and the open items in `credit_invoices`, always
 * together and under a lock on the account row — one shared limit across every branch, so two
 * counters can never both spend the last of it. Accounting postings follow in phase 4.
 */
import {
  addBusinessDays,
  addPaisa,
  BUSINESS_RULES,
  businessDateOf,
  paisa,
  percentOf,
  subtractPaisa,
  type CreditCheckProblem,
  type CreditItemSource,
  type SaleChannel,
} from "@supershop/shared";
import { db, type DbOrTx, type Tx } from "../../db/client";
import { AppError, ruleError } from "../../lib/errors";
import { newId } from "../../lib/ids";
import { systemContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import { notify } from "../notifications/notify";
import { getSetting } from "../org/settings.service";
import * as ledgerRepository from "./credit-ledger.repository";
import type { CreditAccountRow, CreditItemRow } from "./credit-ledger.repository";

// ---------------------------------------------------------------------------------------------
// The check (CRD-03, CRD-04)

export interface CreditEvaluation {
  readonly problems: readonly CreditCheckProblem[];
  readonly overridable: boolean;
  /** `limit − balance − held`, never below zero (CRD-15). */
  readonly availablePaisa: number;
  /** Credit held by bills put aside at counters. */
  readonly heldPaisa: number;
  readonly ceilingPaisa: number;
  readonly overdueSince: string | null;
}

/** An open item past due by more than the grace days blocks new credit (docs/07 §8.2). */
export function isOverdueBlocked(
  account: Pick<CreditAccountRow, "graceDays">,
  overdueSince: string | null,
  today: string,
): boolean {
  return overdueSince !== null && addBusinessDays(overdueSince, account.graceDays) < today;
}

/** Where the bill is made (CRD-14); left out, nothing is checked against the account's scope. */
export interface CreditPlace {
  readonly branchId: string;
  readonly channel: SaleChannel;
}

/** Problems no manager approval can lift (CRD-14 and a closed account). */
const HARD_PROBLEMS: readonly CreditCheckProblem[] = [
  "CREDIT_ACCOUNT_INACTIVE",
  "CREDIT_BRANCH_NOT_ALLOWED",
  "CREDIT_CHANNEL_NOT_ALLOWED",
  "CREDIT_OVER_SALE_MAX",
];

export async function evaluate(
  database: DbOrTx,
  account: CreditAccountRow,
  amountPaisa: number,
  today: string,
  place?: CreditPlace,
): Promise<CreditEvaluation> {
  const ceilingShare = await getSetting("credit.overrideCeilingBp", undefined, database);
  const limit = paisa(account.limitPaisa);
  const balance = paisa(account.balancePaisa);
  const held = paisa(await ledgerRepository.heldCreditOf(database, account.customerId));
  const ceilingPaisa = addPaisa(limit, percentOf(limit, ceilingShare));
  const after = addPaisa(balance, held, paisa(amountPaisa));
  const overdueSince = await ledgerRepository.earliestOverdue(database, account.customerId, today);
  const problems: CreditCheckProblem[] = [];
  if (account.status !== "active") problems.push("CREDIT_ACCOUNT_INACTIVE");
  if (
    place &&
    account.allowedBranchIds.length > 0 &&
    !account.allowedBranchIds.includes(place.branchId)
  ) {
    problems.push("CREDIT_BRANCH_NOT_ALLOWED");
  }
  if (place && !account.allowedChannels.includes(place.channel)) {
    problems.push("CREDIT_CHANNEL_NOT_ALLOWED");
  }
  if (account.maxPerSalePaisa !== null && amountPaisa > account.maxPerSalePaisa) {
    problems.push("CREDIT_OVER_SALE_MAX");
  }
  if (after > limit) problems.push("CREDIT_LIMIT");
  if (isOverdueBlocked(account, overdueSince, today)) problems.push("CREDIT_OVERDUE");
  return {
    problems,
    overridable:
      !problems.some((problem) => HARD_PROBLEMS.includes(problem)) && after <= ceilingPaisa,
    availablePaisa: availableOf(account, held),
    heldPaisa: held,
    ceilingPaisa,
    overdueSince,
  };
}

/** `limit − balance − held`, never below zero. */
export function availableOf(
  account: Pick<CreditAccountRow, "limitPaisa" | "balancePaisa">,
  heldPaisa = 0,
): number {
  const used = addPaisa(paisa(account.balancePaisa), paisa(heldPaisa));
  return account.limitPaisa > used ? subtractPaisa(paisa(account.limitPaisa), used) : 0;
}

const PROBLEM_MESSAGES: Readonly<Record<CreditCheckProblem, string>> = {
  CREDIT_ACCOUNT_INACTIVE: "The customer's credit account is on hold or blocked",
  CREDIT_LIMIT: "This bill would take the customer over their credit limit",
  CREDIT_OVERDUE: "The customer has a credit bill overdue beyond the grace days",
  CREDIT_BRANCH_NOT_ALLOWED: "This credit account may not buy at this branch",
  CREDIT_CHANNEL_NOT_ALLOWED: "This credit account may not buy in this channel",
  CREDIT_OVER_SALE_MAX: "This bill puts more on credit than the account allows for one bill",
};

/**
 * Locks the account and checks a credit sale of `amountPaisa` (CRD-03). With an approved manager
 * override (CRD-04) a sale over the limit or with an overdue bill passes up to the ceiling; a
 * closed account never does.
 */
export async function assertCanBuy(
  tx: Tx,
  input: {
    readonly customerId: string;
    readonly amountPaisa: number;
    readonly businessDate: string;
    readonly overrideApproved: boolean;
    readonly place?: CreditPlace;
  },
): Promise<CreditAccountRow> {
  const account = await ledgerRepository.lockAccount(tx, input.customerId);
  if (!account) {
    throw ruleError(BUSINESS_RULES.CREDIT_ACCOUNT_INACTIVE, "The customer has no credit account", {
      customerId: input.customerId,
    });
  }
  const result = await evaluate(tx, account, input.amountPaisa, input.businessDate, input.place);
  const hard = result.problems.find((problem) => HARD_PROBLEMS.includes(problem));
  const [first] = result.problems;
  if (first === undefined) return account;
  const details = {
    customerId: input.customerId,
    problems: result.problems,
    overridable: result.overridable,
    limitPaisa: account.limitPaisa,
    balancePaisa: account.balancePaisa,
    availablePaisa: result.availablePaisa,
    heldPaisa: result.heldPaisa,
    maxPerSalePaisa: account.maxPerSalePaisa,
    ceilingPaisa: result.ceilingPaisa,
    overdueSince: result.overdueSince,
  };
  if (hard) throw ruleError(BUSINESS_RULES[hard], PROBLEM_MESSAGES[hard], details);
  if (!input.overrideApproved) {
    throw ruleError(BUSINESS_RULES[first], PROBLEM_MESSAGES[first], details);
  }
  if (!result.overridable) {
    throw ruleError(
      BUSINESS_RULES.CREDIT_OVERRIDE_CEILING,
      "Even with approval, this bill goes beyond the override ceiling",
      details,
    );
  }
  return account;
}

// ---------------------------------------------------------------------------------------------
// Postings

async function refreshOverdue(tx: Tx, customerId: string, today: string): Promise<string | null> {
  return ledgerRepository.earliestOverdue(tx, customerId, today);
}

async function lockExisting(tx: Tx, customerId: string): Promise<CreditAccountRow> {
  const account = await ledgerRepository.lockAccount(tx, customerId);
  if (!account) throw new AppError("INTERNAL", `no credit account for ${customerId}`);
  return account;
}

export interface DebitPosting {
  readonly customerId: string;
  readonly branchId: string;
  readonly source: CreditItemSource;
  /** The open item's id: the sale's id for a sale. */
  readonly itemId: string;
  readonly sale?: { readonly id: string; readonly soldAt: Date } | null;
  /** Invoice number, or the reference of an opening balance or adjustment. */
  readonly reference: string;
  readonly businessDate: string;
  /** Defaults to the business date + the account's terms (docs/07 §8.4). */
  readonly dueDate?: string | null;
  readonly amountPaisa: number;
  readonly ledgerType: "sale" | "opening" | "adjustment";
  readonly refType: string;
  readonly refId: string;
  readonly note?: string | null;
  readonly createdBy: string | null;
}

/** Adds an open item and raises the balance (credit sale, opening balance, debit adjustment). */
export async function postDebit(
  tx: Tx,
  posting: DebitPosting,
): Promise<{ balanceAfterPaisa: number; dueDate: string }> {
  if (!Number.isSafeInteger(posting.amountPaisa) || posting.amountPaisa <= 0) {
    throw new AppError("INTERNAL", `invalid credit debit: ${posting.amountPaisa}`);
  }
  const account = await lockExisting(tx, posting.customerId);
  const dueDate = posting.dueDate ?? addBusinessDays(posting.businessDate, account.termsDays);
  await ledgerRepository.insertItem(tx, {
    id: posting.itemId,
    source: posting.source,
    saleId: posting.sale?.id ?? null,
    saleSoldAt: posting.sale?.soldAt ?? null,
    customerId: posting.customerId,
    branchId: posting.branchId,
    invoiceNo: posting.reference,
    businessDate: posting.businessDate,
    amountPaisa: posting.amountPaisa,
    dueDate,
  });
  const balanceAfterPaisa = addPaisa(paisa(account.balancePaisa), paisa(posting.amountPaisa));
  await ledgerRepository.insertLedgerEntry(tx, {
    id: newId(),
    customerId: posting.customerId,
    branchId: posting.branchId,
    businessDate: posting.businessDate,
    type: posting.ledgerType,
    refType: posting.refType,
    refId: posting.refId,
    debitPaisa: posting.amountPaisa,
    balanceAfterPaisa,
    dueDate,
    note: posting.note ?? null,
    createdBy: posting.createdBy,
  });
  await ledgerRepository.updateAccount(tx, posting.customerId, {
    balancePaisa: balanceAfterPaisa,
    overdueSince: await refreshOverdue(tx, posting.customerId, businessDateOf(new Date())),
    updatedAt: new Date(),
  });
  return { balanceAfterPaisa, dueDate };
}

export type CreditApplication =
  /** Oldest open items first (docs/07 §8.5). */
  | { readonly kind: "fifo" }
  /** Exactly these amounts on these items (the cashier picked the invoices). */
  | { readonly kind: "items"; readonly items: readonly { itemId: string; amountPaisa: number }[] }
  /** This item first (a return on that sale), the rest oldest first. */
  | { readonly kind: "item_first"; readonly itemId: string };

export interface CreditPosting {
  readonly customerId: string;
  readonly branchId: string | null;
  readonly amountPaisa: number;
  readonly businessDate: string;
  readonly ledgerType: "return" | "void" | "payment" | "adjustment" | "write_off";
  readonly refType: string;
  readonly refId: string;
  readonly apply: CreditApplication;
  readonly note?: string | null;
  readonly createdBy: string | null;
}

/**
 * Lowers the balance and settles open items: a payment counts as paid, everything else as
 * credited. Never more than the customer owes (`CREDIT_EXCEEDS_BALANCE`). Returns how the amount
 * was spread over the items (the collection records it as allocations).
 */
export async function postCredit(
  tx: Tx,
  posting: CreditPosting,
): Promise<{ balanceAfterPaisa: number; allocations: { itemId: string; amountPaisa: number }[] }> {
  if (!Number.isSafeInteger(posting.amountPaisa) || posting.amountPaisa <= 0) {
    throw new AppError("INTERNAL", `invalid credit amount: ${posting.amountPaisa}`);
  }
  const account = await lockExisting(tx, posting.customerId);
  if (posting.amountPaisa > account.balancePaisa) {
    throw ruleError(BUSINESS_RULES.CREDIT_EXCEEDS_BALANCE, "This is more than the customer owes", {
      balancePaisa: account.balancePaisa,
      amountPaisa: posting.amountPaisa,
    });
  }
  const open = await ledgerRepository.openItems(tx, posting.customerId);
  const locked = new Map(
    (
      await ledgerRepository.lockItems(
        tx,
        open.map((item) => item.id),
      )
    ).map((row) => [row.id, row]),
  );
  const outstanding = (item: CreditItemRow) =>
    subtractPaisa(
      subtractPaisa(paisa(item.amountPaisa), paisa(item.paidPaisa)),
      paisa(item.creditedPaisa),
    );

  const plan: { item: CreditItemRow; amountPaisa: number }[] = [];
  if (posting.apply.kind === "items") {
    let total = 0;
    for (const wanted of posting.apply.items) {
      const item = locked.get(wanted.itemId);
      if (!item || item.customerId !== posting.customerId) {
        throw new AppError("VALIDATION_FAILED", "Check the highlighted fields", [
          { path: "allocations", message: "This bill is not open for this customer" },
        ]);
      }
      if (wanted.amountPaisa <= 0 || wanted.amountPaisa > outstanding(item)) {
        throw new AppError("VALIDATION_FAILED", "Check the highlighted fields", [
          { path: "allocations", message: "An allocation is more than the bill still owes" },
        ]);
      }
      plan.push({ item, amountPaisa: wanted.amountPaisa });
      total = addPaisa(paisa(total), paisa(wanted.amountPaisa));
    }
    if (total !== posting.amountPaisa) {
      throw new AppError("VALIDATION_FAILED", "Check the highlighted fields", [
        { path: "allocations", message: "The allocations must add up to the amount" },
      ]);
    }
  } else {
    const ordered = [...locked.values()].sort((a, b) => {
      const ia = open.findIndex((item) => item.id === a.id);
      const ib = open.findIndex((item) => item.id === b.id);
      return ia - ib;
    });
    if (posting.apply.kind === "item_first") {
      const firstId = posting.apply.itemId;
      ordered.sort((a, b) => (a.id === firstId ? -1 : b.id === firstId ? 1 : 0));
    }
    let left = posting.amountPaisa;
    for (const item of ordered) {
      if (left === 0) break;
      const take = Math.min(left, outstanding(item));
      if (take > 0) plan.push({ item, amountPaisa: take });
      left = subtractPaisa(paisa(left), paisa(take));
    }
    if (left > 0) {
      // The cached balance and the open items disagree: never post half a credit.
      throw new AppError(
        "INTERNAL",
        `open items do not cover the balance of ${posting.customerId}`,
      );
    }
  }

  for (const { item, amountPaisa } of plan) {
    const isPayment = posting.ledgerType === "payment";
    const paid = isPayment ? addPaisa(paisa(item.paidPaisa), paisa(amountPaisa)) : item.paidPaisa;
    const credited = isPayment
      ? item.creditedPaisa
      : addPaisa(paisa(item.creditedPaisa), paisa(amountPaisa));
    const settled = addPaisa(paisa(paid), paisa(credited)) === item.amountPaisa;
    await ledgerRepository.settleItem(tx, item.id, {
      paidPaisa: paid,
      creditedPaisa: credited,
      status: !settled
        ? "open"
        : posting.ledgerType === "void" && paid === 0
          ? "void"
          : posting.ledgerType === "write_off"
            ? "written_off"
            : "paid",
    });
  }
  const balanceAfterPaisa = subtractPaisa(paisa(account.balancePaisa), paisa(posting.amountPaisa));
  await ledgerRepository.insertLedgerEntry(tx, {
    id: newId(),
    customerId: posting.customerId,
    branchId: posting.branchId,
    businessDate: posting.businessDate,
    type: posting.ledgerType,
    refType: posting.refType,
    refId: posting.refId,
    creditPaisa: posting.amountPaisa,
    balanceAfterPaisa,
    note: posting.note ?? null,
    createdBy: posting.createdBy,
  });
  await ledgerRepository.updateAccount(tx, posting.customerId, {
    balancePaisa: balanceAfterPaisa,
    overdueSince: await refreshOverdue(tx, posting.customerId, businessDateOf(new Date())),
    updatedAt: new Date(),
  });
  return {
    balanceAfterPaisa,
    allocations: plan.map(({ item, amountPaisa }) => ({ itemId: item.id, amountPaisa })),
  };
}

/** Nightly: items fall due without any write, so the cached overdue date is refreshed. */
export async function refreshAllOverdue(now = new Date()): Promise<number> {
  const today = businessDateOf(now);
  let changed = 0;
  for (const customerId of await ledgerRepository.accountsWithOpenItems(db)) {
    const updated = await db.transaction(async (tx) => {
      const account = await ledgerRepository.lockAccount(tx, customerId);
      if (!account) return false;
      const overdueSince = await refreshOverdue(tx, customerId, today);
      if (overdueSince === account.overdueSince) return false;
      await ledgerRepository.updateAccount(tx, customerId, { overdueSince, updatedAt: new Date() });
      return true;
    });
    if (updated) changed += 1;
  }
  return changed;
}

// ---------------------------------------------------------------------------------------------
// CRD-18: automatic hold

/** Why an account should be on hold now; empty when it is clear. */
export function autoHoldReasons(
  account: Pick<CreditAccountRow, "graceDays" | "overdueSince" | "balancePaisa" | "limitPaisa">,
  today: string,
): string[] {
  const reasons: string[] = [];
  if (isOverdueBlocked(account, account.overdueSince, today)) {
    reasons.push("a bill is overdue beyond the grace days");
  }
  if (account.balancePaisa > account.limitPaisa) reasons.push("the balance is over the limit");
  return reasons;
}

const AUTO_HOLD_ROLES = ["owner", "manager"] as const;

/**
 * Puts active accounts that are overdue beyond grace or over their limit on hold, and takes off
 * the holds the system put on once the account is clear (CRD-18). A hold put on by a person is
 * never lifted here. Runs after the overdue dates are refreshed.
 */
export async function applyAutoHolds(
  now = new Date(),
): Promise<{ held: number; released: number }> {
  const today = businessDateOf(now);
  const enabled = await getSetting("credit.autoHold", undefined, db);
  const context = systemContext(`job-credit-auto-hold-${newId()}`);
  let held = 0;
  let released = 0;
  for (const customerId of await ledgerRepository.autoHoldCandidates(db)) {
    const change = await db.transaction(async (tx) => {
      const account = await ledgerRepository.lockAccount(tx, customerId);
      if (!account) return null;
      const reasons = autoHoldReasons(account, today);
      if (enabled && account.status === "active" && reasons.length > 0) {
        const reason = `Automatic hold: ${reasons.join(" and ")}`;
        await ledgerRepository.updateAccount(tx, customerId, {
          status: "hold",
          statusReason: reason,
          autoHold: true,
          updatedAt: new Date(),
        });
        await audit.record(tx, context, {
          action: "credit.auto_hold",
          entityType: "credit_account",
          entityId: customerId,
          branchId: null,
          before: { status: account.status },
          after: { status: "hold", autoHold: true },
          reason,
        });
        return { kind: "held" as const, reason };
      }
      if (account.autoHold && account.status === "hold" && reasons.length === 0) {
        await ledgerRepository.updateAccount(tx, customerId, {
          status: "active",
          statusReason: null,
          autoHold: false,
          updatedAt: new Date(),
        });
        await audit.record(tx, context, {
          action: "credit.auto_release",
          entityType: "credit_account",
          entityId: customerId,
          branchId: null,
          before: { status: "hold", autoHold: true },
          after: { status: "active" },
          reason: "The account is no longer overdue or over its limit",
        });
        return { kind: "released" as const, reason: null };
      }
      return null;
    });
    if (!change) continue;
    if (change.kind === "held") held += 1;
    else released += 1;
    for (const roleKey of AUTO_HOLD_ROLES) {
      await notify(db, {
        audience: { roleKey },
        branchId: null,
        type: change.kind === "held" ? "credit.auto_hold" : "credit.auto_release",
        title:
          change.kind === "held"
            ? "A credit account was put on hold automatically"
            : "A credit account came off its automatic hold",
        body: change.reason,
        link: `/customers/${customerId}`,
        data: { customerId, date: today },
        key: `${change.kind}:${customerId}:${today}`,
      });
    }
  }
  return { held, released };
}

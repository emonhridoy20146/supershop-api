/**
 * Credit accounts (CRD-01…05, 10): one account per customer with one limit across every branch,
 * terms and grace days, a status, the limit history, the ledger and the open items. Limits change
 * only with `credit.limit.update` and a reason (CRD-02). Balances move only through the credit
 * ledger service.
 */
import {
  BUSINESS_RULES,
  businessDateOf,
  businessDaysBetween,
  CONFLICT_REASONS,
  paisa,
  subtractPaisa,
  type CreditAccountDto,
  type CreditAccountStatus,
  type CreditCheckDto,
  type CreditItemDto,
  type CreditLimitChangeDto,
  type CustomerLedgerEntryDto,
  type CustomerLedgerPageDto,
  type SaleChannel,
} from "@supershop/shared";
import { db, type DbOrTx, type Tx } from "../../db/client";
import { AppError, conflictError, forbidden, notFound, ruleError } from "../../lib/errors";
import { newId } from "../../lib/ids";
import type { AuthedContext } from "../../lib/request-context";
import * as posting from "../accounting/posting.service";
import * as audit from "../audit/audit.service";
import { resolveBranchId } from "../inventory/scope";
import { findBranches } from "../org/branches.repository";
import * as accountsRepository from "./credit-accounts.repository";
import type { AccountWithCustomer } from "./credit-accounts.repository";
import * as ledgerRepository from "./credit-ledger.repository";
import * as ledgerService from "./credit-ledger.service";

function staleError(): AppError {
  return conflictError(
    CONFLICT_REASONS.STALE,
    "Someone else changed this credit account. Reload and try again.",
  );
}

async function toDtos(
  database: DbOrTx,
  rows: readonly AccountWithCustomer[],
): Promise<CreditAccountDto[]> {
  const counts = await accountsRepository.openItemCounts(
    database,
    rows.map((row) => row.account.customerId),
  );
  const today = businessDateOf(new Date());
  const held = new Map<string, number>();
  for (const { account } of rows) {
    held.set(account.customerId, await ledgerRepository.heldCreditOf(database, account.customerId));
  }
  return rows.map(({ account, customerCode, customerName, customerPhone }) => ({
    customer: {
      id: account.customerId,
      code: customerCode,
      name: customerName,
      phone: customerPhone,
    },
    status: account.status,
    statusReason: account.statusReason,
    autoHold: account.autoHold,
    limitPaisa: account.limitPaisa,
    termsDays: account.termsDays,
    graceDays: account.graceDays,
    balancePaisa: account.balancePaisa,
    availablePaisa: ledgerService.availableOf(account, held.get(account.customerId) ?? 0),
    overdueSince: account.overdueSince,
    overdueBlocked: ledgerService.isOverdueBlocked(account, account.overdueSince, today),
    openItemCount: counts.get(account.customerId) ?? 0,
    accountType: account.accountType,
    allowedBranchIds: account.allowedBranchIds,
    allowedChannels: account.allowedChannels,
    maxPerSalePaisa: account.maxPerSalePaisa,
    heldPaisa: held.get(account.customerId) ?? 0,
    createdAt: account.createdAt.toISOString(),
    updatedAt: account.updatedAt.toISOString(),
  }));
}

interface CreditScope {
  readonly accountType: "institutional" | "staff" | "partner" | "household";
  readonly allowedBranchIds: readonly string[];
  readonly allowedChannels: readonly SaleChannel[];
  readonly maxPerSalePaisa: number | null;
}

/** CRD-14: the branches an account is limited to must exist. */
async function assertBranchesExist(ids: readonly string[]): Promise<void> {
  if (ids.length === 0) return;
  const found = new Set((await findBranches(db, ids)).map((branch) => branch.id));
  const index = ids.findIndex((id) => !found.has(id));
  if (index >= 0) {
    throw new AppError("VALIDATION_FAILED", "Check the highlighted fields", [
      { path: `allowedBranchIds.${index}`, message: "Unknown branch" },
    ]);
  }
}

async function dtoOf(customerId: string): Promise<CreditAccountDto> {
  const row = await accountsRepository.findWithCustomer(db, customerId);
  if (!row) throw notFound("Credit account");
  const [dto] = await toDtos(db, [row]);
  if (!dto) throw notFound("Credit account");
  return dto;
}

export async function list(
  _context: AuthedContext,
  query: Parameters<typeof accountsRepository.listAccounts>[1] &
    Parameters<typeof accountsRepository.listAccounts>[2],
): Promise<{ rows: CreditAccountDto[]; total: number }> {
  const result = await accountsRepository.listAccounts(db, query, query);
  return { rows: await toDtos(db, result.rows), total: result.total };
}

export function get(_context: AuthedContext, customerId: string): Promise<CreditAccountDto> {
  return dtoOf(customerId);
}

function assertLimitPermission(context: AuthedContext): void {
  if (!context.actor.permissions.has("credit.limit.update")) {
    throw forbidden("Setting a credit limit needs the credit.limit.update permission");
  }
}

/** CRD-01: opens the customer's account; a limit above zero needs `credit.limit.update`. */
export async function open(
  context: AuthedContext,
  body: {
    readonly customerId: string;
    readonly limitPaisa: number;
    readonly termsDays: number;
    readonly graceDays: number;
    readonly reason: string;
  } & CreditScope,
): Promise<{ account: CreditAccountDto; created: boolean }> {
  if (body.limitPaisa > 0) assertLimitPermission(context);
  await assertBranchesExist(body.allowedBranchIds);
  const created = await db.transaction(async (tx) => {
    const customer = await accountsRepository.lockCustomer(tx, body.customerId);
    if (!customer) throw notFound("Customer");
    const existing = await ledgerRepository.findAccount(tx, body.customerId);
    if (existing) {
      if (
        existing.limitPaisa === body.limitPaisa &&
        existing.termsDays === body.termsDays &&
        existing.graceDays === body.graceDays
      ) {
        return false;
      }
      throw ruleError(
        BUSINESS_RULES.CREDIT_ACCOUNT_EXISTS,
        "The customer already has a credit account",
      );
    }
    if (!customer.isActive) {
      throw ruleError(BUSINESS_RULES.CUSTOMER_INACTIVE, "The customer is deactivated");
    }
    // D-276: a credit account and its statements need a person's name, not only a number.
    if (!customer.nameGiven) {
      throw ruleError(
        BUSINESS_RULES.CUSTOMER_NAME_REQUIRED,
        "Add the customer's name before opening a credit account",
      );
    }
    const now = new Date();
    await accountsRepository.insertAccount(tx, {
      customerId: body.customerId,
      limitPaisa: body.limitPaisa,
      termsDays: body.termsDays,
      graceDays: body.graceDays,
      accountType: body.accountType,
      allowedBranchIds: [...body.allowedBranchIds],
      allowedChannels: [...body.allowedChannels],
      maxPerSalePaisa: body.maxPerSalePaisa,
      createdAt: now,
      updatedAt: now,
      createdBy: context.actor.id,
      updatedBy: context.actor.id,
    });
    await accountsRepository.insertLimitChange(tx, {
      id: newId(),
      customerId: body.customerId,
      oldLimitPaisa: null,
      newLimitPaisa: body.limitPaisa,
      reason: body.reason,
      changedBy: context.actor.id,
    });
    await audit.record(tx, context, {
      action: "credit_account.opened",
      entityType: "credit_account",
      entityId: body.customerId,
      branchId: context.branchId,
      after: {
        limitPaisa: body.limitPaisa,
        termsDays: body.termsDays,
        graceDays: body.graceDays,
        accountType: body.accountType,
        allowedBranchIds: body.allowedBranchIds,
        allowedChannels: body.allowedChannels,
        maxPerSalePaisa: body.maxPerSalePaisa,
      },
      reason: body.reason,
    });
    return true;
  });
  return { account: await dtoOf(body.customerId), created };
}

async function lockForChange(tx: Tx, customerId: string, ifUnmodifiedSince?: string) {
  const account = await ledgerRepository.lockAccount(tx, customerId);
  if (!account) throw notFound("Credit account");
  if (ifUnmodifiedSince && account.updatedAt.getTime() > Date.parse(ifUnmodifiedSince)) {
    throw staleError();
  }
  return account;
}

export async function updateTerms(
  context: AuthedContext,
  customerId: string,
  body: {
    readonly termsDays?: number | undefined;
    readonly graceDays?: number | undefined;
    readonly accountType?: CreditScope["accountType"] | undefined;
    readonly allowedBranchIds?: readonly string[] | undefined;
    readonly allowedChannels?: CreditScope["allowedChannels"] | undefined;
    readonly maxPerSalePaisa?: number | null | undefined;
    readonly ifUnmodifiedSince?: string | undefined;
  },
): Promise<CreditAccountDto> {
  if (body.allowedBranchIds) await assertBranchesExist(body.allowedBranchIds);
  await db.transaction(async (tx) => {
    const account = await lockForChange(tx, customerId, body.ifUnmodifiedSince);
    const next = {
      termsDays: body.termsDays ?? account.termsDays,
      graceDays: body.graceDays ?? account.graceDays,
      accountType: body.accountType ?? account.accountType,
      allowedBranchIds: body.allowedBranchIds
        ? [...body.allowedBranchIds]
        : account.allowedBranchIds,
      allowedChannels: body.allowedChannels ? [...body.allowedChannels] : account.allowedChannels,
      maxPerSalePaisa:
        body.maxPerSalePaisa === undefined ? account.maxPerSalePaisa : body.maxPerSalePaisa,
    };
    const before = {
      termsDays: account.termsDays,
      graceDays: account.graceDays,
      accountType: account.accountType,
      allowedBranchIds: account.allowedBranchIds,
      allowedChannels: account.allowedChannels,
      maxPerSalePaisa: account.maxPerSalePaisa,
    };
    if (JSON.stringify(next) === JSON.stringify(before)) return;
    await ledgerRepository.updateAccount(tx, customerId, {
      ...next,
      updatedAt: new Date(),
      updatedBy: context.actor.id,
    });
    await audit.record(tx, context, {
      action: "credit_account.updated",
      entityType: "credit_account",
      entityId: customerId,
      branchId: context.branchId,
      before,
      after: next,
    });
  });
  return dtoOf(customerId);
}

/** CRD-02: every change is kept with its reason. A limit below the balance blocks new credit. */
export async function changeLimit(
  context: AuthedContext,
  customerId: string,
  body: {
    readonly limitPaisa: number;
    readonly reason: string;
    readonly ifUnmodifiedSince?: string | undefined;
  },
): Promise<CreditAccountDto> {
  assertLimitPermission(context);
  await db.transaction(async (tx) => {
    const account = await lockForChange(tx, customerId, body.ifUnmodifiedSince);
    if (account.limitPaisa === body.limitPaisa) return;
    await accountsRepository.insertLimitChange(tx, {
      id: newId(),
      customerId,
      oldLimitPaisa: account.limitPaisa,
      newLimitPaisa: body.limitPaisa,
      reason: body.reason,
      changedBy: context.actor.id,
    });
    await ledgerRepository.updateAccount(tx, customerId, {
      limitPaisa: body.limitPaisa,
      updatedAt: new Date(),
      updatedBy: context.actor.id,
    });
    await audit.record(tx, context, {
      action: "credit_account.limit_changed",
      entityType: "credit_account",
      entityId: customerId,
      branchId: context.branchId,
      before: { limitPaisa: account.limitPaisa },
      after: { limitPaisa: body.limitPaisa },
      reason: body.reason,
    });
  });
  return dtoOf(customerId);
}

/** `hold` stops new credit sales and keeps collections; `blocked` closes the account. */
export async function changeStatus(
  context: AuthedContext,
  customerId: string,
  body: { readonly status: CreditAccountStatus; readonly reason: string },
): Promise<CreditAccountDto> {
  await db.transaction(async (tx) => {
    const account = await lockForChange(tx, customerId);
    if (account.status === body.status && !account.autoHold) return;
    await ledgerRepository.updateAccount(tx, customerId, {
      status: body.status,
      statusReason: body.status === "active" ? null : body.reason,
      // A person's decision replaces an automatic hold (CRD-18).
      autoHold: false,
      updatedAt: new Date(),
      updatedBy: context.actor.id,
    });
    await audit.record(tx, context, {
      action: "credit_account.status_changed",
      entityType: "credit_account",
      entityId: customerId,
      branchId: context.branchId,
      before: { status: account.status },
      after: { status: body.status },
      reason: body.reason,
    });
  });
  return dtoOf(customerId);
}

export async function limitHistory(
  _context: AuthedContext,
  customerId: string,
): Promise<CreditLimitChangeDto[]> {
  if (!(await ledgerRepository.findAccount(db, customerId))) throw notFound("Credit account");
  const rows = await accountsRepository.limitChanges(db, customerId);
  return rows.map(({ change, userName }) => ({
    id: change.id,
    oldLimitPaisa: change.oldLimitPaisa,
    newLimitPaisa: change.newLimitPaisa,
    reason: change.reason,
    changedBy: change.changedBy === null ? null : { id: change.changedBy, name: userName ?? "" },
    createdAt: change.createdAt.toISOString(),
  }));
}

// ---------------------------------------------------------------------------------------------
// Ledger (CRD-05) and open items

export async function ledger(
  _context: AuthedContext | null,
  customerId: string,
  query: {
    readonly from?: string | undefined;
    readonly to?: string | undefined;
    readonly page: number;
    readonly pageSize: number;
    readonly sort: { readonly direction: "asc" | "desc" };
  },
): Promise<{ page: CustomerLedgerPageDto; total: number }> {
  if (!(await ledgerRepository.findAccount(db, customerId))) throw notFound("Credit account");
  const [opening, closing, result] = await Promise.all([
    query.from ? accountsRepository.balanceBefore(db, customerId, query.from) : Promise.resolve(0),
    accountsRepository.balanceAtEnd(db, customerId, query.to),
    accountsRepository.ledgerEntries(db, customerId, query, query),
  ]);
  const entries: CustomerLedgerEntryDto[] = result.rows.map(
    ({ entry, branchCode, branchName, userName }) => ({
      id: entry.id,
      type: entry.type,
      businessDate: entry.businessDate,
      branch:
        entry.branchId === null || branchCode === null
          ? null
          : { id: entry.branchId, code: branchCode, name: branchName ?? "" },
      ref:
        entry.refType !== null && entry.refId !== null
          ? { type: entry.refType, id: entry.refId }
          : null,
      debitPaisa: entry.debitPaisa,
      creditPaisa: entry.creditPaisa,
      balanceAfterPaisa: entry.balanceAfterPaisa,
      dueDate: entry.dueDate,
      note: entry.note,
      createdBy: entry.createdBy === null ? null : { id: entry.createdBy, name: userName ?? "" },
      createdAt: entry.createdAt.toISOString(),
    }),
  );
  return {
    page: { openingBalancePaisa: opening, closingBalancePaisa: closing ?? opening, entries },
    total: result.total,
  };
}

export async function openItems(
  _context: AuthedContext,
  customerId: string,
  query: Parameters<typeof accountsRepository.items>[2] &
    Parameters<typeof accountsRepository.items>[3],
): Promise<{ rows: CreditItemDto[]; total: number }> {
  if (!(await ledgerRepository.findAccount(db, customerId))) throw notFound("Credit account");
  const today = businessDateOf(new Date());
  const result = await accountsRepository.items(db, customerId, query, query);
  return {
    rows: result.rows.map(({ item, branchCode, branchName }) => {
      const outstanding = subtractPaisa(
        subtractPaisa(paisa(item.amountPaisa), paisa(item.paidPaisa)),
        paisa(item.creditedPaisa),
      );
      return {
        id: item.id,
        source: item.source,
        saleId: item.saleId,
        reference: item.invoiceNo,
        branch: { id: item.branchId, code: branchCode, name: branchName },
        businessDate: item.businessDate,
        dueDate: item.dueDate,
        amountPaisa: item.amountPaisa,
        paidPaisa: item.paidPaisa,
        creditedPaisa: item.creditedPaisa,
        outstandingPaisa: outstanding,
        status: item.status,
        daysOverdue:
          item.status === "open" ? Math.max(0, businessDaysBetween(item.dueDate, today)) : 0,
      };
    }),
    total: result.total,
  };
}

/** What the POS shows before a credit payment; read-only (the sale checks again under a lock). */
export async function check(
  context: AuthedContext,
  customerId: string,
  amountPaisa: number,
  channel: SaleChannel = "pos",
): Promise<CreditCheckDto> {
  const account = await ledgerRepository.findAccount(db, customerId);
  if (!account) {
    if (!(await accountsRepository.findCustomer(db, customerId))) throw notFound("Customer");
    return {
      allowed: false,
      problems: ["CREDIT_ACCOUNT_INACTIVE"],
      overridable: false,
      status: null,
      limitPaisa: 0,
      balancePaisa: 0,
      availablePaisa: 0,
      overrideCeilingPaisa: 0,
      overdueSince: null,
    };
  }
  const result = await ledgerService.evaluate(
    db,
    account,
    amountPaisa,
    businessDateOf(new Date()),
    context.branchId ? { branchId: context.branchId, channel } : undefined,
  );
  return {
    allowed: result.problems.length === 0,
    problems: result.problems,
    overridable: result.overridable,
    status: account.status,
    limitPaisa: account.limitPaisa,
    balancePaisa: account.balancePaisa,
    availablePaisa: result.availablePaisa,
    overrideCeilingPaisa: result.ceilingPaisa,
    overdueSince: result.overdueSince,
  };
}

// ---------------------------------------------------------------------------------------------
// Opening balances and adjustments

/** An old debt from the paper khata, as an open item with its own due date. */
export async function addOpeningBalance(
  context: AuthedContext,
  customerId: string,
  body: {
    readonly id: string;
    readonly amountPaisa: number;
    readonly dueDate: string;
    readonly reference: string;
    readonly reason: string;
  },
): Promise<{ account: CreditAccountDto; created: boolean }> {
  const branchId = resolveBranchId(context);
  const created = await db.transaction(async (tx) => {
    await lockForChange(tx, customerId);
    const existing = await ledgerRepository.findItem(tx, body.id);
    if (existing) {
      if (existing.customerId !== customerId || existing.amountPaisa !== body.amountPaisa) {
        throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "A different credit entry has this id");
      }
      return false;
    }
    const businessDate = businessDateOf(new Date());
    await ledgerService.postDebit(tx, {
      customerId,
      branchId,
      source: "opening",
      itemId: body.id,
      reference: body.reference,
      businessDate,
      dueDate: body.dueDate,
      amountPaisa: body.amountPaisa,
      ledgerType: "opening",
      refType: "credit_item",
      refId: body.id,
      note: body.reason,
      createdBy: context.actor.id,
    });
    // ACC-02: an old debt from the paper khata comes in as the owner's capital.
    await posting.post(tx, context, {
      sourceType: "credit_opening",
      sourceId: body.id,
      businessDate,
      branchId,
      memo: `Opening balance ${body.reference}`,
      lines: [
        { account: "accounts_receivable", debitPaisa: body.amountPaisa },
        { account: "capital", creditPaisa: body.amountPaisa },
      ],
    });
    await audit.record(tx, context, {
      action: "credit.opening_balance",
      entityType: "credit_account",
      entityId: customerId,
      branchId,
      after: {
        itemId: body.id,
        amountPaisa: body.amountPaisa,
        dueDate: body.dueDate,
        reference: body.reference,
      },
      reason: body.reason,
    });
    return true;
  });
  return { account: await dtoOf(customerId), created };
}

/**
 * A correction with a reason. A debit becomes an open item; a credit settles open items oldest
 * first and needs `credit.write_off`, since it lowers what the customer owes.
 */
export async function adjust(
  context: AuthedContext,
  customerId: string,
  body: {
    readonly id: string;
    readonly direction: "debit" | "credit";
    readonly amountPaisa: number;
    readonly dueDate: string | null;
    readonly reference: string;
    readonly reason: string;
  },
): Promise<{ account: CreditAccountDto; created: boolean }> {
  if (body.direction === "credit" && !context.actor.permissions.has("credit.write_off")) {
    throw forbidden("Lowering a credit balance by hand needs the credit.write_off permission");
  }
  const branchId = resolveBranchId(context);
  const created = await db.transaction(async (tx) => {
    await lockForChange(tx, customerId);
    const existing = await ledgerRepository.findLedgerEntry(
      tx,
      "adjustment",
      "credit_adjustment",
      body.id,
    );
    if (existing) {
      const amount = body.direction === "debit" ? existing.debitPaisa : existing.creditPaisa;
      if (existing.customerId !== customerId || amount !== body.amountPaisa) {
        throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "A different credit entry has this id");
      }
      return false;
    }
    const businessDate = businessDateOf(new Date());
    const note = `${body.reference}: ${body.reason}`;
    if (body.direction === "debit") {
      if (body.dueDate === null) {
        throw new AppError("VALIDATION_FAILED", "Check the highlighted fields", [
          { path: "dueDate", message: "Give the date the amount falls due" },
        ]);
      }
      await ledgerService.postDebit(tx, {
        customerId,
        branchId,
        source: "adjustment",
        itemId: body.id,
        reference: body.reference,
        businessDate,
        dueDate: body.dueDate,
        amountPaisa: body.amountPaisa,
        ledgerType: "adjustment",
        refType: "credit_adjustment",
        refId: body.id,
        note,
        createdBy: context.actor.id,
      });
    } else {
      await ledgerService.postCredit(tx, {
        customerId,
        branchId,
        amountPaisa: body.amountPaisa,
        businessDate,
        ledgerType: "adjustment",
        refType: "credit_adjustment",
        refId: body.id,
        apply: { kind: "fifo" },
        note,
        createdBy: context.actor.id,
      });
    }
    // ACC-02: a raised balance is other income; a lowered one is written off as a bad debt.
    await posting.post(tx, context, {
      sourceType: "credit_adjustment",
      sourceId: body.id,
      businessDate,
      branchId,
      memo: `Credit adjustment ${body.reference}`,
      lines:
        body.direction === "debit"
          ? [
              { account: "accounts_receivable", debitPaisa: body.amountPaisa },
              { account: "other_income", creditPaisa: body.amountPaisa },
            ]
          : [
              { account: "bad_debt", debitPaisa: body.amountPaisa },
              { account: "accounts_receivable", creditPaisa: body.amountPaisa },
            ],
    });
    await audit.record(tx, context, {
      action: "credit.adjusted",
      entityType: "credit_account",
      entityId: customerId,
      branchId,
      after: {
        id: body.id,
        direction: body.direction,
        amountPaisa: body.amountPaisa,
        reference: body.reference,
      },
      reason: body.reason,
    });
    return true;
  });
  return { account: await dtoOf(customerId), created };
}

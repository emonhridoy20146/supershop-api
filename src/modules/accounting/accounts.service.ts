/**
 * The chart of accounts (ACC-01), the trial balance (ACC-06 core) and the accounting period
 * (ORG-09, ACC-07). System accounts — the ones automatic postings use — may be renamed and
 * re-coded but never switched off; no account changes type.
 */
import {
  addPaisa,
  BUSINESS_RULES,
  businessDateOf,
  CONFLICT_REASONS,
  paisa,
  subtractPaisa,
  type AccountDto,
  type SystemAccountKey,
  type TrialBalanceDto,
} from "@supershop/shared";
import { db, type Tx } from "../../db/client";
import { isPgError, PG_ERROR } from "../../db/errors";
import { conflictError, notFound, ruleError } from "../../lib/errors";
import type { AuthedContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import { assertBranchInScope } from "../inventory/scope";
import * as accountsRepository from "./accounts.repository";
import type { AccountRow } from "./accounts.repository";
import { ensureSystemAccounts } from "./posting.repository";

function toDto(row: AccountRow): AccountDto {
  return {
    id: row.id,
    code: row.code,
    name: row.name,
    type: row.type,
    parentId: row.parentId,
    systemKey: (row.systemKey as SystemAccountKey | null) ?? null,
    isActive: row.isActive,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function duplicateCode(error: unknown): never {
  if (isPgError(error, PG_ERROR.UNIQUE_VIOLATION, "accounts_code_uq")) {
    throw conflictError(CONFLICT_REASONS.DUPLICATE, "Another account has this code", {
      field: "code",
    });
  }
  throw error;
}

async function assertParent(
  tx: Tx,
  parentId: string | null,
  type: AccountRow["type"],
  selfId?: string,
) {
  if (parentId === null) return;
  if (parentId === selfId) {
    throw ruleError(BUSINESS_RULES.ACCOUNT_PARENT_TYPE, "An account cannot be its own parent", {
      field: "parentId",
    });
  }
  const parent = await accountsRepository.findAccount(tx, parentId);
  if (!parent) throw notFound("Parent account");
  if (parent.type !== type) {
    throw ruleError(
      BUSINESS_RULES.ACCOUNT_PARENT_TYPE,
      "A parent account must be of the same type",
      {
        field: "parentId",
        parentType: parent.type,
      },
    );
  }
}

export async function list(_context: AuthedContext): Promise<AccountDto[]> {
  // The default accounts are always there to list (and post to).
  await db.transaction(async (tx) => {
    await ensureSystemAccounts(tx);
  });
  return (await accountsRepository.listAccounts(db)).map(toDto);
}

export async function create(
  context: AuthedContext,
  body: {
    readonly id: string;
    readonly code: string;
    readonly name: string;
    readonly type: AccountRow["type"];
    readonly parentId: string | null;
  },
): Promise<{ account: AccountDto; created: boolean }> {
  const existing = await accountsRepository.findAccount(db, body.id);
  if (existing) {
    if (existing.code !== body.code || existing.type !== body.type) {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "A different account has this id");
    }
    return { account: toDto(existing), created: false };
  }
  await db
    .transaction(async (tx) => {
      await assertParent(tx, body.parentId, body.type);
      await accountsRepository.insertAccount(tx, {
        ...body,
        createdBy: context.actor.id,
        updatedBy: context.actor.id,
      });
      await audit.record(tx, context, {
        action: "account.created",
        entityType: "account",
        entityId: body.id,
        branchId: null,
        after: body,
      });
    })
    .catch(duplicateCode);
  const created = await accountsRepository.findAccount(db, body.id);
  if (!created) throw notFound("Account");
  return { account: toDto(created), created: true };
}

export async function update(
  context: AuthedContext,
  id: string,
  body: {
    readonly code?: string | undefined;
    readonly name?: string | undefined;
    readonly parentId?: string | null | undefined;
    readonly isActive?: boolean | undefined;
    readonly ifUnmodifiedSince?: string | undefined;
  },
): Promise<AccountDto> {
  await db
    .transaction(async (tx) => {
      const current = await accountsRepository.lockAccount(tx, id);
      if (!current) throw notFound("Account");
      if (
        body.ifUnmodifiedSince &&
        current.updatedAt.getTime() > Date.parse(body.ifUnmodifiedSince)
      ) {
        throw conflictError(CONFLICT_REASONS.STALE, "Someone else changed this account. Reload.");
      }
      if (body.isActive === false && current.systemKey !== null) {
        throw ruleError(
          BUSINESS_RULES.ACCOUNT_SYSTEM,
          "Automatic postings use this account; it stays active",
          { systemKey: current.systemKey },
        );
      }
      if (body.parentId !== undefined) await assertParent(tx, body.parentId, current.type, id);
      const changes = {
        ...(body.code !== undefined ? { code: body.code } : {}),
        ...(body.name !== undefined ? { name: body.name } : {}),
        ...(body.parentId !== undefined ? { parentId: body.parentId } : {}),
        ...(body.isActive !== undefined ? { isActive: body.isActive } : {}),
      };
      await accountsRepository.updateAccount(tx, id, {
        ...changes,
        updatedAt: new Date(),
        updatedBy: context.actor.id,
      });
      await audit.record(tx, context, {
        action: "account.updated",
        entityType: "account",
        entityId: id,
        branchId: null,
        before: {
          code: current.code,
          name: current.name,
          parentId: current.parentId,
          isActive: current.isActive,
        },
        after: changes,
      });
    })
    .catch(duplicateCode);
  const updated = await accountsRepository.findAccount(db, id);
  if (!updated) throw notFound("Account");
  return toDto(updated);
}

export async function trialBalance(
  context: AuthedContext,
  query: { from?: string | undefined; to?: string | undefined; branchId?: string | undefined },
): Promise<TrialBalanceDto> {
  if (query.branchId) assertBranchInScope(context, query.branchId);
  else if (context.actor.branchIds !== "all") {
    throw ruleError(BUSINESS_RULES.BRANCH_REQUIRED, "Choose one of your branches", {
      field: "branchId",
    });
  }
  const rows = (await accountsRepository.trialBalance(db, query)).map((row) => {
    const debit = paisa(Number(row.debit));
    const credit = paisa(Number(row.credit));
    return {
      account: { id: row.id, code: row.code, name: row.name, type: row.type },
      debitPaisa: debit,
      creditPaisa: credit,
      balancePaisa: subtractPaisa(debit, credit),
    };
  });
  return {
    from: query.from ?? null,
    to: query.to ?? null,
    branchId: query.branchId ?? null,
    rows,
    totalDebitPaisa: addPaisa(...rows.map((row) => paisa(row.debitPaisa))),
    totalCreditPaisa: addPaisa(...rows.map((row) => paisa(row.creditPaisa))),
  };
}

/** ORG-09: the lock date is never in the future; moving it back (reopening) is the owner's call. */
export async function updatePeriod(
  context: AuthedContext,
  body: {
    readonly fiscalYearStartMonth?: number | undefined;
    readonly periodLockDate?: string | null | undefined;
    readonly reason: string;
  },
): Promise<{ fiscalYearStartMonth: number; periodLockDate: string | null }> {
  return db.transaction(async (tx) => {
    const current = await accountsRepository.lockBusiness(tx);
    if (!current) throw notFound("Business profile");
    const today = businessDateOf(new Date());
    if (body.periodLockDate !== undefined && body.periodLockDate !== null) {
      if (body.periodLockDate >= today) {
        throw ruleError(
          BUSINESS_RULES.PERIOD_LOCK_INVALID,
          "The books can be closed up to yesterday",
          {
            field: "periodLockDate",
          },
        );
      }
    }
    const movingBack =
      body.periodLockDate !== undefined &&
      current.periodLockDate !== null &&
      (body.periodLockDate === null || body.periodLockDate < current.periodLockDate);
    if (movingBack && !context.actor.isOwner) {
      throw ruleError(
        BUSINESS_RULES.PERIOD_LOCK_INVALID,
        "Only the owner can reopen a closed period",
        {
          field: "periodLockDate",
        },
      );
    }
    const changes = {
      ...(body.fiscalYearStartMonth !== undefined
        ? { fiscalYearStartMonth: body.fiscalYearStartMonth }
        : {}),
      ...(body.periodLockDate !== undefined ? { periodLockDate: body.periodLockDate } : {}),
    };
    await accountsRepository.updatePeriod(tx, current.id, changes);
    await audit.record(tx, context, {
      action: "period.updated",
      entityType: "business",
      entityId: current.id,
      branchId: null,
      before: {
        fiscalYearStartMonth: current.fiscalYearStartMonth,
        periodLockDate: current.periodLockDate,
      },
      after: changes,
      reason: body.reason,
    });
    return {
      fiscalYearStartMonth: changes.fiscalYearStartMonth ?? current.fiscalYearStartMonth,
      periodLockDate:
        changes.periodLockDate !== undefined ? changes.periodLockDate : current.periodLockDate,
    };
  });
}

/**
 * PAY-03/04: cash accounts, transfers between them (a safe → bank transfer is a deposit) and the
 * daily cash position. Every branch has its till and safe on the system ledger accounts; each
 * bank account or wallet added here gets its own ledger sub-account under "Bank accounts" or
 * "MFS and QR receipts", so its balance is its own lines in the journal.
 *
 * Tills are not transferred: drawer cash moves through the shift (drops, cash in and out), so the
 * drawer count stays right.
 */
import {
  addPaisa,
  BUSINESS_RULES,
  businessDateOf,
  CASH_ACCOUNT_LEDGER,
  CASH_ACCOUNT_TYPES,
  CONFLICT_REASONS,
  formatBDT,
  paisa,
  type CashAccountDto,
  type CashAccountType,
  type CashPositionDto,
  type CashTransferDto,
  type SortSpec,
} from "@supershop/shared";
import { db } from "../../db/client";
import { isPgError, PG_ERROR } from "../../db/errors";
import { AppError, conflictError, forbidden, notFound, ruleError } from "../../lib/errors";
import { newId } from "../../lib/ids";
import { pageWindow } from "../../lib/pagination";
import type { AuthedContext } from "../../lib/request-context";
import { ensureSystemAccounts } from "../accounting/posting.repository";
import * as posting from "../accounting/posting.service";
import * as audit from "../audit/audit.service";
import {
  assertBranchInScope,
  branchRef,
  isBranchVisible,
  resolveBranchId,
} from "../inventory/scope";
import { issueNumber } from "../org/number-series.service";
import { listBranchScope } from "../purchasing/common";
import * as cashRepository from "./cash-accounts.repository";
import type { CashAccountView, TransferView } from "./cash-accounts.repository";
import * as mfsRepository from "./mfs.repository";
import { assertAccountEntity } from "./cash-out";

function toDto(view: CashAccountView): CashAccountDto {
  const { account } = view;
  return {
    id: account.id,
    type: account.type,
    name: account.name,
    branch: view.branch?.id ? view.branch : null,
    bankName: account.bankName,
    accountNo: account.accountNo,
    ledgerAccount: view.ledger,
    balancePaisa: Number(view.balance),
    isActive: account.isActive,
    createdAt: account.createdAt.toISOString(),
    updatedAt: account.updatedAt.toISOString(),
  };
}

function visible(context: AuthedContext, branchId: string | null): boolean {
  return branchId === null || isBranchVisible(context, branchId);
}

export async function list(
  context: AuthedContext,
  query: {
    branchId?: string | undefined;
    type?: CashAccountType | undefined;
    status: "active" | "inactive" | "all";
  },
): Promise<CashAccountDto[]> {
  if (query.branchId) assertBranchInScope(context, query.branchId);
  const rows = await cashRepository.listAccounts(db, {
    ...query,
    branchIds: context.actor.branchIds === "all" ? "all" : [...context.actor.branchIds],
  });
  return rows.map(toDto);
}

export async function get(context: AuthedContext, id: string): Promise<CashAccountDto> {
  const view = await cashRepository.accountView(db, id);
  if (!view || !visible(context, view.account.branchId)) throw notFound("Cash account");
  return toDto(view);
}

export async function create(
  context: AuthedContext,
  body: {
    readonly id: string;
    readonly type: "bank" | "mfs";
    readonly name: string;
    readonly branchId: string | null;
    readonly bankName?: string | undefined;
    readonly accountNo?: string | undefined;
    readonly openingBalancePaisa?: number | undefined;
  },
): Promise<{ account: CashAccountDto; created: boolean }> {
  if (body.branchId) assertBranchInScope(context, body.branchId);
  else if (context.actor.branchIds !== "all") {
    throw forbidden("Only users of every branch add company-wide accounts");
  }
  const existing = await cashRepository.findAccount(db, body.id);
  if (existing) {
    if (existing.type !== body.type || existing.name !== body.name) {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "A different cash account has this id");
    }
    return { account: await get(context, body.id), created: false };
  }
  try {
    await db.transaction(async (tx) => {
      await ensureSystemAccounts(tx);
      const parent = await cashRepository.systemAccount(tx, CASH_ACCOUNT_LEDGER[body.type]);
      if (!parent) throw new AppError("INTERNAL", "system cash ledger account missing");
      const ledgerId = newId();
      await cashRepository.insertLedgerAccount(tx, {
        id: ledgerId,
        code: await cashRepository.nextChildCode(tx, parent.code),
        name: body.accountNo ? `${body.name} (${body.accountNo})` : body.name,
        type: "asset",
        parentId: parent.id,
        createdBy: context.actor.id,
        updatedBy: context.actor.id,
      });
      await cashRepository.insertAccount(tx, {
        id: body.id,
        branchId: body.branchId,
        type: body.type,
        name: body.name,
        bankName: body.bankName ?? null,
        accountNo: body.accountNo ?? null,
        ledgerAccountId: ledgerId,
        createdBy: context.actor.id,
        updatedBy: context.actor.id,
      });
      const opening = body.openingBalancePaisa ?? 0;
      if (opening > 0) {
        await posting.post(tx, context, {
          sourceType: "cash_account_opening",
          sourceId: body.id,
          businessDate: businessDateOf(new Date()),
          branchId: body.branchId,
          memo: `Opening balance of ${body.name}`,
          lines: [
            { account: { id: ledgerId }, debitPaisa: opening },
            { account: "capital", creditPaisa: opening },
          ],
        });
      }
      await audit.record(tx, context, {
        action: "cash_account.created",
        entityType: "cash_account",
        entityId: body.id,
        branchId: body.branchId,
        after: { ...body, ledgerAccountId: ledgerId },
      });
    });
  } catch (error) {
    if (isPgError(error, PG_ERROR.UNIQUE_VIOLATION, "cash_accounts_branch_name_uq")) {
      throw conflictError(CONFLICT_REASONS.DUPLICATE, "Another account here has this name", {
        field: "name",
      });
    }
    throw error;
  }
  return { account: await get(context, body.id), created: true };
}

export async function update(
  context: AuthedContext,
  id: string,
  body: {
    readonly name?: string | undefined;
    readonly bankName?: string | null | undefined;
    readonly accountNo?: string | null | undefined;
    readonly isActive?: boolean | undefined;
    readonly ifUnmodifiedSince?: string | undefined;
  },
): Promise<CashAccountDto> {
  const current = await cashRepository.findAccount(db, id);
  if (!current || !visible(context, current.branchId)) throw notFound("Cash account");
  if (current.branchId === null && context.actor.branchIds !== "all") {
    throw forbidden("Only users of every branch edit company-wide accounts");
  }
  try {
    await db.transaction(async (tx) => {
      const [locked] = await cashRepository.lockAccounts(tx, [id]);
      if (!locked) throw notFound("Cash account");
      if (
        body.ifUnmodifiedSince &&
        locked.updatedAt.getTime() > Date.parse(body.ifUnmodifiedSince)
      ) {
        throw conflictError(CONFLICT_REASONS.STALE, "Someone else changed this account. Reload.");
      }
      if (body.isActive === false) {
        if (locked.type === "till" || locked.type === "safe") {
          throw ruleError(
            BUSINESS_RULES.PAYMENT_ACCOUNT_INVALID,
            "The branch's till and safe stay in use",
          );
        }
        const balance = await cashRepository.balanceOf(tx, id);
        if (balance !== 0) {
          throw ruleError(
            BUSINESS_RULES.PAYMENT_ACCOUNT_INVALID,
            `Move the ${formatBDT(paisa(balance))} it holds out first`,
            { balancePaisa: balance },
          );
        }
      }
      const changes = {
        ...(body.name !== undefined ? { name: body.name } : {}),
        ...(body.bankName !== undefined ? { bankName: body.bankName } : {}),
        ...(body.accountNo !== undefined ? { accountNo: body.accountNo } : {}),
        ...(body.isActive !== undefined ? { isActive: body.isActive } : {}),
      };
      await cashRepository.updateAccount(tx, id, {
        ...changes,
        updatedAt: new Date(),
        updatedBy: context.actor.id,
      });
      await audit.record(tx, context, {
        action: "cash_account.updated",
        entityType: "cash_account",
        entityId: id,
        branchId: locked.branchId,
        before: {
          name: locked.name,
          bankName: locked.bankName,
          accountNo: locked.accountNo,
          isActive: locked.isActive,
        },
        after: changes,
      });
    });
  } catch (error) {
    if (isPgError(error, PG_ERROR.UNIQUE_VIOLATION, "cash_accounts_branch_name_uq")) {
      throw conflictError(CONFLICT_REASONS.DUPLICATE, "Another account here has this name", {
        field: "name",
      });
    }
    throw error;
  }
  return get(context, id);
}

// ---------------------------------------------------------------------------------------------
// Transfers and deposits

function transferDto(view: TransferView): CashTransferDto {
  const { transfer } = view;
  return {
    id: transfer.id,
    number: transfer.number,
    branch: view.branch?.id ? view.branch : null,
    from: view.from,
    to: view.to,
    isDeposit: view.isDeposit,
    amountPaisa: transfer.amountPaisa,
    businessDate: transfer.businessDate,
    reference: transfer.reference,
    note: transfer.note,
    createdBy: transfer.createdBy ? { id: transfer.createdBy, name: view.creatorName ?? "" } : null,
    createdAt: transfer.createdAt.toISOString(),
  };
}

export async function getTransfer(context: AuthedContext, id: string): Promise<CashTransferDto> {
  const view = await cashRepository.transferView(db, id);
  if (!view || !visible(context, view.transfer.branchId)) throw notFound("Cash transfer");
  return transferDto(view);
}

export async function listTransfers(
  context: AuthedContext,
  query: {
    page: number;
    pageSize: number;
    sort: SortSpec<"businessDate" | "createdAt" | "amountPaisa">;
    branchId?: string | undefined;
    accountId?: string | undefined;
    kind: "all" | "deposit";
    from?: string | undefined;
    to?: string | undefined;
  },
): Promise<{ rows: CashTransferDto[]; total: number }> {
  if (query.branchId) assertBranchInScope(context, query.branchId);
  const { rows, total } = await cashRepository.listTransfers(
    db,
    { ...query, branchIds: listBranchScope(context, query.branchId) },
    { ...pageWindow(query), sort: query.sort },
  );
  return { rows: rows.map(transferDto), total };
}

/** Physical cash and wallets cannot hold less than nothing; a bank may be overdrawn. */
const NO_OVERDRAFT: ReadonlySet<CashAccountType> = new Set(["safe", "till", "mfs"]);

function checkTransferAccount(
  account: cashRepository.CashAccountRow | undefined,
  branchId: string,
  field: string,
) {
  if (!account) throw notFound("Cash account");
  if (!account.isActive) {
    throw ruleError(BUSINESS_RULES.TRANSFER_ACCOUNT_INVALID, `${account.name} is not in use`, {
      field,
    });
  }
  if (account.type === "till") {
    throw ruleError(
      BUSINESS_RULES.TRANSFER_ACCOUNT_INVALID,
      "Drawer cash moves through the shift: use a drop or cash in/out",
      { field },
    );
  }
  if (account.branchId !== null && account.branchId !== branchId) {
    throw ruleError(
      BUSINESS_RULES.TRANSFER_ACCOUNT_INVALID,
      `${account.name} belongs to another branch`,
      { field },
    );
  }
}

export async function createTransfer(
  context: AuthedContext,
  body: {
    readonly id: string;
    readonly fromAccountId: string;
    readonly toAccountId: string;
    readonly amountPaisa: number;
    readonly businessDate?: string | undefined;
    readonly reference?: string | undefined;
    readonly note?: string | undefined;
  },
): Promise<{ transfer: CashTransferDto; created: boolean }> {
  const branchId = context.branchId;
  if (!branchId) throw notFound("Branch");
  const existing = await cashRepository.findTransfer(db, body.id);
  if (existing) {
    if (
      existing.amountPaisa !== body.amountPaisa ||
      existing.fromAccountId !== body.fromAccountId
    ) {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "A different transfer has this id");
    }
    return { transfer: await getTransfer(context, body.id), created: false };
  }
  const today = businessDateOf(new Date());
  const businessDate = body.businessDate ?? today;
  if (businessDate > today) {
    throw new AppError("VALIDATION_FAILED", "Check the highlighted fields", [
      { path: "businessDate", message: "A transfer cannot be dated in the future" },
    ]);
  }
  await db.transaction(async (tx) => {
    const locked = new Map(
      (await cashRepository.lockAccounts(tx, [body.fromAccountId, body.toAccountId])).map((row) => [
        row.id,
        row,
      ]),
    );
    const from = locked.get(body.fromAccountId);
    const to = locked.get(body.toAccountId);
    checkTransferAccount(from, branchId, "fromAccountId");
    checkTransferAccount(to, branchId, "toAccountId");
    if (!from || !to) throw notFound("Cash account");
    await assertAccountEntity(tx, from, branchId);
    await assertAccountEntity(tx, to, branchId);
    if (NO_OVERDRAFT.has(from.type)) {
      const balance = await cashRepository.balanceOf(tx, from.id);
      if (balance < body.amountPaisa) {
        throw ruleError(
          BUSINESS_RULES.CASH_INSUFFICIENT,
          `${from.name} holds only ${formatBDT(paisa(Math.max(balance, 0)))}`,
          { balancePaisa: balance },
        );
      }
    }
    const number = await issueNumber(tx, { branchId, docType: "cash_transfer", businessDate });
    await cashRepository.insertTransfer(tx, {
      id: body.id,
      number,
      branchId,
      fromAccountId: from.id,
      toAccountId: to.id,
      amountPaisa: body.amountPaisa,
      businessDate,
      reference: body.reference ?? null,
      note: body.note ?? null,
      createdBy: context.actor.id,
    });
    await posting.post(tx, context, {
      sourceType: "cash_transfer",
      sourceId: body.id,
      businessDate,
      branchId,
      memo: `${number} · ${from.name} → ${to.name}`,
      lines: [
        { account: { id: to.ledgerAccountId }, debitPaisa: body.amountPaisa },
        { account: { id: from.ledgerAccountId }, creditPaisa: body.amountPaisa },
      ],
    });
    await audit.record(tx, context, {
      action: "cash_transfer.created",
      entityType: "cash_transfer",
      entityId: body.id,
      branchId,
      after: { number, ...body, businessDate },
    });
  });
  return { transfer: await getTransfer(context, body.id), created: true };
}

// ---------------------------------------------------------------------------------------------
// Daily cash position

export async function position(
  context: AuthedContext,
  query: { branchId?: string | undefined; date?: string | undefined },
): Promise<CashPositionDto> {
  const branchId = resolveBranchId(context, query.branchId);
  const date = query.date ?? businessDateOf(new Date());
  const [branch, rows, deposits, unverified] = await Promise.all([
    branchRef(db, branchId),
    cashRepository.positionOf(db, branchId, date),
    cashRepository.depositsOn(db, branchId, date),
    mfsRepository.unverifiedOn(db, [branchId], date),
  ]);
  const byType = Object.fromEntries(CASH_ACCOUNT_TYPES.map((type) => [type, 0])) as Record<
    CashAccountType,
    number
  >;
  const out = rows.map((row) => {
    const openingPaisa = Number(row.opening);
    const inPaisa = Number(row.in);
    const outPaisa = Number(row.out);
    const closingPaisa = addPaisa(paisa(openingPaisa), paisa(inPaisa), paisa(-outPaisa));
    byType[row.type] = addPaisa(paisa(byType[row.type]), paisa(closingPaisa));
    return {
      account: { id: row.id, name: row.name, type: row.type },
      openingPaisa,
      inPaisa,
      outPaisa,
      closingPaisa,
    };
  });
  return {
    branch,
    date,
    rows: out,
    byType,
    totalClosingPaisa: addPaisa(...out.map((row) => paisa(row.closingPaisa))),
    unverifiedMfs: unverified,
    depositsPaisa: deposits,
  };
}

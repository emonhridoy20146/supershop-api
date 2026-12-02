/**
 * Petty cash imprest (FIN-11, D-141): each float is a cash account of its own (a safe-type
 * account on its own ledger sub-account) at a branch, with a fixed imprest. Spends are charged to
 * expense accounts (and a cost centre) as they happen; a top-up from the branch safe or bank
 * restores the float to the imprest; money handed back goes in against where it came from.
 */
import {
  CASH_ACCOUNT_LEDGER,
  businessDateOf,
  paisa,
  subtractPaisa,
  type PettyCashEntryDto,
  type PettyCashFloatDto,
  type createPettyCashFloatBodySchema,
  type pettyCashEntryBodySchema,
  type pettyCashEntryListQuerySchema,
  type updatePettyCashFloatBodySchema,
} from "@supershop/shared";
import type { z } from "zod";
import { db, type DbOrTx, type Tx } from "../../db/client";
import { AppError, notFound } from "../../lib/errors";
import { newId } from "../../lib/ids";
import type { AuthedContext } from "../../lib/request-context";
import { ensureSystemAccounts } from "../accounting/posting.repository";
import * as posting from "../accounting/posting.service";
import * as audit from "../audit/audit.service";
import { assertBranchInScope, branchRefs, isBranchVisible } from "../inventory/scope";
import * as cashRepository from "../payments/cash-accounts.repository";
import { payOut, usableAccount } from "../payments/cash-out";
import { userRefs } from "../purchasing/common";
import { accountRefs } from "./assets.repository";
import { assertUsableCostCentre } from "./budgets.service";
import * as repository from "./petty-cash.repository";
import type { PettyCashEntryRow, PettyCashFloatRow } from "./petty-cash.repository";

function invalid(path: string, message: string): AppError {
  return new AppError("VALIDATION_FAILED", "Check the highlighted fields", [{ path, message }]);
}

async function floatDtos(
  database: DbOrTx,
  rows: readonly PettyCashFloatRow[],
): Promise<PettyCashFloatDto[]> {
  const [branches, user] = await Promise.all([
    branchRefs(
      database,
      rows.map((row) => row.branchId),
    ),
    userRefs(
      database,
      rows.map((row) => row.custodianId),
    ),
  ]);
  const result: PettyCashFloatDto[] = [];
  for (const row of rows) {
    const branch = branches.get(row.branchId);
    const account = await cashRepository.findAccount(database, row.cashAccountId);
    if (!branch || !account) throw notFound("Petty cash float");
    const balancePaisa = await cashRepository.balanceOf(database, row.cashAccountId);
    result.push({
      id: row.id,
      branch,
      cashAccount: { id: account.id, name: account.name },
      imprestPaisa: row.imprestPaisa,
      balancePaisa,
      topUpDuePaisa:
        balancePaisa >= row.imprestPaisa
          ? 0
          : subtractPaisa(paisa(row.imprestPaisa), paisa(balancePaisa)),
      custodian: user(row.custodianId),
      isActive: row.isActive,
    });
  }
  return result;
}

async function loadFloat(context: AuthedContext, id: string): Promise<PettyCashFloatRow> {
  const row = await repository.findFloat(db, id);
  if (!row || !isBranchVisible(context, row.branchId)) throw notFound("Petty cash float");
  return row;
}

export async function get(context: AuthedContext, id: string): Promise<PettyCashFloatDto> {
  const [dto] = await floatDtos(db, [await loadFloat(context, id)]);
  if (!dto) throw notFound("Petty cash float");
  return dto;
}

export async function list(context: AuthedContext): Promise<PettyCashFloatDto[]> {
  return floatDtos(db, await repository.listFloats(db, context.actor.branchIds));
}

/** Moves money from the source account into the float (journal + audit by the caller). */
async function topUpIn(
  tx: Tx,
  context: AuthedContext,
  float: PettyCashFloatRow,
  input: { id: string; sourceCashAccountId: string; amountPaisa: number; businessDate: string },
): Promise<void> {
  const source = await usableAccount(tx, input.sourceCashAccountId, float.branchId, {
    allowTill: false,
  });
  if (source.id === float.cashAccountId) {
    throw invalid("sourceCashAccountId", "Top up from the safe or a bank account");
  }
  const target = await cashRepository.findAccount(tx, float.cashAccountId);
  if (!target) throw notFound("Cash account");
  await payOut(tx, {
    account: source,
    branchId: float.branchId,
    amountPaisa: input.amountPaisa,
    actorId: context.actor.id,
    refType: "petty_cash_entry",
    refId: input.id,
    reason: `Petty cash top-up: ${target.name}`,
  });
  const journalEntryId = await posting.post(tx, context, {
    sourceType: "petty_cash_entry",
    sourceId: input.id,
    businessDate: input.businessDate,
    branchId: float.branchId,
    memo: `Petty cash top-up: ${target.name}`,
    lines: [
      { account: { id: target.ledgerAccountId }, debitPaisa: input.amountPaisa },
      { account: { id: source.ledgerAccountId }, creditPaisa: input.amountPaisa },
    ],
  });
  await repository.insertEntry(tx, {
    id: input.id,
    floatId: float.id,
    type: "top_up",
    businessDate: input.businessDate,
    amountPaisa: input.amountPaisa,
    accountId: source.ledgerAccountId,
    description: `Top-up from ${source.name}`,
    journalEntryId,
    createdBy: context.actor.id,
  });
}

/** Opens a float: its own cash account, funded to the imprest from the source. */
export async function create(
  context: AuthedContext,
  body: z.output<typeof createPettyCashFloatBodySchema>,
): Promise<{ float: PettyCashFloatDto; created: boolean }> {
  const existing = await repository.findFloat(db, body.id);
  if (existing) return { float: await get(context, existing.id), created: false };
  assertBranchInScope(context, body.branchId);
  const today = businessDateOf(new Date());
  await db.transaction(async (tx) => {
    await ensureSystemAccounts(tx);
    const parent = await cashRepository.systemAccount(tx, CASH_ACCOUNT_LEDGER.safe);
    if (!parent) throw new AppError("INTERNAL", "system cash ledger account missing");
    const ledgerId = newId();
    const accountId = newId();
    await cashRepository.insertLedgerAccount(tx, {
      id: ledgerId,
      code: await cashRepository.nextChildCode(tx, parent.code),
      name: body.name,
      type: "asset",
      parentId: parent.id,
      createdBy: context.actor.id,
      updatedBy: context.actor.id,
    });
    try {
      await cashRepository.insertAccount(tx, {
        id: accountId,
        branchId: body.branchId,
        type: "safe",
        name: body.name,
        ledgerAccountId: ledgerId,
        createdBy: context.actor.id,
        updatedBy: context.actor.id,
      });
    } catch {
      throw invalid("name", "The branch already has a cash account with this name");
    }
    const float: PettyCashFloatRow = {
      id: body.id,
      branchId: body.branchId,
      cashAccountId: accountId,
      imprestPaisa: body.imprestPaisa,
      custodianId: body.custodianId,
      isActive: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    await repository.insertFloat(tx, float);
    await topUpIn(tx, context, float, {
      id: newId(),
      sourceCashAccountId: body.sourceCashAccountId,
      amountPaisa: body.imprestPaisa,
      businessDate: today,
    });
    await audit.record(tx, context, {
      action: "petty_cash.created",
      entityType: "petty_cash_float",
      entityId: body.id,
      branchId: body.branchId,
      after: { ...body, cashAccountId: accountId },
    });
  });
  return { float: await get(context, body.id), created: true };
}

export async function update(
  context: AuthedContext,
  id: string,
  body: z.output<typeof updatePettyCashFloatBodySchema>,
): Promise<PettyCashFloatDto> {
  const current = await loadFloat(context, id);
  await db.transaction(async (tx) => {
    await repository.updateFloat(tx, id, {
      ...(body.imprestPaisa !== undefined ? { imprestPaisa: body.imprestPaisa } : {}),
      ...(body.custodianId !== undefined ? { custodianId: body.custodianId } : {}),
      ...(body.isActive !== undefined ? { isActive: body.isActive } : {}),
    });
    await audit.record(tx, context, {
      action: "petty_cash.updated",
      entityType: "petty_cash_float",
      entityId: id,
      branchId: current.branchId,
      before: {
        imprestPaisa: current.imprestPaisa,
        custodianId: current.custodianId,
        isActive: current.isActive,
      },
      after: body,
    });
  });
  return get(context, id);
}

async function entryDtos(
  database: DbOrTx,
  rows: readonly PettyCashEntryRow[],
): Promise<PettyCashEntryDto[]> {
  const [accounts, user] = await Promise.all([
    accountRefs(
      database,
      rows.flatMap((row) => (row.accountId ? [row.accountId] : [])),
    ),
    userRefs(
      database,
      rows.map((row) => row.createdBy),
    ),
  ]);
  return rows.map((row) => {
    const account = row.accountId ? accounts.get(row.accountId) : undefined;
    const createdBy = user(row.createdBy);
    if (!createdBy) throw notFound("Petty cash entry");
    return {
      id: row.id,
      type: row.type,
      businessDate: row.businessDate,
      amountPaisa: row.amountPaisa,
      account: account ? { id: account.id, code: account.code, name: account.name } : null,
      description: row.description,
      receiptFileId: row.receiptFileId,
      journalEntryId: row.journalEntryId,
      createdAt: row.createdAt.toISOString(),
      createdBy,
    };
  });
}

export async function entries(
  context: AuthedContext,
  id: string,
  query: z.output<typeof pettyCashEntryListQuerySchema>,
): Promise<{ rows: PettyCashEntryDto[]; total: number }> {
  await loadFloat(context, id);
  const { page, pageSize, sort, ...filters } = query;
  const result = await repository.listEntries(db, id, filters, { page, pageSize, sort });
  return { rows: await entryDtos(db, result.rows), total: result.total };
}

/** A spend, a top-up or money handed back. Idempotent on `id`. */
export async function addEntry(
  context: AuthedContext,
  id: string,
  body: z.output<typeof pettyCashEntryBodySchema>,
): Promise<{ entry: PettyCashEntryDto; created: boolean }> {
  await loadFloat(context, id);
  const existing = await repository.findEntry(db, body.id);
  if (existing) {
    const [dto] = await entryDtos(db, [existing]);
    if (!dto || existing.floatId !== id) throw notFound("Petty cash entry");
    return { entry: dto, created: false };
  }
  const today = businessDateOf(new Date());
  const businessDate = body.businessDate ?? today;
  if (businessDate > today) throw invalid("businessDate", "It cannot be dated in the future");
  await db.transaction(async (tx) => {
    const float = await repository.lockFloat(tx, id);
    if (!float) throw notFound("Petty cash float");
    if (!float.isActive) throw invalid("id", "This float is closed");
    const account = await cashRepository.findAccount(tx, float.cashAccountId);
    if (!account) throw notFound("Cash account");
    if (body.type === "top_up") {
      const balance = await cashRepository.balanceOf(tx, float.cashAccountId);
      const due =
        balance >= float.imprestPaisa
          ? 0
          : subtractPaisa(paisa(float.imprestPaisa), paisa(balance));
      const amount = body.amountPaisa ?? due;
      if (amount <= 0) throw invalid("amountPaisa", "The float is already at its imprest");
      await topUpIn(tx, context, float, {
        id: body.id,
        sourceCashAccountId: body.sourceCashAccountId,
        amountPaisa: amount,
        businessDate,
      });
    } else {
      const other = (await accountRefs(tx, [body.accountId])).get(body.accountId);
      const allowed = body.type === "spend" ? ["expense"] : ["expense", "asset", "income"];
      if (!other || !other.isActive || !allowed.includes(other.type)) {
        throw invalid(
          "accountId",
          body.type === "spend" ? "Choose an expense account in use" : "Choose an account in use",
        );
      }
      if (body.type === "spend") {
        if (body.costCentreId) {
          await assertUsableCostCentre(tx, body.costCentreId, float.branchId, "costCentreId");
        }
        await payOut(tx, {
          account,
          branchId: float.branchId,
          amountPaisa: body.amountPaisa,
          actorId: context.actor.id,
          refType: "petty_cash_entry",
          refId: body.id,
          reason: body.description,
        });
      }
      const spend = body.type === "spend";
      const journalEntryId = await posting.post(tx, context, {
        sourceType: "petty_cash_entry",
        sourceId: body.id,
        businessDate,
        branchId: float.branchId,
        memo: `${account.name}: ${body.description}`,
        lines: spend
          ? [
              {
                account: { id: other.id },
                debitPaisa: body.amountPaisa,
                costCentreId: body.costCentreId,
              },
              { account: { id: account.ledgerAccountId }, creditPaisa: body.amountPaisa },
            ]
          : [
              { account: { id: account.ledgerAccountId }, debitPaisa: body.amountPaisa },
              { account: { id: other.id }, creditPaisa: body.amountPaisa },
            ],
      });
      await repository.insertEntry(tx, {
        id: body.id,
        floatId: id,
        type: body.type,
        businessDate,
        amountPaisa: spend ? -body.amountPaisa : body.amountPaisa,
        accountId: other.id,
        description: body.description,
        receiptFileId: spend ? body.receiptFileId : null,
        journalEntryId,
        createdBy: context.actor.id,
      });
    }
    await audit.record(tx, context, {
      action: "petty_cash.entry_added",
      entityType: "petty_cash_float",
      entityId: id,
      branchId: float.branchId,
      after: { ...body, businessDate },
    });
  });
  const row = await repository.findEntry(db, body.id);
  if (!row) throw notFound("Petty cash entry");
  const [dto] = await entryDtos(db, [row]);
  if (!dto) throw notFound("Petty cash entry");
  return { entry: dto, created: true };
}

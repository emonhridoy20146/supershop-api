/**
 * ACC-04: owner drawings (money taken out) and capital injections (money put in), at the acting
 * branch through its safe, a bank account or a wallet — never a till. Immutable: a mistake is
 * corrected with the opposite transaction.
 */
import {
  businessDateOf,
  CONFLICT_REASONS,
  type OwnerTransactionDto,
  type SortSpec,
} from "@supershop/shared";
import { db } from "../../db/client";
import { AppError, conflictError, notFound } from "../../lib/errors";
import { pageWindow } from "../../lib/pagination";
import type { AuthedContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import { assertBranchInScope, isBranchVisible } from "../inventory/scope";
import { issueNumber } from "../org/number-series.service";
import { payOut, usableAccount } from "../payments/cash-out";
import { listBranchScope } from "../purchasing/common";
import * as ownerRepository from "./owner-transactions.repository";
import type { OwnerTransactionView } from "./owner-transactions.repository";
import * as posting from "./posting.service";

function toDto(view: OwnerTransactionView): OwnerTransactionDto {
  const { row } = view;
  return {
    id: row.id,
    number: row.number,
    branch: view.branch?.id ? view.branch : null,
    type: row.type,
    cashAccount: view.cashAccount,
    amountPaisa: row.amountPaisa,
    businessDate: row.businessDate,
    note: row.note,
    createdBy: row.createdBy ? { id: row.createdBy, name: view.creatorName ?? "" } : null,
    createdAt: row.createdAt.toISOString(),
  };
}

export async function get(context: AuthedContext, id: string): Promise<OwnerTransactionDto> {
  const found = await ownerRepository.view(db, id);
  if (!found || (found.row.branchId !== null && !isBranchVisible(context, found.row.branchId))) {
    throw notFound("Owner transaction");
  }
  return toDto(found);
}

export async function list(
  context: AuthedContext,
  query: {
    page: number;
    pageSize: number;
    sort: SortSpec<"businessDate" | "createdAt" | "amountPaisa">;
    branchId?: string | undefined;
    type?: "drawing" | "capital" | undefined;
    from?: string | undefined;
    to?: string | undefined;
  },
): Promise<{ rows: OwnerTransactionDto[]; total: number }> {
  if (query.branchId) assertBranchInScope(context, query.branchId);
  const { rows, total } = await ownerRepository.list(
    db,
    { ...query, branchIds: listBranchScope(context, query.branchId) },
    { ...pageWindow(query), sort: query.sort },
  );
  return { rows: rows.map(toDto), total };
}

export async function create(
  context: AuthedContext,
  body: {
    readonly id: string;
    readonly type: "drawing" | "capital";
    readonly cashAccountId: string;
    readonly amountPaisa: number;
    readonly businessDate?: string | undefined;
    readonly note?: string | undefined;
  },
): Promise<{ transaction: OwnerTransactionDto; created: boolean }> {
  const branchId = context.branchId;
  if (!branchId) throw notFound("Branch");
  const existing = await ownerRepository.findTransaction(db, body.id);
  if (existing) {
    if (existing.type !== body.type || existing.amountPaisa !== body.amountPaisa) {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "A different transaction has this id");
    }
    return { transaction: await get(context, body.id), created: false };
  }
  const today = businessDateOf(new Date());
  const businessDate = body.businessDate ?? today;
  if (businessDate > today) {
    throw new AppError("VALIDATION_FAILED", "Check the highlighted fields", [
      { path: "businessDate", message: "It cannot be dated in the future" },
    ]);
  }
  await db.transaction(async (tx) => {
    const account = await usableAccount(tx, body.cashAccountId, branchId, { allowTill: false });
    const number = await issueNumber(tx, { branchId, docType: "owner_transaction", businessDate });
    if (body.type === "drawing") {
      await payOut(tx, {
        account,
        branchId,
        amountPaisa: body.amountPaisa,
        actorId: context.actor.id,
        refType: "owner_transaction",
        refId: body.id,
        reason: `Owner drawing ${number}`,
      });
    }
    await ownerRepository.insertTransaction(tx, {
      id: body.id,
      number,
      branchId,
      type: body.type,
      cashAccountId: account.id,
      amountPaisa: body.amountPaisa,
      businessDate,
      note: body.note ?? null,
      createdBy: context.actor.id,
    });
    const cash = { account: { id: account.ledgerAccountId } } as const;
    await posting.post(tx, context, {
      sourceType: "owner_transaction",
      sourceId: body.id,
      businessDate,
      branchId,
      memo: `${number} · ${body.type === "drawing" ? "Owner drawing" : "Capital put in"}`,
      lines:
        body.type === "drawing"
          ? [
              { account: "drawings", debitPaisa: body.amountPaisa },
              { ...cash, creditPaisa: body.amountPaisa },
            ]
          : [
              { ...cash, debitPaisa: body.amountPaisa },
              { account: "capital", creditPaisa: body.amountPaisa },
            ],
    });
    await audit.record(tx, context, {
      action: "owner_transaction.created",
      entityType: "owner_transaction",
      entityId: body.id,
      branchId,
      after: { number, ...body, businessDate },
    });
  });
  return { transaction: await get(context, body.id), created: true };
}

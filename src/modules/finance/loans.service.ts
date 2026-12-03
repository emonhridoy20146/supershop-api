/**
 * Loans and owner financing (FIN-09, D-139): the money comes into a cash account against a loan
 * liability; a schedule of equal-principal monthly instalments with interest on the balance is
 * fixed when the loan is recorded; each instalment is paid in order from a cash account.
 */
import {
  BUSINESS_RULES,
  CONFLICT_REASONS,
  addPaisa,
  businessDateOf,
  loanEmi,
  loanSchedule,
  paisa,
  type LoanDto,
  type LoanInstalmentDto,
  type createLoanBodySchema,
  type loanListQuerySchema,
  type repayLoanBodySchema,
} from "@supershop/shared";
import type { z } from "zod";
import { db, type DbOrTx } from "../../db/client";
import { AppError, conflictError, notFound, ruleError } from "../../lib/errors";
import { newId } from "../../lib/ids";
import type { AuthedContext } from "../../lib/request-context";
import { accountsByKey, ensureSystemAccounts } from "../accounting/posting.repository";
import * as posting from "../accounting/posting.service";
import * as audit from "../audit/audit.service";
import { idTaken } from "../inventory/doc-support";
import { assertBranchInScope, branchRefs, isBranchVisible } from "../inventory/scope";
import { payOut, usableAccount } from "../payments/cash-out";
import * as assets from "./assets.repository";
import * as repository from "./loans.repository";
import type { LoanRow, LoanScheduleRow } from "./loans.repository";

function invalid(path: string, message: string): AppError {
  return new AppError("VALIDATION_FAILED", "Check the highlighted fields", [{ path, message }]);
}

function instalmentDto(row: LoanScheduleRow): LoanInstalmentDto {
  return {
    installmentNo: row.installmentNo,
    dueOn: row.dueOn,
    principalPaisa: row.principalPaisa,
    interestPaisa: row.interestPaisa,
    paidAt: row.paidAt?.toISOString() ?? null,
    journalEntryId: row.journalEntryId,
  };
}

async function toDtos(database: DbOrTx, rows: readonly LoanRow[]): Promise<LoanDto[]> {
  const [schedule, branches, accounts] = await Promise.all([
    repository.scheduleOf(
      database,
      rows.map((row) => row.id),
    ),
    branchRefs(
      database,
      rows.flatMap((row) => (row.branchId ? [row.branchId] : [])),
    ),
    assets.accountRefs(
      database,
      rows.map((row) => row.liabilityAccountId),
    ),
  ]);
  return rows.map((row) => {
    const account = accounts.get(row.liabilityAccountId);
    if (!account) throw notFound("Loan");
    const own = schedule.filter((line) => line.loanId === row.id);
    const unpaid = own.filter((line) => line.paidAt === null);
    const next = unpaid[0];
    return {
      id: row.id,
      code: row.code,
      type: row.type,
      lender: row.lender,
      branch: row.branchId ? (branches.get(row.branchId) ?? null) : null,
      principalPaisa: row.principalPaisa,
      rateBp: row.rateBp,
      startOn: row.startOn,
      termMonths: row.termMonths,
      repaymentMethod: row.repaymentMethod === "equal_principal" ? "equal_principal" : "emi",
      emiPaisa:
        row.repaymentMethod === "equal_principal"
          ? null
          : loanEmi({
              principalPaisa: row.principalPaisa,
              rateBp: row.rateBp,
              termMonths: row.termMonths,
            }),
      liabilityAccount: { id: account.id, code: account.code, name: account.name },
      isActive: row.isActive,
      note: row.note,
      outstandingPaisa: addPaisa(paisa(0), ...unpaid.map((line) => paisa(line.principalPaisa))),
      nextDue: next ? instalmentDto(next) : null,
      schedule: own.map(instalmentDto),
      createdAt: row.createdAt.toISOString(),
    };
  });
}

function visible(context: AuthedContext, row: LoanRow): boolean {
  return row.branchId === null || isBranchVisible(context, row.branchId);
}

export async function get(context: AuthedContext, id: string): Promise<LoanDto> {
  const row = await repository.findLoan(db, id);
  if (!row || !visible(context, row)) throw notFound("Loan");
  const [dto] = await toDtos(db, [row]);
  if (!dto) throw notFound("Loan");
  return dto;
}

export async function list(
  context: AuthedContext,
  query: z.output<typeof loanListQuerySchema>,
): Promise<{ rows: LoanDto[]; total: number }> {
  const { page, pageSize, sort, ...filters } = query;
  const result = await repository.listLoans(
    db,
    { ...filters, scope: context.actor.branchIds },
    { page, pageSize, sort },
  );
  return { rows: await toDtos(db, result.rows), total: result.total };
}

/** Records a loan received into a cash account, with its schedule. Idempotent on `id`. */
export async function create(
  context: AuthedContext,
  body: z.output<typeof createLoanBodySchema>,
): Promise<{ loan: LoanDto; created: boolean }> {
  const existing = await repository.findLoan(db, body.id);
  if (existing) {
    if (!visible(context, existing)) throw idTaken();
    if (existing.code !== body.code || existing.principalPaisa !== body.principalPaisa) {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "A different loan already has this id");
    }
    return { loan: await get(context, existing.id), created: false };
  }
  if (body.branchId) assertBranchInScope(context, body.branchId);
  const today = businessDateOf(new Date());
  if (body.startOn > today) throw invalid("startOn", "Record a loan once the money has come in");
  if (await repository.isCodeTaken(db, body.code)) {
    throw invalid("code", "Another loan already uses this code");
  }
  await db.transaction(async (tx) => {
    let liabilityId: string;
    if (body.liabilityAccountId === null) {
      await ensureSystemAccounts(tx);
      const account = (await accountsByKey(tx, ["loans_payable"])).get("loans_payable");
      if (!account) throw notFound("Account");
      liabilityId = account.id;
    } else {
      const account = (await assets.accountRefs(tx, [body.liabilityAccountId])).get(
        body.liabilityAccountId,
      );
      if (!account || !account.isActive || account.type !== "liability" || account.systemKey) {
        throw invalid("liabilityAccountId", "Choose a liability account of the chart in use");
      }
      liabilityId = account.id;
    }
    // A business-wide loan comes into a business-wide account; a branch's into one it may use.
    const cash = await usableAccount(tx, body.cashAccountId, body.branchId ?? "", {
      allowTill: false,
    });
    const schedule = loanSchedule({ ...body, method: body.repaymentMethod });
    await repository.insertLoan(
      tx,
      {
        id: body.id,
        code: body.code,
        type: body.type,
        lender: body.lender,
        branchId: body.branchId,
        principalPaisa: body.principalPaisa,
        rateBp: body.rateBp,
        startOn: body.startOn,
        termMonths: body.termMonths,
        repaymentMethod: body.repaymentMethod,
        liabilityAccountId: liabilityId,
        note: body.note,
        createdBy: context.actor.id,
      },
      schedule.map((line) => ({ id: newId(), loanId: body.id, ...line })),
    );
    await posting.post(tx, context, {
      sourceType: "loan",
      sourceId: body.id,
      businessDate: body.startOn,
      branchId: body.branchId,
      memo: `Loan ${body.code} from ${body.lender}`,
      lines: [
        { account: { id: cash.ledgerAccountId }, debitPaisa: body.principalPaisa },
        { account: { id: liabilityId }, creditPaisa: body.principalPaisa },
      ],
    });
    await audit.record(tx, context, {
      action: "loan.created",
      entityType: "loan",
      entityId: body.id,
      branchId: body.branchId,
      after: { ...body, liabilityAccountId: liabilityId, instalments: schedule.length },
    });
  });
  return { loan: await get(context, body.id), created: true };
}

/** Pays the next instalment: principal off the liability, interest to expense, from cash. */
export async function repay(
  context: AuthedContext,
  id: string,
  body: z.output<typeof repayLoanBodySchema>,
): Promise<LoanDto> {
  const found = await repository.findLoan(db, id);
  if (!found || !visible(context, found)) throw notFound("Loan");
  const today = businessDateOf(new Date());
  const paidOn = body.paidOn ?? today;
  if (paidOn > today) throw invalid("paidOn", "A payment cannot be dated in the future");
  await db.transaction(async (tx) => {
    const loan = await repository.lockLoan(tx, id);
    if (!loan) throw notFound("Loan");
    const schedule = await repository.scheduleOf(tx, [id]);
    const next = schedule.find((line) => line.paidAt === null);
    if (!next || next.installmentNo !== body.installmentNo) {
      throw ruleError(
        BUSINESS_RULES.LOAN_INSTALMENT,
        next ? `Pay instalment ${next.installmentNo} first` : `Loan ${loan.code} is fully repaid`,
        { nextInstallmentNo: next?.installmentNo ?? null },
      );
    }
    if (paidOn < loan.startOn) throw invalid("paidOn", "Before the loan started");
    const cash = await usableAccount(tx, body.cashAccountId, loan.branchId ?? "", {
      allowTill: false,
    });
    // A business-wide loan is paid from a business-wide account (no branch's drawer is used).
    const branchId = loan.branchId ?? cash.branchId ?? context.branchId ?? "";
    const total = addPaisa(paisa(next.principalPaisa), paisa(next.interestPaisa));
    await payOut(tx, {
      account: cash,
      branchId,
      amountPaisa: total,
      actorId: context.actor.id,
      refType: "loan",
      refId: next.id,
      reason: `Loan ${loan.code} instalment ${next.installmentNo}`,
    });
    const journalEntryId = await posting.post(tx, context, {
      sourceType: "loan_repayment",
      sourceId: next.id,
      businessDate: paidOn,
      branchId: loan.branchId,
      memo: `Loan ${loan.code} instalment ${next.installmentNo}`,
      lines: [
        { account: { id: loan.liabilityAccountId }, debitPaisa: next.principalPaisa },
        { account: "loan_interest", debitPaisa: next.interestPaisa },
        { account: { id: cash.ledgerAccountId }, creditPaisa: total },
      ],
    });
    await repository.markPaid(tx, next.id, { paidAt: new Date(), journalEntryId });
    const last = schedule.at(-1);
    if (last && last.id === next.id) await repository.setActive(tx, id, false);
    await audit.record(tx, context, {
      action: "loan.repaid",
      entityType: "loan",
      entityId: id,
      branchId: loan.branchId,
      after: {
        installmentNo: next.installmentNo,
        principalPaisa: next.principalPaisa,
        interestPaisa: next.interestPaisa,
        paidOn,
        cashAccountId: cash.id,
      },
    });
  });
  return get(context, id);
}

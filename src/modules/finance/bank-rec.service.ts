/**
 * Bank statement import and reconciliation (FIN-03, D-140). A statement (CSV or XLSX) of a bank
 * cash account is imported once per period; its lines are matched to the journal lines on that
 * bank's ledger account — automatically by amount, date window and reference, or by hand — or
 * ignored, or booked (bank charges, interest) and matched. A statement whose lines are all
 * matched or ignored is reconciled and then fixed.
 */
import {
  BUSINESS_RULES,
  MAX_BANK_STATEMENT_ROWS,
  addPaisa,
  businessDateOf,
  paisa,
  parseStatementAmount,
  parseStatementDate,
  rankBankCandidates,
  subtractPaisa,
  type BankJournalLineDto,
  type BankReconciliationDto,
  type BankStatementDto,
  type BankStatementLineDto,
  type bankCandidatesQuerySchema,
  type bankStatementListQuerySchema,
  type postBankLineBodySchema,
} from "@supershop/shared";
import type { z } from "zod";
import { db, type DbOrTx, type Tx } from "../../db/client";
import { AppError, notFound, ruleError } from "../../lib/errors";
import { newId } from "../../lib/ids";
import type { AuthedContext } from "../../lib/request-context";
import { linesOf as entryLines } from "../accounting/posting.repository";
import * as posting from "../accounting/posting.service";
import * as audit from "../audit/audit.service";
import { detectFormat, readTable, type Table } from "../imports/tabular";
import { isBranchVisible } from "../inventory/scope";
import { userRefs } from "../purchasing/common";
import { accountRefs } from "./assets.repository";
import * as repository from "./bank-rec.repository";
import type { BankLineRow, BankStatementRow } from "./bank-rec.repository";

type CashAccountRow = NonNullable<Awaited<ReturnType<typeof repository.findCashAccount>>>;
type BookLine = Awaited<ReturnType<typeof repository.bookLines>>[number];

function invalid(path: string, message: string): AppError {
  return new AppError("VALIDATION_FAILED", "Check the highlighted fields", [{ path, message }]);
}

/** A bank account the caller may reconcile. */
async function bankAccount(context: AuthedContext, id: string): Promise<CashAccountRow> {
  const account = await repository.findCashAccount(db, id);
  if (!account || (account.branchId !== null && !isBranchVisible(context, account.branchId))) {
    throw notFound("Cash account");
  }
  if (account.type !== "bank") {
    throw invalid("cashAccountId", "Statements are imported for bank accounts");
  }
  return account;
}

async function loadStatement(context: AuthedContext, id: string) {
  const statement = await repository.findStatement(db, id);
  if (!statement) throw notFound("Bank statement");
  const account = await repository.findCashAccount(db, statement.cashAccountId);
  if (!account || (account.branchId !== null && !isBranchVisible(context, account.branchId))) {
    throw notFound("Bank statement");
  }
  return { statement, account };
}

// Reading the file ------------------------------------------------------------------------------

const COLUMNS = {
  date: ["date", "value date", "txn date", "transaction date", "posting date", "trans date"],
  description: ["description", "particulars", "narration", "details", "remarks", "transaction"],
  reference: [
    "reference",
    "ref",
    "ref no",
    "reference no",
    "cheque no",
    "chq no",
    "cheque",
    "instrument no",
  ],
  amount: ["amount"],
  debit: ["debit", "withdrawal", "withdrawals", "dr", "debit amount"],
  credit: ["credit", "deposit", "deposits", "cr", "credit amount"],
  balance: ["balance", "running balance", "closing balance", "available balance"],
} as const;

function columnsOf(table: Table) {
  const normal = table.header.map((cell) =>
    cell
      .toLowerCase()
      .replace(/[.:()]/g, "")
      .replace(/\s+/g, " ")
      .trim(),
  );
  const find = (names: readonly string[]) => {
    const index = normal.findIndex((cell) => names.includes(cell));
    return index < 0 ? null : index;
  };
  const columns = {
    date: find(COLUMNS.date),
    description: find(COLUMNS.description),
    reference: find(COLUMNS.reference),
    amount: find(COLUMNS.amount),
    debit: find(COLUMNS.debit),
    credit: find(COLUMNS.credit),
    balance: find(COLUMNS.balance),
  };
  if (columns.date === null) throw invalid("file", "The file needs a Date column");
  if (columns.description === null) throw invalid("file", "The file needs a Description column");
  if (columns.amount === null && columns.debit === null && columns.credit === null) {
    throw invalid("file", "The file needs an Amount column, or Debit and Credit columns");
  }
  return columns;
}

interface ParsedLine {
  readonly valueDate: string;
  readonly description: string;
  readonly reference: string | null;
  readonly amountPaisa: number;
  readonly balancePaisa: number | null;
}

/** The statement's lines in date order; every problem is reported with its row number. */
export function parseStatement(table: Table): ParsedLine[] {
  const columns = columnsOf(table);
  const errors: { path: string; message: string }[] = [];
  const lines: ParsedLine[] = [];
  const cell = (cells: readonly string[], index: number | null) =>
    index === null ? "" : (cells[index] ?? "").trim();
  for (const row of table.rows) {
    const fail = (message: string) => errors.push({ path: `rows.${row.rowNo}`, message });
    const valueDate = parseStatementDate(cell(row.cells, columns.date));
    if (!valueDate) {
      fail("The date is not a date");
      continue;
    }
    let amount: number | null;
    let balance: number | null;
    try {
      if (columns.amount !== null) {
        amount = parseStatementAmount(cell(row.cells, columns.amount));
      } else {
        const debit = parseStatementAmount(cell(row.cells, columns.debit));
        const credit = parseStatementAmount(cell(row.cells, columns.credit));
        amount =
          debit === null && credit === null
            ? null
            : subtractPaisa(paisa(Math.abs(credit ?? 0)), paisa(Math.abs(debit ?? 0)));
      }
      balance = parseStatementAmount(cell(row.cells, columns.balance));
    } catch {
      fail("An amount is not a number in taka with up to two decimals");
      continue;
    }
    if (amount === null || amount === 0) {
      fail("The line has no amount");
      continue;
    }
    const description = cell(row.cells, columns.description).slice(0, 300);
    if (description === "") {
      fail("The line has no description");
      continue;
    }
    lines.push({
      valueDate,
      description,
      reference: cell(row.cells, columns.reference).slice(0, 80) || null,
      amountPaisa: amount,
      balancePaisa: balance,
    });
    if (errors.length >= 20) break;
  }
  if (errors.length > 0) {
    throw new AppError("VALIDATION_FAILED", "Some rows of the statement could not be read", errors);
  }
  if (lines.length === 0) throw invalid("file", "The statement has no lines");
  // Some banks list the newest line first.
  const first = lines[0];
  const last = lines.at(-1);
  if (first && last && first.valueDate > last.valueDate) lines.reverse();
  return lines;
}

/** Opening and closing balances: from the running balance, or as given; they must add up. */
function balancesOf(
  lines: readonly ParsedLine[],
  given: { openingPaisa?: number | undefined; closingPaisa?: number | undefined },
): { openingPaisa: number; closingPaisa: number } {
  const total = addPaisa(paisa(0), ...lines.map((line) => paisa(line.amountPaisa)));
  const withBalance = lines.every((line) => line.balancePaisa !== null);
  let opening: number;
  if (withBalance) {
    const first = lines[0];
    if (!first || first.balancePaisa === null) throw invalid("file", "The statement has no lines");
    opening = subtractPaisa(paisa(first.balancePaisa), paisa(first.amountPaisa));
    let running = opening;
    for (const [index, line] of lines.entries()) {
      running = addPaisa(paisa(running), paisa(line.amountPaisa));
      if (running !== line.balancePaisa) {
        throw ruleError(
          BUSINESS_RULES.BANK_STATEMENT_UNBALANCED,
          `Line ${index + 1}: the balance does not follow from the line before`,
          { line: index + 1, expectedPaisa: running, balancePaisa: line.balancePaisa },
        );
      }
    }
    if (given.openingPaisa !== undefined && given.openingPaisa !== opening) {
      throw ruleError(BUSINESS_RULES.BANK_STATEMENT_UNBALANCED, "The opening balance differs", {
        fromFilePaisa: opening,
        givenPaisa: given.openingPaisa,
      });
    }
  } else {
    if (given.openingPaisa === undefined || given.closingPaisa === undefined) {
      throw invalid(
        "openingPaisa",
        "Without a balance column, enter the opening and closing balance",
      );
    }
    opening = given.openingPaisa;
  }
  const closing = addPaisa(paisa(opening), total);
  if (given.closingPaisa !== undefined && given.closingPaisa !== closing) {
    throw ruleError(
      BUSINESS_RULES.BANK_STATEMENT_UNBALANCED,
      "Opening balance plus the lines does not come to the closing balance",
      { openingPaisa: opening, linesPaisa: total, closingPaisa: given.closingPaisa },
    );
  }
  return { openingPaisa: opening, closingPaisa: closing };
}

// DTOs ------------------------------------------------------------------------------------------

function bookDto(line: BookLine): BankJournalLineDto {
  return {
    journalLineId: line.journalLineId,
    journalEntryId: line.journalEntryId,
    businessDate: line.businessDate,
    sourceType: line.sourceType,
    memo: line.memo,
    amountPaisa: line.amountPaisa,
  };
}

async function lineDtos(
  database: DbOrTx,
  account: CashAccountRow,
  rows: readonly BankLineRow[],
): Promise<BankStatementLineDto[]> {
  const ids = rows.flatMap((row) =>
    row.status === "matched" && row.matchedRefId ? [row.matchedRefId] : [],
  );
  const book =
    ids.length === 0
      ? []
      : await repository.bookLines(database, {
          ledgerAccountId: account.ledgerAccountId,
          ids,
          unmatchedOnly: false,
        });
  const byId = new Map(book.map((line) => [line.journalLineId, line]));
  return rows.map((row) => {
    const match = row.matchedRefId ? byId.get(row.matchedRefId) : undefined;
    return {
      id: row.id,
      lineNo: row.lineNo,
      valueDate: row.valueDate,
      description: row.description,
      reference: row.reference,
      amountPaisa: row.amountPaisa,
      balancePaisa: row.balancePaisa,
      status: row.status,
      match: match ? bookDto(match) : null,
      matchedAt: row.matchedAt?.toISOString() ?? null,
    };
  });
}

async function statementDtos(
  database: DbOrTx,
  rows: readonly BankStatementRow[],
  withLines: boolean,
): Promise<BankStatementDto[]> {
  const [counts, user] = await Promise.all([
    repository.counts(
      database,
      rows.map((row) => row.id),
    ),
    userRefs(
      database,
      rows.flatMap((row) => [row.importedBy, row.reconciledBy]),
    ),
  ]);
  const result: BankStatementDto[] = [];
  for (const row of rows) {
    const account = await repository.findCashAccount(database, row.cashAccountId);
    const importedBy = user(row.importedBy);
    if (!account || !importedBy) throw notFound("Bank statement");
    result.push({
      id: row.id,
      cashAccount: { id: account.id, name: account.name, branchId: account.branchId },
      periodFrom: row.periodFrom,
      periodTo: row.periodTo,
      openingPaisa: row.openingPaisa,
      closingPaisa: row.closingPaisa,
      counts: counts.get(row.id) ?? { unmatched: 0, matched: 0, ignored: 0 },
      importedAt: row.importedAt.toISOString(),
      importedBy,
      reconciledAt: row.reconciledAt?.toISOString() ?? null,
      reconciledBy: user(row.reconciledBy),
      ...(withLines
        ? { lines: await lineDtos(database, account, await repository.linesOf(database, row.id)) }
        : {}),
    });
  }
  return result;
}

export async function get(context: AuthedContext, id: string): Promise<BankStatementDto> {
  const { statement } = await loadStatement(context, id);
  const [dto] = await statementDtos(db, [statement], true);
  if (!dto) throw notFound("Bank statement");
  return dto;
}

export async function list(
  context: AuthedContext,
  query: z.output<typeof bankStatementListQuerySchema>,
): Promise<{ rows: BankStatementDto[]; total: number }> {
  const accountIds = await repository.bankAccountsVisible(db, context.actor.branchIds);
  const { page, pageSize, sort, cashAccountId, reconciled } = query;
  const result = await repository.listStatements(
    db,
    { accountIds, cashAccountId, reconciled },
    { page, pageSize, sort },
  );
  return { rows: await statementDtos(db, result.rows, false), total: result.total };
}

// Import ----------------------------------------------------------------------------------------

export async function importStatement(
  context: AuthedContext,
  input: {
    cashAccountId: string;
    openingPaisa?: number | undefined;
    closingPaisa?: number | undefined;
    bytes: Buffer;
  },
): Promise<BankStatementDto> {
  const account = await bankAccount(context, input.cashAccountId);
  const table = await readTable(input.bytes, detectFormat(input.bytes), MAX_BANK_STATEMENT_ROWS);
  const lines = parseStatement(table);
  const balances = balancesOf(lines, input);
  const periodFrom = lines[0]?.valueDate ?? "";
  const periodTo = lines.at(-1)?.valueDate ?? "";
  if (periodTo > businessDateOf(new Date())) {
    throw invalid("file", "The statement has lines dated in the future");
  }
  const id = newId();
  await db.transaction(async (tx) => {
    // One import at a time per account.
    await repository.findCashAccount(tx, account.id);
    const clash = await repository.overlapping(tx, account.id, periodFrom, periodTo);
    if (clash) {
      throw ruleError(
        BUSINESS_RULES.BANK_STATEMENT_OVERLAP,
        `${account.name} already has a statement covering some of ${periodFrom} to ${periodTo}`,
        { statementId: clash.id },
      );
    }
    await repository.insertStatement(
      tx,
      {
        id,
        cashAccountId: account.id,
        periodFrom,
        periodTo,
        ...balances,
        importedBy: context.actor.id,
      },
      lines.map((line, index) => ({
        id: newId(),
        statementId: id,
        lineNo: index + 1,
        ...line,
      })),
    );
    await audit.record(tx, context, {
      action: "bank_statement.imported",
      entityType: "bank_statement",
      entityId: id,
      branchId: account.branchId,
      after: { cashAccountId: account.id, periodFrom, periodTo, lines: lines.length, ...balances },
    });
  });
  return get(context, id);
}

// Matching --------------------------------------------------------------------------------------

async function openStatement(tx: Tx, id: string): Promise<BankStatementRow> {
  const statement = await repository.lockStatement(tx, id);
  if (!statement) throw notFound("Bank statement");
  if (statement.reconciledAt) {
    throw ruleError(BUSINESS_RULES.BANK_STATEMENT_LOCKED, "This statement is reconciled");
  }
  return statement;
}

/** FIN-03 matching rule over every unmatched line, in order; each book line is used once. */
export async function autoMatch(
  context: AuthedContext,
  id: string,
  windowDays: number,
): Promise<{ matched: number; statement: BankStatementDto }> {
  const { account } = await loadStatement(context, id);
  let matched = 0;
  await db.transaction(async (tx) => {
    const statement = await openStatement(tx, id);
    const lines = (await repository.linesOf(tx, id)).filter((line) => line.status === "unmatched");
    const book = await repository.bookLines(tx, {
      ledgerAccountId: account.ledgerAccountId,
      from: shift(statement.periodFrom, -windowDays),
      to: shift(statement.periodTo, windowDays),
      unmatchedOnly: true,
    });
    const used = new Set<string>();
    const now = new Date();
    for (const line of lines) {
      const [best] = rankBankCandidates(
        line,
        book.filter((candidate) => !used.has(candidate.journalLineId)),
        windowDays,
      );
      if (!best) continue;
      used.add(best.journalLineId);
      await repository.setLine(tx, line.id, {
        status: "matched",
        matchedRefType: repository.MATCH_REF_TYPE,
        matchedRefId: best.journalLineId,
        matchedAt: now,
        matchedBy: context.actor.id,
      });
      matched += 1;
    }
    if (matched > 0) {
      await audit.record(tx, context, {
        action: "bank_statement.matched",
        entityType: "bank_statement",
        entityId: id,
        branchId: account.branchId,
        after: { matched, windowDays },
      });
    }
  });
  return { matched, statement: await get(context, id) };
}

function shift(day: string, days: number): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
}

/** Book lines a statement line could be matched to. */
export async function candidates(
  context: AuthedContext,
  id: string,
  lineId: string,
  query: z.output<typeof bankCandidatesQuerySchema>,
): Promise<BankJournalLineDto[]> {
  const { account } = await loadStatement(context, id);
  const line = (await repository.linesOf(db, id)).find((row) => row.id === lineId);
  if (!line) throw notFound("Statement line");
  const book = await repository.bookLines(db, {
    ledgerAccountId: account.ledgerAccountId,
    from: shift(line.valueDate, -query.windowDays),
    to: shift(line.valueDate, query.windowDays),
    unmatchedOnly: true,
  });
  const list = query.anyAmount === "true" ? book : rankBankCandidates(line, book, query.windowDays);
  return list.map(bookDto);
}

async function changeLine(
  context: AuthedContext,
  id: string,
  lineId: string,
  change: (tx: Tx, line: BankLineRow, account: CashAccountRow) => Promise<Record<string, unknown>>,
): Promise<BankStatementDto> {
  const { account } = await loadStatement(context, id);
  await db.transaction(async (tx) => {
    await openStatement(tx, id);
    const line = await repository.lockLine(tx, id, lineId);
    if (!line) throw notFound("Statement line");
    const after = await change(tx, line, account);
    await audit.record(tx, context, {
      action: "bank_statement.line_changed",
      entityType: "bank_statement",
      entityId: id,
      branchId: account.branchId,
      before: { lineNo: line.lineNo, status: line.status, matchedRefId: line.matchedRefId },
      after: { lineNo: line.lineNo, ...after },
    });
  });
  return get(context, id);
}

/** Matches a line by hand to a book line of the same amount on this bank account. */
export function match(context: AuthedContext, id: string, lineId: string, journalLineId: string) {
  return changeLine(context, id, lineId, async (tx, line, account) => {
    if (line.status !== "unmatched") {
      throw ruleError(BUSINESS_RULES.BANK_MATCH_INVALID, "Unmatch the line first");
    }
    const [book] = await repository.bookLines(tx, {
      ledgerAccountId: account.ledgerAccountId,
      ids: [journalLineId],
      unmatchedOnly: false,
    });
    if (!book) {
      throw ruleError(BUSINESS_RULES.BANK_MATCH_INVALID, "That entry is not on this bank account");
    }
    if (book.amountPaisa !== line.amountPaisa) {
      throw ruleError(BUSINESS_RULES.BANK_MATCH_INVALID, "The amounts differ", {
        linePaisa: line.amountPaisa,
        bookPaisa: book.amountPaisa,
      });
    }
    if (await repository.isMatched(tx, journalLineId)) {
      throw ruleError(BUSINESS_RULES.BANK_MATCH_INVALID, "That entry is matched to another line");
    }
    await repository.setLine(tx, line.id, {
      status: "matched",
      matchedRefType: repository.MATCH_REF_TYPE,
      matchedRefId: journalLineId,
      matchedAt: new Date(),
      matchedBy: context.actor.id,
    });
    return { status: "matched", matchedRefId: journalLineId };
  });
}

export function unmatch(context: AuthedContext, id: string, lineId: string) {
  return changeLine(context, id, lineId, async (tx, line) => {
    if (line.status === "unmatched") return { status: "unmatched" };
    await repository.setLine(tx, line.id, {
      status: "unmatched",
      matchedRefType: null,
      matchedRefId: null,
      matchedAt: null,
      matchedBy: null,
    });
    return { status: "unmatched" };
  });
}

export function ignore(context: AuthedContext, id: string, lineId: string, reason: string) {
  return changeLine(context, id, lineId, async (tx, line) => {
    if (line.status !== "unmatched") {
      throw ruleError(BUSINESS_RULES.BANK_MATCH_INVALID, "Unmatch the line first");
    }
    await repository.setLine(tx, line.id, {
      status: "ignored",
      matchedRefType: null,
      matchedRefId: null,
      matchedAt: new Date(),
      matchedBy: context.actor.id,
    });
    return { status: "ignored", reason };
  });
}

/** Books a line the books lack (charges, interest, a direct credit) and matches it. */
export function postLine(
  context: AuthedContext,
  id: string,
  lineId: string,
  body: z.output<typeof postBankLineBodySchema>,
) {
  return changeLine(context, id, lineId, async (tx, line, account) => {
    if (line.status !== "unmatched") {
      throw ruleError(BUSINESS_RULES.BANK_MATCH_INVALID, "Unmatch the line first");
    }
    const other = (await accountRefs(tx, [body.accountId])).get(body.accountId);
    if (!other || !other.isActive || (other.type !== "income" && other.type !== "expense")) {
      throw invalid("accountId", "Choose an income or expense account in use");
    }
    const amount = Math.abs(line.amountPaisa);
    const into = line.amountPaisa > 0;
    const entryId = await posting.post(tx, context, {
      sourceType: "bank_statement_line",
      sourceId: line.id,
      businessDate: line.valueDate,
      branchId: account.branchId,
      memo: `${account.name}: ${body.memo}`,
      lines: [
        {
          account: { id: account.ledgerAccountId },
          ...(into ? { debitPaisa: amount } : { creditPaisa: amount }),
        },
        { account: { id: other.id }, ...(into ? { creditPaisa: amount } : { debitPaisa: amount }) },
      ],
    });
    const bankSide = (await entryLines(tx, entryId)).find(
      (row) => row.accountId === account.ledgerAccountId,
    );
    if (!bankSide) throw new Error("posted entry has no bank line");
    await repository.setLine(tx, line.id, {
      status: "matched",
      matchedRefType: repository.MATCH_REF_TYPE,
      matchedRefId: bankSide.id,
      matchedAt: new Date(),
      matchedBy: context.actor.id,
    });
    return { status: "matched", journalEntryId: entryId, accountId: other.id };
  });
}

/** Fixes a statement whose lines are all matched or ignored. */
export async function reconcile(context: AuthedContext, id: string): Promise<BankStatementDto> {
  const { account } = await loadStatement(context, id);
  await db.transaction(async (tx) => {
    await openStatement(tx, id);
    const open = (await repository.linesOf(tx, id)).filter((line) => line.status === "unmatched");
    if (open.length > 0) {
      throw ruleError(
        BUSINESS_RULES.BANK_NOT_RECONCILED,
        `${open.length} line(s) are neither matched nor ignored`,
        { unmatched: open.length },
      );
    }
    await repository.markReconciled(tx, id, context.actor.id);
    await audit.record(tx, context, {
      action: "bank_statement.reconciled",
      entityType: "bank_statement",
      entityId: id,
      branchId: account.branchId,
    });
  });
  return get(context, id);
}

/** Journal entries that set a cash account's opening balance: part of the start, not items. */
const OPENING_SOURCE = "cash_account_opening";

/** FIN-03: book against bank at the statement's last day. */
export async function reconciliation(
  context: AuthedContext,
  id: string,
): Promise<BankReconciliationDto> {
  const { statement, account } = await loadStatement(context, id);
  const first = await repository.listStatements(
    db,
    { accountIds: [account.id], reconciled: "all" },
    { page: 1, pageSize: 1, sort: { direction: "asc" } },
  );
  const firstStatement = first.rows[0] ?? statement;
  const since = firstStatement.periodFrom;
  const [bookBalance, beforeStart, inPeriod, lines] = await Promise.all([
    repository.bookBalance(db, account.ledgerAccountId, statement.periodTo),
    repository.bookBalance(db, account.ledgerAccountId, shift(since, -1)),
    repository.bookLines(db, {
      ledgerAccountId: account.ledgerAccountId,
      from: since,
      to: statement.periodTo,
      unmatchedOnly: true,
    }),
    repository.linesOf(db, id),
  ]);
  const openings = inPeriod.filter((line) => line.sourceType === OPENING_SOURCE);
  const outstanding = inPeriod.filter((line) => line.sourceType !== OPENING_SOURCE);
  const sum = (amounts: readonly number[]) =>
    addPaisa(paisa(0), ...amounts.map((amount) => paisa(amount)));
  const startDifferencePaisa = subtractPaisa(
    addPaisa(paisa(beforeStart), sum(openings.map((line) => line.amountPaisa))),
    paisa(firstStatement.openingPaisa),
  );
  const unmatched = lines.filter((line) => line.status === "unmatched");
  const outstandingPaisa = sum(outstanding.map((line) => line.amountPaisa));
  const unmatchedPaisa = sum(unmatched.map((line) => line.amountPaisa));
  // Opening entries are in the book balance and in the start, so they cancel out here.
  const explained = addPaisa(subtractPaisa(paisa(bookBalance), outstandingPaisa), unmatchedPaisa);
  return {
    statementId: id,
    periodTo: statement.periodTo,
    statementClosingPaisa: statement.closingPaisa,
    bookBalancePaisa: bookBalance,
    outstanding: outstanding.map(bookDto),
    outstandingPaisa,
    unmatchedLines: await lineDtos(db, account, unmatched),
    unmatchedPaisa,
    startDifferencePaisa,
    differencePaisa: subtractPaisa(
      subtractPaisa(explained, paisa(statement.closingPaisa)),
      startDifferencePaisa,
    ),
  };
}

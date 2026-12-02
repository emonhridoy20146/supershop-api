/**
 * Year-end closing (FIN-10, D-142). A fiscal year that has ended is first put into `closing`:
 * the period lock moves to its last day, so ordinary documents can no longer touch it, while
 * holders of `year_end.close` post audit adjustments into it. Closing then posts the closing
 * entry — every income and expense balance of the year, per branch, into retained earnings —
 * and locks the year for good. Balance-sheet accounts carry forward as the opening balances.
 */
import {
  BUSINESS_RULES,
  addPaisa,
  businessDateOf,
  fiscalYearOf,
  paisa,
  subtractPaisa,
  type FiscalYearDto,
} from "@supershop/shared";
import { and, eq, inArray, sql } from "drizzle-orm";
import { db, type DbOrTx } from "../../db/client";
import { accounts, fiscalYears, journalEntries, journalLines } from "../../db/schema";
import { forbidden, notFound, ruleError } from "../../lib/errors";
import { newId } from "../../lib/ids";
import type { AuthedContext } from "../../lib/request-context";
import { lockBusiness, updatePeriod } from "../accounting/accounts.repository";
import * as posting from "../accounting/posting.service";
import * as audit from "../audit/audit.service";
import { fiscalYearStartMonth } from "../org/number-series.repository";
import { userRefs } from "../purchasing/common";

const CLOSING_SOURCE = "fiscal_year_close";

function everyBranch(context: AuthedContext): void {
  if (context.actor.branchIds !== "all") {
    throw forbidden("Closing a year needs access to every branch");
  }
}

async function yearOf(startYear: number) {
  const startMonth = await fiscalYearStartMonth(db);
  return fiscalYearOf(`${startYear}-${String(startMonth).padStart(2, "0")}-01`, startMonth);
}

/** Income and expense balances of a period per account and branch (closing entries left out). */
async function profitLines(database: DbOrTx, from: string, to: string) {
  const rows = await database
    .select({
      accountId: accounts.id,
      type: accounts.type,
      branchId: journalLines.branchId,
      debit: sql<string>`sum(${journalLines.debitPaisa})::text`,
      credit: sql<string>`sum(${journalLines.creditPaisa})::text`,
    })
    .from(journalLines)
    .innerJoin(accounts, eq(accounts.id, journalLines.accountId))
    .innerJoin(journalEntries, eq(journalEntries.id, journalLines.journalEntryId))
    .where(
      and(
        inArray(accounts.type, ["income", "expense"]),
        sql`${journalLines.businessDate} between ${from} and ${to}`,
        sql`${journalEntries.sourceType} <> ${CLOSING_SOURCE}`,
      ),
    )
    .groupBy(accounts.id, accounts.type, journalLines.branchId);
  return rows.map((row) => ({
    ...row,
    net: subtractPaisa(paisa(Number(row.credit)), paisa(Number(row.debit))),
  }));
}

async function toDto(startYear: number): Promise<FiscalYearDto> {
  const year = await yearOf(startYear);
  const [row] = await db.select().from(fiscalYears).where(eq(fiscalYears.startOn, year.startsOn));
  const lines = await profitLines(db, year.startsOn, year.endsOn);
  const user = await userRefs(db, [row?.closedBy ?? null]);
  return {
    startYear,
    label: year.label,
    startsOn: year.startsOn,
    endsOn: year.endsOn,
    status: row?.status ?? "open",
    profitPaisa: addPaisa(paisa(0), ...lines.map((line) => line.net)),
    closingEntryId: row?.closingEntryId ?? null,
    closedAt: row?.closedAt?.toISOString() ?? null,
    closedBy: user(row?.closedBy ?? null),
  };
}

/** The fiscal years from the first journal entry to the current one, newest first. */
export async function list(context: AuthedContext): Promise<FiscalYearDto[]> {
  everyBranch(context);
  const startMonth = await fiscalYearStartMonth(db);
  const [first] = await db
    .select({ day: sql<string | null>`min(${journalEntries.businessDate})::text` })
    .from(journalEntries);
  const today = businessDateOf(new Date());
  const from = fiscalYearOf(first?.day ?? today, startMonth).startYear;
  const to = fiscalYearOf(today, startMonth).startYear;
  const years: FiscalYearDto[] = [];
  for (let year = to; year >= from; year -= 1) years.push(await toDto(year));
  return years;
}

export async function get(context: AuthedContext, startYear: number): Promise<FiscalYearDto> {
  everyBranch(context);
  return toDto(startYear);
}

/** Puts an ended year into `closing`: the period lock moves to its last day. */
export async function startClosing(
  context: AuthedContext,
  startYear: number,
  reason: string | undefined,
): Promise<FiscalYearDto> {
  everyBranch(context);
  const year = await yearOf(startYear);
  const today = businessDateOf(new Date());
  if (year.endsOn >= today) {
    throw ruleError(BUSINESS_RULES.FISCAL_YEAR_STATE, `${year.label} has not ended yet`, {
      endsOn: year.endsOn,
    });
  }
  await db.transaction(async (tx) => {
    const company = await lockBusiness(tx);
    if (!company) throw notFound("Business");
    const [existing] = await tx
      .select()
      .from(fiscalYears)
      .where(eq(fiscalYears.startOn, year.startsOn))
      .for("update");
    if (existing && existing.status !== "open") {
      throw ruleError(BUSINESS_RULES.FISCAL_YEAR_STATE, `${year.label} is ${existing.status}`, {
        status: existing.status,
      });
    }
    const [openBefore] = await tx
      .select({ id: fiscalYears.id })
      .from(fiscalYears)
      .where(
        and(eq(fiscalYears.status, "closing"), sql`${fiscalYears.startOn} <> ${year.startsOn}`),
      )
      .limit(1);
    if (openBefore) {
      throw ruleError(BUSINESS_RULES.FISCAL_YEAR_STATE, "Finish closing the other year first");
    }
    if (existing) {
      await tx
        .update(fiscalYears)
        .set({ status: "closing" })
        .where(eq(fiscalYears.id, existing.id));
    } else {
      await tx.insert(fiscalYears).values({
        id: newId(),
        startOn: year.startsOn,
        endOn: year.endsOn,
        status: "closing",
      });
    }
    const lock = company.periodLockDate;
    if (lock === null || lock < year.endsOn) {
      await updatePeriod(tx, company.id, { periodLockDate: year.endsOn });
    }
    await audit.record(tx, context, {
      action: "fiscal_year.closing_started",
      entityType: "fiscal_year",
      entityId: null,
      branchId: null,
      before: { periodLockDate: lock },
      after: {
        startYear,
        periodLockDate: lock !== null && lock > year.endsOn ? lock : year.endsOn,
      },
      reason: reason ?? null,
    });
  });
  return toDto(startYear);
}

/**
 * Posts the closing entry dated the year's last day — per branch, every income and expense
 * account to nil against retained earnings — and closes the year for good.
 */
export async function close(
  context: AuthedContext,
  startYear: number,
  reason: string | undefined,
): Promise<FiscalYearDto> {
  everyBranch(context);
  const year = await yearOf(startYear);
  await db.transaction(async (tx) => {
    const [row] = await tx
      .select()
      .from(fiscalYears)
      .where(eq(fiscalYears.startOn, year.startsOn))
      .for("update");
    if (!row || row.status !== "closing") {
      throw ruleError(
        BUSINESS_RULES.FISCAL_YEAR_STATE,
        `Start closing ${year.label} first, then post any audit adjustments`,
        { status: row?.status ?? "open" },
      );
    }
    const lines = (await profitLines(tx, year.startsOn, year.endsOn)).filter(
      (line) => line.net !== 0,
    );
    const byBranch = new Map<string | null, number>();
    const entryLines: posting.PostingLine[] = [];
    for (const line of lines) {
      // Income carries a credit balance (net > 0): debit it away; expenses the reverse.
      entryLines.push(
        line.net > 0
          ? { account: { id: line.accountId }, debitPaisa: line.net, branchId: line.branchId }
          : { account: { id: line.accountId }, creditPaisa: -line.net, branchId: line.branchId },
      );
      byBranch.set(line.branchId, addPaisa(paisa(byBranch.get(line.branchId) ?? 0), line.net));
    }
    for (const [branchId, profit] of byBranch) {
      if (profit === 0) continue;
      entryLines.push(
        profit > 0
          ? { account: "retained_earnings", creditPaisa: profit, branchId }
          : { account: "retained_earnings", debitPaisa: -profit, branchId },
      );
    }
    let closingEntryId: string | null = null;
    if (entryLines.length > 0) {
      closingEntryId = await posting.post(tx, context, {
        sourceType: CLOSING_SOURCE,
        sourceId: row.id,
        businessDate: year.endsOn,
        branchId: null,
        memo: `Closing of ${year.label}`,
        lines: entryLines,
        auditAdjustment: true,
      });
    }
    await tx
      .update(fiscalYears)
      .set({
        status: "closed",
        closingEntryId,
        closedAt: new Date(),
        closedBy: context.actor.id,
      })
      .where(eq(fiscalYears.id, row.id));
    await audit.record(tx, context, {
      action: "fiscal_year.closed",
      entityType: "fiscal_year",
      entityId: row.id,
      branchId: null,
      after: {
        startYear,
        closingEntryId,
        profitPaisa: addPaisa(paisa(0), ...lines.map((line) => line.net)),
      },
      reason: reason ?? null,
    });
  });
  return toDto(startYear);
}

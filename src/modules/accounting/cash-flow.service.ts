/**
 * FIN-07 cash-flow statement (direct method, from the journal) and cash forecast (task 7.14
 * part 2c, D-180). Cash = the till, safe, bank, MFS, card and gateway accounts and any ledger
 * account a cash account books to.
 */
import {
  addBusinessDays,
  addMonths,
  businessDateOf,
  CASH_FLOW_ACTIVITIES,
  CASH_FLOW_CLASS,
  CASH_FORECAST_INFLOWS,
  periodBounds,
  type CashFlowActivity,
  type CashFlowLineDto,
  type cashFlowStatementQuerySchema,
  type CashFlowStatementDto,
  type CashForecastBucketDto,
  type CashForecastDto,
  type cashForecastQuerySchema,
  type CashForecastSource,
  type SystemAccountKey,
} from "@supershop/shared";
import type { z } from "zod";
import { db } from "../../db/client";
import type { AuthedContext } from "../../lib/request-context";
import { assertBranchInScope } from "../inventory/scope";
import { listBranchScope } from "../purchasing/common";
import { num, type SqlRow } from "../reports/report-kit";
import * as repo from "./cash-flow.repository";

type CashClass = CashFlowActivity | "cash";

const WEEK_DAYS = 7;
const MONTH_DIGITS = 2;
/** `YYYY-MM`. */
const MONTH_KEY_LENGTH = 7;
/** Months touched by the longest forecast window (180 days), with room to spare. */
const FORECAST_MONTH_SPAN = 8;

function branchesOf(context: AuthedContext, branchId: string | undefined) {
  if (branchId) assertBranchInScope(context, branchId);
  return listBranchScope(context, branchId);
}

interface AccountInfo {
  readonly id: string;
  readonly code: string;
  readonly name: string;
  readonly cls: CashClass;
}

/** Each account's class: its own system key, else its nearest system parent, else its type. */
async function accountClasses(): Promise<Map<string, AccountInfo>> {
  const rows = await repo.accountsForCashFlow(db);
  const byId = new Map(rows.map((row) => [String(row.id), row]));
  const systemClass = (row: SqlRow, seen: ReadonlySet<string>): CashClass | null => {
    if (row.system_key !== null) return CASH_FLOW_CLASS[String(row.system_key) as SystemAccountKey];
    const parent = row.parent_id === null ? undefined : byId.get(String(row.parent_id));
    if (!parent || seen.has(String(parent.id))) return null;
    return systemClass(parent, new Set([...seen, String(parent.id)]));
  };
  return new Map(
    rows.map((row) => {
      const inherited = systemClass(row, new Set([String(row.id)]));
      const byType: CashClass = row.type === "equity" ? "financing" : "operating";
      const cls: CashClass = row.books_cash === true ? "cash" : (inherited ?? byType);
      return [
        String(row.id),
        { id: String(row.id), code: String(row.code), name: String(row.name), cls },
      ];
    }),
  );
}

const cashIdsOf = (accounts: ReadonlyMap<string, AccountInfo>): string[] =>
  [...accounts.values()].filter((account) => account.cls === "cash").map((account) => account.id);

export async function statement(
  context: AuthedContext,
  query: z.output<typeof cashFlowStatementQuerySchema>,
): Promise<CashFlowStatementDto> {
  const branchIds = branchesOf(context, query.branchId);
  const accounts = await accountClasses();
  const cashIds = cashIdsOf(accounts);
  const [openingPaisa, closingPaisa, counterparts] = await Promise.all([
    repo.cashBalance(db, { cashIds, through: addBusinessDays(query.from, -1), branchIds }),
    repo.cashBalance(db, { cashIds, through: query.to, branchIds }),
    repo.cashCounterparts(db, { cashIds, from: query.from, to: query.to, branchIds }),
  ]);
  const lines = counterparts.flatMap((row) => {
    const account = accounts.get(String(row.account_id));
    if (!account || account.cls === "cash") return [];
    const inflow = num(row.inflow);
    const outflow = num(row.outflow);
    const line: CashFlowLineDto & { activity: CashFlowActivity } = {
      activity: account.cls,
      account: { id: account.id, code: account.code, name: account.name },
      inflowPaisa: inflow,
      outflowPaisa: outflow,
      netPaisa: inflow - outflow,
    };
    return [line];
  });
  const sections = CASH_FLOW_ACTIVITIES.map((activity) => {
    const own = lines
      .filter((line) => line.activity === activity)
      .sort((a, b) => a.account.code.localeCompare(b.account.code))
      .map(({ activity: _activity, ...line }) => line);
    return { activity, lines: own, netPaisa: own.reduce((sum, line) => sum + line.netPaisa, 0) };
  });
  const netChangePaisa = sections.reduce((sum, section) => sum + section.netPaisa, 0);
  return {
    from: query.from,
    to: query.to,
    openingPaisa,
    sections,
    netChangePaisa,
    closingPaisa,
    reconciled: openingPaisa + netChangePaisa === closingPaisa,
  };
}

// Forecast ---------------------------------------------------------------------------------------

interface CashEvent {
  readonly day: string;
  readonly source: CashForecastSource;
  /** Positive in, negative out. */
  readonly amount: number;
}

/** A day of the month in a `YYYY-MM`, clamped to the month's length. */
function dayInMonth(month: string, day: number): string {
  const { days } = periodBounds(month);
  return `${month}-${String(Math.min(day, days)).padStart(MONTH_DIGITS, "0")}`;
}

/** A monthly amount on a day of each month between two days (the window is at most 180 days). */
function monthly(
  from: string,
  until: string,
  dayOfMonth: number,
  amount: number,
  source: CashForecastSource,
): CashEvent[] {
  const firstMonth = `${from.slice(0, MONTH_KEY_LENGTH)}-01`;
  return Array.from({ length: FORECAST_MONTH_SPAN }, (_, index) =>
    dayInMonth(addMonths(firstMonth, index).slice(0, MONTH_KEY_LENGTH), dayOfMonth),
  )
    .filter((day) => day >= from && day <= until)
    .map((day) => ({ day, source, amount: -amount }));
}

function bucketsOf(
  events: readonly CashEvent[],
  input: { readonly from: string; readonly days: number; readonly size: number; readonly opening: number },
): CashForecastBucketDto[] {
  const count = Math.ceil(input.days / input.size);
  return Array.from({ length: count }, (_, index) => {
    const start = addBusinessDays(input.from, index * input.size);
    const end = addBusinessDays(input.from, Math.min((index + 1) * input.size, input.days) - 1);
    return { start, end };
  }).reduce<CashForecastBucketDto[]>((built, span) => {
    const own = events.filter((event) => event.day >= span.start && event.day <= span.end);
    const totals = (inflow: boolean) =>
      own
        .filter((event) => CASH_FORECAST_INFLOWS.includes(event.source) === inflow)
        .reduce<Partial<Record<CashForecastSource, number>>>(
          (sum, event) => ({
            ...sum,
            [event.source]: (sum[event.source] ?? 0) + Math.abs(event.amount),
          }),
          {},
        );
    const net = own.reduce((sum, event) => sum + event.amount, 0);
    const opening = built.at(-1)?.closingPaisa ?? input.opening;
    return [
      ...built,
      {
        from: span.start,
        to: span.end,
        inflows: totals(true),
        outflows: totals(false),
        netPaisa: net,
        closingPaisa: opening + net,
      },
    ];
  }, []);
}

export async function forecast(
  context: AuthedContext,
  query: z.output<typeof cashForecastQuerySchema>,
): Promise<CashForecastDto> {
  const branchIds = branchesOf(context, query.branchId);
  const today = businessDateOf(new Date());
  const until = addBusinessDays(today, query.days - 1);
  const accounts = await accountClasses();
  const [opening, receivables, cheques, payables, loans, recurring, payroll] = await Promise.all([
    repo.cashBalance(db, { cashIds: cashIdsOf(accounts), through: today, branchIds }),
    repo.receivablesDue(db, { until, branchIds }),
    repo.chequesDue(db, { until, branchIds }),
    repo.payablesDue(db, { until, branchIds }),
    repo.loansDue(db, { until, branchIds }),
    repo.recurringExpenses(db, branchIds),
    repo.lastPayroll(db, branchIds),
  ]);
  // Anything already due (or with no date) is counted today.
  const onOrToday = (day: unknown) => (day === null || String(day) < today ? today : String(day));
  const dated = (rows: readonly SqlRow[], source: CashForecastSource, sign: number): CashEvent[] =>
    rows.map((row) => ({ day: onOrToday(row.day), source, amount: sign * num(row.amount) }));
  const overdue = (rows: readonly SqlRow[]) =>
    rows
      .filter((row) => row.day === null || String(row.day) < today)
      .reduce((sum, row) => sum + num(row.amount), 0);
  const events: CashEvent[] = [
    ...dated(receivables, "receivables", 1),
    ...dated(
      cheques.filter((row) => row.direction === "received"),
      "cheques_in",
      1,
    ),
    ...dated(
      cheques.filter((row) => row.direction === "issued"),
      "cheques_out",
      -1,
    ),
    ...dated(payables, "payables", -1),
    ...dated(loans, "loans", -1),
    ...recurring.flatMap((row) =>
      monthly(today, until, num(row.day_of_month), num(row.amount), "recurring_expenses"),
    ),
    ...payroll.flatMap((row) =>
      monthly(today, until, Number(String(row.pay_by_on).slice(-MONTH_DIGITS)), num(row.amount), "payroll"),
    ),
  ];
  const buckets = bucketsOf(events, {
    from: today,
    days: query.days,
    size: query.bucket === "day" ? 1 : WEEK_DAYS,
    opening,
  });
  const lowest = buckets.reduce(
    (low, bucket) =>
      bucket.closingPaisa < low.balancePaisa ? { date: bucket.to, balancePaisa: bucket.closingPaisa } : low,
    { date: today, balancePaisa: opening },
  );
  return {
    asOf: today,
    days: query.days,
    openingPaisa: opening,
    buckets,
    closingPaisa: buckets.at(-1)?.closingPaisa ?? opening,
    lowest,
    overdueReceivablesPaisa: overdue(receivables),
    overduePayablesPaisa: overdue(payables),
  };
}

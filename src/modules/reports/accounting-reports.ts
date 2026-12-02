/** ACC-06 accounting reports from the journal: P&L, balance sheet, trial balance, books, ledger. */
import { addPaisa, paisa, subtractPaisa, type ReportRowDto } from "@supershop/shared";
import { sql, type SQL } from "drizzle-orm";
import { AppError } from "../../lib/errors";
import {
  between,
  column,
  inBranches,
  num,
  rowsOf,
  type ColumnSpec,
  type ReportRunner,
} from "./report-kit";

/** Income counts credit − debit; expenses debit − credit. */
export const profitAndLoss: ReportRunner = async (database, scope) => {
  const groupBy = scope.groupBy ?? "none";
  const bucket: SQL =
    groupBy === "branch"
      ? sql`coalesce(b.code, 'Company')`
      : groupBy === "month"
        ? sql`to_char(l.business_date, 'YYYY-MM')`
        : groupBy === "cost_centre"
          ? sql`coalesce(cc.code, 'No cost centre')`
          : sql`'total'`;
  const rows = await rowsOf(
    database,
    sql`
    select a.id, a.code, a.name, a.type::text as type, ${bucket} as bucket,
      sum(l.debit_paisa)::text as debit, sum(l.credit_paisa)::text as credit
    from journal_lines l
    join accounts a on a.id = l.account_id
    left join branches b on b.id = l.branch_id
    left join cost_centres cc on cc.id = l.cost_centre_id
    join journal_entries e on e.id = l.journal_entry_id
    where a.type in ('income', 'expense') and ${between(sql`l.business_date`, scope)}
      and e.source_type <> 'fiscal_year_close'
      and ${inBranches(sql`l.branch_id`, scope.branchIds)}
    group by a.id, a.code, a.name, a.type, bucket
    order by a.type desc, a.code`,
  );
  const buckets = [...new Set(rows.map((row) => String(row.bucket)))].sort();
  const accounts = new Map<
    string,
    { code: string; name: string; type: string; amounts: Map<string, number> }
  >();
  for (const row of rows) {
    const entry = accounts.get(String(row.id)) ?? {
      code: String(row.code),
      name: String(row.name),
      type: String(row.type),
      amounts: new Map<string, number>(),
    };
    const debit = paisa(num(row.debit));
    const credit = paisa(num(row.credit));
    entry.amounts.set(
      String(row.bucket),
      entry.type === "income" ? subtractPaisa(credit, debit) : subtractPaisa(debit, credit),
    );
    accounts.set(String(row.id), entry);
  }
  const bucketKey = (name: string) => `b_${name.replace(/[^A-Za-z0-9]/g, "_")}`;
  const amountColumns: ColumnSpec[] =
    groupBy === "none"
      ? [column("amount", "Amount", "money")]
      : [
          ...buckets.map((name) => column(bucketKey(name), name, "money")),
          column("amount", "Total", "money"),
        ];
  const lines: ReportRowDto[] = [];
  const section = (type: "income" | "expense") => {
    const members = [...accounts.entries()].filter(([, entry]) => entry.type === type);
    const sums = new Map<string, number>();
    for (const [id, entry] of members) {
      const cells: Record<string, string | number | null> = {
        code: entry.code,
        account: entry.name,
        section: type === "income" ? "Income" : "Expenses",
      };
      let total = paisa(0);
      for (const name of buckets) {
        const value = entry.amounts.get(name) ?? 0;
        if (groupBy !== "none") cells[bucketKey(name)] = value;
        sums.set(name, addPaisa(paisa(sums.get(name) ?? 0), paisa(value)));
        total = addPaisa(total, paisa(value));
      }
      cells.amount = total;
      lines.push({ cells, link: { type: "account", id } });
    }
    return sums;
  };
  const income = section("income");
  const expense = section("expense");
  const totalOf = (sums: Map<string, number>) =>
    addPaisa(...[...sums.values()].map((value) => paisa(value)));
  const totals: Record<string, string | number | null> = {
    account: "Net profit",
    amount: subtractPaisa(totalOf(income), totalOf(expense)),
    income: totalOf(income),
    expenses: totalOf(expense),
  };
  if (groupBy !== "none") {
    for (const name of buckets) {
      totals[bucketKey(name)] = subtractPaisa(
        paisa(income.get(name) ?? 0),
        paisa(expense.get(name) ?? 0),
      );
    }
  }
  return {
    columns: [
      column("section", "Section", "text"),
      column("code", "Code", "text"),
      column("account", "Account", "text"),
      ...amountColumns,
    ],
    rows: lines,
    totals,
    noColumnTotals: true,
    filters: { groupBy },
  };
};

/** Balances as of a date; the profit not yet closed into retained earnings sits in equity. */
export const balanceSheet: ReportRunner = async (database, scope) => {
  const rows = await rowsOf(
    database,
    sql`
    select a.id, a.code, a.name, a.type::text as type,
      sum(l.debit_paisa)::text as debit, sum(l.credit_paisa)::text as credit
    from journal_lines l join accounts a on a.id = l.account_id
    where l.business_date <= ${scope.asOf}::date and ${inBranches(sql`l.branch_id`, scope.branchIds)}
    group by a.id, a.code, a.name, a.type
    order by a.code`,
  );
  const balance = (row: Record<string, unknown>) =>
    row.type === "asset" || row.type === "expense"
      ? subtractPaisa(paisa(num(row.debit)), paisa(num(row.credit)))
      : subtractPaisa(paisa(num(row.credit)), paisa(num(row.debit)));
  const of = (type: string) => rows.filter((row) => row.type === type);
  const sum = (list: Record<string, unknown>[]) => addPaisa(...list.map((row) => balance(row)));
  const profit = subtractPaisa(sum(of("income")), sum(of("expense")));
  const lines: ReportRowDto[] = [];
  for (const [type, label] of [
    ["asset", "Assets"],
    ["liability", "Liabilities"],
    ["equity", "Equity"],
  ] as const) {
    for (const row of of(type)) {
      const amount = balance(row);
      if (amount === 0) continue;
      lines.push({
        cells: { section: label, code: String(row.code), account: String(row.name), amount },
        link: { type: "account", id: String(row.id) },
      });
    }
    if (type === "equity" && profit !== 0) {
      lines.push({
        cells: { section: label, code: null, account: "Profit not yet closed", amount: profit },
      });
    }
  }
  const assets = sum(of("asset"));
  const liabilities = sum(of("liability"));
  const equity = addPaisa(sum(of("equity")), profit);
  return {
    columns: [
      column("section", "Section", "text"),
      column("code", "Code", "text"),
      column("account", "Account", "text"),
      column("amount", "Balance", "money"),
    ],
    rows: lines,
    totals: {
      assets,
      liabilities,
      equity,
      liabilitiesAndEquity: addPaisa(liabilities, equity),
      difference: subtractPaisa(assets, addPaisa(liabilities, equity)),
    },
    noColumnTotals: true,
    filters: { asOf: scope.asOf },
  };
};

export const trialBalance: ReportRunner = async (database, scope) => {
  const rows = await rowsOf(
    database,
    sql`
    select a.id, a.code, a.name, a.type::text as type,
      sum(l.debit_paisa)::text as debit, sum(l.credit_paisa)::text as credit
    from journal_lines l join accounts a on a.id = l.account_id
    where ${between(sql`l.business_date`, scope)} and ${inBranches(sql`l.branch_id`, scope.branchIds)}
    group by a.id, a.code, a.name, a.type order by a.code`,
  );
  return {
    columns: [
      column("code", "Code", "text"),
      column("account", "Account", "text"),
      column("type", "Type", "text"),
      column("debit", "Debit", "money", true),
      column("credit", "Credit", "money", true),
      column("balance", "Balance (Dr − Cr)", "money", true),
    ],
    rows: rows.map((row) => ({
      cells: {
        code: String(row.code),
        account: String(row.name),
        type: String(row.type),
        debit: num(row.debit),
        credit: num(row.credit),
        balance: subtractPaisa(paisa(num(row.debit)), paisa(num(row.credit))),
      },
      link: { type: "account", id: String(row.id) },
    })),
  };
};

interface LedgerTarget {
  readonly accountIds: readonly string[];
  /** Lines of a branch's own till or safe are those at its branch. */
  readonly branchOf: ReadonlyMap<string, string | null>;
}

async function ledgerRows(
  database: Parameters<ReportRunner>[0],
  scope: Parameters<ReportRunner>[1],
  target: LedgerTarget,
  title: string,
) {
  const columns = [
    column("date", "Date", "date"),
    column("number", "Entry", "text"),
    column("account", "Account", "text"),
    column("memo", "Details", "text"),
    column("debit", title === "ledger" ? "Debit" : "In", "money"),
    column("credit", title === "ledger" ? "Credit" : "Out", "money"),
    column("balance", "Balance", "money"),
  ];
  if (target.accountIds.length === 0) {
    return {
      columns,
      rows: [],
      totals: { debit: 0, credit: 0, balance: 0, opening: 0 },
      noColumnTotals: true,
    };
  }
  const pairs = sql.join(
    target.accountIds.map((id) => {
      const branch = target.branchOf.get(id) ?? null;
      return branch
        ? sql`(l.account_id = ${id}::uuid and l.branch_id = ${branch}::uuid)`
        : sql`(l.account_id = ${id}::uuid)`;
    }),
    sql` or `,
  );
  const where = sql`(${pairs}) and ${inBranches(sql`l.branch_id`, scope.branchIds)}`;
  const [opening] = await rowsOf(
    database,
    sql`
    select coalesce(sum(l.debit_paisa - l.credit_paisa), 0)::text as balance
    from journal_lines l where ${where} and l.business_date < ${scope.from}::date`,
  );
  const lines = await rowsOf(
    database,
    sql`
    select e.id as entry_id, e.number, l.business_date::text as date, e.source_type, coalesce(l.memo, e.memo) as memo,
      a.code as account, l.debit_paisa::text as debit, l.credit_paisa::text as credit
    from journal_lines l
    join journal_entries e on e.id = l.journal_entry_id
    join accounts a on a.id = l.account_id
    where ${where} and ${between(sql`l.business_date`, scope)}
    order by l.business_date, e.posted_at, e.number, l.line_no`,
  );
  let running = paisa(num(opening?.balance));
  const openingBalance = running;
  const rows: ReportRowDto[] = [
    {
      cells: {
        date: scope.from,
        number: null,
        account: null,
        memo: "Opening balance",
        debit: null,
        credit: null,
        balance: running,
      },
    },
  ];
  let debits = paisa(0);
  let credits = paisa(0);
  for (const line of lines) {
    const debit = paisa(num(line.debit));
    const credit = paisa(num(line.credit));
    running = subtractPaisa(addPaisa(running, debit), credit);
    debits = addPaisa(debits, debit);
    credits = addPaisa(credits, credit);
    rows.push({
      cells: {
        date: String(line.date),
        number: String(line.number),
        account: String(line.account),
        memo: line.memo === null ? String(line.source_type) : String(line.memo),
        debit,
        credit,
        balance: running,
      },
      link: { type: "journal_entry", id: String(line.entry_id) },
    });
  }
  return {
    columns,
    rows,
    totals: { debit: debits, credit: credits, balance: running, opening: openingBalance },
    noColumnTotals: true,
  };
}

/**
 * The ledger accounts a book reads: one cash account's (at its branch when it is a branch's
 * till or safe), or every account of the book — the system accounts and their sub-accounts.
 */
async function cashTargets(
  database: Parameters<ReportRunner>[0],
  scope: Parameters<ReportRunner>[1],
  systemKeys: readonly string[],
): Promise<LedgerTarget> {
  if (scope.cashAccountId) {
    const [row] = await rowsOf(
      database,
      sql`
      select ca.ledger_account_id, ca.branch_id from cash_accounts ca
      where ca.id = ${scope.cashAccountId}::uuid
        and (ca.branch_id is null or ${inBranches(sql`ca.branch_id`, scope.branchIds)})`,
    );
    if (!row) throw new AppError("NOT_FOUND", "Cash account not found");
    const ledger = String(row.ledger_account_id);
    return {
      accountIds: [ledger],
      branchOf: new Map([[ledger, row.branch_id === null ? null : String(row.branch_id)]]),
    };
  }
  const rows = await rowsOf(
    database,
    sql`
    select a.id from accounts a
    where a.system_key in (${sql.join(
      systemKeys.map((key) => sql`${key}`),
      sql`, `,
    )})
      or a.parent_id in (select id from accounts where system_key in (${sql.join(
        systemKeys.map((key) => sql`${key}`),
        sql`, `,
      )}))`,
  );
  return { accountIds: rows.map((row) => String(row.id)), branchOf: new Map() };
}

export const cashBook: ReportRunner = async (database, scope) =>
  ledgerRows(
    database,
    scope,
    await cashTargets(database, scope, ["cash_tills", "cash_safe"]),
    "cash",
  );

export const bankBook: ReportRunner = async (database, scope) =>
  ledgerRows(database, scope, await cashTargets(database, scope, ["bank", "mfs_clearing"]), "bank");
export const generalLedger: ReportRunner = async (database, scope) => {
  if (!scope.accountId) {
    throw new AppError("VALIDATION_FAILED", "Check the highlighted fields", [
      { path: "accountId", message: "Choose an account" },
    ]);
  }
  return ledgerRows(
    database,
    scope,
    { accountIds: [scope.accountId], branchOf: new Map() },
    "ledger",
  );
};

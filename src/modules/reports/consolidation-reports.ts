/**
 * FIN-06 consolidation (D-141): every branch's statements side by side and the business as one.
 * Since D-119 each entry balances inside each branch through the inter-branch current account
 * (1990), which nets to nil across branches; the consolidated balance sheet eliminates it.
 */
import { addPaisa, paisa, subtractPaisa, type ReportRowDto } from "@supershop/shared";
import { sql } from "drizzle-orm";
import { profitAndLoss } from "./accounting-reports";
import { column, num, rowsOf, type ColumnSpec, type ReportRunner } from "./report-kit";

const HEAD_OFFICE = "Head office";
const bucketKey = (name: string) => `b_${name.replace(/[^A-Za-z0-9]/g, "_")}`;

/** The P&L by branch, the total column being the consolidated figure. */
export const consolidatedProfitAndLoss: ReportRunner = async (database, scope) => {
  const result = await profitAndLoss(database, { ...scope, groupBy: "branch" });
  return {
    ...result,
    columns: result.columns.map((spec) =>
      spec.key === "amount" ? { ...spec, label: "Consolidated" } : spec,
    ),
    filters: { from: scope.from, to: scope.to },
  };
};

interface Balance {
  readonly id: string;
  readonly code: string;
  readonly name: string;
  readonly type: string;
  readonly systemKey: string | null;
  readonly byBranch: Map<string, number>;
}

async function balancesByBranch(
  database: Parameters<ReportRunner>[0],
  asOf: string,
): Promise<{ accounts: Balance[]; branches: string[] }> {
  const rows = await rowsOf(
    database,
    sql`
    select a.id, a.code, a.name, a.type::text as type, a.system_key,
      coalesce(b.code, ${HEAD_OFFICE}) as branch,
      sum(l.debit_paisa)::text as debit, sum(l.credit_paisa)::text as credit
    from journal_lines l
    join accounts a on a.id = l.account_id
    left join branches b on b.id = l.branch_id
    where l.business_date <= ${asOf}::date
    group by a.id, a.code, a.name, a.type, a.system_key, branch
    order by a.code`,
  );
  const accounts = new Map<string, Balance>();
  const branches = new Set<string>();
  for (const row of rows) {
    const id = String(row.id);
    const entry = accounts.get(id) ?? {
      id,
      code: String(row.code),
      name: String(row.name),
      type: String(row.type),
      systemKey: row.system_key === null ? null : String(row.system_key),
      byBranch: new Map<string, number>(),
    };
    const debit = paisa(num(row.debit));
    const credit = paisa(num(row.credit));
    const natural =
      entry.type === "asset" || entry.type === "expense"
        ? subtractPaisa(debit, credit)
        : subtractPaisa(credit, debit);
    const branch = String(row.branch);
    branches.add(branch);
    entry.byBranch.set(branch, addPaisa(paisa(entry.byBranch.get(branch) ?? 0), natural));
    accounts.set(id, entry);
  }
  const sorted = [...branches].sort((a, b) =>
    a === HEAD_OFFICE ? 1 : b === HEAD_OFFICE ? -1 : a.localeCompare(b),
  );
  return { accounts: [...accounts.values()], branches: sorted };
}

/**
 * Each branch's balance sheet as of a day, an eliminations column that takes the inter-branch
 * balances out, and the consolidated column. Profit not yet closed is shown in equity per branch.
 */
export const consolidatedBalanceSheet: ReportRunner = async (database, scope) => {
  const { accounts, branches } = await balancesByBranch(database, scope.asOf);
  const sum = (values: Iterable<number>) =>
    addPaisa(paisa(0), ...[...values].map((value) => paisa(value)));
  const lines: ReportRowDto[] = [];
  const totals = new Map<string, number>();
  const add = (key: string, value: number) =>
    totals.set(key, addPaisa(paisa(totals.get(key) ?? 0), paisa(value)));
  for (const [type, label] of [
    ["asset", "Assets"],
    ["liability", "Liabilities"],
    ["equity", "Equity"],
  ] as const) {
    for (const account of accounts.filter((entry) => entry.type === type)) {
      const all = sum(account.byBranch.values());
      const elimination = account.systemKey === "inter_branch" ? -all : 0;
      if (all === 0 && [...account.byBranch.values()].every((value) => value === 0)) continue;
      const cells: Record<string, string | number | null> = {
        section: label,
        code: account.code,
        account: account.name,
      };
      for (const branch of branches) cells[bucketKey(branch)] = account.byBranch.get(branch) ?? 0;
      cells.eliminations = elimination;
      cells.consolidated = addPaisa(paisa(all), paisa(elimination));
      lines.push({ cells, link: { type: "account", id: account.id } });
      add(`${type}:consolidated`, Number(cells.consolidated));
    }
    if (type === "equity") {
      const cells: Record<string, string | number | null> = {
        section: label,
        code: null,
        account: "Profit not yet closed",
      };
      let all = paisa(0);
      for (const branch of branches) {
        const profit = subtractPaisa(
          sum(
            accounts
              .filter((entry) => entry.type === "income")
              .map((entry) => entry.byBranch.get(branch) ?? 0),
          ),
          sum(
            accounts
              .filter((entry) => entry.type === "expense")
              .map((entry) => entry.byBranch.get(branch) ?? 0),
          ),
        );
        cells[bucketKey(branch)] = profit;
        all = addPaisa(all, profit);
      }
      cells.eliminations = 0;
      cells.consolidated = all;
      if (all !== 0) {
        lines.push({ cells });
        add("equity:consolidated", all);
      }
    }
  }
  const columns: ColumnSpec[] = [
    column("section", "Section", "text"),
    column("code", "Code", "text"),
    column("account", "Account", "text"),
    ...branches.map((branch) => column(bucketKey(branch), branch, "money")),
    column("eliminations", "Eliminations", "money"),
    column("consolidated", "Consolidated", "money"),
  ];
  const assets = totals.get("asset:consolidated") ?? 0;
  const liabilities = totals.get("liability:consolidated") ?? 0;
  const equity = totals.get("equity:consolidated") ?? 0;
  return {
    columns,
    rows: lines,
    totals: {
      assets,
      liabilities,
      equity,
      liabilitiesAndEquity: addPaisa(paisa(liabilities), paisa(equity)),
      difference: subtractPaisa(paisa(assets), addPaisa(paisa(liabilities), paisa(equity))),
    },
    noColumnTotals: true,
    filters: { asOf: scope.asOf },
  };
};

/** What each branch is owed by (positive) or owes to (negative) the others; nets to nil. */
export const interBranchBalances: ReportRunner = async (database, scope) => {
  const rows = await rowsOf(
    database,
    sql`
    select coalesce(b.code, ${HEAD_OFFICE}) as branch, b.name as branch_name,
      sum(l.debit_paisa)::text as debit, sum(l.credit_paisa)::text as credit
    from journal_lines l
    join accounts a on a.id = l.account_id and a.system_key = 'inter_branch'
    left join branches b on b.id = l.branch_id
    where l.business_date <= ${scope.asOf}::date
    group by branch, b.name
    order by branch`,
  );
  const lines: ReportRowDto[] = rows.map((row) => ({
    cells: {
      branch: String(row.branch),
      name: row.branch_name === null ? HEAD_OFFICE : String(row.branch_name),
      balance: subtractPaisa(paisa(num(row.debit)), paisa(num(row.credit))),
    },
  }));
  const net = addPaisa(paisa(0), ...lines.map((line) => paisa(Number(line.cells.balance))));
  return {
    columns: [
      column("branch", "Branch", "text"),
      column("name", "Name", "text"),
      column("balance", "Owed to it (owes when negative)", "money"),
    ],
    rows: lines,
    totals: { balance: net },
    noColumnTotals: true,
    filters: { asOf: scope.asOf },
  };
};

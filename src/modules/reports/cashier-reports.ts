/** RPT-06 cashier reports: shifts, cash over/short, voids, returns, discounts, drawer opens. */
import { addPaisa, paisa, subtractPaisa, type ReportRowDto } from "@supershop/shared";
import { sql } from "drizzle-orm";
import { between, column, inBranches, num, rowsOf, type ReportRunner } from "./report-kit";

function cashierFilter(columnSql: ReturnType<typeof sql>, cashierId: string | null) {
  return cashierId ? sql`and ${columnSql} = ${cashierId}::uuid` : sql``;
}

export const shiftSummary: ReportRunner = async (database, scope) => {
  const rows = await rowsOf(
    database,
    sql`
    select sh.id, sh.number, sh.business_date::text as date, u.name as cashier, t.code as terminal,
      sh.opened_at, sh.closed_at, sh.opening_float_paisa::text as float,
      coalesce(sa.bills, 0)::int as bills, coalesce(sa.total, 0)::text as sales,
      coalesce(rt.refunds, 0)::text as refunds,
      sh.expected_cash_paisa::text as expected, sh.counted_cash_paisa::text as counted,
      sh.variance_paisa::text as variance
    from shifts sh
    join users u on u.id = sh.cashier_id
    join terminals t on t.id = sh.terminal_id
    left join lateral (select count(*) as bills, sum(s.total_paisa) as total from sales s
      where s.shift_id = sh.id and s.status = 'completed') sa on true
    left join lateral (select sum(r.refund_paisa) as refunds from sale_returns r where r.shift_id = sh.id) rt on true
    where sh.status = 'closed' and ${between(sql`sh.business_date`, scope)}
      and ${inBranches(sql`sh.branch_id`, scope.branchIds)} ${cashierFilter(sql`sh.cashier_id`, scope.cashierId)}
    order by sh.closed_at`,
  );
  return {
    columns: [
      column("number", "Shift", "text"),
      column("date", "Date", "date"),
      column("cashier", "Cashier", "text"),
      column("terminal", "Counter", "text"),
      column("bills", "Bills", "int", true),
      column("sales", "Sales", "money", true),
      column("refunds", "Refunds", "money", true),
      column("float", "Opening float", "money", true),
      column("expected", "Expected cash", "money", true),
      column("counted", "Counted cash", "money", true),
      column("variance", "Over / short", "money", true),
    ],
    rows: rows.map((row) => ({
      cells: {
        number: String(row.number),
        date: String(row.date),
        cashier: String(row.cashier),
        terminal: String(row.terminal),
        bills: num(row.bills),
        sales: num(row.sales),
        refunds: num(row.refunds),
        float: num(row.float),
        expected: num(row.expected),
        counted: num(row.counted),
        variance: num(row.variance),
      },
      link: { type: "shift", id: String(row.id) },
    })),
  };
};

export const cashVariance: ReportRunner = async (database, scope) => {
  const rows = await rowsOf(
    database,
    sql`
    select u.id, u.name as cashier, count(*)::int as shifts,
      count(*) filter (where sh.variance_paisa > 0)::int as over_count,
      count(*) filter (where sh.variance_paisa < 0)::int as short_count,
      coalesce(sum(sh.variance_paisa) filter (where sh.variance_paisa > 0), 0)::text as over,
      coalesce(-sum(sh.variance_paisa) filter (where sh.variance_paisa < 0), 0)::text as short
    from shifts sh join users u on u.id = sh.cashier_id
    where sh.status = 'closed' and ${between(sql`sh.business_date`, scope)}
      and ${inBranches(sql`sh.branch_id`, scope.branchIds)} ${cashierFilter(sql`sh.cashier_id`, scope.cashierId)}
    group by u.id, u.name order by u.name`,
  );
  return {
    columns: [
      column("cashier", "Cashier", "text"),
      column("shifts", "Shifts", "int", true),
      column("overCount", "Shifts over", "int", true),
      column("shortCount", "Shifts short", "int", true),
      column("over", "Over", "money", true),
      column("short", "Short", "money", true),
      column("net", "Net", "money", true),
    ],
    rows: rows.map((row) => ({
      cells: {
        cashier: String(row.cashier),
        shifts: num(row.shifts),
        overCount: num(row.over_count),
        shortCount: num(row.short_count),
        over: num(row.over),
        short: num(row.short),
        net: subtractPaisa(paisa(num(row.over)), paisa(num(row.short))),
      },
      link: { type: "user", id: String(row.id) },
    })),
  };
};

export const voids: ReportRunner = async (database, scope) => {
  const rows = await rowsOf(
    database,
    sql`
    select s.id, s.invoice_no, s.business_date::text as date, s.voided_at, b.code as branch,
      u.name as cashier, vb.name as voided_by, s.total_paisa::text as total, s.void_reason
    from sales s
    join branches b on b.id = s.branch_id
    join users u on u.id = s.cashier_id
    left join users vb on vb.id = s.voided_by
    where s.status = 'voided' and ${between(sql`s.business_date`, scope)}
      and ${inBranches(sql`s.branch_id`, scope.branchIds)} ${cashierFilter(sql`s.cashier_id`, scope.cashierId)}
    order by s.voided_at`,
  );
  return {
    columns: [
      column("date", "Date", "date"),
      column("invoice", "Invoice", "text"),
      column("branch", "Branch", "text"),
      column("cashier", "Cashier", "text"),
      column("voidedBy", "Voided by", "text"),
      column("total", "Bill total", "money", true),
      column("reason", "Reason", "text"),
    ],
    rows: rows.map((row) => ({
      cells: {
        date: String(row.date),
        invoice: String(row.invoice_no),
        branch: String(row.branch),
        cashier: String(row.cashier),
        voidedBy: row.voided_by === null ? null : String(row.voided_by),
        total: num(row.total),
        reason: row.void_reason === null ? null : String(row.void_reason),
      },
      link: { type: "sale", id: String(row.id) },
    })),
  };
};

export const saleReturns: ReportRunner = async (database, scope) => {
  const rows = await rowsOf(
    database,
    sql`
    select r.id, r.number, r.business_date::text as date, s.invoice_no, b.code as branch,
      u.name as handled_by, r.amount_paisa::text as amount, r.refund_paisa::text as refund,
      r.credit_reduced_paisa::text as credit, r.reason
    from sale_returns r
    join sales s on s.id = r.original_sale_id and s.sold_at = r.original_sold_at
    join branches b on b.id = r.branch_id
    left join users u on u.id = r.created_by
    where ${between(sql`r.business_date`, scope)} and ${inBranches(sql`r.branch_id`, scope.branchIds)}
      ${cashierFilter(sql`r.created_by`, scope.cashierId)}
    order by r.returned_at`,
  );
  return {
    columns: [
      column("date", "Date", "date"),
      column("number", "Return", "text"),
      column("invoice", "Original invoice", "text"),
      column("branch", "Branch", "text"),
      column("handledBy", "Handled by", "text"),
      column("amount", "Value", "money", true),
      column("refund", "Refunded", "money", true),
      column("credit", "Credit reduced", "money", true),
      column("reason", "Reason", "text"),
    ],
    rows: rows.map((row) => ({
      cells: {
        date: String(row.date),
        number: String(row.number),
        invoice: String(row.invoice_no),
        branch: String(row.branch),
        handledBy: row.handled_by === null ? null : String(row.handled_by),
        amount: num(row.amount),
        refund: num(row.refund),
        credit: num(row.credit),
        reason: String(row.reason),
      },
      link: { type: "sale_return", id: String(row.id) },
    })),
  };
};

export const cashierDiscounts: ReportRunner = async (database, scope) => {
  const rows = await rowsOf(
    database,
    sql`
    select u.id, u.name as cashier, count(distinct s.id)::int as bills,
      coalesce(sum(s.line_discount_paisa), 0)::text as line_discount,
      coalesce(sum(s.bill_discount_paisa), 0)::text as bill_discount,
      coalesce(sum(s.net_paisa), 0)::text as net,
      (select count(*) from overrides o where o.requested_by = u.id and o.type in ('discount', 'price')
        and o.used_at is not null and (o.used_at at time zone 'Asia/Dhaka')::date between ${scope.from}::date and ${scope.to}::date
        and ${inBranches(sql`o.branch_id`, scope.branchIds)})::int as approvals
    from sales s join users u on u.id = s.cashier_id
    where s.status = 'completed' and ${between(sql`s.business_date`, scope)}
      and ${inBranches(sql`s.branch_id`, scope.branchIds)} ${cashierFilter(sql`s.cashier_id`, scope.cashierId)}
    group by u.id, u.name order by u.name`,
  );
  return {
    columns: [
      column("cashier", "Cashier", "text"),
      column("bills", "Bills", "int", true),
      column("lineDiscount", "Line discounts", "money", true),
      column("billDiscount", "Bill discounts", "money", true),
      column("total", "All discounts", "money", true),
      column("approvals", "Manager approvals", "int", true),
    ],
    rows: rows.map((row) => ({
      cells: {
        cashier: String(row.cashier),
        bills: num(row.bills),
        lineDiscount: num(row.line_discount),
        billDiscount: num(row.bill_discount),
        total: addPaisa(paisa(num(row.line_discount)), paisa(num(row.bill_discount))),
        approvals: num(row.approvals),
      },
      link: { type: "user", id: String(row.id) },
    })),
  };
};

export const posActivity: ReportRunner = async (database, scope) => {
  const rows = await rowsOf(
    database,
    sql`
    select u.id, u.name as cashier,
      count(*) filter (where e.type = 'drawer_opened')::int as drawer_opens,
      count(*) filter (where e.type = 'bill_cancelled')::int as cancelled,
      coalesce(sum(e.amount_paisa) filter (where e.type = 'bill_cancelled'), 0)::text as cancelled_value,
      count(*) filter (where e.type = 'line_removed')::int as removed,
      coalesce(sum(e.amount_paisa) filter (where e.type = 'line_removed'), 0)::text as removed_value,
      count(*) filter (where e.approval_id is not null)::int as approved
    from pos_events e join users u on u.id = e.cashier_id
    where ${between(sql`e.business_date`, scope)} and ${inBranches(sql`e.branch_id`, scope.branchIds)}
      ${cashierFilter(sql`e.cashier_id`, scope.cashierId)}
    group by u.id, u.name order by u.name`,
  );
  const result: ReportRowDto[] = rows.map((row) => ({
    cells: {
      cashier: String(row.cashier),
      drawerOpens: num(row.drawer_opens),
      cancelled: num(row.cancelled),
      cancelledValue: num(row.cancelled_value),
      removed: num(row.removed),
      removedValue: num(row.removed_value),
      approved: num(row.approved),
    },
    link: { type: "user", id: String(row.id) },
  }));
  return {
    columns: [
      column("cashier", "Cashier", "text"),
      column("drawerOpens", "No-sale drawer opens", "int", true),
      column("cancelled", "Bills cancelled", "int", true),
      column("cancelledValue", "Cancelled value", "money", true),
      column("removed", "Lines removed", "int", true),
      column("removedValue", "Removed value", "money", true),
      column("approved", "With a manager's approval", "int", true),
    ],
    rows: result,
  };
};

/**
 * The report centre (RPT-07): one request shape, one response shape. A report runs for the
 * branches the caller may see (one, when a branch is chosen), with its filters' defaults filled
 * in; the server works out the totals over every row and returns at most REPORT_MAX_ROWS rows.
 */
import {
  addBusinessDays,
  businessDateOf,
  businessDaysBetween,
  REPORT_GROUP_PERMISSIONS,
  REPORT_MAX_ROWS,
  REPORTS,
  reportDefinition,
  type ReportCatalogItemDto,
  type ReportDefinition,
  type ReportDto,
  type ReportKey,
  type ReportQuery,
} from "@supershop/shared";
import { reportDb } from "../../db/replica";
import { AppError, forbidden, notFound } from "../../lib/errors";
import type { AuthedContext } from "../../lib/request-context";
import { assertBranchInScope } from "../inventory/scope";
import { listBranchScope } from "../purchasing/common";
import * as accounting from "./accounting-reports";
import * as cashier from "./cashier-reports";
import * as consolidation from "./consolidation-reports";
import * as purchase from "./purchase-reports";
import { columnTotals, type ReportRunner, type ReportScope } from "./report-kit";
import * as salesReports from "./sales-reports";
import * as stock from "./stock-reports";

const RUNNERS: Readonly<Record<ReportKey, ReportRunner>> = {
  sales_summary: salesReports.salesSummary,
  sales_by_item: salesReports.salesByItem,
  sales_by_payment: salesReports.salesByPayment,
  gross_margin: salesReports.grossMargin,
  discounts: salesReports.discounts,
  stock_on_hand: stock.stockOnHand,
  stock_valuation: stock.stockValuation,
  stock_movement: stock.stockMovement,
  stock_expiry: stock.stockExpiry,
  dead_stock: stock.deadStock,
  shrinkage: stock.shrinkage,
  stock_cover: stock.stockCover,
  purchases: purchase.purchases,
  cost_history: purchase.costHistory,
  shift_summary: cashier.shiftSummary,
  cash_variance: cashier.cashVariance,
  voids: cashier.voids,
  sale_returns: cashier.saleReturns,
  cashier_discounts: cashier.cashierDiscounts,
  pos_activity: cashier.posActivity,
  profit_and_loss: accounting.profitAndLoss,
  balance_sheet: accounting.balanceSheet,
  trial_balance: accounting.trialBalance,
  cash_book: accounting.cashBook,
  bank_book: accounting.bankBook,
  general_ledger: accounting.generalLedger,
  consolidated_profit_and_loss: consolidation.consolidatedProfitAndLoss,
  consolidated_balance_sheet: consolidation.consolidatedBalanceSheet,
  inter_branch_balances: consolidation.interBranchBalances,
};

/** A report's own permission (consolidation), else its group's. */
function permissionOf(report: ReportDefinition) {
  return report.permission ?? REPORT_GROUP_PERMISSIONS[report.group];
}

/** A period covers at most two years. */
const MAX_PERIOD_DAYS = 731;

export function catalog(context: AuthedContext): ReportCatalogItemDto[] {
  return (REPORTS as readonly ReportDefinition[])
    .map((report) => ({ ...report, permission: permissionOf(report) }))
    .filter((report) => context.actor.permissions.has(report.permission));
}

function invalid(path: string, message: string): never {
  throw new AppError("VALIDATION_FAILED", "Check the highlighted fields", [{ path, message }]);
}

export function definitionFor(
  context: AuthedContext,
  key: string,
): ReportDefinition & { key: ReportKey } {
  const definition = reportDefinition(key);
  if (!definition) throw notFound("Report");
  if (!context.actor.permissions.has(permissionOf(definition))) throw forbidden();
  // FIN-06: the business as one needs every branch in view.
  if (definition.permission === "consolidation.view" && context.actor.branchIds !== "all") {
    throw forbidden("Consolidated statements need access to every branch");
  }
  return definition as ReportDefinition & { key: ReportKey };
}

function scopeOf(
  context: AuthedContext,
  definition: ReportDefinition,
  query: ReportQuery,
): ReportScope {
  const today = businessDateOf(new Date());
  const takes = (filter: ReportDefinition["filters"][number]) =>
    definition.filters.includes(filter);
  const from = query.from ?? `${today.slice(0, 7)}-01`;
  const to = query.to ?? today;
  if (takes("period")) {
    if (from > to) invalid("to", "The start date must be on or before the end date");
    if (businessDaysBetween(from, to) > MAX_PERIOD_DAYS)
      invalid("from", "Choose at most two years");
  }
  const asOf = query.asOf ?? today;
  if (asOf > addBusinessDays(today, 366)) invalid("asOf", "Choose a date within a year from today");
  let groupBy: string | null = null;
  if (definition.groupBy) {
    groupBy = query.groupBy ?? definition.groupBy[0] ?? null;
    if (groupBy !== null && !definition.groupBy.includes(groupBy)) {
      invalid("groupBy", `Group by ${definition.groupBy.join(", ")}`);
    }
  }
  if (query.branchId) assertBranchInScope(context, query.branchId);
  return {
    branchIds: listBranchScope(context, query.branchId),
    branchId: query.branchId ?? null,
    from,
    to,
    asOf,
    groupBy,
    categoryId: takes("category") ? (query.categoryId ?? null) : null,
    supplierId: takes("supplier") ? (query.supplierId ?? null) : null,
    variantId: takes("variant") ? (query.variantId ?? null) : null,
    accountId: takes("account") ? (query.accountId ?? null) : null,
    cashAccountId: takes("cashAccount") ? (query.cashAccountId ?? null) : null,
    cashierId: takes("cashier") ? (query.cashierId ?? null) : null,
    days: takes("days") ? (query.days ?? definition.defaultDays ?? null) : null,
  };
}

export async function run(
  context: AuthedContext,
  key: string,
  query: ReportQuery,
): Promise<ReportDto> {
  const definition = definitionFor(context, key);
  const scope = scopeOf(context, definition, query);
  const runner = RUNNERS[definition.key];
  const result = await runner(await reportDb(), scope);
  const sums = result.noColumnTotals ? {} : columnTotals(result.columns, result.rows);
  const totals = { ...sums, ...(result.totals ?? {}) };
  const takes = (filter: ReportDefinition["filters"][number]) =>
    definition.filters.includes(filter);
  return {
    key: definition.key,
    title: definition.title,
    filters: {
      ...(takes("period") ? { from: scope.from, to: scope.to } : {}),
      ...(takes("asOf") ? { asOf: scope.asOf } : {}),
      branchId: scope.branchId,
      ...(scope.groupBy ? { groupBy: scope.groupBy } : {}),
      ...(scope.days !== null ? { days: scope.days } : {}),
      ...(scope.categoryId ? { categoryId: scope.categoryId } : {}),
      ...(scope.supplierId ? { supplierId: scope.supplierId } : {}),
      ...(scope.variantId ? { variantId: scope.variantId } : {}),
      ...(scope.accountId ? { accountId: scope.accountId } : {}),
      ...(scope.cashAccountId ? { cashAccountId: scope.cashAccountId } : {}),
      ...(scope.cashierId ? { cashierId: scope.cashierId } : {}),
      ...(result.filters ?? {}),
    },
    columns: result.columns.map(({ key: columnKey, label, kind }) => ({
      key: columnKey,
      label,
      kind,
    })),
    rows: result.rows.slice(0, REPORT_MAX_ROWS),
    totals: Object.keys(totals).length > 0 ? totals : null,
    total: result.rows.length,
    truncated: result.rows.length > REPORT_MAX_ROWS,
    generatedAt: new Date().toISOString(),
  };
}

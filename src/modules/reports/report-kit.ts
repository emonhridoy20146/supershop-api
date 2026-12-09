/** Building blocks shared by every report: the scope, SQL helpers, columns and totals. */
import {
  addBusinessDays,
  addPaisa,
  businessDateEnd,
  businessDateStart,
  divRoundHalfUp,
  paisa,
  type ReportCell,
  type ReportColumnDto,
  type ReportColumnKind,
  type ReportRowDto,
} from "@supershop/shared";
import { sql, type SQL } from "drizzle-orm";
import type { DbOrTx } from "../../db/client";

export interface ReportScope {
  /** The branches the caller may see, narrowed to one when a branch was chosen. */
  readonly branchIds: readonly string[] | "all";
  readonly branchId: string | null;
  readonly from: string;
  readonly to: string;
  readonly asOf: string;
  readonly groupBy: string | null;
  readonly categoryId: string | null;
  readonly supplierId: string | null;
  readonly variantId: string | null;
  readonly accountId: string | null;
  readonly cashAccountId: string | null;
  readonly cashierId: string | null;
  readonly days: number | null;
}

export interface ColumnSpec extends ReportColumnDto {
  /** Summed into the totals row. */
  readonly total?: boolean;
}

export interface ReportResult {
  readonly columns: readonly ColumnSpec[];
  readonly rows: readonly ReportRowDto[];
  /** Extra totals the report works out itself (a margin %, a running balance at the end). */
  readonly totals?: Readonly<Record<string, ReportCell>>;
  /** Totals only, with no row sums: a running-balance report. */
  readonly noColumnTotals?: boolean;
  readonly filters?: Readonly<Record<string, string | number | null>>;
}

export type ReportRunner = (database: DbOrTx, scope: ReportScope) => Promise<ReportResult>;

export function column(
  key: string,
  label: string,
  kind: ReportColumnKind,
  total = false,
): ColumnSpec {
  return { key, label, kind, ...(total ? { total: true } : {}) };
}

/** `column in (…)` for the caller's branches (`true` when they see all). */
export function inBranches(columnSql: SQL, branchIds: readonly string[] | "all"): SQL {
  if (branchIds === "all") return sql`true`;
  if (branchIds.length === 0) return sql`false`;
  return sql`${columnSql} in (${sql.join(
    branchIds.map((id) => sql`${id}::uuid`),
    sql`, `,
  )})`;
}

/**
 * 8.5 (D-242): a `sold_at` window around business dates `from`…`to`, so a query on the
 * partitioned sale tables reads only the months it needs. A business date is the Dhaka day of
 * `sold_at`; the window keeps a day's margin on each side and the date filter stays exact.
 */
export function soldWithin(columnSql: SQL, from: string, to: string): SQL {
  return sql`${soldFrom(columnSql, from)} and ${soldBefore(columnSql, to)}`;
}

/** The lower half of `soldWithin`: sold no earlier than the day before `from`. */
export function soldFrom(columnSql: SQL, from: string): SQL {
  const start = businessDateStart(addBusinessDays(from, -1)).toISOString();
  return sql`${columnSql} >= ${start}::timestamptz`;
}

/** The upper half of `soldWithin`: sold before the end of the day after `to`. */
export function soldBefore(columnSql: SQL, to: string): SQL {
  const end = businessDateEnd(addBusinessDays(to, 1)).toISOString();
  return sql`${columnSql} < ${end}::timestamptz`;
}

/** `soldWithin` the report's dates, for each partitioned table's `sold_at` in the query. */
export function soldIn(scope: ReportScope, ...columns: readonly SQL[]): SQL {
  return sql.join(
    columns.map((columnSql) => soldWithin(columnSql, scope.from, scope.to)),
    sql` and `,
  );
}

export function between(columnSql: SQL, scope: ReportScope): SQL {
  return sql`${columnSql} between ${scope.from}::date and ${scope.to}::date`;
}

/** Integer paisa of `cost × qty_milli ÷ 1000`, half up — exact integer SQL. */
export function costTimesQty(costSql: SQL, qtySql: SQL): SQL {
  return sql`((${costSql})::numeric * (${qtySql}) / 1000)`;
}

export type SqlRow = Record<string, unknown>;

export async function rowsOf(database: DbOrTx, query: SQL): Promise<SqlRow[]> {
  return (await database.execute<SqlRow>(query)).rows;
}

/** Σ of one numeric cell over rows (money through `addPaisa`). */
export function sumOf(rows: readonly ReportRowDto[], key: string): number {
  return addPaisa(...rows.map((row) => paisa(num(row.cells[key]))));
}

export const num = (value: unknown): number =>
  value === null || value === undefined ? 0 : Number(value);

/** `part ÷ whole` in basis points, half up; null when the whole is 0. */
export function shareBp(part: number, whole: number): number | null {
  if (whole === 0) return null;
  return Number(divRoundHalfUp(BigInt(part) * 10_000n, BigInt(whole)));
}

/** Sums the columns marked `total` over every row. */
export function columnTotals(
  columns: readonly ColumnSpec[],
  rows: readonly ReportRowDto[],
): Record<string, ReportCell> {
  const totals: Record<string, ReportCell> = {};
  for (const spec of columns) {
    if (!spec.total) continue;
    totals[spec.key] = addPaisa(...rows.map((row) => paisa(num(row.cells[spec.key]))));
  }
  return totals;
}

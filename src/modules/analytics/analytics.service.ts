/**
 * BIZ-01 reporting store and BIZ-02 analytics workspace (task 7.12, D-174): rebuilds the
 * `fact_*` tables and answers pivot questions over them within the caller's branches.
 */
import {
  ANALYTICS_DATASET_LABELS,
  ANALYTICS_DATASETS,
  ANALYTICS_DIMENSION_LABELS,
  addBusinessDays,
  businessDateOf,
  businessDaysBetween,
  measureDefinition,
  type AnalyticsDataset,
  type AnalyticsQuery,
  type AnalyticsRefreshResultDto,
  type AnalyticsResultDto,
  type AnalyticsStatusDto,
  type ReportCell,
  type ReportColumnDto,
} from "@supershop/shared";
import { db } from "../../db/client";
import { reportDb } from "../../db/replica";
import { AppError, forbidden } from "../../lib/errors";
import { newId } from "../../lib/ids";
import type { Actor, AuthedContext, RequestContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import { getSetting } from "../org/settings.service";
import { tableXlsx } from "../reports/report-export";
import { querySqlText, runQuery } from "./analytics-query.repository";
import * as store from "./fact-refresh.repository";

// Reporting store -------------------------------------------------------------------------------

async function rebuild(
  context: RequestContext,
  range: { readonly from: string; readonly to: string },
  refreshedBy: string | null,
): Promise<AnalyticsRefreshResultDto> {
  const started = Date.now();
  return db.transaction(async (tx) => {
    await store.lockStore(tx);
    const salesRows = await store.rebuildSales(tx, range.from, range.to);
    const basketRows = await store.rebuildBaskets(tx, range.from, range.to);
    const stockRows = await store.rebuildStock(tx, range.from, range.to);
    const id = newId();
    await store.recordRefresh(tx, {
      id,
      fromDate: range.from,
      toDate: range.to,
      salesRows,
      basketRows,
      stockRows,
      refreshedBy,
      durationMs: Date.now() - started,
    });
    const result: AnalyticsRefreshResultDto = {
      from: range.from,
      to: range.to,
      days: businessDaysBetween(range.from, range.to) + 1,
      salesRows,
      basketRows,
      stockRows,
    };
    if (refreshedBy) {
      await audit.record(tx, context, {
        action: "analytics.refreshed",
        entityType: "analytics",
        entityId: id,
        branchId: null,
        after: result,
      });
    }
    return result;
  });
}

/** Rebuild on demand (a backfill, or after a back-dated correction). */
export async function refresh(
  context: AuthedContext,
  body: { readonly from: string; readonly to: string },
): Promise<AnalyticsRefreshResultDto> {
  if (body.to > businessDateOf(new Date())) {
    throw new AppError("VALIDATION_FAILED", "Check the highlighted fields", [
      { path: "to", message: "The store can only be rebuilt up to today" },
    ]);
  }
  return rebuild(context, body, context.actor.id);
}

/** The nightly job: the last `sales.analyticsRefreshDays` days up to yesterday. */
/** Rebuilds a chosen range as the system (the development history seed, D-185). */
export function rebuildRange(
  context: RequestContext,
  range: { readonly from: string; readonly to: string },
): Promise<AnalyticsRefreshResultDto> {
  return rebuild(context, range, null);
}

export async function refreshRecent(context: RequestContext): Promise<AnalyticsRefreshResultDto> {
  const days = await getSetting("sales.analyticsRefreshDays");
  const to = addBusinessDays(businessDateOf(new Date()), -1);
  return rebuild(context, { from: addBusinessDays(to, 1 - days), to }, null);
}

export async function status(): Promise<AnalyticsStatusDto> {
  const row = await store.storeStatus(db);
  const rows: Readonly<Record<AnalyticsDataset, number>> = {
    sales: row.salesRows,
    baskets: row.basketRows,
    stock: row.stockRows,
  };
  return {
    datasets: ANALYTICS_DATASETS.map((dataset) => ({
      dataset,
      label: ANALYTICS_DATASET_LABELS[dataset],
      refreshedThrough: row.refreshedThrough,
      refreshedAt: row.refreshedAt?.toISOString() ?? null,
      rows: rows[dataset],
    })),
  };
}

// Questions ------------------------------------------------------------------------------------

/**
 * What an actor may ask: cost, margin and stock value need `report.profit`; named branches must
 * be the actor's. Used for the workspace and when a schedule is saved or sent.
 */
export function assertCanAsk(
  actor: Actor,
  query: Pick<AnalyticsQuery, "dataset" | "measures" | "filters">,
): void {
  const costly = query.measures.filter(
    (measure) => measureDefinition(query.dataset, measure)?.needsCost === true,
  );
  if (costly.length > 0 && !actor.permissions.has("report.profit")) {
    throw forbidden("Cost, margin and stock value need the profit reports permission", {
      measures: costly,
    });
  }
  const scope = actor.branchIds;
  if (scope !== "all") {
    const outside = (query.filters.branchIds ?? []).filter((id) => !scope.has(id));
    if (outside.length > 0) throw forbidden("You do not have access to this branch");
  }
}

function branchScope(actor: Actor, query: AnalyticsQuery): readonly string[] | "all" {
  if (query.filters.branchIds) return query.filters.branchIds;
  return actor.branchIds === "all" ? "all" : [...actor.branchIds];
}

const cell = (value: unknown): number | null =>
  value === null || value === undefined ? null : Number(value);

/** Stock is a position: never ask for a day the store has not closed yet. */
function periodEnd(query: AnalyticsQuery, refreshedThrough: string | null): string {
  return query.dataset === "stock" && refreshedThrough && refreshedThrough < query.to
    ? refreshedThrough
    : query.to;
}

/**
 * AIA-02 (D-226): a question with the SQL that answered it. The same checks and scope as the
 * workspace; an empty period ran nothing, so its SQL is the statement it would have sent.
 */
export async function askWithSql(
  actor: Actor,
  query: AnalyticsQuery,
): Promise<{ result: AnalyticsResultDto; sql: string; params: string[] }> {
  const result = await ask(actor, query);
  const to = periodEnd(query, result.refreshedThrough);
  const text = querySqlText(query, { branchIds: branchScope(actor, query), to });
  return { result, sql: text.sql, params: text.params };
}

export async function ask(actor: Actor, query: AnalyticsQuery): Promise<AnalyticsResultDto> {
  assertCanAsk(actor, query);
  const { refreshedThrough } = await store.storeStatus(db);
  const to = periodEnd(query, refreshedThrough);
  const measures = query.measures.map((key) => {
    const definition = measureDefinition(query.dataset, key);
    return { key, label: definition?.label ?? key, kind: definition?.kind ?? "int" };
  });
  const dimensions = query.dimensions.map((key) => ({
    key,
    label: ANALYTICS_DIMENSION_LABELS[key],
  }));
  const base = { dataset: query.dataset, from: query.from, to, dimensions, measures };
  if (to < query.from) {
    return { ...base, rows: [], totals: {}, totalRows: 0, truncated: false, refreshedThrough };
  }
  const result = await runQuery(await reportDb(), query, {
    branchIds: branchScope(actor, query),
    to,
  });
  const rows = result.rows.map((row) => ({
    keys: Object.fromEntries(
      query.dimensions.map((key, index) => [
        key,
        {
          id: row[`d${String(index)}_id`] === null ? null : String(row[`d${String(index)}_id`]),
          label: String(row[`d${String(index)}_label`] ?? ""),
        },
      ]),
    ),
    values: Object.fromEntries(
      query.measures.map((key, index) => [key, cell(row[`m${String(index)}`])]),
    ),
  }));
  const totals = Object.fromEntries(
    query.measures.map((key, index) => [key, cell(result.totals?.[`m${String(index)}`])]),
  );
  const totalRows = Number(result.rows[0]?.total_rows ?? 0);
  return {
    ...base,
    rows,
    totals,
    totalRows,
    truncated: totalRows > rows.length,
    refreshedThrough,
  };
}

export function query(context: AuthedContext, body: AnalyticsQuery): Promise<AnalyticsResultDto> {
  return ask(context.actor, body);
}

/** A result as a one-sheet workbook: the dimensions, then the measures, then a totals row. */
export function resultXlsx(result: AnalyticsResultDto, title: string): Promise<Buffer> {
  const columns: ReportColumnDto[] = [
    ...result.dimensions.map((dimension) => ({
      key: `dim.${dimension.key}`,
      label: dimension.label,
      kind: "text" as const,
    })),
    ...result.measures.map((measure) => ({
      key: `m.${measure.key}`,
      label: measure.label,
      kind: measure.kind,
    })),
  ];
  const rows = result.rows.map((row) => ({
    cells: Object.fromEntries<ReportCell>([
      ...result.dimensions.map(
        (dimension) => [`dim.${dimension.key}`, row.keys[dimension.key]?.label ?? ""] as const,
      ),
      ...result.measures.map(
        (measure) => [`m.${measure.key}`, row.values[measure.key] ?? null] as const,
      ),
    ]),
  }));
  const totals = Object.fromEntries<ReportCell>(
    result.measures.map((measure) => [`m.${measure.key}`, result.totals[measure.key] ?? null]),
  );
  return tableXlsx({ title, columns, rows, totals });
}

export function exportTitle(result: AnalyticsResultDto): string {
  return `${ANALYTICS_DATASET_LABELS[result.dataset]} ${result.from} to ${result.to}`;
}

export async function exportQuery(
  context: AuthedContext,
  body: AnalyticsQuery,
): Promise<{ fileName: string; content: Buffer }> {
  const result = await ask(context.actor, body);
  return {
    fileName: `analytics-${result.dataset}-${result.from}-${result.to}.xlsx`,
    content: await resultXlsx(result, exportTitle(result)),
  };
}

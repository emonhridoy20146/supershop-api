/**
 * The assistant's tools (AIA-01, 02; D-226). Each one calls an existing service with the asker's
 * own context, so it sees exactly what the asker could open on a screen: their branches, their
 * permissions, prices in their acting branch, stock only with `stock.view`, cost only with
 * `report.profit`. A tool is offered to the model only when the asker holds its permission
 * (`ASSISTANT_TOOL_INFO`), and checked again before it runs.
 *
 * Money and quantities reach the model already formatted, so the model never does arithmetic on
 * them (rule 6); totals come from the report query itself.
 */
import type { BetaTool } from "@anthropic-ai/sdk/resources/beta/messages/messages";
import {
  ANALYTICS_DATASET_DIMENSIONS,
  ANALYTICS_DATASET_LABELS,
  ANALYTICS_DATASETS,
  ANALYTICS_DIMENSION_LABELS,
  ANALYTICS_MEASURES,
  ASSISTANT_TOOL_INFO,
  analyticsQueryBodySchema,
  formatBDT,
  formatPercentBp,
  formatQty,
  milliQty,
  paisa,
  taskListQuerySchema,
  TASK_STATUSES,
  type AnalyticsQuery,
  type AnalyticsResultDto,
  type AssistantQueryDto,
  type AssistantSourceType,
  type AssistantTool,
  type ReportColumnKind,
} from "@supershop/shared";
import { z } from "zod";
import { db } from "../../db/client";
import { AppError } from "../../lib/errors";
import type { AuthedContext } from "../../lib/request-context";
import { askWithSql } from "../analytics/analytics.service";
import { search as catalogSearch } from "../catalog/search.service";
import { variantStock } from "../inventory/stock.service";
import { getSetting } from "../org/settings.service";
import { list as listTasks } from "../workflow/tasks.service";
import * as repository from "./assistant.repository";
import { searchForAssistant } from "./sops.service";

/** A record a tool returns, which an answer may cite. */
export interface ToolSource {
  readonly type: AssistantSourceType;
  readonly id: string;
  readonly label: string;
  readonly version: number | null;
}

/** Gives a source its citation key (`S1` …), the same key for the same record. */
export type Cite = (source: ToolSource) => string;

export interface ToolOutcome {
  /** JSON text for the model. */
  readonly content: string;
  readonly isError: boolean;
  /** AIA-02: the report query that ran, keyed as its source. */
  readonly query: AssistantQueryDto | null;
}

const SOP_RESULTS = 5;
/** Enough of a long SOP to answer from; the rest is cut with a note. */
const SOP_TEXT_LIMIT = 8000;
const PRODUCT_RESULTS = 10;
const TASK_RESULTS = 25;
const FILTER_RESULTS = 15;
const TEXT_MAX = 200;

const searchText = z.string().trim().min(1).max(TEXT_MAX);

const INPUTS = {
  search_sops: z.strictObject({
    query: searchText.describe("Words to look for in the SOP documents, e.g. 'cash count closing'"),
  }),
  find_products: z.strictObject({
    query: searchText.describe("A product name, SKU or barcode, e.g. 'miniket rice 5kg'"),
  }),
  product_stock: z.strictObject({
    variantId: z.uuid().describe("The variantId from find_products"),
    branchId: z
      .uuid()
      .nullable()
      .describe("A branch id from find_report_filters, or null for the asker's acting branch"),
  }),
  my_tasks: z.strictObject({
    status: z.enum(TASK_STATUSES).nullable().describe("Only tasks in this status, or null"),
    overdue: z.boolean().describe("Only open tasks past their due time"),
  }),
  find_report_filters: z.strictObject({
    kind: z.enum(["branch", "region", "category", "brand"]),
    query: searchText.describe("Part of the name, e.g. 'rice' or 'Sylhet'"),
  }),
  run_report: analyticsQueryBodySchema,
} satisfies Record<AssistantTool, z.ZodType>;

function measureList(): string {
  return ANALYTICS_DATASETS.map((dataset) => {
    const measures = Object.entries(ANALYTICS_MEASURES[dataset])
      .map(([key, definition]) => `${key} (${definition.label})`)
      .join(", ");
    const dimensions = ANALYTICS_DATASET_DIMENSIONS[dataset].join(", ");
    return `- ${dataset}: ${ANALYTICS_DATASET_LABELS[dataset]}. Measures: ${measures}. Dimensions: ${dimensions}.`;
  }).join("\n");
}

const DESCRIPTIONS: Readonly<Record<AssistantTool, string>> = {
  search_sops:
    "Search the shop's published standard operating procedures (SOPs) the asker may read. Use it for any question about how work is done: opening and closing, cash, returns, receiving, safety, customer service. Returns up to 5 documents with their text.",
  find_products:
    "Find products by name, SKU or barcode. Returns the selling price in the asker's acting branch, MRP, VAT rate, whether it may be sold, and stock in the acting branch when the asker may see stock.",
  product_stock:
    "Stock of one product variant in one branch: on hand, by batch with expiry dates. Use find_products first to get the variantId.",
  my_tasks:
    "The asker's own tasks and checklists (given to them or to one of their roles at their branches), soonest due first.",
  find_report_filters:
    "Look up the ids of branches, regions, categories or brands by name, to filter a report. Only branches the asker may see are returned. For products use find_products (its variantId filters a report).",
  run_report: [
    "Answer a question about sales, bills or stock from the reporting store (daily summaries, refreshed nightly up to yesterday). Dates are business dates (YYYY-MM-DD); a week starts on Saturday. Always choose explicit from and to dates; at most 731 days.",
    "Datasets:",
    measureList(),
    "Filters take ids from find_report_filters (branchIds, regionIds, categoryIds, brandIds) and find_products (variantIds). A category includes every category below it. Cost, margin and stock value need the profit-reports permission; asking without it returns an error.",
  ].join("\n"),
};

/** The tool definitions for the model, in a fixed order (the prompt cache depends on it). */
export function toolDefinitions(tools: readonly AssistantTool[]): BetaTool[] {
  return tools.map((name) => {
    const json = z.toJSONSchema(INPUTS[name], { io: "input", unrepresentable: "any" });
    return {
      name,
      description: DESCRIPTIONS[name],
      input_schema: {
        type: "object",
        properties: json.properties ?? {},
        required: json.required ?? [],
        additionalProperties: false,
      },
    };
  });
}

// Formatting for the model --------------------------------------------------------------------

function formatCell(kind: ReportColumnKind, value: number | null): string | null {
  if (value === null) return null;
  if (kind === "money") return formatBDT(paisa(value));
  if (kind === "qty") return formatQty(milliQty(value));
  if (kind === "percent_bp") {
    const sign = value < 0 ? "-" : "";
    return `${sign}${formatPercentBp(Math.abs(value))}%`;
  }
  return String(value);
}

function errorOutcome(message: string, details?: unknown): ToolOutcome {
  return {
    content: JSON.stringify({ error: message, ...(details ? { details } : {}) }),
    isError: true,
    query: null,
  };
}

function okOutcome(value: unknown, query: AssistantQueryDto | null = null): ToolOutcome {
  return { content: JSON.stringify(value), isError: false, query };
}

// The tools -----------------------------------------------------------------------------------

async function searchSops(
  context: AuthedContext,
  input: z.output<(typeof INPUTS)["search_sops"]>,
  cite: Cite,
): Promise<ToolOutcome> {
  const rows = await searchForAssistant(context, input.query, SOP_RESULTS);
  const branchNames = await repository.branchNames(
    db,
    rows.flatMap((row) => (row.branchId ? [row.branchId] : [])),
  );
  return okOutcome({
    documents: rows.map((row) => ({
      source: cite({ type: "sop", id: row.id, label: row.title, version: row.version }),
      title: row.title,
      category: row.category,
      branch: row.branchId ? (branchNames.get(row.branchId) ?? null) : "Every branch",
      version: row.version,
      text:
        row.body.length > SOP_TEXT_LIMIT
          ? `${row.body.slice(0, SOP_TEXT_LIMIT)}\n[The rest of the document is cut.]`
          : row.body,
    })),
  });
}

async function findProducts(
  context: AuthedContext,
  input: z.output<(typeof INPUTS)["find_products"]>,
  cite: Cite,
): Promise<ToolOutcome> {
  const hits = await catalogSearch(context, {
    q: input.query,
    limit: PRODUCT_RESULTS,
    includeInactive: false,
  });
  return okOutcome({
    pricesFor: context.branchId ? "the asker's acting branch" : "no branch (base prices)",
    products: hits.map((hit) => {
      const name =
        hit.variantName === "Standard"
          ? hit.productName
          : `${hit.productName} — ${hit.variantName}`;
      return {
        source: cite({ type: "product", id: hit.variantId, label: name, version: null }),
        variantId: hit.variantId,
        sku: hit.sku,
        name,
        unit: hit.unitCode,
        price: formatBDT(paisa(hit.pricePaisa)),
        mrp: hit.mrpPaisa === null ? null : formatBDT(paisa(hit.mrpPaisa)),
        vatRate: `${formatPercentBp(hit.vatRateBp)}%`,
        status: hit.status,
        sellable: hit.sellable,
        ...(hit.onHandMilli === undefined
          ? {}
          : { onHandInActingBranch: formatQty(milliQty(hit.onHandMilli)) }),
      };
    }),
  });
}

async function productStock(
  context: AuthedContext,
  input: z.output<(typeof INPUTS)["product_stock"]>,
  cite: Cite,
): Promise<ToolOutcome> {
  const stock = await variantStock(context, input.variantId, input.branchId ?? undefined);
  const name = stock.variant.name;
  return okOutcome({
    source: cite({ type: "product", id: input.variantId, label: name, version: null }),
    product: name,
    branch: stock.branch.name,
    onHand: formatQty(milliQty(stock.onHandMilli)),
    batches: stock.batches.map((batch) => ({
      batchNo: batch.batchNo,
      expiryDate: batch.expiryDate,
      expired: batch.expired,
      onHand: formatQty(milliQty(batch.onHandMilli)),
    })),
  });
}

async function myTasks(
  context: AuthedContext,
  input: z.output<(typeof INPUTS)["my_tasks"]>,
  cite: Cite,
): Promise<ToolOutcome> {
  const query = taskListQuerySchema.parse({
    mine: "true",
    pageSize: TASK_RESULTS,
    ...(input.status ? { status: input.status } : {}),
    ...(input.overdue ? { overdue: "true" } : {}),
  });
  const { rows, total } = await listTasks(context, query);
  return okOutcome({
    total,
    tasks: rows.map((task) => ({
      source: cite({ type: "task", id: task.id, label: task.title, version: null }),
      title: task.title,
      description: task.description,
      branch: task.branch.name,
      priority: task.priority,
      status: task.status,
      dueAt: task.dueAt,
      overdue: task.overdue,
      checklist: `${String(task.progress.done)} of ${String(task.progress.total)} done`,
    })),
  });
}

async function findReportFilters(
  context: AuthedContext,
  input: z.output<(typeof INPUTS)["find_report_filters"]>,
): Promise<ToolOutcome> {
  const matches = await repository.findFilterValues(db, {
    kind: input.kind,
    text: input.query,
    branchIds: context.actor.branchIds,
    limit: FILTER_RESULTS,
  });
  return okOutcome({ kind: input.kind, matches });
}

/** The query in words, naming what it filters on. */
async function describeQuery(query: AnalyticsQuery): Promise<string> {
  const measures = query.measures.map(
    (key) =>
      (ANALYTICS_MEASURES[query.dataset] as Record<string, { label: string } | undefined>)[key]
        ?.label ?? key,
  );
  const names = await repository.filterNames(db, query.filters);
  const filters = [
    ...names,
    ...(query.filters.channels ? [`channels: ${query.filters.channels.join(", ")}`] : []),
  ];
  const cut =
    query.dimensions.length > 0
      ? ` by ${query.dimensions.map((key) => ANALYTICS_DIMENSION_LABELS[key].toLowerCase()).join(", ")}`
      : "";
  const where = filters.length > 0 ? `; ${filters.join("; ")}` : "";
  return `${ANALYTICS_DATASET_LABELS[query.dataset]}: ${measures.join(", ")}${cut}, ${query.from} to ${query.to}${where}`;
}

function rowsForModel(result: AnalyticsResultDto, keep: number) {
  return result.rows.slice(0, keep).map((row) => ({
    ...Object.fromEntries(
      result.dimensions.map((dimension) => [
        dimension.label,
        row.keys[dimension.key]?.label ?? null,
      ]),
    ),
    ...Object.fromEntries(
      result.measures.map((measure) => [
        measure.label,
        formatCell(measure.kind, row.values[measure.key] ?? null),
      ]),
    ),
  }));
}

async function runReport(
  context: AuthedContext,
  input: z.output<(typeof INPUTS)["run_report"]>,
  cite: Cite,
): Promise<ToolOutcome> {
  const keep = await getSetting("assistant.reportRows");
  const ran = await askWithSql(context.actor, input);
  const description = await describeQuery(input);
  const key = cite({ type: "report", id: repository.queryId(), label: description, version: null });
  const result: AnalyticsResultDto = {
    ...ran.result,
    rows: ran.result.rows.slice(0, keep),
    truncated: ran.result.truncated || ran.result.rows.length > keep,
  };
  const totals = Object.fromEntries(
    ran.result.measures.map((measure) => [
      measure.label,
      formatCell(measure.kind, ran.result.totals[measure.key] ?? null),
    ]),
  );
  return okOutcome(
    {
      source: key,
      description,
      period: { from: ran.result.from, to: ran.result.to },
      reportingStoreThrough: ran.result.refreshedThrough,
      totalRows: ran.result.totalRows,
      rowsShown: Math.min(ran.result.rows.length, keep),
      rows: rowsForModel(ran.result, keep),
      totals,
    },
    { key, query: input, description, sql: ran.sql, params: ran.params, result },
  );
}

// Running a call ---------------------------------------------------------------------------------

function isTool(name: string): name is AssistantTool {
  return Object.hasOwn(INPUTS, name);
}

function issuesOf(error: z.ZodError): { path: string; message: string }[] {
  return error.issues.map((issue) => ({ path: issue.path.join("."), message: issue.message }));
}

async function dispatch(
  context: AuthedContext,
  name: AssistantTool,
  raw: unknown,
  cite: Cite,
): Promise<ToolOutcome> {
  const runners: Readonly<Record<AssistantTool, () => Promise<ToolOutcome>>> = {
    search_sops: () => searchSops(context, INPUTS.search_sops.parse(raw), cite),
    find_products: () => findProducts(context, INPUTS.find_products.parse(raw), cite),
    product_stock: () => productStock(context, INPUTS.product_stock.parse(raw), cite),
    my_tasks: () => myTasks(context, INPUTS.my_tasks.parse(raw), cite),
    find_report_filters: () => findReportFilters(context, INPUTS.find_report_filters.parse(raw)),
    run_report: () => runReport(context, INPUTS.run_report.parse(raw), cite),
  };
  return runners[name]();
}

/**
 * Runs one tool call for the asker. A tool they may not use, a bad input, or a refusal from the
 * service (no access, not found, a business rule) comes back as an error result the model can
 * read and correct; anything else is a server fault and is thrown.
 */
export async function runTool(
  context: AuthedContext,
  allowed: readonly AssistantTool[],
  name: string,
  input: unknown,
  cite: Cite,
): Promise<ToolOutcome> {
  if (!isTool(name) || !allowed.includes(name)) {
    return errorOutcome(`The tool ${name} is not available to this person`);
  }
  if (!context.actor.permissions.has(ASSISTANT_TOOL_INFO[name].permission)) {
    return errorOutcome(`The tool ${name} is not available to this person`);
  }
  try {
    return await dispatch(context, name, input, cite);
  } catch (error) {
    if (error instanceof z.ZodError) return errorOutcome("The input is not valid", issuesOf(error));
    if (error instanceof AppError && error.code !== "INTERNAL") {
      return errorOutcome(error.message, error.details);
    }
    throw error;
  }
}

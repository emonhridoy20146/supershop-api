/**
 * Bulk import and export (CAT-11, INV-10). An upload is read and checked into a preview that
 * changes nothing; committing plans the stored rows again in one transaction (under locks) and
 * writes them all — or, with `skipInvalid`, the rows that still pass. Committing is idempotent.
 *
 * Products go through the catalog writer and the price-change service; opening stock goes through
 * the stock ledger with the import's id as the document id.
 */
import {
  BUSINESS_RULES,
  businessDateOf,
  CONFLICT_REASONS,
  IMPORT_COLUMNS,
  IMPORT_PREVIEW_HOURS,
  MAX_IMPORT_ROWS,
  type ImportFormat,
  type ImportJobDto,
  type ImportRowError,
  type ImportType,
} from "@supershop/shared";
import { db, type Tx } from "../../db/client";
import { conflictError, forbidden, notFound, ruleError } from "../../lib/errors";
import { newId } from "../../lib/ids";
import type { AuthedContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import { getSetting } from "../org/settings.service";
import {
  applyProductImport,
  exportProductRows,
  lockForImport,
  planProductImport,
} from "../catalog/catalog-import.service";
import { categorySubtreeIds } from "../catalog/categories.service";
import { branchRef, isBranchVisible, resolveBranchId } from "../inventory/scope";
import { planOpeningImport, writeOpeningStock } from "../inventory/stock.service";
import * as business from "../org/business.service";
import { userRefs } from "../purchasing/common";
import * as importsRepository from "./imports.repository";
import type { ImportJobRow } from "./imports.repository";
import {
  parseOpeningRows,
  parseProductRows,
  type OpeningImportRow,
  type ProductImportRow,
} from "./rows";
import { CONTENT_TYPES, detectFormat, readTable, writeCsv, writeXlsx } from "./tabular";

/** The job keeps the first problems; the counts cover all of them. */
const MAX_STORED_ERRORS = 500;
/** How many problems a refused commit sends back. */
const MAX_RETURNED_ERRORS = 50;

const PERMISSION_OF = {
  products: "product.import",
  opening_stock: "stock.import",
} as const satisfies Record<ImportType, string>;

function assertMayImport(context: AuthedContext, type: ImportType): void {
  if (!context.actor.permissions.has(PERMISSION_OF[type])) {
    throw forbidden("You do not have permission to do this", { missing: [PERMISSION_OF[type]] });
  }
}

const canSeeCost = (context: AuthedContext) => context.actor.permissions.has("cost.view");

/** Money in a summary is cost data (opening stock value): only with `cost.view`. */
function visibleSummary(
  context: AuthedContext,
  summary: Record<string, number>,
): Record<string, number> {
  if (canSeeCost(context)) return summary;
  return Object.fromEntries(Object.entries(summary).filter(([key]) => !key.endsWith("Paisa")));
}

function isVisible(context: AuthedContext, job: Pick<ImportJobRow, "type" | "branchId">): boolean {
  if (!context.actor.permissions.has(PERMISSION_OF[job.type])) return false;
  return job.branchId === null || isBranchVisible(context, job.branchId);
}

async function toDto(
  context: AuthedContext,
  jobs: readonly Omit<ImportJobRow, "payload">[],
): Promise<ImportJobDto[]> {
  const userRef = await userRefs(
    db,
    jobs.flatMap((job) => [job.createdBy, job.committedBy]),
  );
  const branches = new Map(
    await Promise.all(
      [...new Set(jobs.flatMap((job) => (job.branchId ? [job.branchId] : [])))].map(
        async (id) => [id, await branchRef(db, id)] as const,
      ),
    ),
  );
  return jobs.map((job) => ({
    id: job.id,
    type: job.type,
    status: job.status,
    fileName: job.fileName,
    branch: job.branchId ? (branches.get(job.branchId) ?? null) : null,
    rowCount: job.rowCount,
    validCount: job.validCount,
    errorCount: job.errorCount,
    errors: job.errors,
    summary: visibleSummary(context, job.summary),
    expiresAt: job.expiresAt.toISOString(),
    createdBy: userRef(job.createdBy),
    createdAt: job.createdAt.toISOString(),
    committedBy: userRef(job.committedBy),
    committedAt: job.committedAt?.toISOString() ?? null,
  }));
}

async function dtoOf(context: AuthedContext, job: ImportJobRow): Promise<ImportJobDto> {
  const [dto] = await toDto(context, [job]);
  if (!dto) throw notFound("Import");
  return dto;
}

/** Rows with at least one problem. */
function failedRows(errors: readonly ImportRowError[]): number {
  return new Set(errors.map((error) => error.row)).size;
}

function mergeErrors(...lists: (readonly ImportRowError[])[]): ImportRowError[] {
  const seen = new Set<string>();
  const merged: ImportRowError[] = [];
  for (const error of lists.flat()) {
    const key = `${error.row}|${error.column ?? ""}|${error.message}`;
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(error);
  }
  return merged.sort((a, b) => a.row - b.row);
}

async function defaultVatRateBp(): Promise<number> {
  return (await business.get()).defaultVatRateBp;
}

// ---------------------------------------------------------------------------------------------
// Templates

export async function template(
  context: AuthedContext,
  type: ImportType,
  format: ImportFormat,
): Promise<{ fileName: string; contentType: string; bytes: Buffer }> {
  assertMayImport(context, type);
  const columns = IMPORT_COLUMNS[type];
  const header = columns.map((column) => column.label);
  const fileName = `${type.replace("_", "-")}-template.${format}`;
  const bytes =
    format === "csv"
      ? writeCsv(header, [])
      : await writeXlsx([
          { name: type === "products" ? "Products" : "Opening stock", header, rows: [] },
          {
            name: "Instructions",
            header: ["Column", "Required", "What to enter"],
            rows: columns.map((column) => [
              column.label,
              column.required ? "yes" : "no",
              column.description,
            ]),
          },
        ]);
  return { fileName, contentType: CONTENT_TYPES[format], bytes };
}

// ---------------------------------------------------------------------------------------------
// Preview

/**
 * Reads and checks an uploaded file into a preview (nothing else changes). Opening stock is for
 * the acting branch. Problems with the file itself (format, size, row count) are refused; problems
 * with its rows are listed in the preview.
 */
export async function preview(
  context: AuthedContext,
  input: { readonly type: ImportType; readonly fileName: string | null; readonly bytes: Buffer },
): Promise<ImportJobDto> {
  assertMayImport(context, input.type);
  const branchId = input.type === "opening_stock" ? resolveBranchId(context) : null;
  const format = detectFormat(input.bytes);
  const table = await readTable(input.bytes, format, MAX_IMPORT_ROWS[input.type]);
  let rowCount: number;
  let parseErrors: ImportRowError[];
  let payload: ProductImportRow[] | OpeningImportRow[];
  let planErrors: ImportRowError[];
  let validCount: number;
  let summary: Record<string, number>;
  if (input.type === "products") {
    const parsed = parseProductRows(table);
    const plan = await planProductImport(db, context.actor, parsed.rows, {
      defaultVatRateBp: await defaultVatRateBp(),
      vatRateApproval: await getSetting("sales.vatRateApproval"),
    });
    ({ rowCount, rows: payload } = parsed);
    parseErrors = parsed.errors;
    planErrors = plan.errors;
    validCount = plan.validRows;
    summary = plan.summary;
  } else {
    const parsed = parseOpeningRows(table);
    const plan = await planOpeningImport(db, branchId ?? "", parsed.rows);
    ({ rowCount, rows: payload } = parsed);
    parseErrors = parsed.errors;
    planErrors = plan.errors;
    validCount = plan.lines.length;
    summary = plan.summary;
  }
  const errors = mergeErrors(parseErrors, planErrors);
  const now = new Date();
  const job = await db.transaction(async (tx) => {
    const inserted = await importsRepository.insertJob(tx, {
      id: newId(),
      type: input.type,
      status: "preview",
      format,
      fileName: input.fileName?.slice(0, 200) ?? null,
      branchId,
      rowCount,
      validCount,
      errorCount: failedRows(errors),
      errors: errors.slice(0, MAX_STORED_ERRORS),
      summary,
      payload,
      expiresAt: new Date(now.getTime() + IMPORT_PREVIEW_HOURS * 60 * 60 * 1000),
      createdAt: now,
      updatedAt: now,
      createdBy: context.actor.id,
    });
    await audit.record(tx, context, {
      action: "import.previewed",
      entityType: "import",
      entityId: inserted.id,
      branchId,
      after: {
        type: input.type,
        fileName: inserted.fileName,
        format,
        rows: rowCount,
        valid: validCount,
        withErrors: inserted.errorCount,
      },
    });
    return inserted;
  });
  return dtoOf(context, job);
}

// ---------------------------------------------------------------------------------------------
// Reading

export async function get(context: AuthedContext, id: string): Promise<ImportJobDto> {
  const job = await importsRepository.findJob(db, id);
  if (!job || !isVisible(context, job)) throw notFound("Import");
  return dtoOf(context, job);
}

export async function list(
  context: AuthedContext,
  query: {
    readonly type?: ImportType | undefined;
    readonly page: number;
    readonly pageSize: number;
  },
): Promise<{ rows: ImportJobDto[]; total: number }> {
  const { permissions, branchIds } = context.actor;
  const scope: importsRepository.JobScope = {
    products: permissions.has("product.import"),
    openingBranches: permissions.has("stock.import")
      ? branchIds === "all"
        ? "all"
        : [...branchIds]
      : null,
  };
  const { rows, total } = await importsRepository.listJobs(db, { scope, type: query.type }, query);
  return { rows: await toDto(context, rows), total };
}

// ---------------------------------------------------------------------------------------------
// Commit and discard

async function lockVisible(tx: Tx, context: AuthedContext, id: string): Promise<ImportJobRow> {
  const job = await importsRepository.lockJob(tx, id);
  if (!job || !isVisible(context, job)) throw notFound("Import");
  return job;
}

function hasErrors(errors: readonly ImportRowError[], message: string): never {
  throw ruleError(BUSINESS_RULES.IMPORT_HAS_ERRORS, message, {
    errorCount: failedRows(errors),
    errors: errors.slice(0, MAX_RETURNED_ERRORS),
  });
}

/**
 * Commits a preview in one transaction. Without `skipInvalid` any problem — found at preview or
 * now, because the catalog or stock changed since — blocks the whole file; with it, the rows that
 * pass are written and the others are listed on the job.
 */
export async function commit(
  context: AuthedContext,
  id: string,
  options: { readonly skipInvalid: boolean },
): Promise<ImportJobDto> {
  const job = await db.transaction(async (tx) => {
    const current = await lockVisible(tx, context, id);
    if (current.status === "committed") return current;
    if (current.status !== "preview") {
      throw conflictError(CONFLICT_REASONS.INVALID_STATE, "This import was discarded", {
        status: current.status,
      });
    }
    if (current.expiresAt.getTime() <= Date.now()) {
      throw ruleError(
        BUSINESS_RULES.IMPORT_EXPIRED,
        `A preview must be committed within ${IMPORT_PREVIEW_HOURS} hours; upload the file again`,
        { expiresAt: current.expiresAt.toISOString() },
      );
    }
    if (current.errorCount > 0 && !options.skipInvalid) {
      hasErrors(current.errors, "The file has problems; fix them, or import only the valid rows");
    }
    const reason = `Import ${current.fileName ?? current.id}`;
    let planErrors: ImportRowError[];
    let summary: Record<string, number>;
    let written: number;
    if (current.type === "products") {
      const rows = (current.payload ?? []) as ProductImportRow[];
      await lockForImport(tx, rows);
      const plan = await planProductImport(tx, context.actor, rows, {
        defaultVatRateBp: await defaultVatRateBp(),
        vatRateApproval: await getSetting("sales.vatRateApproval"),
      });
      planErrors = plan.errors;
      if (planErrors.length > 0 && !options.skipInvalid) {
        hasErrors(planErrors, "The catalog changed since the preview; these rows no longer pass");
      }
      if (plan.validRows === 0) hasErrors(planErrors, "No row of this file can be imported");
      await applyProductImport(tx, context, plan, { reason });
      summary = plan.summary;
      written = plan.validRows;
    } else {
      const rows = (current.payload ?? []) as OpeningImportRow[];
      const branchId = current.branchId;
      if (!branchId) throw new Error("an opening-stock import has no branch");
      const plan = await planOpeningImport(tx, branchId, rows);
      planErrors = plan.errors;
      if (planErrors.length > 0 && !options.skipInvalid) {
        hasErrors(
          planErrors,
          "The stock data changed since the preview; these rows no longer pass",
        );
      }
      if (plan.lines.length === 0) hasErrors(planErrors, "No row of this file can be imported");
      const valuePaisa = await writeOpeningStock(tx, context, {
        id: current.id,
        branchId,
        businessDate: businessDateOf(new Date()),
        lines: plan.lines,
        reason,
      });
      summary = { ...plan.summary, valuePaisa };
      written = plan.lines.length;
    }
    const errors = mergeErrors(current.errors, planErrors);
    const now = new Date();
    const committed = await importsRepository.updateJob(tx, id, {
      status: "committed",
      validCount: written,
      errorCount: Math.max(current.errorCount, failedRows(errors)),
      errors: errors.slice(0, MAX_STORED_ERRORS),
      summary,
      payload: null,
      committedBy: context.actor.id,
      committedAt: now,
      updatedAt: now,
    });
    await audit.record(tx, context, {
      action: "import.committed",
      entityType: "import",
      entityId: id,
      branchId: current.branchId,
      after: {
        type: current.type,
        fileName: current.fileName,
        rows: current.rowCount,
        written,
        skipped: current.rowCount - written,
        skipInvalid: options.skipInvalid,
        summary,
      },
    });
    return committed;
  });
  return dtoOf(context, job);
}

/** Drops a preview; its parsed rows are deleted. */
export async function discard(context: AuthedContext, id: string): Promise<ImportJobDto> {
  const job = await db.transaction(async (tx) => {
    const current = await lockVisible(tx, context, id);
    if (current.status === "discarded") return current;
    if (current.status !== "preview") {
      throw conflictError(CONFLICT_REASONS.INVALID_STATE, "This import is already committed", {
        status: current.status,
      });
    }
    const discarded = await importsRepository.updateJob(tx, id, {
      status: "discarded",
      payload: null,
      updatedAt: new Date(),
    });
    await audit.record(tx, context, {
      action: "import.discarded",
      entityType: "import",
      entityId: id,
      branchId: current.branchId,
      before: { type: current.type, fileName: current.fileName, rows: current.rowCount },
    });
    return discarded;
  });
  return dtoOf(context, job);
}

// ---------------------------------------------------------------------------------------------
// Export

/** Products in the import layout (CAT-11); audited as a data export (docs/06-security.md §9). */
export async function exportProducts(
  context: AuthedContext,
  query: {
    readonly format: ImportFormat;
    readonly status: "active" | "discontinued" | "blocked" | "all";
    readonly categoryId?: string | undefined;
  },
): Promise<{ fileName: string; contentType: string; bytes: Buffer }> {
  const categoryIds = query.categoryId ? await categorySubtreeIds(query.categoryId) : null;
  const rows = await exportProductRows(db, { status: query.status, categoryIds });
  const header = IMPORT_COLUMNS.products.map((column) => column.label);
  const bytes =
    query.format === "csv"
      ? writeCsv(header, rows)
      : await writeXlsx([{ name: "Products", header, rows }]);
  await db.transaction((tx) =>
    audit.record(tx, context, {
      action: "data.exported",
      entityType: "export",
      entityId: null,
      branchId: null,
      after: {
        what: "products",
        format: query.format,
        status: query.status,
        categoryId: query.categoryId ?? null,
        rows: rows.length,
      },
    }),
  );
  const date = businessDateOf(new Date());
  return {
    fileName: `products-${date}.${query.format}`,
    contentType: CONTENT_TYPES[query.format],
    bytes,
  };
}

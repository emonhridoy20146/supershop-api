import type { ImportType } from "@supershop/shared";
import { and, desc, eq, inArray, or, sql, type SQL } from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import { importJobs } from "../../db/schema";
import { pageWindow } from "../../lib/pagination";

export type ImportJobRow = typeof importJobs.$inferSelect;

export async function insertJob(
  tx: DbOrTx,
  row: typeof importJobs.$inferInsert,
): Promise<ImportJobRow> {
  const [job] = await tx.insert(importJobs).values(row).returning();
  if (!job) throw new Error("import job insert returned nothing");
  return job;
}

export async function findJob(database: DbOrTx, id: string): Promise<ImportJobRow | undefined> {
  const [row] = await database.select().from(importJobs).where(eq(importJobs.id, id));
  return row;
}

/** Locks the job: it is committed or discarded exactly once. */
export async function lockJob(tx: Tx, id: string): Promise<ImportJobRow | undefined> {
  const [row] = await tx.select().from(importJobs).where(eq(importJobs.id, id)).for("update");
  return row;
}

export async function updateJob(
  tx: Tx,
  id: string,
  values: Partial<typeof importJobs.$inferInsert>,
): Promise<ImportJobRow> {
  const [row] = await tx.update(importJobs).set(values).where(eq(importJobs.id, id)).returning();
  if (!row) throw new Error("import job update returned nothing");
  return row;
}

export interface JobScope {
  /** Product imports are company-wide: visible with `product.import`. */
  readonly products: boolean;
  /** Opening-stock imports: with `stock.import`, of these branches. */
  readonly openingBranches: readonly string[] | "all" | null;
}

function scopeCondition(scope: JobScope): SQL {
  const parts: SQL[] = [];
  if (scope.products) parts.push(sql`${importJobs.type} = 'products'`);
  if (scope.openingBranches === "all") parts.push(sql`${importJobs.type} = 'opening_stock'`);
  else if (scope.openingBranches && scope.openingBranches.length > 0) {
    const branchCondition = and(
      eq(importJobs.type, "opening_stock"),
      inArray(importJobs.branchId, [...scope.openingBranches]),
    );
    if (branchCondition) parts.push(branchCondition);
  }
  return parts.length === 0 ? sql`false` : (or(...parts) ?? sql`false`);
}

/** Newest first; the payload (parsed rows) is never read for a list. */
export async function listJobs(
  database: DbOrTx,
  filters: { readonly scope: JobScope; readonly type: ImportType | undefined },
  page: { readonly page: number; readonly pageSize: number },
): Promise<{ rows: Omit<ImportJobRow, "payload">[]; total: number }> {
  const where = and(
    scopeCondition(filters.scope),
    filters.type ? eq(importJobs.type, filters.type) : undefined,
  );
  const { limit, offset } = pageWindow(page);
  const columns = {
    id: importJobs.id,
    type: importJobs.type,
    status: importJobs.status,
    format: importJobs.format,
    fileName: importJobs.fileName,
    branchId: importJobs.branchId,
    rowCount: importJobs.rowCount,
    validCount: importJobs.validCount,
    errorCount: importJobs.errorCount,
    errors: importJobs.errors,
    summary: importJobs.summary,
    expiresAt: importJobs.expiresAt,
    createdAt: importJobs.createdAt,
    updatedAt: importJobs.updatedAt,
    createdBy: importJobs.createdBy,
    committedBy: importJobs.committedBy,
    committedAt: importJobs.committedAt,
  };
  const [rows, [count]] = await Promise.all([
    database
      .select(columns)
      .from(importJobs)
      .where(where)
      .orderBy(desc(importJobs.createdAt), desc(importJobs.id))
      .limit(limit)
      .offset(offset),
    database
      .select({ total: sql<number>`count(*)::int` })
      .from(importJobs)
      .where(where),
  ]);
  return { rows, total: count?.total ?? 0 };
}

import type { LegalHoldDocumentType, LegalHoldSubject } from "@supershop/shared";
import { and, asc, desc, eq, isNotNull, isNull, or, sql, type SQL } from "drizzle-orm";
import type { DbOrTx } from "../../db/client";
import { legalHolds } from "../../db/schema";

export type LegalHoldRow = typeof legalHolds.$inferSelect;

export async function findHold(database: DbOrTx, id: string): Promise<LegalHoldRow | undefined> {
  const [row] = await database.select().from(legalHolds).where(eq(legalHolds.id, id));
  return row;
}

export async function lockHold(database: DbOrTx, id: string): Promise<LegalHoldRow | undefined> {
  const [row] = await database.select().from(legalHolds).where(eq(legalHolds.id, id)).for("update");
  return row;
}

export async function insertHold(
  database: DbOrTx,
  row: typeof legalHolds.$inferInsert,
): Promise<void> {
  await database.insert(legalHolds).values(row);
}

export async function releaseHold(
  database: DbOrTx,
  id: string,
  release: { readonly by: string; readonly at: Date; readonly reason: string },
): Promise<void> {
  await database
    .update(legalHolds)
    .set({
      releasedBy: release.by,
      releasedAt: release.at,
      releaseReason: release.reason,
      updatedAt: release.at,
    })
    .where(eq(legalHolds.id, id));
}

export interface HoldFilters {
  readonly status: "active" | "released" | "all";
  readonly subjectType?: LegalHoldSubject | undefined;
  readonly subjectId?: string | undefined;
  /** Branch-scoped readers see only holds of their branches. */
  readonly branchIds: readonly string[] | "all";
}

function branchScope(branchIds: HoldFilters["branchIds"]): SQL | undefined {
  if (branchIds === "all") return undefined;
  if (branchIds.length === 0) return sql`false`;
  return sql`${legalHolds.branchId} in (${sql.join(
    branchIds.map((id) => sql`${id}::uuid`),
    sql`, `,
  )})`;
}

function whereOf(filters: HoldFilters): SQL | undefined {
  const statusFilter = {
    active: isNull(legalHolds.releasedAt),
    released: isNotNull(legalHolds.releasedAt),
    all: undefined,
  }[filters.status];
  return and(
    statusFilter,
    filters.subjectType ? eq(legalHolds.subjectType, filters.subjectType) : undefined,
    filters.subjectId ? eq(legalHolds.subjectId, filters.subjectId) : undefined,
    branchScope(filters.branchIds),
  );
}

export async function listHolds(
  database: DbOrTx,
  filters: HoldFilters,
  page: {
    readonly limit: number;
    readonly offset: number;
    readonly sort: {
      readonly field: "placedAt" | "periodFrom";
      readonly direction: "asc" | "desc";
    };
  },
): Promise<{ rows: LegalHoldRow[]; total: number }> {
  const where = whereOf(filters);
  const column = page.sort.field === "placedAt" ? legalHolds.placedAt : legalHolds.periodFrom;
  const order = page.sort.direction === "asc" ? asc : desc;
  const [rows, total] = await Promise.all([
    database
      .select()
      .from(legalHolds)
      .where(where)
      .orderBy(order(column), order(legalHolds.id))
      .limit(page.limit)
      .offset(page.offset),
    database.$count(legalHolds, where),
  ]);
  return { rows, total };
}

/** Active holds on one subject (a customer before erasure, a branch…). */
export async function activeHoldsOn(
  database: DbOrTx,
  subjectType: LegalHoldSubject,
  subjectId: string,
): Promise<LegalHoldRow[]> {
  return database
    .select()
    .from(legalHolds)
    .where(
      and(
        isNull(legalHolds.releasedAt),
        or(
          eq(legalHolds.subjectType, "business"),
          and(eq(legalHolds.subjectType, subjectType), eq(legalHolds.subjectId, subjectId)),
        ),
      ),
    );
}

/** The periods of every active hold: archiving keeps the months they touch (VAT-21). */
export async function activePeriods(
  database: DbOrTx,
): Promise<{ periodFrom: string; periodTo: string | null }[]> {
  return database
    .select({ periodFrom: legalHolds.periodFrom, periodTo: legalHolds.periodTo })
    .from(legalHolds)
    .where(isNull(legalHolds.releasedAt));
}

export async function countActive(database: DbOrTx): Promise<number> {
  return database.$count(legalHolds, isNull(legalHolds.releasedAt));
}

export interface SubjectRecord {
  readonly label: string;
  readonly branchId: string | null;
}

/**
 * How each kind of subject is found, labelled and placed in a branch. Table and column names are
 * constants of this file, never input.
 */
const SUBJECT_SQL: Readonly<Record<Exclude<LegalHoldSubject, "business" | "document">, SQL>> = {
  branch: sql`select code || ' · ' || name as label, id as branch_id from branches`,
  customer: sql`select code || ' · ' || name as label, null::uuid as branch_id from customers`,
  user: sql`select name as label, null::uuid as branch_id from users`,
  supplier: sql`select code || ' · ' || name as label, null::uuid as branch_id from suppliers`,
};

const DOCUMENT_SQL: Readonly<Record<LegalHoldDocumentType, SQL>> = {
  sale: sql`select invoice_no as label, branch_id from sales`,
  sale_return: sql`select number as label, branch_id from sale_returns`,
  order: sql`select number as label, branch_id from orders`,
  purchase_order: sql`select number as label, branch_id from purchase_orders`,
  goods_receipt: sql`select number as label, branch_id from goods_receipts`,
  supplier_invoice: sql`select invoice_no as label, branch_id from supplier_invoices`,
  journal_entry: sql`select number as label, branch_id from journal_entries`,
  ticket: sql`select number as label, branch_id from tickets`,
  consumer_case: sql`select coalesce(reference_no, 'Consumer case') as label, branch_id from consumer_cases`,
};

function subjectQuery(
  subjectType: Exclude<LegalHoldSubject, "business">,
  documentType: LegalHoldDocumentType | null,
): SQL | null {
  if (subjectType !== "document") return SUBJECT_SQL[subjectType];
  return documentType ? DOCUMENT_SQL[documentType] : null;
}

export async function findSubject(
  database: DbOrTx,
  subjectType: Exclude<LegalHoldSubject, "business">,
  documentType: LegalHoldDocumentType | null,
  id: string,
): Promise<SubjectRecord | null> {
  const base = subjectQuery(subjectType, documentType);
  if (!base) return null;
  const result = await database.execute<{ label: string; branch_id: string | null }>(
    sql`${base} where id = ${id}::uuid limit 1`,
  );
  const row = result.rows[0];
  return row ? { label: row.label, branchId: row.branch_id } : null;
}

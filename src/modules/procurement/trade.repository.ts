import type { SupplierClaimStatus, SupplierClaimType, SupplierTermType } from "@supershop/shared";
import { and, asc, count, desc, eq, gte, inArray, lte, sql, type SQL } from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import { debitNotes, rebateAccruals, supplierClaims, supplierTerms } from "../../db/schema";
import { pageWindow } from "../../lib/pagination";
import { num, rowsOf } from "../reports/report-kit";

export type TermRow = typeof supplierTerms.$inferSelect;
export type AccrualRow = typeof rebateAccruals.$inferSelect;
export type ClaimRow = typeof supplierClaims.$inferSelect;
export type DebitNoteRow = typeof debitNotes.$inferSelect;

const order = (direction: "asc" | "desc") => (direction === "asc" ? asc : desc);

// Terms ------------------------------------------------------------------------------------------

export async function findTerm(database: DbOrTx, id: string) {
  const [row] = await database.select().from(supplierTerms).where(eq(supplierTerms.id, id));
  return row;
}

export async function insertTerm(tx: Tx, row: typeof supplierTerms.$inferInsert) {
  const [inserted] = await tx.insert(supplierTerms).values(row).returning();
  if (!inserted) throw new Error("term insert returned nothing");
  return inserted;
}

export async function updateTerm(
  tx: Tx,
  id: string,
  changes: Partial<typeof supplierTerms.$inferInsert>,
) {
  const [row] = await tx
    .update(supplierTerms)
    .set({ ...changes, updatedAt: new Date() })
    .where(eq(supplierTerms.id, id))
    .returning();
  if (!row) throw new Error("term update returned nothing");
  return row;
}

export async function listTerms(
  database: DbOrTx,
  filters: {
    supplierId?: string | undefined;
    type?: SupplierTermType | undefined;
    status: "active" | "inactive" | "all";
  },
) {
  const conditions: (SQL | undefined)[] = [];
  if (filters.supplierId) conditions.push(eq(supplierTerms.supplierId, filters.supplierId));
  if (filters.type) conditions.push(eq(supplierTerms.type, filters.type));
  if (filters.status !== "all")
    conditions.push(eq(supplierTerms.isActive, filters.status === "active"));
  return database
    .select()
    .from(supplierTerms)
    .where(and(...conditions))
    .orderBy(asc(supplierTerms.supplierId), asc(supplierTerms.validFrom), asc(supplierTerms.id));
}

/** Active terms of these types in force at some point of the period. */
export async function termsOverlapping(
  database: DbOrTx,
  input: {
    from: string;
    to: string;
    types: readonly SupplierTermType[];
    supplierId?: string | undefined;
  },
) {
  return database
    .select()
    .from(supplierTerms)
    .where(
      and(
        eq(supplierTerms.isActive, true),
        inArray(supplierTerms.type, [...input.types]),
        lte(supplierTerms.validFrom, input.to),
        sql`(${supplierTerms.validTo} is null or ${supplierTerms.validTo} >= ${input.from})`,
        input.supplierId ? eq(supplierTerms.supplierId, input.supplierId) : undefined,
      ),
    )
    .orderBy(asc(supplierTerms.id));
}

/** A supplier's net purchases (receipts less returns, without VAT) over a period, all branches. */
export async function netPurchases(
  database: DbOrTx,
  supplierId: string,
  from: string,
  to: string,
): Promise<number> {
  const [row] = await rowsOf(
    database,
    sql`select (
        coalesce((select sum(total_paisa - vat_paisa) from goods_receipts
          where supplier_id = ${supplierId}::uuid and status = 'posted'
            and business_date between ${from}::date and ${to}::date), 0)
      - coalesce((select sum(total_paisa - vat_paisa) from purchase_returns
          where supplier_id = ${supplierId}::uuid and status = 'posted'
            and business_date between ${from}::date and ${to}::date), 0)
      )::text as net`,
  );
  return num(row?.net);
}

// Accruals ---------------------------------------------------------------------------------------

export async function findAccrual(database: DbOrTx, id: string) {
  const [row] = await database.select().from(rebateAccruals).where(eq(rebateAccruals.id, id));
  return row;
}

export async function lockAccrual(tx: Tx, id: string) {
  const [row] = await tx
    .select()
    .from(rebateAccruals)
    .where(eq(rebateAccruals.id, id))
    .for("update");
  return row;
}

export async function accrualExists(
  database: DbOrTx,
  termId: string,
  period: { from: string; to: string } | null,
): Promise<boolean> {
  const [row] = await database
    .select({ id: rebateAccruals.id })
    .from(rebateAccruals)
    .where(
      and(
        eq(rebateAccruals.termId, termId),
        period ? eq(rebateAccruals.periodFrom, period.from) : undefined,
        period ? eq(rebateAccruals.periodTo, period.to) : undefined,
      ),
    )
    .limit(1);
  return row !== undefined;
}

export async function insertAccrual(tx: Tx, row: typeof rebateAccruals.$inferInsert) {
  const [inserted] = await tx.insert(rebateAccruals).values(row).returning();
  if (!inserted) throw new Error("accrual insert returned nothing");
  return inserted;
}

export async function updateAccrual(
  tx: Tx,
  id: string,
  changes: Partial<typeof rebateAccruals.$inferInsert>,
) {
  await tx
    .update(rebateAccruals)
    .set({ ...changes, updatedAt: new Date() })
    .where(eq(rebateAccruals.id, id));
}

export async function listAccruals(
  database: DbOrTx,
  filters: { supplierId?: string | undefined; open?: boolean | undefined },
  page: {
    page: number;
    pageSize: number;
    sort: { field: "periodTo" | "createdAt"; direction: "asc" | "desc" };
  },
) {
  const conditions: (SQL | undefined)[] = [];
  if (filters.supplierId) conditions.push(eq(rebateAccruals.supplierId, filters.supplierId));
  if (filters.open !== undefined) {
    conditions.push(
      filters.open
        ? sql`${rebateAccruals.settledPaisa} < ${rebateAccruals.amountPaisa}`
        : sql`${rebateAccruals.settledPaisa} = ${rebateAccruals.amountPaisa}`,
    );
  }
  const where = and(...conditions);
  const column =
    page.sort.field === "periodTo" ? rebateAccruals.periodTo : rebateAccruals.createdAt;
  const { limit, offset } = pageWindow(page);
  const [rows, [total]] = await Promise.all([
    database
      .select()
      .from(rebateAccruals)
      .where(where)
      .orderBy(order(page.sort.direction)(column), asc(rebateAccruals.id))
      .limit(limit)
      .offset(offset),
    database.select({ n: count() }).from(rebateAccruals).where(where),
  ]);
  return { rows, total: total?.n ?? 0 };
}

export async function termsByIds(database: DbOrTx, ids: readonly string[]) {
  if (ids.length === 0) return new Map<string, TermRow>();
  const rows = await database
    .select()
    .from(supplierTerms)
    .where(inArray(supplierTerms.id, [...new Set(ids)]));
  return new Map(rows.map((row) => [row.id, row]));
}

// Claims -----------------------------------------------------------------------------------------

export async function findClaim(database: DbOrTx, id: string) {
  const [row] = await database.select().from(supplierClaims).where(eq(supplierClaims.id, id));
  return row;
}

export async function lockClaim(tx: Tx, id: string) {
  const [row] = await tx
    .select()
    .from(supplierClaims)
    .where(eq(supplierClaims.id, id))
    .for("update");
  return row;
}

export async function insertClaim(tx: Tx, row: typeof supplierClaims.$inferInsert) {
  await tx.insert(supplierClaims).values(row);
}

export async function updateClaim(
  tx: Tx,
  id: string,
  changes: Partial<typeof supplierClaims.$inferInsert>,
) {
  await tx
    .update(supplierClaims)
    .set({ ...changes, updatedAt: new Date() })
    .where(eq(supplierClaims.id, id));
}

export async function listClaims(
  database: DbOrTx,
  filters: {
    scope: ReadonlySet<string> | "all";
    branchId?: string | undefined;
    supplierId?: string | undefined;
    status?: SupplierClaimStatus | undefined;
    type?: SupplierClaimType | undefined;
    q?: string | undefined;
  },
  page: {
    page: number;
    pageSize: number;
    sort: { field: "raisedAt" | "number"; direction: "asc" | "desc" };
  },
) {
  const conditions: (SQL | undefined)[] = [];
  if (filters.scope !== "all") {
    if (filters.scope.size === 0) return { rows: [], total: 0 };
    conditions.push(inArray(supplierClaims.branchId, [...filters.scope]));
  }
  if (filters.branchId) conditions.push(eq(supplierClaims.branchId, filters.branchId));
  if (filters.supplierId) conditions.push(eq(supplierClaims.supplierId, filters.supplierId));
  if (filters.status) conditions.push(eq(supplierClaims.status, filters.status));
  if (filters.type) conditions.push(eq(supplierClaims.type, filters.type));
  if (filters.q) conditions.push(sql`${supplierClaims.number} ilike ${`%${filters.q}%`}`);
  const where = and(...conditions);
  const column = page.sort.field === "number" ? supplierClaims.number : supplierClaims.raisedAt;
  const { limit, offset } = pageWindow(page);
  const [rows, [total]] = await Promise.all([
    database
      .select()
      .from(supplierClaims)
      .where(where)
      .orderBy(order(page.sort.direction)(column), asc(supplierClaims.id))
      .limit(limit)
      .offset(offset),
    database.select({ n: count() }).from(supplierClaims).where(where),
  ]);
  return { rows, total: total?.n ?? 0 };
}

// Debit notes ------------------------------------------------------------------------------------

export async function findDebitNote(database: DbOrTx, id: string) {
  const [row] = await database.select().from(debitNotes).where(eq(debitNotes.id, id));
  return row;
}

export async function insertDebitNote(tx: Tx, row: typeof debitNotes.$inferInsert) {
  const [inserted] = await tx.insert(debitNotes).values(row).returning();
  if (!inserted) throw new Error("debit note insert returned nothing");
  return inserted;
}

export async function debitNotesOfClaims(database: DbOrTx, claimIds: readonly string[]) {
  if (claimIds.length === 0) return new Map<string, DebitNoteRow>();
  const rows = await database
    .select()
    .from(debitNotes)
    .where(inArray(debitNotes.claimId, [...claimIds]));
  return new Map(rows.flatMap((row) => (row.claimId ? [[row.claimId, row] as const] : [])));
}

export async function claimNumbers(database: DbOrTx, ids: readonly (string | null)[]) {
  const wanted = [...new Set(ids.filter((id): id is string => id !== null))];
  if (wanted.length === 0) return new Map<string, string>();
  const rows = await database
    .select({ id: supplierClaims.id, number: supplierClaims.number })
    .from(supplierClaims)
    .where(inArray(supplierClaims.id, wanted));
  return new Map(rows.map((row) => [row.id, row.number]));
}

export async function listDebitNotes(
  database: DbOrTx,
  filters: {
    scope: ReadonlySet<string> | "all";
    supplierId?: string | undefined;
    branchId?: string | undefined;
    from?: string | undefined;
    to?: string | undefined;
    q?: string | undefined;
  },
  page: {
    page: number;
    pageSize: number;
    sort: { field: "businessDate" | "number"; direction: "asc" | "desc" };
  },
) {
  const conditions: (SQL | undefined)[] = [];
  if (filters.scope !== "all") {
    if (filters.scope.size === 0) return { rows: [], total: 0 };
    conditions.push(inArray(debitNotes.branchId, [...filters.scope]));
  }
  if (filters.supplierId) conditions.push(eq(debitNotes.supplierId, filters.supplierId));
  if (filters.branchId) conditions.push(eq(debitNotes.branchId, filters.branchId));
  if (filters.from) conditions.push(gte(debitNotes.businessDate, filters.from));
  if (filters.to) conditions.push(lte(debitNotes.businessDate, filters.to));
  if (filters.q) conditions.push(sql`${debitNotes.number} ilike ${`%${filters.q}%`}`);
  const where = and(...conditions);
  const column = page.sort.field === "number" ? debitNotes.number : debitNotes.businessDate;
  const { limit, offset } = pageWindow(page);
  const [rows, [total]] = await Promise.all([
    database
      .select()
      .from(debitNotes)
      .where(where)
      .orderBy(order(page.sort.direction)(column), asc(debitNotes.id))
      .limit(limit)
      .offset(offset),
    database.select({ n: count() }).from(debitNotes).where(where),
  ]);
  return { rows, total: total?.n ?? 0 };
}

/**
 * D-159 (Q-SRM1): a goods receipt's total and the input VAT its journal took (0 when the VAT was
 * not recoverable and went into cost).
 */
export async function receiptInputVat(
  database: DbOrTx,
  goodsReceiptId: string,
): Promise<{ totalPaisa: number; inputVatPaisa: number } | null> {
  const result = await database.execute<{ total: string | null; vat: string | null }>(sql`
    select gr.total_paisa::text as total,
      (select coalesce(sum(l.debit_paisa), 0) from journal_entries e
        join journal_lines l on l.journal_entry_id = e.id
        join accounts a on a.id = l.account_id
        where e.source_type = 'goods_receipt' and e.source_id = gr.id
          and a.system_key = 'input_vat')::text as vat
    from goods_receipts gr where gr.id = ${goodsReceiptId}::uuid and gr.status = 'posted'`);
  const [row] = result.rows;
  if (!row || row.total === null) return null;
  return { totalPaisa: Number(row.total), inputVatPaisa: Number(row.vat ?? 0) };
}

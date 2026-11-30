import type { SupplierLedgerType } from "@supershop/shared";
import { and, asc, eq, gte, inArray, lte, sql, type SQL } from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import {
  branches,
  business,
  goodsReceipts,
  purchaseReturns,
  supplierBalances,
  supplierLedger,
  supplierPayments,
  suppliers,
} from "../../db/schema";

export type SupplierLedgerRow = typeof supplierLedger.$inferSelect;
export type SupplierBalanceRow = typeof supplierBalances.$inferSelect;

/** Branches whose entries a caller may see; `"all"` for company-wide users. */
export type BranchScope = ReadonlySet<string> | "all";

/** Credit raises what is owed, debit lowers it. Integer arithmetic in the database. */
const signedAmount = sql`(${supplierLedger.creditPaisa} - ${supplierLedger.debitPaisa})`;

export async function periodLockDate(database: DbOrTx): Promise<string | null> {
  const [row] = await database.select({ date: business.periodLockDate }).from(business).limit(1);
  return row?.date ?? null;
}

/**
 * Locks the supplier's cached balance until the transaction ends, creating the row first when
 * the supplier has none. `ON CONFLICT DO NOTHING` waits for a concurrent insert of the same key,
 * so two first posts cannot both create it.
 */
export async function lockBalance(tx: Tx, supplierId: string): Promise<SupplierBalanceRow> {
  await tx.insert(supplierBalances).values({ supplierId }).onConflictDoNothing();
  const [row] = await tx
    .select()
    .from(supplierBalances)
    .where(eq(supplierBalances.supplierId, supplierId))
    .for("update");
  if (!row) throw new Error("supplier balance row could not be locked");
  return row;
}

export async function setBalance(tx: Tx, supplierId: string, balancePaisa: number): Promise<void> {
  await tx
    .update(supplierBalances)
    .set({ balancePaisa, updatedAt: new Date() })
    .where(eq(supplierBalances.supplierId, supplierId));
}

export async function findEntryByRef(
  database: DbOrTx,
  type: SupplierLedgerType,
  refType: string,
  refId: string,
): Promise<SupplierLedgerRow | undefined> {
  const [row] = await database
    .select()
    .from(supplierLedger)
    .where(
      and(
        eq(supplierLedger.refType, refType),
        eq(supplierLedger.refId, refId),
        eq(supplierLedger.type, type),
      ),
    )
    .orderBy(asc(supplierLedger.createdAt), asc(supplierLedger.id))
    .limit(1);
  return row;
}

/**
 * Appends one entry. The caller holds the balance lock, so entries of a supplier are written one
 * at a time; `created_at` is the wall clock at the insert (not the transaction start) and always
 * later than the supplier's previous entry, so created order is the order of the running balance.
 */
export async function insertEntry(
  tx: Tx,
  row: Omit<typeof supplierLedger.$inferInsert, "createdAt">,
): Promise<SupplierLedgerRow> {
  const [entry] = await tx
    .insert(supplierLedger)
    .values({
      ...row,
      createdAt: sql`greatest(
        clock_timestamp(),
        (select max(previous.created_at) + interval '1 microsecond'
           from supplier_ledger previous
          where previous.supplier_id = ${row.supplierId})
      )`,
    })
    .returning();
  if (!entry) throw new Error("supplier ledger insert returned nothing");
  return entry;
}

function scopeCondition(scope: BranchScope): SQL | undefined {
  if (scope === "all") return undefined;
  if (scope.size === 0) return sql`false`;
  return inArray(supplierLedger.branchId, [...scope]);
}

/**
 * What is owed to each supplier as the caller may see it: the cached balance for company-wide
 * users, the sum of the entries of their own branches for everyone else.
 */
export async function visibleBalances(
  database: DbOrTx,
  supplierIds: readonly string[],
  scope: BranchScope,
): Promise<Map<string, number>> {
  const result = new Map<string, number>(supplierIds.map((id) => [id, 0]));
  if (supplierIds.length === 0) return result;
  const rows =
    scope === "all"
      ? await database
          .select({
            supplierId: supplierBalances.supplierId,
            balancePaisa: supplierBalances.balancePaisa,
          })
          .from(supplierBalances)
          .where(inArray(supplierBalances.supplierId, [...supplierIds]))
      : await database
          .select({
            supplierId: supplierLedger.supplierId,
            balancePaisa: sql<number>`coalesce(sum(${signedAmount}), 0)::bigint`.mapWith(Number),
          })
          .from(supplierLedger)
          .where(and(inArray(supplierLedger.supplierId, [...supplierIds]), scopeCondition(scope)))
          .groupBy(supplierLedger.supplierId);
  for (const row of rows) result.set(row.supplierId, row.balancePaisa);
  return result;
}

export async function findSupplierRef(
  database: DbOrTx,
  id: string,
): Promise<{ id: string; code: string; name: string } | undefined> {
  const [row] = await database
    .select({ id: suppliers.id, code: suppliers.code, name: suppliers.name })
    .from(suppliers)
    .where(eq(suppliers.id, id));
  return row;
}

export interface StatementRange {
  readonly supplierId: string;
  readonly scope: BranchScope;
  readonly from: string | undefined;
  readonly to: string | undefined;
}

/** Balance before the range, balance at its end, and the number of entries in it. */
export async function statementTotals(
  database: DbOrTx,
  range: StatementRange,
): Promise<{ openingPaisa: number; closingPaisa: number; total: number }> {
  const before = range.from ? sql`${supplierLedger.businessDate} < ${range.from}` : sql`false`;
  const [row] = await database
    .select({
      openingPaisa:
        sql<number>`coalesce(sum(${signedAmount}) filter (where ${before}), 0)::bigint`.mapWith(
          Number,
        ),
      closingPaisa: sql<number>`coalesce(sum(${signedAmount}), 0)::bigint`.mapWith(Number),
      total: sql<number>`(count(*) filter (where not (${before})))::int`.mapWith(Number),
    })
    .from(supplierLedger)
    .where(
      and(
        eq(supplierLedger.supplierId, range.supplierId),
        scopeCondition(range.scope),
        range.to ? lte(supplierLedger.businessDate, range.to) : undefined,
      ),
    );
  return row ?? { openingPaisa: 0, closingPaisa: 0, total: 0 };
}

/**
 * The entries of the range, oldest first by business date (then in the order they were written),
 * each with the running balance of the statement: a back-dated entry takes its place by date, so
 * the running balance always leads from the opening to the closing balance.
 */
export async function statementEntries(
  database: DbOrTx,
  range: StatementRange,
  window: { limit: number; offset: number },
) {
  const entries = database
    .select({
      id: supplierLedger.id,
      branchId: supplierLedger.branchId,
      businessDate: supplierLedger.businessDate,
      type: supplierLedger.type,
      refType: supplierLedger.refType,
      refId: supplierLedger.refId,
      debitPaisa: supplierLedger.debitPaisa,
      creditPaisa: supplierLedger.creditPaisa,
      note: supplierLedger.note,
      createdAt: supplierLedger.createdAt,
      runningPaisa: sql<number>`(sum(${signedAmount}) over (
        order by ${supplierLedger.businessDate}, ${supplierLedger.createdAt}, ${supplierLedger.id}
      ))::bigint`
        .mapWith(Number)
        .as("running_paisa"),
    })
    .from(supplierLedger)
    .where(
      and(
        eq(supplierLedger.supplierId, range.supplierId),
        scopeCondition(range.scope),
        range.to ? lte(supplierLedger.businessDate, range.to) : undefined,
      ),
    )
    .as("entries");
  return database
    .select({
      id: entries.id,
      branchId: entries.branchId,
      branchCode: branches.code,
      businessDate: entries.businessDate,
      type: entries.type,
      refType: entries.refType,
      refId: entries.refId,
      debitPaisa: entries.debitPaisa,
      creditPaisa: entries.creditPaisa,
      note: entries.note,
      createdAt: entries.createdAt,
      runningPaisa: entries.runningPaisa,
      goodsReceiptNumber: goodsReceipts.number,
      purchaseReturnNumber: purchaseReturns.number,
      supplierPaymentNumber: supplierPayments.number,
    })
    .from(entries)
    .leftJoin(branches, eq(branches.id, entries.branchId))
    .leftJoin(
      goodsReceipts,
      and(eq(entries.refType, "goods_receipt"), eq(goodsReceipts.id, entries.refId)),
    )
    .leftJoin(
      purchaseReturns,
      and(eq(entries.refType, "purchase_return"), eq(purchaseReturns.id, entries.refId)),
    )
    .leftJoin(
      supplierPayments,
      and(eq(entries.refType, "supplier_payment"), eq(supplierPayments.id, entries.refId)),
    )
    .where(range.from ? gte(entries.businessDate, range.from) : undefined)
    .orderBy(asc(entries.businessDate), asc(entries.createdAt), asc(entries.id))
    .limit(window.limit)
    .offset(window.offset);
}

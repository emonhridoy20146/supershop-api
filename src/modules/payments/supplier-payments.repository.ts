import type { SortSpec } from "@supershop/shared";
import {
  and,
  asc,
  desc,
  eq,
  gt,
  gte,
  inArray,
  isNotNull,
  isNull,
  lte,
  sql,
  type SQL,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { DbOrTx, Tx } from "../../db/client";
import {
  branches,
  cashAccounts,
  cheques,
  goodsReceipts,
  purchaseReturns,
  supplierPaymentAllocations,
  supplierPayments,
  suppliers,
  users,
} from "../../db/schema";

export type SupplierPaymentRow = typeof supplierPayments.$inferSelect;
export type CashAccountRow = typeof cashAccounts.$inferSelect;

export async function findCashAccount(database: DbOrTx, id: string) {
  const [row] = await database.select().from(cashAccounts).where(eq(cashAccounts.id, id));
  return row;
}

export async function findSupplier(database: DbOrTx, id: string) {
  const [row] = await database.select().from(suppliers).where(eq(suppliers.id, id));
  return row;
}

export async function findPayment(database: DbOrTx, id: string) {
  const [row] = await database.select().from(supplierPayments).where(eq(supplierPayments.id, id));
  return row;
}

export async function lockPayment(tx: Tx, id: string) {
  const [row] = await tx
    .select()
    .from(supplierPayments)
    .where(eq(supplierPayments.id, id))
    .for("update");
  return row;
}

export async function insertPayment(tx: Tx, row: typeof supplierPayments.$inferInsert) {
  await tx.insert(supplierPayments).values(row);
}

export async function setUnallocated(tx: Tx, id: string, unallocatedPaisa: number) {
  await tx.update(supplierPayments).set({ unallocatedPaisa }).where(eq(supplierPayments.id, id));
}

export async function markVoided(
  tx: Tx,
  id: string,
  values: { voidedAt: Date; voidedBy: string | null; voidReason: string },
) {
  await tx.update(supplierPayments).set(values).where(eq(supplierPayments.id, id));
}

export async function insertAllocations(
  tx: Tx,
  rows: readonly (typeof supplierPaymentAllocations.$inferInsert)[],
) {
  if (rows.length > 0) await tx.insert(supplierPaymentAllocations).values([...rows]);
}

export async function existingAllocationPairs(
  tx: Tx,
  paymentId: string,
  receiptIds: readonly string[],
): Promise<Set<string>> {
  if (receiptIds.length === 0) return new Set();
  const rows = await tx
    .select({ id: supplierPaymentAllocations.goodsReceiptId })
    .from(supplierPaymentAllocations)
    .where(
      and(
        eq(supplierPaymentAllocations.supplierPaymentId, paymentId),
        inArray(supplierPaymentAllocations.goodsReceiptId, [...receiptIds]),
      ),
    );
  return new Set(rows.map((row) => row.id));
}

/** Locks the bills in id order (no deadlock between two payments) and returns them. */
export async function lockReceipts(tx: Tx, ids: readonly string[]) {
  if (ids.length === 0) return [];
  return tx
    .select()
    .from(goodsReceipts)
    .where(inArray(goodsReceipts.id, [...ids]))
    .orderBy(asc(goodsReceipts.id))
    .for("update");
}

/** Σ posted purchase returns and Σ live (not voided) allocations per bill. */
export async function billSettlements(
  database: DbOrTx,
  receiptIds: readonly string[],
): Promise<Map<string, { returnedPaisa: number; paidPaisa: number }>> {
  const result = new Map<string, { returnedPaisa: number; paidPaisa: number }>();
  if (receiptIds.length === 0) return result;
  for (const id of receiptIds) result.set(id, { returnedPaisa: 0, paidPaisa: 0 });
  const returned = await database
    .select({
      id: purchaseReturns.goodsReceiptId,
      total: sql<string>`sum(${purchaseReturns.totalPaisa})::text`,
    })
    .from(purchaseReturns)
    .where(
      and(
        inArray(purchaseReturns.goodsReceiptId, [...receiptIds]),
        eq(purchaseReturns.status, "posted"),
      ),
    )
    .groupBy(purchaseReturns.goodsReceiptId);
  for (const row of returned) {
    const entry = row.id ? result.get(row.id) : undefined;
    if (entry) entry.returnedPaisa = Number(row.total);
  }
  const paid = await database
    .select({
      id: supplierPaymentAllocations.goodsReceiptId,
      total: sql<string>`sum(${supplierPaymentAllocations.amountPaisa})::text`,
    })
    .from(supplierPaymentAllocations)
    .innerJoin(
      supplierPayments,
      eq(supplierPayments.id, supplierPaymentAllocations.supplierPaymentId),
    )
    .where(
      and(
        inArray(supplierPaymentAllocations.goodsReceiptId, [...receiptIds]),
        isNull(supplierPayments.voidedAt),
      ),
    )
    .groupBy(supplierPaymentAllocations.goodsReceiptId);
  for (const row of paid) {
    const entry = result.get(row.id);
    if (entry) entry.paidPaisa = Number(row.total);
  }
  return result;
}

/**
 * Posted bills not fully settled (open = total − returns − live allocations > 0), with the
 * supplier's terms for the due date.
 */
export async function openBills(
  database: DbOrTx,
  filters: {
    supplierId?: string | undefined;
    branchIds: readonly string[] | "all";
    dueTo?: string | undefined;
  },
) {
  const returned = database
    .select({
      receiptId: purchaseReturns.goodsReceiptId,
      total: sql<number>`sum(${purchaseReturns.totalPaisa})`.as("returned_total"),
    })
    .from(purchaseReturns)
    .where(and(eq(purchaseReturns.status, "posted"), isNotNull(purchaseReturns.goodsReceiptId)))
    .groupBy(purchaseReturns.goodsReceiptId)
    .as("returned");
  const paid = database
    .select({
      receiptId: supplierPaymentAllocations.goodsReceiptId,
      total: sql<number>`sum(${supplierPaymentAllocations.amountPaisa})`.as("paid_total"),
    })
    .from(supplierPaymentAllocations)
    .innerJoin(
      supplierPayments,
      eq(supplierPayments.id, supplierPaymentAllocations.supplierPaymentId),
    )
    .where(isNull(supplierPayments.voidedAt))
    .groupBy(supplierPaymentAllocations.goodsReceiptId)
    .as("paid");
  const returnedPaisa = sql<string>`coalesce(${returned.total}, 0)::text`;
  const paidPaisa = sql<string>`coalesce(${paid.total}, 0)::text`;
  const dueDate = sql<string>`(${goodsReceipts.businessDate} + ${suppliers.paymentTermsDays})::text`;
  const where: SQL | undefined = and(
    eq(goodsReceipts.status, "posted"),
    eq(goodsReceipts.consignment, false),
    filters.supplierId ? eq(goodsReceipts.supplierId, filters.supplierId) : undefined,
    filters.branchIds === "all"
      ? undefined
      : filters.branchIds.length === 0
        ? sql`false`
        : inArray(goodsReceipts.branchId, [...filters.branchIds]),
    gt(
      sql`${goodsReceipts.totalPaisa} - coalesce(${returned.total}, 0) - coalesce(${paid.total}, 0)`,
      0,
    ),
    filters.dueTo
      ? lte(
          sql`${goodsReceipts.businessDate} + ${suppliers.paymentTermsDays}`,
          sql`${filters.dueTo}::date`,
        )
      : undefined,
  );
  return database
    .select({
      receipt: {
        id: goodsReceipts.id,
        number: goodsReceipts.number,
        supplierInvoiceNo: goodsReceipts.supplierInvoiceNo,
        businessDate: goodsReceipts.businessDate,
        totalPaisa: goodsReceipts.totalPaisa,
        branchId: goodsReceipts.branchId,
      },
      supplier: { id: suppliers.id, code: suppliers.code, name: suppliers.name },
      branch: { id: branches.id, code: branches.code, name: branches.name },
      dueDate,
      returnedPaisa,
      paidPaisa,
    })
    .from(goodsReceipts)
    .innerJoin(suppliers, eq(suppliers.id, goodsReceipts.supplierId))
    .innerJoin(branches, eq(branches.id, goodsReceipts.branchId))
    .leftJoin(returned, eq(returned.receiptId, goodsReceipts.id))
    .leftJoin(paid, eq(paid.receiptId, goodsReceipts.id))
    .where(where)
    .orderBy(asc(dueDate), asc(goodsReceipts.businessDate), asc(goodsReceipts.id));
}

/** Σ unallocated amounts of live payments per supplier (advances). */
export async function advancesBySupplier(
  database: DbOrTx,
  branchIds: readonly string[] | "all",
): Promise<Map<string, number>> {
  const rows = await database
    .select({
      supplierId: supplierPayments.supplierId,
      total: sql<string>`sum(${supplierPayments.unallocatedPaisa})::text`,
    })
    .from(supplierPayments)
    .where(
      and(
        isNull(supplierPayments.voidedAt),
        gt(supplierPayments.unallocatedPaisa, 0),
        branchIds === "all"
          ? undefined
          : branchIds.length === 0
            ? sql`false`
            : inArray(supplierPayments.branchId, [...branchIds]),
      ),
    )
    .groupBy(supplierPayments.supplierId);
  return new Map(rows.map((row) => [row.supplierId, Number(row.total)]));
}

export async function suppliersByIds(database: DbOrTx, ids: readonly string[]) {
  if (ids.length === 0) return new Map<string, { id: string; code: string; name: string }>();
  const rows = await database
    .select({ id: suppliers.id, code: suppliers.code, name: suppliers.name })
    .from(suppliers)
    .where(inArray(suppliers.id, [...new Set(ids)]));
  return new Map(rows.map((row) => [row.id, row]));
}

// ---------------------------------------------------------------------------------------------
// Views

const creator = alias(users, "creator");
const voider = alias(users, "voider");

export interface PaymentListFilters {
  readonly supplierId?: string | undefined;
  readonly branchIds: readonly string[] | "all";
  readonly method?: SupplierPaymentRow["method"] | undefined;
  readonly state: "all" | "active" | "voided" | "advance";
  readonly from?: string | undefined;
  readonly to?: string | undefined;
  readonly q?: string | undefined;
}

function listWhere(filters: PaymentListFilters): SQL | undefined {
  return and(
    filters.supplierId ? eq(supplierPayments.supplierId, filters.supplierId) : undefined,
    filters.branchIds === "all"
      ? undefined
      : filters.branchIds.length === 0
        ? sql`false`
        : inArray(supplierPayments.branchId, [...filters.branchIds]),
    filters.method ? eq(supplierPayments.method, filters.method) : undefined,
    filters.state === "active" ? isNull(supplierPayments.voidedAt) : undefined,
    filters.state === "voided" ? isNotNull(supplierPayments.voidedAt) : undefined,
    filters.state === "advance"
      ? and(isNull(supplierPayments.voidedAt), gt(supplierPayments.unallocatedPaisa, 0))
      : undefined,
    filters.from ? gte(supplierPayments.businessDate, filters.from) : undefined,
    filters.to ? lte(supplierPayments.businessDate, filters.to) : undefined,
    filters.q
      ? sql`(${supplierPayments.number} ilike ${`%${filters.q}%`} or ${supplierPayments.reference} ilike ${`%${filters.q}%`})`
      : undefined,
  );
}

function viewSelect(database: DbOrTx) {
  return database
    .select({
      payment: supplierPayments,
      supplier: { id: suppliers.id, code: suppliers.code, name: suppliers.name },
      branch: { id: branches.id, code: branches.code, name: branches.name },
      cashAccount: { id: cashAccounts.id, name: cashAccounts.name, type: cashAccounts.type },
      cheque: {
        id: cheques.id,
        bank: cheques.bank,
        number: cheques.number,
        dueDate: cheques.dueDate,
        status: cheques.status,
      },
      creatorName: creator.name,
      voiderName: voider.name,
    })
    .from(supplierPayments)
    .innerJoin(suppliers, eq(suppliers.id, supplierPayments.supplierId))
    .innerJoin(branches, eq(branches.id, supplierPayments.branchId))
    .innerJoin(cashAccounts, eq(cashAccounts.id, supplierPayments.cashAccountId))
    .leftJoin(cheques, eq(cheques.id, supplierPayments.chequeId))
    .leftJoin(creator, eq(creator.id, supplierPayments.createdBy))
    .leftJoin(voider, eq(voider.id, supplierPayments.voidedBy));
}

export type PaymentView = Awaited<ReturnType<typeof viewOf>>[number];

function viewOf(database: DbOrTx, where: SQL | undefined) {
  return viewSelect(database).where(where);
}

const SORT_COLUMNS = {
  businessDate: supplierPayments.businessDate,
  createdAt: supplierPayments.createdAt,
  number: supplierPayments.number,
  amountPaisa: supplierPayments.amountPaisa,
} as const;

export async function listPayments(
  database: DbOrTx,
  filters: PaymentListFilters,
  page: { limit: number; offset: number; sort: SortSpec<keyof typeof SORT_COLUMNS> },
): Promise<{ rows: PaymentView[]; total: number }> {
  const where = listWhere(filters);
  const descending = page.sort.direction === "desc";
  const column = SORT_COLUMNS[page.sort.field];
  const rows = await viewSelect(database)
    .where(where)
    .orderBy(descending ? desc(column) : asc(column), desc(supplierPayments.id))
    .limit(page.limit)
    .offset(page.offset);
  const [count] = await database
    .select({ total: sql<number>`count(*)::int` })
    .from(supplierPayments)
    .where(where);
  return { rows, total: count?.total ?? 0 };
}

export async function paymentView(database: DbOrTx, id: string): Promise<PaymentView | undefined> {
  const [row] = await viewOf(database, eq(supplierPayments.id, id));
  return row;
}

export function allocationsOf(database: DbOrTx, paymentId: string) {
  return database
    .select({
      id: supplierPaymentAllocations.id,
      amountPaisa: supplierPaymentAllocations.amountPaisa,
      createdAt: supplierPaymentAllocations.createdAt,
      receipt: {
        id: goodsReceipts.id,
        number: goodsReceipts.number,
        supplierInvoiceNo: goodsReceipts.supplierInvoiceNo,
      },
    })
    .from(supplierPaymentAllocations)
    .innerJoin(goodsReceipts, eq(goodsReceipts.id, supplierPaymentAllocations.goodsReceiptId))
    .where(eq(supplierPaymentAllocations.supplierPaymentId, paymentId))
    .orderBy(asc(supplierPaymentAllocations.createdAt), asc(supplierPaymentAllocations.id));
}

export async function allocationIdsOf(tx: Tx, paymentId: string): Promise<string[]> {
  const rows = await tx
    .select({ id: supplierPaymentAllocations.id })
    .from(supplierPaymentAllocations)
    .where(eq(supplierPaymentAllocations.supplierPaymentId, paymentId));
  return rows.map((row) => row.id);
}

export async function paymentOfCheque(database: DbOrTx, chequeId: string) {
  const [row] = await database
    .select()
    .from(supplierPayments)
    .where(eq(supplierPayments.chequeId, chequeId));
  return row;
}

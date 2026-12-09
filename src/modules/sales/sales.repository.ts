import { and, asc, desc, eq, gte, inArray, isNotNull, lte, sql } from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import {
  branches,
  coupons,
  customers,
  promotionFunders,
  promotions,
  saleCharges,
  saleInvoices,
  saleItems,
  salePayments,
  salePromotions,
  sales,
  shifts,
  terminals,
  users,
  saleReturns,
  invoiceChainHeads,
} from "../../db/schema";
import { pageWindow } from "../../lib/pagination";
import { soldBefore, soldFrom } from "../reports/report-kit";
import { sellerIdentity } from "../org/seller-identity";

export type SaleRow = typeof sales.$inferSelect;

export async function findAnchor(database: DbOrTx, saleId: string) {
  const [row] = await database.select().from(saleInvoices).where(eq(saleInvoices.saleId, saleId));
  return row;
}

export async function findSale(database: DbOrTx, id: string, soldAt: Date) {
  const [row] = await database
    .select({
      sale: sales,
      branchCode: branches.code,
      branchName: branches.name,
      terminalCode: terminals.code,
      shiftNumber: shifts.number,
      cashierName: users.name,
      customerCode: customers.code,
      customerName: customers.name,
    })
    .from(sales)
    .innerJoin(branches, eq(branches.id, sales.branchId))
    .innerJoin(terminals, eq(terminals.id, sales.terminalId))
    .innerJoin(users, eq(users.id, sales.cashierId))
    .leftJoin(shifts, eq(shifts.id, sales.shiftId))
    .leftJoin(customers, eq(customers.id, sales.customerId))
    .where(and(eq(sales.id, id), eq(sales.soldAt, soldAt)));
  return row;
}

/** A sale is addressed by its id and the partition key it was sold at. */
export interface SaleKey {
  readonly id: string;
  readonly soldAt: Date;
}

function keyParts(keys: readonly SaleKey[]): { ids: string[]; times: Date[] } {
  const times = new Map(keys.map((key) => [key.soldAt.getTime(), key.soldAt]));
  return { ids: keys.map((key) => key.id), times: [...times.values()] };
}

/** Several sales at once, with the names their DTO shows (the list reads a page in one go). */
export function salesByKeys(database: DbOrTx, keys: readonly SaleKey[]) {
  const { ids, times } = keyParts(keys);
  return database
    .select({
      sale: sales,
      branchCode: branches.code,
      branchName: branches.name,
      terminalCode: terminals.code,
      shiftNumber: shifts.number,
      cashierName: users.name,
      customerCode: customers.code,
      customerName: customers.name,
    })
    .from(sales)
    .innerJoin(branches, eq(branches.id, sales.branchId))
    .innerJoin(terminals, eq(terminals.id, sales.terminalId))
    .innerJoin(users, eq(users.id, sales.cashierId))
    .leftJoin(shifts, eq(shifts.id, sales.shiftId))
    .leftJoin(customers, eq(customers.id, sales.customerId))
    .where(and(inArray(sales.id, ids), inArray(sales.soldAt, times)));
}

export function itemsOfSales(database: DbOrTx, keys: readonly SaleKey[]) {
  const { ids, times } = keyParts(keys);
  return database
    .select()
    .from(saleItems)
    .where(and(inArray(saleItems.saleId, ids), inArray(saleItems.soldAt, times)))
    .orderBy(asc(saleItems.saleId), asc(saleItems.lineNo));
}

export function paymentsOfSales(database: DbOrTx, keys: readonly SaleKey[]) {
  const { ids, times } = keyParts(keys);
  return database
    .select()
    .from(salePayments)
    .where(and(inArray(salePayments.saleId, ids), inArray(salePayments.soldAt, times)))
    .orderBy(asc(salePayments.saleId), asc(salePayments.lineNo));
}

export function chargesOfSales(database: DbOrTx, saleIds: readonly string[]) {
  return database
    .select()
    .from(saleCharges)
    .where(inArray(saleCharges.saleId, [...saleIds]))
    .orderBy(asc(saleCharges.saleId), asc(saleCharges.lineNo));
}

export function promotionsOfSales(database: DbOrTx, saleIds: readonly string[]) {
  return database
    .select({
      row: salePromotions,
      name: promotions.name,
      funder: { id: promotionFunders.id, name: promotionFunders.name, kind: promotionFunders.kind },
    })
    .from(salePromotions)
    .innerJoin(promotions, eq(promotions.id, salePromotions.promotionId))
    .leftJoin(promotionFunders, eq(promotionFunders.id, promotions.funderId))
    .where(inArray(salePromotions.saleId, [...saleIds]))
    .orderBy(asc(promotions.name));
}

/** Returns against several sales, oldest first (`SaleDto.returns`). */
export function returnsOfSales(database: DbOrTx, saleIds: readonly string[]) {
  return database
    .select({
      saleId: saleReturns.originalSaleId,
      id: saleReturns.id,
      number: saleReturns.number,
      returnedAt: saleReturns.returnedAt,
      amountPaisa: saleReturns.amountPaisa,
      refundPaisa: saleReturns.refundPaisa,
    })
    .from(saleReturns)
    .where(inArray(saleReturns.originalSaleId, [...saleIds]))
    .orderBy(asc(saleReturns.returnedAt), asc(saleReturns.id));
}

export function itemsOf(database: DbOrTx, saleId: string, soldAt: Date) {
  return database
    .select()
    .from(saleItems)
    .where(and(eq(saleItems.saleId, saleId), eq(saleItems.soldAt, soldAt)))
    .orderBy(asc(saleItems.lineNo));
}

export function paymentsOf(database: DbOrTx, saleId: string, soldAt: Date) {
  return database
    .select()
    .from(salePayments)
    .where(and(eq(salePayments.saleId, saleId), eq(salePayments.soldAt, soldAt)))
    .orderBy(asc(salePayments.lineNo));
}

export function chargesOf(database: DbOrTx, saleId: string) {
  return database
    .select()
    .from(saleCharges)
    .where(eq(saleCharges.saleId, saleId))
    .orderBy(asc(saleCharges.lineNo));
}

/** The BIN on a branch's invoices: its own (unit registration), else its legal entity's (ORG-13). */
export async function branchBin(database: DbOrTx, branchId: string): Promise<string | null> {
  const [row] = await database
    .select({ branchBin: branches.bin })
    .from(branches)
    .where(eq(branches.id, branchId))
    .limit(1);
  return row?.branchBin ?? (await sellerIdentity(database, branchId)).bin;
}

export async function insertSale(tx: Tx, row: typeof sales.$inferInsert): Promise<void> {
  await tx.insert(sales).values(row);
}

export async function insertAnchor(tx: Tx, row: typeof saleInvoices.$inferInsert): Promise<void> {
  await tx.insert(saleInvoices).values(row);
}

export async function insertItems(tx: Tx, rows: (typeof saleItems.$inferInsert)[]): Promise<void> {
  if (rows.length > 0) await tx.insert(saleItems).values(rows);
}

export async function insertPayments(
  tx: Tx,
  rows: (typeof salePayments.$inferInsert)[],
): Promise<void> {
  if (rows.length > 0) await tx.insert(salePayments).values(rows);
}

export async function insertCharges(
  tx: Tx,
  rows: (typeof saleCharges.$inferInsert)[],
): Promise<void> {
  if (rows.length > 0) await tx.insert(saleCharges).values(rows);
}

export async function insertPromotions(
  tx: Tx,
  rows: (typeof salePromotions.$inferInsert)[],
): Promise<void> {
  if (rows.length > 0) await tx.insert(salePromotions).values(rows);
}

export async function couponIdsByCode(database: DbOrTx, codes: readonly string[]) {
  if (codes.length === 0) return new Map<string, string>();
  const rows = await database
    .select({ id: coupons.id, code: coupons.code })
    .from(coupons)
    .where(inArray(coupons.code, [...codes]));
  return new Map(rows.map((row) => [row.code, row.id]));
}

export async function countCouponUse(tx: Tx, couponIds: readonly string[]): Promise<void> {
  if (couponIds.length === 0) return;
  await tx
    .update(coupons)
    .set({ usedCount: sql`${coupons.usedCount} + 1`, updatedAt: new Date() })
    .where(inArray(coupons.id, [...couponIds]));
}

export async function listSales(
  database: DbOrTx,
  filters: {
    readonly from?: string | undefined;
    readonly to?: string | undefined;
    readonly status: "completed" | "voided" | "all";
    readonly terminalId?: string | undefined;
    readonly cashierId?: string | undefined;
    readonly customerId?: string | undefined;
    readonly shiftId?: string | undefined;
    readonly variantId?: string | undefined;
    readonly needsReview?: boolean | undefined;
    readonly q?: string | undefined;
    readonly branchIds: readonly string[] | "all";
    readonly branchId?: string | undefined;
  },
  page: {
    readonly page: number;
    readonly pageSize: number;
    readonly sort: { readonly field: "soldAt" | "totalPaisa"; readonly direction: "asc" | "desc" };
  },
) {
  const where = and(
    filters.from ? gte(sales.businessDate, filters.from) : undefined,
    filters.from ? soldFrom(sql`${sales.soldAt}`, filters.from) : undefined,
    filters.to ? lte(sales.businessDate, filters.to) : undefined,
    filters.to ? soldBefore(sql`${sales.soldAt}`, filters.to) : undefined,
    filters.status === "all" ? undefined : eq(sales.status, filters.status),
    filters.terminalId ? eq(sales.terminalId, filters.terminalId) : undefined,
    filters.cashierId ? eq(sales.cashierId, filters.cashierId) : undefined,
    filters.customerId ? eq(sales.customerId, filters.customerId) : undefined,
    filters.shiftId ? eq(sales.shiftId, filters.shiftId) : undefined,
    filters.variantId
      ? sql`exists (select 1 from sale_items si where si.sale_id = ${sales.id}
          and si.sold_at = ${sales.soldAt} and si.variant_id = ${filters.variantId}::uuid)`
      : undefined,
    filters.needsReview === undefined ? undefined : eq(sales.needsReview, filters.needsReview),
    filters.q
      ? sql`${sales.invoiceNo} ilike ${`%${filters.q.replace(/[\\%_]/g, "")}%`}`
      : undefined,
    filters.branchId ? eq(sales.branchId, filters.branchId) : undefined,
    filters.branchIds === "all"
      ? undefined
      : filters.branchIds.length === 0
        ? sql`false`
        : inArray(sales.branchId, [...filters.branchIds]),
  );
  const column = page.sort.field === "soldAt" ? sales.soldAt : sales.totalPaisa;
  const { limit, offset } = pageWindow(page);
  const [rows, [count]] = await Promise.all([
    database
      .select({ id: sales.id, soldAt: sales.soldAt })
      .from(sales)
      .where(where)
      .orderBy(page.sort.direction === "asc" ? asc(column) : desc(column), asc(sales.id))
      .limit(limit)
      .offset(offset),
    database
      .select({ total: sql<number>`count(*)::int` })
      .from(sales)
      .where(where),
  ]);
  return { rows, total: count?.total ?? 0 };
}

/** POS-28: the review fields are the only ones a posted sale lets change (SS003). */
export async function markReviewed(
  tx: Tx,
  id: string,
  soldAt: Date,
  reviewNotes: Record<string, unknown>,
): Promise<void> {
  await tx
    .update(sales)
    .set({ needsReview: false, reviewNotes })
    .where(and(eq(sales.id, id), eq(sales.soldAt, soldAt)));
}

export async function lockSaleRow(tx: Tx, id: string, soldAt: Date) {
  const [row] = await tx
    .select()
    .from(sales)
    .where(and(eq(sales.id, id), eq(sales.soldAt, soldAt)))
    .for("update");
  return row;
}

// ---------------------------------------------------------------------------------------------
// Invoice chain (VAT-20)

/** The counter's chain head, created at the genesis hash, locked until the transaction ends. */
export async function lockChainHead(tx: Tx, terminalId: string, genesis: string) {
  await tx
    .insert(invoiceChainHeads)
    .values({ terminalId, lastSeq: 0, lastHash: genesis })
    .onConflictDoNothing();
  const [row] = await tx
    .select()
    .from(invoiceChainHeads)
    .where(eq(invoiceChainHeads.terminalId, terminalId))
    .for("update");
  return row;
}

export async function advanceChainHead(
  tx: Tx,
  terminalId: string,
  lastSeq: number,
  lastHash: string,
): Promise<void> {
  await tx
    .update(invoiceChainHeads)
    .set({ lastSeq, lastHash, updatedAt: new Date() })
    .where(eq(invoiceChainHeads.terminalId, terminalId));
}

/** A counter's chained invoices in order, with what each hash covers. */
export function chainOf(database: DbOrTx, terminalId: string) {
  return database
    .select({
      seq: saleInvoices.chainSeq,
      invoiceNo: saleInvoices.invoiceNo,
      saleId: saleInvoices.saleId,
      soldAt: saleInvoices.soldAt,
      branchId: saleInvoices.branchId,
      terminalId: saleInvoices.terminalId,
      prevHash: saleInvoices.prevHash,
      hash: saleInvoices.hash,
      totalPaisa: sales.totalPaisa,
      vatPaisa: sales.vatPaisa,
      pricingHash: sales.pricingHash,
    })
    .from(saleInvoices)
    .innerJoin(sales, and(eq(sales.id, saleInvoices.saleId), eq(sales.soldAt, saleInvoices.soldAt)))
    .where(and(eq(saleInvoices.terminalId, terminalId), isNotNull(saleInvoices.chainSeq)))
    .orderBy(asc(saleInvoices.chainSeq));
}

export async function findChainHead(database: DbOrTx, terminalId: string) {
  const [row] = await database
    .select()
    .from(invoiceChainHeads)
    .where(eq(invoiceChainHeads.terminalId, terminalId));
  return row;
}

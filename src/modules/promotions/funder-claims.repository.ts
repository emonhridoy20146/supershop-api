/**
 * PRC-15 / PRC-16 / PRC-19 (D-192): queries for funder claims. A funded source line is one of:
 * a counted sale promotion's funded share, a return's give-back of it, a bank reward-point
 * payment, or a refund of one. A line already on a claim is never offered again.
 */
import type { FunderClaimLineSource, FunderClaimSource } from "@supershop/shared";
import { and, asc, eq, gte, inArray, lte, notExists, sql, type SQL } from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import {
  accounts,
  funderClaimLines,
  funderClaimReceipts,
  funderClaims,
  journalLines,
  promotions,
  salePayments,
  salePromotions,
  saleReturnPromotions,
  saleReturnRefunds,
  saleReturns,
  sales,
} from "../../db/schema";

export interface FundedLine {
  readonly source: FunderClaimLineSource;
  readonly sourceId: string;
  readonly sourceKey: string;
  readonly funderSource: FunderClaimSource;
  readonly funderId: string;
  readonly promotionId: string | null;
  readonly businessDate: string;
  readonly documentNumber: string;
  readonly cardBin: string | null;
  readonly amountPaisa: number;
}

export interface FundedFilter {
  readonly branchId: string;
  readonly source?: FunderClaimSource | undefined;
  readonly funderId?: string | undefined;
  readonly from?: string | undefined;
  readonly to: string;
}

function unclaimed(source: FunderClaimLineSource, sourceId: SQL, sourceKey: SQL) {
  return notExists(
    sql`(select 1 from ${funderClaimLines} where ${funderClaimLines.source} = ${source}
      and ${funderClaimLines.sourceId} = ${sourceId} and ${funderClaimLines.sourceKey} = ${sourceKey})`,
  );
}

function dateRange(
  column: typeof sales.businessDate | typeof saleReturns.businessDate,
  filter: FundedFilter,
): SQL[] {
  return [...(filter.from === undefined ? [] : [gte(column, filter.from)]), lte(column, filter.to)];
}

function funderMatch(filter: FundedFilter): SQL[] {
  return [
    ...(filter.source === undefined ? [] : [eq(promotions.fundingSource, filter.source)]),
    ...(filter.funderId === undefined ? [] : [eq(promotions.funderId, filter.funderId)]),
  ];
}

async function promotionLines(database: DbOrTx, filter: FundedFilter): Promise<FundedLine[]> {
  const rows = await database
    .select({
      saleId: salePromotions.saleId,
      promotionId: salePromotions.promotionId,
      funderSource: promotions.fundingSource,
      funderId: promotions.funderId,
      businessDate: sales.businessDate,
      number: sales.invoiceNo,
      amount: salePromotions.fundedPaisa,
    })
    .from(salePromotions)
    .innerJoin(
      sales,
      and(eq(sales.id, salePromotions.saleId), eq(sales.soldAt, salePromotions.saleSoldAt)),
    )
    .innerJoin(promotions, eq(promotions.id, salePromotions.promotionId))
    .where(
      and(
        eq(sales.branchId, filter.branchId),
        eq(salePromotions.isCounted, true),
        sql`${salePromotions.fundedPaisa} > 0`,
        sql`${promotions.fundingSource} <> 'shop'`,
        sql`${promotions.funderId} is not null`,
        ...funderMatch(filter),
        ...dateRange(sales.businessDate, filter),
        unclaimed(
          "sale_promotion",
          sql`${salePromotions.saleId}`,
          sql`${salePromotions.promotionId}::text`,
        ),
      ),
    )
    .orderBy(asc(sales.businessDate), asc(sales.invoiceNo));
  return rows.flatMap((row) =>
    row.funderSource === "shop" || row.funderId === null
      ? []
      : [
          {
            source: "sale_promotion" as const,
            sourceId: row.saleId,
            sourceKey: row.promotionId,
            funderSource: row.funderSource,
            funderId: row.funderId,
            promotionId: row.promotionId,
            businessDate: row.businessDate,
            documentNumber: row.number,
            cardBin: null,
            amountPaisa: row.amount,
          },
        ],
  );
}

async function returnLines(database: DbOrTx, filter: FundedFilter): Promise<FundedLine[]> {
  const rows = await database
    .select({
      returnId: saleReturnPromotions.saleReturnId,
      promotionId: saleReturnPromotions.promotionId,
      funderSource: promotions.fundingSource,
      funderId: promotions.funderId,
      businessDate: saleReturns.businessDate,
      number: saleReturns.number,
      amount: saleReturnPromotions.fundedPaisa,
    })
    .from(saleReturnPromotions)
    .innerJoin(saleReturns, eq(saleReturns.id, saleReturnPromotions.saleReturnId))
    .innerJoin(promotions, eq(promotions.id, saleReturnPromotions.promotionId))
    .where(
      and(
        eq(saleReturns.branchId, filter.branchId),
        sql`${promotions.fundingSource} <> 'shop'`,
        sql`${promotions.funderId} is not null`,
        ...funderMatch(filter),
        ...dateRange(saleReturns.businessDate, filter),
        unclaimed(
          "return_promotion",
          sql`${saleReturnPromotions.saleReturnId}`,
          sql`${saleReturnPromotions.promotionId}::text`,
        ),
      ),
    )
    .orderBy(asc(saleReturns.businessDate), asc(saleReturns.number));
  return rows.flatMap((row) =>
    row.funderSource === "shop" || row.funderId === null
      ? []
      : [
          {
            source: "return_promotion" as const,
            sourceId: row.returnId,
            sourceKey: row.promotionId,
            funderSource: row.funderSource,
            funderId: row.funderId,
            promotionId: row.promotionId,
            businessDate: row.businessDate,
            documentNumber: row.number,
            cardBin: null,
            amountPaisa: -row.amount,
          },
        ],
  );
}

async function pointsLines(database: DbOrTx, filter: FundedFilter): Promise<FundedLine[]> {
  if (filter.source !== undefined && filter.source !== "bank") return [];
  const rows = await database
    .select({
      saleId: salePayments.saleId,
      lineNo: salePayments.lineNo,
      funderId: salePayments.funderId,
      cardBin: salePayments.cardBin,
      businessDate: sales.businessDate,
      number: sales.invoiceNo,
      amount: salePayments.amountPaisa,
    })
    .from(salePayments)
    .innerJoin(sales, and(eq(sales.id, salePayments.saleId), eq(sales.soldAt, salePayments.soldAt)))
    .where(
      and(
        eq(sales.branchId, filter.branchId),
        eq(salePayments.method, "bank_points"),
        sql`${sales.status} <> 'voided'`,
        filter.funderId === undefined
          ? sql`${salePayments.funderId} is not null`
          : eq(salePayments.funderId, filter.funderId),
        ...dateRange(sales.businessDate, filter),
        unclaimed("bank_points", sql`${salePayments.saleId}`, sql`${salePayments.lineNo}::text`),
      ),
    )
    .orderBy(asc(sales.businessDate), asc(sales.invoiceNo));
  return rows.flatMap((row) =>
    row.funderId === null
      ? []
      : [
          {
            source: "bank_points" as const,
            sourceId: row.saleId,
            sourceKey: String(row.lineNo),
            funderSource: "bank" as const,
            funderId: row.funderId,
            promotionId: null,
            businessDate: row.businessDate,
            documentNumber: row.number,
            cardBin: row.cardBin,
            amountPaisa: row.amount,
          },
        ],
  );
}

/** Reward points given back to the card: owed back to the bank of the original redemption. */
async function pointsRefundLines(database: DbOrTx, filter: FundedFilter): Promise<FundedLine[]> {
  if (filter.source !== undefined && filter.source !== "bank") return [];
  const bank = sql<string | null>`(select ${salePayments.funderId} from ${salePayments}
    where ${salePayments.saleId} = ${saleReturns.originalSaleId}
      and ${salePayments.soldAt} = ${saleReturns.originalSoldAt}
      and ${salePayments.method} = 'bank_points' and ${salePayments.funderId} is not null
    order by ${salePayments.lineNo} limit 1)`;
  const rows = await database
    .select({
      returnId: saleReturns.id,
      refundId: saleReturnRefunds.id,
      funderId: bank,
      businessDate: saleReturns.businessDate,
      number: saleReturns.number,
      amount: saleReturnRefunds.amountPaisa,
    })
    .from(saleReturnRefunds)
    .innerJoin(saleReturns, eq(saleReturns.id, saleReturnRefunds.saleReturnId))
    .where(
      and(
        eq(saleReturns.branchId, filter.branchId),
        eq(saleReturnRefunds.method, "bank_points"),
        eq(saleReturnRefunds.refundTo, "original_method"),
        filter.funderId === undefined
          ? sql`${bank} is not null`
          : sql`${bank} = ${filter.funderId}`,
        ...dateRange(saleReturns.businessDate, filter),
        unclaimed("bank_points_refund", sql`${saleReturns.id}`, sql`${saleReturnRefunds.id}::text`),
      ),
    )
    .orderBy(asc(saleReturns.businessDate), asc(saleReturns.number));
  return rows.flatMap((row) =>
    row.funderId === null
      ? []
      : [
          {
            source: "bank_points_refund" as const,
            sourceId: row.returnId,
            sourceKey: row.refundId,
            funderSource: "bank" as const,
            funderId: row.funderId,
            promotionId: null,
            businessDate: row.businessDate,
            documentNumber: row.number,
            cardBin: null,
            amountPaisa: -row.amount,
          },
        ],
  );
}

/** Every funded line of a branch not yet claimed, by date. */
export async function fundedLines(database: DbOrTx, filter: FundedFilter): Promise<FundedLine[]> {
  const parts = await Promise.all([
    promotionLines(database, filter),
    returnLines(database, filter),
    pointsLines(database, filter),
    pointsRefundLines(database, filter),
  ]);
  return parts
    .flat()
    .sort(
      (a, b) =>
        a.businessDate.localeCompare(b.businessDate) ||
        a.documentNumber.localeCompare(b.documentNumber),
    );
}

export type ClaimRow = typeof funderClaims.$inferSelect;

export async function findClaim(database: DbOrTx, id: string): Promise<ClaimRow | undefined> {
  const [row] = await database.select().from(funderClaims).where(eq(funderClaims.id, id));
  return row;
}

export async function lockClaim(tx: Tx, id: string): Promise<ClaimRow | undefined> {
  const [row] = await tx.select().from(funderClaims).where(eq(funderClaims.id, id)).for("update");
  return row;
}

export async function claimBySupplierClaim(
  tx: Tx,
  supplierClaimId: string,
): Promise<ClaimRow | undefined> {
  const [row] = await tx
    .select()
    .from(funderClaims)
    .where(eq(funderClaims.supplierClaimId, supplierClaimId))
    .for("update");
  return row;
}

export async function insertClaim(
  tx: Tx,
  row: typeof funderClaims.$inferInsert,
  lines: readonly (typeof funderClaimLines.$inferInsert)[],
): Promise<void> {
  await tx.insert(funderClaims).values(row);
  await tx.insert(funderClaimLines).values([...lines]);
}

export async function updateClaim(
  tx: Tx,
  id: string,
  changes: Partial<typeof funderClaims.$inferInsert>,
): Promise<void> {
  await tx
    .update(funderClaims)
    .set({ ...changes, updatedAt: new Date() })
    .where(eq(funderClaims.id, id));
}

export async function linesOf(database: DbOrTx, claimId: string) {
  return database
    .select({
      lineNo: funderClaimLines.lineNo,
      source: funderClaimLines.source,
      businessDate: funderClaimLines.businessDate,
      documentNumber: funderClaimLines.documentNumber,
      promotionId: funderClaimLines.promotionId,
      promotionName: promotions.name,
      cardBin: funderClaimLines.cardBin,
      amountPaisa: funderClaimLines.amountPaisa,
    })
    .from(funderClaimLines)
    .leftJoin(promotions, eq(promotions.id, funderClaimLines.promotionId))
    .where(eq(funderClaimLines.claimId, claimId))
    .orderBy(asc(funderClaimLines.lineNo));
}

export async function lineCounts(
  database: DbOrTx,
  claimIds: readonly string[],
): Promise<Map<string, number>> {
  if (claimIds.length === 0) return new Map();
  const rows = await database
    .select({ claimId: funderClaimLines.claimId, count: sql<number>`count(*)::int` })
    .from(funderClaimLines)
    .where(inArray(funderClaimLines.claimId, [...claimIds]))
    .groupBy(funderClaimLines.claimId);
  return new Map(rows.map((row) => [row.claimId, row.count]));
}

export async function receiptsOf(database: DbOrTx, claimId: string) {
  return database
    .select()
    .from(funderClaimReceipts)
    .where(eq(funderClaimReceipts.claimId, claimId))
    .orderBy(asc(funderClaimReceipts.createdAt));
}

export async function insertReceipt(
  tx: Tx,
  row: typeof funderClaimReceipts.$inferInsert,
): Promise<void> {
  await tx.insert(funderClaimReceipts).values(row);
}

export async function receiptExists(database: DbOrTx, id: string) {
  const [row] = await database
    .select()
    .from(funderClaimReceipts)
    .where(eq(funderClaimReceipts.id, id));
  return row;
}

/** Open and closed claims of a branch, by funder, for the reconciliation. */
export async function claimTotals(database: DbOrTx, branchId: string) {
  return database
    .select({
      source: funderClaims.source,
      funderId: funderClaims.funderId,
      claimed: sql<string>`sum(${funderClaims.claimedPaisa})::text`,
      received: sql<string>`sum(${funderClaims.receivedPaisa})::text`,
      writtenOff: sql<string>`sum(${funderClaims.writtenOffPaisa})::text`,
    })
    .from(funderClaims)
    .where(eq(funderClaims.branchId, branchId))
    .groupBy(funderClaims.source, funderClaims.funderId);
}

/** The funder receivable account's balance at a branch. */
export async function receivableBalance(database: DbOrTx, branchId: string): Promise<number> {
  const [row] = await database
    .select({
      balance: sql<string>`coalesce(sum(${journalLines.debitPaisa} - ${journalLines.creditPaisa}), 0)::text`,
    })
    .from(journalLines)
    .innerJoin(accounts, eq(accounts.id, journalLines.accountId))
    .where(and(eq(accounts.systemKey, "funder_receivable"), eq(journalLines.branchId, branchId)));
  return Number(row?.balance ?? 0);
}

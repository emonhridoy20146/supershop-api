import {
  addPaisa,
  businessDateEnd,
  businessDateStart,
  MFS_VERIFY_METHODS,
  paisa,
  type SortSpec,
} from "@supershop/shared";
import { and, eq, gte, inArray, isNotNull, isNull, lt, sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { DbOrTx, Tx } from "../../db/client";
import {
  branches,
  customerPayments,
  salePayments,
  sales,
  storedValueTransactions,
  users,
} from "../../db/schema";

const saleVerifier = alias(users, "sale_verifier");
const paymentVerifier = alias(users, "payment_verifier");
const storedValueVerifier = alias(users, "stored_value_verifier");

export interface MfsFilters {
  readonly branchIds: readonly string[] | "all";
  readonly method?: (typeof MFS_VERIFY_METHODS)[number] | undefined;
  readonly status: "unverified" | "verified" | "all";
  readonly from?: string | undefined;
  readonly to?: string | undefined;
}

export interface MfsRow {
  readonly source: "sale" | "customer_payment" | "stored_value";
  readonly id: string;
  readonly soldAt: Date | null;
  readonly documentId: string;
  readonly documentNumber: string | null;
  readonly branch: { id: string; code: string; name: string };
  readonly method: (typeof MFS_VERIFY_METHODS)[number];
  readonly amountPaisa: number;
  readonly reference: string | null;
  readonly at: Date;
  readonly verifiedAt: Date | null;
  readonly verifiedBy: { id: string; name: string } | null;
}

function branchCondition(
  column:
    | typeof sales.branchId
    | typeof customerPayments.branchId
    | typeof storedValueTransactions.branchId,
  ids: readonly string[] | "all",
) {
  if (ids === "all") return undefined;
  if (ids.length === 0) return sql`false`;
  return inArray(column, [...ids]);
}

async function saleRows(database: DbOrTx, filters: MfsFilters, extra?: SQL) {
  const where = and(
    inArray(salePayments.method, [...MFS_VERIFY_METHODS]),
    branchCondition(sales.branchId, filters.branchIds),
    filters.method ? eq(salePayments.method, filters.method) : undefined,
    filters.status === "unverified" ? isNull(salePayments.verifiedAt) : undefined,
    filters.status === "verified" ? isNotNull(salePayments.verifiedAt) : undefined,
    filters.from ? gte(salePayments.soldAt, businessDateStart(filters.from)) : undefined,
    filters.to ? lt(salePayments.soldAt, businessDateEnd(filters.to)) : undefined,
    extra,
  );
  const rows = await database
    .select({
      id: salePayments.id,
      soldAt: salePayments.soldAt,
      saleId: salePayments.saleId,
      invoiceNo: sales.invoiceNo,
      branch: { id: branches.id, code: branches.code, name: branches.name },
      method: salePayments.method,
      amountPaisa: salePayments.amountPaisa,
      reference: salePayments.reference,
      verifiedAt: salePayments.verifiedAt,
      verifiedById: salePayments.verifiedBy,
      verifierName: saleVerifier.name,
    })
    .from(salePayments)
    .innerJoin(sales, and(eq(sales.id, salePayments.saleId), eq(sales.soldAt, salePayments.soldAt)))
    .innerJoin(branches, eq(branches.id, sales.branchId))
    .leftJoin(saleVerifier, eq(saleVerifier.id, salePayments.verifiedBy))
    .where(where);
  return rows.map((row): MfsRow => ({
    source: "sale",
    id: row.id,
    soldAt: row.soldAt,
    documentId: row.saleId,
    documentNumber: row.invoiceNo,
    branch: row.branch,
    method: row.method as MfsRow["method"],
    amountPaisa: row.amountPaisa,
    reference: row.reference,
    at: row.soldAt,
    verifiedAt: row.verifiedAt,
    verifiedBy: row.verifiedById ? { id: row.verifiedById, name: row.verifierName ?? "" } : null,
  }));
}

async function collectionRows(database: DbOrTx, filters: MfsFilters, extra?: SQL) {
  const where = and(
    inArray(customerPayments.method, [...MFS_VERIFY_METHODS]),
    branchCondition(customerPayments.branchId, filters.branchIds),
    filters.method ? eq(customerPayments.method, filters.method) : undefined,
    filters.status === "unverified" ? isNull(customerPayments.verifiedAt) : undefined,
    filters.status === "verified" ? isNotNull(customerPayments.verifiedAt) : undefined,
    filters.from ? gte(customerPayments.businessDate, filters.from) : undefined,
    filters.to ? sql`${customerPayments.businessDate} <= ${filters.to}::date` : undefined,
    extra,
  );
  const rows = await database
    .select({
      payment: customerPayments,
      branch: { id: branches.id, code: branches.code, name: branches.name },
      verifierName: paymentVerifier.name,
    })
    .from(customerPayments)
    .innerJoin(branches, eq(branches.id, customerPayments.branchId))
    .leftJoin(paymentVerifier, eq(paymentVerifier.id, customerPayments.verifiedBy))
    .where(where);
  return rows.map(({ payment, branch, verifierName }): MfsRow => ({
    source: "customer_payment",
    id: payment.id,
    soldAt: null,
    documentId: payment.id,
    documentNumber: payment.number,
    branch,
    method: payment.method as MfsRow["method"],
    amountPaisa: payment.amountPaisa,
    reference: payment.reference,
    at: payment.createdAt,
    verifiedAt: payment.verifiedAt,
    verifiedBy: payment.verifiedBy ? { id: payment.verifiedBy, name: verifierName ?? "" } : null,
  }));
}

/** D-169: gift cards sold and wallets topped up by MFS or QR (money in only). */
async function storedValueRows(database: DbOrTx, filters: MfsFilters, extra?: SQL) {
  const t = storedValueTransactions;
  const where = and(
    inArray(t.kind, ["gift_card_sale", "wallet_topup"]),
    inArray(t.method, [...MFS_VERIFY_METHODS]),
    branchCondition(t.branchId, filters.branchIds),
    filters.method ? eq(t.method, filters.method) : undefined,
    filters.status === "unverified" ? isNull(t.verifiedAt) : undefined,
    filters.status === "verified" ? isNotNull(t.verifiedAt) : undefined,
    filters.from ? gte(t.businessDate, filters.from) : undefined,
    filters.to ? sql`${t.businessDate} <= ${filters.to}::date` : undefined,
    extra,
  );
  const rows = await database
    .select({
      doc: t,
      branch: { id: branches.id, code: branches.code, name: branches.name },
      verifierName: storedValueVerifier.name,
    })
    .from(t)
    .innerJoin(branches, eq(branches.id, t.branchId))
    .leftJoin(storedValueVerifier, eq(storedValueVerifier.id, t.verifiedBy))
    .where(where);
  return rows.map(({ doc, branch, verifierName }): MfsRow => ({
    source: "stored_value",
    id: doc.id,
    soldAt: null,
    documentId: doc.id,
    documentNumber: doc.number,
    branch,
    method: doc.method as MfsRow["method"],
    amountPaisa: doc.amountPaisa,
    reference: doc.reference,
    at: doc.createdAt,
    verifiedAt: doc.verifiedAt,
    verifiedBy: doc.verifiedBy ? { id: doc.verifiedBy, name: verifierName ?? "" } : null,
  }));
}

/** Both sources, sorted and paged in memory (a statement period is a few thousand rows). */
export async function listMfs(
  database: DbOrTx,
  filters: MfsFilters,
  page: { limit: number; offset: number; sort: SortSpec<"at" | "amountPaisa"> },
): Promise<{ rows: MfsRow[]; total: number; totalPaisa: number }> {
  const all = [
    ...(await saleRows(database, filters)),
    ...(await collectionRows(database, filters)),
    ...(await storedValueRows(database, filters)),
  ];
  const sign = page.sort.direction === "desc" ? -1 : 1;
  all.sort((a, b) => {
    const diff =
      page.sort.field === "at" ? a.at.getTime() - b.at.getTime() : a.amountPaisa - b.amountPaisa;
    return sign * diff || a.id.localeCompare(b.id);
  });
  const totalPaisa = addPaisa(...all.map((row) => paisa(row.amountPaisa)));
  return { rows: all.slice(page.offset, page.offset + page.limit), total: all.length, totalPaisa };
}

/** Locks the sale payments (by id and partition key) and customer payments to verify. */
export async function lockSalePayments(tx: Tx, keys: readonly { id: string; soldAt: Date }[]) {
  if (keys.length === 0) return [];
  const conditions = keys.map((key) =>
    and(eq(salePayments.id, key.id), eq(salePayments.soldAt, key.soldAt)),
  );
  return tx
    .select({ payment: salePayments, branchId: sales.branchId })
    .from(salePayments)
    .innerJoin(sales, and(eq(sales.id, salePayments.saleId), eq(sales.soldAt, salePayments.soldAt)))
    .where(
      sql.join(
        conditions.map((c) => sql`(${c})`),
        sql` or `,
      ),
    )
    .for("update", { of: salePayments });
}

export async function lockCustomerPayments(tx: Tx, ids: readonly string[]) {
  if (ids.length === 0) return [];
  return tx
    .select()
    .from(customerPayments)
    .where(inArray(customerPayments.id, [...ids]))
    .for("update");
}

export async function lockStoredValue(tx: Tx, ids: readonly string[]) {
  if (ids.length === 0) return [];
  return tx
    .select()
    .from(storedValueTransactions)
    .where(
      and(
        inArray(storedValueTransactions.id, [...ids]),
        inArray(storedValueTransactions.kind, ["gift_card_sale", "wallet_topup"]),
      ),
    )
    .for("update");
}

export async function markStoredValueVerified(
  tx: Tx,
  ids: readonly string[],
  values: { verifiedAt: Date; verifiedBy: string },
) {
  if (ids.length === 0) return;
  await tx
    .update(storedValueTransactions)
    .set(values)
    .where(inArray(storedValueTransactions.id, [...ids]));
}

export async function markSalePaymentsVerified(
  tx: Tx,
  keys: readonly { id: string; soldAt: Date }[],
  values: { verifiedAt: Date; verifiedBy: string },
) {
  for (const key of keys) {
    await tx
      .update(salePayments)
      .set(values)
      .where(and(eq(salePayments.id, key.id), eq(salePayments.soldAt, key.soldAt)));
  }
}

export async function markCustomerPaymentsVerified(
  tx: Tx,
  ids: readonly string[],
  values: { verifiedAt: Date; verifiedBy: string },
) {
  if (ids.length === 0) return;
  await tx
    .update(customerPayments)
    .set(values)
    .where(inArray(customerPayments.id, [...ids]));
}

/** PAY-04: unverified MFS takings of the branches on one business date. */
export async function unverifiedOn(
  database: DbOrTx,
  branchIds: readonly string[],
  date: string,
): Promise<{ count: number; amountPaisa: number }> {
  const filters: MfsFilters = { branchIds, status: "unverified", from: date, to: date };
  const parts = await Promise.all([
    saleRows(database, filters),
    collectionRows(database, filters),
    storedValueRows(database, filters),
  ]);
  const rows = parts.flat();
  return {
    count: rows.length,
    amountPaisa: addPaisa(...rows.map((row) => paisa(row.amountPaisa))),
  };
}

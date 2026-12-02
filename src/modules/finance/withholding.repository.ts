import type { WithholdingType } from "@supershop/shared";
import {
  and,
  asc,
  count,
  desc,
  eq,
  gte,
  inArray,
  isNotNull,
  isNull,
  lte,
  type SQL,
} from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import { supplierPayments, withholdingRules, withholdings } from "../../db/schema";
import { pageWindow } from "../../lib/pagination";

export type WithholdingRuleRow = typeof withholdingRules.$inferSelect;
export type WithholdingRow = typeof withholdings.$inferSelect;

export async function findRule(database: DbOrTx, id: string) {
  const [row] = await database.select().from(withholdingRules).where(eq(withholdingRules.id, id));
  return row;
}

export async function rulesById(database: DbOrTx, ids: readonly string[]) {
  if (ids.length === 0) return [];
  return database
    .select()
    .from(withholdingRules)
    .where(inArray(withholdingRules.id, [...new Set(ids)]));
}

export async function insertRule(tx: Tx, row: typeof withholdingRules.$inferInsert) {
  await tx.insert(withholdingRules).values(row);
}

export async function updateRule(
  tx: Tx,
  id: string,
  changes: Partial<typeof withholdingRules.$inferInsert>,
) {
  await tx
    .update(withholdingRules)
    .set({ ...changes, updatedAt: new Date() })
    .where(eq(withholdingRules.id, id));
}

export function listRules(
  database: DbOrTx,
  filters: { type?: WithholdingType | undefined; status: "active" | "inactive" | "all" },
) {
  return database
    .select()
    .from(withholdingRules)
    .where(
      and(
        filters.type ? eq(withholdingRules.type, filters.type) : undefined,
        filters.status === "all"
          ? undefined
          : eq(withholdingRules.isActive, filters.status === "active"),
      ),
    )
    .orderBy(asc(withholdingRules.type), asc(withholdingRules.name));
}

export async function insertWithholding(tx: Tx, row: typeof withholdings.$inferInsert) {
  await tx.insert(withholdings).values(row);
}

export function ofPayment(database: DbOrTx, supplierPaymentId: string) {
  return database
    .select()
    .from(withholdings)
    .where(eq(withholdings.supplierPaymentId, supplierPaymentId))
    .orderBy(asc(withholdings.type));
}

export async function lockMany(tx: Tx, ids: readonly string[]) {
  return tx
    .select()
    .from(withholdings)
    .where(inArray(withholdings.id, [...ids]))
    .orderBy(asc(withholdings.id))
    .for("update");
}

export async function markDeposited(
  tx: Tx,
  ids: readonly string[],
  values: { depositedOn: string; challanNo: string },
) {
  await tx
    .update(withholdings)
    .set(values)
    .where(inArray(withholdings.id, [...ids]));
}

export async function markVoided(tx: Tx, supplierPaymentId: string) {
  await tx
    .update(withholdings)
    .set({ voidedAt: new Date() })
    .where(eq(withholdings.supplierPaymentId, supplierPaymentId));
}

export function byIds(database: DbOrTx, ids: readonly string[]) {
  return database
    .select()
    .from(withholdings)
    .where(inArray(withholdings.id, [...ids]))
    .orderBy(asc(withholdings.id));
}

export async function findWithholding(database: DbOrTx, id: string) {
  const [row] = await database.select().from(withholdings).where(eq(withholdings.id, id));
  return row;
}

export async function paymentNumbers(database: DbOrTx, ids: readonly (string | null)[]) {
  const wanted = ids.filter((id): id is string => id !== null);
  if (wanted.length === 0) return new Map<string, string>();
  const rows = await database
    .select({ id: supplierPayments.id, number: supplierPayments.number })
    .from(supplierPayments)
    .where(inArray(supplierPayments.id, [...new Set(wanted)]));
  return new Map(rows.map((row) => [row.id, row.number]));
}

export async function listWithholdings(
  database: DbOrTx,
  filters: {
    scope: ReadonlySet<string> | "all";
    type?: WithholdingType | undefined;
    supplierId?: string | undefined;
    branchId?: string | undefined;
    status: "due" | "deposited" | "all";
    from?: string | undefined;
    to?: string | undefined;
  },
  page: {
    page: number;
    pageSize: number;
    sort: { field: "businessDate" | "depositDueOn"; direction: "asc" | "desc" };
  },
) {
  const conditions: (SQL | undefined)[] = [isNull(withholdings.voidedAt)];
  if (filters.scope !== "all") {
    if (filters.scope.size === 0) return { rows: [], total: 0 };
    conditions.push(inArray(withholdings.branchId, [...filters.scope]));
  }
  if (filters.type) conditions.push(eq(withholdings.type, filters.type));
  if (filters.supplierId) conditions.push(eq(withholdings.supplierId, filters.supplierId));
  if (filters.branchId) conditions.push(eq(withholdings.branchId, filters.branchId));
  if (filters.status === "due") conditions.push(isNull(withholdings.depositedOn));
  if (filters.status === "deposited") conditions.push(isNotNull(withholdings.depositedOn));
  if (filters.from) conditions.push(gte(withholdings.businessDate, filters.from));
  if (filters.to) conditions.push(lte(withholdings.businessDate, filters.to));
  const where = and(...conditions);
  const column =
    page.sort.field === "depositDueOn" ? withholdings.depositDueOn : withholdings.businessDate;
  const direction = page.sort.direction === "asc" ? asc : desc;
  const { limit, offset } = pageWindow(page);
  const [rows, [total]] = await Promise.all([
    database
      .select()
      .from(withholdings)
      .where(where)
      .orderBy(direction(column), asc(withholdings.id))
      .limit(limit)
      .offset(offset),
    database.select({ n: count() }).from(withholdings).where(where),
  ]);
  return { rows, total: total?.n ?? 0 };
}

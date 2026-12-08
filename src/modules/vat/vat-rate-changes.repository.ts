import { and, desc, eq, gte, inArray, lt, sql, type SQL } from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import { products, users, vatRateChanges } from "../../db/schema";
import { pageWindow } from "../../lib/pagination";

export type VatRateChangeRow = typeof vatRateChanges.$inferSelect;

export interface VatRateChangeView {
  readonly change: VatRateChangeRow;
  readonly productName: string;
  /** Names of everyone the change refers to, by user id. */
  readonly names: ReadonlyMap<string, string>;
}

function peopleOf(rows: readonly VatRateChangeRow[]): string[] {
  const ids = new Set<string>();
  for (const row of rows) {
    for (const person of [
      row.createdBy,
      row.vatApprovedBy,
      row.financeApprovedBy,
      row.rejectedBy,
      row.cancelledBy,
    ]) {
      if (person) ids.add(person);
    }
  }
  return [...ids];
}

async function viewsOf(
  database: DbOrTx,
  rows: readonly VatRateChangeRow[],
): Promise<VatRateChangeView[]> {
  if (rows.length === 0) return [];
  const productIds = [...new Set(rows.map((row) => row.productId))];
  const people = peopleOf(rows);
  const [productRows, userRows] = await Promise.all([
    database
      .select({ id: products.id, name: products.name })
      .from(products)
      .where(inArray(products.id, productIds)),
    people.length === 0
      ? Promise.resolve([])
      : database
          .select({ id: users.id, name: users.name })
          .from(users)
          .where(inArray(users.id, people)),
  ]);
  const productName = new Map(productRows.map((row) => [row.id, row.name]));
  const names = new Map(userRows.map((row) => [row.id, row.name]));
  return rows.map((change) => ({
    change,
    productName: productName.get(change.productId) ?? "Unknown product",
    names,
  }));
}

export async function findView(
  database: DbOrTx,
  id: string,
): Promise<VatRateChangeView | undefined> {
  const rows = await database.select().from(vatRateChanges).where(eq(vatRateChanges.id, id));
  const [view] = await viewsOf(database, rows);
  return view;
}

export async function findChange(
  database: DbOrTx,
  id: string,
): Promise<VatRateChangeRow | undefined> {
  const [row] = await database.select().from(vatRateChanges).where(eq(vatRateChanges.id, id));
  return row;
}

export async function lockChange(tx: Tx, id: string): Promise<VatRateChangeRow | undefined> {
  const [row] = await tx
    .select()
    .from(vatRateChanges)
    .where(eq(vatRateChanges.id, id))
    .for("update");
  return row;
}

export async function pendingFor(
  database: DbOrTx,
  productId: string,
): Promise<VatRateChangeRow | undefined> {
  const [row] = await database
    .select()
    .from(vatRateChanges)
    .where(and(eq(vatRateChanges.productId, productId), eq(vatRateChanges.status, "pending")));
  return row;
}

export async function insertChange(
  tx: Tx,
  row: typeof vatRateChanges.$inferInsert,
): Promise<VatRateChangeRow> {
  const [change] = await tx.insert(vatRateChanges).values(row).returning();
  if (!change) throw new Error("VAT-rate change insert returned nothing");
  return change;
}

export async function updateChange(
  tx: Tx,
  id: string,
  values: Partial<typeof vatRateChanges.$inferInsert>,
): Promise<VatRateChangeRow> {
  const [change] = await tx
    .update(vatRateChanges)
    .set(values)
    .where(eq(vatRateChanges.id, id))
    .returning();
  if (!change) throw new Error("VAT-rate change update returned nothing");
  return change;
}

export interface VatRateChangeFilters {
  readonly productId?: string | undefined;
  readonly status?: VatRateChangeRow["status"] | undefined;
  readonly from?: Date | undefined;
  readonly before?: Date | undefined;
}

export async function listChanges(
  database: DbOrTx,
  filters: VatRateChangeFilters,
  page: { page: number; pageSize: number },
): Promise<{ rows: VatRateChangeView[]; total: number }> {
  const conditions: (SQL | undefined)[] = [];
  if (filters.productId) conditions.push(eq(vatRateChanges.productId, filters.productId));
  if (filters.status) conditions.push(eq(vatRateChanges.status, filters.status));
  if (filters.from) conditions.push(gte(vatRateChanges.createdAt, filters.from));
  if (filters.before) conditions.push(lt(vatRateChanges.createdAt, filters.before));
  const where = and(...conditions);
  const { limit, offset } = pageWindow(page);
  const [rows, totals] = await Promise.all([
    database
      .select()
      .from(vatRateChanges)
      .where(where)
      .orderBy(desc(vatRateChanges.createdAt), desc(vatRateChanges.id))
      .limit(limit)
      .offset(offset),
    database
      .select({ count: sql<number>`count(*)::int` })
      .from(vatRateChanges)
      .where(where),
  ]);
  return { rows: await viewsOf(database, rows), total: totals[0]?.count ?? 0 };
}

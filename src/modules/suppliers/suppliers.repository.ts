import { and, asc, desc, eq, ilike, or, sql, type SQL } from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import { supplierAccounts, suppliers } from "../../db/schema";
import { likePattern, pageWindow } from "../../lib/pagination";

export type SupplierRow = typeof suppliers.$inferSelect;
export type SupplierAccountRow = typeof supplierAccounts.$inferSelect;

export async function findSupplier(database: DbOrTx, id: string): Promise<SupplierRow | undefined> {
  const [row] = await database.select().from(suppliers).where(eq(suppliers.id, id));
  return row;
}

/** Locks the supplier until the transaction ends: its edits and account changes run one at a time. */
export async function lockSupplier(tx: Tx, id: string): Promise<SupplierRow | undefined> {
  const [row] = await tx.select().from(suppliers).where(eq(suppliers.id, id)).for("update");
  return row;
}

export async function isCodeTaken(database: DbOrTx, code: string): Promise<boolean> {
  const [row] = await database
    .select({ id: suppliers.id })
    .from(suppliers)
    .where(eq(suppliers.code, code));
  return row !== undefined;
}

/**
 * The highest number among generated codes (`S00012` → 12), 0 when there is none. The caller
 * first takes the code lock, so two creates cannot read the same maximum.
 */
export async function lockAndReadMaxCodeNumber(tx: Tx): Promise<number> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('suppliers.code', 0))`);
  const [row] = await tx
    .select({
      max: sql<number>`coalesce(max(substring(${suppliers.code} from 2)::bigint), 0)`.mapWith(
        Number,
      ),
    })
    .from(suppliers)
    .where(sql`${suppliers.code} ~ '^S[0-9]{5,11}$'`);
  return row?.max ?? 0;
}

export async function insertSupplier(
  tx: Tx,
  row: typeof suppliers.$inferInsert,
): Promise<SupplierRow> {
  const [supplier] = await tx.insert(suppliers).values(row).returning();
  if (!supplier) throw new Error("supplier insert returned nothing");
  return supplier;
}

export async function updateSupplier(
  tx: Tx,
  id: string,
  values: Partial<typeof suppliers.$inferInsert>,
): Promise<SupplierRow> {
  const [supplier] = await tx.update(suppliers).set(values).where(eq(suppliers.id, id)).returning();
  if (!supplier) throw new Error("supplier update returned nothing");
  return supplier;
}

export async function listSuppliers(
  database: DbOrTx,
  filters: { status: "active" | "inactive" | "all"; q?: string | undefined },
  page: {
    page: number;
    pageSize: number;
    sort: { field: "code" | "name" | "createdAt"; direction: "asc" | "desc" };
  },
): Promise<{ rows: SupplierRow[]; total: number }> {
  const conditions: (SQL | undefined)[] = [];
  if (filters.status !== "all") {
    conditions.push(eq(suppliers.isActive, filters.status === "active"));
  }
  if (filters.q) {
    // Phones are stored as national digits; a search typed as 01712-345678 still matches.
    const digits = filters.q.replace(/\D/g, "");
    conditions.push(
      or(
        ilike(suppliers.name, likePattern(filters.q)),
        ilike(suppliers.code, likePattern(filters.q)),
        digits.length >= 3 ? ilike(suppliers.phone, likePattern(digits)) : undefined,
      ),
    );
  }
  const where = and(...conditions);
  const column = { code: suppliers.code, name: suppliers.name, createdAt: suppliers.createdAt }[
    page.sort.field
  ];
  const direction = page.sort.direction === "asc" ? asc : desc;
  const { limit, offset } = pageWindow(page);
  const [rows, total] = await Promise.all([
    database
      .select()
      .from(suppliers)
      .where(where)
      .orderBy(direction(column), direction(suppliers.id))
      .limit(limit)
      .offset(offset),
    database.$count(suppliers, where),
  ]);
  return { rows, total };
}

// ---------------------------------------------------------------------------------------------
// Payout accounts

/** Every account of the supplier: the default first, then active ones, oldest first. */
export function listAccounts(database: DbOrTx, supplierId: string): Promise<SupplierAccountRow[]> {
  return database
    .select()
    .from(supplierAccounts)
    .where(eq(supplierAccounts.supplierId, supplierId))
    .orderBy(
      desc(supplierAccounts.isActive),
      desc(supplierAccounts.isDefault),
      asc(supplierAccounts.createdAt),
      asc(supplierAccounts.id),
    );
}

export async function findAccount(
  database: DbOrTx,
  id: string,
): Promise<SupplierAccountRow | undefined> {
  const [row] = await database.select().from(supplierAccounts).where(eq(supplierAccounts.id, id));
  return row;
}

export async function insertAccounts(
  tx: Tx,
  rows: (typeof supplierAccounts.$inferInsert)[],
): Promise<SupplierAccountRow[]> {
  if (rows.length === 0) return [];
  return tx.insert(supplierAccounts).values(rows).returning();
}

export async function updateAccount(
  tx: Tx,
  id: string,
  values: Partial<typeof supplierAccounts.$inferInsert>,
): Promise<SupplierAccountRow> {
  const [row] = await tx
    .update(supplierAccounts)
    .set(values)
    .where(eq(supplierAccounts.id, id))
    .returning();
  if (!row) throw new Error("supplier account update returned nothing");
  return row;
}

/** Takes the default flag off the supplier's current default account, if there is one. */
export async function clearDefaultAccount(
  tx: Tx,
  supplierId: string,
  stamp: { updatedAt: Date; updatedBy: string },
): Promise<void> {
  await tx
    .update(supplierAccounts)
    .set({ isDefault: false, ...stamp })
    .where(
      and(
        eq(supplierAccounts.supplierId, supplierId),
        eq(supplierAccounts.isDefault, true),
        eq(supplierAccounts.isActive, true),
      ),
    );
}

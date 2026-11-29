import { and, asc, desc, eq, ilike, ne, or, type SQL } from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import { products, units, variantPacks } from "../../db/schema";
import { likePattern, pageWindow } from "../../lib/pagination";

export type UnitRow = typeof units.$inferSelect;

export async function findUnit(database: DbOrTx, id: string): Promise<UnitRow | undefined> {
  const [row] = await database.select().from(units).where(eq(units.id, id));
  return row;
}

export async function lockUnit(tx: Tx, id: string): Promise<UnitRow | undefined> {
  const [row] = await tx.select().from(units).where(eq(units.id, id)).for("update");
  return row;
}

/** Reads the unit and keeps it from being deactivated until the transaction ends. */
export async function findUnitShared(tx: Tx, id: string): Promise<UnitRow | undefined> {
  const [row] = await tx.select().from(units).where(eq(units.id, id)).for("share");
  return row;
}

export function allUnits(database: DbOrTx): Promise<UnitRow[]> {
  return database.select().from(units).orderBy(asc(units.code));
}

export async function isCodeTaken(database: DbOrTx, code: string): Promise<boolean> {
  const [row] = await database.select({ id: units.id }).from(units).where(eq(units.code, code));
  return row !== undefined;
}

export async function insertUnit(tx: Tx, row: typeof units.$inferInsert): Promise<UnitRow> {
  const [unit] = await tx.insert(units).values(row).returning();
  if (!unit) throw new Error("unit insert returned nothing");
  return unit;
}

export async function updateUnit(
  tx: Tx,
  id: string,
  values: Partial<typeof units.$inferInsert>,
): Promise<UnitRow> {
  const [unit] = await tx.update(units).set(values).where(eq(units.id, id)).returning();
  if (!unit) throw new Error("unit update returned nothing");
  return unit;
}

/** Where a unit is still in use: base unit of products that are not blocked, and active packs. */
export async function usage(
  database: DbOrTx,
  unitId: string,
): Promise<{ activeProducts: number; activePacks: number }> {
  const [activeProducts, activePacks] = await Promise.all([
    database.$count(products, and(eq(products.baseUnitId, unitId), ne(products.status, "blocked"))),
    database.$count(
      variantPacks,
      and(eq(variantPacks.unitId, unitId), eq(variantPacks.isActive, true)),
    ),
  ]);
  return { activeProducts, activePacks };
}

export async function listUnits(
  database: DbOrTx,
  filters: { status: "active" | "inactive" | "all"; q?: string | undefined },
  page: {
    page: number;
    pageSize: number;
    sort: { field: "code" | "name"; direction: "asc" | "desc" };
  },
) {
  const conditions: (SQL | undefined)[] = [];
  if (filters.status !== "all") conditions.push(eq(units.isActive, filters.status === "active"));
  if (filters.q) {
    conditions.push(
      or(ilike(units.name, likePattern(filters.q)), ilike(units.code, likePattern(filters.q))),
    );
  }
  const where = and(...conditions);
  const column = page.sort.field === "code" ? units.code : units.name;
  const direction = page.sort.direction === "asc" ? asc : desc;
  const { limit, offset } = pageWindow(page);
  const [rows, total] = await Promise.all([
    database
      .select()
      .from(units)
      .where(where)
      .orderBy(direction(column), direction(units.id))
      .limit(limit)
      .offset(offset),
    database.$count(units, where),
  ]);
  return { rows, total };
}

import { and, asc, eq, ne, sql } from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import { locations, stockLevels } from "../../db/schema";

export type LocationRow = typeof locations.$inferSelect;

export async function findLocation(database: DbOrTx, id: string): Promise<LocationRow | undefined> {
  const [row] = await database.select().from(locations).where(eq(locations.id, id));
  return row;
}

export function listLocations(
  database: DbOrTx,
  filters: { branchIds: readonly string[] | "all"; status: "active" | "inactive" | "all" },
): Promise<LocationRow[]> {
  return database
    .select()
    .from(locations)
    .where(
      and(
        filters.branchIds === "all"
          ? undefined
          : filters.branchIds.length === 0
            ? sql`false`
            : sql`${locations.branchId} in ${filters.branchIds}`,
        filters.status === "all" ? undefined : eq(locations.isActive, filters.status === "active"),
      ),
    )
    .orderBy(asc(locations.branchId), asc(locations.code), asc(locations.id));
}

export async function isCodeTaken(
  database: DbOrTx,
  branchId: string,
  code: string,
): Promise<boolean> {
  const [row] = await database
    .select({ id: locations.id })
    .from(locations)
    .where(and(eq(locations.branchId, branchId), eq(locations.code, code)));
  return row !== undefined;
}

export async function insertLocation(
  tx: Tx,
  row: typeof locations.$inferInsert,
): Promise<LocationRow> {
  const [location] = await tx.insert(locations).values(row).returning();
  if (!location) throw new Error("location insert returned nothing");
  return location;
}

export async function updateLocation(
  tx: Tx,
  id: string,
  values: Partial<typeof locations.$inferInsert>,
): Promise<LocationRow> {
  const [location] = await tx.update(locations).set(values).where(eq(locations.id, id)).returning();
  if (!location) throw new Error("location update returned nothing");
  return location;
}

/** Takes the default flag off the branch's other locations (one default per branch). */
export async function clearDefault(tx: Tx, branchId: string, exceptId: string): Promise<void> {
  await tx
    .update(locations)
    .set({ isDefault: false, updatedAt: new Date() })
    .where(
      and(
        eq(locations.branchId, branchId),
        eq(locations.isDefault, true),
        ne(locations.id, exceptId),
      ),
    );
}

export async function hasStock(database: DbOrTx, locationId: string): Promise<boolean> {
  const [row] = await database
    .select({ id: stockLevels.id })
    .from(stockLevels)
    .where(and(eq(stockLevels.locationId, locationId), ne(stockLevels.qtyMilli, 0)))
    .limit(1);
  return row !== undefined;
}

/** The branch's default location: where sales take stock from and receipts put it. */
export async function defaultLocation(
  database: DbOrTx,
  branchId: string,
): Promise<LocationRow | undefined> {
  const [row] = await database
    .select()
    .from(locations)
    .where(and(eq(locations.branchId, branchId), eq(locations.isDefault, true)));
  return row;
}

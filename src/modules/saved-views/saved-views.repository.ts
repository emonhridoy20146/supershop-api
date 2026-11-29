import { and, asc, eq, or, sql } from "drizzle-orm";
import type { DbOrTx } from "../../db/client";
import { savedViews, users } from "../../db/schema";

export type SavedViewRow = typeof savedViews.$inferSelect;

/** The user's own views of a screen and the views colleagues share on it. */
export function listForScreen(database: DbOrTx, userId: string, screen: string) {
  return database
    .select({ view: savedViews, ownerName: users.name })
    .from(savedViews)
    .innerJoin(users, eq(users.id, savedViews.userId))
    .where(
      and(
        eq(savedViews.screen, screen),
        or(
          eq(savedViews.userId, userId),
          and(eq(savedViews.isShared, true), eq(users.isActive, true)),
        ),
      ),
    )
    .orderBy(asc(sql`lower(${savedViews.name})`), asc(savedViews.id));
}

export async function findView(database: DbOrTx, id: string) {
  const [row] = await database
    .select({ view: savedViews, ownerName: users.name })
    .from(savedViews)
    .innerJoin(users, eq(users.id, savedViews.userId))
    .where(eq(savedViews.id, id));
  return row;
}

export function countOwn(database: DbOrTx, userId: string, screen: string): Promise<number> {
  return database.$count(
    savedViews,
    and(eq(savedViews.userId, userId), eq(savedViews.screen, screen)),
  );
}

export async function insertView(database: DbOrTx, row: typeof savedViews.$inferInsert) {
  await database.insert(savedViews).values(row);
}

export async function updateView(
  database: DbOrTx,
  id: string,
  values: Partial<typeof savedViews.$inferInsert>,
): Promise<void> {
  await database.update(savedViews).set(values).where(eq(savedViews.id, id));
}

export async function deleteView(database: DbOrTx, id: string): Promise<void> {
  await database.delete(savedViews).where(eq(savedViews.id, id));
}

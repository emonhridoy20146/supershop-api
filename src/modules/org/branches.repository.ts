import { asc, inArray } from "drizzle-orm";
import type { DbOrTx } from "../../db/client";
import { branches } from "../../db/schema";

export type BranchRow = typeof branches.$inferSelect;

export function findBranches(database: DbOrTx, ids: readonly string[]): Promise<BranchRow[]> {
  if (ids.length === 0) return Promise.resolve([]);
  return database
    .select()
    .from(branches)
    .where(inArray(branches.id, [...ids]))
    .orderBy(asc(branches.code));
}

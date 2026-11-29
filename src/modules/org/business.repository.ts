import { eq } from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import { business } from "../../db/schema";

export type BusinessRow = typeof business.$inferSelect;

export async function findBusiness(database: DbOrTx): Promise<BusinessRow | undefined> {
  const [row] = await database.select().from(business).limit(1);
  return row;
}

export async function updateBusiness(
  tx: Tx,
  id: string,
  values: Partial<typeof business.$inferInsert>,
): Promise<BusinessRow> {
  const [row] = await tx.update(business).set(values).where(eq(business.id, id)).returning();
  if (!row) throw new Error("business update returned nothing");
  return row;
}

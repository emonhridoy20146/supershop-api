import { and, asc, eq } from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import { files } from "../../db/schema";

export type FileRow = typeof files.$inferSelect;

export async function findFile(database: DbOrTx, id: string): Promise<FileRow | undefined> {
  const [row] = await database.select().from(files).where(eq(files.id, id));
  return row;
}

export async function findPublicByKey(database: DbOrTx, key: string): Promise<FileRow | undefined> {
  const [row] = await database
    .select()
    .from(files)
    .where(and(eq(files.storageKey, key), eq(files.visibility, "public")));
  return row;
}

/** The files attached to an entity, oldest first. */
export async function ownedBy(
  database: DbOrTx,
  ownerType: string,
  ownerId: string,
): Promise<FileRow[]> {
  return database
    .select()
    .from(files)
    .where(and(eq(files.ownerType, ownerType), eq(files.ownerId, ownerId)))
    .orderBy(asc(files.createdAt), asc(files.id));
}

export async function insertFile(tx: Tx, row: typeof files.$inferInsert): Promise<FileRow> {
  const [file] = await tx.insert(files).values(row).returning();
  if (!file) throw new Error("file insert returned nothing");
  return file;
}

export async function setOwner(
  tx: Tx,
  id: string,
  ownerType: string,
  ownerId: string,
): Promise<void> {
  await tx.update(files).set({ ownerType, ownerId, updatedAt: new Date() }).where(eq(files.id, id));
}

/** Frees a file from the given owner (the file itself is kept). */
export async function clearOwner(
  tx: Tx,
  id: string,
  ownerType: string,
  ownerId: string,
): Promise<void> {
  await tx
    .update(files)
    .set({ ownerType: null, ownerId: null, updatedAt: new Date() })
    .where(and(eq(files.id, id), eq(files.ownerType, ownerType), eq(files.ownerId, ownerId)));
}

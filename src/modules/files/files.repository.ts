import { eq } from "drizzle-orm";
import type { DbOrTx } from "../../db/client";
import { files } from "../../db/schema";

export type FileRow = typeof files.$inferSelect;

export async function findFile(database: DbOrTx, id: string): Promise<FileRow | undefined> {
  const [row] = await database.select().from(files).where(eq(files.id, id));
  return row;
}

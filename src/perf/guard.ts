import { sql } from "drizzle-orm";
import { env } from "../config/env";
import { db } from "../db/client";

/** The performance tools write and read only a database named like `supershop_perf` (D-242). */
const PERF_SUFFIX = "_perf";

/** Refuses production and any database whose name does not end in `_perf`. */
export async function assertPerfDatabase(): Promise<string> {
  if (env.NODE_ENV === "production") {
    throw new Error("The performance tools never run in production");
  }
  const result = await db.execute<{ name: string }>(sql`select current_database() as name`);
  const name = result.rows[0]?.name ?? "";
  if (!name.endsWith(PERF_SUFFIX)) {
    throw new Error(
      `Point DATABASE_URL at a database whose name ends in ${PERF_SUFFIX} (now ${name})`,
    );
  }
  return name;
}

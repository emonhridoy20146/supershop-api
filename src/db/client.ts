import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import { env } from "../config/env";
import { logger } from "../lib/logger";
import * as schema from "./schema/index";

export const pool = new pg.Pool({
  connectionString: env.DATABASE_URL,
  max: env.DATABASE_POOL_MAX,
  application_name: "supershop-api",
});

// An idle client can fail (network blip, server restart); without a listener this would crash
// the process. The pool discards the client and the next query gets a fresh one.
pool.on("error", (err) => {
  logger.error({ err }, "idle database client failed");
});

export const db = drizzle(pool, { schema, casing: "snake_case" });
export type Db = typeof db;
/** Transaction handle type; services accept `Db | Tx` so they compose inside transactions. */
export type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
export type DbOrTx = Db | Tx;

export async function closeDatabase(): Promise<void> {
  await pool.end();
}

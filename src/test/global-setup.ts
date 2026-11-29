import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import { runMigrations } from "../db/migrate";
import * as schema from "../db/schema";
import { syncPermissions } from "../db/permission-catalogue";

/**
 * Runs once per `vitest run`: creates the test database if needed, wipes it, and applies every
 * migration from scratch, so each run starts from the same schema as production.
 */
export default async function globalSetup(): Promise<void> {
  const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
  if (!TEST_DATABASE_URL) throw new Error("TEST_DATABASE_URL is not set (see vitest.config.ts)");
  const url = new URL(TEST_DATABASE_URL);
  const name = url.pathname.replace(/^\//, "");
  if (!/^[a-z0-9_]+_test$/.test(name)) {
    throw new Error(`Refusing to reset "${name}": the test database name must end in _test`);
  }

  const admin = new URL(TEST_DATABASE_URL);
  admin.pathname = "/postgres";
  const adminClient = new pg.Client({ connectionString: admin.toString() });
  await adminClient.connect();
  try {
    const exists = await adminClient.query("select 1 from pg_database where datname = $1", [name]);
    if (exists.rowCount === 0) await adminClient.query(`create database "${name}"`);
  } finally {
    await adminClient.end();
  }

  const client = new pg.Client({ connectionString: TEST_DATABASE_URL });
  await client.connect();
  try {
    await client.query("drop schema if exists drizzle cascade");
    await client.query("drop schema if exists public cascade");
    await client.query("create schema public");
  } finally {
    await client.end();
  }

  await runMigrations(TEST_DATABASE_URL);

  // The permission catalogue is reference data (like an enum): every test needs it.
  const pool = new pg.Pool({ connectionString: TEST_DATABASE_URL, max: 1 });
  try {
    await syncPermissions(drizzle(pool, { schema, casing: "snake_case" }));
  } finally {
    await pool.end();
  }
}

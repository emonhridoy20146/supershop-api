import { fileURLToPath, pathToFileURL } from "node:url";
import { sql } from "drizzle-orm";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import { syncCatalogue } from "./permission-catalogue";
import * as schema from "./schema/index";
import {
  PARTITION_MONTHS_AHEAD,
  PARTITION_MONTHS_BACK,
  PARTITIONED_TABLES,
} from "./partitioned-tables";

export const MIGRATIONS_FOLDER = fileURLToPath(new URL("./migrations", import.meta.url));

/** Creates missing monthly partitions for every partitioned table; returns how many were made. */
export async function ensurePartitions(database: Pick<NodePgDatabase, "execute">): Promise<number> {
  let created = 0;
  for (const table of PARTITIONED_TABLES) {
    const result = await database.execute<{ created: number }>(
      sql`select ensure_monthly_partitions(${table}::regclass, ${PARTITION_MONTHS_BACK}, ${PARTITION_MONTHS_AHEAD}) as created`,
    );
    created += Number(result.rows[0]?.created ?? 0);
  }
  return created;
}

/**
 * Seals plain sensitive HR values left from before migration 0168 (D-232) and plain customer
 * numbers, addresses and claim bank details from before 0175 (D-244). The sealing module needs
 * the environment's key, so it loads only when such rows exist.
 */
async function sealLegacyIfAny(database: NodePgDatabase<typeof schema>): Promise<void> {
  const result = await database.execute<{ n: number }>(sql`select
    (select count(*) from employees where bank_account_no is not null or mfs_number is not null)
    + (select count(*) from salary_components where amount_paisa is not null)
    + (select count(*) from attendance where lat is not null or lng is not null)
    + (select count(*) from customers where phone is not null)
    + (select count(*) from customer_addresses
        where line is not null or area is not null or lat is not null or lng is not null)
    + (select count(*) from credit_transfer_claims
        where bank_name is not null or reference is not null) as n`);
  if (Number(result.rows[0]?.n ?? 0) === 0) return;
  const { sealLegacyColumns } = await import("./seal-legacy");
  await database.transaction((tx) => sealLegacyColumns(tx));
}

/** Applies pending migrations (each run is one transaction), then tops up partitions. */
export async function runMigrations(connectionString: string): Promise<void> {
  const pool = new pg.Pool({ connectionString, max: 1, application_name: "supershop-migrate" });
  try {
    const database = drizzle(pool, { schema, casing: "snake_case" });
    await migrate(database, { migrationsFolder: MIGRATIONS_FOLDER });
    await ensurePartitions(database);
    // New permission keys and system roles of this release (seed does the same).
    await database.transaction((tx) => syncCatalogue(tx));
    await sealLegacyIfAny(database);
  } finally {
    await pool.end();
  }
}

const invokedDirectly = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (invokedDirectly) {
  const url = process.env.DATABASE_URL;
  if (!url) {
    console.error("DATABASE_URL is not set");
    process.exit(1);
  }
  runMigrations(url).then(
    () => console.warn("Migrations applied."),
    (error: unknown) => {
      console.error("Migration failed:", error);
      process.exit(1);
    },
  );
}

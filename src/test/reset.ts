import { sql } from "drizzle-orm";
import { db } from "../db/client";

/**
 * Empties every application table so each test file starts clean (docs/09 §2: "tables truncated
 * between files"). Keeps the permission catalogue (reference data) and the migration history,
 * and restarts the audit hash chain.
 */
export async function resetDatabase(): Promise<void> {
  const result = await db.execute<{ name: string }>(sql`
    select c.relname as name
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public'
      and c.relkind in ('r', 'p')
      and not c.relispartition
      and c.relname <> 'permissions'
    order by c.relname`);
  const tables = result.rows.map((row) => sql.identifier(row.name));
  // The ledgers refuse TRUNCATE (migration 0007); only this test helper switches the guards off,
  // for its own transaction.
  await db.transaction(async (tx) => {
    await tx.execute(sql`set local session_replication_role = replica`);
    if (tables.length > 0) {
      await tx.execute(sql`truncate table ${sql.join(tables, sql`, `)} restart identity cascade`);
    }
    await tx.execute(
      sql`insert into audit_chain_head (id, last_seq, last_hash) values (1, 0, repeat('0', 64))`,
    );
  });
}

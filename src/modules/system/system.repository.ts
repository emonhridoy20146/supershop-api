/**
 * Queries for the master data export (ADM-03) and the system health page (ADM-05), D-229.
 * Table names come only from `MASTER_DATA_TABLES` (a fixed list) and are quoted as identifiers.
 */
import { JOB_NAMES, type BackupKind, type BackupRunInput } from "@supershop/shared";
import { and, desc, eq, inArray, ne, sql } from "drizzle-orm";
import type { DbOrTx } from "../../db/client";
import { backupRuns, branches, terminals } from "../../db/schema";
import { newId } from "../../lib/ids";

export type BackupRunRow = typeof backupRuns.$inferSelect;

export interface TableShape {
  readonly columns: readonly string[];
  readonly key: readonly string[];
}

/** Columns (in table order) and primary-key columns of each named table. */
export async function tableShapes(
  database: DbOrTx,
  tables: readonly string[],
): Promise<Map<string, TableShape>> {
  const list = sql.join(
    tables.map((table) => sql`${table}`),
    sql`, `,
  );
  const result = await database.execute<{ table_name: string; columns: string[]; key: string[] }>(
    sql`
    select c.table_name,
      array_agg(c.column_name::text order by c.ordinal_position) as columns,
      coalesce((
        select array_agg(a.attname::text order by array_position(i.indkey, a.attnum))
        from pg_index i
        join pg_attribute a on a.attrelid = i.indrelid and a.attnum = any(i.indkey)
        where i.indrelid = format('public.%I', c.table_name)::regclass and i.indisprimary
      ), '{}') as key
    from information_schema.columns c
    where c.table_schema = 'public' and c.table_name in (${list})
    group by c.table_name`,
  );
  return new Map(
    result.rows.map((row) => [row.table_name, { columns: row.columns, key: row.key }]),
  );
}

/** Exact row count of each named table. */
export async function tableRowCounts(
  database: DbOrTx,
  tables: readonly string[],
): Promise<Map<string, number>> {
  const counts = sql.join(
    tables.map(
      (table) => sql`select ${table}::text as t, count(*)::text as n from ${sql.identifier(table)}`,
    ),
    sql` union all `,
  );
  const result = await database.execute<{ t: string; n: string }>(counts);
  return new Map(result.rows.map((row) => [row.t, Number(row.n)]));
}

/** Every row of a table, the given columns only, in primary-key order. */
export async function tableRows(
  database: DbOrTx,
  table: string,
  shape: TableShape,
): Promise<Record<string, unknown>[]> {
  const columns = sql.join(
    shape.columns.map((column) => sql.identifier(column)),
    sql`, `,
  );
  const order =
    shape.key.length > 0
      ? sql` order by ${sql.join(
          shape.key.map((column) => sql.identifier(column)),
          sql`, `,
        )}`
      : sql``;
  const result = await database.execute<Record<string, unknown>>(
    sql`select ${columns} from ${sql.identifier(table)}${order}`,
  );
  return result.rows;
}

// Health ----------------------------------------------------------------------------------------

export async function databaseFacts(database: DbOrTx): Promise<{ sizeBytes: number }> {
  const result = await database.execute<{ size: string }>(
    sql`select pg_database_size(current_database())::text as size`,
  );
  return { sizeBytes: Number(result.rows[0]?.size ?? 0) };
}

/** The migration journal; null when this database role may not read it. */
export async function migrationJournal(
  database: DbOrTx,
): Promise<{ applied: number; lastAt: Date | null } | null> {
  const readable = await database.execute<{ ok: boolean }>(sql`
    select to_regclass('drizzle.__drizzle_migrations') is not null
      and has_table_privilege('drizzle.__drizzle_migrations', 'select') as ok`);
  if (!readable.rows[0]?.ok) return null;
  const result = await database.execute<{ applied: string; last_at: string | null }>(sql`
    select count(*)::text as applied, max(created_at)::text as last_at
    from drizzle.__drizzle_migrations`);
  const row = result.rows[0];
  return {
    applied: Number(row?.applied ?? 0),
    lastAt: row?.last_at ? new Date(Number(row.last_at)) : null,
  };
}

export interface JobRunState {
  readonly job: string;
  readonly lastStartedAt: Date | null;
  readonly lastStatus: string | null;
  readonly lastFinishedAt: Date | null;
  readonly failedSince: number;
  readonly running: number;
}

/** The latest run of each job and its failures since `since` (per job, on the job index). */
export async function jobRunStates(database: DbOrTx, since: Date): Promise<JobRunState[]> {
  const names = sql.join(
    JOB_NAMES.map((name) => sql`${name}`),
    sql`, `,
  );
  const result = await database.execute<{
    job: string;
    started_at: string | null;
    status: string | null;
    finished_at: string | null;
    failed: string;
    running: string;
  }>(sql`
    select j.job, last.started_at::text, last.status::text, last.finished_at::text,
      (select count(*) from job_runs f where f.job = j.job and f.started_at >= ${since.toISOString()}::timestamptz
        and f.status = 'failed')::text as failed,
      (select count(*) from job_runs r where r.job = j.job and r.started_at >= ${since.toISOString()}::timestamptz
        and r.status = 'running')::text as running
    from unnest(array[${names}]::text[]) as j(job)
    left join lateral (
      select started_at, status, finished_at from job_runs where job = j.job
      order by started_at desc limit 1
    ) last on true`);
  return result.rows.map((row) => ({
    job: row.job,
    lastStartedAt: row.started_at ? new Date(row.started_at) : null,
    lastStatus: row.status,
    lastFinishedAt: row.finished_at ? new Date(row.finished_at) : null,
    failedSince: Number(row.failed),
    running: Number(row.running),
  }));
}

export async function activeTerminals(database: DbOrTx, branchIds: ReadonlySet<string> | "all") {
  return database
    .select({
      id: terminals.id,
      code: terminals.code,
      name: terminals.name,
      type: terminals.type,
      appVersion: terminals.appVersion,
      lastSeenAt: terminals.lastSeenAt,
      lastSyncAt: terminals.lastSyncAt,
      branch: { id: branches.id, code: branches.code, name: branches.name },
    })
    .from(terminals)
    .innerJoin(branches, eq(branches.id, terminals.branchId))
    .where(
      and(
        eq(terminals.isActive, true),
        ne(terminals.type, "online"),
        branchIds === "all" ? undefined : inArray(terminals.branchId, [...branchIds]),
      ),
    )
    .orderBy(branches.code, terminals.code);
}

export async function recentBackupRuns(database: DbOrTx, limit: number): Promise<BackupRunRow[]> {
  return database
    .select()
    .from(backupRuns)
    .orderBy(desc(backupRuns.finishedAt), desc(backupRuns.id))
    .limit(limit);
}

export async function lastSucceeded(database: DbOrTx, kind: BackupKind): Promise<Date | null> {
  const [row] = await database
    .select({ finishedAt: backupRuns.finishedAt })
    .from(backupRuns)
    .where(and(eq(backupRuns.kind, kind), eq(backupRuns.status, "succeeded")))
    .orderBy(desc(backupRuns.finishedAt))
    .limit(1);
  return row?.finishedAt ?? null;
}

export async function insertBackupRun(
  database: DbOrTx,
  input: BackupRunInput,
): Promise<BackupRunRow> {
  const [row] = await database
    .insert(backupRuns)
    .values({
      id: newId(),
      kind: input.kind,
      status: input.status,
      startedAt: new Date(input.startedAt),
      finishedAt: new Date(input.finishedAt),
      sizeBytes: input.sizeBytes ?? null,
      destination: input.destination ?? null,
      checksum: input.checksum ?? null,
      note: input.note ?? null,
    })
    .returning();
  if (!row) throw new Error("backup run insert returned no row");
  return row;
}

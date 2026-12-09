import { sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { QUEUE_SCHEMA } from "../jobs/queue-schema";

/**
 * D-245: least privilege for the running API. Migrations run as the owner of every table; the
 * API connects as a separate role that owns nothing (`ops/postgres/roles.sql` creates both). This
 * module gives that role what the API needs and no more, after every migration run:
 *
 * - data rights only (SELECT, INSERT, UPDATE, DELETE; never TRUNCATE, REFERENCES or TRIGGER),
 *   so the role cannot alter a table, drop a trigger or detach a partition;
 * - no UPDATE or DELETE where an append-only trigger refuses them anyway (rule 9), and no DELETE
 *   on documents that are never deletable (VAT-08), so the database refuses the statement before
 *   any trigger runs;
 * - EXECUTE on the two owner-rights maintenance functions (migration 0176);
 * - the same data rights in pg-boss's schema, which the migration step installs;
 * - reading the migration journal, for the system health page;
 * - membership of the row-level-security portal roles, which it switches to per request.
 */

type Database = Pick<NodePgDatabase, "execute">;
type Statement = ReturnType<typeof sql>;

/** Catalogue changes one after another: concurrent GRANTs on one table collide. */
async function inTurn(database: Database, statements: readonly Statement[]): Promise<void> {
  await statements.reduce<Promise<void>>(async (previous, statement) => {
    await previous;
    await database.execute(statement);
  }, Promise.resolve());
}

/** Owner-rights functions of migration 0176 the API's jobs call. */
export const RUNTIME_DEFINER_FUNCTIONS = [
  "ensure_monthly_partitions(regclass, integer, integer)",
  "archive_partition(regclass, name)",
] as const;

/** Row-level-security roles the API switches to with `set local role` (migrations 0050, 0160). */
export const PORTAL_ROLES = ["supershop_supplier_portal", "supershop_investor_portal"] as const;

/** A plain lower-case PostgreSQL role name, e.g. `supershop_app` (https://regex101.com/?regex=%5E%5Ba-z_%5D%5Ba-z0-9_%5D%7B0%2C62%7D%24). */
const ROLE_NAME = /^[a-z_][a-z0-9_]{0,62}$/;

export interface Withheld {
  readonly table: string;
  readonly privilege: "UPDATE" | "DELETE";
}

export interface GrantSummary {
  readonly role: string;
  readonly withheld: readonly Withheld[];
  readonly portalRoles: readonly string[];
}

/**
 * Table privileges an unconditional row trigger refuses: append-only ledgers (UPDATE, DELETE)
 * and never-deletable documents (DELETE). Triggers limited by WHEN or to some columns allow
 * part of the statement, so they keep the privilege.
 */
export async function privilegesToWithhold(database: Database): Promise<Withheld[]> {
  const result = await database.execute<{ table: string; privilege: Withheld["privilege"] }>(sql`
    with guards as (
      select c.relname, t.tgtype, p.proname, t.tgnargs
      from pg_trigger t
      join pg_proc p on p.oid = t.tgfoid
      join pg_class c on c.oid = t.tgrelid
      join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public'
        and (t.tgtype & 1) = 1
        and t.tgqual is null
        and coalesce(array_length(t.tgattr::int2[], 1), 0) = 0
        and (p.proname = 'reject_ledger_mutation'
          or (p.proname = 'reject_posted_delete' and t.tgnargs = 0))
    )
    select relname as table, 'UPDATE' as privilege from guards
      where proname = 'reject_ledger_mutation' and (tgtype & 16) = 16
    union
    select relname as table, 'DELETE' as privilege from guards where (tgtype & 8) = 8
    order by 1, 2`);
  return result.rows;
}

function checkedRoleName(role: string): string {
  if (!ROLE_NAME.test(role)) throw new Error(`invalid database role name: ${role}`);
  return role;
}

/** Gives the API's runtime role its rights (see the module comment). Idempotent. */
export async function grantRuntimeRole(
  database: Database,
  roleName: string,
): Promise<GrantSummary> {
  const role = sql.identifier(checkedRoleName(roleName));
  const found = await database.execute<{ bypass: boolean; superuser: boolean }>(
    sql`select rolbypassrls as bypass, rolsuper as superuser from pg_roles where rolname = ${roleName}`,
  );
  const settings = found.rows[0];
  if (!settings)
    throw new Error(`database role ${roleName} does not exist: run ops/postgres/roles.sql`);
  if (settings.superuser) throw new Error(`database role ${roleName} must not be a superuser`);
  // Staff requests read every supplier's rows; only the portal roles are held to their own.
  if (!settings.bypass)
    throw new Error(`database role ${roleName} needs BYPASSRLS (ops/postgres/roles.sql)`);

  await inTurn(database, [
    sql`grant usage on schema public to ${role}`,
    sql`grant select, insert, update, delete on all tables in schema public to ${role}`,
    sql`grant usage, select on all sequences in schema public to ${role}`,
    // Partitions the owner-rights function creates later.
    sql`alter default privileges in schema public grant select, insert, update, delete on tables to ${role}`,
    sql`alter default privileges in schema public grant usage, select on sequences to ${role}`,
    ...RUNTIME_DEFINER_FUNCTIONS.map(
      (signature) => sql`grant execute on function ${sql.raw(signature)} to ${role}`,
    ),
  ]);
  const journal = await database.execute<{ found: boolean }>(
    sql`select to_regclass('drizzle.__drizzle_migrations') is not null as found`,
  );
  if (journal.rows[0]?.found === true) {
    await inTurn(database, [
      sql`grant usage on schema drizzle to ${role}`,
      sql`grant select on drizzle.__drizzle_migrations to ${role}`,
    ]);
  }
  const queue = sql.identifier(QUEUE_SCHEMA);
  const queueInstalled = await database.execute<{ found: boolean }>(
    sql`select exists (select 1 from pg_namespace where nspname = ${QUEUE_SCHEMA}) as found`,
  );
  if (queueInstalled.rows[0]?.found === true) {
    await inTurn(database, [
      sql`grant usage on schema ${queue} to ${role}`,
      sql`grant select, insert, update, delete on all tables in schema ${queue} to ${role}`,
      sql`grant usage, select on all sequences in schema ${queue} to ${role}`,
      sql`grant execute on all functions in schema ${queue} to ${role}`,
    ]);
  }

  const withheld = await privilegesToWithhold(database);
  await inTurn(
    database,
    withheld.map(
      (entry) =>
        sql`revoke ${sql.raw(entry.privilege)} on ${sql.identifier(entry.table)} from ${role}`,
    ),
  );

  const portals = await database.execute<{ name: string }>(
    sql`select rolname as name from pg_roles where rolname in ${PORTAL_ROLES} order by rolname`,
  );
  const portalRoles = portals.rows.map((row) => row.name);
  await inTurn(
    database,
    portalRoles.map((portal) => sql`grant ${sql.identifier(portal)} to ${role}`),
  );
  return { role: roleName, withheld, portalRoles };
}

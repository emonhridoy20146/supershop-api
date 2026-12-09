import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { db } from "./client";
import { grantRuntimeRole, privilegesToWithhold, RUNTIME_DEFINER_FUNCTIONS } from "./grants";
import { resetDatabase } from "../test/reset";

/** A runtime role like production's; cluster-wide, so it is kept between runs. */
const ROLE = "supershop_app_check";

async function asRuntimeRole(statement: ReturnType<typeof sql>): Promise<string> {
  try {
    await db.transaction(async (tx) => {
      await tx.execute(sql.raw(`set local role ${ROLE}`));
      await tx.execute(statement);
      tx.rollback();
    });
  } catch (error) {
    const cause = (error as { cause?: { code?: string } }).cause;
    const code = (error as { code?: string }).code ?? cause?.code;
    return code ?? (error instanceof Error && error.message === "Rollback" ? "ok" : String(error));
  }
  return "ok";
}

beforeAll(async () => {
  await resetDatabase();
  await db.execute(
    sql.raw(`do $$ begin
    if not exists (select 1 from pg_roles where rolname = '${ROLE}') then
      create role ${ROLE} nologin bypassrls;
    end if; end $$`),
  );
});

afterAll(async () => {
  await resetDatabase();
});

describe("runtime database role (D-245)", () => {
  it("keeps the owner-rights maintenance functions as SECURITY DEFINER", async () => {
    const result = await db.execute<{ signature: string; definer: boolean; config: string[] }>(sql`
      select p.oid::regprocedure::text as signature, p.prosecdef as definer, p.proconfig as config
      from pg_proc p where p.proname in ('ensure_monthly_partitions', 'archive_partition')
      order by 1`);
    expect(result.rows.map((row) => row.signature).sort()).toEqual(
      [
        "archive_partition(regclass,name)",
        "ensure_monthly_partitions(regclass,integer,integer)",
      ].sort(),
    );
    for (const row of result.rows) {
      expect(row.definer).toBe(true);
      expect(row.config).toEqual(["search_path=public, pg_temp"]);
    }
    expect(RUNTIME_DEFINER_FUNCTIONS).toHaveLength(2);
  });

  it("withholds UPDATE and DELETE on the append-only ledgers and DELETE on kept documents", async () => {
    const withheld = await privilegesToWithhold(db);
    const keys = withheld.map((entry) => `${entry.table}:${entry.privilege}`);
    for (const ledger of [
      "stock_movements",
      "customer_ledger",
      "supplier_ledger",
      "journal_lines",
      "audit_log",
      "cash_movements",
    ]) {
      expect(keys).toContain(`${ledger}:UPDATE`);
      expect(keys).toContain(`${ledger}:DELETE`);
    }
    // Monthly partitions carry their parent's trigger, so they are covered too.
    expect(keys.some((key) => key.startsWith("audit_log_p") && key.endsWith(":UPDATE"))).toBe(true);
  });

  it("lets the role change data but not the schema, the ledgers or other tables' owners' rights", async () => {
    const summary = await grantRuntimeRole(db, ROLE);
    expect(summary.portalRoles).toEqual(["supershop_investor_portal", "supershop_supplier_portal"]);

    expect(await asRuntimeRole(sql`select count(*) from branches`)).toBe("ok");
    expect(
      await asRuntimeRole(
        sql`insert into units (id, code, name, allows_fraction) values (gen_random_uuid(), 'zz', 'Zed', false)`,
      ),
    ).toBe("ok");
    // 42501 = insufficient_privilege: refused before any trigger runs.
    expect(await asRuntimeRole(sql`update stock_movements set note = null`)).toBe("42501");
    expect(await asRuntimeRole(sql`delete from audit_log`)).toBe("42501");
    expect(await asRuntimeRole(sql`truncate table units`)).toBe("42501");
    expect(await asRuntimeRole(sql`create table rogue (id int)`)).toBe("42501");
    expect(await asRuntimeRole(sql`alter table units add column rogue int`)).toBe("42501");
    expect(await asRuntimeRole(sql`alter table audit_log disable trigger all`)).toBe("42501");

    // The maintenance jobs still work, as the owner.
    expect(
      await asRuntimeRole(sql`select ensure_monthly_partitions('audit_log'::regclass, 1, 2)`),
    ).toBe("ok");
    const partition = await db.execute<{ name: string }>(sql`
      select c.relname as name from pg_inherits i join pg_class c on c.oid = i.inhrelid
      where i.inhparent = 'audit_log'::regclass order by c.relname limit 1`);
    const name = partition.rows[0]?.name ?? "";
    expect(
      await asRuntimeRole(sql`select archive_partition(${name}::regclass, 'pg_default')`),
    ).toBe("ok");
    expect(
      await asRuntimeRole(sql`select archive_partition('units'::regclass, 'pg_default')`),
    ).toBe("P0001");
    expect(await asRuntimeRole(sql.raw("set local role supershop_supplier_portal"))).toBe("ok");

    // pg-boss's schema: its rows yes, its shape no (the migration step installs it).
    expect(await asRuntimeRole(sql`select count(*) from pgboss.queue`)).toBe("ok");
    expect(await asRuntimeRole(sql`select count(*) from drizzle.__drizzle_migrations`)).toBe("ok");
    expect(await asRuntimeRole(sql`delete from drizzle.__drizzle_migrations`)).toBe("42501");
    expect(await asRuntimeRole(sql`create table pgboss.rogue (id int)`)).toBe("42501");
  });

  it("refuses a role that is missing, a superuser or held to row-level security", async () => {
    await expect(grantRuntimeRole(db, "supershop_no_such_role")).rejects.toThrow("does not exist");
    await expect(grantRuntimeRole(db, "Robert'); drop table units;--")).rejects.toThrow(
      "invalid database role name",
    );
    await expect(grantRuntimeRole(db, "supershop_supplier_portal")).rejects.toThrow("BYPASSRLS");
  });
});

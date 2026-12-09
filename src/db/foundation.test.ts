import { businessDateOf } from "@supershop/shared";
import { eq, sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { newId } from "../lib/ids";
import { expectPgError, withRollback } from "../test/db";
import type { Tx } from "./client";
import { PG_ERROR } from "./errors";
import { ensurePartitions } from "./migrate";
import {
  branches,
  business,
  customers,
  numberSeries,
  rolePermissions,
  roles,
  settings,
  userRoles,
  users,
} from "./schema";
import { buildBranch, buildTerminal } from "../test/builders";
import { sealCustomer } from "../modules/customers/sealed";

async function insertStaff(tx: Tx, phone = "01712345678") {
  const [user] = await tx
    .insert(users)
    .values({ id: newId(), type: "staff", name: "Test user", phone })
    .returning();
  if (!user) throw new Error("insert failed");
  return user;
}

async function insertRole(tx: Tx, key = "tester") {
  const [role] = await tx.insert(roles).values({ id: newId(), key, name: key }).returning();
  if (!role) throw new Error("insert failed");
  return role;
}

async function insertAudit(tx: Tx, at: Date) {
  const id = newId();
  await tx.execute(sql`
    insert into audit_log (id, seq, at, action, entity_type, prev_hash, hash)
    values (${id}, 1, ${at.toISOString()}, 'test.action', 'test', ${"0".repeat(64)}, ${"a".repeat(64)})`);
  return id;
}

describe("sync_version", () => {
  it("is assigned on insert and increases on every update", () =>
    withRollback(async (tx) => {
      const [branch] = await tx
        .insert(branches)
        .values({ id: newId(), code: "SV1", name: "Sync test" })
        .returning();
      expect(branch?.syncVersion).toBeGreaterThan(0);
      const [updated] = await tx
        .update(branches)
        .set({ name: "Renamed" })
        .where(eq(branches.id, branch?.id ?? ""))
        .returning();
      expect(updated?.syncVersion).toBeGreaterThan(branch?.syncVersion ?? 0);
    }));

  it("ignores a value supplied by the application", () =>
    withRollback(async (tx) => {
      const [branch] = await tx
        .insert(branches)
        .values({ id: newId(), code: "SV2", name: "Sync test", syncVersion: 999_999_999 })
        .returning();
      expect(branch?.syncVersion).not.toBe(999_999_999);
    }));

  it("bumps the parent row when a membership row changes", () =>
    withRollback(async (tx) => {
      const user = await insertStaff(tx);
      const role = await insertRole(tx);

      await tx.insert(userRoles).values({ userId: user.id, roleId: role.id });
      const [afterAssign] = await tx.select().from(users).where(eq(users.id, user.id));
      expect(afterAssign?.syncVersion).toBeGreaterThan(user.syncVersion);

      await tx.insert(rolePermissions).values({ roleId: role.id, permission: "pos.access" });
      const [roleAfterGrant] = await tx.select().from(roles).where(eq(roles.id, role.id));
      expect(roleAfterGrant?.syncVersion).toBeGreaterThan(role.syncVersion);

      await tx.delete(rolePermissions).where(eq(rolePermissions.roleId, role.id));
      const [roleAfterRevoke] = await tx.select().from(roles).where(eq(roles.id, role.id));
      expect(roleAfterRevoke?.syncVersion).toBeGreaterThan(roleAfterGrant?.syncVersion ?? 0);
    }));
});

describe("append-only audit_log", () => {
  it("accepts inserts but rejects UPDATE and DELETE", () =>
    withRollback(async (tx) => {
      const id = await insertAudit(tx, new Date());
      await expectPgError(tx, PG_ERROR.APPEND_ONLY, (sp) =>
        sp.execute(sql`update audit_log set action = 'tampered' where id = ${id}`),
      );
      await expectPgError(tx, PG_ERROR.APPEND_ONLY, (sp) =>
        sp.execute(sql`delete from audit_log where id = ${id}`),
      );
      const rows = await tx.execute<{ action: string }>(
        sql`select action from audit_log where id = ${id}`,
      );
      expect(rows.rows[0]?.action).toBe("test.action");
    }));
});

describe("monthly partitions", () => {
  it("routes a row to the partition of its Asia/Dhaka month", () =>
    withRollback(async (tx) => {
      const now = new Date();
      const id = await insertAudit(tx, now);
      const result = await tx.execute<{ partition: string }>(
        sql`select tableoid::regclass::text as partition from audit_log where id = ${id}`,
      );
      const month = businessDateOf(now).slice(0, 7).replace("-", "");
      expect(result.rows[0]?.partition).toBe(`audit_log_p${month}`);
    }));

  it("uses Asia/Dhaka month boundaries", () =>
    withRollback(async (tx) => {
      // 1 Dec 2026 00:30 in Dhaka is still 30 Nov in UTC; it belongs to December.
      const nextMonthStart = new Date();
      const dhaka = businessDateOf(nextMonthStart);
      const [year, month] = dhaka.split("-").map(Number) as [number, number];
      const firstOfNext = new Date(Date.UTC(year, month, 1, 0, 30) - 6 * 60 * 60 * 1000);
      const id = await insertAudit(tx, firstOfNext);
      const result = await tx.execute<{ partition: string }>(
        sql`select tableoid::regclass::text as partition from audit_log where id = ${id}`,
      );
      const expected = businessDateOf(firstOfNext).slice(0, 7).replace("-", "");
      expect(result.rows[0]?.partition).toBe(`audit_log_p${expected}`);
    }));

  it("keeps three future months ready and is idempotent", () =>
    withRollback(async (tx) => {
      expect(await ensurePartitions(tx)).toBe(0);
      const result = await tx.execute<{ name: string }>(sql`
        select c.relname as name from pg_inherits i
        join pg_class c on c.oid = i.inhrelid
        where i.inhparent = 'audit_log'::regclass order by c.relname`);
      const names = result.rows.map((row) => row.name);
      const [year, month] = businessDateOf(new Date()).split("-").map(Number) as [number, number];
      for (let offset = -1; offset <= 3; offset += 1) {
        const date = new Date(Date.UTC(year, month - 1 + offset, 1));
        const label = `${date.getUTCFullYear()}${String(date.getUTCMonth() + 1).padStart(2, "0")}`;
        expect(names).toContain(`audit_log_p${label}`);
      }
    }));

  it("rejects rows outside the prepared months rather than losing them", () =>
    withRollback(async (tx) => {
      const farFuture = new Date(Date.now() + 3 * 365 * 24 * 60 * 60 * 1000);
      await expectPgError(tx, PG_ERROR.CHECK_VIOLATION, (sp) => insertAudit(sp, farFuture));
    }));
});

describe("reject_posted_delete (VAT-08)", () => {
  it("allows deleting drafts and blocks deleting posted documents", () =>
    withRollback(async (tx) => {
      await tx.execute(
        sql`create temporary table test_documents (id uuid primary key, status text not null) on commit drop`,
      );
      await tx.execute(sql`
        create trigger test_documents_keep_posted before delete on test_documents
        for each row execute function reject_posted_delete('status', 'draft')`);
      const draft = newId();
      const posted = newId();
      await tx.execute(
        sql`insert into test_documents values (${draft}, 'draft'), (${posted}, 'posted')`,
      );

      await tx.execute(sql`delete from test_documents where id = ${draft}`);
      await expectPgError(tx, PG_ERROR.POSTED_DELETE, (sp) =>
        sp.execute(sql`delete from test_documents where id = ${posted}`),
      );
    }));

  it("blocks every delete when no deletable status is given", () =>
    withRollback(async (tx) => {
      await tx.execute(
        sql`create temporary table test_payments (id uuid primary key) on commit drop`,
      );
      await tx.execute(sql`
        create trigger test_payments_keep before delete on test_payments
        for each row execute function reject_posted_delete()`);
      const id = newId();
      await tx.execute(sql`insert into test_payments values (${id})`);
      await expectPgError(tx, PG_ERROR.POSTED_DELETE, (sp) =>
        sp.execute(sql`delete from test_payments where id = ${id}`),
      );
    }));
});

describe("constraints", () => {
  it("allows exactly one business row", () =>
    withRollback(async (tx) => {
      await tx.insert(business).values({ id: newId(), name: "First" });
      await expectPgError(tx, PG_ERROR.UNIQUE_VIOLATION, (sp) =>
        sp.insert(business).values({ id: newId(), name: "Second" }),
      );
    }));

  it("treats a missing branch as one value in settings uniqueness", () =>
    withRollback(async (tx) => {
      await tx.insert(settings).values({ id: newId(), scope: "global", key: "k", value: 1 });
      await expectPgError(tx, PG_ERROR.UNIQUE_VIOLATION, (sp) =>
        sp.insert(settings).values({ id: newId(), scope: "global", key: "k", value: 2 }),
      );
      await expectPgError(tx, PG_ERROR.CHECK_VIOLATION, (sp) =>
        sp.insert(settings).values({ id: newId(), scope: "branch", key: "k2", value: 2 }),
      );
    }));

  it("validates branch codes and staff identifiers", () =>
    withRollback(async (tx) => {
      await expectPgError(tx, PG_ERROR.CHECK_VIOLATION, (sp) =>
        sp.insert(branches).values({ id: newId(), code: "mn", name: "Lower case" }),
      );
      await expectPgError(tx, PG_ERROR.CHECK_VIOLATION, (sp) =>
        sp.insert(users).values({ id: newId(), type: "staff", name: "No identifier" }),
      );
    }));

  it("lets one phone exist once per principal type", () =>
    withRollback(async (tx) => {
      await insertStaff(tx, "01812345678");
      // A customer's sign-in account belongs to a customer record (AUTH-04, D-118).
      const customerId = newId();
      await tx.insert(customers).values(
        sealCustomer({
          id: customerId,
          code: `C${customerId.slice(-7).toUpperCase()}`,
          name: "Same person",
          phone: "01812345678",
        }),
      );
      await tx.insert(users).values({
        id: newId(),
        type: "customer",
        name: "Same person",
        phone: "01812345678",
        customerId,
      });
      await expectPgError(tx, PG_ERROR.UNIQUE_VIOLATION, (sp) => insertStaff(sp, "01812345678"));
    }));

  it("restricts deleting a referenced row", () =>
    withRollback(async (tx) => {
      const user = await insertStaff(tx, "01912345678");
      const role = await insertRole(tx, "restrict_test");
      await tx.insert(userRoles).values({ userId: user.id, roleId: role.id });
      await expectPgError(tx, PG_ERROR.FOREIGN_KEY_VIOLATION, (sp) =>
        sp.delete(roles).where(eq(roles.id, role.id)),
      );
    }));
});

describe("ledger hardening (review 2026-11)", () => {
  it("refuses TRUNCATE on the ledgers and on their partitions, present and future", () =>
    withRollback(async (tx) => {
      for (const table of ["audit_log", "stock_movements", "supplier_ledger", "audit_chain_head"]) {
        await expectPgError(tx, PG_ERROR.APPEND_ONLY, (sp) =>
          sp.execute(sql`truncate table ${sql.identifier(table)} cascade`),
        );
      }
      await tx.execute(sql`select ensure_monthly_partitions('audit_log', 1, 5)`);
      const partitions = await tx.execute<{ name: string }>(sql`
        select inhrelid::regclass::text as name from pg_inherits
        where inhparent in ('audit_log'::regclass, 'stock_movements'::regclass)`);
      expect(partitions.rows.length).toBeGreaterThanOrEqual(12);
      for (const { name } of partitions.rows) {
        await expectPgError(tx, PG_ERROR.APPEND_ONLY, (sp) =>
          sp.execute(sql`truncate table ${sql.identifier(name)}`),
        );
      }
    }));

  it("keeps the audit chain head in place and well-formed", () =>
    withRollback(async (tx) => {
      await expectPgError(tx, PG_ERROR.APPEND_ONLY, (sp) =>
        sp.execute(sql`delete from audit_chain_head`),
      );
      await expectPgError(tx, PG_ERROR.CHECK_VIOLATION, (sp) =>
        sp.execute(sql`update audit_chain_head set last_hash = 'junk'`),
      );
      await expectPgError(tx, PG_ERROR.CHECK_VIOLATION, (sp) =>
        sp.execute(sql`update audit_chain_head set last_seq = -1`),
      );
    }));

  it("ties an invoice series to a terminal of the same branch, and other series to none", () =>
    withRollback(async (tx) => {
      const [one, two] = await Promise.all([buildBranch(tx), buildBranch(tx)]);
      const terminal = await buildTerminal(tx, { branchId: one.id });
      const series = (values: Partial<typeof numberSeries.$inferInsert>) =>
        ({ id: newId(), branchId: one.id, docType: "sale", ...values }) as const;
      await tx.insert(numberSeries).values(series({ terminalId: terminal.id }));
      await expectPgError(tx, PG_ERROR.FOREIGN_KEY_VIOLATION, (sp) =>
        sp.insert(numberSeries).values(series({ branchId: two.id, terminalId: terminal.id })),
      );
      await expectPgError(tx, PG_ERROR.CHECK_VIOLATION, (sp) =>
        sp.insert(numberSeries).values(series({ branchId: two.id, terminalId: null })),
      );
      await expectPgError(tx, PG_ERROR.CHECK_VIOLATION, (sp) =>
        sp.insert(numberSeries).values(series({ docType: "transfer", terminalId: terminal.id })),
      );
    }));

  it("does not take an empty string for a required value", () =>
    withRollback(async (tx) => {
      await expectPgError(tx, PG_ERROR.CHECK_VIOLATION, (sp) =>
        sp.insert(users).values({ id: newId(), type: "staff", name: "No identifier", phone: " " }),
      );
      await expectPgError(tx, PG_ERROR.CHECK_VIOLATION, (sp) =>
        sp.insert(branches).values({
          id: newId(),
          code: "EX1",
          name: "Exempt",
          closingRuleExempt: true,
          closingRuleExemptionRef: "",
        }),
      );
    }));
});

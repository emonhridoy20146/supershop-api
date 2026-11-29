import { sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { db } from "../db/client";
import { branches, userBranches, userRoles } from "../db/schema";
import { verifySecret } from "../lib/password";
import {
  buildBranch,
  buildRole,
  buildTerminal,
  buildUser,
  systemRole,
  TEST_PASSWORD,
  uniqueBranchCode,
  uniquePhone,
} from "./builders";
import { withRollback } from "./db";
import { resetDatabase } from "./reset";

describe("test harness", () => {
  it("rolls back everything written inside withRollback", async () => {
    const code = uniqueBranchCode();
    await withRollback((tx) => buildBranch(tx, { code }));
    const rows = await db.execute(sql`select 1 from branches where code = ${code}`);
    expect(rows.rowCount).toBe(0);
  });

  it("builds linked, valid rows with unique values", () =>
    withRollback(async (tx) => {
      const terminal = await buildTerminal(tx);
      const [branch] = await tx.select().from(branches);
      expect(terminal.branchId).toBe(branch?.id);

      const role = await buildRole(tx, { permissions: ["stock.view", "stock.count"] });
      const built = await buildUser(tx, { roles: [role, "cashier"] });
      expect(built.roles.map((r) => r.key)).toEqual([role.key, "cashier"]);
      expect(await verifySecret(built.user.passwordHash ?? "", TEST_PASSWORD)).toBe(true);
      expect(await tx.select().from(userRoles)).toHaveLength(2);
      expect(await tx.select().from(userBranches)).toHaveLength(1);

      const phones = new Set(Array.from({ length: 50 }, uniquePhone));
      expect(phones.size).toBe(50);
    }));

  it("gives owners no explicit branches and reuses system roles", () =>
    withRollback(async (tx) => {
      const owner = await buildUser(tx, { roles: ["owner"] });
      expect(owner.branchIds).toEqual([]);
      expect((await systemRole(tx, "owner")).id).toBe(owner.roles[0]?.id);
    }));

  it("resets tables but keeps the permission catalogue and restarts the audit chain", async () => {
    await buildBranch(db);
    await resetDatabase();
    const counts = await db.execute<{ branches: string; permissions: string; head: string }>(sql`
      select (select count(*) from branches)::text as branches,
             (select count(*) from permissions)::text as permissions,
             (select last_seq || ':' || last_hash from audit_chain_head)::text as head`);
    expect(counts.rows[0]?.branches).toBe("0");
    expect(Number(counts.rows[0]?.permissions)).toBeGreaterThan(100);
    expect(counts.rows[0]?.head).toBe(`0:${"0".repeat(64)}`);
  });
});

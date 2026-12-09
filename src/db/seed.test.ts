import {
  DEFAULT_ROLE_PERMISSIONS,
  DOCUMENT_TYPES,
  SETTING_KEYS,
  STAFF_PERMISSIONS,
  SYSTEM_ROLE_DEFINITIONS,
  type Role,
} from "@supershop/shared";
import { and, eq, sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { verifySecret } from "../lib/password";
import { buildBranch } from "../test/builders";
import { withRollback } from "../test/db";
import type { Tx } from "./client";
import {
  auditLog,
  branches,
  business,
  numberSeries,
  numberSeriesCounters,
  permissions,
  roleDefaultGrants,
  rolePermissions,
  roles,
  settings,
  terminals,
  units,
  userRoles,
  users,
} from "./schema";
import { SEED_UNITS, seedDatabase, seedOptionsFromEnv, type SeedOptions } from "./seed";

const OPTIONS: SeedOptions = {
  businessName: "Test Shop",
  branch: { code: "MN", name: "Main branch" },
  terminal: { code: "W1", name: "Web POS 1" },
  owner: { name: "Owner", username: "owner", phone: "01711111111", password: null },
};

async function permissionsOf(tx: Tx, key: string): Promise<string[]> {
  const rows = await tx
    .select({ permission: rolePermissions.permission })
    .from(rolePermissions)
    .innerJoin(roles, eq(roles.id, rolePermissions.roleId))
    .where(eq(roles.key, key));
  return rows.map((row) => row.permission).sort();
}

async function count(tx: Tx, table: "users" | "branches" | "terminals" | "number_series") {
  const result = await tx.execute<{ n: string }>(
    sql`select count(*)::text as n from ${sql.identifier(table)}`,
  );
  return Number(result.rows[0]?.n);
}

describe("seedDatabase", () => {
  it("creates the base data on an empty database", () =>
    withRollback(async (tx) => {
      const result = await seedDatabase(tx, OPTIONS);

      expect(result.rolesCreated.sort()).toEqual(SYSTEM_ROLE_DEFINITIONS.map((r) => r.key).sort());
      expect(result.businessCreated && result.branchCreated && result.terminalCreated).toBe(true);
      expect(await tx.select().from(business)).toHaveLength(1);

      const [branch] = await tx.select().from(branches);
      expect(branch).toMatchObject({ code: "MN", name: "Main branch", isActive: true });
      const [terminal] = await tx.select().from(terminals);
      expect(terminal).toMatchObject({ code: "W1", type: "web", branchId: branch?.id });

      const series = await tx.select().from(numberSeries);
      expect(series).toHaveLength(DOCUMENT_TYPES.length);
      const invoices = series.find((row) => row.docType === "sale");
      expect(invoices?.terminalId).toBe(terminal?.id);
      expect(series.find((row) => row.docType === "purchase_order")).toMatchObject({
        prefix: "PO",
        terminalId: null,
      });
      // Counters start per fiscal year with the first number issued (ORG-16).
      expect(await tx.select().from(numberSeriesCounters)).toEqual([]);

      expect((await tx.select().from(units)).map((u) => u.code).sort()).toEqual(
        SEED_UNITS.map((u) => u.code).sort(),
      );
      const stored = await tx.select().from(settings);
      expect(stored.map((row) => row.key).sort()).toEqual([...SETTING_KEYS].sort());
      expect(stored.every((row) => row.scope === "global" && row.branchId === null)).toBe(true);
    }));

  it("gives system roles their default discount limits (D-159)", () =>
    withRollback(async (tx) => {
      await seedDatabase(tx, OPTIONS);
      const limits = await tx
        .select({
          key: roles.key,
          line: roles.maxLineDiscountBp,
          bill: roles.maxBillDiscountBp,
        })
        .from(roles);
      const of = (key: string) => limits.find((row) => row.key === key);
      expect(of("cashier")).toMatchObject({ line: 500, bill: 200 });
      expect(of("supervisor")).toMatchObject({ line: 1000, bill: 500 });
      expect(of("manager")).toMatchObject({ line: 2000, bill: 1000 });
      expect(of("owner")).toMatchObject({ line: 10_000, bill: 10_000 });
      expect(of("picker")).toMatchObject({ line: 0, bill: 0 });
    }));

  it("gives system roles their default permissions and the owner all staff permissions", () =>
    withRollback(async (tx) => {
      await seedDatabase(tx, OPTIONS);
      expect(await permissionsOf(tx, "owner")).toEqual([...STAFF_PERMISSIONS].sort());
      expect(await permissionsOf(tx, "cashier")).toEqual(
        [...DEFAULT_ROLE_PERMISSIONS.cashier].sort(),
      );
      expect([...(await permissionsOf(tx, "supplier"))].sort()).toEqual([
        "supplier_portal.access",
        "supplier_portal.asn",
        "supplier_portal.documents",
        "supplier_portal.finance",
        "supplier_portal.insights",
        "supplier_portal.respond",
        "supplier_portal.users",
      ]);
      const [supplierRole] = await tx.select().from(roles).where(eq(roles.key, "supplier"));
      expect(supplierRole).toMatchObject({ audience: "supplier", isSystem: true, isActive: true });
    }));

  it("creates an owner with a generated temporary password that must be changed", () =>
    withRollback(async (tx) => {
      const result = await seedDatabase(tx, OPTIONS);
      expect(result.ownerCreated).toBe(true);
      expect(result.generatedOwnerPassword).toMatch(/^[\w-]{20}$/);

      const [owner] = await tx.select().from(users).where(eq(users.username, "owner"));
      expect(owner).toMatchObject({
        type: "staff",
        phone: "01711111111",
        mustChangePassword: true,
      });
      expect(
        await verifySecret(owner?.passwordHash ?? "", result.generatedOwnerPassword ?? ""),
      ).toBe(true);
      const assigned = await tx
        .select({ key: roles.key })
        .from(userRoles)
        .innerJoin(roles, eq(roles.id, userRoles.roleId))
        .where(eq(userRoles.userId, owner?.id ?? ""));
      expect(assigned).toEqual([{ key: "owner" }]);
    }));

  it("gives an existing owner without a mobile the seed's number, never changing one (D-228)", () =>
    withRollback(async (tx) => {
      await seedDatabase(tx, OPTIONS);
      await tx.update(users).set({ phone: null }).where(eq(users.username, "owner"));
      const filled = await seedDatabase(tx, OPTIONS);
      expect(filled).toMatchObject({ ownerCreated: false, ownerPhoneAdded: true });
      const [owner] = await tx.select().from(users).where(eq(users.username, "owner"));
      expect(owner?.phone).toBe("01711111111");
      const other = await seedDatabase(tx, {
        ...OPTIONS,
        owner: { ...OPTIONS.owner, phone: "01811111111" },
      });
      expect(other.ownerPhoneAdded).toBe(false);
      const [kept] = await tx.select().from(users).where(eq(users.username, "owner"));
      expect(kept?.phone).toBe("01711111111");
    }));

  it("uses a supplied owner password without forcing a change", () =>
    withRollback(async (tx) => {
      const result = await seedDatabase(tx, {
        ...OPTIONS,
        owner: { ...OPTIONS.owner, password: "a long owner passphrase" },
      });
      expect(result.generatedOwnerPassword).toBeNull();
      const [owner] = await tx.select().from(users).where(eq(users.username, "owner"));
      expect(owner?.mustChangePassword).toBe(false);
      expect(await verifySecret(owner?.passwordHash ?? "", "a long owner passphrase")).toBe(true);
    }));

  it("is idempotent and never overwrites the owner's changes", () =>
    withRollback(async (tx) => {
      await seedDatabase(tx, OPTIONS);
      const [manager] = await tx.select().from(roles).where(eq(roles.key, "manager"));
      await tx
        .delete(rolePermissions)
        .where(
          and(
            eq(rolePermissions.roleId, manager?.id ?? ""),
            eq(rolePermissions.permission, "sale.void"),
          ),
        );
      await tx.update(branches).set({ name: "Renamed by the owner" });
      const before = {
        users: await count(tx, "users"),
        branches: await count(tx, "branches"),
        terminals: await count(tx, "terminals"),
        series: await count(tx, "number_series"),
      };

      const again = await seedDatabase(tx, { ...OPTIONS, branch: { code: "XX", name: "Other" } });

      expect(again).toMatchObject({
        newPermissions: 0,
        rolesCreated: [],
        businessCreated: false,
        branchCreated: false,
        terminalCreated: false,
        unitsCreated: 0,
        settingsCreated: 0,
        ownerCreated: false,
        ownerPhoneAdded: false,
        generatedOwnerPassword: null,
      });
      expect({
        users: await count(tx, "users"),
        branches: await count(tx, "branches"),
        terminals: await count(tx, "terminals"),
        series: await count(tx, "number_series"),
      }).toEqual(before);
      expect(await permissionsOf(tx, "manager")).not.toContain("sale.void");
      const [branch] = await tx.select().from(branches);
      expect(branch?.name).toBe("Renamed by the owner");
    }));

  it("leaves branches added later alone when it runs again", () =>
    withRollback(async (tx) => {
      await seedDatabase(tx, OPTIONS);
      const second = await buildBranch(tx);
      // Rewriting the first branch moves it behind the new one in an unordered scan.
      await tx.update(branches).set({ name: "Main, renamed" }).where(eq(branches.code, "MN"));
      const result = await seedDatabase(tx, OPTIONS);
      expect(result).toMatchObject({ branchCreated: false, terminalCreated: false });
      expect(await tx.select().from(terminals).where(eq(terminals.branchId, second.id))).toEqual(
        [],
      );
      expect(
        await tx
          .select()
          .from(numberSeries)
          .where(and(eq(numberSeries.branchId, second.id), eq(numberSeries.docType, "sale"))),
      ).toEqual([]);
    }));

  it("adds permissions that are new in a release to the roles whose defaults include them", () =>
    withRollback(async (tx) => {
      await seedDatabase(tx, OPTIONS);
      // Simulate a database from before `sale.void` existed.
      await tx.delete(rolePermissions).where(eq(rolePermissions.permission, "sale.void"));
      await tx.delete(roleDefaultGrants).where(eq(roleDefaultGrants.permission, "sale.void"));
      await tx.delete(permissions).where(eq(permissions.key, "sale.void"));

      const result = await seedDatabase(tx, OPTIONS);

      expect(result.newPermissions).toBe(1);
      expect(await permissionsOf(tx, "manager")).toContain("sale.void");
      expect(await permissionsOf(tx, "owner")).toContain("sale.void");
      expect(await permissionsOf(tx, "cashier")).not.toContain("sale.void");
    }));

  it("gives an existing role a permission that became one of its defaults, once (D-090)", () =>
    withRollback(async (tx) => {
      await seedDatabase(tx, OPTIONS);
      const [cashier] = await tx.select().from(roles).where(eq(roles.key, "cashier"));
      if (!cashier) throw new Error("no cashier role");
      // A database seeded before `customer.view` was a cashier default (the permission existed).
      const forget = and(
        eq(rolePermissions.roleId, cashier.id),
        eq(rolePermissions.permission, "customer.view"),
      );
      await tx.delete(rolePermissions).where(forget);
      await tx
        .delete(roleDefaultGrants)
        .where(
          and(
            eq(roleDefaultGrants.roleId, cashier.id),
            eq(roleDefaultGrants.permission, "customer.view"),
          ),
        );
      const upgraded = await seedDatabase(tx, OPTIONS);
      expect(upgraded.newPermissions).toBe(0);
      expect(upgraded.defaultsGranted).toBe(1);
      expect(await permissionsOf(tx, "cashier")).toContain("customer.view");
      // Every system role now holds all of its defaults.
      for (const definition of SYSTEM_ROLE_DEFINITIONS) {
        const held = await permissionsOf(tx, definition.key);
        for (const permission of DEFAULT_ROLE_PERMISSIONS[definition.key as Role]) {
          expect(held).toContain(permission);
        }
      }
      // The owner then takes it away again: the next seed leaves that edit alone.
      await tx.delete(rolePermissions).where(forget);
      const again = await seedDatabase(tx, OPTIONS);
      expect(again.defaultsGranted).toBe(0);
      expect(await permissionsOf(tx, "cashier")).not.toContain("customer.view");
    }));

  it("adds the AUTH-10 roles to a database seeded before they existed", () =>
    withRollback(async (tx) => {
      await seedDatabase(tx, OPTIONS);
      const added = ["supervisor", "area_manager", "picker", "system_admin"] as const;
      // Simulate a database from before these roles were seeded.
      for (const key of added) {
        const [role] = await tx.select().from(roles).where(eq(roles.key, key));
        if (!role) throw new Error(`seed did not create ${key}`);
        await tx.delete(rolePermissions).where(eq(rolePermissions.roleId, role.id));
        await tx.delete(roleDefaultGrants).where(eq(roleDefaultGrants.roleId, role.id));
        await tx.delete(roles).where(eq(roles.id, role.id));
      }
      const result = await seedDatabase(tx, OPTIONS);
      expect(result.rolesCreated.sort()).toEqual([...added].sort());
      for (const key of added) {
        expect(await permissionsOf(tx, key)).toEqual([...DEFAULT_ROLE_PERMISSIONS[key]].sort());
        const [role] = await tx.select().from(roles).where(eq(roles.key, key));
        expect(role).toMatchObject({ isSystem: true, audience: "staff", isActive: true });
      }
    }));
});

describe("seed audit trail", () => {
  it("records one system.seeded row when it adds data, none when nothing changes", () =>
    withRollback(async (tx) => {
      const seeded = () => tx.select().from(auditLog).where(eq(auditLog.action, "system.seeded"));
      await seedDatabase(tx, OPTIONS);
      expect(await seeded()).toHaveLength(1);
      expect(JSON.stringify(await seeded())).not.toContain("generatedOwnerPassword");
      await seedDatabase(tx, OPTIONS);
      expect(await seeded()).toHaveLength(1);
    }));
});

describe("seedOptionsFromEnv", () => {
  it("applies defaults, and needs the owner's mobile for the sign-in code (D-228)", () => {
    expect(seedOptionsFromEnv({ SEED_OWNER_PHONE: "01711111111" })).toEqual({
      businessName: "Howlader Supershop",
      branch: { code: "MN", name: "Main branch" },
      terminal: { code: "W1", name: "Web POS 1" },
      owner: { name: "Owner", username: "owner", phone: "01711111111", password: null },
    });
    expect(() => seedOptionsFromEnv({})).toThrow("SEED_OWNER_PHONE");
    expect(() => seedOptionsFromEnv({ SEED_OWNER_PHONE: "" })).toThrow("SEED_OWNER_PHONE");
  });

  it("normalises the owner phone and validates the password policy", () => {
    expect(seedOptionsFromEnv({ SEED_OWNER_PHONE: "+880 1712-345678" }).owner.phone).toBe(
      "01712345678",
    );
    const phone = { SEED_OWNER_PHONE: "01711111111" };
    expect(() => seedOptionsFromEnv({ ...phone, SEED_OWNER_PASSWORD: "1234567890" })).toThrow();
    expect(() => seedOptionsFromEnv({ ...phone, SEED_BRANCH_CODE: "main" })).toThrow();
    expect(seedOptionsFromEnv({ ...phone, SEED_OWNER_PASSWORD: "" }).owner.password).toBeNull();
  });
});

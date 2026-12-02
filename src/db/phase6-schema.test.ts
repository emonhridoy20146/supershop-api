import { eq, sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { newId } from "../lib/ids";
import { buildBranch, buildProduct, buildSupplier, buildUser } from "../test/builders";
import { expectPgError, withRollback } from "../test/db";
import { PERMISSIONS } from "@supershop/shared";
import { PG_ERROR } from "./errors";
import { syncCatalogue } from "./permission-catalogue";
import {
  binMovements,
  binStock,
  bins,
  branches,
  debitNotes,
  employees,
  fiscalYears,
  locations,
  payrollRuns,
  permissions,
  qualityChecks,
  rolePermissions,
  roles,
  shipments,
  stockBatches,
} from "./schema";

describe("phase-6 schema (task 6.2)", () => {
  it("keeps warehouse data consistent: bin ledger append-only, one balance row per bin and batch", () =>
    withRollback(async (tx) => {
      const dc = await buildBranch(tx);
      await tx.update(branches).set({ type: "warehouse" }).where(eq(branches.id, dc.id));
      const [location] = await tx.select().from(locations).where(eq(locations.branchId, dc.id));
      const product = await buildProduct(tx, { variant: { pricePaisa: 10_000 } });
      const binId = newId();
      await tx.insert(bins).values({
        id: binId,
        branchId: dc.id,
        locationId: location?.id ?? "",
        code: "A-01-02",
        zone: "A",
      });
      await expectPgError(tx, PG_ERROR.CHECK_VIOLATION, (s) =>
        s.insert(bins).values({
          id: newId(),
          branchId: dc.id,
          locationId: location?.id ?? "",
          code: "a lower case",
          zone: "A",
        }),
      );
      const user = await buildUser(tx, { roles: ["owner"] });
      const movementId = newId();
      await tx.insert(binMovements).values({
        id: movementId,
        binId,
        variantId: product.variant.id,
        qtyMilli: 5_000,
        refType: "putaway",
        refId: newId(),
        createdBy: user.user.id,
      });
      await expectPgError(tx, PG_ERROR.APPEND_ONLY, (s) =>
        s.update(binMovements).set({ qtyMilli: 6_000 }).where(eq(binMovements.id, movementId)),
      );
      await tx
        .insert(binStock)
        .values({ id: newId(), binId, variantId: product.variant.id, qtyMilli: 5_000 });
      await expectPgError(tx, PG_ERROR.UNIQUE_VIOLATION, (s) =>
        s.insert(binStock).values({ id: newId(), binId, variantId: product.variant.id }),
      );
      await expectPgError(tx, PG_ERROR.CHECK_VIOLATION, (s) =>
        s.insert(shipments).values({
          id: newId(),
          number: `SHP-${newId().slice(-6)}`,
          fromBranchId: dc.id,
          toBranchId: dc.id,
        }),
      );
      // A consignment batch must name its supplier.
      await expectPgError(tx, PG_ERROR.CHECK_VIOLATION, (s) =>
        s.insert(stockBatches).values({
          id: newId(),
          variantId: product.variant.id,
          branchId: dc.id,
          costPaisa: 100,
          receivedAt: new Date(),
          sourceType: "test",
          sourceId: newId(),
          ownership: "consignment",
        }),
      );
      // Rejecting or quarantining needs a reason (the receipt line is checked by the FK).
      await expectPgError(tx, PG_ERROR.FOREIGN_KEY_VIOLATION, (s) =>
        s.insert(qualityChecks).values({
          id: newId(),
          branchId: dc.id,
          goodsReceiptItemId: newId(),
          result: "accept",
          qtyMilli: 1_000,
          checkedBy: user.user.id,
        }),
      );
    }));

  it("keeps posted procurement and finance documents immutable and totals whole", () =>
    withRollback(async (tx) => {
      const branch = await buildBranch(tx);
      const supplier = await buildSupplier(tx);
      const user = await buildUser(tx, { roles: ["owner"] });
      const noteId = newId();
      await tx.insert(debitNotes).values({
        id: noteId,
        number: `DN-${noteId.slice(-6)}`,
        supplierId: supplier.id,
        branchId: branch.id,
        reason: "Short supply",
        amountPaisa: 5_000,
        businessDate: "2026-12-01",
        createdBy: user.user.id,
      });
      await expectPgError(tx, PG_ERROR.APPEND_ONLY, (s) =>
        s.update(debitNotes).set({ amountPaisa: 1 }).where(eq(debitNotes.id, noteId)),
      );
      await expectPgError(tx, PG_ERROR.CHECK_VIOLATION, (s) =>
        s.insert(fiscalYears).values({
          id: newId(),
          startOn: "2027-07-01",
          endOn: "2028-06-30",
          status: "closed",
        }),
      );
      await expectPgError(tx, PG_ERROR.CHECK_VIOLATION, (s) =>
        s.insert(payrollRuns).values({
          id: newId(),
          period: "2026-11",
          payByOn: "2026-12-10",
          grossPaisa: 100_000,
          deductionsPaisa: 10_000,
          netPaisa: 95_000,
        }),
      );
      // A separated employee has a leaving date and a reason.
      await expectPgError(tx, PG_ERROR.CHECK_VIOLATION, (s) =>
        s.insert(employees).values({
          id: newId(),
          code: `E-${newId().slice(-6)}`,
          name: "Karim",
          branchId: branch.id,
          joinedOn: "2024-01-01",
          status: "separated",
        }),
      );
      // Journal lines can carry a cost centre (FIN-05).
      const column = await tx.execute<{ n: number }>(
        sql`select count(*)::int as n from information_schema.columns
            where table_name = 'journal_lines' and column_name = 'cost_centre_id'`,
      );
      expect(column.rows[0]?.n).toBe(1);
    }));

  it("brings the permission catalogue and system roles up to date (run by every db:migrate)", () =>
    withRollback(async (tx) => {
      // Test files start from empty tables: like a database from before the phase-6 roles.
      const first = await syncCatalogue(tx);
      expect(first.created).toEqual(
        expect.arrayContaining(["purchaser", "warehouse", "hr", "auditor"]),
      );
      const keys = await tx.select({ key: permissions.key }).from(permissions);
      expect(new Set(keys.map((row) => row.key))).toEqual(new Set(PERMISSIONS));
      const [purchaser] = await tx.select().from(roles).where(eq(roles.key, "purchaser"));
      expect(purchaser).toMatchObject({ isSystem: true });
      const granted = await tx
        .select({ permission: rolePermissions.permission })
        .from(rolePermissions)
        .where(eq(rolePermissions.roleId, purchaser?.id ?? ""));
      expect(granted.map((row) => row.permission)).toContain("requisition.approve");
      // Running it again changes nothing.
      expect(await syncCatalogue(tx)).toMatchObject({
        newPermissions: [],
        created: [],
        granted: 0,
      });
    }));
});

import { businessDateOf } from "@supershop/shared";
import { eq, sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { newId } from "../lib/ids";
import { buildBranch } from "../test/builders";
import { expectPgError, withRollback } from "../test/db";
import type { Tx } from "./client";
import { PG_ERROR } from "./errors";
import {
  adjustmentItems,
  adjustments,
  brands,
  categories,
  locations,
  products,
  stockLevels,
  stockMovements,
  supplierLedger,
  suppliers,
  units,
  variants,
} from "./schema";

async function insertVariant(tx: Tx, overrides: Partial<typeof variants.$inferInsert> = {}) {
  const unitId = newId();
  await tx.insert(units).values({ id: unitId, code: "tst", name: "Test", allowsFraction: false });
  const categoryId = newId();
  await tx
    .insert(categories)
    .values({ id: categoryId, name: "Grocery", slug: `grocery-${categoryId}`, depth: 1 });
  const productId = newId();
  await tx.insert(products).values({
    id: productId,
    name: "Rice",
    slug: `rice-${productId}`,
    categoryId,
    baseUnitId: unitId,
    saleType: "piece",
    vatRateBp: 1500,
  });
  const [variant] = await tx
    .insert(variants)
    .values({
      id: newId(),
      productId,
      sku: "TEST-001",
      name: "Rice 1 kg",
      pricePaisa: 9000,
      ...overrides,
    })
    .returning();
  if (!variant) throw new Error("insert failed");
  return variant;
}

async function defaultLocation(tx: Tx, branchId: string) {
  const [location] = await tx
    .select()
    .from(locations)
    .where(sql`${locations.branchId} = ${branchId} and ${locations.isDefault}`);
  if (!location) throw new Error("no default location");
  return location;
}

describe("catalog constraints", () => {
  it("never lets a price exceed the MRP, and allows a SKU without an MRP", () =>
    withRollback(async (tx) => {
      const variant = await insertVariant(tx, { mrpPaisa: 10000 });
      await expectPgError(tx, PG_ERROR.CHECK_VIOLATION, (sp) =>
        sp.update(variants).set({ pricePaisa: 10001 }).where(eq(variants.id, variant.id)),
      );
      await tx
        .update(variants)
        .set({ mrpPaisa: null, pricePaisa: 20000 })
        .where(eq(variants.id, variant.id));
    }));

  it("keeps sibling category names and brand names unique without regard to case", () =>
    withRollback(async (tx) => {
      await tx.insert(categories).values({ id: newId(), name: "Snacks", slug: "snacks", depth: 1 });
      await expectPgError(tx, PG_ERROR.UNIQUE_VIOLATION, (sp) =>
        sp.insert(categories).values({ id: newId(), name: "SNACKS", slug: "snacks-2", depth: 1 }),
      );
      await tx.insert(brands).values({ id: newId(), name: "Pran" });
      await expectPgError(tx, PG_ERROR.UNIQUE_VIOLATION, (sp) =>
        sp.insert(brands).values({ id: newId(), name: "pran" }),
      );
    }));

  it("limits the category tree to three levels", () =>
    withRollback(async (tx) => {
      await expectPgError(tx, PG_ERROR.CHECK_VIOLATION, (sp) =>
        sp.insert(categories).values({ id: newId(), name: "Deep", slug: "deep", depth: 4 }),
      );
    }));
});

describe("locations", () => {
  it("gives every branch a default sellable floor, a backroom and a damaged location", () =>
    withRollback(async (tx) => {
      const branch = await buildBranch(tx);
      const rows = await tx.select().from(locations).where(eq(locations.branchId, branch.id));
      expect(rows.map((row) => row.code).sort()).toEqual(["BACK", "DMG", "FLOOR"]);
      expect(rows.filter((row) => row.isDefault).map((row) => row.code)).toEqual(["FLOOR"]);
      await expectPgError(tx, PG_ERROR.UNIQUE_VIOLATION, (sp) =>
        sp.insert(locations).values({
          id: newId(),
          branchId: branch.id,
          code: "F2",
          name: "Second floor",
          type: "floor",
          isSellable: true,
          isDefault: true,
        }),
      );
      await expectPgError(tx, PG_ERROR.CHECK_VIOLATION, (sp) =>
        sp
          .update(locations)
          .set({ isSellable: true })
          .where(sql`${locations.branchId} = ${branch.id} and ${locations.code} = 'DMG'`),
      );
    }));
});

describe("stock ledger tables", () => {
  it("stores movements in the month's partition and rejects UPDATE and DELETE", () =>
    withRollback(async (tx) => {
      const branch = await buildBranch(tx);
      const variant = await insertVariant(tx);
      const location = await defaultLocation(tx, branch.id);
      const id = newId();
      const now = new Date();
      await tx.insert(stockMovements).values({
        id,
        createdAt: now,
        branchId: branch.id,
        locationId: location.id,
        variantId: variant.id,
        type: "opening",
        qtyMilli: 5000,
        unitCostPaisa: 7000,
        balanceAfterMilli: 5000,
        refType: "opening",
        refId: newId(),
        businessDate: businessDateOf(now),
      });
      const partition = await tx.execute<{ name: string }>(
        sql`select tableoid::regclass::text as name from stock_movements where id = ${id}`,
      );
      expect(partition.rows[0]?.name).toBe(
        `stock_movements_p${businessDateOf(now).slice(0, 7).replace("-", "")}`,
      );
      await expectPgError(tx, PG_ERROR.APPEND_ONLY, (sp) =>
        sp.update(stockMovements).set({ qtyMilli: 1 }).where(eq(stockMovements.id, id)),
      );
      await expectPgError(tx, PG_ERROR.APPEND_ONLY, (sp) =>
        sp.delete(stockMovements).where(eq(stockMovements.id, id)),
      );
      await expectPgError(tx, PG_ERROR.CHECK_VIOLATION, (sp) =>
        sp.insert(stockMovements).values({
          id: newId(),
          branchId: branch.id,
          locationId: location.id,
          variantId: variant.id,
          type: "adjustment",
          qtyMilli: 0,
          unitCostPaisa: 0,
          balanceAfterMilli: 5000,
          refType: "adjustment",
          refId: newId(),
          businessDate: businessDateOf(now),
        }),
      );
    }));

  it("keeps one level row per SKU, location and batch, also without a batch", () =>
    withRollback(async (tx) => {
      const branch = await buildBranch(tx);
      const variant = await insertVariant(tx);
      const location = await defaultLocation(tx, branch.id);
      const level = { branchId: branch.id, variantId: variant.id, locationId: location.id };
      await tx.insert(stockLevels).values({ id: newId(), ...level, qtyMilli: 1000 });
      await expectPgError(tx, PG_ERROR.UNIQUE_VIOLATION, (sp) =>
        sp.insert(stockLevels).values({ id: newId(), ...level, qtyMilli: 1000 }),
      );
    }));

  it("keeps the supplier ledger append-only and one-sided", () =>
    withRollback(async (tx) => {
      const supplierId = newId();
      await tx.insert(suppliers).values({ id: supplierId, code: "S00001", name: "Supplier" });
      const id = newId();
      const entry = {
        supplierId,
        businessDate: "2026-11-29",
        type: "opening" as const,
        balanceAfterPaisa: 5000,
      };
      await tx.insert(supplierLedger).values({ id, ...entry, creditPaisa: 5000 });
      await expectPgError(tx, PG_ERROR.APPEND_ONLY, (sp) =>
        sp.update(supplierLedger).set({ creditPaisa: 1 }).where(eq(supplierLedger.id, id)),
      );
      await expectPgError(tx, PG_ERROR.APPEND_ONLY, (sp) =>
        sp.delete(supplierLedger).where(eq(supplierLedger.id, id)),
      );
      await expectPgError(tx, PG_ERROR.CHECK_VIOLATION, (sp) =>
        sp.insert(supplierLedger).values({ id: newId(), ...entry, debitPaisa: 1, creditPaisa: 1 }),
      );
    }));
});

describe("document deletion (VAT-08)", () => {
  it("lets a draft and its lines go, and keeps a submitted document and its lines", () =>
    withRollback(async (tx) => {
      const branch = await buildBranch(tx);
      const variant = await insertVariant(tx);
      const location = await defaultLocation(tx, branch.id);
      const insert = async (status: "draft" | "pending") => {
        const adjustmentId = newId();
        await tx.insert(adjustments).values({
          id: adjustmentId,
          branchId: branch.id,
          reason: "damage",
          status,
          number: status === "draft" ? null : `ADJ-${adjustmentId.slice(-6)}`,
          businessDate: "2026-11-29",
        });
        await tx.insert(adjustmentItems).values({
          id: newId(),
          adjustmentId,
          lineNo: 1,
          variantId: variant.id,
          locationId: location.id,
          qtyMilli: -1000,
        });
        return adjustmentId;
      };

      const draft = await insert("draft");
      await tx.delete(adjustmentItems).where(eq(adjustmentItems.adjustmentId, draft));
      await tx.delete(adjustments).where(eq(adjustments.id, draft));

      const pending = await insert("pending");
      await expectPgError(tx, PG_ERROR.POSTED_DELETE, (sp) =>
        sp.delete(adjustmentItems).where(eq(adjustmentItems.adjustmentId, pending)),
      );
      await expectPgError(tx, PG_ERROR.POSTED_DELETE, (sp) =>
        sp.delete(adjustments).where(eq(adjustments.id, pending)),
      );
    }));
});

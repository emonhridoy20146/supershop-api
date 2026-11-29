import { eq } from "drizzle-orm";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { createApp } from "../../app";
import { db } from "../../db/client";
import { bundleComponents } from "../../db/schema";
import { newId } from "../../lib/ids";
import { buildProduct, buildSupplier } from "../../test/builders";
import { actor, branchScene, openStock } from "../inventory/doc-test-helpers";

const app = createApp();

describe("bundles (CAT-09)", () => {
  it("makes a SKU a bundle of components that holds no stock of its own", async () => {
    const { owner, manager, branch } = await branchScene();
    const cashier = await actor({ roles: ["cashier"], branchIds: [branch.id] }, branch.id);
    const tea = await buildProduct(db, { variant: { pricePaisa: 25_000 } });
    const sugar = await buildProduct(db, { variant: { pricePaisa: 13_000 } });
    const combo = await buildProduct(db, { variant: { pricePaisa: 35_000 } });
    const url = `/api/v1/variants/${combo.variant.id}/bundle`;
    const components = [
      { variantId: tea.variant.id, qtyMilli: 1000 },
      { variantId: sugar.variant.id, qtyMilli: 1000 },
    ];
    expect((await request(app).put(url).set(cashier.headers).send({ components })).status).toBe(
      403,
    );
    const set = await request(app).put(url).set(manager.headers).send({ components });
    expect(set.status).toBe(200);
    expect(set.body.data).toMatchObject({
      variantId: combo.variant.id,
      isBundle: true,
      pricePaisa: 35_000,
      componentsValuePaisa: 38_000,
    });
    expect(
      set.body.data.components.map((c: { variant: { id: string } }) => c.variant.id).sort(),
    ).toEqual([tea.variant.id, sugar.variant.id].sort());

    // The bundle is never stocked or bought: its components are.
    const opening = await request(app)
      .post("/api/v1/stock/opening")
      .set(owner.headers)
      .send({
        id: newId(),
        lines: [{ variantId: combo.variant.id, qtyMilli: 1000, unitCostPaisa: 30_000 }],
      });
    expect(opening.body.error.details.rule).toBe("BUNDLE_NOT_STOCKED");
    const supplier = await buildSupplier(db);
    const order = await request(app)
      .post("/api/v1/purchase-orders")
      .set(owner.headers)
      .send({
        id: newId(),
        supplierId: supplier.id,
        lines: [{ variantId: combo.variant.id, qtyMilli: 1000, costPaisa: 30_000 }],
      });
    expect(order.body.error).toMatchObject({ details: { rule: "BUNDLE_NOT_STOCKED" } });

    // No bundle in a bundle, and a component cannot become a bundle.
    const nested = await request(app)
      .put(`/api/v1/variants/${tea.variant.id}/bundle`)
      .set(manager.headers)
      .send({
        components: [
          { variantId: sugar.variant.id, qtyMilli: 1000 },
          { variantId: combo.variant.id, qtyMilli: 1000 },
        ],
      });
    expect(nested.body.error.details.rule).toBe("BUNDLE_NESTED");
    const big = await buildProduct(db);
    const inside = await request(app)
      .put(`/api/v1/variants/${big.variant.id}/bundle`)
      .set(manager.headers)
      .send({
        components: [
          { variantId: combo.variant.id, qtyMilli: 1000 },
          { variantId: tea.variant.id, qtyMilli: 1000 },
        ],
      });
    expect(inside.body.error.details.rule).toBe("BUNDLE_NESTED");

    // Unbundling keeps the rows inactive (synced to terminals) and the SKU can take stock again.
    const unbundled = await request(app).put(url).set(manager.headers).send({ components: [] });
    expect(unbundled.body.data).toMatchObject({ isBundle: false, components: [] });
    const rows = await db
      .select()
      .from(bundleComponents)
      .where(eq(bundleComponents.bundleVariantId, combo.variant.id));
    expect(rows.map((row) => row.isActive)).toEqual([false, false]);
    await openStock(app, owner.headers, [
      { variantId: combo.variant.id, qtyMilli: 1000, unitCostPaisa: 30_000 },
    ]);
  });

  it("refuses a SKU with stock, infant formula and blocked components", async () => {
    const { owner, manager } = await branchScene();
    const stocked = await buildProduct(db);
    const part = await buildProduct(db);
    const other = await buildProduct(db);
    await openStock(app, owner.headers, [
      { variantId: stocked.variant.id, qtyMilli: 2000, unitCostPaisa: 5000 },
    ]);
    const withStock = await request(app)
      .put(`/api/v1/variants/${stocked.variant.id}/bundle`)
      .set(manager.headers)
      .send({
        components: [
          { variantId: part.variant.id, qtyMilli: 1000 },
          { variantId: other.variant.id, qtyMilli: 1000 },
        ],
      });
    expect(withStock.body.error.details.rule).toBe("BUNDLE_HAS_STOCK");

    const formula = await buildProduct(db, { restrictedClass: "infant_formula" });
    const combo = await buildProduct(db);
    const restricted = await request(app)
      .put(`/api/v1/variants/${combo.variant.id}/bundle`)
      .set(manager.headers)
      .send({
        components: [
          { variantId: part.variant.id, qtyMilli: 1000 },
          { variantId: formula.variant.id, qtyMilli: 1000 },
        ],
      });
    expect(restricted.body.error.details.rule).toBe("PROMOTION_RESTRICTED_ITEM");

    const blocked = await buildProduct(db, { status: "blocked" });
    const withBlocked = await request(app)
      .put(`/api/v1/variants/${combo.variant.id}/bundle`)
      .set(manager.headers)
      .send({
        components: [
          { variantId: part.variant.id, qtyMilli: 1000 },
          { variantId: blocked.variant.id, qtyMilli: 1000 },
        ],
      });
    expect(withBlocked.body.error.details.rule).toBe("PRODUCT_BLOCKED");
    const half = await request(app)
      .put(`/api/v1/variants/${combo.variant.id}/bundle`)
      .set(manager.headers)
      .send({
        components: [
          { variantId: part.variant.id, qtyMilli: 500 },
          { variantId: other.variant.id, qtyMilli: 1000 },
        ],
      });
    expect(half.body.error.details.rule).toBe("QTY_NOT_WHOLE");
  });
});

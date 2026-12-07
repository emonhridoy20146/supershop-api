import request from "supertest";
import { beforeAll, describe, expect, it } from "vitest";
import { db } from "../../db/client";
import { newId } from "../../lib/ids";
import { buildCategory, buildProduct, systemRole } from "../../test/builders";
import { app, crmScene, newCustomer, sell } from "../crm/test-support";
import { openStock } from "../inventory/doc-test-helpers";

beforeAll(async () => {
  await systemRole(db, "cashier");
});

describe("sales list by SKU (BIZ-08 drill-down)", () => {
  it("lists only bills with the SKU and says how much of it each sold", async () => {
    const world = await crmScene();
    const tag = newId().slice(-6);
    const category = await buildCategory(db, { name: `Drill ${tag}` });
    const [tea, sugar] = await Promise.all(
      ["Tea", "Sugar"].map((name) =>
        buildProduct(db, {
          name: `${name} ${tag}`,
          categoryId: category.id,
          variant: { pricePaisa: 10_000 },
        }),
      ),
    );
    if (!tea || !sugar) throw new Error("no products");
    await openStock(app, world.owner.headers, [
      { variantId: tea.variant.id, qtyMilli: 10_000, unitCostPaisa: 7_000 },
      { variantId: sugar.variant.id, qtyMilli: 10_000, unitCostPaisa: 7_000 },
    ]);
    const buyer = await newCustomer(world.owner.headers, { name: `Drill ${tag}` });
    const teaSale = await sell(world.cashier.headers, buyer, tea.variant.id, 3_000);
    await sell(world.cashier.headers, buyer, sugar.variant.id, 1_000);

    const listed = await request(app)
      .get("/api/v1/sales")
      .query({ variantId: tea.variant.id })
      .set(world.owner.headers);
    expect(listed.status, JSON.stringify(listed.body)).toBe(200);
    expect(listed.body.data).toHaveLength(1);
    expect(listed.body.data[0]).toMatchObject({
      id: teaSale.id,
      matched: { qtyMilli: 3_000, netPaisa: teaSale.totalPaisa },
    });
    const plain = await request(app).get("/api/v1/sales").set(world.owner.headers);
    expect(plain.body.data[0]).not.toHaveProperty("matched");
  });
});

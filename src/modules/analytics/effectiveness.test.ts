import { addBusinessDays, businessDateOf } from "@supershop/shared";
import { eq, sql } from "drizzle-orm";
import request from "supertest";
import { beforeAll, describe, expect, it } from "vitest";
import { db } from "../../db/client";
import { sales } from "../../db/schema";
import { newId } from "../../lib/ids";
import { buildCategory, buildProduct, systemRole } from "../../test/builders";
import { app, crmScene, newCustomer, sell } from "../crm/test-support";
import { openStock } from "../inventory/doc-test-helpers";

const API = "/api/v1/analytics/effectiveness";
const today = () => businessDateOf(new Date());

beforeAll(async () => {
  await systemRole(db, "cashier");
});

describe("promotion and campaign effectiveness (MKT-09)", () => {
  it("measures a promotion's uses, cost and uplift against the days before it", async () => {
    const world = await crmScene();
    const tag = newId().slice(-6);
    const category = await buildCategory(db, { name: `Oil ${tag}` });
    const oil = await buildProduct(db, {
      name: `Oil ${tag}`,
      categoryId: category.id,
      variant: { pricePaisa: 20_000 },
    });
    await openStock(app, world.owner.headers, [
      { variantId: oil.variant.id, qtyMilli: 20_000, unitCostPaisa: 15_000 },
    ]);
    const customer = await newCustomer(world.owner.headers, { name: `Oil Buyer ${tag}` });
    const before = await sell(world.cashier.headers, customer, oil.variant.id, 2000);
    // Test set-up only: the full-price bill was three days before the promotion.
    await db.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      await tx
        .update(sales)
        .set({ businessDate: addBusinessDays(today(), -3) })
        .where(eq(sales.id, before.id));
    });
    const promotion = await request(app)
      .post("/api/v1/promotions")
      .set(world.owner.headers)
      .send({
        id: newId(),
        name: `Oil 10% ${tag}`,
        config: { type: "percent", percentBp: 1000 },
        targets: [{ type: "variant", id: oil.variant.id }],
        startsAt: new Date(Date.now() - 60_000).toISOString(),
      });
    expect(promotion.status, JSON.stringify(promotion.body)).toBe(201);
    await sell(world.cashier.headers, customer, oil.variant.id, 1000);

    const res = await request(app)
      .get(
        `${API}/promotions?from=${addBusinessDays(today(), -5)}&to=${today()}&branchId=${world.branch.id}&promotionId=${promotion.body.data.id}`,
      )
      .set(world.owner.headers);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.data).toHaveLength(1);
    const row = res.body.data[0];
    expect(row).toMatchObject({
      promotion: { id: promotion.body.data.id, type: "percent" },
      days: 1,
      bills: 1,
      customers: 1,
      discountPaisa: 2000,
      fundedPaisa: 0,
      costPaisa: 2000,
      qtyMilli: 1000,
      // 2 units over the 28 days before it started; 1 unit on its one day.
      baselineDailyMilli: 71,
      dailyMilli: 1000,
      couponsIssued: 0,
      redemptionBp: null,
    });
    expect(row.upliftBp).toBeGreaterThan(100_000);
    expect(row.marginPaisa).not.toBeNull();

    const campaigns = await request(app)
      .get(`${API}/campaigns?from=${today()}&to=${today()}`)
      .set(world.owner.headers);
    expect(campaigns.status, JSON.stringify(campaigns.body)).toBe(200);
    expect(Array.isArray(campaigns.body.data)).toBe(true);
    expect(
      (
        await request(app)
          .get(`${API}/promotions?from=${today()}&to=${today()}`)
          .set(world.cashier.headers)
      ).status,
    ).toBe(403);
  });
});

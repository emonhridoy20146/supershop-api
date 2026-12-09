import { addBusinessDays, businessDateOf, paisa } from "@supershop/shared";
import { and, eq, lt, sql } from "drizzle-orm";
import request from "supertest";
import { beforeAll, describe, expect, it } from "vitest";
import { buildCategory, buildProduct, systemRole } from "../test/builders";
import { app, crmScene } from "../modules/crm/test-support";
import { openStock } from "../modules/inventory/doc-test-helpers";
import { db } from "./client";
import { customers, promotions, promotionTargets, sales, shifts, terminals } from "./schema";
import { newId } from "../lib/ids";
import { seedHistory } from "./seed-history";

beforeAll(async () => {
  await systemRole(db, "cashier");
});

describe("development sales history (D-185)", () => {
  it("sells on past days through the sale service, then forecasts from it", async () => {
    const world = await crmScene();
    const category = await buildCategory(db, { name: `History ${world.branch.code}` });
    const tea = await buildProduct(db, {
      name: `Tea ${world.branch.code}`,
      categoryId: category.id,
      variant: { pricePaisa: 5_000 },
    });
    await openStock(app, world.owner.headers, [
      { variantId: tea.variant.id, qtyMilli: 500_000, unitCostPaisa: 3_000 },
    ]);
    const result = await seedHistory({
      branch: world.branch.id,
      days: 28,
      perDay: 1,
      skus: [tea.variant.sku],
    });
    const today = businessDateOf(new Date());
    expect(result).toMatchObject({
      sales: 28,
      variants: 1,
      from: addBusinessDays(today, -28),
      to: addBusinessDays(today, -1),
    });
    expect(result.forecastVariants).toBeGreaterThan(0);
    const [past] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(sales)
      .where(and(eq(sales.branchId, world.branch.id), lt(sales.businessDate, today)));
    expect(past?.count).toBe(28);
  });

  it("prices each past bill with the promotions of that day, ended ones included", async () => {
    const world = await crmScene();
    const category = await buildCategory(db, { name: `Promo history ${world.branch.code}` });
    const rice = await buildProduct(db, {
      name: `Rice ${world.branch.code}`,
      categoryId: category.id,
      variant: { pricePaisa: 6_000 },
    });
    await openStock(app, world.owner.headers, [
      { variantId: rice.variant.id, qtyMilli: 500_000, unitCostPaisa: 4_000 },
    ]);
    const day = 24 * 3_600_000;
    const promotionId = newId();
    await db.insert(promotions).values({
      id: promotionId,
      name: `Ended 10 % ${world.branch.code}`,
      type: "percent",
      config: { type: "percent", percentBp: 1000 },
      startsAt: new Date(Date.now() - 30 * day),
      endsAt: new Date(Date.now() - 5 * day),
    });
    await db.insert(promotionTargets).values({
      id: newId(),
      promotionId,
      targetType: "variant",
      targetId: rice.variant.id,
    });

    const result = await seedHistory({
      branch: world.branch.id,
      days: 10,
      perDay: 1,
      skus: [rice.variant.sku],
    });
    expect(result.sales).toBe(10);
    const rows = await db
      .select({ soldAt: sales.soldAt, discount: sales.discountPaisa })
      .from(sales)
      .where(eq(sales.branchId, world.branch.id));
    // Bills while the promotion ran carry its discount; the ones after it ended do not.
    const ended = Date.now() - 5 * day;
    const during = rows.filter((row) => row.soldAt.getTime() < ended);
    const after = rows.filter((row) => row.soldAt.getTime() >= ended);
    expect(during.length).toBeGreaterThan(0);
    expect(after.length).toBeGreaterThan(0);
    expect(during.every((row) => row.discount > 0)).toBe(true);
    expect(after.every((row) => row.discount === 0)).toBe(true);
  });

  it("puts a few bills of last month on a credit account, so its monthly invoice can be issued", async () => {
    const world = await crmScene();
    const soap = await buildProduct(db, {
      name: `Soap ${world.branch.code}`,
      variant: { pricePaisa: 4_000 },
    });
    await openStock(app, world.owner.headers, [
      { variantId: soap.variant.id, qtyMilli: 500_000, unitCostPaisa: 3_000 },
    ]);
    const customerId = newId();
    await db.insert(customers).values({
      id: customerId,
      code: `C${customerId.slice(-7).toUpperCase()}`,
      name: "Upazila Health Complex",
      homeBranchId: world.branch.id,
    });
    await request(app)
      .post("/api/v1/credit-accounts")
      .set(world.owner.headers)
      .send({
        customerId,
        limitPaisa: 10_000_000,
        termsDays: 60,
        accountType: "institutional",
        reason: "Canteen",
      })
      .expect(201);
    // The earlier shared seed cashier left its shift open on the old "HIST" counter (D-185).
    const oldCounter = newId();
    await db.insert(terminals).values({
      id: oldCounter,
      branchId: world.branch.id,
      code: "HIST",
      name: "History seed",
      type: "web",
    });
    await db.insert(shifts).values({
      id: newId(),
      branchId: world.branch.id,
      terminalId: oldCounter,
      cashierId: world.owner.user.id,
      number: `SH-${oldCounter.slice(-8)}`,
      businessDate: businessDateOf(new Date()),
      openedAt: new Date(),
      openingFloatPaisa: paisa(0),
    });
    const result = await seedHistory({
      branch: world.branch.id,
      days: 62,
      perDay: 1,
      skus: [soap.variant.sku],
      creditCustomer: customerId,
      creditBills: 2,
    });
    expect(result.creditSales).toBe(2);
    const today = businessDateOf(new Date());
    const lastMonth = addBusinessDays(`${today.slice(0, 7)}-01`, -1).slice(0, 7);
    const issued = await request(app)
      .post("/api/v1/credit-month-invoices")
      .set(world.owner.headers)
      .send({ id: newId(), customerId, period: lastMonth });
    expect(issued.status, JSON.stringify(issued.body)).toBe(201);
    expect(issued.body.data.lines ?? issued.body.data.sales).toHaveLength(2);
  });
});

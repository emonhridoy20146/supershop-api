import { addBusinessDays, businessDateOf } from "@supershop/shared";
import { and, eq, lt, sql } from "drizzle-orm";
import { beforeAll, describe, expect, it } from "vitest";
import { buildCategory, buildProduct, systemRole } from "../test/builders";
import { app, crmScene } from "../modules/crm/test-support";
import { openStock } from "../modules/inventory/doc-test-helpers";
import { db } from "./client";
import { sales } from "./schema";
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
});

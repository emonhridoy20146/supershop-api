import { addBusinessDays, businessDateOf } from "@supershop/shared";
import { and, eq, inArray, lt, sql } from "drizzle-orm";
import { beforeAll, describe, expect, it } from "vitest";
import { systemRole } from "../test/builders";
import { crmScene } from "../modules/crm/test-support";
import { db } from "./client";
import { newId } from "../lib/ids";
import { products, sales, stockMovements, units, users, variants } from "./schema";
import { SEED_UNITS } from "./seed";
import { DEMO_ITEMS, DEMO_STAFF, seedDemo } from "./seed-demo";

const DAYS = 2;
const BILLS_PER_DAY = 2;

beforeAll(async () => {
  await systemRole(db, "cashier");
  await systemRole(db, "manager");
  // The demo shop sells by the piece and by the kilogram: the units pnpm db:seed adds.
  await db
    .insert(units)
    .values(
      SEED_UNITS.filter((unit) => unit.code === "pc" || unit.code === "kg").map((unit) => ({
        id: newId(),
        ...unit,
      })),
    )
    .onConflictDoNothing();
});

describe("demo shop seed (D-248)", () => {
  it("builds the demo shop with stock, staff and past bills, and adds nothing on a second run", async () => {
    const world = await crmScene();
    const options = {
      branch: world.branch.code,
      days: DAYS,
      billsPerDay: BILLS_PER_DAY,
      staffPassword: "Upazila-trial-77",
    };
    const first = await seedDemo(options);
    const today = businessDateOf(new Date());
    expect(first.from).toBe(addBusinessDays(today, -DAYS));
    expect(first.to).toBe(addBusinessDays(today, -1));
    expect(first.bills).toBeGreaterThanOrEqual(DAYS * BILLS_PER_DAY);

    const demo = await db
      .select({ id: products.id })
      .from(products)
      .where(
        inArray(
          products.name,
          DEMO_ITEMS.map((entry) => entry.name),
        ),
      );
    expect(demo).toHaveLength(DEMO_ITEMS.length);
    // The till shows the variant's name: each demo product's one variant carries its own name.
    const named = await db
      .select({ product: products.name, variant: variants.name })
      .from(variants)
      .innerJoin(products, eq(products.id, variants.productId))
      .where(
        inArray(
          products.id,
          demo.map((row) => row.id),
        ),
      );
    expect(named.every((row) => row.variant === row.product)).toBe(true);
    const opened = await db
      .select({ count: sql<number>`count(distinct ${stockMovements.variantId})::int` })
      .from(stockMovements)
      .where(and(eq(stockMovements.branchId, world.branch.id), eq(stockMovements.type, "opening")));
    expect(opened[0]?.count).toBe(DEMO_ITEMS.length);
    const past = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(sales)
      .where(and(eq(sales.branchId, world.branch.id), lt(sales.businessDate, today)));
    expect(past[0]?.count).toBe(first.bills);

    const staff = await db
      .select({ username: users.username, mustChange: users.mustChangePassword })
      .from(users)
      .where(
        inArray(
          users.username,
          DEMO_STAFF.map((person) => person.username),
        ),
      );
    expect(staff).toHaveLength(DEMO_STAFF.length);
    expect(staff.every((person) => person.mustChange)).toBe(true);

    const again = await seedDemo(options);
    expect(again).toMatchObject({ products: 0, bills: 0 });
    expect(again.staff.every((person) => person.password === null && person.pin === null)).toBe(
      true,
    );
  });
});

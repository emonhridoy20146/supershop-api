import { eq, sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { db, type Tx } from "../../db/client";
import {
  business,
  categories,
  locations,
  products,
  stockBatches,
  stockLevels,
  stockMovements,
  units,
  variantCosts,
  variants,
} from "../../db/schema";
import { AppError } from "../../lib/errors";
import { newId } from "../../lib/ids";
import { systemContext } from "../../lib/request-context";
import { buildBranch, buildBusiness } from "../../test/builders";
import { withRollback } from "../../test/db";
import * as ledger from "./stock-ledger.service";

const context = systemContext("test");
const TODAY = "2026-11-29";
let sequence = 0;

async function scene(
  tx: Tx,
  options: { trackExpiry?: boolean; saleType?: "piece" | "weight" } = {},
) {
  sequence += 1;
  const branch = await buildBranch(tx);
  const rows = await tx.select().from(locations).where(eq(locations.branchId, branch.id));
  const location = (code: string) => {
    const row = rows.find((candidate) => candidate.code === code);
    if (!row) throw new Error(`no location ${code}`);
    return row.id;
  };
  const unitId = newId();
  await tx
    .insert(units)
    .values({
      id: unitId,
      code: `u${"abcdefghij"[sequence % 10]}${"abcdefghij"[Math.floor(sequence / 10) % 10]}`,
      name: "Unit",
      allowsFraction: true,
    })
    .onConflictDoNothing();
  const [unit] = await tx.select().from(units).limit(1);
  const categoryId = newId();
  await tx
    .insert(categories)
    .values({ id: categoryId, name: `Cat ${categoryId}`, slug: `cat-${categoryId}`, depth: 1 });
  const productId = newId();
  await tx.insert(products).values({
    id: productId,
    name: "Rice",
    slug: `rice-${productId}`,
    categoryId,
    baseUnitId: unit?.id ?? unitId,
    saleType: options.saleType ?? "piece",
    vatRateBp: 0,
    trackExpiry: options.trackExpiry ?? false,
  });
  const variantId = newId();
  await tx.insert(variants).values({
    id: variantId,
    productId,
    sku: `SKU-${sequence}-${variantId.slice(-6).toUpperCase()}`,
    name: "Rice 1 kg",
    pricePaisa: 9000,
  });
  const ref = (refType = "test") => ({ refType, refId: newId(), businessDate: TODAY });
  const base = { branchId: branch.id, variantId, locationId: location("FLOOR") };
  return { branch, variantId, location, ref, base };
}

async function costOf(tx: Tx, variantId: string, branchId: string) {
  const [row] = await tx
    .select()
    .from(variantCosts)
    .where(
      sql`${variantCosts.variantId} = ${variantId} and ${variantCosts.branchId} = ${branchId}`,
    );
  if (!row) throw new Error("no cost row");
  return row;
}

async function expectRule(promise: Promise<unknown>, rule: string) {
  const error = await promise.then(
    () => undefined,
    (caught: unknown) => caught,
  );
  expect(error).toBeInstanceOf(AppError);
  expect((error as AppError).details).toMatchObject({ rule });
}

/** docs/03-database.md §3.1: every cached level equals the sum of its movements. */
async function expectLevelsMatchMovements(tx: Tx, variantId: string) {
  const levels = await tx.execute<{
    location_id: string;
    batch_id: string | null;
    qty: string;
  }>(sql`
    select location_id, batch_id, qty_milli::text as qty from stock_levels where variant_id = ${variantId}`);
  const sums = await tx.execute<{ location_id: string; batch_id: string | null; qty: string }>(sql`
    select location_id, batch_id, sum(qty_milli)::text as qty from stock_movements
    where variant_id = ${variantId} group by location_id, batch_id`);
  const key = (row: { location_id: string; batch_id: string | null }) =>
    `${row.location_id}:${row.batch_id ?? "-"}`;
  const fromLevels = Object.fromEntries(levels.rows.map((row) => [key(row), Number(row.qty)]));
  const fromMovements = Object.fromEntries(sums.rows.map((row) => [key(row), Number(row.qty)]));
  expect(fromLevels).toEqual(fromMovements);
  const [cost] = await tx.select().from(variantCosts).where(eq(variantCosts.variantId, variantId));
  expect(cost?.onHandMilli).toBe(Object.values(fromLevels).reduce((sum, qty) => sum + qty, 0));
}

describe("weighted-average cost (docs/07 §7.2)", () => {
  it("averages receipts by quantity, takes the receipt cost from zero stock, and lets free units lower it", () =>
    withRollback(async (tx) => {
      const { base, branch, variantId, ref } = await scene(tx);
      const first = await ledger.receive(tx, context, {
        ...base,
        type: "purchase",
        qtyMilli: 10_000,
        valuePaisa: 100_000,
        setLastCost: true,
        ref: ref(),
      });
      expect(first).toMatchObject({
        unitCostPaisa: 10_000,
        avgCostPaisa: 10_000,
        onHandMilli: 10_000,
      });

      // (10 × 100.00 + 5 × 130.00) ÷ 15 = 110.00
      const second = await ledger.receive(tx, context, {
        ...base,
        type: "purchase",
        qtyMilli: 5000,
        valuePaisa: 65_000,
        setLastCost: true,
        ref: ref(),
      });
      expect(second.avgCostPaisa).toBe(11_000);

      // 10 paid + 2 free at 120.00 for the paid ones: unit cost 100.00 → (15 × 110 + 12 × 100) ÷ 27
      const withFree = await ledger.receive(tx, context, {
        ...base,
        type: "purchase",
        qtyMilli: 12_000,
        valuePaisa: 120_000,
        setLastCost: true,
        ref: ref(),
      });
      expect(withFree.unitCostPaisa).toBe(10_000);
      expect(withFree.avgCostPaisa).toBe(10_556); // 2 850 000 ÷ 27 = 105 555.56 → half-up

      expect(await costOf(tx, variantId, branch.id)).toMatchObject({
        avgCostPaisa: 10_556,
        lastCostPaisa: 10_000,
        onHandMilli: 27_000,
      });
    }));

  it("keeps the average when stock leaves, and records the cost of each issue", () =>
    withRollback(async (tx) => {
      const { base, branch, variantId, ref } = await scene(tx);
      await ledger.receive(tx, context, {
        ...base,
        type: "purchase",
        qtyMilli: 10_000,
        valuePaisa: 100_000,
        ref: ref(),
      });
      await ledger.receive(tx, context, {
        ...base,
        type: "purchase",
        qtyMilli: 10_000,
        valuePaisa: 120_000,
        ref: ref(),
      });
      const sale = await ledger.issue(tx, context, {
        ...base,
        type: "sale",
        qtyMilli: 3000,
        ref: ref("sale"),
      });
      expect(sale).toMatchObject({
        unitCostPaisa: 11_000,
        valuePaisa: 33_000,
        onHandMilli: 17_000,
        wentNegative: false,
      });
      expect((await costOf(tx, variantId, branch.id)).avgCostPaisa).toBe(11_000);
      const [movement] = await tx
        .select()
        .from(stockMovements)
        .where(eq(stockMovements.type, "sale"));
      expect(movement).toMatchObject({
        qtyMilli: -3000,
        unitCostPaisa: 11_000,
        balanceAfterMilli: 17_000,
      });
    }));

  it("restarts from the receipt cost when stock was at or below zero", () =>
    withRollback(async (tx) => {
      const { base, ref } = await scene(tx);
      await ledger.receive(tx, context, {
        ...base,
        type: "purchase",
        qtyMilli: 2000,
        valuePaisa: 20_000,
        ref: ref(),
      });
      await ledger.issue(tx, context, {
        ...base,
        type: "sale",
        qtyMilli: 5000,
        allowNegative: true,
        ref: ref("sale"),
      });
      const receipt = await ledger.receive(tx, context, {
        ...base,
        type: "purchase",
        qtyMilli: 10_000,
        valuePaisa: 150_000,
        ref: ref(),
      });
      expect(receipt).toMatchObject({ avgCostPaisa: 15_000, onHandMilli: 7000 });
    }));

  it("brings found stock in at the average without changing it", () =>
    withRollback(async (tx) => {
      const { base, ref } = await scene(tx);
      await ledger.receive(tx, context, {
        ...base,
        type: "purchase",
        qtyMilli: 4000,
        valuePaisa: 50_000,
        ref: ref(),
      });
      const found = await ledger.receive(tx, context, {
        ...base,
        type: "adjustment",
        qtyMilli: 1000,
        valuePaisa: "at_average",
        ref: ref("adjustment"),
      });
      expect(found).toMatchObject({
        unitCostPaisa: 12_500,
        valuePaisa: 12_500,
        avgCostPaisa: 12_500,
        onHandMilli: 5000,
      });
    }));
});

describe("every movement type", () => {
  it("writes one signed ledger row per change and keeps levels equal to the sum of movements", () =>
    withRollback(async (tx) => {
      const { base, variantId, location, ref } = await scene(tx);
      const ins = [
        "opening",
        "purchase",
        "sale_return",
        "transfer_in",
        "adjustment",
        "count",
        "repack_in",
      ] as const;
      for (const type of ins) {
        await ledger.receive(tx, context, {
          ...base,
          type,
          qtyMilli: 10_000,
          valuePaisa: 100_000,
          ref: ref(type),
        });
      }
      const outs = [
        "sale",
        "purchase_return",
        "transfer_out",
        "adjustment",
        "count",
        "repack_out",
        "destruction",
      ] as const;
      for (const type of outs) {
        await ledger.issue(tx, context, { ...base, type, qtyMilli: 2000, ref: ref(type) });
      }
      await ledger.relocate(tx, context, {
        branchId: base.branchId,
        variantId,
        fromLocationId: location("FLOOR"),
        toLocationId: location("DMG"),
        qtyMilli: 6000,
        ref: ref("relocation"),
      });

      const movements = await tx
        .select()
        .from(stockMovements)
        .where(eq(stockMovements.variantId, variantId));
      const byType = (type: string) =>
        movements
          .filter((row) => row.type === type)
          .map((row) => row.qtyMilli)
          .sort((a, b) => a - b);
      expect(byType("opening")).toEqual([10_000]);
      expect(byType("purchase")).toEqual([10_000]);
      expect(byType("sale")).toEqual([-2000]);
      expect(byType("destruction")).toEqual([-2000]);
      expect(byType("adjustment")).toEqual([-2000, 10_000]);
      expect(byType("count")).toEqual([-2000, 10_000]);
      expect(byType("relocation")).toEqual([-6000, 6000]);
      expect(new Set(movements.map((row) => row.type)).size).toBe(13);

      const levels = await tx
        .select()
        .from(stockLevels)
        .where(eq(stockLevels.variantId, variantId));
      expect(levels.find((row) => row.locationId === location("FLOOR"))?.qtyMilli).toBe(50_000);
      expect(levels.find((row) => row.locationId === location("DMG"))?.qtyMilli).toBe(6000);
      await expectLevelsMatchMovements(tx, variantId);
    }));

  it("is append-only: the service never updates or deletes a movement", () =>
    withRollback(async (tx) => {
      const { base, variantId, ref } = await scene(tx);
      await ledger.receive(tx, context, {
        ...base,
        type: "purchase",
        qtyMilli: 1000,
        valuePaisa: 1000,
        ref: ref(),
      });
      await ledger.issue(tx, context, { ...base, type: "sale", qtyMilli: 1000, ref: ref() });
      const rows = await tx
        .select()
        .from(stockMovements)
        .where(eq(stockMovements.variantId, variantId));
      expect(rows.map((row) => row.balanceAfterMilli).sort((a, b) => a - b)).toEqual([0, 1000]);
    }));
});

describe("batches and FEFO (docs/07 §7.4)", () => {
  const batch = (expiryDate: string, batchNo: string) => ({
    batchNo,
    expiryDate,
    manufactureDate: null,
    mrpPaisa: 12_000,
  });

  it("takes the batch that expires first, across batches, and never an expired one", () =>
    withRollback(async (tx) => {
      const { base, variantId, ref } = await scene(tx, { trackExpiry: true });
      const late = await ledger.receive(tx, context, {
        ...base,
        type: "purchase",
        qtyMilli: 5000,
        valuePaisa: 50_000,
        newBatch: batch("2027-06-30", "LATE"),
        ref: ref(),
      });
      const early = await ledger.receive(tx, context, {
        ...base,
        type: "purchase",
        qtyMilli: 3000,
        valuePaisa: 30_000,
        newBatch: batch("2026-12-31", "EARLY"),
        ref: ref(),
      });
      const expired = await ledger.receive(tx, context, {
        ...base,
        type: "purchase",
        qtyMilli: 4000,
        valuePaisa: 40_000,
        newBatch: batch("2026-11-28", "OLD"),
        ref: ref(),
      });

      const sale = await ledger.issue(tx, context, {
        ...base,
        type: "sale",
        qtyMilli: 4000,
        ref: ref("sale"),
      });
      expect(sale.parts).toEqual([
        { batchId: early.batchId, qtyMilli: 3000 },
        { batchId: late.batchId, qtyMilli: 1000 },
      ]);

      // 4 sellable units remain (LATE); the 4 expired ones cannot be sold.
      await expectRule(
        ledger.issue(tx, context, { ...base, type: "sale", qtyMilli: 5000, ref: ref("sale") }),
        "BATCH_EXPIRED",
      );
      await expectRule(
        ledger.issue(tx, context, {
          ...base,
          type: "sale",
          qtyMilli: 1000,
          batchId: expired.batchId,
          ref: ref("sale"),
        }),
        "BATCH_EXPIRED",
      );

      // A return to the supplier may take the expired batch, and takes it first.
      const back = await ledger.issue(tx, context, {
        ...base,
        type: "purchase_return",
        qtyMilli: 4000,
        allowExpired: true,
        ref: ref("purchase_return"),
      });
      expect(back.parts).toEqual([{ batchId: expired.batchId, qtyMilli: 4000 }]);

      const [stored] = await tx
        .select()
        .from(stockBatches)
        .where(eq(stockBatches.id, early.batchId ?? ""));
      expect(stored).toMatchObject({
        batchNo: "EARLY",
        expiryDate: "2026-12-31",
        costPaisa: 10_000,
        mrpPaisa: 12_000,
        sourceType: "test",
      });
      await expectLevelsMatchMovements(tx, variantId);
    }));

  it("sells a batch on its expiry date itself", () =>
    withRollback(async (tx) => {
      const { base, ref } = await scene(tx, { trackExpiry: true });
      await ledger.receive(tx, context, {
        ...base,
        type: "purchase",
        qtyMilli: 1000,
        valuePaisa: 1000,
        newBatch: batch(TODAY, "TODAY"),
        ref: ref(),
      });
      const sale = await ledger.issue(tx, context, {
        ...base,
        type: "sale",
        qtyMilli: 1000,
        ref: ref("sale"),
      });
      expect(sale.parts).toHaveLength(1);
    }));

  it("needs an expiry date for an expiry-tracked product", () =>
    withRollback(async (tx) => {
      const { base, ref } = await scene(tx, { trackExpiry: true });
      await expectRule(
        ledger.receive(tx, context, {
          ...base,
          type: "purchase",
          qtyMilli: 1000,
          valuePaisa: 1000,
          ref: ref(),
        }),
        "EXPIRY_REQUIRED",
      );
      await expectRule(
        ledger.receive(tx, context, {
          ...base,
          type: "purchase",
          qtyMilli: 1000,
          valuePaisa: 1000,
          newBatch: { batchNo: "X", expiryDate: null, manufactureDate: null, mrpPaisa: null },
          ref: ref(),
        }),
        "EXPIRY_REQUIRED",
      );
    }));

  it("refuses a batch of another product or branch", () =>
    withRollback(async (tx) => {
      const one = await scene(tx, { trackExpiry: true });
      const other = await scene(tx, { trackExpiry: true });
      const received = await ledger.receive(tx, context, {
        ...one.base,
        type: "purchase",
        qtyMilli: 1000,
        valuePaisa: 1000,
        newBatch: batch("2027-01-01", "A"),
        ref: one.ref(),
      });
      await expect(
        ledger.issue(tx, context, {
          ...other.base,
          type: "sale",
          qtyMilli: 1000,
          batchId: received.batchId,
          ref: other.ref(),
        }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
    }));
});

describe("negative stock (docs/07 §7.5)", () => {
  it("never lets a back-office document take more than there is", () =>
    withRollback(async (tx) => {
      const { base, variantId, ref } = await scene(tx);
      await ledger.receive(tx, context, {
        ...base,
        type: "purchase",
        qtyMilli: 2000,
        valuePaisa: 2000,
        ref: ref(),
      });
      for (const type of ["transfer_out", "adjustment", "purchase_return"] as const) {
        const attempt = ledger.issue(tx, context, {
          ...base,
          type,
          qtyMilli: 3000,
          ref: ref(type),
        });
        await expectRule(attempt, "NEGATIVE_STOCK");
      }
      const error = await ledger
        .issue(tx, context, { ...base, type: "adjustment", qtyMilli: 3000, ref: ref() })
        .catch((caught: unknown) => caught);
      expect((error as AppError).details).toMatchObject({
        requestedMilli: 3000,
        availableMilli: 2000,
      });
      expect(
        await tx.select().from(stockMovements).where(eq(stockMovements.variantId, variantId)),
      ).toHaveLength(1);
    }));

  it("lets a POS sale go negative when allowed, flags it, and stays consistent", () =>
    withRollback(async (tx) => {
      const { base, variantId, ref } = await scene(tx);
      await ledger.receive(tx, context, {
        ...base,
        type: "purchase",
        qtyMilli: 2000,
        valuePaisa: 20_000,
        ref: ref(),
      });
      const sale = await ledger.issue(tx, context, {
        ...base,
        type: "sale",
        qtyMilli: 5000,
        allowNegative: true,
        ref: ref("sale"),
      });
      expect(sale).toMatchObject({ wentNegative: true, onHandMilli: -3000, unitCostPaisa: 10_000 });
      const [movement] = await tx
        .select()
        .from(stockMovements)
        .where(eq(stockMovements.type, "sale"));
      expect(movement).toMatchObject({
        qtyMilli: -5000,
        wentNegative: true,
        balanceAfterMilli: -3000,
      });
      await expectLevelsMatchMovements(tx, variantId);
    }));
});

describe("guards", () => {
  it("counts piece products in whole units but weighs others to the gram", () =>
    withRollback(async (tx) => {
      const piece = await scene(tx);
      await expectRule(
        ledger.receive(tx, context, {
          ...piece.base,
          type: "purchase",
          qtyMilli: 1500,
          valuePaisa: 1000,
          ref: piece.ref(),
        }),
        "QTY_NOT_WHOLE",
      );
      const weighed = await scene(tx, { saleType: "weight" });
      const receipt = await ledger.receive(tx, context, {
        ...weighed.base,
        type: "purchase",
        qtyMilli: 1250,
        valuePaisa: 10_000,
        ref: weighed.ref(),
      });
      expect(receipt.unitCostPaisa).toBe(8000);
    }));

  it("refuses a location of another branch, an inactive location, and a date in a locked period", () =>
    withRollback(async (tx) => {
      const one = await scene(tx);
      const other = await scene(tx);
      await expect(
        ledger.receive(tx, context, {
          ...one.base,
          locationId: other.location("FLOOR"),
          type: "purchase",
          qtyMilli: 1000,
          valuePaisa: 1,
          ref: one.ref(),
        }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });

      await tx
        .update(locations)
        .set({ isActive: false })
        .where(eq(locations.id, one.location("BACK")));
      await expectRule(
        ledger.receive(tx, context, {
          ...one.base,
          locationId: one.location("BACK"),
          type: "purchase",
          qtyMilli: 1000,
          valuePaisa: 1,
          ref: one.ref(),
        }),
        "LOCATION_INACTIVE",
      );

      await buildBusiness(tx);
      await tx.update(business).set({ periodLockDate: TODAY });
      await expectRule(
        ledger.receive(tx, context, {
          ...one.base,
          type: "purchase",
          qtyMilli: 1000,
          valuePaisa: 1,
          ref: one.ref(),
        }),
        "PERIOD_LOCKED",
      );
      await expectRule(
        ledger.issue(tx, context, {
          ...one.base,
          type: "sale",
          qtyMilli: 1000,
          allowNegative: true,
          ref: one.ref(),
        }),
        "PERIOD_LOCKED",
      );
    }));

  it("moves stock between locations without changing branch stock or cost, and not more than is there", () =>
    withRollback(async (tx) => {
      const { base, branch, variantId, location, ref } = await scene(tx);
      await ledger.receive(tx, context, {
        ...base,
        type: "purchase",
        qtyMilli: 5000,
        valuePaisa: 50_000,
        ref: ref(),
      });
      const move = {
        branchId: branch.id,
        variantId,
        fromLocationId: location("FLOOR"),
        toLocationId: location("BACK"),
      };
      await ledger.relocate(tx, context, { ...move, qtyMilli: 2000, ref: ref("relocation") });
      expect(await costOf(tx, variantId, branch.id)).toMatchObject({
        onHandMilli: 5000,
        avgCostPaisa: 10_000,
      });
      await expectRule(
        ledger.relocate(tx, context, { ...move, qtyMilli: 4000, ref: ref("relocation") }),
        "NEGATIVE_STOCK",
      );
      await expectLevelsMatchMovements(tx, variantId);
    }));
});

describe("concurrency", () => {
  it("serialises receipts and sales of one SKU so stock and average cost stay exact", async () => {
    const setup = await db.transaction((tx) => scene(tx, { saleType: "weight" }));
    const { base, branch, variantId, ref } = setup;
    await db.transaction((tx) =>
      ledger.receive(tx, context, {
        ...base,
        type: "opening",
        qtyMilli: 100_000,
        valuePaisa: 1_000_000,
        ref: ref(),
      }),
    );

    const receipts = Array.from({ length: 10 }, () =>
      db.transaction((tx) =>
        ledger.receive(tx, context, {
          ...base,
          type: "purchase",
          qtyMilli: 10_000,
          valuePaisa: 100_000,
          ref: ref(),
        }),
      ),
    );
    const sales = Array.from({ length: 20 }, () =>
      db.transaction((tx) =>
        ledger.issue(tx, context, { ...base, type: "sale", qtyMilli: 2500, ref: ref("sale") }),
      ),
    );
    await Promise.all([...receipts, ...sales]);

    await db.transaction(async (tx) => {
      expect(await costOf(tx, variantId, branch.id)).toMatchObject({
        onHandMilli: 150_000,
        avgCostPaisa: 10_000,
      });
      await expectLevelsMatchMovements(tx, variantId);
      const rows = await tx
        .select()
        .from(stockMovements)
        .where(eq(stockMovements.variantId, variantId));
      // The running balances form one unbroken chain from zero: every change started from the
      // stock the previous one left, so no two changes saw the same starting point.
      const unused = [...rows].sort((x, y) => x.createdAt.getTime() - y.createdAt.getTime());
      let balance = 0;
      while (unused.length > 0) {
        const index = unused.findIndex((row) => row.balanceAfterMilli - row.qtyMilli === balance);
        expect(index, `no movement continues from ${balance}`).toBeGreaterThanOrEqual(0);
        const [next] = unused.splice(index, 1);
        balance = next?.balanceAfterMilli ?? balance;
      }
      expect(balance).toBe(150_000);
    });
  });

  it("never oversells when many back-office issues race for the last units", async () => {
    const { base, variantId, ref } = await db.transaction((tx) => scene(tx));
    await db.transaction((tx) =>
      ledger.receive(tx, context, {
        ...base,
        type: "opening",
        qtyMilli: 5000,
        valuePaisa: 5000,
        ref: ref(),
      }),
    );
    const results = await Promise.allSettled(
      Array.from({ length: 12 }, () =>
        db.transaction((tx) =>
          ledger.issue(tx, context, {
            ...base,
            type: "adjustment",
            qtyMilli: 1000,
            ref: ref("adjustment"),
          }),
        ),
      ),
    );
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(5);
    const [level] = await db.select().from(stockLevels).where(eq(stockLevels.variantId, variantId));
    expect(level?.qtyMilli).toBe(0);
  });
});

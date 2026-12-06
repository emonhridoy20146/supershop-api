import { eq } from "drizzle-orm";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { createApp } from "../../app";
import { db } from "../../db/client";
import {
  auditLog,
  branches,
  products,
  repackItems,
  repacks,
  units,
  variants,
} from "../../db/schema";
import { newId } from "../../lib/ids";
import {
  actor,
  branchScene,
  costOf,
  expectLevelsMatchMovements,
  movementsOf,
  onHand,
  openStock,
  type Headers,
} from "./doc-test-helpers";
import { buildBusiness } from "../../test/builders";
import { insertTestVariant } from "./test-helpers";

const app = createApp();

function repack(headers: Headers, body: object, id = newId()) {
  return request(app)
    .post("/api/v1/repacks")
    .set(headers)
    .send({ id, ...body });
}

/** A branch with a 50 kg sack SKU (sold by weight) at 61.37 per kg, and two pack SKUs. */
async function sackScene() {
  const scene = await branchScene();
  const sack = await insertTestVariant(db, { saleType: "weight", name: "Rice 50 kg sack" });
  const oneKg = await insertTestVariant(db, { name: "Rice 1 kg pack" });
  const halfKg = await insertTestVariant(db, { name: "Rice 500 g pack" });
  await openStock(app, scene.owner.headers, [
    { variantId: sack.variantId, qtyMilli: 100_000, unitCostPaisa: 6137 },
  ]);
  return { ...scene, sack, oneKg, halfKg };
}

describe("repacking (CAT-10)", () => {
  it("moves the whole input value to the outputs and records the wastage, once per id", async () => {
    const { keeper, manager, branch, sack, oneKg, halfKg } = await sackScene();
    const id = newId();
    const body = {
      input: { variantId: sack.variantId, qtyMilli: 50_000 },
      outputs: [
        { variantId: oneKg.variantId, qtyMilli: 30_000, contentMilli: 1000 },
        { variantId: halfKg.variantId, qtyMilli: 37_000, contentMilli: 500 },
      ],
      notes: "Morning shift",
    };
    const created = await repack(keeper.headers, body, id);
    expect(created.status).toBe(201);
    expect(created.body.data).toMatchObject({
      id,
      branch: { id: branch.id },
      location: { code: "FLOOR" },
      input: { variant: { id: sack.variantId }, batch: null, qtyMilli: 50_000 },
      outputs: [
        { variant: { id: oneKg.variantId }, qtyMilli: 30_000, contentMilli: 1000, batch: null },
        { variant: { id: halfKg.variantId }, qtyMilli: 37_000, contentMilli: 500, batch: null },
      ],
      // 50 − (30 × 1 + 37 × 0.5) = 1.5 kg lost
      wastageMilli: 1500,
      notes: "Morning shift",
      createdBy: { id: keeper.id },
    });
    expect(created.body.data.number).toMatch(/^RP/);
    // The keeper has no cost.view.
    expect(created.body.data.input).not.toHaveProperty("valuePaisa");
    expect(created.body.data.outputs[0]).not.toHaveProperty("unitCostPaisa");

    const again = await repack(keeper.headers, body, id);
    expect(again.status).toBe(200);
    expect(await db.$count(repacks, eq(repacks.id, id))).toBe(1);
    expect(await movementsOf("repack", id)).toHaveLength(3);

    const seen = await request(app).get(`/api/v1/repacks/${id}`).set(manager.headers);
    const { input, outputs } = seen.body.data as {
      input: { valuePaisa: number };
      outputs: { valuePaisa: number; unitCostPaisa: number }[];
    };
    // 50 kg × 61.37 = 3,068.50, split 30 : 18.5 by the input each output used.
    expect(input.valuePaisa).toBe(306_850);
    expect(outputs.map((output) => output.valuePaisa)).toEqual([189_804, 117_046]);
    expect(outputs.reduce((sum, output) => sum + output.valuePaisa, 0)).toBe(input.valuePaisa);
    // The wastage is absorbed: a 1 kg pack costs 63.27, not 61.37.
    expect(outputs.map((output) => output.unitCostPaisa)).toEqual([6327, 3163]);

    expect(await costOf(sack.variantId, branch.id)).toMatchObject({
      onHandMilli: 50_000,
      avgCostPaisa: 6137,
    });
    expect(await costOf(oneKg.variantId, branch.id)).toMatchObject({
      onHandMilli: 30_000,
      avgCostPaisa: 6327,
    });
    expect(await costOf(halfKg.variantId, branch.id)).toMatchObject({
      onHandMilli: 37_000,
      avgCostPaisa: 3163,
    });
    const movements = await movementsOf("repack", id);
    expect(
      Object.fromEntries(movements.map((row) => [row.variantId, [row.type, row.qtyMilli]])),
    ).toEqual({
      [sack.variantId]: ["repack_out", -50_000],
      [oneKg.variantId]: ["repack_in", 30_000],
      [halfKg.variantId]: ["repack_in", 37_000],
    });
    const items = await db.select().from(repackItems).where(eq(repackItems.repackId, id));
    expect(
      items
        .filter((item) => item.direction === "in")
        .reduce((sum, item) => sum + item.valuePaisa, 0),
    ).toBe(items.find((item) => item.direction === "out")?.valuePaisa);
    const [audit] = await db.select().from(auditLog).where(eq(auditLog.entityId, id));
    expect(audit).toMatchObject({ action: "repack.posted", branchId: branch.id });

    const listed = await request(app).get("/api/v1/repacks").set(keeper.headers);
    expect(listed.body.data.map((row: { id: string }) => row.id)).toEqual([id]);
    await expectLevelsMatchMovements(sack.variantId, oneKg.variantId, halfKg.variantId);
  });

  it("refuses outputs that need more than the input, or more input than is in stock, and moves nothing", async () => {
    const { keeper, branch, sack, oneKg, halfKg } = await sackScene();
    const id = newId();
    const exceeds = await repack(
      keeper.headers,
      {
        input: { variantId: sack.variantId, qtyMilli: 50_000 },
        outputs: [
          { variantId: oneKg.variantId, qtyMilli: 40_000, contentMilli: 1000 },
          { variantId: halfKg.variantId, qtyMilli: 21_000, contentMilli: 500 },
        ],
      },
      id,
    );
    expect(exceeds.status).toBe(422);
    expect(exceeds.body.error.details.rule).toBe("REPACK_EXCEEDS_INPUT");
    const noStock = await repack(keeper.headers, {
      input: { variantId: sack.variantId, qtyMilli: 150_000 },
      outputs: [{ variantId: oneKg.variantId, qtyMilli: 150_000, contentMilli: 1000 }],
    });
    expect(noStock.status).toBe(422);
    expect(noStock.body.error.details.rule).toBe("NEGATIVE_STOCK");
    expect(await onHand(sack.variantId, branch.id)).toBe(100_000);
    expect(await onHand(oneKg.variantId, branch.id)).toBe(0);
    expect(await db.$count(repacks, eq(repacks.branchId, branch.id))).toBe(0);
    expect(await movementsOf("repack", id)).toHaveLength(0);

    // Exactly the input, nothing wasted; the id of the refused attempt is still free.
    const exact = await repack(
      keeper.headers,
      {
        input: { variantId: sack.variantId, qtyMilli: 50_000 },
        outputs: [{ variantId: oneKg.variantId, qtyMilli: 50_000, contentMilli: 1000 }],
      },
      id,
    );
    expect(exact.status).toBe(201);
    expect(exact.body.data.wastageMilli).toBe(0);
    await expectLevelsMatchMovements(sack.variantId, oneKg.variantId, halfKg.variantId);
  });

  it("is forbidden without repack.create, hidden from other branches, and checks its SKUs", async () => {
    const { keeper, branch, sack, oneKg } = await sackScene();
    const cashier = await actor({ roles: ["cashier"], branchIds: [branch.id] }, branch.id);
    const body = {
      input: { variantId: sack.variantId, qtyMilli: 10_000 },
      outputs: [{ variantId: oneKg.variantId, qtyMilli: 10_000, contentMilli: 1000 }],
    };
    expect((await repack(cashier.headers, body)).status).toBe(403);
    expect((await request(app).get("/api/v1/repacks").set(cashier.headers)).status).toBe(403);
    const created = await repack(keeper.headers, body);
    const elsewhere = await branchScene();
    expect(
      (
        await request(app)
          .get(`/api/v1/repacks/${created.body.data.id}`)
          .set(elsewhere.manager.headers)
      ).status,
    ).toBe(404);
    expect(
      (await request(app).get("/api/v1/repacks").set(elsewhere.manager.headers)).body.data,
    ).toEqual([]);
    expect((await repack(elsewhere.keeper.headers, body, created.body.data.id)).status).toBe(409);

    const same = await repack(keeper.headers, {
      input: { variantId: sack.variantId, qtyMilli: 1000 },
      outputs: [{ variantId: sack.variantId, qtyMilli: 1000, contentMilli: 1000 }],
    });
    expect(same.status).toBe(400);
    // Loose litres cannot come out of a sack sold by weight; half a pack is not a pack.
    const oil = await insertTestVariant(db, { saleType: "volume" });
    const dimension = await repack(keeper.headers, {
      input: { variantId: sack.variantId, qtyMilli: 1000 },
      outputs: [{ variantId: oil.variantId, qtyMilli: 1000, contentMilli: 1000 }],
    });
    expect(dimension.status).toBe(400);
    const half = await repack(keeper.headers, {
      input: { variantId: sack.variantId, qtyMilli: 1000 },
      outputs: [{ variantId: oneKg.variantId, qtyMilli: 500, contentMilli: 1000 }],
    });
    expect(half.body.error.details.rule).toBe("QTY_NOT_WHOLE");
    expect(await onHand(sack.variantId, branch.id)).toBe(90_000);
  });

  it("gives dated outputs their own batch, or the input batch's expiry", async () => {
    const { owner, keeper, manager, branch } = await branchScene();
    const bulk = await insertTestVariant(db, { saleType: "weight", trackExpiry: true });
    const pack = await insertTestVariant(db, { trackExpiry: true });
    const jar = await insertTestVariant(db, { trackExpiry: true });
    await openStock(app, owner.headers, [
      {
        variantId: bulk.variantId,
        qtyMilli: 20_000,
        unitCostPaisa: 9000,
        batchNo: "BULK-7",
        expiryDate: "2028-03-31",
      },
    ]);
    const created = await repack(keeper.headers, {
      input: { variantId: bulk.variantId, qtyMilli: 10_000 },
      outputs: [
        { variantId: pack.variantId, qtyMilli: 10_000, contentMilli: 500 },
        {
          variantId: jar.variantId,
          qtyMilli: 4000,
          contentMilli: 1000,
          batchNo: "JAR-1",
          expiryDate: "2027-12-31",
        },
      ],
    });
    expect(created.status).toBe(201);
    const seen = await request(app)
      .get(`/api/v1/repacks/${created.body.data.id}`)
      .set(manager.headers);
    expect(seen.body.data).toMatchObject({
      input: { batch: { batchNo: "BULK-7", expiryDate: "2028-03-31" }, valuePaisa: 90_000 },
      outputs: [
        { batch: { batchNo: "BULK-7", expiryDate: "2028-03-31" }, valuePaisa: 50_000 },
        { batch: { batchNo: "JAR-1", expiryDate: "2027-12-31" }, valuePaisa: 40_000 },
      ],
      wastageMilli: 1000,
    });
    expect(await onHand(bulk.variantId, branch.id)).toBe(10_000);
    await expectLevelsMatchMovements(bulk.variantId, pack.variantId, jar.variantId);
  });
});

describe("repack labels (CAT-18, CAT-25)", () => {
  it("prints the legal content, and refuses labels that are incomplete or out of registration", async () => {
    await buildBusiness(db, { name: "Label Shop", legalName: "Label Shop Ltd." });
    const { owner, branch, sack, oneKg } = await sackScene();
    await db
      .update(branches)
      .set({ address: "College Road, Madhupur" })
      .where(eq(branches.id, branch.id));
    const kgUnit = "kg";
    await db
      .update(units)
      .set({ code: kgUnit })
      .where(
        eq(
          units.id,
          (await db.select().from(products).where(eq(products.id, sack.productId)))[0]
            ?.baseUnitId ?? "",
        ),
      );
    // The pack SKU sells for ৳90.00; a pack MRP below that is refused.
    await db.update(variants).set({ pricePaisa: 9000 }).where(eq(variants.id, oneKg.variantId));
    const lowMrp = await repack(owner.headers, {
      input: { variantId: sack.variantId, qtyMilli: 5000 },
      outputs: [{ variantId: oneKg.variantId, qtyMilli: 5000, contentMilli: 1000, mrpPaisa: 8000 }],
    });
    expect(lowMrp.status).toBe(422);
    expect(lowMrp.body.error.details).toMatchObject({
      rule: "PRICE_ABOVE_MRP",
      field: "outputs.0.mrpPaisa",
    });

    const id = newId();
    const made = await repack(
      owner.headers,
      {
        input: { variantId: sack.variantId, qtyMilli: 5000 },
        outputs: [
          { variantId: oneKg.variantId, qtyMilli: 4000, contentMilli: 1000, mrpPaisa: 9500 },
        ],
      },
      id,
    );
    expect(made.status).toBe(201);
    expect(made.body.data.outputs[0]).toMatchObject({ mrpPaisa: 9500 });

    // No registration and no expiry yet: printing is refused, saying what is missing.
    const labels = () => request(app).get(`/api/v1/repacks/${id}/labels`).set(owner.headers);
    const incomplete = await labels();
    expect(incomplete.status).toBe(422);
    expect(incomplete.body.error.details).toMatchObject({
      rule: "LABEL_INCOMPLETE",
      lines: [{ lineNo: 2, missing: ["registrationNo", "expiryDate"] }],
    });

    await db
      .update(products)
      .set({ bfsaNo: "BFSA-77", bfsaValidUntil: "2000-01-01", shelfLifeDays: 180 })
      .where(eq(products.id, oneKg.productId));
    const expired = await labels();
    expect(expired.status).toBe(422);
    expect(expired.body.error.details).toMatchObject({
      rule: "REGISTRATION_EXPIRED",
      lines: [{ lineNo: 2, registrationValidUntil: "2000-01-01" }],
    });

    await db
      .update(products)
      .set({ bfsaValidUntil: "2099-12-31" })
      .where(eq(products.id, oneKg.productId));
    const printed = await labels();
    expect(printed.status).toBe(200);
    const packDate = made.body.data.businessDate as string;
    const expiry = new Date(`${packDate}T00:00:00Z`);
    expiry.setUTCDate(expiry.getUTCDate() + 180);
    expect(printed.body.data).toEqual([
      {
        lineNo: 2,
        sku: oneKg.sku,
        productName: expect.any(String),
        productNameBn: null,
        variantName: "Standard",
        barcode: null,
        netQuantity: { qtyMilli: 1000, unitCode: kgUnit },
        mrpPaisa: 9500,
        packDate,
        expiryDate: expiry.toISOString().slice(0, 10),
        batchNo: null,
        registrationNo: "BFSA-77",
        registrationValidUntil: "2099-12-31",
        packer: { name: "Label Shop Ltd.", address: "College Road, Madhupur" },
        copies: 4,
      },
    ]);
    // Label printing has its own permission.
    const counter = await actor({ roles: ["cashier"], branchIds: [branch.id] }, branch.id);
    expect(
      (await request(app).get(`/api/v1/repacks/${id}/labels`).set(counter.headers)).status,
    ).toBe(403);
  });

  it("prints a measured net quantity for packs cut from an input counted in pieces", async () => {
    await buildBusiness(db, { name: "Label Shop", legalName: "Label Shop Ltd." });
    const { owner, branch } = await branchScene();
    await db
      .update(branches)
      .set({ address: "College Road, Madhupur" })
      .where(eq(branches.id, branch.id));
    // A 5 kg bag sold per bag, cut into 1 kg packs: 0.2 bag per pack.
    const bag = await insertTestVariant(db, { name: "Sugar 5 kg bag" });
    const pack = await insertTestVariant(db, { name: "Sugar 1 kg pack" });
    await db
      .update(products)
      .set({ bfsaNo: "BFSA-88", bfsaValidUntil: "2099-12-31", shelfLifeDays: 365 })
      .where(eq(products.id, pack.productId));
    await openStock(app, owner.headers, [
      { variantId: bag.variantId, qtyMilli: 10_000, unitCostPaisa: 50_000 },
    ]);
    const suffix = [
      ...newId()
        .replace(/[^0-9a-f]/g, "")
        .slice(-6),
    ]
      .map((digit) => String.fromCharCode(97 + (parseInt(digit, 16) % 26)))
      .join("");
    const kg = { id: newId(), code: `k${suffix}`, name: "Kilogram", allowsFraction: true };
    const box = { id: newId(), code: `b${suffix}`, name: "Box", allowsFraction: false };
    await db.insert(units).values([kg, box]);

    const output = {
      variantId: pack.variantId,
      qtyMilli: 5000,
      contentMilli: 200,
      mrpPaisa: 15_000,
    };
    const counted = await repack(owner.headers, {
      input: { variantId: bag.variantId, qtyMilli: 1000 },
      outputs: [{ ...output, labelNet: { qtyMilli: 1000, unitId: box.id } }],
    });
    expect(counted.status).toBe(400);
    expect(counted.body.error.details).toMatchObject([{ path: "outputs.0.labelNet.unitId" }]);

    // Without a measured net quantity the label is refused instead of reading "Net 0.2 pc".
    const plainId = newId();
    expect(
      (
        await repack(
          owner.headers,
          { input: { variantId: bag.variantId, qtyMilli: 1000 }, outputs: [output] },
          plainId,
        )
      ).status,
    ).toBe(201);
    const plain = await request(app).get(`/api/v1/repacks/${plainId}/labels`).set(owner.headers);
    expect(plain.body.error.details).toMatchObject({
      rule: "LABEL_INCOMPLETE",
      lines: [{ lineNo: 2, missing: ["netQuantity"] }],
    });

    const id = newId();
    const made = await repack(
      owner.headers,
      {
        input: { variantId: bag.variantId, qtyMilli: 1000 },
        outputs: [{ ...output, labelNet: { qtyMilli: 1000, unitId: kg.id } }],
      },
      id,
    );
    expect(made.status).toBe(201);
    expect(made.body.data.outputs[0].labelNet).toEqual({ qtyMilli: 1000, unitCode: kg.code });
    const printed = await request(app).get(`/api/v1/repacks/${id}/labels`).set(owner.headers);
    expect(printed.status).toBe(200);
    expect(printed.body.data[0].netQuantity).toEqual({ qtyMilli: 1000, unitCode: kg.code });
  });
});

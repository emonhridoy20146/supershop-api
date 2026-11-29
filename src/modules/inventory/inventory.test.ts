import { eq, sql } from "drizzle-orm";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { createApp } from "../../app";
import { db } from "../../db/client";
import { auditLog, locations, stockLevels, stockMovements, variantBranch } from "../../db/schema";
import { newId } from "../../lib/ids";
import { buildBranch, buildRole, buildSession, buildUser } from "../../test/builders";
import { cookieHeaders } from "../../test/http";
import { insertTestVariant } from "./test-helpers";

const app = createApp();

async function actor(options: Parameters<typeof buildUser>[1], branchId?: string) {
  const built = await buildUser(db, options);
  const { token } = await buildSession(db, built.user.id);
  return { ...built, headers: cookieHeaders(token, branchId) };
}

async function scene() {
  const branch = await buildBranch(db);
  const owner = await actor({ roles: ["owner"] }, branch.id);
  const rows = await db.select().from(locations).where(eq(locations.branchId, branch.id));
  const location = (code: string) => rows.find((row) => row.code === code)?.id ?? "";
  return { branch, owner, location };
}

function opening(owner: { headers: Record<string, string> }, lines: object[], id = newId()) {
  return request(app).post("/api/v1/stock/opening").set(owner.headers).send({ id, lines });
}

describe("locations (INV-02)", () => {
  it("lists the branch's locations and creates one, idempotently", async () => {
    const { branch, owner } = await scene();
    const list = await request(app)
      .get(`/api/v1/locations?branchId=${branch.id}`)
      .set(owner.headers);
    expect(list.body.data.map((row: { code: string }) => row.code)).toEqual([
      "BACK",
      "DMG",
      "FLOOR",
    ]);

    const body = { id: newId(), code: "cold-1", name: "Cold room", type: "backroom" };
    const created = await request(app).post("/api/v1/locations").set(owner.headers).send(body);
    expect(created.status).toBe(201);
    expect(created.body.data).toMatchObject({
      code: "COLD-1",
      branchId: branch.id,
      isSellable: false,
      isDefault: false,
    });
    const again = await request(app).post("/api/v1/locations").set(owner.headers).send(body);
    expect(again.status).toBe(200);
    const duplicate = await request(app)
      .post("/api/v1/locations")
      .set(owner.headers)
      .send({ ...body, id: newId() });
    expect(duplicate.status).toBe(409);
    const [audit] = await db.select().from(auditLog).where(eq(auditLog.entityId, body.id));
    expect(audit).toMatchObject({ action: "location.created", branchId: branch.id });
  });

  it("keeps exactly one default, sellable location and never deactivates it or one with stock", async () => {
    const { owner, location, branch } = await scene();
    const makeSellable = await request(app)
      .patch(`/api/v1/locations/${location("BACK")}`)
      .set(owner.headers)
      .send({ isSellable: true, isDefault: true });
    expect(makeSellable.body.data).toMatchObject({ isDefault: true, isSellable: true });
    const rows = await db.select().from(locations).where(eq(locations.branchId, branch.id));
    expect(rows.filter((row) => row.isDefault).map((row) => row.code)).toEqual(["BACK"]);

    const damaged = await request(app)
      .patch(`/api/v1/locations/${location("DMG")}`)
      .set(owner.headers)
      .send({ isDefault: true });
    expect(damaged.status).toBe(422);
    const offDefault = await request(app)
      .post(`/api/v1/locations/${location("BACK")}/deactivate`)
      .set(owner.headers)
      .send({ reason: "Closed" });
    expect(offDefault.body.error.details.rule).toBe("LOCATION_IN_USE");

    const { variantId } = await insertTestVariant(db);
    await opening(owner, [
      { variantId, locationId: location("FLOOR"), qtyMilli: 1000, unitCostPaisa: 100 },
    ]);
    const withStock = await request(app)
      .post(`/api/v1/locations/${location("FLOOR")}/deactivate`)
      .set(owner.headers)
      .send({ reason: "Closed" });
    expect(withStock.body.error.details.rule).toBe("LOCATION_IN_USE");
    const empty = await request(app)
      .post(`/api/v1/locations/${location("DMG")}/deactivate`)
      .set(owner.headers)
      .send({ reason: "Not used" });
    expect(empty.body.data.isActive).toBe(false);
  });

  it("needs location.manage, and hides other branches' locations", async () => {
    const { branch, location } = await scene();
    const other = await buildBranch(db);
    const keeper = await actor({ roles: ["inventory"], branchIds: [other.id] }, other.id);
    const create = await request(app)
      .post("/api/v1/locations")
      .set(keeper.headers)
      .send({ id: newId(), code: "X1", name: "X", type: "backroom" });
    expect(create.status).toBe(403);
    expect(
      (
        await request(app)
          .get(`/api/v1/locations/${location("FLOOR")}`)
          .set(keeper.headers)
      ).status,
    ).toBe(404);
    expect(
      (await request(app).get(`/api/v1/locations?branchId=${branch.id}`).set(keeper.headers))
        .status,
    ).toBe(403);
    const own = await request(app).get("/api/v1/locations").set(keeper.headers);
    expect(new Set(own.body.data.map((row: { branchId: string }) => row.branchId))).toEqual(
      new Set([other.id]),
    );
  });
});

describe("opening stock (INV-10)", () => {
  it("posts lines at their cost, once per id, with batches for dated goods", async () => {
    const { owner, branch, location } = await scene();
    const plain = await insertTestVariant(db);
    const dated = await insertTestVariant(db, { trackExpiry: true, saleType: "weight" });
    const id = newId();
    const lines = [
      { variantId: plain.variantId, qtyMilli: 12_000, unitCostPaisa: 5000 },
      {
        variantId: dated.variantId,
        locationId: location("BACK"),
        qtyMilli: 2500,
        unitCostPaisa: 20_000,
        batchNo: "B1",
        expiryDate: "2027-03-31",
        mrpPaisa: 30_000,
      },
    ];
    const res = await opening(owner, lines, id);
    expect(res.status).toBe(201);
    // 12 × 50.00 + 2.5 × 200.00
    expect(res.body.data).toMatchObject({
      id,
      lineCount: 2,
      valuePaisa: 110_000,
      branch: { id: branch.id },
    });
    const again = await opening(owner, lines, id);
    expect(again.status).toBe(200);
    expect(await db.select().from(stockMovements).where(eq(stockMovements.refId, id))).toHaveLength(
      2,
    );

    const stock = await request(app)
      .get(`/api/v1/stock/variants/${dated.variantId}`)
      .set(owner.headers);
    expect(stock.body.data).toMatchObject({
      onHandMilli: 2500,
      avgCostPaisa: 20_000,
      lastCostPaisa: 20_000,
      valuePaisa: 50_000,
      locations: [{ location: { code: "BACK" }, qtyMilli: 2500 }],
      batches: [
        {
          batchNo: "B1",
          expiryDate: "2027-03-31",
          mrpPaisa: 30_000,
          costPaisa: 20_000,
          onHandMilli: 2500,
          expired: false,
          source: "opening",
        },
      ],
    });
    const [audit] = await db.select().from(auditLog).where(eq(auditLog.entityId, id));
    expect(audit).toMatchObject({ action: "stock.opening_posted", branchId: branch.id });
  });

  it("posts nothing when one line is wrong", async () => {
    const { owner } = await scene();
    const good = await insertTestVariant(db);
    const dated = await insertTestVariant(db, { trackExpiry: true });
    const id = newId();
    const res = await opening(
      owner,
      [
        { variantId: good.variantId, qtyMilli: 1000, unitCostPaisa: 100 },
        { variantId: dated.variantId, qtyMilli: 1000, unitCostPaisa: 100 },
      ],
      id,
    );
    expect(res.status).toBe(422);
    expect(res.body.error.details.rule).toBe("EXPIRY_REQUIRED");
    expect(await db.select().from(stockMovements).where(eq(stockMovements.refId, id))).toHaveLength(
      0,
    );
    expect(
      await db.select().from(stockLevels).where(eq(stockLevels.variantId, good.variantId)),
    ).toHaveLength(0);
  });

  it("needs stock.import and a branch the user works in", async () => {
    const { branch } = await scene();
    const { variantId } = await insertTestVariant(db);
    const lines = [{ variantId, qtyMilli: 1000, unitCostPaisa: 100 }];
    const keeper = await actor({ roles: ["inventory"], branchIds: [branch.id] }, branch.id);
    expect((await opening(keeper, lines)).status).toBe(403);
    const other = await buildBranch(db);
    const manager = await actor({ roles: ["manager"], branchIds: [other.id] }, branch.id);
    expect((await opening(manager, lines)).status).toBe(403);
  });
});

describe("stock list, stock card and moves", () => {
  it("lists stock with filters and hides cost without cost.view", async () => {
    const { owner, branch } = await scene();
    const rice = await insertTestVariant(db, { name: "Miniket rice" });
    const oil = await insertTestVariant(db, { name: "Soybean oil" });
    await opening(owner, [{ variantId: rice.variantId, qtyMilli: 3000, unitCostPaisa: 6000 }]);
    await db.insert(variantBranch).values({
      id: newId(),
      variantId: rice.variantId,
      branchId: branch.id,
      reorderQtyMilli: 5000,
    });

    const found = await request(app).get("/api/v1/stock?q=miniket").set(owner.headers);
    expect(found.body.meta.total).toBe(1);
    expect(found.body.data[0]).toMatchObject({
      variant: { id: rice.variantId, productName: "Miniket rice" },
      onHandMilli: 3000,
      sellableMilli: 3000,
      reorderQtyMilli: 5000,
      avgCostPaisa: 6000,
      valuePaisa: 18_000,
    });
    const low = await request(app)
      .get("/api/v1/stock?state=below_reorder&pageSize=100")
      .set(owner.headers);
    expect(low.body.data.map((row: { variant: { id: string } }) => row.variant.id)).toEqual([
      rice.variantId,
    ]);
    const out = await request(app)
      .get(`/api/v1/stock?state=out_of_stock&q=${oil.sku}`)
      .set(owner.headers);
    expect(out.body.data).toHaveLength(1);
    const bySku = await request(app)
      .get("/api/v1/stock?sort=-onHand&pageSize=1")
      .set(owner.headers);
    expect(bySku.body.data[0].variant.id).toBe(rice.variantId);

    const role = await buildRole(db, { permissions: ["stock.view"] });
    const viewer = await actor({ roles: [role], branchIds: [branch.id] }, branch.id);
    const hidden = await request(app).get("/api/v1/stock?q=miniket").set(viewer.headers);
    expect(hidden.body.data[0].onHandMilli).toBe(3000);
    expect(hidden.body.data[0]).not.toHaveProperty("avgCostPaisa");
    expect(hidden.body.data[0]).not.toHaveProperty("valuePaisa");
    const card = await request(app)
      .get(`/api/v1/stock/variants/${rice.variantId}/card`)
      .set(viewer.headers);
    expect(card.body.data.movements[0]).not.toHaveProperty("unitCostPaisa");

    const outsider = await actor({ roles: ["manager"], branchIds: [(await buildBranch(db)).id] });
    expect(
      (await request(app).get(`/api/v1/stock?branchId=${branch.id}`).set(outsider.headers)).status,
    ).toBe(403);
    expect((await request(app).get("/api/v1/stock").set(outsider.headers)).status).toBe(400);
    const cashier = await actor(
      { roles: [await buildRole(db)], branchIds: [branch.id] },
      branch.id,
    );
    expect((await request(app).get("/api/v1/stock").set(cashier.headers)).status).toBe(403);
  });

  it("moves stock between locations and shows it on the stock card with a running balance", async () => {
    const { owner, location } = await scene();
    const { variantId } = await insertTestVariant(db);
    await opening(owner, [{ variantId, qtyMilli: 10_000, unitCostPaisa: 4000 }]);
    const body = {
      id: newId(),
      fromLocationId: location("FLOOR"),
      toLocationId: location("DMG"),
      reason: "Torn packets",
      lines: [{ variantId, qtyMilli: 2000 }],
    };
    const moved = await request(app)
      .post("/api/v1/stock-relocations")
      .set(owner.headers)
      .send(body);
    expect(moved.status).toBe(201);
    expect(moved.body.data).toMatchObject({
      from: { code: "FLOOR" },
      to: { code: "DMG" },
      reason: "Torn packets",
      lines: [{ qtyMilli: 2000, batch: null }],
    });
    expect(
      (await request(app).post("/api/v1/stock-relocations").set(owner.headers).send(body)).status,
    ).toBe(200);
    expect(
      (await request(app).get(`/api/v1/stock-relocations/${body.id}`).set(owner.headers)).body.data
        .id,
    ).toBe(body.id);

    const tooMuch = await request(app)
      .post("/api/v1/stock-relocations")
      .set(owner.headers)
      .send({ ...body, id: newId(), lines: [{ variantId, qtyMilli: 9000 }] });
    expect(tooMuch.body.error.details).toMatchObject({
      rule: "NEGATIVE_STOCK",
      availableMilli: 8000,
    });

    const stock = await request(app)
      .get(`/api/v1/stock?q=${(await insertTestVariant(db)).sku}`)
      .set(owner.headers);
    expect(stock.status).toBe(200);
    const item = await request(app).get(`/api/v1/stock/variants/${variantId}`).set(owner.headers);
    expect(item.body.data.onHandMilli).toBe(10_000);
    expect(item.body.data.locations).toEqual([
      { location: expect.objectContaining({ code: "DMG" }), qtyMilli: 2000 },
      { location: expect.objectContaining({ code: "FLOOR" }), qtyMilli: 8000 },
    ]);

    const card = await request(app)
      .get(`/api/v1/stock/variants/${variantId}/card`)
      .set(owner.headers);
    expect(card.body.meta.total).toBe(3);
    expect(card.body.data).toMatchObject({ openingMilli: 0, closingMilli: 10_000 });
    expect(
      card.body.data.movements.map(
        (row: { type: string; qtyMilli: number; balanceMilli: number }) => [
          row.type,
          row.qtyMilli,
          row.balanceMilli,
        ],
      ),
    ).toEqual([
      ["opening", 10_000, 10_000],
      ["relocation", -2000, 8000],
      ["relocation", 2000, 10_000],
    ]);
    expect(card.body.data.movements[1]).toMatchObject({
      note: "Torn packets",
      createdBy: { id: owner.user.id },
      ref: { type: "stock_relocation", id: body.id },
    });

    const later = await request(app)
      .get(`/api/v1/stock/variants/${variantId}/card?from=2099-01-01`)
      .set(owner.headers);
    expect(later.body.data).toMatchObject({
      openingMilli: 10_000,
      closingMilli: 10_000,
      movements: [],
    });

    const cashier = await actor({ roles: ["cashier"] });
    expect(
      (await request(app).post("/api/v1/stock-relocations").set(cashier.headers).send(body)).status,
    ).toBe(403);
  });
});

describe("integrity check (docs/03 §3.1)", () => {
  it("passes on consistent data and reports a level that differs from its movements", async () => {
    const { owner } = await scene();
    const { variantId } = await insertTestVariant(db);
    await opening(owner, [{ variantId, qtyMilli: 4000, unitCostPaisa: 100 }]);
    const clean = await request(app).post("/api/v1/stock/integrity-check").set(owner.headers);
    expect(clean.body.data).toMatchObject({ ok: true, mismatches: [] });

    await db
      .update(stockLevels)
      .set({ qtyMilli: sql`${stockLevels.qtyMilli} + 500` })
      .where(eq(stockLevels.variantId, variantId));
    const broken = await request(app).post("/api/v1/stock/integrity-check").set(owner.headers);
    expect(broken.body.data.ok).toBe(false);
    expect(broken.body.data.mismatches).toEqual([
      expect.objectContaining({ variantId, levelMilli: 4500, movementsMilli: 4000 }),
    ]);
    await db
      .update(stockLevels)
      .set({ qtyMilli: 4000 })
      .where(eq(stockLevels.variantId, variantId));

    const cashier = await actor({ roles: ["cashier"] });
    expect(
      (await request(app).post("/api/v1/stock/integrity-check").set(cashier.headers)).status,
    ).toBe(403);
  });
});

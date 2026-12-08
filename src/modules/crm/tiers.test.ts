import { priceCart, type PosCatalogDto, type PricingCustomer } from "@supershop/shared";
import { eq } from "drizzle-orm";
import request from "supertest";
import { afterAll, describe, expect, it } from "vitest";
import { createApp } from "../../app";
import { db } from "../../db/client";
import { auditLog, customerTiers, settings, tiers } from "../../db/schema";
import { newId } from "../../lib/ids";
import { resetRateLimits } from "../../middleware/rate-limit";
import { buildBranch, buildProduct, buildTerminal } from "../../test/builders";
import { actor, openStock } from "../inventory/doc-test-helpers";

const app = createApp();
type Headers = Record<string, string>;

async function scene() {
  resetRateLimits();
  // Tests share the database: earlier tiers step aside so each test builds its own ladder.
  await db.update(tiers).set({ isActive: false });
  const branch = await buildBranch(db);
  const till = await buildTerminal(db, { branchId: branch.id });
  const owner = await actor({ roles: ["owner"] }, branch.id);
  const cashier = await actor({ roles: ["cashier"], branchIds: [branch.id] }, branch.id);
  await request(app)
    .post("/api/v1/shifts")
    .set(cashier.headers)
    .send({ id: newId(), terminalId: till.id, openingFloatPaisa: 100_000 })
    .expect(201);
  return { branch, owner, cashier };
}

async function newTier(headers: Headers, body: object) {
  return request(app)
    .post("/api/v1/tiers")
    .set(headers)
    .send({ id: newId(), ...body });
}

async function newCustomer(headers: Headers, name: string): Promise<string> {
  const res = await request(app)
    .post("/api/v1/customers")
    .set(headers)
    .send({ id: newId(), name, loyaltyConsent: true })
    .expect(201);
  return res.body.data.id as string;
}

async function sell(headers: Headers, customerId: string, variantId: string, qtyMilli: number) {
  const catalog: PosCatalogDto = (await request(app).get("/api/v1/pos/catalog").set(headers)).body
    .data;
  const customer: PricingCustomer = (
    await request(app).get(`/api/v1/pos/customers/${customerId}`).set(headers)
  ).body.data;
  const lines = [{ id: newId(), variantId, qtyMilli }];
  const cart = {
    branchId: catalog.branchId,
    channel: "pos" as const,
    at: new Date().toISOString(),
    customerId,
    lines,
    payments: [],
    couponCodes: [],
  };
  const priced = priceCart(
    cart,
    { items: catalog.items, promotions: catalog.promotions, coupons: [], customer },
    catalog.rules,
  );
  const res = await request(app)
    .post("/api/v1/sales")
    .set(headers)
    .send({
      id: newId(),
      customerId,
      lines,
      payments: [{ method: "cash", amountPaisa: priced.totals.totalPaisa }],
      couponCodes: [],
      expectedTotalPaisa: priced.totals.totalPaisa,
    });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  const sale = res.body.data as { totals: { totalPaisa: number }; points: { earned: number } };
  return { totalPaisa: sale.totals.totalPaisa, pointsEarned: sale.points.earned };
}

afterAll(async () => {
  await db.update(tiers).set({ isActive: false });
  await db.delete(settings).where(eq(settings.key, "loyalty.enabled"));
});

describe("membership tiers (MKT-01)", () => {
  it("keeps the ladder in order and only tier managers change it", async () => {
    const { owner, cashier } = await scene();
    const silver = await newTier(owner.headers, {
      name: "Silver",
      rank: 1,
      minSpendPaisa: 10_000,
      earnMultiplierBp: 15_000,
      benefits: "1.5× points",
    });
    expect(silver.status, JSON.stringify(silver.body)).toBe(201);
    const again = await request(app)
      .post("/api/v1/tiers")
      .set(owner.headers)
      .send({ id: silver.body.data.id, name: "Silver", rank: 1, minSpendPaisa: 10_000 });
    expect(again.status).toBe(200);

    const cheaper = await newTier(owner.headers, { name: "Gold", rank: 2, minSpendPaisa: 5_000 });
    expect(cheaper.status).toBe(422);
    expect(cheaper.body.error.details.rule).toBe("TIER_LADDER");
    const sameRank = await newTier(owner.headers, { name: "Gold", rank: 1, minSpendPaisa: 50_000 });
    expect(sameRank.body.error.details.rule).toBe("TIER_LADDER");
    const tooRich = await newTier(owner.headers, {
      name: "Gold",
      rank: 2,
      minSpendPaisa: 50_000,
      earnMultiplierBp: 60_000,
    });
    expect(tooRich.status).toBe(400);

    expect(
      (await newTier(cashier.headers, { name: "Bronze", rank: 3, minSpendPaisa: 90_000 })).status,
    ).toBe(403);
    const listed = await request(app).get("/api/v1/tiers?active=active").set(cashier.headers);
    expect(listed.status).toBe(200);
    expect(listed.body.data.map((tier: { name: string }) => tier.name)).toEqual(["Silver"]);

    const renamed = await request(app)
      .patch(`/api/v1/tiers/${silver.body.data.id as string}`)
      .set(owner.headers)
      .send({ name: "Silver club", rank: 1, minSpendPaisa: 10_000, earnMultiplierBp: 15_000 });
    expect(renamed.status).toBe(200);
    expect(renamed.body.data).toMatchObject({ name: "Silver club", benefits: null });
    const audited = await db
      .select()
      .from(auditLog)
      .where(eq(auditLog.entityId, silver.body.data.id as string));
    expect(audited.map((row) => row.action).sort()).toEqual(["tier.created", "tier.updated"]);
  });

  it("moves customers up by spend, feeds the earn multiplier to the till, and can be set by hand", async () => {
    const { owner, cashier } = await scene();
    await db
      .insert(settings)
      .values({ id: newId(), scope: "global", key: "loyalty.enabled", value: true })
      .onConflictDoUpdate({
        target: [settings.scope, settings.branchId, settings.key],
        set: { value: true },
      });
    const silver = (
      await newTier(owner.headers, {
        name: "Silver 2",
        rank: 1,
        minSpendPaisa: 10_000,
        earnMultiplierBp: 20_000,
      })
    ).body.data as { id: string };
    const gold = (
      await newTier(owner.headers, { name: "Gold 2", rank: 2, minSpendPaisa: 1_000_000 })
    ).body.data as { id: string };
    const rice = await buildProduct(db, { variant: { pricePaisa: 10_000 } });
    await openStock(app, owner.headers, [
      { variantId: rice.variant.id, qtyMilli: 20_000, unitCostPaisa: 8000 },
    ]);
    const buyer = await newCustomer(cashier.headers, "Regular buyer");
    const first = await sell(cashier.headers, buyer, rice.variant.id, 2000);

    const run = await request(app).post("/api/v1/tiers/evaluate").set(owner.headers);
    expect(run.status).toBe(200);
    expect(run.body.data.changed).toBeGreaterThanOrEqual(1);
    const view = await request(app).get(`/api/v1/tiers/customers/${buyer}`).set(cashier.headers);
    expect(view.status).toBe(200);
    expect(view.body.data).toMatchObject({
      tier: { id: silver.id, name: "Silver 2" },
      qualifyingSpendPaisa: first.totalPaisa,
      next: { id: gold.id, spendNeededPaisa: 1_000_000 - first.totalPaisa },
    });
    expect(view.body.data.history[0]).toMatchObject({ reason: "upgrade", to: { id: silver.id } });

    // The till sees the tier; the second sale earns double points.
    const atTill: PricingCustomer = (
      await request(app).get(`/api/v1/pos/customers/${buyer}`).set(cashier.headers)
    ).body.data;
    expect(atTill).toMatchObject({ tierId: silver.id, earnMultiplierBp: 20_000 });
    const second = await sell(cashier.headers, buyer, rice.variant.id, 2000);
    expect(first.pointsEarned).toBeGreaterThan(0);
    expect(second.pointsEarned).toBe(first.pointsEarned * 2);
    const card = await request(app).get(`/api/v1/customers/${buyer}`).set(owner.headers);
    expect(card.body.data.tier).toMatchObject({ id: silver.id, name: "Silver 2" });

    // Evaluating again with the tier still earned changes nothing.
    const quiet = await request(app).post("/api/v1/tiers/evaluate").set(owner.headers);
    const [held] = await db.select().from(customerTiers).where(eq(customerTiers.customerId, buyer));
    expect(quiet.status).toBe(200);
    expect(held?.qualifyingSpendPaisa).toBe(first.totalPaisa + second.totalPaisa);

    // By hand, with a reason; the cashier may not.
    const body = { tierId: gold.id, validUntil: "2099-12-31", reason: "Board member" };
    expect(
      (await request(app).put(`/api/v1/tiers/customers/${buyer}`).set(cashier.headers).send(body))
        .status,
    ).toBe(403);
    const manual = await request(app)
      .put(`/api/v1/tiers/customers/${buyer}`)
      .set(owner.headers)
      .send(body);
    expect(manual.status).toBe(200);
    expect(manual.body.data.tier).toMatchObject({ id: gold.id });
    expect(manual.body.data.history[0]).toMatchObject({ reason: "manual", note: "Board member" });

    // A closed tier stops counting at the till and the next run moves the customer on.
    await request(app)
      .patch(`/api/v1/tiers/${gold.id}`)
      .set(owner.headers)
      .send({ name: "Gold 2", rank: 2, minSpendPaisa: 1_000_000, isActive: false })
      .expect(200);
    const closed: PricingCustomer = (
      await request(app).get(`/api/v1/pos/customers/${buyer}`).set(cashier.headers)
    ).body.data;
    expect(closed.tierId).toBeNull();
    await request(app).post("/api/v1/tiers/evaluate").set(owner.headers).expect(200);
    const after = await request(app).get(`/api/v1/tiers/customers/${buyer}`).set(owner.headers);
    expect(after.body.data.tier).toMatchObject({ id: silver.id });
    expect(after.body.data.history[0]).toMatchObject({ reason: "tier_closed" });
  });

  it("lets promotions be limited to a tier that exists", async () => {
    const { owner } = await scene();
    const tier = (
      await newTier(owner.headers, { name: "Silver 3", rank: 1, minSpendPaisa: 10_000 })
    ).body.data as { id: string };
    const rice = await buildProduct(db, { variant: { pricePaisa: 10_000 } });
    const promotion = (tierIds: string[]) => ({
      id: newId(),
      name: "Members' rice",
      config: { type: "percent", percentBp: 1000 },
      targets: [{ type: "variant", id: rice.variant.id }],
      eligibility: { memberOnly: true, customerGroupIds: [], tierIds },
      startsAt: new Date(Date.now() - 3_600_000).toISOString(),
    });
    const ok = await request(app)
      .post("/api/v1/promotions")
      .set(owner.headers)
      .send(promotion([tier.id]));
    expect([200, 201]).toContain(ok.status);
    const unknown = await request(app)
      .post("/api/v1/promotions")
      .set(owner.headers)
      .send(promotion([newId()]));
    expect(unknown.status).toBe(400);
  });
});

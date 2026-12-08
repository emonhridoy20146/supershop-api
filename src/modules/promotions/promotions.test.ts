import { eq } from "drizzle-orm";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { createApp } from "../../app";
import { db } from "../../db/client";
import { auditLog, coupons, customers, promotions } from "../../db/schema";
import { newId } from "../../lib/ids";
import { buildBranch, buildCategory, buildProduct, buildSupplier } from "../../test/builders";
import { actor } from "../inventory/doc-test-helpers";

const app = createApp();
const URL = "/api/v1/promotions";

const HOUR = 3_600_000;
const iso = (offsetMs: number) => new Date(Date.now() + offsetMs).toISOString();

async function scene() {
  const branch = await buildBranch(db);
  const other = await buildBranch(db);
  const owner = await actor({ roles: ["owner"] }, branch.id);
  const manager = await actor({ roles: ["manager"], branchIds: [branch.id] }, branch.id);
  const otherManager = await actor({ roles: ["manager"], branchIds: [other.id] }, other.id);
  const cashier = await actor({ roles: ["cashier"], branchIds: [branch.id] }, branch.id);
  const category = await buildCategory(db);
  const rice = await buildProduct(db, { categoryId: category.id, variant: { pricePaisa: 9000 } });
  const formula = await buildProduct(db, {
    categoryId: category.id,
    restrictedClass: "infant_formula",
  });
  return { branch, other, owner, manager, otherManager, cashier, category, rice, formula };
}

function percentOff(overrides: Record<string, unknown> = {}) {
  return {
    id: newId(),
    name: "Rice week",
    config: { type: "percent", percentBp: 1000 },
    startsAt: iso(-HOUR),
    ...overrides,
  };
}

describe("promotions (PRC-03…05)", () => {
  it("creates a branch promotion idempotently and finds it by the SKUs it touches", async () => {
    const { branch, manager, otherManager, cashier, category, rice } = await scene();
    const body = percentOff({
      branchIds: [branch.id],
      targets: [{ type: "category", id: category.id }],
      priority: 5,
    });
    expect((await request(app).post(URL).set(cashier.headers).send(body)).status).toBe(403);

    const created = await request(app).post(URL).set(manager.headers).send(body);
    expect(created.status).toBe(201);
    expect(created.body.data).toMatchObject({
      id: body.id,
      type: "percent",
      status: "running",
      priority: 5,
      branches: [{ id: branch.id }],
      targets: [{ type: "category", id: category.id, name: category.name }],
      exclusions: [],
      couponOnly: false,
      couponCount: 0,
      usage: { uses: 0, discountPaisa: 0 },
      funding: { source: "shop", funderId: null, shareBp: 0 },
      createdBy: { id: manager.id },
    });
    expect((await request(app).post(URL).set(manager.headers).send(body)).status).toBe(200);
    const [row] = await db.select().from(promotions).where(eq(promotions.id, body.id));
    expect(row?.syncVersion).toBeGreaterThan(0);

    // Through its category, the promotion touches the rice SKU; another branch does not see it.
    const touching = await request(app)
      .get(`${URL}?variantId=${rice.variant.id}&status=running`)
      .set(manager.headers);
    expect(touching.body.data.map((p: { id: string }) => p.id)).toContain(body.id);
    const excluded = percentOff({
      branchIds: [branch.id],
      appliesToAll: true,
      exclusions: [{ type: "product", id: rice.product.id }],
    });
    await request(app).post(URL).set(manager.headers).send(excluded).expect(201);
    const again = await request(app)
      .get(`${URL}?variantId=${rice.variant.id}`)
      .set(manager.headers);
    const ids = again.body.data.map((p: { id: string }) => p.id);
    expect(ids).toContain(body.id);
    expect(ids).not.toContain(excluded.id);

    expect((await request(app).get(`${URL}/${body.id}`).set(otherManager.headers)).status).toBe(
      404,
    );
    const otherList = await request(app).get(URL).set(otherManager.headers);
    expect(otherList.body.data.map((p: { id: string }) => p.id)).not.toContain(body.id);
  });

  it("keeps company-wide promotions to users with every branch, and branches in scope", async () => {
    const { branch, other, owner, manager, rice } = await scene();
    const everywhere = percentOff({ targets: [{ type: "variant", id: rice.variant.id }] });
    const refused = await request(app).post(URL).set(manager.headers).send(everywhere);
    expect(refused.status).toBe(403);
    const outside = await request(app)
      .post(URL)
      .set(manager.headers)
      .send({ ...everywhere, branchIds: [branch.id, other.id] });
    expect(outside.status).toBe(403);
    expect((await request(app).post(URL).set(owner.headers).send(everywhere)).status).toBe(201);
    // The branch manager sees the company-wide promotion but cannot change it.
    expect((await request(app).get(`${URL}/${everywhere.id}`).set(manager.headers)).status).toBe(
      200,
    );
    const edit = await request(app)
      .patch(`${URL}/${everywhere.id}`)
      .set(manager.headers)
      .send({ priority: 9 });
    expect(edit.status).toBe(403);
  });

  it("never promotes infant formula, directly or as a gift or bundle part (PRC-18)", async () => {
    const { owner, category, rice, formula } = await scene();
    const direct = await request(app)
      .post(URL)
      .set(owner.headers)
      .send(percentOff({ targets: [{ type: "variant", id: formula.variant.id }] }));
    expect(direct.status).toBe(422);
    expect(direct.body.error.details).toMatchObject({
      rule: "PROMOTION_RESTRICTED_ITEM",
      skus: [formula.variant.sku],
    });
    const gift = await request(app)
      .post(URL)
      .set(owner.headers)
      .send(
        percentOff({
          config: {
            type: "bill_discount",
            tiers: [
              {
                minBillPaisa: 100_000,
                reward: { kind: "free_item", variantId: formula.variant.id, qtyMilli: 1000 },
              },
            ],
          },
        }),
      );
    expect(gift.body.error.details.rule).toBe("PROMOTION_RESTRICTED_ITEM");
    const bundle = await request(app)
      .post(URL)
      .set(owner.headers)
      .send(
        percentOff({
          config: {
            type: "bundle_price",
            pricePaisa: 50_000,
            components: [
              { target: { type: "variant", id: rice.variant.id }, qtyMilli: 1000 },
              { target: { type: "product", id: formula.product.id }, qtyMilli: 1000 },
            ],
          },
        }),
      );
    expect(bundle.body.error.details.rule).toBe("PROMOTION_RESTRICTED_ITEM");
    // A whole category may be promoted (the engine skips formula in it), and formula may be excluded.
    const wide = await request(app)
      .post(URL)
      .set(owner.headers)
      .send(
        percentOff({
          targets: [{ type: "category", id: category.id }],
          exclusions: [{ type: "variant", id: formula.variant.id }],
        }),
      );
    expect(wide.status).toBe(201);
  });

  it("checks what a promotion refers to", async () => {
    const { owner, rice } = await scene();
    const missing = await request(app)
      .post(URL)
      .set(owner.headers)
      .send(
        percentOff({
          targets: [{ type: "variant", id: newId() }],
          eligibility: { memberOnly: true, customerGroupIds: [newId()], tierIds: [newId()] },
        }),
      );
    expect(missing.status).toBe(400);
    expect(missing.body.error.details.map((d: { path: string }) => d.path).sort()).toEqual([
      "eligibility.customerGroupIds.0",
      "eligibility.tierIds.0",
      "targets.0.id",
    ]);
    const wallet = await request(app)
      .post(URL)
      .set(owner.headers)
      .send(
        percentOff({
          targets: [{ type: "variant", id: rice.variant.id }],
          funding: { source: "mfs", funderId: newId(), shareBp: 5000 },
        }),
      );
    expect(wallet.body.error.details.rule).toBe("FUNDER_UNKNOWN");
    const supplier = await buildSupplier(db);
    const funded = await request(app)
      .post(URL)
      .set(owner.headers)
      .send(
        percentOff({
          targets: [{ type: "variant", id: rice.variant.id }],
          funding: { source: "supplier", funderId: supplier.id, shareBp: 5000 },
        }),
      );
    expect(funded.status).toBe(201);
    expect(funded.body.data.funding).toEqual({
      source: "supplier",
      funderId: supplier.id,
      shareBp: 5000,
      campaignCapPaisa: null,
      perCustomerCapPaisa: null,
    });
  });

  it("edits a promotion by merging the change, and keeps a started one's start and type", async () => {
    const { owner, rice, category } = await scene();
    const running = percentOff({ targets: [{ type: "variant", id: rice.variant.id }] });
    const created = await request(app).post(URL).set(owner.headers).send(running);
    const edited = await request(app)
      .patch(`${URL}/${running.id}`)
      .set(owner.headers)
      .send({
        config: { type: "percent", percentBp: 1500 },
        targets: [{ type: "category", id: category.id }],
        ifUnmodifiedSince: created.body.data.updatedAt,
      });
    expect(edited.status).toBe(200);
    expect(edited.body.data).toMatchObject({
      config: { type: "percent", percentBp: 1500 },
      targets: [{ type: "category", id: category.id }],
    });
    const stale = await request(app)
      .patch(`${URL}/${running.id}`)
      .set(owner.headers)
      .send({ priority: 3, ifUnmodifiedSince: created.body.data.updatedAt });
    expect(stale.status).toBe(409);
    const merged = await request(app)
      .patch(`${URL}/${running.id}`)
      .set(owner.headers)
      .send({ appliesToAll: true });
    expect(merged.status).toBe(400);
    expect(merged.body.error.details[0].path).toBe("targets");
    const restart = await request(app)
      .patch(`${URL}/${running.id}`)
      .set(owner.headers)
      .send({ startsAt: iso(HOUR) });
    expect(restart.body.error.details.rule).toBe("PROMOTION_STARTED");
    const retype = await request(app)
      .patch(`${URL}/${running.id}`)
      .set(owner.headers)
      .send({ config: { type: "amount", amountPaisa: 500 } });
    expect(retype.body.error.details.rule).toBe("PROMOTION_STARTED");

    // A scheduled promotion can still change its type and start.
    const later = percentOff({
      startsAt: iso(2 * HOUR),
      targets: [{ type: "variant", id: rice.variant.id }],
    });
    await request(app).post(URL).set(owner.headers).send(later).expect(201);
    const changed = await request(app)
      .patch(`${URL}/${later.id}`)
      .set(owner.headers)
      .send({ config: { type: "amount", amountPaisa: 500 }, startsAt: iso(3 * HOUR) });
    expect(changed.status).toBe(200);
    expect(changed.body.data).toMatchObject({ type: "amount", status: "scheduled" });

    const actions = (
      await db
        .select({ action: auditLog.action })
        .from(auditLog)
        .where(eq(auditLog.entityId, running.id))
    ).map((row) => row.action);
    expect(actions).toEqual(["promotion.created", "promotion.updated"]);
  });

  it("ends a running promotion for good and cancels a scheduled one", async () => {
    const { owner, rice } = await scene();
    const running = percentOff({ targets: [{ type: "variant", id: rice.variant.id }] });
    await request(app).post(URL).set(owner.headers).send(running).expect(201);
    const ended = await request(app)
      .post(`${URL}/${running.id}/end`)
      .set(owner.headers)
      .send({ reason: "Stock finished" });
    expect(ended.status).toBe(200);
    expect(ended.body.data.status).toBe("ended");
    const edit = await request(app)
      .patch(`${URL}/${running.id}`)
      .set(owner.headers)
      .send({ priority: 2 });
    expect(edit.body.error.details.rule).toBe("PROMOTION_ENDED");
    const revive = await request(app).post(`${URL}/${running.id}/activate`).set(owner.headers);
    expect(revive.status).toBe(200);
    expect(revive.body.data.status).toBe("ended");
    const twice = await request(app)
      .post(`${URL}/${running.id}/end`)
      .set(owner.headers)
      .send({ reason: "Again" });
    expect(twice.body.error.details.rule).toBe("PROMOTION_ENDED");

    const scheduled = percentOff({
      startsAt: iso(HOUR),
      targets: [{ type: "variant", id: rice.variant.id }],
    });
    await request(app).post(URL).set(owner.headers).send(scheduled).expect(201);
    const cancelled = await request(app)
      .post(`${URL}/${scheduled.id}/end`)
      .set(owner.headers)
      .send({ reason: "Supplier withdrew the offer" });
    expect(cancelled.body.data).toMatchObject({ status: "inactive", isActive: false });
    // Promotions are never deleted (they are synced to terminals).
    await expect(db.delete(promotions).where(eq(promotions.id, scheduled.id))).rejects.toThrow();
  });
});

describe("coupons (PRC-07)", () => {
  it("issues codes for coupon-only promotions only, unique and in capitals", async () => {
    const { branch, manager, otherManager, rice } = await scene();
    const open = percentOff({
      branchIds: [branch.id],
      targets: [{ type: "variant", id: rice.variant.id }],
    });
    await request(app).post(URL).set(manager.headers).send(open).expect(201);
    const couponFor = (promotionId: string, code: string, extra: object = {}) =>
      request(app)
        .post("/api/v1/coupons")
        .set(manager.headers)
        .send({ id: newId(), code, promotionId, ...extra });
    const refused = await couponFor(open.id, "RICE10");
    expect(refused.body.error.details.rule).toBe("COUPON_PROMOTION");

    const couponOnly = percentOff({
      branchIds: [branch.id],
      targets: [{ type: "variant", id: rice.variant.id }],
      couponOnly: true,
    });
    await request(app).post(URL).set(manager.headers).send(couponOnly).expect(201);
    const customerId = newId();
    await db
      .insert(customers)
      .values({ id: customerId, code: `C${customerId.slice(-6).toUpperCase()}`, name: "Karim" });
    const created = await couponFor(couponOnly.id, " rice-10 ", {
      maxUses: 100,
      minBillPaisa: 50_000,
      customerId,
    });
    expect(created.status).toBe(201);
    expect(created.body.data).toMatchObject({
      code: "RICE-10",
      promotion: { id: couponOnly.id },
      customer: { id: customerId, name: "Karim" },
      usedCount: 0,
      maxUses: 100,
      isActive: true,
    });
    const duplicate = await couponFor(couponOnly.id, "RICE-10");
    expect(duplicate.status).toBe(409);
    expect(duplicate.body.error.details.field).toBe("code");

    // The promotion stays coupon-only while it has active coupons.
    const flip = await request(app)
      .patch(`${URL}/${couponOnly.id}`)
      .set(manager.headers)
      .send({ couponOnly: false });
    expect(flip.body.error.details.rule).toBe("COUPON_PROMOTION");

    const couponId = created.body.data.id;
    const off = await request(app)
      .patch(`/api/v1/coupons/${couponId}`)
      .set(manager.headers)
      .send({ isActive: false, validTo: iso(24 * HOUR) });
    expect(off.body.data).toMatchObject({ isActive: false });
    await request(app)
      .patch(`${URL}/${couponOnly.id}`)
      .set(manager.headers)
      .send({ couponOnly: false })
      .expect(200);
    const listed = await request(app)
      .get(`/api/v1/coupons?promotionId=${couponOnly.id}&status=all`)
      .set(manager.headers);
    expect(listed.body.data.map((c: { id: string }) => c.id)).toEqual([couponId]);
    expect(
      (await request(app).get(`/api/v1/coupons/${couponId}`).set(otherManager.headers)).status,
    ).toBe(404);
    expect(
      (
        await request(app)
          .get(`/api/v1/coupons?promotionId=${couponOnly.id}&status=all`)
          .set(otherManager.headers)
      ).body.data,
    ).toEqual([]);
    await expect(db.delete(coupons).where(eq(coupons.id, couponId))).rejects.toThrow();
  });
});

import { eq } from "drizzle-orm";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { db } from "../../db/client";
import { coupons } from "../../db/schema";
import { newId } from "../../lib/ids";
import { buildProduct } from "../../test/builders";
import { openStock } from "../inventory/doc-test-helpers";
import { staff } from "../purchasing/test-support";
import { app, crmScene, newCustomer, sell } from "./test-support";

const address = (area: string) => ({ id: newId(), label: "Home", line: "House 1", area });

describe("customer segments (MKT-02) and targeted coupons (MKT-08)", () => {
  it("builds a dynamic segment from rules, previews it and refreshes it", async () => {
    const { branch, owner, cashier } = await crmScene();
    const rice = await buildProduct(db, { variant: { pricePaisa: 10_000 } });
    await openStock(app, owner.headers, [
      { variantId: rice.variant.id, qtyMilli: 50_000, unitCostPaisa: 8000 },
    ]);
    const tag = newId().slice(-6);
    const area = `Sadar ${tag}`;
    const big = await newCustomer(cashier.headers, {
      name: `Big spender ${tag}`,
      phone: null,
      addresses: [address(area)],
    });
    const small = await newCustomer(cashier.headers, {
      name: `Small spender ${tag}`,
      addresses: [address(area.toUpperCase())],
    });
    const away = await newCustomer(cashier.headers, {
      name: `Elsewhere ${tag}`,
      addresses: [address("Other town")],
    });
    await sell(cashier.headers, big, rice.variant.id, 5000);
    await sell(cashier.headers, big, rice.variant.id, 1000);
    await sell(cashier.headers, small, rice.variant.id, 1000);
    await sell(cashier.headers, away, rice.variant.id, 5000);

    const rules = {
      match: "all",
      conditions: [
        { type: "area", areas: [area] },
        { type: "spend", days: 30, minPaisa: 30_000 },
        { type: "frequency", days: 30, minBills: 2 },
        { type: "category_affinity", categoryIds: [rice.product.categoryId], days: 30 },
        { type: "last_visit", within: true, days: 7 },
        { type: "rfm", recency: [1, 5] },
      ],
    };
    const viewer = await staff(branch.id, ["customer.view", "segment.view"]);
    const preview = await request(app)
      .post("/api/v1/segments/preview")
      .set(owner.headers)
      .send({ rules });
    expect(preview.status, JSON.stringify(preview.body)).toBe(200);
    expect(preview.body.data.count).toBe(1);
    expect(preview.body.data.sample[0]).toMatchObject({ customerId: big });

    const anyArea = await request(app)
      .post("/api/v1/segments/preview")
      .set(owner.headers)
      .send({ rules: { conditions: [{ type: "area", areas: [area] }] } });
    expect(anyArea.body.data.count).toBe(2);

    const id = newId();
    expect(
      (
        await request(app)
          .post("/api/v1/segments")
          .set(viewer.headers)
          .send({ id, name: `Sadar regulars ${tag}`, rules })
      ).status,
    ).toBe(403);
    const created = await request(app)
      .post("/api/v1/segments")
      .set(owner.headers)
      .send({ id, name: `Sadar regulars ${tag}`, rules });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body.data).toMatchObject({ isDynamic: true, members: 1 });
    expect(created.body.data.refreshedAt).not.toBeNull();

    // The small spender catches up; a refresh takes them in.
    await sell(cashier.headers, small, rice.variant.id, 3000);
    const refreshed = await request(app).post(`/api/v1/segments/${id}/refresh`).set(owner.headers);
    expect(refreshed.status).toBe(200);
    expect(refreshed.body.data.members).toBe(2);
    const members = await request(app).get(`/api/v1/segments/${id}/members`).set(viewer.headers);
    expect(members.status).toBe(200);
    expect(members.body.data.map((m: { customerId: string }) => m.customerId).sort()).toEqual(
      [big, small].sort(),
    );
    expect(members.body.meta.total).toBe(2);

    // Members follow the rules: no hand edits on a dynamic segment.
    const edit = await request(app)
      .post(`/api/v1/segments/${id}/members`)
      .set(owner.headers)
      .send({ action: "add", customerIds: [away] });
    expect(edit.status).toBe(422);
    expect(edit.body.error.details.rule).toBe("SEGMENT_STATIC");
  });

  it("keeps a static list by hand and issues one personal coupon per member once", async () => {
    const { owner, cashier } = await crmScene();
    const tag = newId().slice(-6);
    const one = await newCustomer(cashier.headers, { name: `Static one ${tag}` });
    const two = await newCustomer(cashier.headers, {
      name: `Static two ${tag}`,
      birthDate: "1990-05-04",
    });
    const card = await request(app).get(`/api/v1/customers/${two}`).set(owner.headers);
    expect(card.body.data.birthDate).toBe("1990-05-04");
    const oil = await buildProduct(db, { variant: { pricePaisa: 20_000 } });
    const targets = [{ type: "variant", id: oil.variant.id }];
    const id = newId();
    const created = await request(app)
      .post("/api/v1/segments")
      .set(owner.headers)
      .send({ id, name: `VIP list ${tag}`, isDynamic: false });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const added = await request(app)
      .post(`/api/v1/segments/${id}/members`)
      .set(owner.headers)
      .send({ action: "add", customerIds: [one, two] });
    expect(added.status).toBe(200);
    expect(added.body.data.members).toBe(2);
    const unknown = await request(app)
      .post(`/api/v1/segments/${id}/members`)
      .set(owner.headers)
      .send({ action: "add", customerIds: [newId()] });
    expect(unknown.status).toBe(400);
    expect(
      (await request(app).post(`/api/v1/segments/${id}/refresh`).set(owner.headers)).status,
    ).toBe(422);

    const promotion = await request(app)
      .post("/api/v1/promotions")
      .set(owner.headers)
      .send({
        id: newId(),
        name: `VIP 10% ${tag}`,
        config: { type: "percent", percentBp: 1000 },
        targets,
        couponOnly: true,
        startsAt: new Date(Date.now() - 3_600_000).toISOString(),
      });
    expect(promotion.status, JSON.stringify(promotion.body)).toBe(201);
    const batch = {
      batchId: newId(),
      promotionId: promotion.body.data.id,
      prefix: "VIP",
      validTo: new Date(Date.now() + 30 * 86_400_000).toISOString(),
    };
    const issued = await request(app)
      .post(`/api/v1/segments/${id}/coupons`)
      .set(owner.headers)
      .send(batch);
    expect(issued.status, JSON.stringify(issued.body)).toBe(200);
    expect(issued.body.data).toMatchObject({ issued: 2, skipped: 0 });
    const again = await request(app)
      .post(`/api/v1/segments/${id}/coupons`)
      .set(owner.headers)
      .send(batch);
    expect(again.body.data).toMatchObject({ issued: 0, skipped: 2 });
    const rows = await db.select().from(coupons).where(eq(coupons.batchId, batch.batchId));
    expect(rows.map((row) => row.customerId).sort()).toEqual([one, two].sort());
    expect(rows.every((row) => /^VIP-[2-9A-HJ-NP-Z]{8}$/.test(row.code) && row.maxUses === 1)).toBe(
      true,
    );

    // A promotion that does not take coupons is refused.
    const open = await request(app)
      .post("/api/v1/promotions")
      .set(owner.headers)
      .send({
        id: newId(),
        name: `Open ${tag}`,
        config: { type: "percent", percentBp: 500 },
        targets,
        startsAt: new Date(Date.now() - 3_600_000).toISOString(),
      });
    const refused = await request(app)
      .post(`/api/v1/segments/${id}/coupons`)
      .set(owner.headers)
      .send({ ...batch, batchId: newId(), promotionId: open.body.data.id });
    expect(refused.status).toBe(422);
    expect(
      (await request(app).post(`/api/v1/segments/${id}/coupons`).set(cashier.headers).send(batch))
        .status,
    ).toBe(403);
  });
});

import { eq } from "drizzle-orm";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { createApp } from "../../app";
import { db } from "../../db/client";
import { auditLog, priceTiers } from "../../db/schema";
import { buildBranch, buildProduct } from "../../test/builders";
import { actor } from "../inventory/doc-test-helpers";

const app = createApp();

describe("quantity price tiers (PRC-08)", () => {
  it("replaces a SKU's tiers, keeps removed ones inactive and refuses tiers that save nothing", async () => {
    const branch = await buildBranch(db);
    const owner = await actor({ roles: ["owner"] }, branch.id);
    const cashier = await actor({ roles: ["cashier"], branchIds: [branch.id] }, branch.id);
    const { variant } = await buildProduct(db, {
      variant: { pricePaisa: 10_000, mrpPaisa: 12_000 },
    });
    const url = `/api/v1/variants/${variant.id}/price-tiers`;

    const tiers = [
      { minQtyMilli: 6000, pricePaisa: 9500 },
      { minQtyMilli: 12_000, pricePaisa: 9000 },
    ];
    expect((await request(app).put(url).set(cashier.headers).send({ tiers })).status).toBe(403);
    const set = await request(app).put(url).set(owner.headers).send({ tiers });
    expect(set.status).toBe(200);
    expect(set.body.data).toEqual(tiers);
    expect((await request(app).get(url).set(owner.headers)).body.data).toEqual(tiers);

    const disorder = await request(app)
      .put(url)
      .set(owner.headers)
      .send({ tiers: [tiers[1], tiers[0]] });
    expect(disorder.status).toBe(400);
    const notLower = await request(app)
      .put(url)
      .set(owner.headers)
      .send({ tiers: [{ minQtyMilli: 6000, pricePaisa: 10_000 }] });
    expect(notLower.body.error.details.rule).toBe("PRICE_TIER_NOT_LOWER");
    const half = await request(app)
      .put(url)
      .set(owner.headers)
      .send({ tiers: [{ minQtyMilli: 2500, pricePaisa: 9000 }] });
    expect(half.body.error.details.rule).toBe("QTY_NOT_WHOLE");

    const fewer = await request(app)
      .put(url)
      .set(owner.headers)
      .send({ tiers: [{ minQtyMilli: 12_000, pricePaisa: 8800 }] });
    expect(fewer.body.data).toEqual([{ minQtyMilli: 12_000, pricePaisa: 8800 }]);
    const rows = await db.select().from(priceTiers).where(eq(priceTiers.variantId, variant.id));
    expect(rows.map((row) => [row.minQtyMilli, row.pricePaisa, row.isActive]).sort()).toEqual([
      [12_000, 8800, true],
      [6000, 9500, false],
    ]);
    // Re-adding a removed break brings the row back.
    await request(app)
      .put(url)
      .set(owner.headers)
      .send({
        tiers: [
          { minQtyMilli: 6000, pricePaisa: 9400 },
          { minQtyMilli: 12_000, pricePaisa: 8800 },
        ],
      })
      .expect(200);
    expect(
      (await db.select().from(priceTiers).where(eq(priceTiers.variantId, variant.id))).length,
    ).toBe(2);
    const actions = (
      await db
        .select({ action: auditLog.action })
        .from(auditLog)
        .where(eq(auditLog.entityId, variant.id))
    ).map((row) => row.action);
    expect(actions.filter((action) => action === "price_tiers.changed")).toHaveLength(3);
  });

  it("gives infant formula no quantity discount (PRC-18)", async () => {
    const branch = await buildBranch(db);
    const owner = await actor({ roles: ["owner"] }, branch.id);
    const { variant } = await buildProduct(db, { restrictedClass: "infant_formula" });
    const refused = await request(app)
      .put(`/api/v1/variants/${variant.id}/price-tiers`)
      .set(owner.headers)
      .send({ tiers: [{ minQtyMilli: 3000, pricePaisa: 9000 }] });
    expect(refused.body.error.details.rule).toBe("PROMOTION_RESTRICTED_ITEM");
  });
});

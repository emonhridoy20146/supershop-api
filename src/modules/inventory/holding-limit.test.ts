import { businessDateOf } from "@supershop/shared";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { db } from "../../db/client";
import { newId } from "../../lib/ids";
import { buildProduct } from "../../test/builders";
import { api, app, scene } from "../purchasing/test-support";

describe("legal maximum holding and days of cover (INV-11)", () => {
  it("refuses receipts above the branch's legal maximum and shows the holding on the cover report", async () => {
    const { owner, branch, supplier } = await scene();
    const rice = await buildProduct(db, { vatRateBp: 0, variant: { pricePaisa: 7_000 } });
    const set = await request(app)
      .put(`/api/v1/variants/${rice.variant.id}/branches/${branch.id}`)
      .set(owner.headers)
      .send({
        isListed: true,
        minQtyMilli: null,
        maxQtyMilli: null,
        reorderQtyMilli: null,
        legalMaxQtyMilli: 100_000,
      });
    expect(set.status, JSON.stringify(set.body)).toBe(200);
    expect(set.body.data.legalMaxQtyMilli).toBe(100_000);
    // Left out on a later save, the limit stays.
    const kept = await request(app)
      .put(`/api/v1/variants/${rice.variant.id}/branches/${branch.id}`)
      .set(owner.headers)
      .send({ isListed: true, minQtyMilli: 10_000, maxQtyMilli: null, reorderQtyMilli: null });
    expect(kept.body.data.legalMaxQtyMilli).toBe(100_000);

    const receipt = async (qtyMilli: number) => {
      const id = newId();
      await api.createReceipt(owner.headers, {
        id,
        supplierId: supplier.id,
        supplierInvoiceNo: `INV-${id.slice(-6)}`,
        lines: [{ variantId: rice.variant.id, qtyMilli, lineTotalPaisa: 500_000 }],
      });
      return api.postReceipt(owner.headers, id, true);
    };
    expect((await receipt(95_000)).status).toBe(200);
    const over = await receipt(10_000);
    expect(over.status).toBe(422);
    expect(over.body.error.details).toMatchObject({
      rule: "HOLDING_LIMIT",
      legalMaxQtyMilli: 100_000,
      onHandMilli: 95_000,
    });

    const cover = await request(app)
      .get("/api/v1/reports/stock_cover")
      .query({ branchId: branch.id })
      .set(owner.headers);
    expect(cover.status, JSON.stringify(cover.body)).toBe(200);
    const row = cover.body.data.rows.find(
      (candidate: { link: { id: string } }) => candidate.link.id === rice.variant.id,
    );
    expect(row.cells).toMatchObject({
      qty: 95_000,
      legalMax: 100_000,
      usedBp: 9500,
      status: "near limit",
      coverDays: null,
    });
    expect(cover.body.data.filters).toMatchObject({ days: 30, asOf: businessDateOf(new Date()) });
  });
});

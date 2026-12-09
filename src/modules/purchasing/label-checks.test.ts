import { addBusinessDays, businessDateOf } from "@supershop/shared";
import { eq } from "drizzle-orm";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { db } from "../../db/client";
import { products, qualityChecks, variants } from "../../db/schema";
import { newId } from "../../lib/ids";
import { insertTestVariant } from "../inventory/test-helpers";
import { api, app, scene, type Headers } from "./test-support";

const put = (headers: Headers, path: string, body: object) =>
  request(app).put(`/api/v1${path}`).set(headers).send(body);
const get = (headers: Headers, path: string) => request(app).get(`/api/v1${path}`).set(headers);

/** A packaged, BSTI-certified product with an MRP of ৳120 sold at ৳115. */
async function certifiedProduct() {
  const made = await insertTestVariant(db, { trackExpiry: true, pricePaisa: 11_500 });
  await db.update(variants).set({ mrpPaisa: 12_000 }).where(eq(variants.id, made.variantId));
  await db
    .update(products)
    .set({ bstiLicenceNo: "BSTI-1234" })
    .where(eq(products.id, made.productId));
  return made;
}

describe("label-data checks at receiving (PUR-12)", () => {
  it("records labels, quarantines a non-compliant line on posting, or blocks it", async () => {
    const { owner, branch, supplier } = await scene();
    const today = businessDateOf(new Date());
    const good = await certifiedProduct();
    const bad = await certifiedProduct();
    const receipt = async () => {
      const id = newId();
      const created = await api.createReceipt(owner.headers, {
        id,
        supplierId: supplier.id,
        lines: [
          {
            variantId: good.variantId,
            qtyMilli: 10_000,
            costPaisa: 9_000,
            expiryDate: addBusinessDays(today, 180),
          },
          {
            variantId: bad.variantId,
            qtyMilli: 4_000,
            costPaisa: 9_000,
            expiryDate: addBusinessDays(today, 180),
          },
        ],
      });
      expect(created.status, JSON.stringify(created.body)).toBe(201);
      const items = created.body.data.lines as { id: string; lineNo: number }[];
      return { id, items };
    };
    const label = (receiptId: string, itemId: string, body: object) =>
      put(owner.headers, `/goods-receipts/${receiptId}/items/${itemId}/label-check`, body);

    // A compliant label and a short-dated one with the wrong BSTI number.
    const first = await receipt();
    const [goodLine, badLine] = first.items;
    const ok = await label(first.id, goodLine?.id ?? "", {
      mrpPaisa: 12_000,
      mfgDate: addBusinessDays(today, -10),
      expiryDate: addBusinessDays(today, 180),
      bstiNo: "bsti 1234",
    });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    const flagged = await label(first.id, badLine?.id ?? "", {
      mrpPaisa: 12_000,
      expiryDate: addBusinessDays(today, 10),
      bstiNo: "BSTI-9999",
    });
    expect(flagged.body.data).toEqual([
      expect.objectContaining({ lineNo: 1, compliant: true, issues: [] }),
      expect.objectContaining({
        lineNo: 2,
        compliant: false,
        issues: ["short_dated", "bsti_mismatch"],
      }),
    ]);
    // The label's expiry is now the line's.
    expect((await api.getReceipt(owner.headers, first.id)).body.data.lines[1].expiryDate).toBe(
      addBusinessDays(today, 10),
    );

    // Default: posted, the bad line goes to quarantine.
    const posted = await api.postReceipt(owner.headers, first.id, true);
    expect(posted.status, JSON.stringify(posted.body)).toBe(200);
    const checks = await db
      .select()
      .from(qualityChecks)
      .where(eq(qualityChecks.goodsReceiptItemId, badLine?.id ?? ""));
    expect(checks).toEqual([expect.objectContaining({ result: "quarantine", qtyMilli: 4_000 })]);
    expect(checks[0]?.reason).toContain("Expires too soon");
    // Posted labels stay as they were.
    expect((await label(first.id, goodLine?.id ?? "", { mrpPaisa: 12_000 })).status).toBe(400);

    // Blocking mode refuses the posting; required mode refuses an unchecked line.
    await put(owner.headers, "/settings/purchasing.labelNonCompliance", {
      value: "block",
      branchId: branch.id,
    }).expect(200);
    const second = await receipt();
    await label(second.id, second.items[1]?.id ?? "", {
      mrpPaisa: 11_000,
      expiryDate: addBusinessDays(today, 180),
      bstiNo: "BSTI-1234",
    }).expect(200);
    const blocked = await api.postReceipt(owner.headers, second.id, true);
    expect(blocked.body.error.details).toMatchObject({
      rule: "LABEL_CHECK",
      nonCompliantLines: [{ lineNo: 2, issues: ["mrp_mismatch", "price_above_mrp"] }],
    });
    await put(owner.headers, "/settings/purchasing.labelCheckRequired", {
      value: true,
      branchId: branch.id,
    }).expect(200);
    const third = await receipt();
    const unchecked = await api.postReceipt(owner.headers, third.id, true);
    expect(unchecked.body.error.details).toMatchObject({
      rule: "LABEL_CHECK",
      uncheckedLines: [1, 2],
    });
    expect(
      (await get(owner.headers, `/goods-receipts/${third.id}/label-checks`)).body.data,
    ).toEqual([]);
    // The rules in force come with the receipt, for screens without settings.view.
    expect(
      (await get(owner.headers, `/goods-receipts/${third.id}`)).body.data.receivingRules,
    ).toEqual({
      labelCheckRequired: true,
      onNonCompliance: "block",
      minDaysToExpiry: 30,
    });
  });
});

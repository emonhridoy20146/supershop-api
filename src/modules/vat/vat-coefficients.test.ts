import { businessDateOf } from "@supershop/shared";
import { eq } from "drizzle-orm";
import request from "supertest";
import { beforeAll, describe, expect, it } from "vitest";
import { db } from "../../db/client";
import { products, variantBranch, variantCosts } from "../../db/schema";
import { newId } from "../../lib/ids";
import { buildSetting, uniqueBranchCode } from "../../test/builders";
import { systemContext } from "../../lib/request-context";
import { insertTestVariant } from "../inventory/test-helpers";
import { applyOne } from "../pricing/price-changes.service";
import { app, scene, staff, type Headers } from "../purchasing/test-support";

const post = (headers: Headers, path: string, body: object = {}) =>
  request(app).post(`/api/v1${path}`).set(headers).send(body);
const put = (headers: Headers, path: string, body: object) =>
  request(app).put(`/api/v1${path}`).set(headers).send(body);
const get = (headers: Headers, path: string) => request(app).get(`/api/v1${path}`).set(headers);

function entityCode(): string {
  return `V${newId()
    .replace(/[^0-9]/g, "")
    .slice(-6)}`;
}

async function bakery(headers: Headers, vatRegistered: boolean, bin = "0001234567890") {
  const entityId = newId();
  const entity = await post(headers, "/legal-entities", {
    id: entityId,
    code: entityCode(),
    name:
      bin === "0001234567890"
        ? vatRegistered
          ? "Bakery Foods"
          : "Small Bakery"
        : `Bun House ${bin}`,
    bin: vatRegistered ? bin : null,
    vatRegistered,
  });
  expect(entity.status, JSON.stringify(entity.body)).toBe(201);
  const branchId = newId();
  await post(headers, "/branches", {
    id: branchId,
    code: uniqueBranchCode(),
    name: "Bakery unit",
    legalEntityId: entityId,
  }).expect(201);
  return branchId;
}

describe("Mushak-4.3 input-output coefficients (VAT-13)", () => {
  // These cases cover the one-person flow; the maker-checker default (AUTH-16) has its own file.
  beforeAll(async () => {
    await buildSetting(db, "sales.priceChangeApproval", false);
  });

  it("drafts with branch costs, submits, supersedes, and checks selling prices", async () => {
    const { owner } = await scene();
    const branchId = await bakery(owner.headers, true);
    const headers = { ...owner.headers, "x-branch-id": branchId };
    // Bread sold at ৳30 incl. 15 % VAT; flour has an average cost at the branch, sugar none.
    const bread = await insertTestVariant(db, { name: "Milk bread", pricePaisa: 3_000 });
    await db.update(products).set({ vatRateBp: 1500 }).where(eq(products.id, bread.productId));
    const flour = await insertTestVariant(db, { name: "Flour", saleType: "weight" });
    const sugar = await insertTestVariant(db, { name: "Sugar", saleType: "weight" });
    await db.insert(variantCosts).values({
      id: newId(),
      variantId: flour.variantId,
      branchId,
      avgCostPaisa: 6_000,
      onHandMilli: 100_000,
    });

    const id = newId();
    const body = {
      id,
      branchId,
      outputVariantId: bread.variantId,
      outputQtyMilli: 100_000,
      effectiveFrom: "2026-11-01",
      inputs: [
        { variantId: flour.variantId, qtyMilli: 25_000, wastageBp: 200 },
        { variantId: sugar.variantId, qtyMilli: 1_500 },
      ],
      valueAdditions: [
        { kind: "labour", amountPaisa: 40_000 },
        { kind: "profit", amountPaisa: 30_000 },
      ],
    };
    const noCost = await post(headers, "/vat-coefficients", body);
    expect(noCost.body.error.details[0].path).toBe("inputs.1.unitCostPaisa");
    const sugarCosted = {
      ...body,
      inputs: [
        body.inputs[0],
        { variantId: sugar.variantId, qtyMilli: 1_500, unitCostPaisa: 13_000 },
      ],
    };
    const created = await post(headers, "/vat-coefficients", sugarCosted);
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body.data).toMatchObject({
      status: "draft",
      vatRateBp: 1500,
      inputTotalPaisa: 172_500,
      valueAdditionTotalPaisa: 70_000,
      batchTotalPaisa: 242_500,
      unitPricePaisa: 2_425,
      valueAdditionBp: 2887,
      legalEntity: { name: "Bakery Foods", bin: "0001234567890" },
    });
    expect(created.body.data.inputs[0]).toMatchObject({
      unitCostPaisa: 6_000,
      grossQtyMilli: 25_500,
      amountPaisa: 153_000,
    });
    await post(headers, "/vat-coefficients", sugarCosted).expect(200);

    // A draft is edited; the server recomputes.
    const content = { ...sugarCosted, id: undefined };
    const edited = await put(headers, `/vat-coefficients/${id}`, {
      ...content,
      valueAdditions: [{ kind: "labour", amountPaisa: 40_000 }],
    });
    expect(edited.status, JSON.stringify(edited.body)).toBe(200);
    expect(edited.body.data).toMatchObject({ batchTotalPaisa: 212_500, unitPricePaisa: 2_125 });

    const submitted = await post(headers, `/vat-coefficients/${id}/submit`, {
      submittedOn: "2026-11-02",
      reference: "CVAT-DHK-4471",
    });
    expect(submitted.status, JSON.stringify(submitted.body)).toBe(200);
    expect(submitted.body.data).toMatchObject({
      status: "submitted",
      submissionRef: "CVAT-DHK-4471",
    });
    // Submitted is frozen.
    const frozen = await put(headers, `/vat-coefficients/${id}`, content);
    expect(frozen.body.error.details.rule).toBe("VAT_COEFFICIENT_STATE");
    const pdf = await get(headers, `/vat-coefficients/${id}/pdf`);
    expect(pdf.status).toBe(200);
    expect(pdf.headers["content-type"]).toContain("application/pdf");

    // ৳30 incl. 15 % VAT = ৳26.09 excluding VAT, above ৳21.25 declared.
    const check = async () =>
      (await get(headers, `/vat-coefficients/price-check?branchId=${branchId}`)).body.data;
    expect(await check()).toEqual([
      expect.objectContaining({
        coefficientId: id,
        sellingPricePaisa: 3_000,
        sellingPriceExVatPaisa: 2_609,
        differencePaisa: 484,
        belowDeclared: false,
      }),
    ]);
    // A branch price cut below the declared price is flagged.
    await db.insert(variantBranch).values({
      id: newId(),
      variantId: bread.variantId,
      branchId,
      pricePaisa: 2_300,
    });
    expect((await check())[0]).toMatchObject({
      sellingPriceExVatPaisa: 2_000,
      belowDeclared: true,
    });

    // A newer declaration supersedes the one in force; an older start date is refused.
    const older = newId();
    await post(headers, "/vat-coefficients", {
      ...sugarCosted,
      id: older,
      effectiveFrom: "2026-10-01",
    }).expect(201);
    const refused = await post(headers, `/vat-coefficients/${older}/submit`, {
      submittedOn: "2026-11-03",
      reference: "X",
    });
    expect(refused.body.error.details.rule).toBe("VAT_COEFFICIENT_STATE");
    const newer = newId();
    await post(headers, "/vat-coefficients", {
      ...sugarCosted,
      id: newer,
      effectiveFrom: businessDateOf(new Date()),
    }).expect(201);
    await post(headers, `/vat-coefficients/${newer}/submit`, {
      submittedOn: businessDateOf(new Date()),
      reference: "CVAT-DHK-4502",
    }).expect(200);
    expect((await get(headers, `/vat-coefficients/${id}`)).body.data).toMatchObject({
      status: "superseded",
      supersededById: newer,
    });
    const inForce = await get(
      headers,
      `/vat-coefficients?branchId=${branchId}&outputVariantId=${bread.variantId}&status=submitted`,
    );
    expect(inForce.body.data.map((row: { id: string }) => row.id)).toEqual([newer]);
    await post(headers, `/vat-coefficients/${older}/cancel`, { reason: "Wrong start" }).expect(200);
    // The declaration in force can be withdrawn too; it keeps its submission data.
    const withdrawn = await post(headers, `/vat-coefficients/${newer}/cancel`, {
      reason: "Recipe changed",
    });
    expect(withdrawn.status, JSON.stringify(withdrawn.body)).toBe(200);
    expect(withdrawn.body.data).toMatchObject({
      status: "cancelled",
      submissionRef: "CVAT-DHK-4502",
      cancelReason: "Recipe changed",
    });
    expect(
      (await check()).map((row: { coefficientId: string }) => row.coefficientId),
    ).not.toContain(newer);
    const again = await post(headers, `/vat-coefficients/${older}/cancel`, { reason: "x" });
    expect(again.body.error.details.rule).toBe("VAT_COEFFICIENT_STATE");
  });

  it("refuses a price below the declared price until a new declaration is filed (D-159, Q-VAT13)", async () => {
    const { owner } = await scene();
    const branchId = await bakery(
      owner.headers,
      true,
      `0002${newId()
        .replace(/[^0-9]/g, "")
        .slice(-9)
        .padStart(9, "0")}`,
    );
    const headers = { ...owner.headers, "x-branch-id": branchId };
    const bread = await insertTestVariant(db, { name: "Milk bun", pricePaisa: 3_000 });
    await db.update(products).set({ vatRateBp: 1500 }).where(eq(products.id, bread.productId));
    const flour = await insertTestVariant(db, { name: "Bun flour", saleType: "weight" });
    const declare = async (unitCostPaisa: number, effectiveFrom: string) => {
      const id = newId();
      const created = await post(headers, "/vat-coefficients", {
        id,
        branchId,
        outputVariantId: bread.variantId,
        outputQtyMilli: 100_000,
        effectiveFrom,
        inputs: [{ variantId: flour.variantId, qtyMilli: 25_000, unitCostPaisa }],
        valueAdditions: [{ kind: "labour", amountPaisa: 40_000 }],
      });
      expect(created.status, JSON.stringify(created.body)).toBe(201);
      await post(headers, `/vat-coefficients/${id}/submit`, {
        submittedOn: businessDateOf(new Date()),
        reference: `CVAT-${id.slice(-4)}`,
      }).expect(200);
      return created.body.data as { id: string; unitPricePaisa: number };
    };
    // ৳6,000 per kg flour × 25 kg + ৳400 labour per 100 buns = ৳19.00 a bun excluding VAT.
    const first = await declare(6_000, "2026-11-01");
    expect(first.unitPricePaisa).toBe(1_900);
    const change = (body: object) =>
      post(headers, "/price-changes", { id: newId(), variantId: bread.variantId, ...body });

    // ৳21 incl. 15 % VAT is ৳18.26 excluding VAT: refused at the branch, and as a base price
    // (the branch has no price of its own), and as a price group's price.
    const branchCut = await change({ branchId, newPricePaisa: 2_100 });
    expect(branchCut.status, JSON.stringify(branchCut.body)).toBe(422);
    expect(branchCut.body.error.details).toMatchObject({
      rule: "PRICE_BELOW_DECLARED",
      field: "newPricePaisa",
      declarations: [
        {
          coefficientId: first.id,
          branchId,
          declaredUnitPricePaisa: 1_900,
          sellingPriceExVatPaisa: 1_826,
          minimumPricePaisa: 2_185,
        },
      ],
    });
    expect((await change({ newPricePaisa: 2_100 })).body.error.details.rule).toBe(
      "PRICE_BELOW_DECLARED",
    );
    // ৳21.85 is the lowest price the declaration allows.
    await change({ branchId, newPricePaisa: 2_185 }).expect(201);
    // With the branch's own price set, a base price cut no longer sells below it there.
    const baseCut = await change({ newPricePaisa: 2_000 });
    expect(baseCut.status, JSON.stringify(baseCut.body)).toBe(201);
    // A scheduled cut is checked against the declaration in force on its day.
    const later = new Date(Date.now() + 40 * 24 * 3_600_000);
    const scheduled = await change({ branchId, newPricePaisa: 2_000, effectiveAt: later });
    expect(scheduled.body.error.details.rule).toBe("PRICE_BELOW_DECLARED");

    // A new declaration starting before that day allows it.
    const tomorrow = businessDateOf(new Date(Date.now() + 24 * 3_600_000));
    const second = await declare(4_800, tomorrow);
    expect(second.unitPricePaisa).toBe(1_600);
    const allowed = await change({ branchId, newPricePaisa: 2_000, effectiveAt: later });
    expect(allowed.status, JSON.stringify(allowed.body)).toBe(201);
    // Today the first declaration is still in force.
    expect((await change({ branchId, newPricePaisa: 2_000 })).body.error.details.rule).toBe(
      "PRICE_BELOW_DECLARED",
    );

    // Set to warn only, the cut goes through (the price check flags it); a scheduled cut that
    // falls below once refusing is back fails when due.
    await put(headers, "/settings/sales.belowDeclaredPrice", { value: "warn" }).expect(200);
    let failing: string;
    try {
      await change({ branchId, newPricePaisa: 2_000 }).expect(201);
      const scheduledLow = await change({ branchId, newPricePaisa: 1_500, effectiveAt: later });
      expect(scheduledLow.status, JSON.stringify(scheduledLow.body)).toBe(201);
      failing = scheduledLow.body.data.id;
    } finally {
      await put(headers, "/settings/sales.belowDeclaredPrice", { value: "refuse" }).expect(200);
    }
    expect(await applyOne(systemContext("test-run"), failing, later)).toBe("failed");
    const failed = await get(headers, `/price-changes?variantId=${bread.variantId}&status=failed`);
    expect(failed.body.data).toEqual([
      expect.objectContaining({
        id: failing,
        failureReason: expect.stringContaining("Mushak-4.3 declared price"),
      }),
    ]);
  });

  it("refuses submission for an entity without VAT registration, and stays in branch scope", async () => {
    const { owner, branch } = await scene();
    const branchId = await bakery(owner.headers, false);
    const headers = { ...owner.headers, "x-branch-id": branchId };
    const cake = await insertTestVariant(db, { name: "Cake" });
    const egg = await insertTestVariant(db, { name: "Egg" });
    const id = newId();
    await post(headers, "/vat-coefficients", {
      id,
      branchId,
      outputVariantId: cake.variantId,
      outputQtyMilli: 10_000,
      effectiveFrom: "2026-11-01",
      inputs: [{ variantId: egg.variantId, qtyMilli: 20_000, unitCostPaisa: 1_200 }],
    }).expect(201);
    const refused = await post(headers, `/vat-coefficients/${id}/submit`, {
      submittedOn: "2026-11-02",
      reference: "X",
    });
    expect(refused.body.error.details.rule).toBe("VAT_COEFFICIENT_STATE");

    const elsewhere = await staff(branch.id, ["vat.view", "vat.adjust"]);
    expect((await get(elsewhere.headers, `/vat-coefficients/${id}`)).status).toBe(404);
    expect((await get(elsewhere.headers, "/vat-coefficients")).body.data).toEqual([]);
    const viewer = await staff(branchId, ["vat.view"]);
    expect((await get(viewer.headers, `/vat-coefficients/${id}`)).status).toBe(200);
    expect(
      (await post(viewer.headers, `/vat-coefficients/${id}/cancel`, { reason: "x" })).status,
    ).toBe(403);
  });
});

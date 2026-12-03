import { addBusinessDays, businessDateOf } from "@supershop/shared";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { createApp } from "../../app";
import { db } from "../../db/client";
import { newId } from "../../lib/ids";
import { systemContext } from "../../lib/request-context";
import { buildBusiness, buildProduct } from "../../test/builders";
import {
  actor,
  branchScene,
  costOf,
  expectLevelsMatchMovements,
  movementsOf,
  onHand,
  openStock,
  type Headers,
} from "../inventory/doc-test-helpers";
import { resolveLocation } from "../inventory/locations.service";
import * as ledger from "../inventory/stock-ledger.service";

const app = createApp();
const post = (headers: Headers, path: string, body: object = {}) =>
  request(app).post(`/api/v1${path}`).set(headers).send(body);
const put = (headers: Headers, path: string, body: object) =>
  request(app).put(`/api/v1${path}`).set(headers).send(body);
const get = (headers: Headers, path: string) => request(app).get(`/api/v1${path}`).set(headers);

async function kitchen() {
  await buildBusiness(db, { name: "Test Shop", address: "Main Road, Madhupur" });
  const scene = await branchScene();
  const tag = newId().slice(-6);
  const flour = await buildProduct(db, {
    name: `Flour ${tag}`,
    saleType: "weight",
    variant: { pricePaisa: 7_000 },
  });
  const sugar = await buildProduct(db, {
    name: `Sugar ${tag}`,
    saleType: "weight",
    variant: { pricePaisa: 16_000 },
  });
  const bun = await buildProduct(db, {
    name: `Milk bun ${tag}`,
    shelfLifeDays: 3,
    trackExpiry: true,
    bfsaNo: `BFSA-${tag}`,
    variant: { pricePaisa: 2_500, mrpPaisa: 3_000 },
  });
  await openStock(app, scene.owner.headers, [
    { variantId: flour.variant.id, qtyMilli: 10_000, unitCostPaisa: 6_000 },
    { variantId: sugar.variant.id, qtyMilli: 2_000, unitCostPaisa: 15_000 },
  ]);
  return { ...scene, flour, sugar, bun, tag };
}

describe("in-house production (PRD-01, PRD-02)", () => {
  it("keeps versioned recipes, costs them and drafts a Mushak-4.3 declaration", async () => {
    const k = await kitchen();
    const owner = k.owner.headers;
    const recipeId = newId();
    const body = {
      id: recipeId,
      code: `BUN-${k.tag}`,
      name: "Milk bun",
      outputVariantId: k.bun.variant.id,
      batchOutputQtyMilli: 24_000,
      items: [
        { variantId: k.flour.variant.id, qtyMilli: 2_000, wastageBp: 500 },
        { variantId: k.sugar.variant.id, qtyMilli: 300 },
      ],
    };
    // The store keeper runs production but does not write recipes.
    expect((await post(k.keeper.headers, "/recipes", body)).status).toBe(403);
    const created = await post(owner, "/recipes", body);
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body.data).toMatchObject({ status: "draft", version: 1 });
    expect((await post(owner, "/recipes", { ...body, id: newId() })).status).toBe(400);

    // A draft is edited; an active recipe is not.
    const edited = await put(owner, `/recipes/${recipeId}`, {
      name: "Milk bun (soft)",
      batchOutputQtyMilli: 24_000,
      shelfLifeDays: 2,
      items: body.items,
    });
    expect(edited.status, JSON.stringify(edited.body)).toBe(200);
    expect(edited.body.data.shelfLifeDays).toBe(2);
    await post(owner, `/recipes/${recipeId}/activate`).expect(200);
    const locked = await put(owner, `/recipes/${recipeId}`, {
      name: "x",
      batchOutputQtyMilli: 24_000,
      items: body.items,
    });
    expect(locked.body.error.details.rule).toBe("RECIPE_STATE");

    // Standard cost at the branch: 2.1 kg × ৳60 + 0.3 kg × ৳150 = ৳171 a batch, ৳7.13 a bun.
    const costing = await get(owner, `/recipes/${recipeId}/costing?branchId=${k.branch.id}`);
    expect(costing.status, JSON.stringify(costing.body)).toBe(200);
    expect(costing.body.data).toMatchObject({
      batchCostPaisa: 17_100,
      unitCostPaisa: 713,
      missingCosts: 0,
      sellingPricePaisa: 2_500,
      marginBp: 7148,
    });
    expect(
      (await get(k.keeper.headers, `/recipes/${recipeId}/costing?branchId=${k.branch.id}`)).status,
    ).toBe(403);

    // A new version replaces the old one when activated.
    const v2Id = newId();
    const v2 = await post(owner, `/recipes/${recipeId}/revise`, { id: v2Id });
    expect(v2.status).toBe(201);
    expect(v2.body.data).toMatchObject({ version: 2, status: "draft", revisesRecipeId: recipeId });
    expect(
      (await post(owner, `/recipes/${recipeId}/revise`, { id: newId() })).body.error.details.rule,
    ).toBe("RECIPE_STATE");
    await post(owner, `/recipes/${v2Id}/activate`).expect(200);
    const old = await get(owner, `/recipes/${recipeId}`);
    expect(old.body.data).toMatchObject({
      status: "retired",
      retireReason: "Replaced by version 2",
    });

    // Mushak-4.3 drafted from the recipe's batch.
    const declaration = await post(owner, `/recipes/${v2Id}/vat-coefficient`, {
      id: newId(),
      branchId: k.branch.id,
      effectiveFrom: businessDateOf(new Date()),
    });
    expect(declaration.status, JSON.stringify(declaration.body)).toBe(201);
    expect(declaration.body.data).toMatchObject({ status: "draft", outputQtyMilli: 24_000 });
    expect(declaration.body.data.inputs).toHaveLength(2);
  });

  it("consumes ingredients, makes goods at full cost, and prints labels", async () => {
    const k = await kitchen();
    const owner = k.owner.headers;
    const recipeId = newId();
    await post(owner, "/recipes", {
      id: recipeId,
      code: `BUN-${k.tag}`,
      name: "Milk bun",
      outputVariantId: k.bun.variant.id,
      batchOutputQtyMilli: 24_000,
      items: [
        { variantId: k.flour.variant.id, qtyMilli: 2_000, wastageBp: 500 },
        { variantId: k.sugar.variant.id, qtyMilli: 300 },
      ],
    }).expect(201);
    const today = businessDateOf(new Date());
    const draftOrder = await post(k.keeper.headers, "/production/orders", {
      id: newId(),
      branchId: k.branch.id,
      recipeId,
      plannedQtyMilli: 36_000,
      plannedDate: today,
    });
    expect(draftOrder.body.error.details.rule).toBe("RECIPE_STATE");
    await post(owner, `/recipes/${recipeId}/activate`).expect(200);

    const orderId = newId();
    const planned = await post(k.keeper.headers, "/production/orders", {
      id: orderId,
      branchId: k.branch.id,
      recipeId,
      plannedQtyMilli: 36_000,
      plannedDate: today,
    });
    expect(planned.status, JSON.stringify(planned.body)).toBe(201);
    expect(planned.body.data.number).toMatch(/^PRD-/);
    expect(
      planned.body.data.lines.map((line: { plannedQtyMilli: number }) => line.plannedQtyMilli),
    ).toEqual([3_150, 450]);
    // Half a bun is refused.
    const half = await post(k.keeper.headers, "/production/orders", {
      id: newId(),
      branchId: k.branch.id,
      recipeId,
      plannedQtyMilli: 1_500,
      plannedDate: today,
    });
    expect(half.status).toBe(400);

    // The sheet lists it with what it needs against stock.
    const sheet = await get(
      k.keeper.headers,
      `/production/sheet?branchId=${k.branch.id}&date=${today}`,
    );
    expect(sheet.status, JSON.stringify(sheet.body)).toBe(200);
    expect(sheet.body.data.ingredients).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ requiredMilli: 3_150, onHandMilli: 10_000, shortMilli: 0 }),
      ]),
    );

    await post(k.keeper.headers, `/production/orders/${orderId}/start`).expect(200);
    // 34 good buns and 2 burnt (36 made); a little more flour than standard; sugar as standard.
    const done = await post(k.keeper.headers, `/production/orders/${orderId}/complete`, {
      outputQtyMilli: 34_000,
      rejectedQtyMilli: 2_000,
      consumptions: [{ variantId: k.flour.variant.id, qtyMilli: 3_200 }],
    });
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    const order = done.body.data;
    expect(order.status).toBe("completed");
    expect(order.lines).toMatchObject([
      { actualQtyMilli: 3_200, standardQtyMilli: 3_150, varianceMilli: 50 },
      { actualQtyMilli: 450, standardQtyMilli: 450, varianceMilli: 0 },
    ]);
    // 3.2 × ৳60 + 0.45 × ৳150 = ৳259.50 over 34 buns = ৳7.63.
    // The store keeper does not see costs; the owner does.
    expect(order.output.valuePaisa).toBeUndefined();
    const costed = (await get(owner, `/production/orders/${orderId}`)).body.data;
    expect(costed.output).toMatchObject({ valuePaisa: 25_950, unitCostPaisa: 763 });
    expect(order.output).toMatchObject({
      qtyMilli: 34_000,
      rejectedMilli: 2_000,
      yieldBp: 9444,
      businessDate: today,
      batch: { expiryDate: addBusinessDays(today, 3) },
    });
    expect(await onHand(k.flour.variant.id, k.branch.id)).toBe(6_800);
    expect(await onHand(k.sugar.variant.id, k.branch.id)).toBe(1_550);
    expect(await onHand(k.bun.variant.id, k.branch.id)).toBe(34_000);
    expect((await costOf(k.bun.variant.id, k.branch.id)).avgCostPaisa).toBe(763);
    const moves = await movementsOf("production_order", orderId);
    expect(moves.map((move) => move.type).sort()).toEqual([
      "production_in",
      "production_out",
      "production_out",
    ]);
    await expectLevelsMatchMovements(k.flour.variant.id, k.sugar.variant.id, k.bun.variant.id);
    expect(
      (
        await post(k.keeper.headers, `/production/orders/${orderId}/complete`, {
          outputQtyMilli: 1_000,
        })
      ).body.error.details.rule,
    ).toBe("PRODUCTION_STATE");
    // A cashier has no production access.
    const seller = await actor({ roles: ["cashier"], branchIds: [k.branch.id] }, k.branch.id);
    expect((await get(seller.headers, `/production/orders/${orderId}`)).status).toBe(403);

    // Labels: one per bun, pack date = production date, ingredients largest first.
    const labels = await get(k.keeper.headers, `/production/orders/${orderId}/labels`);
    expect(labels.status, JSON.stringify(labels.body)).toBe(200);
    expect(labels.body.data[0]).toMatchObject({
      copies: 34,
      packDate: today,
      expiryDate: addBusinessDays(today, 3),
      mrpPaisa: 3_000,
      registrationNo: `BFSA-${k.tag}`,
      ingredients: [`Flour ${k.tag}`, `Sugar ${k.tag}`],
    });

    // Variance over the day.
    const variance = await get(
      owner,
      `/production/variance?branchId=${k.branch.id}&from=${today}&to=${today}`,
    );
    expect(variance.status, JSON.stringify(variance.body)).toBe(200);
    expect(variance.body.data.recipes[0]).toMatchObject({
      orders: 1,
      outputMilli: 34_000,
      rejectedMilli: 2_000,
      yieldBp: 9444,
    });
    expect(variance.body.data.recipes[0].ingredients[0]).toMatchObject({
      standardMilli: 3_150,
      actualMilli: 3_200,
      varianceMilli: 50,
      varianceBp: 159,
      declaredMilli: null,
    });
  });

  it("plans from the same-weekday forecast and creates the day's orders", async () => {
    const k = await kitchen();
    const owner = k.owner.headers;
    const recipeId = newId();
    await post(owner, "/recipes", {
      id: recipeId,
      code: `BUN-${k.tag}`,
      name: "Milk bun",
      outputVariantId: k.bun.variant.id,
      batchOutputQtyMilli: 24_000,
      items: [{ variantId: k.flour.variant.id, qtyMilli: 2_000 }],
    }).expect(201);
    await post(owner, `/recipes/${recipeId}/activate`).expect(200);
    // 40 buns in stock, 20 sold today.
    await openStock(app, owner, [
      {
        variantId: k.bun.variant.id,
        qtyMilli: 40_000,
        unitCostPaisa: 700,
        expiryDate: addBusinessDays(businessDateOf(new Date()), 2),
      },
    ]);
    const today = businessDateOf(new Date());
    await db.transaction(async (tx) => {
      const location = await resolveLocation(tx, k.branch.id, null);
      await ledger.issue(tx, systemContext("test:sale"), {
        branchId: k.branch.id,
        locationId: location.id,
        variantId: k.bun.variant.id,
        type: "sale",
        qtyMilli: 20_000,
        ref: { refType: "sale", refId: newId(), businessDate: today, note: null },
      });
    });
    const target = addBusinessDays(today, 7);
    const suggestions = await get(
      k.keeper.headers,
      `/production/suggestions?branchId=${k.branch.id}&date=${target}`,
    );
    expect(suggestions.status, JSON.stringify(suggestions.body)).toBe(200);
    const bun = suggestions.body.data.find(
      (row: { recipe: { id: string } }) => row.recipe.id === recipeId,
    );
    // (20 + 0 + 0 + 0) ÷ 4 = 5 buns forecast, 10 % safety, 20 on hand: nothing to make.
    expect(bun).toMatchObject({ forecastMilli: 5_000, onHandMilli: 20_000, suggestedMilli: 0 });
    expect(bun.samples[0]).toEqual({ date: today, soldMilli: 20_000 });

    const lineId = newId();
    const plan = await post(k.keeper.headers, "/production/plans", {
      branchId: k.branch.id,
      date: target,
      lines: [{ id: lineId, recipeId, qtyMilli: 48_000 }],
    });
    expect(plan.status, JSON.stringify(plan.body)).toBe(201);
    expect(plan.body.data[0]).toMatchObject({ status: "planned", plannedDate: target });
    // Re-sent, nothing is duplicated; the planned output now counts.
    await post(k.keeper.headers, "/production/plans", {
      branchId: k.branch.id,
      date: target,
      lines: [{ id: lineId, recipeId, qtyMilli: 48_000 }],
    }).expect(201);
    const again = await get(
      k.keeper.headers,
      `/production/suggestions?branchId=${k.branch.id}&date=${target}`,
    );
    expect(
      again.body.data.find((row: { recipe: { id: string } }) => row.recipe.id === recipeId)
        .plannedMilli,
    ).toBe(48_000);
    const sheet = await get(
      k.keeper.headers,
      `/production/sheet?branchId=${k.branch.id}&date=${target}`,
    );
    expect(sheet.body.data.orders).toHaveLength(1);
    expect(sheet.body.data.ingredients[0]).toMatchObject({ requiredMilli: 4_000 });

    // Cancelled with a reason; then it no longer counts.
    const cancelled = await post(k.keeper.headers, `/production/orders/${lineId}/cancel`, {
      reason: "Oven repair",
    });
    expect(cancelled.body.data).toMatchObject({ status: "cancelled", cancelReason: "Oven repair" });
    const list = await get(
      k.keeper.headers,
      `/production/orders?branchId=${k.branch.id}&status=open`,
    );
    expect(list.body.data.map((row: { id: string }) => row.id)).not.toContain(lineId);
  });
});

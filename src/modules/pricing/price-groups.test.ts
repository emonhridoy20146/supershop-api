import { eq } from "drizzle-orm";
import request from "supertest";
import { beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../../app";
import { db } from "../../db/client";
import { priceChanges, priceGroupPrices } from "../../db/schema";
import { newId } from "../../lib/ids";
import { systemContext } from "../../lib/request-context";
import {
  buildSetting,
  buildBranch,
  buildProduct,
  buildRole,
  buildSession,
  buildUser,
} from "../../test/builders";
import { cookieHeaders } from "../../test/http";
import { applyDue } from "./price-changes.service";

const app = createApp();

type Headers = Record<string, string>;

async function owner(branchId?: string): Promise<Headers> {
  const { user } = await buildUser(db, { roles: ["owner"] });
  const { token } = await buildSession(db, user.id);
  return cookieHeaders(token, branchId);
}

async function region(headers: Headers, code: string, parentId: string | null = null) {
  const response = await request(app)
    .post("/api/v1/regions")
    .set(headers)
    .send({ id: newId(), code, name: `Region ${code}`, parentId });
  expect(response.status).toBe(201);
  return response.body.data.id as string;
}

function priceChange(headers: Headers, body: object) {
  return request(app)
    .post("/api/v1/price-changes")
    .set(headers)
    .send({ id: newId(), ...body });
}

function variantIn(headers: Headers, variantId: string, branchId: string) {
  return request(app)
    .get(`/api/v1/variants/${variantId}`)
    .set({ ...headers, "X-Branch-Id": branchId });
}

/** Two regions (Dhaka with a sub-region, and Rangpur), a branch in each, one SKU at ৳100.00. */
async function zones() {
  const headers = await owner();
  const dhaka = await region(headers, `D${Date.now() % 10_000}`);
  const gulshan = await region(headers, `G${Date.now() % 10_000}`, dhaka);
  const rangpur = await region(headers, `R${Date.now() % 10_000}`);
  const city = await buildBranch(db, { regionId: gulshan });
  const town = await buildBranch(db, { regionId: rangpur });
  const { variant } = await buildProduct(db, {
    variant: { pricePaisa: 10_000, mrpPaisa: 12_000 },
  });
  const group = { id: newId(), code: `Z${Date.now() % 10_000}`, name: `Dhaka zone ${newId()}` };
  return { headers, dhaka, gulshan, rangpur, city, town, variant, group };
}

describe("price groups (PRC-12)", () => {
  // These cases cover the one-person flow; the maker-checker default (AUTH-16) has its own file.
  beforeAll(async () => {
    await buildSetting(db, "sales.priceChangeApproval", false);
  });

  it("prices the branches of a group's regions: override, then group, then base", async () => {
    const { headers, dhaka, city, town, variant, group } = await zones();
    const created = await request(app).post("/api/v1/price-groups").set(headers).send(group);
    expect(created.status).toBe(201);
    const regions = await request(app)
      .put(`/api/v1/price-groups/${group.id}/regions`)
      .set(headers)
      .send({ regionIds: [dhaka] });
    expect(regions.status).toBe(200);
    // The branch sits in a sub-region of Dhaka: it belongs to the group.
    expect(regions.body.data).toMatchObject({ branchCount: 1, regions: [{ id: dhaka }] });

    const changed = await priceChange(headers, {
      variantId: variant.id,
      priceGroupId: group.id,
      newPricePaisa: 11_000,
    });
    expect(changed.status).toBe(201);
    expect(changed.body.data).toMatchObject({
      priceGroup: { id: group.id, code: group.code },
      branch: null,
      oldPricePaisa: null,
      newPricePaisa: 11_000,
      status: "applied",
    });
    const inCity = await variantIn(headers, variant.id, city.id);
    expect(inCity.body.data.branch).toMatchObject({
      overridePricePaisa: null,
      groupPricePaisa: 11_000,
      effectivePricePaisa: 11_000,
    });
    const inTown = await variantIn(headers, variant.id, town.id);
    expect(inTown.body.data.branch).toMatchObject({
      groupPricePaisa: null,
      effectivePricePaisa: 10_000,
    });
    // The POS search prices the same way.
    const found = await request(app)
      .get(`/api/v1/catalog/search?q=${variant.sku}`)
      .set({ ...headers, "X-Branch-Id": city.id });
    expect(found.body.data[0].pricePaisa).toBe(11_000);

    // A branch override still wins.
    await priceChange(headers, { variantId: variant.id, branchId: city.id, newPricePaisa: 10_500 });
    expect((await variantIn(headers, variant.id, city.id)).body.data.branch).toMatchObject({
      overridePricePaisa: 10_500,
      groupPricePaisa: 11_000,
      effectivePricePaisa: 10_500,
    });
    await priceChange(headers, { variantId: variant.id, branchId: city.id, newPricePaisa: null });

    // Group prices are listed, and the history shows them by group.
    const listed = await request(app).get(`/api/v1/price-groups/${group.id}/prices`).set(headers);
    expect(listed.body.data).toMatchObject([
      { variant: { id: variant.id }, pricePaisa: 11_000, basePricePaisa: 10_000 },
    ]);
    const history = await request(app)
      .get(`/api/v1/price-changes?priceGroupId=${group.id}`)
      .set(headers);
    expect(history.body.meta.total).toBe(1);

    // Removing the group price, or deactivating the group, falls back to the base price.
    const removed = await priceChange(headers, {
      variantId: variant.id,
      priceGroupId: group.id,
      newPricePaisa: null,
    });
    expect(removed.body.data).toMatchObject({ oldPricePaisa: 11_000, newPricePaisa: null });
    expect((await variantIn(headers, variant.id, city.id)).body.data.branch).toMatchObject({
      groupPricePaisa: null,
      effectivePricePaisa: 10_000,
    });
    const [row] = await db
      .select()
      .from(priceGroupPrices)
      .where(eq(priceGroupPrices.variantId, variant.id));
    // The row stays with no price, so terminals see the removal.
    expect(row?.pricePaisa).toBeNull();
    await priceChange(headers, {
      variantId: variant.id,
      priceGroupId: group.id,
      newPricePaisa: 9000,
    });
    await request(app).post(`/api/v1/price-groups/${group.id}/deactivate`).set(headers).send({});
    expect((await variantIn(headers, variant.id, city.id)).body.data.branch).toMatchObject({
      groupPricePaisa: null,
      effectivePricePaisa: 10_000,
    });
    const inactive = await priceChange(headers, {
      variantId: variant.id,
      priceGroupId: group.id,
      newPricePaisa: 9500,
    });
    expect(inactive.status).toBe(422);
    expect(inactive.body.error.details.rule).toBe("PRICE_GROUP_INACTIVE");
  });

  it("keeps a region in one group, guards the MRP and applies scheduled group prices", async () => {
    const { headers, rangpur, town, variant, group } = await zones();
    await request(app).post("/api/v1/price-groups").set(headers).send(group);
    await request(app)
      .put(`/api/v1/price-groups/${group.id}/regions`)
      .set(headers)
      .send({ regionIds: [rangpur] });
    const other = { id: newId(), code: `Y${Date.now() % 10_000}`, name: `North ${newId()}` };
    await request(app).post("/api/v1/price-groups").set(headers).send(other);
    const taken = await request(app)
      .put(`/api/v1/price-groups/${other.id}/regions`)
      .set(headers)
      .send({ regionIds: [rangpur] });
    expect(taken.status).toBe(422);
    expect(taken.body.error.details).toMatchObject({
      rule: "PRICE_GROUP_REGION_TAKEN",
      regionId: rangpur,
      priceGroupId: group.id,
    });

    const aboveMrp = await priceChange(headers, {
      variantId: variant.id,
      priceGroupId: group.id,
      newPricePaisa: 12_500,
    });
    expect(aboveMrp.body.error.details.rule).toBe("PRICE_ABOVE_MRP");
    await priceChange(headers, {
      variantId: variant.id,
      priceGroupId: group.id,
      newPricePaisa: 11_500,
    });
    const lowerMrp = await request(app)
      .patch(`/api/v1/variants/${variant.id}`)
      .set(headers)
      .send({ mrpPaisa: 11_000 });
    expect(lowerMrp.status).toBe(422);
    expect(lowerMrp.body.error.details).toMatchObject({
      rule: "PRICE_ABOVE_MRP",
      priceGroupId: group.id,
    });

    // A scheduled group price is applied by the price job when due.
    const later = new Date(Date.now() + 60 * 60 * 1000);
    const scheduled = await priceChange(headers, {
      variantId: variant.id,
      priceGroupId: group.id,
      newPricePaisa: 9900,
      effectiveAt: later.toISOString(),
    });
    expect(scheduled.body.data.status).toBe("scheduled");
    expect(await applyDue(systemContext("test"), new Date(later.getTime() + 1000))).toMatchObject({
      applied: 1,
    });
    const [applied] = await db
      .select()
      .from(priceChanges)
      .where(eq(priceChanges.id, scheduled.body.data.id));
    expect(applied).toMatchObject({ status: "applied", oldPricePaisa: 11_500 });
    expect(
      (await variantIn(headers, variant.id, town.id)).body.data.branch.effectivePricePaisa,
    ).toBe(9900);
  });

  it("is company-wide: branch-scoped price managers neither manage groups nor set their prices", async () => {
    const { headers, city, variant, group } = await zones();
    await request(app).post("/api/v1/price-groups").set(headers).send(group);
    const role = await buildRole(db, { permissions: ["product.view", "product.price.update"] });
    const { user } = await buildUser(db, { roles: [role], branchIds: [city.id] });
    const { token } = await buildSession(db, user.id);
    const manager = cookieHeaders(token, city.id);
    const create = await request(app)
      .post("/api/v1/price-groups")
      .set(manager)
      .send({ id: newId(), code: "MGR", name: "Mine" });
    expect(create.status).toBe(403);
    const change = await priceChange(manager, {
      variantId: variant.id,
      priceGroupId: group.id,
      newPricePaisa: 9000,
    });
    expect(change.status).toBe(403);
    // Reading groups needs only product.view.
    expect((await request(app).get("/api/v1/price-groups").set(manager)).status).toBe(200);
    const both = await priceChange(headers, {
      variantId: variant.id,
      branchId: city.id,
      priceGroupId: group.id,
      newPricePaisa: 9000,
    });
    expect(both.status).toBe(400);
    expect(both.body.error.details[0].path).toBe("priceGroupId");
  });
});

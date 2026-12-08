import { and, eq, isNotNull } from "drizzle-orm";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { db } from "../../db/client";
import { notifications, variants, weighingScales } from "../../db/schema";
import { newId } from "../../lib/ids";
import { buildCategory, buildProduct } from "../../test/builders";
import { app, crmScene } from "../crm/test-support";
import type { Headers } from "../purchasing/test-support";
import { checkAll } from "./label-scales.service";

const send = (method: "post" | "put" | "patch", headers: Headers, path: string, body: object) =>
  request(app)[method](`/api/v1${path}`).set(headers).send(body);
const get = (headers: Headers, path: string) => request(app).get(`/api/v1${path}`).set(headers);
const bearer = (key: string) => ({ authorization: `Bearer ${key}` });

/** Two five-digit scale codes nobody uses yet (the test database is shared between runs). */
async function freeScaleCodes(): Promise<[string, string]> {
  const used = new Set(
    (
      await db
        .select({ code: variants.scaleCode })
        .from(variants)
        .where(isNotNull(variants.scaleCode))
    ).map((row) => row.code),
  );
  const start = 10_000 + Math.floor(Math.random() * 80_000);
  const free = Array.from({ length: 10_000 }, (_, step) => String(start + step)).filter(
    (code) => !used.has(code),
  );
  const [first, second] = free;
  if (!first || !second) throw new Error("no free scale codes");
  return [first, second];
}

async function world() {
  const scene = await crmScene();
  const tag = newId().slice(-6);
  const fish = await buildCategory(db, { name: `Fish ${tag}` });
  const dairy = await buildCategory(db, { name: `Dairy ${tag}` });
  const [riceCode, cheeseCode] = await freeScaleCodes();
  const rui = await buildProduct(db, {
    name: `Rui fish, river, cleaned and cut for curry ${tag}`,
    categoryId: fish.id,
    saleType: "weight",
    shelfLifeDays: 2,
    variant: { pricePaisa: 45_000, scaleCode: riceCode },
  });
  const cheese = await buildProduct(db, {
    name: `Cheese wedge ${tag}`,
    categoryId: dairy.id,
    variant: { pricePaisa: 25_000, scaleCode: cheeseCode },
  });
  const soap = await buildProduct(db, {
    name: `Soap ${tag}`,
    categoryId: dairy.id,
    variant: { pricePaisa: 1_500 },
  });
  return { ...scene, tag, fish, dairy, rui, cheese, soap, riceCode, cheeseCode };
}

async function weighingScale(branchId: string, expiresOn: string): Promise<string> {
  const id = newId();
  await db.insert(weighingScales).values({
    id,
    branchId,
    serialNo: `WS-${id.slice(-10)}`,
    verificationNo: `BSTI-${id.slice(-6)}`,
    verifiedOn: "2026-01-10",
    expiresOn,
  });
  return id;
}

interface Plu {
  readonly plu: number;
  readonly variantId: string;
  readonly labelName: string;
  readonly pricing: string;
  readonly unitPricePaisa: number;
  readonly tareMilli: number;
  readonly useByDays: number | null;
  readonly labelText: string | null;
}

describe("label-printing scales (INT-12)", () => {
  it("feeds the platform's PLUs to a verified scale and tracks what it holds", async () => {
    const w = await world();
    const scaleId = newId();
    const made = await send("post", w.owner.headers, "/label-scales", {
      id: scaleId,
      branchId: w.branch.id,
      code: "fish-1",
      name: "Fish counter",
      vendor: "digi",
      model: "SM-120",
      host: "192.168.1.40",
      port: 5001,
    });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    expect(made.body.data).toMatchObject({
      code: "FISH-1",
      state: "blocked",
      blocks: ["unverified"],
      verification: null,
    });
    const again = await send("post", w.owner.headers, "/label-scales", {
      id: scaleId,
      branchId: w.branch.id,
      code: "FISH-1",
      name: "Fish counter",
      vendor: "digi",
    });
    expect(again.status).toBe(200);
    const twin = await send("post", w.owner.headers, "/label-scales", {
      id: newId(),
      branchId: w.branch.id,
      code: "FISH-1",
      name: "Second",
      vendor: "cas",
    });
    expect(twin.status).toBe(409);

    // Not legally verified: no PLUs.
    const refused = await get(w.owner.headers, `/label-scales/${scaleId}/plus`);
    expect(refused.status).toBe(422);
    expect(refused.body.error.details).toMatchObject({
      rule: "LABEL_SCALE_BLOCKED",
      blocks: ["unverified"],
    });
    const expired = await weighingScale(w.branch.id, "2026-01-31");
    const linkedOld = await send("patch", w.owner.headers, `/label-scales/${scaleId}`, {
      weighingScaleId: expired,
    });
    expect(linkedOld.status, JSON.stringify(linkedOld.body)).toBe(200);
    expect(linkedOld.body.data.blocks).toEqual(["verification_expired"]);
    const valid = await weighingScale(w.branch.id, "2030-01-31");
    const linked = await send("patch", w.owner.headers, `/label-scales/${scaleId}`, {
      weighingScaleId: valid,
      ifUnmodifiedSince: linkedOld.body.data.updatedAt,
    });
    expect(linked.status, JSON.stringify(linked.body)).toBe(200);
    expect(linked.body.data).toMatchObject({ state: "never_loaded", blocks: [] });
    expect(linked.body.data.verification.expired).toBe(false);

    // The whole list: SKUs with a scale code only, at the till's regular price.
    const feed = await get(w.owner.headers, `/label-scales/${scaleId}/plus`);
    expect(feed.status, JSON.stringify(feed.body)).toBe(200);
    const plus = feed.body.data.plus as Plu[];
    const rui = plus.find((plu) => plu.variantId === w.rui.variant.id);
    const cheese = plus.find((plu) => plu.variantId === w.cheese.variant.id);
    expect(plus.some((plu) => plu.variantId === w.soap.variant.id)).toBe(false);
    expect(rui).toMatchObject({
      plu: Number(w.riceCode),
      pricing: "weight",
      unitPricePaisa: 45_000,
      tareMilli: 0,
      useByDays: 2,
    });
    expect(rui?.labelName.length).toBeLessThanOrEqual(40);
    expect(cheese).toMatchObject({ pricing: "piece", unitPricePaisa: 25_000 });
    expect(feed.body.data).toMatchObject({
      unchanged: false,
      barcodeFormat: { prefix: "2", valueKind: "weight" },
    });
    const checksum = feed.body.data.checksum as string;
    const quiet = await get(w.owner.headers, `/label-scales/${scaleId}/plus?known=${checksum}`);
    expect(quiet.body.data).toMatchObject({ unchanged: true, plus: [], checksum });

    // A bridge with an API key loads it and reports back.
    const issued = await send("post", w.owner.headers, "/api-keys", {
      id: newId(),
      name: `Scale bridge ${w.tag}`,
      scopes: ["label_scale.sync"],
      expiresInDays: 30,
    });
    expect(issued.status, JSON.stringify(issued.body)).toBe(201);
    const key = bearer(issued.body.data.key as string);
    const pulled = await request(app).get(`/api/v1/label-scales/${scaleId}/plus`).set(key);
    expect(pulled.status, JSON.stringify(pulled.body)).toBe(200);
    expect(pulled.body.data.checksum).toBe(checksum);
    const count = pulled.body.data.pluCount as number;
    const wrongCount = await request(app)
      .post(`/api/v1/label-scales/${scaleId}/loads`)
      .set(key)
      .send({ id: newId(), checksum, status: "loaded", pluCount: count + 1 });
    expect(wrongCount.status).toBe(409);
    const loadId = newId();
    const load = { id: loadId, checksum, status: "loaded", pluCount: count, bridge: "bridge 1.0" };
    const loaded = await request(app)
      .post(`/api/v1/label-scales/${scaleId}/loads`)
      .set(key)
      .send(load);
    expect(loaded.status, JSON.stringify(loaded.body)).toBe(200);
    expect(loaded.body.data).toMatchObject({ state: "current", lastGoodLoad: { checksum } });
    const repeat = await request(app)
      .post(`/api/v1/label-scales/${scaleId}/loads`)
      .set(key)
      .send(load);
    expect(repeat.status).toBe(200);
    const clash = await request(app)
      .post(`/api/v1/label-scales/${scaleId}/loads`)
      .set(key)
      .send({ ...load, status: "failed", error: "Timeout" });
    expect(clash.status).toBe(409);
    // A key with only this scope cannot change scales.
    const keyPatch = await request(app)
      .patch(`/api/v1/label-scales/${scaleId}`)
      .set(key)
      .send({ name: "x" });
    expect(keyPatch.status).toBe(403);

    // PLU details from the platform change the list: the scale is out of date.
    const details = await send(
      "put",
      w.owner.headers,
      `/label-scales/plu-details/${w.rui.variant.id}`,
      { labelName: "Rui fish (cut)", tareMilli: 20, useByDays: null, labelText: "Keep 0-4 °C" },
    );
    expect(details.status, JSON.stringify(details.body)).toBe(200);
    expect(details.body.data).toMatchObject({ scaleCode: w.riceCode, tareMilli: 20 });
    const changed = await get(w.owner.headers, `/label-scales/${scaleId}`);
    expect(changed.body.data.state).toBe("out_of_date");
    const fresh = await get(w.owner.headers, `/label-scales/${scaleId}/plus`);
    const ruiNow = (fresh.body.data.plus as Plu[]).find(
      (plu) => plu.variantId === w.rui.variant.id,
    );
    expect(ruiNow).toMatchObject({
      labelName: "Rui fish (cut)",
      tareMilli: 20,
      useByDays: 2,
      labelText: "Keep 0-4 °C",
    });
    expect(fresh.body.data.checksum).not.toBe(checksum);

    // Managers hear once per list when it is not loaded in time.
    const later = new Date(Date.now() + 31 * 60_000);
    expect((await checkAll(later)).alerted).toBeGreaterThanOrEqual(1);
    const alerts = await db
      .select()
      .from(notifications)
      .where(
        and(
          eq(notifications.type, "label_scale.out_of_date"),
          eq(notifications.branchId, w.branch.id),
        ),
      );
    expect(alerts).toHaveLength(1);
    await checkAll(later);
    const still = await db
      .select()
      .from(notifications)
      .where(
        and(
          eq(notifications.type, "label_scale.out_of_date"),
          eq(notifications.branchId, w.branch.id),
        ),
      );
    expect(still).toHaveLength(1);

    // A failed load is recorded and told.
    const failed = await request(app).post(`/api/v1/label-scales/${scaleId}/loads`).set(key).send({
      id: newId(),
      checksum: fresh.body.data.checksum,
      status: "failed",
      pluCount: count,
      error: "Scale did not answer on port 5001",
    });
    expect(failed.status, JSON.stringify(failed.body)).toBe(200);
    expect(failed.body.data.state).toBe("failed");
    const history = await get(w.owner.headers, `/label-scales/${scaleId}/loads`);
    expect(history.body.meta.total).toBe(2);
    expect(history.body.data[0]).toMatchObject({ status: "failed", wasCurrent: true });
    expect(history.body.data[1]).toMatchObject({ status: "loaded", bridge: "bridge 1.0" });

    // Categories narrow the list; a list larger than the scale holds is refused.
    const dairyOnly = await send("patch", w.owner.headers, `/label-scales/${scaleId}`, {
      categoryIds: [w.dairy.id],
    });
    expect(dairyOnly.status, JSON.stringify(dairyOnly.body)).toBe(200);
    const dairyFeed = await get(w.owner.headers, `/label-scales/${scaleId}/plus`);
    expect((dairyFeed.body.data.plus as Plu[]).map((plu) => plu.variantId)).toEqual([
      w.cheese.variant.id,
    ]);
    const tiny = await send("patch", w.owner.headers, `/label-scales/${scaleId}`, {
      categoryIds: [],
      pluCapacity: 1,
    });
    expect(tiny.body.data.blocks).toEqual(["over_capacity"]);
    expect((await get(w.owner.headers, `/label-scales/${scaleId}/plus`)).status).toBe(422);
    await send("patch", w.owner.headers, `/label-scales/${scaleId}`, {
      categoryIds: [w.fish.id],
    }).expect(200);

    // A file for vendor tools that import CSV.
    const csv = await get(w.owner.headers, `/label-scales/${scaleId}/plus?format=csv`);
    expect(csv.status).toBe(200);
    expect(csv.headers["content-type"]).toContain("text/csv");
    expect(csv.headers["x-scale-checksum"]).toHaveLength(64);
    expect(csv.text).toContain(`${Number(w.riceCode)},${w.riceCode}`);
    expect(csv.text).toContain("450.00,45000");

    const listed = await get(w.owner.headers, `/label-scales?branchId=${w.branch.id}`);
    expect(listed.status).toBe(200);
    expect(listed.body.data.map((scale: { id: string }) => scale.id)).toEqual([scaleId]);
    const byState = await get(
      w.owner.headers,
      `/label-scales?branchId=${w.branch.id}&state=current`,
    );
    expect(byState.body.data).toEqual([]);
    expect((await get(w.cashier.headers, "/label-scales")).status).toBe(403);
  });

  it("refuses a weighing scale of another branch and unknown categories", async () => {
    const w = await world();
    const other = await crmScene();
    const theirs = await weighingScale(other.branch.id, "2030-01-31");
    const base = { branchId: w.branch.id, name: "Deli", vendor: "cas" };
    const wrongScale = await send("post", w.owner.headers, "/label-scales", {
      ...base,
      id: newId(),
      code: "DELI-1",
      weighingScaleId: theirs,
    });
    expect(wrongScale.status).toBe(400);
    const wrongCategory = await send("post", w.owner.headers, "/label-scales", {
      ...base,
      id: newId(),
      code: "DELI-2",
      categoryIds: [newId()],
    });
    expect(wrongCategory.status).toBe(400);
    const none = await get(w.owner.headers, `/label-scales/plu-details/${newId()}`);
    expect(none.status).toBe(404);
  });
});

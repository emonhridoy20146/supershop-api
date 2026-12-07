import { businessDateOf } from "@supershop/shared";
import { eq, sql } from "drizzle-orm";
import request from "supertest";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { db } from "../../db/client";
import { adjustments, notifications, products } from "../../db/schema";
import { newId } from "../../lib/ids";
import { systemContext } from "../../lib/request-context";
import { resetRateLimits } from "../../middleware/rate-limit";
import { systemRole, uniqueBranchCode } from "../../test/builders";
import { actor } from "../inventory/doc-test-helpers";
import { app, scene, staff, type Headers } from "../purchasing/test-support";
import { onlineShop, shopper } from "../store/test-support";
import { watch } from "./cold-chain.service";

const post = (headers: Headers, path: string, body: object = {}) =>
  request(app).post(`/api/v1${path}`).set(headers).send(body);
const patch = (headers: Headers, path: string, body: object) =>
  request(app).patch(`/api/v1${path}`).set(headers).send(body);
const get = (headers: Headers, path: string) => request(app).get(`/api/v1${path}`).set(headers);

const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

beforeAll(async () => {
  for (const role of ["customer", "picker", "delivery", "manager"] as const) {
    await systemRole(db, role);
  }
});
beforeEach(() => resetRateLimits());

async function world() {
  const { owner } = await scene();
  const branchId = newId();
  await post(owner.headers, "/branches", {
    id: branchId,
    code: uniqueBranchCode(),
    name: "Cold branch",
  }).expect(201);
  const headers = { ...owner.headers, "x-branch-id": branchId };
  const unit = async (body: object = {}) => {
    const res = await post(headers, "/cold-chain/units", {
      id: newId(),
      branchId,
      code: `CH-${newId().slice(-6)}`,
      name: "Dairy chiller",
      kind: "chiller",
      minTempDeci: 0,
      maxTempDeci: 50,
      ...body,
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    return res.body.data as { id: string; code: string; sensorId: string | null };
  };
  return { owner: { headers }, branchId, unit };
}

describe("cold chain (CLD-01, CLD-02)", () => {
  it("registers units, logs readings by hand, and opens and resolves a deviation", async () => {
    const { owner, branchId, unit } = await world();
    const chiller = await unit({ logIntervalMinutes: 120 });
    const dup = await post(owner.headers, "/cold-chain/units", {
      id: newId(),
      branchId,
      code: chiller.code,
      name: "Again",
      kind: "chiller",
      minTempDeci: 0,
      maxTempDeci: 50,
    });
    expect(dup.status).toBe(400);
    const upside = await patch(owner.headers, `/cold-chain/units/${chiller.id}`, {
      minTempDeci: 60,
    });
    expect(upside.status).toBe(400);

    const log = (body: object) =>
      post(owner.headers, "/cold-chain/readings", { id: newId(), unitId: chiller.id, ...body });
    const ok = await log({ temperatureDeci: 38, readAt: minutesAgo(60) });
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    expect(ok.body.data).toMatchObject({ breach: null, source: "manual", deviationId: null });
    expect((await log({ temperatureDeci: 40, readAt: minutesAgo(60 * 30) })).status).toBe(400);
    expect((await log({ temperatureDeci: 4.5 })).status).toBe(400);

    // Too warm by 1.2 °C: a minor deviation, managers told.
    const warmAt = minutesAgo(30);
    const warm = await log({ temperatureDeci: 62, readAt: warmAt });
    const deviationId = warm.body.data.deviationId as string;
    expect(warm.body.data.breach).toBe("too_warm");
    expect(deviationId).toBeTruthy();
    // Warmer still and past the critical margin (3 °C): same deviation, now critical.
    const warmerAt = minutesAgo(20);
    const warmer = await log({ temperatureDeci: 85, readAt: warmerAt });
    expect(warmer.body.data.deviationId).toBe(deviationId);
    let deviation = (await get(owner.headers, `/cold-chain/deviations/${deviationId}`)).body.data;
    expect(deviation).toMatchObject({
      kind: "too_warm",
      severity: "critical",
      status: "open",
      firstReadingDeci: 62,
      peakReadingDeci: 85,
      readingCount: 2,
      backInRangeAt: null,
    });
    const told = await db
      .select({ type: notifications.type })
      .from(notifications)
      .where(sql`${notifications.data}->>'deviationId' = ${deviationId}`);
    expect(told.length).toBeGreaterThanOrEqual(2);

    const unitNow = (await get(owner.headers, `/cold-chain/units/${chiller.id}`)).body.data;
    expect(unitNow).toMatchObject({ state: "out_of_range", openDeviationCount: 1 });

    // Not resolvable while still warm.
    const early = await post(owner.headers, `/cold-chain/deviations/${deviationId}/resolve`, {
      correctiveAction: "Called the technician",
      productAction: "moved_to_other_unit",
    });
    expect(early.body.error.details.rule).toBe("COLD_CHAIN_STATE");

    // A floor user acknowledges; acknowledging twice is refused.
    const floor = await staff(branchId, ["cold_chain.view", "cold_chain.log"]);
    const floorHeaders = { ...floor.headers, "x-branch-id": branchId };
    await post(floorHeaders, `/cold-chain/deviations/${deviationId}/acknowledge`, {
      note: "Door was left open",
    }).expect(200);
    expect(
      (await post(floorHeaders, `/cold-chain/deviations/${deviationId}/acknowledge`)).body.error
        .details.rule,
    ).toBe("COLD_CHAIN_STATE");
    // …but cannot resolve or change units.
    expect(
      (
        await post(floorHeaders, `/cold-chain/deviations/${deviationId}/resolve`, {
          correctiveAction: "x",
          productAction: "none_needed",
        })
      ).status,
    ).toBe(403);
    expect(
      (await patch(floorHeaders, `/cold-chain/units/${chiller.id}`, { name: "Mine" })).status,
    ).toBe(403);

    // Back in range, then resolved with the write-off.
    await log({ temperatureDeci: 30, readAt: minutesAgo(5) }).expect(201);
    const missingDoc = await post(owner.headers, `/cold-chain/deviations/${deviationId}/resolve`, {
      correctiveAction: "Door seal replaced",
      productAction: "discarded",
    });
    expect(missingDoc.status).toBe(400);
    const adjustmentId = newId();
    await db.insert(adjustments).values({
      id: adjustmentId,
      branchId,
      reason: "damage",
      businessDate: businessDateOf(new Date()),
    });
    const resolved = await post(owner.headers, `/cold-chain/deviations/${deviationId}/resolve`, {
      correctiveAction: "Door seal replaced",
      rootCause: "Worn gasket",
      productAction: "discarded",
      stockDocument: { type: "adjustment", id: adjustmentId },
    });
    expect(resolved.status, JSON.stringify(resolved.body)).toBe(200);
    deviation = resolved.body.data;
    expect(deviation).toMatchObject({
      status: "resolved",
      productAction: "discarded",
      stockDocument: { type: "adjustment", id: adjustmentId },
      acknowledgedBy: { id: floor.user.id },
    });
    expect(deviation.backInRangeAt).toBeTruthy();

    // The log sheet of the day of the first warm reading (just after midnight the two warm
    // readings can fall on different days), and the lists.
    const sheetDay = businessDateOf(new Date(warmAt));
    const warmOnDay = [warmAt, warmerAt].filter(
      (at) => businessDateOf(new Date(at)) === sheetDay,
    ).length;
    const sheet = await get(
      owner.headers,
      `/cold-chain/units/${chiller.id}/log-sheet?date=${sheetDay}`,
    );
    expect(sheet.status, JSON.stringify(sheet.body)).toBe(200);
    expect(sheet.body.data.outOfRangeCount).toBeGreaterThanOrEqual(warmOnDay);
    expect(sheet.body.data.deviations.map((row: { id: string }) => row.id)).toContain(deviationId);
    const outs = await get(
      owner.headers,
      `/cold-chain/readings?unitId=${chiller.id}&outOfRange=true`,
    );
    expect(outs.body.meta.total).toBe(2);
    const dash = await get(owner.headers, `/cold-chain/dashboard?branchId=${branchId}`);
    expect(dash.body.data.counts.ok).toBeGreaterThanOrEqual(1);
    expect(dash.body.data.last24h.outOfRange).toBeGreaterThanOrEqual(2);

    // Logs are append-only.
    await expect(
      db.execute(sql`delete from temperature_logs where unit_id = ${chiller.id}`),
    ).rejects.toThrow();
  });

  it("takes sensor batches idempotently and waits out the alert delay", async () => {
    const { owner, unit } = await world();
    const sensorId = `S-${newId().slice(-8)}`;
    const freezer = await unit({
      kind: "freezer",
      minTempDeci: -250,
      maxTempDeci: -180,
      sensorId,
      logIntervalMinutes: 15,
      alertDelayMinutes: 20,
    });
    const send = (readings: object[]) =>
      post(owner.headers, "/cold-chain/readings/sensor", { readings });
    const batch = [
      { sensorId, readAt: minutesAgo(40), temperatureDeci: -200 },
      { sensorId, readAt: minutesAgo(30), temperatureDeci: -150 },
      { sensorId, readAt: minutesAgo(25), temperatureDeci: -160 },
      { sensorId: "NOPE", readAt: minutesAgo(25), temperatureDeci: 0 },
    ];
    const first = await send(batch);
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(first.body.data).toEqual({
      accepted: 3,
      duplicates: 0,
      unknownSensors: ["NOPE"],
      deviationsOpened: 0,
    });
    // A replay is ignored.
    expect((await send(batch)).body.data).toMatchObject({ accepted: 0, duplicates: 3 });
    // Still warm 20 minutes after the excursion began: a deviation opens at its start.
    const later = await send([{ sensorId, readAt: minutesAgo(8), temperatureDeci: -155 }]);
    expect(later.body.data.deviationsOpened).toBe(1);
    const list = await get(owner.headers, `/cold-chain/deviations?unitId=${freezer.id}`);
    expect(list.body.data).toHaveLength(1);
    expect(list.body.data[0]).toMatchObject({
      kind: "too_warm",
      firstReadingDeci: -150,
      readingCount: 1,
    });
    // Another branch's staff do not see it.
    const other = await world();
    const outsider = await staff(other.branchId, ["cold_chain.view"]);
    expect((await get(outsider.headers, `/cold-chain/units/${freezer.id}`)).status).toBe(404);
  });

  it("opens missed-log deviations and escalates unacknowledged ones", async () => {
    const { owner, unit } = await world();
    const box = await unit({ logIntervalMinutes: 30 });
    await post(owner.headers, "/cold-chain/readings", {
      id: newId(),
      unitId: box.id,
      temperatureDeci: 30,
      // Due after 30 minutes plus 30 of grace: missed since 10 minutes ago.
      readAt: minutesAgo(70),
    }).expect(201);
    const context = systemContext("test:cold-chain-watch");
    await watch(context);
    const missed = await get(
      owner.headers,
      `/cold-chain/deviations?unitId=${box.id}&kind=missed_log`,
    );
    expect(missed.body.data).toHaveLength(1);
    expect(missed.body.data[0]).toMatchObject({ status: "open", escalatedAt: null });
    // Running again does not duplicate it; once 30 minutes pass unacknowledged it is escalated once.
    await watch(context);
    const path = `/cold-chain/deviations/${missed.body.data[0].id}`;
    expect((await get(owner.headers, path)).body.data.escalatedAt).toBeNull();
    const later = new Date(Date.now() + 60 * 60_000);
    expect((await watch(context, later)).escalated).toBeGreaterThanOrEqual(1);
    const escalatedAt = (await get(owner.headers, path)).body.data.escalatedAt as string;
    expect(escalatedAt).toBeTruthy();
    await watch(context, later);
    expect((await get(owner.headers, path)).body.data.escalatedAt).toBe(escalatedAt);
    expect(
      (await get(owner.headers, `/cold-chain/deviations?unitId=${box.id}&kind=missed_log`)).body
        .data,
    ).toHaveLength(1);
  });
});

describe("cool-box check at dispatch (CLD-03)", () => {
  it("holds a delivery with chilled goods until a recent passed check", async () => {
    const shop = await onlineShop();
    const { owner } = shop;
    await db
      .update(products)
      .set({ storageCondition: "chilled" })
      .where(eq(products.id, shop.oil.product.id));
    const customer = await shopper();
    const picker = await actor({ roles: ["picker"], branchIds: [shop.branch.id] }, shop.branch.id);
    const rider = await actor({ roles: ["delivery"], branchIds: [shop.branch.id] }, shop.branch.id);
    await request(app)
      .put("/api/v1/store/cart")
      .set(customer)
      .send({
        branchId: shop.branch.id,
        lines: [{ variantId: shop.oil.variant.id, qtyMilli: 1_000 }],
      })
      .expect(200);
    const orderId = newId();
    await request(app)
      .post("/api/v1/store/checkout")
      .set(customer)
      .send({
        id: orderId,
        branchId: shop.branch.id,
        fulfilment: "delivery",
        address: { line: "12 College Road", area: "Sadar" },
        slotId: shop.slotId,
        slotDate: shop.tomorrow,
      })
      .expect(201);
    const move = (headers: Headers, action: string, body: object = {}) =>
      post(headers, `/orders/${orderId}/${action}`, body);
    const confirmed = await move(owner.headers, "confirm");
    await move(picker.headers, "start-picking").expect(200);
    await move(picker.headers, "pick", {
      lines: [{ itemId: confirmed.body.data.items[0].id, pickedMilli: 1_000 }],
    }).expect(200);
    await move(picker.headers, "pack").expect(200);
    await move(owner.headers, "assign", { userId: rider.id }).expect(200);

    const needs = await get(rider.headers, `/cold-chain/orders/${orderId}`);
    expect(needs.status, JSON.stringify(needs.body)).toBe(200);
    expect(needs.body.data).toMatchObject({
      required: true,
      ready: false,
      conditions: [{ condition: "chilled", minTempDeci: -20, maxTempDeci: 80, validCheckId: null }],
    });
    const blocked = await move(rider.headers, "dispatch");
    expect(blocked.body.error.details).toMatchObject({
      rule: "COLD_CHECK_REQUIRED",
      conditions: ["chilled"],
    });

    const check = (body: object) =>
      post(rider.headers, "/cold-chain/dispatch-checks", {
        id: newId(),
        orderId,
        condition: "chilled",
        ...body,
      });
    expect((await check({ condition: "frozen", temperatureDeci: -180 })).status).toBe(400);
    const failed = await check({ temperatureDeci: 120, coolantPacks: 1 });
    expect(failed.status, JSON.stringify(failed.body)).toBe(201);
    expect(failed.body.data.passed).toBe(false);
    expect((await move(rider.headers, "dispatch")).body.error.details.rule).toBe(
      "COLD_CHECK_REQUIRED",
    );
    const passed = await check({ temperatureDeci: 50, coolantPacks: 3, note: "Re-iced" });
    expect(passed.body.data).toMatchObject({ passed: true, orderNumber: expect.any(String) });
    expect((await get(rider.headers, `/cold-chain/orders/${orderId}`)).body.data.ready).toBe(true);
    await move(rider.headers, "dispatch").expect(200);
    // Once out, no more checks.
    expect((await check({ temperatureDeci: 40 })).body.error.details.rule).toBe("COLD_CHAIN_STATE");
    const listed = await get(owner.headers, `/cold-chain/dispatch-checks?orderId=${orderId}`);
    expect(listed.body.data.map((row: { passed: boolean }) => row.passed)).toEqual([true, false]);
  });
});

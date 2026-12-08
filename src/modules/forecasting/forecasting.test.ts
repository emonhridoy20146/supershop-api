import { addBusinessDays, businessDateOf, gregorianToHijri } from "@supershop/shared";
import { eq, sql } from "drizzle-orm";
import request from "supertest";
import { beforeAll, describe, expect, it } from "vitest";
import { db } from "../../db/client";
import { sales } from "../../db/schema";
import { newId } from "../../lib/ids";
import { buildCategory, buildProduct, systemRole } from "../../test/builders";
import { app, crmScene, newCustomer, sell } from "../crm/test-support";
import { actor, openStock } from "../inventory/doc-test-helpers";
import { forecastDaily } from "./forecasting.service";

const API = "/api/v1/forecasting";
const today = () => businessDateOf(new Date());

beforeAll(async () => {
  await systemRole(db, "cashier");
});

/** A branch whose only product sold 2 units on each of the last four days. */
async function scene() {
  const world = await crmScene();
  const tag = newId().slice(-6);
  const category = await buildCategory(db, { name: `Snacks ${tag}` });
  const chips = await buildProduct(db, {
    name: `Chips ${tag}`,
    categoryId: category.id,
    variant: { pricePaisa: 5000 },
  });
  await openStock(app, world.owner.headers, [
    { variantId: chips.variant.id, qtyMilli: 100_000, unitCostPaisa: 3000 },
  ]);
  const customer = await newCustomer(world.owner.headers, { name: "Forecast Buyer" });
  for (const back of [1, 2, 3, 4]) {
    const sale = await sell(world.cashier.headers, customer, chips.variant.id, 2000);
    // Test set-up only: posted sales are immutable, so the guard is bypassed for this session.
    await db.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      await tx
        .update(sales)
        .set({ businessDate: addBusinessDays(today(), -back) })
        .where(eq(sales.id, sale.id));
    });
  }
  return { ...world, category, chips };
}

describe("demand forecast (BIZ-03)", () => {
  it("forecasts from history, weekday pattern and events, and feeds reorders", async () => {
    const world = await scene();
    const event = {
      id: newId(),
      name: "Pohela Boishakh",
      kind: "festival",
      startsOn: today(),
      endsOn: today(),
      upliftBp: 5000,
      categoryIds: [world.category.id],
    };
    const created = await request(app).post(`${API}/events`).set(world.owner.headers).send(event);
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body.data.categories).toEqual([
      { id: world.category.id, name: world.category.name },
    ]);
    expect(
      (await request(app).post(`${API}/events`).set(world.owner.headers).send(event)).status,
    ).toBe(409);
    const reversed = await request(app)
      .patch(`${API}/events/${event.id}`)
      .set(world.owner.headers)
      .send({ endsOn: addBusinessDays(today(), -1) });
    // The rule is checked as a whole after the change (D-214).
    expect(reversed.status).toBe(400);

    const run = await request(app)
      .post(`${API}/forecasts/run`)
      .set(world.owner.headers)
      .send({ branchId: world.branch.id });
    expect(run.status, JSON.stringify(run.body)).toBe(200);
    expect(run.body.data).toMatchObject({ branches: 1, variants: 1, rows: 28 });

    const detail = await request(app)
      .get(`${API}/forecasts/${world.chips.variant.id}?branchId=${world.branch.id}`)
      .set(world.owner.headers);
    expect(detail.status, JSON.stringify(detail.body)).toBe(200);
    const days = detail.body.data.days;
    // 8 000 sold over 56 days. Today's weekday never sold: index floored at 0.2; the event adds 50 %.
    expect(detail.body.data.baseDailyMilli).toBe(143);
    expect(days[0]).toMatchObject({
      date: today(),
      weekdayIndexBp: 2000,
      eventUpliftBp: 5000,
      eventNames: ["Pohela Boishakh"],
      qtyMilli: 43,
    });
    // In three days it is the weekday of four days ago, which sold: 250 a day on average there.
    expect(days[3]).toMatchObject({ weekdayIndexBp: 17_500, eventUpliftBp: 0, qtyMilli: 250 });
    expect(detail.body.data.history.at(-1)).toMatchObject({ actualMilli: 2000 });

    const list = await request(app)
      .get(`${API}/forecasts?branchId=${world.branch.id}&days=7`)
      .set(world.owner.headers);
    expect(list.status, JSON.stringify(list.body)).toBe(200);
    expect(list.body.data).toHaveLength(1);
    expect(list.body.data[0]).toMatchObject({
      variant: { id: world.chips.variant.id },
      baseDailyMilli: 143,
      onHandMilli: 92_000,
    });

    const rate = await forecastDaily(db, world.branch.id);
    const expected = Math.round(
      days.slice(0, 4).reduce((sum: number, d: { qtyMilli: number }) => sum + d.qtyMilli, 0) / 4,
    );
    expect(rate?.(world.chips.variant.id, 4)).toBe(expected);
    expect(rate?.(newId(), 4)).toBeNull();
  });

  it("classes the assortment and keeps forecasts inside the caller's branches", async () => {
    const world = await scene();
    const run = await request(app)
      .post(`${API}/assortment/run`)
      .set(world.owner.headers)
      .send({ branchId: world.branch.id });
    expect(run.status, JSON.stringify(run.body)).toBe(200);
    const classes = await request(app)
      .get(
        `${API}/assortment?branchId=${world.branch.id}&q=${encodeURIComponent(world.chips.product.name)}`,
      )
      .set(world.owner.headers);
    expect(classes.status, JSON.stringify(classes.body)).toBe(200);
    expect(classes.body.data[0]).toMatchObject({
      variant: { id: world.chips.variant.id },
      abc: "A",
      qtyMilli: 8000,
      action: "keep",
    });
    expect(classes.body.data[0].marginBp).not.toBeNull();
    // A product created within the window is kept: "New within the last 13 weeks".
    expect(classes.body.data[0].reason).toMatch(/^New within/);

    const affinity = await request(app)
      .get(`${API}/affinity?minLiftBp=10000`)
      .set(world.owner.headers);
    expect(affinity.status).toBe(200);

    expect(
      (
        await request(app)
          .get(`${API}/forecasts?branchId=${world.branch.id}`)
          .set(world.cashier.headers)
      ).status,
    ).toBe(403);
    const other = await crmScene();
    const keeper = await actor(
      { roles: ["inventory"], branchIds: [other.branch.id] },
      other.branch.id,
    );
    const foreign = await request(app)
      .get(`${API}/forecasts?branchId=${world.branch.id}`)
      .set(keeper.headers);
    expect(foreign.status).toBe(403);
  });
});

describe("event calendar and promotion lifts (BIZ-11, BIZ-12, D-214)", () => {
  it("adds the standard calendar once, switched off", async () => {
    const world = await scene();
    const added = await request(app)
      .post(`${API}/events/standard`)
      .set(world.owner.headers)
      .send({ keys: ["payday", "ramadan"] });
    expect(added.status, JSON.stringify(added.body)).toBe(201);
    const again = await request(app)
      .post(`${API}/events/standard`)
      .set(world.owner.headers)
      .send({ keys: ["payday", "ramadan"] });
    expect(again.body.data).toEqual([]);
    const listed = await request(app)
      .get(`${API}/events?q=${encodeURIComponent("Monthly payday")}`)
      .set(world.owner.headers);
    const payday = listed.body.data.find(
      (event: { standardKey: string | null }) => event.standardKey === "payday",
    );
    expect(payday).toMatchObject({
      recurrence: "monthly",
      dayOfMonth: 1,
      lengthDays: 7,
      isActive: false,
      startsOn: null,
    });
    expect(payday.next.startsOn.slice(-2)).toBe("01");
    expect(
      (await request(app).post(`${API}/events/standard`).set(world.cashier.headers).send({}))
        .status,
    ).toBe(403);
  });

  it("forecasts Hijri events with their build-up, confirmed dates and set promotion lifts", async () => {
    const world = await scene();
    const day = (offset: number) => addBusinessDays(today(), offset);
    const hijri = gregorianToHijri(day(2));
    const event = {
      id: newId(),
      name: `Shab-e-Barat ${world.category.name}`,
      kind: "festival",
      recurrence: "hijri",
      hijriMonth: hijri.month,
      hijriDay: hijri.day,
      lengthDays: 1,
      upliftBp: 5000,
      rampUpDays: 2,
      rampUpBp: 2000,
      categoryIds: [world.category.id],
    };
    const created = await request(app).post(`${API}/events`).set(world.owner.headers).send(event);
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body.data.next).toMatchObject({
      cycle: String(hijri.year),
      startsOn: day(2),
      source: "computed",
    });
    const wrong = await request(app)
      .patch(`${API}/events/${event.id}`)
      .set(world.owner.headers)
      .send({ startsOn: day(0) });
    expect(wrong.status).toBe(400);

    const promotionId = newId();
    await request(app)
      .post("/api/v1/promotions")
      .set(world.owner.headers)
      .send({
        id: promotionId,
        name: `Chips deal ${world.category.name}`,
        config: { type: "percent", percentBp: 1000 },
        startsAt: new Date(Date.now() - 60_000).toISOString(),
        targets: [{ type: "variant", id: world.chips.variant.id }],
      })
      .expect(201);
    const lift = await request(app)
      .put(`${API}/promotions/${promotionId}/lift`)
      .set(world.owner.headers)
      .send({ upliftBp: 8000 });
    expect(lift.status, JSON.stringify(lift.body)).toBe(200);

    const forecastDays = async () => {
      await request(app)
        .post(`${API}/forecasts/run`)
        .set(world.owner.headers)
        .send({ branchId: world.branch.id })
        .expect(200);
      const detail = await request(app)
        .get(`${API}/forecasts/${world.chips.variant.id}?branchId=${world.branch.id}`)
        .set(world.owner.headers);
      return detail.body.data.days.slice(0, 4);
    };
    const name = event.name;
    expect(await forecastDays()).toMatchObject([
      { eventUpliftBp: 1000, eventNames: [`${name} (build-up)`], promotionUpliftBp: 8000 },
      { eventUpliftBp: 2000, eventNames: [`${name} (build-up)`] },
      { eventUpliftBp: 5000, eventNames: [name] },
      { eventUpliftBp: 0, eventNames: [] },
    ]);

    // The moon is sighted a day late: the confirmed dates replace the computed ones.
    const cycle = String(hijri.year);
    const confirmed = await request(app)
      .put(`${API}/events/${event.id}/dates/${cycle}`)
      .set(world.owner.headers)
      .send({ startsOn: day(3), endsOn: day(3), note: "Moon sighting committee" });
    expect(confirmed.status, JSON.stringify(confirmed.body)).toBe(200);
    expect(confirmed.body.data.next).toMatchObject({ startsOn: day(3), source: "confirmed" });
    expect(confirmed.body.data.confirmedDates).toEqual([
      { cycle, startsOn: day(3), endsOn: day(3), note: "Moon sighting committee" },
    ]);
    expect(await forecastDays()).toMatchObject([
      { eventUpliftBp: 0 },
      { eventUpliftBp: 1000 },
      { eventUpliftBp: 2000 },
      { eventUpliftBp: 5000 },
    ]);
    const tooFar = await request(app)
      .put(`${API}/events/${event.id}/dates/${cycle}`)
      .set(world.owner.headers)
      .send({ startsOn: day(20), endsOn: day(20) });
    expect(tooFar.status).toBe(400);
    const notACycle = await request(app)
      .put(`${API}/events/${event.id}/dates/2026`)
      .set(world.owner.headers)
      .send({ startsOn: day(3), endsOn: day(3) });
    expect(notACycle.status).toBe(400);
    const recur = await request(app)
      .patch(`${API}/events/${event.id}`)
      .set(world.owner.headers)
      .send({ recurrence: "dated", hijriMonth: null, hijriDay: null });
    expect(recur.status).toBe(409);

    const calendar = await request(app)
      .get(`${API}/calendar?branchId=${world.branch.id}&from=${day(0)}&to=${day(30)}`)
      .set(world.owner.headers);
    expect(calendar.status, JSON.stringify(calendar.body)).toBe(200);
    expect(
      calendar.body.data.events.find((item: { id: string }) => item.id === event.id),
    ).toMatchObject({
      recurrence: "hijri",
      occurrences: [
        {
          cycle,
          startsOn: day(3),
          impactFrom: day(1),
          source: "confirmed",
          hijri: { year: hijri.year },
        },
      ],
    });
    expect(
      calendar.body.data.promotions.find((item: { id: string }) => item.id === promotionId),
    ).toMatchObject({ forecastUpliftBp: 8000, startsOn: day(0), endsOn: null });

    const removed = await request(app)
      .delete(`${API}/events/${event.id}/dates/${cycle}`)
      .set(world.owner.headers);
    expect(removed.status).toBe(200);
    expect(removed.body.data.confirmedDates).toEqual([]);
    expect(
      (
        await request(app)
          .delete(`${API}/events/${event.id}/dates/${cycle}`)
          .set(world.owner.headers)
      ).status,
    ).toBe(404);
    expect(
      (
        await request(app)
          .put(`${API}/promotions/${newId()}/lift`)
          .set(world.owner.headers)
          .send({ upliftBp: null })
      ).status,
    ).toBe(404);
  });
});

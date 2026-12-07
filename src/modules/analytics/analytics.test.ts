import { addBusinessDays, businessDateOf } from "@supershop/shared";
import { and, eq } from "drizzle-orm";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { db } from "../../db/client";
import {
  analyticsScheduleRuns,
  analyticsSchedules,
  auditLog,
  saleItems,
  users,
} from "../../db/schema";
import { newId } from "../../lib/ids";
import { buildCategory, buildProduct, buildTerminal, systemRole } from "../../test/builders";
import { app, crmScene, newCustomer, sell } from "../crm/test-support";
import { actor, openStock } from "../inventory/doc-test-helpers";
import {
  devChannelOutbox,
  logChannelProvider,
  setChannelProviderForTests,
} from "../messaging/providers";
import { runDue } from "./analytics-schedules.service";

const API = "/api/v1/analytics";
const today = () => businessDateOf(new Date());

beforeAll(async () => {
  for (const role of ["category_manager", "cashier"] as const) await systemRole(db, role);
  setChannelProviderForTests("email", logChannelProvider("email"));
});
afterAll(() => setChannelProviderForTests("email", undefined));

/** A branch that sold 3 bottles of oil (one came back), with stock and a fresh store. */
async function scene() {
  const world = await crmScene();
  // The owner takes the return at a second counter, on a shift of their own.
  const desk = await buildTerminal(db, { branchId: world.branch.id });
  await request(app)
    .post("/api/v1/shifts")
    .set(world.owner.headers)
    .send({ id: newId(), terminalId: desk.id, openingFloatPaisa: 100_000 })
    .expect(201);
  const tag = newId().slice(-6);
  const department = await buildCategory(db, { name: `Grocery ${tag}` });
  const shelf = await buildCategory(db, { name: `Edible oil ${tag}`, parentId: department.id });
  const oil = await buildProduct(db, {
    name: "Soybean Oil 1L",
    categoryId: shelf.id,
    vatRateBp: 1500,
    variant: { pricePaisa: 11_500 },
  });
  await openStock(app, world.owner.headers, [
    { variantId: oil.variant.id, qtyMilli: 10_000, unitCostPaisa: 8000 },
  ]);
  const customer = await newCustomer(world.owner.headers, { name: "Analytics Buyer" });
  const sale = await sell(world.cashier.headers, customer, oil.variant.id, 3000);
  const [line] = await db.select().from(saleItems).where(eq(saleItems.saleId, sale.id));
  if (!line) throw new Error("no sale line");
  const back = await request(app)
    .post(`/api/v1/sales/${sale.id}/returns`)
    .set(world.owner.headers)
    .send({
      id: newId(),
      lines: [{ saleItemId: line.id, qtyMilli: 1000 }],
      reason: "Leaking bottle",
    });
  expect(back.status, JSON.stringify(back.body)).toBe(201);
  const refreshed = await request(app)
    .post(`${API}/refresh`)
    .set(world.owner.headers)
    .send({ from: today(), to: today() });
  expect(refreshed.status, JSON.stringify(refreshed.body)).toBe(200);
  return { ...world, department, shelf, oil, line, back: back.body.data };
}

describe("reporting store and analytics query (BIZ-01, 02)", () => {
  it("rebuilds the day and answers sales, basket and stock questions", async () => {
    const world = await scene();
    const filters = { branchIds: [world.branch.id] };

    const sales = await request(app)
      .post(`${API}/query`)
      .set(world.owner.headers)
      .send({
        dataset: "sales",
        measures: [
          "qtyMilli",
          "netPaisa",
          "returnsQtyMilli",
          "returnsPaisa",
          "netOfReturnsPaisa",
          "salesExVatPaisa",
          "costPaisa",
          "marginPaisa",
          "marginBp",
        ],
        dimensions: ["department", "product"],
        from: today(),
        to: today(),
        filters,
      });
    expect(sales.status, JSON.stringify(sales.body)).toBe(200);
    const result = sales.body.data;
    expect(result.totalRows).toBe(1);
    expect(result.truncated).toBe(false);
    expect(result.refreshedThrough >= today()).toBe(true);
    const [row] = result.rows;
    expect(row.keys.department).toEqual({ id: world.department.id, label: world.department.name });
    expect(row.keys.product.id).toBe(world.oil.variant.id);
    const exVat = world.line.netPaisa - world.line.vatPaisa;
    const returnedExVat = world.back.amountPaisa - world.back.vatPaisa;
    expect(row.values).toEqual({
      qtyMilli: 3000,
      netPaisa: world.line.netPaisa,
      returnsQtyMilli: 1000,
      returnsPaisa: world.back.amountPaisa,
      netOfReturnsPaisa: world.line.netPaisa - world.back.amountPaisa,
      salesExVatPaisa: exVat - returnedExVat,
      costPaisa: 16_000,
      marginPaisa: exVat - returnedExVat - 16_000,
      marginBp: Math.round(((exVat - returnedExVat - 16_000) * 10_000) / (exVat - returnedExVat)),
    });
    expect(result.totals).toEqual(row.values);

    // A parent category takes in the products of its children.
    const byCategory = await request(app)
      .post(`${API}/query`)
      .set(world.owner.headers)
      .send({
        dataset: "sales",
        measures: ["qtyMilli"],
        dimensions: ["category"],
        from: today(),
        to: today(),
        filters: { ...filters, categoryIds: [world.department.id] },
      });
    expect(byCategory.body.data.rows).toEqual([
      {
        keys: { category: { id: world.shelf.id, label: world.shelf.name } },
        values: { qtyMilli: 3000 },
      },
    ]);

    const baskets = await request(app)
      .post(`${API}/query`)
      .set(world.owner.headers)
      .send({
        dataset: "baskets",
        measures: ["bills", "itemsMilli", "avgBasketPaisa"],
        dimensions: ["channel"],
        from: today(),
        to: today(),
        filters,
      });
    expect(baskets.body.data.rows).toEqual([
      {
        keys: { channel: { id: "pos", label: "Shop till" } },
        values: { bills: 1, itemsMilli: 3000, avgBasketPaisa: world.line.netPaisa },
      },
    ]);

    const stock = await request(app)
      .post(`${API}/query`)
      .set(world.owner.headers)
      .send({
        dataset: "stock",
        measures: ["onHandMilli", "valuePaisa", "skus"],
        dimensions: ["month"],
        from: addBusinessDays(today(), -40),
        to: today(),
        filters,
      });
    expect(stock.status, JSON.stringify(stock.body)).toBe(200);
    // Only today was rebuilt: the month shows its closing day, today.
    expect(stock.body.data.rows.at(-1).values).toEqual({
      onHandMilli: 8000,
      valuePaisa: 64_000,
      skus: 1,
    });
    expect(stock.body.data.totals).toEqual({ onHandMilli: 8000, valuePaisa: 64_000, skus: 1 });

    const file = await request(app)
      .post(`${API}/query/export`)
      .set(world.owner.headers)
      .send({ dataset: "stock", measures: ["onHandMilli"], from: today(), to: today(), filters });
    expect(file.status).toBe(200);
    expect(file.headers["content-type"]).toContain("spreadsheetml");

    const status = await request(app).get(`${API}/status`).set(world.owner.headers);
    expect(status.body.data.datasets.map((entry: { dataset: string }) => entry.dataset)).toEqual([
      "sales",
      "baskets",
      "stock",
    ]);
    const [refreshAudit] = await db
      .select()
      .from(auditLog)
      .where(and(eq(auditLog.action, "analytics.refreshed"), eq(auditLog.actorId, world.owner.id)));
    expect(refreshAudit).toBeDefined();
  });

  it("keeps cost behind report.profit and questions inside the caller's branches", async () => {
    const world = await scene();
    const buyer = await actor(
      { roles: ["category_manager"], branchIds: [world.branch.id] },
      world.branch.id,
    );
    const ask = (headers: Record<string, string>, body: object) =>
      request(app)
        .post(`${API}/query`)
        .set(headers)
        .send({ dataset: "sales", from: today(), to: today(), ...body });

    expect((await ask(buyer.headers, { measures: ["netPaisa"] })).status).toBe(200);
    const margin = await ask(buyer.headers, { measures: ["marginPaisa"] });
    expect(margin.status).toBe(403);
    expect(margin.body.error.details).toEqual({ measures: ["marginPaisa"] });
    const other = await crmScene();
    expect(
      (
        await ask(buyer.headers, {
          measures: ["netPaisa"],
          filters: { branchIds: [other.branch.id] },
        })
      ).status,
    ).toBe(403);
    expect((await ask(world.cashier.headers, { measures: ["netPaisa"] })).status).toBe(403);
    expect(
      (
        await ask(world.owner.headers, {
          dataset: "stock",
          measures: ["onHandMilli"],
          dimensions: ["channel"],
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await request(app)
          .post(`${API}/refresh`)
          .set(buyer.headers)
          .send({ from: today(), to: today() })
      ).status,
    ).toBe(403);
    const tomorrow = addBusinessDays(today(), 1);
    expect(
      (
        await request(app)
          .post(`${API}/refresh`)
          .set(world.owner.headers)
          .send({ from: today(), to: tomorrow })
      ).status,
    ).toBe(400);
  });
});

describe("scheduled analytics emails (BIZ-02)", () => {
  const scheduleBody = (branchId: string) => ({
    id: newId(),
    name: "Weekly oil sales",
    query: {
      dataset: "sales",
      measures: ["netPaisa", "marginPaisa"],
      dimensions: ["product"],
      filters: { branchIds: [branchId] },
    },
    period: "last_7_days",
    frequency: "weekly",
    weekday: 6,
    recipients: ["owner@example.com", "partner@example.com"],
  });

  it("saves, sends with a spreadsheet, runs once a day and stops for a deactivated owner", async () => {
    const world = await scene();
    const body = scheduleBody(world.branch.id);
    const created = await request(app).post(`${API}/schedules`).set(world.owner.headers).send(body);
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body.data).toMatchObject({
      name: "Weekly oil sales",
      weekday: 6,
      monthDay: null,
      isActive: true,
      lastRun: null,
      owner: { id: world.owner.id },
    });
    expect(new Date(`${created.body.data.nextRunOn}T00:00:00Z`).getUTCDay()).toBe(6);
    expect(
      (await request(app).post(`${API}/schedules`).set(world.owner.headers).send(body)).status,
    ).toBe(409);

    const noDay = await request(app)
      .patch(`${API}/schedules/${body.id}`)
      .set(world.owner.headers)
      .send({ frequency: "monthly" });
    expect(noDay.status).toBe(400);
    const monthly = await request(app)
      .patch(`${API}/schedules/${body.id}`)
      .set(world.owner.headers)
      .send({ frequency: "monthly", monthDay: 1, period: "last_month" });
    expect(monthly.status, JSON.stringify(monthly.body)).toBe(200);
    expect(monthly.body.data).toMatchObject({ weekday: null, monthDay: 1, period: "last_month" });
    expect(monthly.body.data.nextRunOn.endsWith("-01")).toBe(true);

    const before = devChannelOutbox().length;
    const now = await request(app)
      .post(`${API}/schedules/${body.id}/send`)
      .set(world.owner.headers);
    expect(now.status, JSON.stringify(now.body)).toBe(200);
    expect(now.body.data).toMatchObject({ sent: 2, failed: 0 });
    const mails = devChannelOutbox().slice(before);
    expect(mails.map((mail) => mail.request.to).sort()).toEqual([
      "owner@example.com",
      "partner@example.com",
    ]);
    expect(mails[0]?.request.subject).toContain("Weekly oil sales");
    // The schedule's name, made file-safe, then the period's last day: "Weekly-oil-sales-2026-12-06.xlsx".
    expect(mails[0]?.request.attachments?.[0]?.filename).toMatch(/^Weekly-oil-sales-.*\.xlsx$/);

    // Due today: the job sends it once and moves it to its next day.
    await db
      .update(analyticsSchedules)
      .set({ nextRunOn: today() })
      .where(eq(analyticsSchedules.id, body.id));
    expect((await runDue()).sent).toBeGreaterThanOrEqual(1);
    const [run] = await db
      .select()
      .from(analyticsScheduleRuns)
      .where(eq(analyticsScheduleRuns.scheduleId, body.id));
    expect(run).toMatchObject({ runOn: today(), status: "sent", error: null });
    expect(run?.messageIds).toHaveLength(2);
    const [after] = await db
      .select()
      .from(analyticsSchedules)
      .where(eq(analyticsSchedules.id, body.id));
    expect(after && after.nextRunOn > today()).toBe(true);
    await db
      .update(analyticsSchedules)
      .set({ nextRunOn: today() })
      .where(eq(analyticsSchedules.id, body.id));
    await runDue();
    expect(
      await db.$count(analyticsScheduleRuns, eq(analyticsScheduleRuns.scheduleId, body.id)),
    ).toBe(1);

    const runs = await request(app)
      .get(`${API}/schedules/${body.id}/runs`)
      .set(world.owner.headers);
    expect(runs.body.data).toHaveLength(1);
    const listed = await request(app).get(`${API}/schedules?mine=true`).set(world.owner.headers);
    expect(listed.body.data.map((row: { id: string }) => row.id)).toContain(body.id);

    // Another owner's schedule stops when they are deactivated.
    const partner = await actor({ roles: ["owner"] }, world.branch.id);
    const theirs = scheduleBody(world.branch.id);
    expect(
      (await request(app).post(`${API}/schedules`).set(partner.headers).send(theirs)).status,
    ).toBe(201);
    await db.update(users).set({ isActive: false }).where(eq(users.id, partner.id));
    await db
      .update(analyticsSchedules)
      .set({ nextRunOn: today() })
      .where(eq(analyticsSchedules.id, theirs.id));
    await runDue();
    const [skipped] = await db
      .select()
      .from(analyticsScheduleRuns)
      .where(eq(analyticsScheduleRuns.scheduleId, theirs.id));
    expect(skipped).toMatchObject({
      status: "skipped",
      error: "The schedule's owner is deactivated",
    });

    const removed = await request(app)
      .delete(`${API}/schedules/${body.id}`)
      .set(world.owner.headers);
    expect(removed.status).toBe(204);
    expect(
      (await request(app).get(`${API}/schedules/${body.id}`).set(world.owner.headers)).status,
    ).toBe(404);
  });

  it("keeps schedules to people who may manage analytics and to what they may see", async () => {
    const world = await scene();
    const buyer = await actor(
      { roles: ["category_manager"], branchIds: [world.branch.id] },
      world.branch.id,
    );
    expect((await request(app).get(`${API}/schedules`).set(buyer.headers)).status).toBe(403);
    const created = await request(app)
      .post(`${API}/schedules`)
      .set(world.owner.headers)
      .send(scheduleBody(world.branch.id));
    expect(created.status).toBe(201);
    const bad = await request(app)
      .post(`${API}/schedules`)
      .set(world.owner.headers)
      .send({ ...scheduleBody(world.branch.id), recipients: [] });
    expect(bad.status).toBe(400);
  });
});

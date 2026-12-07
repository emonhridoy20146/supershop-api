import { businessDateOf, kpiPeriodRange } from "@supershop/shared";
import { and, eq, inArray, sql } from "drizzle-orm";
import request from "supertest";
import { beforeAll, describe, expect, it } from "vitest";
import { db } from "../../db/client";
import { notifications, posEvents, sales } from "../../db/schema";
import { newId } from "../../lib/ids";
import { buildCategory, buildProduct, buildTerminal, systemRole } from "../../test/builders";
import { app, crmScene, newCustomer, sell } from "../crm/test-support";
import { actor, openStock } from "../inventory/doc-test-helpers";
import { alertBehind } from "./kpi.service";
import { priorPeriod, shiftMonth } from "./insights.service";

const API = "/api/v1/analytics";
const today = () => businessDateOf(new Date());

beforeAll(async () => {
  await systemRole(db, "cashier");
  await systemRole(db, "manager");
});

/** A branch with two cashiers on their own tills, and one product in stock. */
async function scene() {
  const world = await crmScene();
  const tag = newId().slice(-6);
  const category = await buildCategory(db, { name: `Dairy ${tag}` });
  const milk = await buildProduct(db, {
    name: `Milk ${tag}`,
    categoryId: category.id,
    variant: { pricePaisa: 8000 },
  });
  await openStock(app, world.owner.headers, [
    { variantId: milk.variant.id, qtyMilli: 100_000, unitCostPaisa: 6000 },
  ]);
  const till = await buildTerminal(db, { branchId: world.branch.id });
  const second = await actor({ roles: ["cashier"], branchIds: [world.branch.id] }, world.branch.id);
  await request(app)
    .post("/api/v1/shifts")
    .set(second.headers)
    .send({ id: newId(), terminalId: till.id, openingFloatPaisa: 100_000 })
    .expect(201);
  const customer = await newCustomer(world.owner.headers, { name: `Insight Buyer ${tag}` });
  return { ...world, second, till, category, milk, customer };
}

async function netOf(saleIds: readonly string[]): Promise<number> {
  const rows = await db
    .select({ net: sql<string>`sum(${sales.netPaisa})` })
    .from(sales)
    .where(inArray(sales.id, [...saleIds]));
  return Number(rows[0]?.net ?? 0);
}

describe("loss prevention (BIZ-06)", () => {
  it("scores each cashier against everyone in view and flags the outlier", async () => {
    const world = await scene();
    await sell(world.cashier.headers, world.customer, world.milk.variant.id, 1000);
    await sell(world.cashier.headers, world.customer, world.milk.variant.id, 1000);
    await sell(world.second.headers, world.customer, world.milk.variant.id, 1000);
    await sell(world.second.headers, world.customer, world.milk.variant.id, 1000);
    // Test set-up: three no-sale drawer opens by the second cashier.
    await db.insert(posEvents).values(
      [1, 2, 3].map(() => ({
        id: newId(),
        branchId: world.branch.id,
        terminalId: world.till.id,
        cashierId: world.second.id,
        type: "drawer_opened" as const,
        occurredAt: new Date(),
        businessDate: today(),
        cartId: newId(),
        lines: [],
        amountPaisa: 0,
        reason: "Change for a customer",
      })),
    );
    const res = await request(app)
      .get(`${API}/loss-prevention?from=${today()}&to=${today()}&branchId=${world.branch.id}`)
      .set(world.owner.headers);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const rows = res.body.data.rows as {
      subject: { id: string };
      values: Record<string, number>;
      ratiosBp: Record<string, number | null>;
      score: number;
      flags: { indicator: string }[];
      lowVolume: boolean;
    }[];
    expect(rows.map((row) => row.subject.id)).toEqual([world.second.id, world.cashier.id]);
    const [outlier, steady] = rows;
    expect(outlier?.values.noSales).toBe(3);
    // 3 opens in 4 bills against 3 in 2: twice the usual rate.
    expect(outlier?.ratiosBp.noSales).toBe(20_000);
    expect(outlier?.flags.map((flag) => flag.indicator)).toEqual(["noSales"]);
    expect(outlier?.lowVolume).toBe(true);
    expect(steady?.ratiosBp.noSales).toBe(0);
    expect(steady?.ratiosBp.voids).toBeNull();
    expect(outlier?.score).toBeGreaterThan(steady?.score ?? 0);

    const denied = await request(app)
      .get(`${API}/loss-prevention?from=${today()}&to=${today()}`)
      .set(world.cashier.headers);
    expect(denied.status).toBe(403);
  });
});

describe("like-for-like, contribution and customers (BIZ-07, 09, MKT-11)", () => {
  it("compares periods, splits sales by category and profiles a customer", async () => {
    const world = await scene();
    const first = await sell(world.cashier.headers, world.customer, world.milk.variant.id, 2000);
    const second = await sell(world.second.headers, world.customer, world.milk.variant.id, 1000);

    expect(priorPeriod("2026-12-01", "2026-12-07", "previous_period")).toEqual({
      priorFrom: "2026-11-24",
      priorTo: "2026-11-30",
    });
    expect(priorPeriod("2028-02-29", "2028-03-01", "previous_year")).toEqual({
      priorFrom: "2027-02-28",
      priorTo: "2027-03-01",
    });
    expect(shiftMonth("2026-12", 1)).toBe("2027-01");
    expect(shiftMonth("2026-01", -1)).toBe("2025-12");

    const lfl = await request(app)
      .get(`${API}/like-for-like?from=${today()}&to=${today()}&compare=previous_period`)
      .set(world.owner.headers);
    expect(lfl.status, JSON.stringify(lfl.body)).toBe(200);
    const branchRow = lfl.body.data.rows.find(
      (row: { branch: { id: string } }) => row.branch.id === world.branch.id,
    );
    expect(branchRow).toMatchObject({
      salesPaisa: first.totalPaisa + second.totalPaisa,
      priorSalesPaisa: 0,
      bills: 2,
      changeBp: null,
      comparable: false,
    });

    const net = await netOf([first.id, second.id]);
    const contribution = await request(app)
      .get(
        `${API}/category-contribution?from=${today()}&to=${today()}&branchId=${world.branch.id}&level=category`,
      )
      .set(world.owner.headers);
    expect(contribution.status, JSON.stringify(contribution.body)).toBe(200);
    expect(contribution.body.data).toEqual([
      {
        category: { id: world.category.id, name: world.category.name },
        salesPaisa: net,
        qtyMilli: 3000,
        shareBp: 10_000,
        marginPaisa: net - 18_000,
        marginShareBp: 10_000,
        marginBp: expect.any(Number),
      },
    ]);
    const departments = await request(app)
      .get(`${API}/category-contribution?from=${today()}&to=${today()}&branchId=${world.branch.id}`)
      .set(world.owner.headers);
    expect(departments.body.data[0].category.id).toBe(world.category.id);

    const insights = await request(app)
      .get(`/api/v1/customers/${world.customer}/insights`)
      .set(world.owner.headers);
    expect(insights.status, JSON.stringify(insights.body)).toBe(200);
    expect(insights.body.data).toMatchObject({
      visits: { days30: 1, days90: 1, days365: 1 },
      lastVisitOn: today(),
      averageBasketPaisa: Math.round((first.totalPaisa + second.totalPaisa) / 2),
      averageItemsMilli: 1500,
      lifetimeValuePaisa: first.totalPaisa + second.totalPaisa,
      topCategories: [{ id: world.category.id }],
      topProducts: [{ id: world.milk.variant.id, qtyMilli: 3000 }],
      channels: [{ channel: "pos", bills: 2 }],
      preferredBranch: { id: world.branch.id },
      churnRisk: "low",
    });
    expect(
      (await request(app).get(`/api/v1/customers/${newId()}/insights`).set(world.owner.headers))
        .status,
    ).toBe(404);

    const cohorts = await request(app).get(`${API}/cohorts?months=3`).set(world.owner.headers);
    expect(cohorts.status, JSON.stringify(cohorts.body)).toBe(200);
    const current = cohorts.body.data.find(
      (row: { cohort: string }) => row.cohort === shiftMonth(today(), 0),
    );
    expect(current.months[0].active).toBeGreaterThanOrEqual(1);
    expect(current.months[0].retentionBp).toBe(10_000);

    const churn = await request(app)
      .get(`${API}/churn?q=${encodeURIComponent("Insight Buyer")}&branchId=${world.branch.id}`)
      .set(world.owner.headers);
    expect(churn.status, JSON.stringify(churn.body)).toBe(200);
    expect(churn.body.data[0]).toMatchObject({
      customer: { id: world.customer },
      purchases: 1,
      daysSinceLast: 0,
      usualGapDays: null,
      risk: "low",
    });

    const elasticity = await request(app)
      .get(`${API}/price-elasticity?branchId=${world.branch.id}`)
      .set(world.owner.headers);
    expect(elasticity.status).toBe(200);

    const other = await crmScene();
    const foreign = await request(app)
      .get(`${API}/cohorts?branchId=${world.branch.id}`)
      .set(
        (await actor({ roles: ["manager"], branchIds: [other.branch.id] }, other.branch.id))
          .headers,
      );
    expect(foreign.status).toBe(403);
  });
});

describe("KPI targets (BIZ-10)", () => {
  it("tracks a target, refuses duplicates and alerts once a day when behind", async () => {
    const world = await scene();
    const sale = await sell(world.cashier.headers, world.customer, world.milk.variant.id, 1000);
    const net = await netOf([sale.id]);
    const month = kpiPeriodRange("month", today());

    const body = {
      id: newId(),
      subject: "branch",
      subjectId: world.branch.id,
      kpi: "net_sales",
      period: "day",
      periodOf: today(),
      target: net * 4,
      alertBelowBp: 8000,
    };
    const created = await request(app).post(`${API}/kpis`).set(world.owner.headers).send(body);
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body.data).toMatchObject({
      subjectRef: { id: world.branch.id, name: world.branch.name },
      branch: { id: world.branch.id },
      startsOn: today(),
      endsOn: today(),
      actual: net,
      progressBp: 2500,
      paceBp: 2500,
      status: "behind",
      kind: "money",
    });
    const again = await request(app)
      .post(`${API}/kpis`)
      .set(world.owner.headers)
      .send({ ...body, id: newId() });
    expect(again.status).toBe(409);

    const bills = await request(app).post(`${API}/kpis`).set(world.owner.headers).send({
      id: newId(),
      subject: "staff",
      subjectId: world.cashier.id,
      branchId: world.branch.id,
      kpi: "bills",
      period: "month",
      periodOf: today(),
      target: 1,
    });
    expect(bills.status, JSON.stringify(bills.body)).toBe(201);
    expect(bills.body.data).toMatchObject({
      startsOn: month.startsOn,
      endsOn: month.endsOn,
      actual: 1,
      status: "met",
    });

    const first = await alertBehind();
    expect(first.alerts).toBeGreaterThanOrEqual(1);
    const sent = await db
      .select()
      .from(notifications)
      .where(
        and(eq(notifications.type, "kpi.behind"), eq(notifications.branchId, world.branch.id)),
      );
    expect(sent).toHaveLength(1);
    expect(sent[0]?.roleKey).toBe("manager");
    await alertBehind();
    const after = await db
      .select()
      .from(notifications)
      .where(
        and(eq(notifications.type, "kpi.behind"), eq(notifications.branchId, world.branch.id)),
      );
    expect(after).toHaveLength(1);

    const lowered = await request(app)
      .patch(`${API}/kpis/${body.id}`)
      .set(world.owner.headers)
      .send({ target: net });
    expect(lowered.status, JSON.stringify(lowered.body)).toBe(200);
    expect(lowered.body.data).toMatchObject({ target: net, status: "met" });

    const list = await request(app)
      .get(`${API}/kpis?branchId=${world.branch.id}&sort=status`)
      .set(world.owner.headers);
    expect(list.status, JSON.stringify(list.body)).toBe(200);
    expect(list.body.data.map((row: { id: string }) => row.id).sort()).toEqual(
      [body.id, bills.body.data.id].sort(),
    );
    expect(list.body.meta.total).toBe(2);

    const manager = await actor(
      { roles: ["manager"], branchIds: [world.branch.id] },
      world.branch.id,
    );
    const businessWide = await request(app)
      .post(`${API}/kpis`)
      .set(manager.headers)
      .send({
        id: newId(),
        subject: "business",
        kpi: "bills",
        period: "month",
        periodOf: today(),
        target: 5,
      });
    expect(businessWide.status).toBe(403);
    const wrongKpi = await request(app)
      .post(`${API}/kpis`)
      .set(world.owner.headers)
      .send({
        ...body,
        id: newId(),
        subject: "staff",
        subjectId: world.cashier.id,
        kpi: "margin_bp",
      });
    expect(wrongKpi.status).toBe(400);
    expect((await request(app).get(`${API}/kpis`).set(world.cashier.headers)).status).toBe(403);
  });
});

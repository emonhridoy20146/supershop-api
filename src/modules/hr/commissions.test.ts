import { addMonths, businessDateOf, periodBounds } from "@supershop/shared";
import { eq, sql } from "drizzle-orm";
import request from "supertest";
import { beforeAll, describe, expect, it } from "vitest";
import { db } from "../../db/client";
import { commissionEarnings, sales } from "../../db/schema";
import { newId } from "../../lib/ids";
import { buildCategory, buildProduct, systemRole } from "../../test/builders";
import { app, crmScene, newCustomer, sell } from "../crm/test-support";
import { actor, openStock } from "../inventory/doc-test-helpers";

const API = "/api/v1/commissions";

beforeAll(async () => {
  await systemRole(db, "cashier");
  await systemRole(db, "manager");
});

describe("commission schemes (HRM-09)", () => {
  it("calculates a month's commission, pays it through payroll and then freezes it", async () => {
    const world = await crmScene();
    const approver = await actor({ roles: ["owner"] }, world.branch.id);
    const period = addMonths(businessDateOf(new Date()), -1).slice(0, 7);
    const { from } = periodBounds(period);
    const tag = newId().slice(-6);
    const category = await buildCategory(db, { name: `Tea ${tag}` });
    const tea = await buildProduct(db, {
      name: `Tea ${tag}`,
      categoryId: category.id,
      variant: { pricePaisa: 50_000 },
    });
    await openStock(app, world.owner.headers, [
      { variantId: tea.variant.id, qtyMilli: 10_000, unitCostPaisa: 40_000 },
    ]);
    const employeeId = newId();
    const hired = await request(app)
      .post("/api/v1/employees")
      .set(world.owner.headers)
      .send({
        id: employeeId,
        name: `Cashier ${tag}`,
        branchId: world.branch.id,
        userId: world.cashier.id,
        joinedOn: addMonths(from, -6),
      });
    expect(hired.status, JSON.stringify(hired.body)).toBe(201);
    expect(
      (
        await request(app)
          .post(`/api/v1/employees/${employeeId}/salary-structures`)
          .set(world.owner.headers)
          .send({
            id: newId(),
            effectiveFrom: addMonths(from, -6),
            components: [{ component: "basic", amountPaisa: 1_000_000 }],
          })
      ).status,
    ).toBe(201);
    const customer = await newCustomer(world.owner.headers, { name: `Tea Buyer ${tag}` });
    const sale = await sell(world.cashier.headers, customer, tea.variant.id, 4000);
    // Test set-up only: the bill belongs to last month (posted sales are immutable).
    await db.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      await tx.update(sales).set({ businessDate: from }).where(eq(sales.id, sale.id));
    });
    const [row] = await db.select().from(sales).where(eq(sales.id, sale.id));
    const net = row?.netPaisa ?? 0;

    const scheme = {
      id: newId(),
      name: `Tea push ${tag}`,
      rule: {
        basis: "net_sales",
        method: "marginal",
        tiers: [
          { from: 0, rate: 100 },
          { from: 100_000, rate: 500 },
        ],
        categoryIds: [category.id],
        employeeIds: [employeeId],
      },
      validFrom: from,
    };
    const created = await request(app).post(`${API}/schemes`).set(world.owner.headers).send(scheme);
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body.data.rule).toMatchObject({ minimum: 0, capPaisa: null, branchIds: null });

    const calculate = () =>
      request(app)
        .post(`${API}/calculate`)
        .set(world.owner.headers)
        .send({ period, schemeId: scheme.id });
    const first = await calculate();
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    // 1 % of the first ৳1,000 and 5 % above it.
    const expected = 1000 + Math.round(((net - 100_000) * 500) / 10_000);
    expect(first.body.data).toEqual({ period, schemes: 1, earnings: 1, totalPaisa: expected });
    expect((await calculate()).body.data.totalPaisa).toBe(expected);

    const earnings = await request(app)
      .get(`${API}/earnings?period=${period}&employeeId=${employeeId}`)
      .set(world.owner.headers);
    expect(earnings.status, JSON.stringify(earnings.body)).toBe(200);
    expect(earnings.body.data).toEqual([
      expect.objectContaining({
        scheme: { id: scheme.id, name: scheme.name },
        employee: expect.objectContaining({ id: employeeId }),
        basis: "net_sales",
        basisAmount: net,
        amountPaisa: expected,
        payslipId: null,
      }),
    ]);

    const runId = newId();
    const run = await request(app)
      .post("/api/v1/payroll-runs")
      .set(world.owner.headers)
      .send({ id: runId, period, branchId: world.branch.id });
    expect(run.status, JSON.stringify(run.body)).toBe(201);
    const slips = await request(app)
      .get(`/api/v1/payslips?runId=${runId}`)
      .set(world.owner.headers);
    const slip = (
      slips.body.data as { id: string; lines: { code: string; amountPaisa: number }[] }[]
    )[0];
    const detail = await request(app)
      .get(`/api/v1/payslips/${slip?.id ?? ""}`)
      .set(world.owner.headers);
    expect(detail.body.data.lines).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "commission",
          label: `Commission: ${scheme.name}`,
          amountPaisa: expected,
        }),
      ]),
    );
    const approved = await request(app)
      .post(`/api/v1/payroll-runs/${runId}/approve`)
      .set(approver.headers)
      .send({});
    expect(approved.status, JSON.stringify(approved.body)).toBe(200);
    const [paid] = await db
      .select()
      .from(commissionEarnings)
      .where(eq(commissionEarnings.schemeId, scheme.id));
    expect(paid?.payslipId).toBe(slip?.id);
    expect((await calculate()).status).toBe(409);

    const manager = await actor(
      { roles: ["manager"], branchIds: [world.branch.id] },
      world.branch.id,
    );
    const limited = await request(app)
      .post(`${API}/schemes`)
      .set(manager.headers)
      .send({ ...scheme, id: newId() });
    expect(limited.status).toBe(403);
    expect((await request(app).get(`${API}/schemes`).set(world.cashier.headers)).status).toBe(403);
  });
});

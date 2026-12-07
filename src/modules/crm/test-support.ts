/** Shared set-up of the CRM tests (task 7.6): a branch with an open till, customers and sales. */
import { priceCart, type PosCatalogDto, type PricingCustomer } from "@supershop/shared";
import request from "supertest";
import { expect } from "vitest";
import { createApp } from "../../app";
import { db } from "../../db/client";
import { tiers } from "../../db/schema";
import { newId } from "../../lib/ids";
import { resetRateLimits } from "../../middleware/rate-limit";
import { buildBranch, buildTerminal } from "../../test/builders";
import { actor } from "../inventory/doc-test-helpers";

export const app = createApp();
export type Headers = Record<string, string>;

export async function crmScene() {
  resetRateLimits();
  // Tests share the database: earlier tiers step aside so each test builds its own ladder.
  await db.update(tiers).set({ isActive: false });
  const branch = await buildBranch(db);
  const till = await buildTerminal(db, { branchId: branch.id });
  const owner = await actor({ roles: ["owner"] }, branch.id);
  const cashier = await actor({ roles: ["cashier"], branchIds: [branch.id] }, branch.id);
  await request(app)
    .post("/api/v1/shifts")
    .set(cashier.headers)
    .send({ id: newId(), terminalId: till.id, openingFloatPaisa: 100_000 })
    .expect(201);
  return { branch, owner, cashier };
}

export async function newCustomer(headers: Headers, body: object): Promise<string> {
  const res = await request(app)
    .post("/api/v1/customers")
    .set(headers)
    .send({ id: newId(), ...body });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.data.id as string;
}

/** Rings up a cash sale at the counter, priced as the till would. */
export async function sell(
  headers: Headers,
  customerId: string,
  variantId: string,
  qtyMilli: number,
) {
  const catalog: PosCatalogDto = (await request(app).get("/api/v1/pos/catalog").set(headers)).body
    .data;
  const customer: PricingCustomer = (
    await request(app).get(`/api/v1/pos/customers/${customerId}`).set(headers)
  ).body.data;
  const lines = [{ id: newId(), variantId, qtyMilli }];
  const priced = priceCart(
    {
      branchId: catalog.branchId,
      channel: "pos",
      at: new Date().toISOString(),
      customerId,
      lines,
      payments: [],
      couponCodes: [],
    },
    { items: catalog.items, promotions: catalog.promotions, coupons: [], customer },
    catalog.rules,
  );
  const res = await request(app)
    .post("/api/v1/sales")
    .set(headers)
    .send({
      id: newId(),
      customerId,
      lines,
      payments: [{ method: "cash", amountPaisa: priced.totals.totalPaisa }],
      couponCodes: [],
      expectedTotalPaisa: priced.totals.totalPaisa,
    });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  const sale = res.body.data as {
    id: string;
    totals: { totalPaisa: number };
    points: { earned: number };
  };
  return { id: sale.id, totalPaisa: sale.totals.totalPaisa, pointsEarned: sale.points.earned };
}

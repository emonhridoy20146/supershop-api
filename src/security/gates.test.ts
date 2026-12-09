/**
 * Security review gates (docs/06-security.md §13, task 8.4, D-240): the top risks tested end to
 * end where no module test already covers them. The others are listed in D-240 with their tests.
 */
import request from "supertest";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../app";
import { db } from "../db/client";
import { newId } from "../lib/ids";
import { resetRateLimits } from "../middleware/rate-limit";
import { systemRole } from "../test/builders";
import { onlineShop, shopper, type Headers } from "../modules/store/test-support";

const app = createApp();

beforeAll(async () => {
  await systemRole(db, "customer");
});
beforeEach(() => resetRateLimits());

async function placeOrder(
  shop: Awaited<ReturnType<typeof onlineShop>>,
  customer: Headers,
): Promise<string> {
  await request(app)
    .put("/api/v1/store/cart")
    .set(customer)
    .send({
      branchId: shop.branch.id,
      lines: [{ variantId: shop.oil.variant.id, qtyMilli: 1_000 }],
    })
    .expect(200);
  const id = newId();
  const res = await request(app)
    .post("/api/v1/store/checkout")
    .set(customer)
    .send({ id, branchId: shop.branch.id, fulfilment: "pickup" });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return id;
}

describe("IDOR on customer endpoints (06 §13)", () => {
  it("lets a customer reach only their own orders and requests; another's ids are not found", async () => {
    const shop = await onlineShop();
    const owner = await shopper();
    const other = await shopper();
    const orderId = await placeOrder(shop, owner);
    const ticketId = newId();
    const opened = await request(app).post("/api/v1/store/tickets").set(owner).send({
      id: ticketId,
      category: "delivery",
      subject: "Late delivery",
      description: "My order came two hours late",
    });
    expect(opened.status, JSON.stringify(opened.body)).toBe(201);

    expect((await request(app).get(`/api/v1/store/orders/${orderId}`).set(owner)).status).toBe(200);
    expect((await request(app).get(`/api/v1/store/tickets/${ticketId}`).set(owner)).status).toBe(
      200,
    );

    const probes = [
      request(app).get(`/api/v1/store/orders/${orderId}`).set(other),
      request(app).get(`/api/v1/store/orders/${orderId}/problems`).set(other),
      request(app)
        .post(`/api/v1/store/orders/${orderId}/problems`)
        .set(other)
        .send({ id: newId(), kind: "missing", lines: [], note: "Not mine" }),
      request(app).post(`/api/v1/store/orders/${orderId}/reorder`).set(other).send({}),
      request(app).post(`/api/v1/store/orders/${orderId}/cancel`).set(other).send({}),
      request(app).get(`/api/v1/store/tickets/${ticketId}`).set(other),
      request(app)
        .post(`/api/v1/store/tickets/${ticketId}/messages`)
        .set(other)
        .send({ id: newId(), body: "Let me in" }),
    ];
    const statuses = await Promise.all(probes.map(async (probe) => (await probe).status));
    // 400 is a body the route refuses before looking anything up; never 200 or 403 (which
    // would confirm the id exists).
    expect(statuses.every((status) => status === 404 || status === 400)).toBe(true);
    expect(statuses.filter((status) => status === 404).length).toBeGreaterThanOrEqual(5);

    const still = await request(app).get(`/api/v1/store/orders/${orderId}`).set(owner);
    expect(still.body.data.status).toBe("placed");
  });
});

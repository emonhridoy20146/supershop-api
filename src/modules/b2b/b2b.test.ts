import {
  addBusinessDays,
  businessDateOf,
  BEAT_WEEKDAYS,
  BEAT_WEEKDAY_INDEX,
} from "@supershop/shared";
import { and, eq } from "drizzle-orm";
import request from "supertest";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../../app";
import { db } from "../../db/client";
import { creditInvoices, salePayments, sales } from "../../db/schema";
import { newId } from "../../lib/ids";
import { resetRateLimits } from "../../middleware/rate-limit";
import { buildBranch, buildProduct, systemRole, uniquePhone } from "../../test/builders";
import { actor, onHand, openStock } from "../inventory/doc-test-helpers";
import { devOutbox } from "../sms/provider";
import { shopper, type Headers } from "../store/test-support";

const app = createApp();
const B2B = "/api/v1/b2b";
const PORTAL = "/api/v1/business-portal";
const today = () => businessDateOf(new Date());

beforeAll(async () => {
  for (const role of ["customer", "b2b_buyer", "sales_rep", "manager"] as const) {
    await systemRole(db, role);
  }
});
beforeEach(() => resetRateLimits());

async function scene(options: { credit?: boolean; terms?: object } = {}) {
  const branch = await buildBranch(db);
  const owner = await actor({ roles: ["owner"] }, branch.id);
  const rep = await actor({ roles: ["sales_rep"], branchIds: [branch.id] }, branch.id);
  const oil = await buildProduct(db, {
    name: "Soybean Oil 5L",
    vatRateBp: 1500,
    variant: { pricePaisa: 90_000 },
  });
  const rice = await buildProduct(db, {
    name: "Miniket Rice 25kg",
    vatRateBp: 0,
    variant: { pricePaisa: 180_000 },
  });
  await openStock(app, owner.headers, [
    { variantId: oil.variant.id, qtyMilli: 50_000, unitCostPaisa: 80_000 },
    { variantId: rice.variant.id, qtyMilli: 20_000, unitCostPaisa: 160_000 },
  ]);
  const priceListId = newId();
  const list = await request(app)
    .post(`${B2B}/price-lists`)
    .set(owner.headers)
    .send({
      id: priceListId,
      name: `Wholesale ${priceListId.slice(-6)}`,
      items: [
        { variantId: oil.variant.id, minQtyMilli: 0, pricePaisa: 85_000 },
        { variantId: oil.variant.id, minQtyMilli: 10_000, pricePaisa: 82_000 },
      ],
    });
  expect(list.status, JSON.stringify(list.body)).toBe(201);
  const customerId = newId();
  const company = await request(app)
    .post(`${B2B}/customers`)
    .set(owner.headers)
    .send({
      newCustomer: { id: customerId, name: "Rahman Store", phone: uniquePhone() },
      legalName: "Rahman General Store",
      bin: "123456789",
      branchId: branch.id,
      salesRepId: rep.id,
      priceListId,
      paymentTermsDays: 15,
      deliveryChargePaisa: 20_000,
      ...options.terms,
      addresses: [
        {
          id: newId(),
          label: "Shop",
          address: { line: "4 Bazar Road", area: "Sadar", location: { lat: 24.75, lng: 90.4 } },
          isDefault: true,
        },
      ],
    });
  expect(company.status, JSON.stringify(company.body)).toBe(201);
  if (options.credit !== false) {
    const account = await request(app)
      .post("/api/v1/credit-accounts")
      .set(owner.headers)
      .send({ customerId, limitPaisa: 10_000_000, reason: "Wholesale terms", termsDays: 30 });
    expect(account.status, JSON.stringify(account.body)).toBe(201);
  }
  return { branch, owner, rep, oil, rice, priceListId, customerId };
}

type Scene = Awaited<ReturnType<typeof scene>>;

const post = (headers: Headers, path: string, body: object = {}) =>
  request(app).post(path).set(headers).send(body);

async function signIn(phone: string): Promise<Headers> {
  await request(app).post("/api/v1/auth/otp/request").send({ phone }).expect(202);
  const code = [...devOutbox()]
    .reverse()
    .find((sent) => sent.to === phone)
    ?.text.match(/\b(\d{6})\b/)?.[1];
  const res = await request(app).post("/api/v1/auth/otp/verify").send({ phone, code });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return {
    Cookie: String(res.headers["set-cookie"]).split(";")[0] ?? "",
    Origin: "http://localhost:3000",
  };
}

async function addBuyer(world: Scene, role: "buyer" | "approver" | "finance") {
  const phone = uniquePhone();
  const res = await post(world.owner.headers, `${B2B}/customers/${world.customerId}/buyers`, {
    id: newId(),
    name: `Buyer ${role}`,
    phone,
    role,
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return { phone, headers: await signIn(phone) };
}

describe("business customers and price lists (B2B-01, 02)", () => {
  it("prices a company at its list, with quantity breaks, and shows the credit account", async () => {
    const world = await scene();
    const got = await request(app)
      .get(`${B2B}/customers/${world.customerId}`)
      .set(world.owner.headers);
    expect(got.status).toBe(200);
    expect(got.body.data).toMatchObject({
      legalName: "Rahman General Store",
      priceList: { id: world.priceListId },
      credit: { status: "active", allowsB2b: true },
      salesRep: { id: world.rep.id },
    });
    // Another branch's manager does not see it.
    const other = await buildBranch(db);
    const stranger = await actor({ roles: ["manager"], branchIds: [other.id] }, other.id);
    expect(
      (await request(app).get(`${B2B}/customers/${world.customerId}`).set(stranger.headers)).status,
    ).toBe(404);

    const quoteId = newId();
    const quote = await post(world.owner.headers, `${B2B}/quotes`, {
      id: quoteId,
      customerId: world.customerId,
      validUntil: addBusinessDays(today(), 7),
      lines: [
        { variantId: world.oil.variant.id, qtyMilli: 2_000 },
        { variantId: world.rice.variant.id, qtyMilli: 1_000 },
      ],
    });
    expect(quote.status, JSON.stringify(quote.body)).toBe(201);
    const [oilLine, riceLine] = quote.body.data.lines;
    expect(oilLine).toMatchObject({ listUnitPricePaisa: 85_000, unitPricePaisa: 85_000 });
    expect(riceLine).toMatchObject({ listUnitPricePaisa: 180_000 });
    expect(quote.body.data).toMatchObject({ needsApproval: false, belowListPaisa: 0 });

    // A quantity break: 10 units and more at 820.
    const bulk = await post(world.owner.headers, `${B2B}/quotes`, {
      id: newId(),
      customerId: world.customerId,
      validUntil: addBusinessDays(today(), 7),
      lines: [{ variantId: world.oil.variant.id, qtyMilli: 10_000 }],
    });
    expect(bulk.body.data.lines[0].unitPricePaisa).toBe(82_000);

    // On hold: no new documents.
    await request(app)
      .patch(`${B2B}/customers/${world.customerId}`)
      .set(world.owner.headers)
      .send({ status: "on_hold" })
      .expect(200);
    const held = await post(world.owner.headers, `${B2B}/quotes`, {
      id: newId(),
      customerId: world.customerId,
      validUntil: addBusinessDays(today(), 7),
      lines: [{ variantId: world.oil.variant.id, qtyMilli: 1_000 }],
    });
    expect(held.body.error.details.rule).toBe("BUSINESS_CUSTOMER_INACTIVE");
  });
});

describe("quote → order → partial challans with tax invoices (B2B-03, 04, 05, 08)", () => {
  it("runs the exit-check flow end to end", async () => {
    const world = await scene();
    const { owner } = world;
    const quoteId = newId();
    const quote = await post(owner.headers, `${B2B}/quotes`, {
      id: quoteId,
      customerId: world.customerId,
      validUntil: addBusinessDays(today(), 10),
      lines: [
        // Below the company's 820 break: needs approval.
        { variantId: world.oil.variant.id, qtyMilli: 12_000, unitPricePaisa: 80_000 },
        { variantId: world.rice.variant.id, qtyMilli: 4_000 },
      ],
    });
    expect(quote.status, JSON.stringify(quote.body)).toBe(201);
    expect(quote.body.data).toMatchObject({
      status: "draft",
      needsApproval: true,
      belowListPaisa: 24_000,
      totalPaisa: 12 * 80_000 + 4 * 180_000,
    });
    // The rep cannot approve; sending before approval is refused.
    expect((await post(world.rep.headers, `${B2B}/quotes/${quoteId}/approve`)).status).toBe(403);
    expect(
      (await post(owner.headers, `${B2B}/quotes/${quoteId}/send`)).body.error.details.rule,
    ).toBe("APPROVAL_REQUIRED");
    await post(world.rep.headers, `${B2B}/quotes/${quoteId}/submit`).expect(200);
    const approved = await post(owner.headers, `${B2B}/quotes/${quoteId}/approve`);
    expect(approved.body.data).toMatchObject({ status: "draft", approvedBy: { id: owner.id } });
    await post(owner.headers, `${B2B}/quotes/${quoteId}/send`).expect(200);
    await post(owner.headers, `${B2B}/quotes/${quoteId}/accept`).expect(200);

    const orderId = newId();
    const converted = await post(owner.headers, `${B2B}/quotes/${quoteId}/convert`, {
      salesOrderId: orderId,
      customerRef: "PO-77",
    });
    expect(converted.status, JSON.stringify(converted.body)).toBe(201);
    expect(converted.body.data).toMatchObject({
      status: "confirmed",
      source: "quote",
      quote: { id: quoteId },
      customerRef: "PO-77",
    });
    // Idempotent.
    expect(
      (
        await post(owner.headers, `${B2B}/quotes/${quoteId}/convert`, {
          salesOrderId: orderId,
        })
      ).status,
    ).toBe(200);

    // First truck: 5 of the oil and all the rice.
    const oilBefore = await onHand(world.oil.variant.id, world.branch.id);
    const firstId = newId();
    const first = await post(owner.headers, `${B2B}/challans`, {
      id: firstId,
      salesOrderId: orderId,
      vehicleNo: "Dhaka Metro-Ta 11-2233",
      lines: [
        { variantId: world.oil.variant.id, qtyMilli: 5_000 },
        { variantId: world.rice.variant.id, qtyMilli: 4_000 },
      ],
    });
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    const goods = 5 * 80_000 + 4 * 180_000;
    expect(first.body.data).toMatchObject({
      status: "issued",
      legalName: "Rahman General Store",
      bin: "123456789",
      deliveryChargePaisa: 20_000,
      sale: { totalPaisa: goods + 20_000, dueDate: addBusinessDays(today(), 15) },
    });
    expect(await onHand(world.oil.variant.id, world.branch.id)).toBe(oilBefore - 5_000);
    const [sale] = await db.select().from(sales).where(eq(sales.id, first.body.data.sale.id));
    expect(sale).toMatchObject({ channel: "b2b", creditPaisa: goods + 20_000 });
    const [payment] = await db
      .select()
      .from(salePayments)
      .where(eq(salePayments.saleId, first.body.data.sale.id));
    expect(payment?.method).toBe("credit");
    const [invoice] = await db
      .select()
      .from(creditInvoices)
      .where(
        and(eq(creditInvoices.customerId, world.customerId), eq(creditInvoices.status, "open")),
      );
    expect(invoice?.amountPaisa).toBe(goods + 20_000);

    let order = await request(app).get(`${B2B}/sales-orders/${orderId}`).set(owner.headers);
    expect(order.body.data.status).toBe("partially_delivered");
    expect(order.body.data.lines[0]).toMatchObject({ deliveredMilli: 5_000, openMilli: 7_000 });

    // More than is open is refused.
    const over = await post(owner.headers, `${B2B}/challans`, {
      id: newId(),
      salesOrderId: orderId,
      lines: [{ variantId: world.oil.variant.id, qtyMilli: 8_000 }],
    });
    expect(over.body.error.details.rule).toBe("CHALLAN_EXCEEDS_ORDER");

    // Second truck: the rest.
    const second = await post(owner.headers, `${B2B}/challans`, {
      id: newId(),
      salesOrderId: orderId,
      lines: [{ variantId: world.oil.variant.id, qtyMilli: 7_000 }],
    });
    expect(second.status, JSON.stringify(second.body)).toBe(201);
    expect(second.body.data.sale.totalPaisa).toBe(7 * 80_000 + 20_000);
    expect(second.body.data.sale.invoiceNo).not.toBe(first.body.data.sale.invoiceNo);
    order = await request(app).get(`${B2B}/sales-orders/${orderId}`).set(owner.headers);
    expect(order.body.data).toMatchObject({
      status: "delivered",
      deliveredPaisa: 12 * 80_000 + 4 * 180_000,
    });
    expect(order.body.data.challans).toHaveLength(2);

    // Proof of delivery.
    const delivered = await post(owner.headers, `${B2B}/challans/${firstId}/deliver`, {
      receivedBy: "Mr Rahman",
      location: { lat: 24.75, lng: 90.4 },
    });
    expect(delivered.body.data).toMatchObject({ status: "delivered", receivedBy: "Mr Rahman" });
    expect(
      (await post(owner.headers, `${B2B}/challans/${firstId}/deliver`, { receivedBy: "x" })).status,
    ).toBe(409);

    const closed = await post(owner.headers, `${B2B}/sales-orders/${orderId}/close`);
    expect(closed.body.data.status).toBe("closed");
  });

  it("needs a credit account that allows B2B before goods leave", async () => {
    const world = await scene({ credit: false });
    const orderId = newId();
    const order = await post(world.owner.headers, `${B2B}/sales-orders`, {
      id: orderId,
      customerId: world.customerId,
      confirm: true,
      lines: [{ variantId: world.oil.variant.id, qtyMilli: 1_000 }],
    });
    expect(order.status, JSON.stringify(order.body)).toBe(201);
    const challan = await post(world.owner.headers, `${B2B}/challans`, {
      id: newId(),
      salesOrderId: orderId,
      lines: [{ variantId: world.oil.variant.id, qtyMilli: 1_000 }],
    });
    expect(challan.body.error.details.rule).toBe("B2B_CREDIT_REQUIRED");
  });

  it("keeps the company's terms: minimum order, delivery days, free delivery", async () => {
    const tomorrow = addBusinessDays(today(), 1);
    const weekday =
      BEAT_WEEKDAYS.find(
        (day) => BEAT_WEEKDAY_INDEX[day] === new Date(`${tomorrow}T00:00:00Z`).getUTCDay(),
      ) ?? "sat";
    const otherDay = BEAT_WEEKDAYS.find((day) => day !== weekday) ?? "sun";
    const world = await scene({
      terms: {
        minOrderPaisa: 200_000,
        deliveryWeekdays: [otherDay],
        freeDeliveryFromPaisa: 300_000,
      },
    });
    const small = await post(world.owner.headers, `${B2B}/sales-orders`, {
      id: newId(),
      customerId: world.customerId,
      confirm: true,
      lines: [{ variantId: world.oil.variant.id, qtyMilli: 1_000 }],
    });
    expect(small.body.error.details.rule).toBe("B2B_MIN_ORDER");
    const wrongDay = await post(world.owner.headers, `${B2B}/sales-orders`, {
      id: newId(),
      customerId: world.customerId,
      requestedDate: tomorrow,
      confirm: true,
      lines: [{ variantId: world.rice.variant.id, qtyMilli: 2_000 }],
    });
    expect(wrongDay.body.error.details.rule).toBe("B2B_DELIVERY_DAY");
    // A draft can be saved and confirmed later; over 3,000 the delivery is free.
    const orderId = newId();
    await post(world.owner.headers, `${B2B}/sales-orders`, {
      id: orderId,
      customerId: world.customerId,
      lines: [{ variantId: world.rice.variant.id, qtyMilli: 2_000 }],
    }).expect(201);
    await post(world.owner.headers, `${B2B}/sales-orders/${orderId}/confirm`).expect(200);
    const challan = await post(world.owner.headers, `${B2B}/challans`, {
      id: newId(),
      salesOrderId: orderId,
      lines: [{ variantId: world.rice.variant.id, qtyMilli: 1_000 }],
    });
    expect(challan.status, JSON.stringify(challan.body)).toBe(201);
    expect(challan.body.data).toMatchObject({
      deliveryChargePaisa: 0,
      sale: { totalPaisa: 180_000 },
    });
    // Goods have left: the order can no longer be cancelled, only closed.
    expect(
      (await post(world.owner.headers, `${B2B}/sales-orders/${orderId}/cancel`, { reason: "x" }))
        .status,
    ).toBe(409);
  });
});

describe("business portal (B2B-03, 07)", () => {
  it("buyers sign in, see company prices, order by code and the approver sends it", async () => {
    const world = await scene();
    const buyer = await addBuyer(world, "buyer");
    const approver = await addBuyer(world, "approver");

    const me = await request(app).get(`${PORTAL}/me`).set(buyer.headers);
    expect(me.status, JSON.stringify(me.body)).toBe(200);
    expect(me.body.data).toMatchObject({
      buyer: { role: "buyer" },
      company: { id: world.customerId },
    });

    const catalog = await request(app)
      .get(`${PORTAL}/catalog`)
      .query({ q: world.oil.variant.sku })
      .set(buyer.headers);
    expect(catalog.status, JSON.stringify(catalog.body)).toBe(200);
    expect(catalog.body.data[0]).toMatchObject({
      variantId: world.oil.variant.id,
      unitPricePaisa: 85_000,
      shelfPricePaisa: 90_000,
      inStock: true,
    });
    expect(catalog.body.data[0].breaks).toHaveLength(2);

    const sheet = await post(buyer.headers, `${PORTAL}/orders/sheet`, {
      csv: `code,qty\n${world.oil.variant.sku},2.5\nNOPE-1,1\n${world.rice.variant.sku},abc`,
    });
    expect(sheet.status, JSON.stringify(sheet.body)).toBe(200);
    expect(sheet.body.data.lines).toEqual([
      expect.objectContaining({ code: world.oil.variant.sku, qtyMilli: 2_500 }),
    ]);
    expect(sheet.body.data.problems.map((problem: { row: number }) => problem.row)).toEqual([3, 4]);

    const unknown = await post(buyer.headers, `${PORTAL}/orders`, {
      id: newId(),
      lines: [{ code: "NOPE-1", qtyMilli: 1_000 }],
    });
    expect(unknown.body.error.details.rule).toBe("B2B_UNKNOWN_PRODUCT");

    const orderId = newId();
    const placed = await post(buyer.headers, `${PORTAL}/orders`, {
      id: orderId,
      customerRef: "PO-9",
      lines: [
        { code: world.oil.variant.sku, qtyMilli: 3_000 },
        { code: world.oil.variant.sku, qtyMilli: 1_000 },
      ],
    });
    expect(placed.status, JSON.stringify(placed.body)).toBe(201);
    expect(placed.body.data).toMatchObject({ status: "draft", source: "portal" });
    expect(placed.body.data.lines[0]).toMatchObject({ qtyMilli: 4_000, unitPricePaisa: 85_000 });

    // A buyer cannot approve; the approver can.
    expect((await post(buyer.headers, `${PORTAL}/orders/${orderId}/approve`)).status).toBe(403);
    const sent = await post(approver.headers, `${PORTAL}/orders/${orderId}/approve`);
    expect(sent.status, JSON.stringify(sent.body)).toBe(200);
    expect(sent.body.data.status).toBe("confirmed");

    // The shop sees it; the buyer's order list shows only the company's orders.
    const list = await request(app).get(`${PORTAL}/orders`).set(buyer.headers);
    expect(list.body.data.map((row: { id: string }) => row.id)).toEqual([orderId]);

    // Reorder at today's prices.
    const again = await post(approver.headers, `${PORTAL}/orders/${orderId}/reorder`, {
      id: newId(),
    });
    expect(again.status, JSON.stringify(again.body)).toBe(201);
    expect(again.body.data).toMatchObject({
      status: "confirmed",
      notes: expect.stringContaining("Reorder"),
    });

    // Finance pages: the approver yes, a buyer no.
    expect((await request(app).get(`${PORTAL}/invoices`).set(buyer.headers)).status).toBe(403);
    expect((await request(app).get(`${PORTAL}/statement`).set(approver.headers)).status).toBe(200);

    // A retail shopper is no buyer.
    const retail = await shopper();
    expect((await request(app).get(`${PORTAL}/me`).set(retail)).status).toBe(403);
  });

  it("an approver answers a sent quote; drafts stay hidden", async () => {
    const world = await scene();
    const approver = await addBuyer(world, "approver");
    const quoteId = newId();
    await post(world.owner.headers, `${B2B}/quotes`, {
      id: quoteId,
      customerId: world.customerId,
      validUntil: addBusinessDays(today(), 3),
      lines: [{ variantId: world.rice.variant.id, qtyMilli: 5_000 }],
    }).expect(201);
    expect(
      (await request(app).get(`${PORTAL}/quotes/${quoteId}`).set(approver.headers)).status,
    ).toBe(404);
    await post(world.owner.headers, `${B2B}/quotes/${quoteId}/send`).expect(200);
    const accepted = await post(approver.headers, `${PORTAL}/quotes/${quoteId}/accept`);
    expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
    expect(accepted.body.data.status).toBe("accepted");
  });
});

describe("field sales (B2B-06)", () => {
  it("gives the rep today's beat with what each stop owes, and logs visits", async () => {
    const world = await scene();
    const weekday =
      BEAT_WEEKDAYS.find(
        (day) => BEAT_WEEKDAY_INDEX[day] === new Date(`${today()}T00:00:00Z`).getUTCDay(),
      ) ?? "sat";
    const beatId = newId();
    const beat = await post(world.owner.headers, `${B2B}/beats`, {
      id: beatId,
      name: "Sadar bazar",
      branchId: world.branch.id,
      salesRepId: world.rep.id,
      weekdays: [weekday],
      customerIds: [world.customerId],
    });
    expect(beat.status, JSON.stringify(beat.body)).toBe(201);
    expect(beat.body.data.customers[0]).toMatchObject({
      id: world.customerId,
      legalName: "Rahman General Store",
    });

    // The rep takes an order at the shop and it is delivered on credit.
    const orderId = newId();
    const order = await post(world.rep.headers, `${B2B}/field-orders`, {
      id: orderId,
      customerId: world.customerId,
      confirm: true,
      lines: [{ variantId: world.rice.variant.id, qtyMilli: 1_000 }],
    });
    expect(order.status, JSON.stringify(order.body)).toBe(201);
    expect(order.body.data).toMatchObject({ source: "field", salesRep: { id: world.rep.id } });
    await post(world.owner.headers, `${B2B}/challans`, {
      id: newId(),
      salesOrderId: orderId,
      lines: [{ variantId: world.rice.variant.id, qtyMilli: 1_000 }],
    }).expect(201);

    const day = await request(app).get(`${B2B}/field-day`).set(world.rep.headers);
    expect(day.status, JSON.stringify(day.body)).toBe(200);
    expect(day.body.data.beats[0].stops[0]).toMatchObject({
      customer: { id: world.customerId },
      outstandingPaisa: 200_000,
      overduePaisa: 0,
      visitedToday: false,
    });

    const visitId = newId();
    const visit = await post(world.rep.headers, `${B2B}/visits`, {
      id: visitId,
      customerId: world.customerId,
      beatId,
      outcome: "order",
      salesOrderId: orderId,
      location: { lat: 24.7501, lng: 90.4 },
    });
    expect(visit.status, JSON.stringify(visit.body)).toBe(201);
    expect(visit.body.data.distanceM).toBeGreaterThan(5);
    expect(visit.body.data.distanceM).toBeLessThan(20);
    const after = await request(app).get(`${B2B}/field-day`).set(world.rep.headers);
    expect(after.body.data.beats[0].stops[0]).toMatchObject({
      visitedToday: true,
      lastVisit: { outcome: "order" },
    });

    // Another rep sees neither the beat nor the visit.
    const other = await actor(
      { roles: ["sales_rep"], branchIds: [world.branch.id] },
      world.branch.id,
    );
    expect((await request(app).get(`${B2B}/beats/${beatId}`).set(other.headers)).status).toBe(404);
    const visits = await request(app).get(`${B2B}/visits`).set(other.headers);
    expect(visits.body.data).toEqual([]);
  });
});

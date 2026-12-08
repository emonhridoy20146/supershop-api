import { priceCart, type PosCatalogDto } from "@supershop/shared";
import { and, eq, sql } from "drizzle-orm";
import request from "supertest";
import { beforeAll, describe, expect, it } from "vitest";
import { db } from "../../db/client";
import { notifications, products, recalls, tickets } from "../../db/schema";
import { newId } from "../../lib/ids";
import { resetRateLimits } from "../../middleware/rate-limit";
import {
  buildCategory,
  buildProduct,
  buildTerminal,
  systemRole,
  uniquePhone,
} from "../../test/builders";
import { app, crmScene, newCustomer, sell } from "../crm/test-support";
import { actor, openStock } from "../inventory/doc-test-helpers";
import { insertTestVariant } from "../inventory/test-helpers";
import { api, scene, type Headers } from "../purchasing/test-support";
import { shopper } from "../store/test-support";
import { alertAuthorityNotices } from "./recalls.service";
import { alertBreaches } from "./tickets.service";

const post = (headers: Headers, path: string, body: object = {}) =>
  request(app).post(`/api/v1${path}`).set(headers).send(body);
const get = (headers: Headers, path: string) => request(app).get(`/api/v1${path}`).set(headers);

beforeAll(async () => {
  await systemRole(db, "cashier");
  await systemRole(db, "manager");
  await systemRole(db, "call_centre_agent");
  await systemRole(db, "customer");
});

describe("service tickets (SVC-01…03)", () => {
  it("runs a ticket from complaint to close, with timers, replies and linked actions", async () => {
    const world = await crmScene();
    const agent = await actor(
      { roles: ["call_centre_agent"], branchIds: [world.branch.id] },
      world.branch.id,
    );
    const tag = newId().slice(-6);
    const category = await buildCategory(db, { name: `Eggs ${tag}` });
    const eggs = await buildProduct(db, {
      name: `Eggs ${tag}`,
      categoryId: category.id,
      variant: { pricePaisa: 1_500 },
    });
    await openStock(app, world.owner.headers, [
      { variantId: eggs.variant.id, qtyMilli: 30_000, unitCostPaisa: 1_000 },
    ]);
    const customer = await newCustomer(world.owner.headers, { name: `Egg Buyer ${tag}` });
    const other = await newCustomer(world.owner.headers, { name: `Someone ${tag}` });
    const sale = await sell(world.cashier.headers, customer, eggs.variant.id, 12_000);
    const otherSale = await sell(world.cashier.headers, other, eggs.variant.id, 1_000);

    const id = newId();
    const opened = await post(agent.headers, "/tickets", {
      id,
      branchId: world.branch.id,
      customerId: customer,
      channel: "phone",
      category: "product_quality",
      priority: "high",
      subject: "Bad eggs",
      description: "Four of the dozen were rotten",
      saleId: sale.id,
      variantId: eggs.variant.id,
      batchNo: "E-1",
    });
    expect(opened.status, JSON.stringify(opened.body)).toBe(201);
    const ticket = opened.body.data;
    expect(ticket).toMatchObject({
      status: "open",
      priority: "high",
      customer: { id: customer },
      sale: { id: sale.id },
      variant: { id: eggs.variant.id },
      batchNo: "E-1",
    });
    // High priority: first reply within 8 hours, resolution within 48 (the defaults).
    const createdAt = Date.parse(ticket.createdAt);
    expect(Date.parse(ticket.sla.firstResponseDueAt) - createdAt).toBe(8 * 3_600_000);
    expect(Date.parse(ticket.sla.resolutionDueAt) - createdAt).toBe(48 * 3_600_000);
    expect((await post(agent.headers, "/tickets", { ...ticket, id })).status).toBe(400);

    // Linking another customer's receipt is refused.
    const wrong = await post(agent.headers, "/tickets", {
      id: newId(),
      branchId: world.branch.id,
      customerId: customer,
      channel: "counter",
      category: "refund",
      subject: "Refund",
      description: "Wrong receipt",
      saleId: otherSale.id,
    });
    expect(wrong.status).toBe(400);

    // A reply stops the first-reply timer and starts the work; a note does not.
    await post(agent.headers, `/tickets/${id}/messages`, {
      id: newId(),
      kind: "note",
      body: "Checked the batch: other complaints too",
    }).expect(200);
    const replied = await post(agent.headers, `/tickets/${id}/messages`, {
      id: newId(),
      kind: "reply",
      body: "Sorry — we will put the money in your wallet.",
    });
    expect(replied.body.data).toMatchObject({ status: "in_progress" });
    expect(replied.body.data.sla.firstRespondedAt).not.toBeNull();
    expect(replied.body.data.messages.map((m: { kind: string }) => m.kind)).toEqual([
      "note",
      "reply",
    ]);

    // Wallet credit within the goodwill limit (৳500); more needs wallet.adjust.
    const credit = await post(agent.headers, `/tickets/${id}/actions`, {
      id: newId(),
      type: "wallet_credit",
      amountPaisa: 30_000,
      note: "Four eggs and the trouble",
    });
    expect(credit.status, JSON.stringify(credit.body)).toBe(200);
    const wallet = await get(world.owner.headers, `/wallets/${customer}`);
    expect(wallet.body.data.balancePaisa).toBe(30_000);
    const tooMuch = await post(agent.headers, `/tickets/${id}/actions`, {
      id: newId(),
      type: "wallet_credit",
      amountPaisa: 30_000,
      note: "More",
    });
    expect(tooMuch.body.error.details).toMatchObject({
      rule: "GOODWILL_LIMIT",
      limitPaisa: 50_000,
      givenPaisa: 30_000,
    });
    const linked = await post(agent.headers, `/tickets/${id}/actions`, {
      id: newId(),
      type: "replacement_order",
      refType: "sale",
      refId: sale.id,
      note: "Fresh dozen given at the counter",
    });
    expect(linked.body.data.actions).toEqual([
      expect.objectContaining({ type: "wallet_credit", amountPaisa: 30_000 }),
      expect.objectContaining({ type: "replacement_order", refNumber: expect.any(String) }),
    ]);
    const theirs = await post(agent.headers, `/tickets/${id}/actions`, {
      id: newId(),
      type: "replacement_order",
      refType: "sale",
      refId: otherSale.id,
      note: "Wrong",
    });
    expect(theirs.status).toBe(400);

    // Waiting for the customer pauses the resolution clock; resolving needs a code.
    const due = Date.parse(linked.body.data.sla.resolutionDueAt);
    const waiting = await post(agent.headers, `/tickets/${id}/status`, {
      status: "waiting_customer",
    });
    expect(waiting.body.data.sla.pausedSince).not.toBeNull();
    const back = await post(agent.headers, `/tickets/${id}/status`, { status: "in_progress" });
    expect(back.body.data.sla.pausedSince).toBeNull();
    expect(Date.parse(back.body.data.sla.resolutionDueAt)).toBeGreaterThanOrEqual(due);
    expect(
      (await post(agent.headers, `/tickets/${id}/status`, { status: "resolved" })).status,
    ).toBe(400);
    const resolved = await post(agent.headers, `/tickets/${id}/status`, {
      status: "resolved",
      resolutionCode: "credited",
      note: "Credited ৳300",
    });
    expect(resolved.body.data).toMatchObject({
      status: "resolved",
      resolutionCode: "credited",
      resolutionNote: "Credited ৳300",
    });
    const closed = await post(agent.headers, `/tickets/${id}/status`, { status: "closed" });
    expect(closed.body.data.closedAt).not.toBeNull();
    const late = await post(agent.headers, `/tickets/${id}/messages`, {
      id: newId(),
      kind: "note",
      body: "Too late",
    });
    expect(late.status).toBe(409);

    // The customer page lists the customer's tickets (web 7.18).
    const mine = await get(agent.headers, `/tickets?customerId=${customer}`);
    expect(mine.body.data.map((row: { id: string }) => row.id)).toEqual([id]);
    expect(mine.body.meta.total).toBe(1);
    expect((await get(world.cashier.headers, "/tickets")).status).toBe(403);
  });

  it("lets a customer open a request from the web shop and write back", async () => {
    resetRateLimits();
    const world = await crmScene();
    // The request lands in the customer's home branch (or the first branch): the owner sees all.
    const agent = world.owner;
    const shopperHeaders = await shopper();
    const id = newId();
    const opened = await post(shopperHeaders, "/store/tickets", {
      id,
      category: "delivery",
      subject: "Late delivery",
      description: "My order came two hours late",
    });
    expect(opened.status, JSON.stringify(opened.body)).toBe(201);
    expect(opened.body.data).toMatchObject({ status: "open", messages: [] });

    await post(agent.headers, `/tickets/${id}/messages`, {
      id: newId(),
      kind: "note",
      body: "Rider was stuck in traffic",
    }).expect(200);
    await post(agent.headers, `/tickets/${id}/messages`, {
      id: newId(),
      kind: "reply",
      body: "Sorry! A coupon is on its way.",
    }).expect(200);
    await post(agent.headers, `/tickets/${id}/status`, {
      status: "resolved",
      resolutionCode: "explained",
    }).expect(200);

    // The customer sees replies but no internal notes, and a reply reopens the request.
    const seen = await get(shopperHeaders, `/store/tickets/${id}`);
    expect(seen.body.data.messages).toEqual([
      expect.objectContaining({ fromCustomer: false, body: "Sorry! A coupon is on its way." }),
    ]);
    const reopened = await post(shopperHeaders, `/store/tickets/${id}/messages`, {
      id: newId(),
      body: "No coupon yet",
    });
    expect(reopened.body.data.status).toBe("in_progress");
    const desk = await get(agent.headers, `/tickets/${id}`);
    expect(desk.body.data).toMatchObject({ reopenedCount: 1, channel: "storefront" });
    expect((await get(shopperHeaders, "/store/tickets")).body.meta.total).toBe(1);
    const stranger = await shopper();
    expect((await get(stranger, `/store/tickets/${id}`)).status).toBe(404);
  });
});

describe("ticket SLA watch (SVC-02)", () => {
  it("tells the assignee once when a ticket gets no reply in time", async () => {
    const world = await crmScene();
    const id = newId();
    await post(world.owner.headers, "/tickets", {
      id,
      branchId: world.branch.id,
      contactName: "Walk-in",
      contactPhone: "01711000000",
      channel: "counter",
      category: "complaint",
      subject: "Rude cashier",
      description: "Shouted at me",
      assignedTo: world.owner.id,
    }).expect(201);
    // Test set-up only: the ticket was opened a day ago.
    const dayAgo = new Date(Date.now() - 86_400_000);
    await db
      .update(tickets)
      .set({ firstResponseDueAt: dayAgo, resolutionDueAt: new Date(Date.now() + 3_600_000) })
      .where(eq(tickets.id, id));
    expect(await alertBreaches()).toBeGreaterThanOrEqual(1);
    const [row] = await db.select().from(tickets).where(eq(tickets.id, id));
    expect(row?.firstResponseBreachedAt).not.toBeNull();
    expect(row?.resolutionBreachedAt).toBeNull();
    const alerts = await db
      .select()
      .from(notifications)
      .where(
        and(eq(notifications.type, "ticket.sla"), sql`${notifications.data}->>'ticketId' = ${id}`),
      );
    expect(alerts).toHaveLength(1);
    await alertBreaches();
    const overdue = await get(world.owner.headers, "/tickets?queue=overdue");
    expect(overdue.body.data.map((ticket: { id: string }) => ticket.id)).toContain(id);
    const mine = await get(world.owner.headers, "/tickets?queue=mine");
    expect(mine.body.data[0].sla.firstResponseBreached).toBe(true);
  });
});

describe("product recall (SVC-05)", () => {
  it("blocks the batch at the till, finds its buyers and tells them", async () => {
    const world = await crmScene();
    const tag = newId().slice(-6);
    const category = await buildCategory(db, { name: `Ghee ${tag}` });
    const ghee = await buildProduct(db, {
      name: `Ghee ${tag}`,
      categoryId: category.id,
      variant: { pricePaisa: 90_000 },
    });
    await openStock(app, world.owner.headers, [
      { variantId: ghee.variant.id, qtyMilli: 2_000, unitCostPaisa: 70_000, batchNo: `G1-${tag}` },
    ]);
    const buyer = await newCustomer(world.owner.headers, {
      name: `Ghee Buyer ${tag}`,
      phone: uniquePhone(),
    });
    const first = await sell(world.cashier.headers, buyer, ghee.variant.id, 1_000);

    const id = newId();
    const recall = await post(world.owner.headers, "/recalls", {
      id,
      reason: "Adulterated with palm oil (BSTI notice)",
      severity: "serious",
      customerAction: "Do not use it; bring it back for a full refund.",
      items: [{ variantId: ghee.variant.id, batchNo: `G1-${tag}` }],
    });
    expect(recall.status, JSON.stringify(recall.body)).toBe(201);
    expect(recall.body.data).toMatchObject({
      status: "open",
      salesCount: 1,
      customersCount: 1,
      items: [
        expect.objectContaining({
          batchNo: `G1-${tag}`,
          soldQtyMilli: 1_000,
          onHand: [expect.objectContaining({ qtyMilli: 1_000 })],
        }),
      ],
    });

    // The till refuses the recalled batch.
    const blocked = await request(app)
      .post("/api/v1/sales")
      .set(world.cashier.headers)
      .send(await saleBody(world.cashier.headers, ghee.variant.id));
    expect(blocked.body.error.details).toMatchObject({ rule: "BATCH_RECALLED" });

    const buyers = await get(world.owner.headers, `/recalls/${id}/sales`);
    expect(buyers.body.data).toEqual([
      expect.objectContaining({
        sale: expect.objectContaining({ id: first.id }),
        customer: expect.objectContaining({ id: buyer }),
        qtyMilli: 1_000,
        notified: false,
      }),
    ]);
    const told = await post(world.owner.headers, `/recalls/${id}/notify`);
    expect(told.body.data).toEqual({ sent: 1, failed: 0, unreachable: 0, remaining: 0 });
    expect((await post(world.owner.headers, `/recalls/${id}/notify`)).body.data.sent).toBe(0);
    expect((await get(world.owner.headers, `/recalls/${id}`)).body.data.notifiedCount).toBe(1);
    expect((await post(world.cashier.headers, `/recalls/${id}/close`, { note: "x" })).status).toBe(
      403,
    );

    // SVC-08 (D-219): the regulator is due a notice within a day; managers hear once when late.
    const opened = recall.body.data;
    expect(opened).toMatchObject({
      authorityNotified: false,
      publicNoticeGiven: false,
      disclosures: [],
    });
    expect(Date.parse(opened.authorityNoticeDueAt) - Date.parse(opened.openedAt)).toBe(
      24 * 3_600_000,
    );
    // Test set-up only: the notice time has passed.
    await db
      .update(recalls)
      .set({ authorityNoticeDueAt: new Date(Date.now() - 60_000) })
      .where(eq(recalls.id, id));
    expect(await alertAuthorityNotices()).toBeGreaterThanOrEqual(1);
    await alertAuthorityNotices();
    const late = await db
      .select()
      .from(notifications)
      .where(
        and(
          eq(notifications.type, "recall.authority_overdue"),
          sql`${notifications.data}->>'recallId' = ${id}`,
        ),
      );
    expect(late).toHaveLength(1);

    // A recall closes only once the authority and the public have been told.
    const early = await post(world.owner.headers, `/recalls/${id}/close`, { note: "Done" });
    expect(early.status).toBe(422);
    expect(early.body.error.details).toMatchObject({
      rule: "RECALL_NOTICES_MISSING",
      missing: ["authority", "public"],
    });
    const authorityNotice = {
      id: newId(),
      kind: "authority",
      authority: "bsti",
      method: "letter",
      recipient: "BSTI, Dhaka",
      reference: `BSTI/${tag}`,
      madeAt: new Date().toISOString(),
      summary: "Batch recalled from all branches",
    };
    const told1 = await post(world.owner.headers, `/recalls/${id}/disclosures`, authorityNotice);
    expect(told1.status, JSON.stringify(told1.body)).toBe(200);
    expect(told1.body.data).toMatchObject({ authorityNotified: true, publicNoticeGiven: false });
    // The same id again changes nothing.
    await post(world.owner.headers, `/recalls/${id}/disclosures`, authorityNotice).expect(200);
    expect(
      (
        await post(world.owner.headers, `/recalls/${id}/disclosures`, {
          ...authorityNotice,
          id: newId(),
          madeAt: new Date(Date.now() + 3_600_000).toISOString(),
        })
      ).status,
    ).toBe(400);
    const told2 = await post(world.owner.headers, `/recalls/${id}/disclosures`, {
      id: newId(),
      kind: "public",
      channel: "in_store",
      recipient: "Notice boards of every branch",
      madeAt: new Date().toISOString(),
      summary: "Customers asked to return the batch",
    });
    expect(told2.body.data).toMatchObject({ authorityNotified: true, publicNoticeGiven: true });
    expect(told2.body.data.disclosures).toHaveLength(2);

    // Closing lifts the block.
    await post(world.owner.headers, `/recalls/${id}/close`, {
      note: "Supplier proved the batch clean",
    }).expect(200);
    const sold = await request(app)
      .post("/api/v1/sales")
      .set(world.cashier.headers)
      .send(await saleBody(world.cashier.headers, ghee.variant.id));
    expect(sold.status, JSON.stringify(sold.body)).toBe(201);
  });
});

async function saleBody(headers: Headers, variantId: string) {
  const catalog: PosCatalogDto = (await get(headers, "/pos/catalog")).body.data;
  const lines = [{ id: newId(), variantId, qtyMilli: 1_000 }];
  const priced = priceCart(
    {
      branchId: catalog.branchId,
      channel: "pos",
      at: new Date().toISOString(),
      customerId: null,
      lines,
      payments: [],
      couponCodes: [],
    },
    { items: catalog.items, promotions: catalog.promotions, coupons: [], customer: null },
    catalog.rules,
  );
  return {
    id: newId(),
    lines,
    payments: [{ method: "cash", amountPaisa: priced.totals.totalPaisa }],
    couponCodes: [],
    expectedTotalPaisa: priced.totals.totalPaisa,
  };
}

describe("warranty service (SVC-04)", () => {
  it("books a sold unit in, sends it to the supplier and gives back a replacement", async () => {
    resetRateLimits();
    const base = await scene();
    const till = await buildTerminal(db, { branchId: base.branch.id });
    await post(base.owner.headers, "/shifts", {
      id: newId(),
      terminalId: till.id,
      openingFloatPaisa: 100_000,
    }).expect(201);
    const phone = await insertTestVariant(db, { pricePaisa: 2_000_000 });
    await db
      .update(products)
      .set({ trackSerial: true, warrantyMonths: 12 })
      .where(eq(products.id, phone.productId));
    const tag = newId().slice(-8);
    const serialNo = `SN-${tag}`;
    const receiptId = newId();
    const receipt = await api.createReceipt(base.owner.headers, {
      id: receiptId,
      supplierId: base.supplier.id,
      supplierInvoiceNo: `INV-${tag}`,
      supplierInvoiceDate: "2026-11-20",
      lines: [{ variantId: phone.variantId, qtyMilli: 1000, costPaisa: 1_500_000 }],
    });
    await post(base.owner.headers, `/goods-receipts/${receiptId}/post`, {
      acknowledgeWarnings: true,
      serials: [{ itemId: receipt.body.data.lines[0].id as string, serialNos: [serialNo] }],
    }).expect(200);
    const body = await saleBody(base.owner.headers, phone.variantId);
    const sold = await post(base.owner.headers, "/sales", {
      ...body,
      lines: body.lines.map((line) => ({ ...line, serialNos: [serialNo] })),
    });
    expect(sold.status, JSON.stringify(sold.body)).toBe(201);

    const [unit] = (await get(base.owner.headers, `/warranty-services/check?serialNo=${serialNo}`))
      .body.data;
    expect(unit).toMatchObject({
      underWarranty: true,
      openJob: null,
      sale: { id: sold.body.data.id },
    });

    const jobId = newId();
    const booked = await post(base.owner.headers, "/warranty-services", {
      id: jobId,
      branchId: base.branch.id,
      serialId: unit.serial.id,
      fault: "Does not charge",
      accessories: "Charger, box",
    });
    expect(booked.status, JSON.stringify(booked.body)).toBe(201);
    expect(booked.body.data).toMatchObject({
      status: "received",
      underWarranty: true,
      chargePaisa: 0,
      supplier: { id: base.supplier.id },
    });
    const twice = await post(base.owner.headers, "/warranty-services", {
      id: newId(),
      branchId: base.branch.id,
      serialId: unit.serial.id,
      fault: "Again",
    });
    expect(twice.status).toBe(409);
    expect(
      (
        await post(base.owner.headers, `/warranty-services/${jobId}/status`, {
          status: "returned_to_customer",
        })
      ).status,
    ).toBe(409);
    await post(base.owner.headers, `/warranty-services/${jobId}/status`, {
      status: "sent_to_supplier",
    }).expect(200);
    const replaced = await post(base.owner.headers, `/warranty-services/${jobId}/status`, {
      status: "replaced",
      replacementSerialNo: `SN-${tag}-R`,
    });
    expect(replaced.status, JSON.stringify(replaced.body)).toBe(200);
    const done = await post(base.owner.headers, `/warranty-services/${jobId}/status`, {
      status: "returned_to_customer",
    });
    expect(done.body.data.events.map((event: { status: string }) => event.status)).toEqual([
      "received",
      "sent_to_supplier",
      "replaced",
      "returned_to_customer",
    ]);
    // The new unit carries the warranty on.
    const [fresh] = (await get(base.owner.headers, `/warranty-services/check?serialNo=SN-${tag}-R`))
      .body.data;
    expect(fresh).toMatchObject({
      underWarranty: true,
      warrantyUntil: unit.warrantyUntil,
      serial: { status: "sold" },
    });
  });
});

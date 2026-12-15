import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createHmac } from "node:crypto";
import { businessDateOf } from "@supershop/shared";
import { and, eq } from "drizzle-orm";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { db } from "../../db/client";
import { asns, barcodes, ediMessages, supplierInvoices } from "../../db/schema";
import { newId } from "../../lib/ids";
import { resetRateLimits } from "../../middleware/rate-limit";
import { systemRole } from "../../test/builders";
import { insertTestVariant } from "../inventory/test-helpers";
import { api, app, scene, staff } from "../purchasing/test-support";
import { testMobile } from "../supplier-portal/test-helpers";
import { deliverDue } from "./edi.service";

interface Received {
  readonly headers: IncomingHttpHeaders;
  readonly body: string;
}

let server: Server;
let baseUrl = "";
const received: Received[] = [];
let failNext = false;

beforeAll(async () => {
  await systemRole(db, "supplier");
  await systemRole(db, "purchaser");
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      received.push({ headers: req.headers, body: Buffer.concat(chunks).toString("utf8") });
      res.statusCode = failNext ? 503 : 200;
      failNext = false;
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
});
afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});
beforeEach(() => resetRateLimits());

const partnerId = "8841234500005";
const ourId = "8840000000001";
const bearer = (key: string) => ({ Authorization: `Bearer ${key}` });

async function world() {
  const shop = await scene();
  const rice = await insertTestVariant(db, { name: "Miniket rice 5 kg" });
  const dal = await insertTestVariant(db, { name: "Masoor dal 1 kg" });
  // Digits of a fresh id make a unique 13-digit code: "0190f0a0-…" gives "0190…".
  // https://regex101.com/?regex=%5CD&testString=0190f0a0-0000
  const gtin = `890${newId().replace(/\D/g, "").slice(-10)}`;
  await db.insert(barcodes).values({
    id: newId(),
    variantId: dal.variantId,
    code: gtin,
    kind: "ean13",
    isPrimary: true,
  });
  const user = await request(app)
    .post(`/api/v1/suppliers/${shop.supplier.id}/users`)
    .set(shop.owner.headers)
    .send({
      name: "Acme EDI",
      email: `edi-${newId().slice(-8)}@acme.example`,
      phone: testMobile(),
    });
  expect(user.status, JSON.stringify(user.body)).toBe(201);
  return { ...shop, rice, dal, gtin, ediUserId: String(user.body.data.user.id) };
}

async function approvedOrder(w: Awaited<ReturnType<typeof world>>) {
  const id = newId();
  await api
    .createOrder(w.owner.headers, {
      id,
      supplierId: w.supplier.id,
      lines: [
        { variantId: w.rice.variantId, qtyMilli: 24_000, costPaisa: 52_050 },
        { variantId: w.dal.variantId, qtyMilli: 10_000, costPaisa: 14_000 },
      ],
    })
    .expect(201);
  const approved = await api.approveOrder(w.approver.headers, id);
  expect(approved.status, JSON.stringify(approved.body)).toBe(200);
  return { id, number: String(approved.body.data.number) };
}

function interchange(ref: string, ...messages: string[][]): string {
  const body = messages.map((segments, index) => {
    const n = String(index + 1);
    return `UNH+${n}+${segments[0] ?? ""}'${segments.slice(1).join("'")}'UNT+${String(segments.length + 1)}+${n}'`;
  });
  return `UNB+UNOC:3+${partnerId}:14+${ourId}:14+261208:1030+${ref}'${body.join("")}UNZ+${String(messages.length)}+${ref}'`;
}

const inbox = (key: string, body: string | object) => {
  const call = request(app).post("/api/v1/edi-partner/inbox").set(bearer(key));
  return typeof body === "string"
    ? call.set("Content-Type", "application/edifact").send(body)
    : call.send(body);
};

describe("supplier EDI (SRM-12, D-213)", () => {
  it("exchanges order, response, despatch advice, receipt advice and invoice over EDIFACT", async () => {
    const w = await world();
    const created = await request(app).post("/api/v1/edi/connections").set(w.owner.headers).send({
      id: newId(),
      supplierId: w.supplier.id,
      actingUserId: w.ediUserId,
      format: "edifact",
      partnerId,
      ourId,
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const key = String(created.body.data.key);
    expect(key.startsWith("sse_")).toBe(true);
    expect(created.body.data.connection).toMatchObject({ mode: "pull", sendPrices: true });
    expect(
      JSON.stringify((await request(app).get("/api/v1/edi/connections").set(w.owner.headers)).body),
    ).not.toContain(key);
    // One connection a supplier.
    const again = await request(app).post("/api/v1/edi/connections").set(w.owner.headers).send({
      id: newId(),
      supplierId: w.supplier.id,
      actingUserId: w.ediUserId,
      format: "json",
      partnerId,
    });
    expect(again.status).toBe(409);

    // The approved order waits in the outbox for the supplier to pull.
    const order = await approvedOrder(w);
    const pulled = await request(app).get("/api/v1/edi-partner/outbox").set(bearer(key));
    expect(pulled.status, JSON.stringify(pulled.body)).toBe(200);
    expect(pulled.body.data).toHaveLength(1);
    const ordersMessage = pulled.body.data[0];
    expect(ordersMessage).toMatchObject({
      documentType: "order",
      format: "edifact",
      controlRef: "1",
    });
    expect(ordersMessage.payload).toContain(`UNB+UNOC:3+${ourId}:14+${partnerId}:14+`);
    expect(ordersMessage.payload).toContain(`BGM+220+${order.number}+9'`);
    expect(ordersMessage.payload).toContain(`LIN+2++${w.gtin}:SRV'`);
    expect(ordersMessage.payload).toContain("PRI+AAA:520.50'");
    await request(app)
      .post(`/api/v1/edi-partner/outbox/${String(ordersMessage.id)}/ack`)
      .set(bearer(key))
      .send({ reference: "ACK-1" })
      .expect(200);
    expect(
      (await request(app).get("/api/v1/edi-partner/outbox").set(bearer(key))).body.data,
    ).toHaveLength(0);

    // Order response (changes), despatch advice by GTIN, one interchange.
    const first = interchange(
      "500",
      [
        "ORDRSP:D:96A:UN:EAN005",
        "BGM+231+RSP-1+4",
        `RFF+ON:${order.number}`,
        "FTX+AAI+++Dal short",
        "LIN+2",
        "QTY+21:8",
      ],
      [
        "DESADV:D:96A:UN:EAN007",
        "BGM+351+DN-77+9",
        "DTM+132:202612110930:203",
        `RFF+ON:${order.number}`,
        "TDT+20++3+++++:::DHAKA-METRO-KA-1234",
        `LIN+1++${w.gtin}:SRV`,
        "QTY+12:8",
        "GIN+BX+B-55",
      ],
    );
    const taken = await inbox(key, first);
    expect(taken.status, JSON.stringify(taken.body)).toBe(200);
    expect(taken.body.data.results).toMatchObject([
      { controlRef: "500/1", documentType: "order_response", status: "accepted", duplicate: false },
      { controlRef: "500/2", documentType: "asn", status: "accepted", entity: { type: "asn" } },
    ]);
    const asnId = String(taken.body.data.results[1].entity.id);
    const [asn] = await db.select().from(asns).where(eq(asns.id, asnId));
    expect(asn).toMatchObject({ vehicleNo: "DHAKA-METRO-KA-1234", status: "submitted" });
    expect(asn?.note).toContain("EDI despatch advice DN-77");
    const po = await api.getOrder(w.owner.headers, order.id);
    expect(po.body.data.supplierResponse).toMatchObject({ response: "changes_proposed" });

    // The supplier's system retries the same interchange: nothing is done twice.
    const retried = await inbox(key, first);
    expect(
      retried.body.data.results.map((result: { duplicate: boolean }) => result.duplicate),
    ).toEqual([true, true]);
    expect((await db.select().from(asns).where(eq(asns.purchaseOrderId, order.id))).length).toBe(1);

    // Receiving sends receipt advice; the invoice names that receipt.
    const receiptId = newId();
    await api
      .createReceipt(w.owner.headers, {
        id: receiptId,
        supplierId: w.supplier.id,
        purchaseOrderId: order.id,
        lines: [{ variantId: w.dal.variantId, qtyMilli: 8_000, costPaisa: 14_000 }],
      })
      .expect(201);
    const posted = await api.postReceipt(w.owner.headers, receiptId, true);
    expect(posted.status, JSON.stringify(posted.body)).toBe(200);
    const receiptNumber = String(posted.body.data.number);
    const advice = (await request(app).get("/api/v1/edi-partner/outbox").set(bearer(key))).body
      .data;
    expect(advice).toMatchObject([{ documentType: "receipt_advice" }]);
    expect(advice[0].payload).toContain(`BGM+632+${receiptNumber}+9'`);
    expect(advice[0].payload).toContain("QTY+194:8'");
    expect(advice[0].payload).toContain("RFF+LI:2'");

    const invoice = (ref: string, total: string) =>
      interchange(ref, [
        "INVOIC:D:96A:UN:EAN008",
        "BGM+380+INV-9+9",
        `DTM+137:${businessDateOf(new Date()).replaceAll("-", "")}:102`,
        `RFF+ON:${order.number}`,
        `RFF+ALO:${receiptNumber}`,
        "FTX+TXD+++M63-0042",
        "UNS+S",
        "MOA+125:1120.00",
        "MOA+124:0.00",
        `MOA+77:${total}`,
      ]);
    const wrong = await inbox(key, invoice("501", "1200.00"));
    expect(wrong.body.data.results).toMatchObject([
      { status: "rejected", error: expect.stringContaining("MOA+77") },
    ]);
    const billed = await inbox(key, invoice("502", "1120.00"));
    expect(billed.body.data.results).toMatchObject([
      { status: "accepted", entity: { type: "supplier_invoice", number: "INV-9" } },
    ]);
    const [stored] = await db
      .select()
      .from(supplierInvoices)
      .where(eq(supplierInvoices.id, String(billed.body.data.results[0].entity.id)));
    expect(stored).toMatchObject({
      source: "edi",
      status: "submitted",
      subtotalPaisa: 112_000,
      mushakNo: "M63-0042",
    });

    // The shop sees every document, exactly as exchanged, rejected ones with the reason.
    const log = await request(app)
      .get(`/api/v1/edi/messages?supplierId=${w.supplier.id}&sort=createdAt`)
      .set(w.owner.headers);
    expect(log.status, JSON.stringify(log.body)).toBe(200);
    expect(
      log.body.data.map((message: { documentType: string; status: string }) => [
        message.documentType,
        message.status,
      ]),
    ).toEqual([
      ["order", "acknowledged"],
      ["order_response", "accepted"],
      ["asn", "accepted"],
      ["receipt_advice", "delivered"],
      ["invoice", "rejected"],
      ["invoice", "accepted"],
    ]);
    const detail = await request(app)
      .get(`/api/v1/edi/messages/${String(log.body.data[4].id)}`)
      .set(w.owner.headers);
    expect(detail.body.data.payload).toContain("MOA+77:1200.00");
    // Search: messages by interchange reference, connections by supplier code or partner id.
    const ref = String(log.body.data[1].controlRef);
    const byRef = await request(app)
      .get(`/api/v1/edi/messages?supplierId=${w.supplier.id}&q=${encodeURIComponent(ref)}`)
      .set(w.owner.headers);
    expect(byRef.status, JSON.stringify(byRef.body)).toBe(200);
    expect(byRef.body.data.map((message: { controlRef: string }) => message.controlRef)).toEqual([
      ref,
    ]);
    const searchConnections = async (q: string) =>
      (
        await request(app)
          .get(`/api/v1/edi/connections?supplierId=${w.supplier.id}&q=${encodeURIComponent(q)}`)
          .set(w.owner.headers)
      ).body.meta.total as number;
    expect(await searchConnections(w.supplier.code.toLowerCase())).toBe(1);
    expect(await searchConnections(partnerId.slice(2, 9))).toBe(1);
    expect(await searchConnections("no-such-partner")).toBe(0);
    // A purchaser sees the log but cannot set up connections.
    const purchaser = await staff(w.branch.id, ["supplier.view", "supplier.edi.view"]);
    expect((await request(app).get("/api/v1/edi/messages").set(purchaser.headers)).status).toBe(
      200,
    );
    expect(
      (
        await request(app)
          .post(`/api/v1/edi/connections/${String(created.body.data.connection.id)}/rotate-key`)
          .set(purchaser.headers)
          .send({})
      ).status,
    ).toBe(403);
  });

  it("checks the key, the sender and the user's portal rights", async () => {
    const w = await world();
    const connectionId = newId();
    const created = await request(app).post("/api/v1/edi/connections").set(w.owner.headers).send({
      id: connectionId,
      supplierId: w.supplier.id,
      actingUserId: w.ediUserId,
      format: "edifact",
      partnerId,
      ourId,
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const key = String(created.body.data.key);
    expect(
      (
        await request(app)
          .get("/api/v1/edi-partner/outbox")
          .set(bearer(`${key.slice(0, -1)}${key.endsWith("x") ? "y" : "x"}`))
      ).status,
    ).toBe(401);
    expect((await request(app).get("/api/v1/edi-partner/outbox")).status).toBe(401);
    // The EDI key does not open the shop's own API.
    expect((await request(app).get("/api/v1/edi/connections").set(bearer(key))).status).toBe(401);

    const order = await approvedOrder(w);
    const notOurs = interchange("9", [
      "ORDRSP:D:96A:UN:EAN005",
      "BGM+231+R+29",
      "RFF+ON:PO-NOT-OURS",
      "LIN+1",
    ]);
    expect((await inbox(key, notOurs)).body.data.results).toMatchObject([
      { status: "rejected", error: expect.stringContaining("PO-NOT-OURS") },
    ]);
    const spoofed = interchange("10", [
      "ORDRSP:D:96A:UN:EAN005",
      "BGM+231+R+29",
      `RFF+ON:${order.number}`,
    ]).replace(`UNB+UNOC:3+${partnerId}`, "UNB+UNOC:3+SOMEONE");
    expect((await inbox(key, spoofed)).body.data.results).toMatchObject([
      { documentType: null, status: "rejected", error: expect.stringContaining("sender") },
    ]);

    // Rotating the key retires the old one; switching off needs a reason and stops the key.
    const rotated = await request(app)
      .post(`/api/v1/edi/connections/${connectionId}/rotate-key`)
      .set(w.owner.headers)
      .send({});
    expect(rotated.status).toBe(200);
    expect((await request(app).get("/api/v1/edi-partner/outbox").set(bearer(key))).status).toBe(
      401,
    );
    const newKey = String(rotated.body.data.key);
    expect((await request(app).get("/api/v1/edi-partner/outbox").set(bearer(newKey))).status).toBe(
      200,
    );
    expect(
      (
        await request(app)
          .patch(`/api/v1/edi/connections/${connectionId}`)
          .set(w.owner.headers)
          .send({ isActive: false })
      ).status,
    ).toBe(400);
    await request(app)
      .patch(`/api/v1/edi/connections/${connectionId}`)
      .set(w.owner.headers)
      .send({ isActive: false, reason: "Contract ended" })
      .expect(200);
    expect((await request(app).get("/api/v1/edi-partner/outbox").set(bearer(newKey))).status).toBe(
      401,
    );
  });

  it("pushes JSON orders signed, retries a failure, and takes JSON despatch advice", async () => {
    const w = await world();
    const connectionId = newId();
    const created = await request(app)
      .post("/api/v1/edi/connections")
      .set(w.owner.headers)
      .send({
        id: connectionId,
        supplierId: w.supplier.id,
        actingUserId: w.ediUserId,
        format: "json",
        partnerId,
        outboundUrl: `${baseUrl}/edi/${connectionId}`,
        sendPrices: false,
      });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const { key, signingSecret } = created.body.data as { key: string; signingSecret: string };
    const order = await approvedOrder(w);
    const [message] = await db
      .select()
      .from(ediMessages)
      .where(and(eq(ediMessages.connectionId, connectionId), eq(ediMessages.direction, "out")));
    if (!message) throw new Error("no outbound message");

    failNext = true;
    expect(await deliverDue({ onlyId: message.id })).toEqual({
      delivered: 0,
      failed: 1,
      gaveUp: 0,
    });
    // Due again later; forced now for the test.
    await db
      .update(ediMessages)
      .set({ nextAttemptAt: new Date() })
      .where(eq(ediMessages.id, message.id));
    const before = received.length;
    expect(await deliverDue({ onlyId: message.id })).toEqual({
      delivered: 1,
      failed: 0,
      gaveUp: 0,
    });
    const sent = received.slice(before).at(-1);
    if (!sent) throw new Error("nothing pushed");
    expect(sent.headers["content-type"]).toBe("application/json");
    expect(sent.headers["x-supershop-event"]).toBe("edi.order");
    const timestamp = String(sent.headers["x-supershop-timestamp"]);
    const expected = createHmac("sha256", signingSecret)
      .update(`${timestamp}.${sent.body}`)
      .digest("hex");
    expect(sent.headers["x-supershop-signature"]).toBe(`v1=${expected}`);
    const document = JSON.parse(sent.body) as {
      orderNumber: string;
      lines: object[];
      totalPaisa?: number;
    };
    expect(document.orderNumber).toBe(order.number);
    // Prices are not shared on this connection.
    expect(document.totalPaisa).toBeUndefined();
    expect(document.lines[0]).not.toHaveProperty("costPaisa");

    const asn = await inbox(key, {
      type: "asn",
      ref: "J-1",
      despatchNo: "DN-9",
      orderNumber: order.number,
      lines: [{ lineNo: 1, qtyMilli: 24_000 }],
    });
    expect(asn.body.data.results).toMatchObject([{ status: "accepted", entity: { type: "asn" } }]);
    // Asking to ship more than is open is refused by the portal's own rule.
    const over = await inbox(key, {
      type: "asn",
      ref: "J-2",
      despatchNo: "DN-10",
      orderNumber: order.number,
      lines: [{ lineNo: 1, qtyMilli: 1_000 }],
    });
    expect(over.body.data.results).toMatchObject([
      { status: "rejected", error: expect.stringContaining("still to send") },
    ]);
    // EDIFACT sent to a JSON connection is refused with the reason.
    const wrongFormat = await inbox(key, "UNB+UNOC:3+X'");
    expect(wrongFormat.body.data.results).toMatchObject([
      { status: "rejected", error: expect.stringContaining("JSON") },
    ]);
  });
});

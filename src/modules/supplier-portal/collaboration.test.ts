import { addBusinessDays, businessDateOf } from "@supershop/shared";
import { sql } from "drizzle-orm";
import request from "supertest";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { db } from "../../db/client";
import { newId } from "../../lib/ids";
import { systemContext } from "../../lib/request-context";
import { resetRateLimits } from "../../middleware/rate-limit";
import { buildSupplier, systemRole } from "../../test/builders";
import { insertTestVariant } from "../inventory/test-helpers";
import { remindExpiring } from "../procurement/supplier-documents.service";
import { api, app, scene, type Headers } from "../purchasing/test-support";

const ORIGIN = { Origin: "http://localhost:3000" };
const PASSWORD = "Delivery-van-2026!";
const PDF = Buffer.from("%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n", "latin1");

beforeAll(async () => {
  await systemRole(db, "supplier");
});
beforeEach(() => resetRateLimits());

const post = (headers: Headers, path: string, body: object = {}) =>
  request(app).post(`/api/v1${path}`).set(headers).send(body);
const get = (headers: Headers, path: string) => request(app).get(`/api/v1${path}`).set(headers);

async function supplierUser(ownerHeaders: Headers, supplierId: string): Promise<Headers> {
  const email = `sales-${newId().slice(-8)}@supplier.example`;
  const created = await post(ownerHeaders, `/suppliers/${supplierId}/users`, {
    name: "Karim Sales",
    email,
  });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const login = await request(app)
    .post("/api/v1/auth/login")
    .send({
      identifier: email,
      password: created.body.data.temporaryPassword,
      audience: "supplier",
    });
  const headers = { Cookie: String(login.headers["set-cookie"]).split(";")[0] ?? "", ...ORIGIN };
  if (login.body.data.user.mustChangePassword) {
    await post(headers, "/auth/password", {
      currentPassword: created.body.data.temporaryPassword,
      newPassword: PASSWORD,
    });
  }
  return headers;
}

async function world() {
  const base = await scene();
  const other = await buildSupplier(db);
  const rice = await insertTestVariant(db, { pricePaisa: 15_000 });
  const oil = await insertTestVariant(db, { pricePaisa: 25_000 });
  const order = {
    id: newId(),
    supplierId: base.supplier.id,
    lines: [
      { variantId: rice.variantId, qtyMilli: 20_000, costPaisa: 10_000 },
      { variantId: oil.variantId, qtyMilli: 6000, costPaisa: 18_000 },
    ],
  };
  expect((await api.createOrder(base.owner.headers, order)).status).toBe(201);
  const approved = await api.approveOrder(base.approver.headers, order.id);
  expect(approved.status).toBe(200);
  const otherOrder = {
    id: newId(),
    supplierId: other.id,
    lines: [{ variantId: rice.variantId, qtyMilli: 5000, costPaisa: 9000 }],
  };
  await api.createOrder(base.owner.headers, otherOrder);
  await api.approveOrder(base.approver.headers, otherOrder.id);
  const portal = await supplierUser(base.owner.headers, base.supplier.id);
  const otherPortal = await supplierUser(base.owner.headers, other.id);
  return {
    ...base,
    other,
    rice,
    oil,
    order,
    lines: approved.body.data.lines,
    otherOrder,
    portal,
    otherPortal,
  };
}

describe("supplier answers purchase orders (SRM-08)", () => {
  it("confirms, declines or proposes changes that staff see on the order", async () => {
    const { portal, otherPortal, owner, order, lines, otherOrder } = await world();
    const declined = await post(portal, `/supplier-portal/purchase-orders/${order.id}/respond`, {
      response: "declined",
    });
    expect(declined.status).toBe(400);
    const proposed = await post(portal, `/supplier-portal/purchase-orders/${order.id}/respond`, {
      response: "changes_proposed",
      note: "Oil price rose this week; rice only 15 kg in stock",
      expectedDate: addBusinessDays(businessDateOf(new Date()), 5),
      lines: [
        { itemId: lines[0].id, qtyMilli: 15_000 },
        { itemId: lines[1].id, costPaisa: 19_500 },
      ],
    });
    expect(proposed.status, JSON.stringify(proposed.body)).toBe(200);
    expect(proposed.body.data.supplierResponse).toMatchObject({
      response: "changes_proposed",
      proposal: {
        lines: [
          { lineNo: 1, qtyMilli: 15_000, costPaisa: null },
          { lineNo: 2, costPaisa: 19_500 },
        ],
      },
    });
    expect(proposed.body.data.lineIds).toEqual([lines[0].id, lines[1].id]);
    const staffView = await api.getOrder(owner.headers, order.id);
    expect(staffView.body.data.supplierResponse).toMatchObject({
      response: "changes_proposed",
      note: "Oil price rose this week; rice only 15 kg in stock",
      respondedBy: "Karim Sales",
    });
    const notified = await db.execute<{ n: number }>(
      sql`select count(*)::int as n from notifications where type = 'purchase_order.changes_proposed'`,
    );
    expect(notified.rows[0]?.n).toBeGreaterThanOrEqual(1);
    // Answering again replaces the answer; another supplier's order is not found.
    const confirmed = await post(portal, `/supplier-portal/purchase-orders/${order.id}/respond`, {
      response: "confirmed",
    });
    expect(confirmed.body.data.supplierResponse).toMatchObject({
      response: "confirmed",
      proposal: null,
    });
    expect(
      (
        await post(otherPortal, `/supplier-portal/purchase-orders/${order.id}/respond`, {
          response: "confirmed",
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await post(portal, `/supplier-portal/purchase-orders/${otherOrder.id}/respond`, {
          response: "confirmed",
        })
      ).status,
    ).toBe(404);
  });
});

describe("advance shipping notices (SRM-07)", () => {
  it("are sent against open lines, received as a draft receipt, and marked received on posting", async () => {
    const { portal, otherPortal, owner, order, lines, branch, supplier } = await world();
    const asn = (id: string, qtyMilli: number) =>
      post(portal, "/supplier-portal/asns", {
        id,
        purchaseOrderId: order.id,
        expectedAt: new Date(Date.now() + 86_400_000).toISOString(),
        vehicleNo: "DHAKA METRO TA 11-2233",
        lines: [
          {
            purchaseOrderItemId: lines[0].id,
            qtyMilli,
            batchNo: "R-0412",
            expiryDate: "2027-06-30",
          },
        ],
      });
    const tooMuch = await asn(newId(), 21_000);
    expect(tooMuch.body.error.details).toMatchObject({
      rule: "ASN_QTY_EXCEEDED",
      openMilli: 20_000,
    });
    const first = newId();
    const sent = await asn(first, 12_000);
    expect(sent.status, JSON.stringify(sent.body)).toBe(201);
    expect(sent.body.data).toMatchObject({
      status: "submitted",
      purchaseOrder: { id: order.id },
      branch: { id: branch.id },
    });
    expect(sent.body.data.number).toMatch(/^ASN/);
    // What is already on its way counts against the line.
    expect((await asn(newId(), 9000)).body.error.details).toMatchObject({ openMilli: 8000 });
    expect((await get(otherPortal, `/supplier-portal/asns/${first}`)).status).toBe(404);
    expect((await get(otherPortal, "/supplier-portal/asns")).body.data).toEqual([]);

    const staffList = await get(owner.headers, `/asns?supplierId=${supplier.id}&status=submitted`);
    expect(staffList.body.data.map((row: { id: string }) => row.id)).toEqual([first]);
    const grnId = newId();
    const received = await post(owner.headers, `/asns/${first}/receive`, {
      goodsReceiptId: grnId,
      supplierInvoiceNo: "INV-ASN-1",
    });
    expect(received.status, JSON.stringify(received.body)).toBe(201);
    expect(received.body.data).toMatchObject({
      id: grnId,
      status: "draft",
      purchaseOrder: { id: order.id },
    });
    expect(received.body.data.lines[0]).toMatchObject({
      qtyMilli: 12_000,
      costPaisa: 10_000,
      batchNo: "R-0412",
      expiryDate: "2027-06-30",
    });
    expect(
      (await post(portal, `/supplier-portal/asns/${first}/cancel`, { reason: "x" })).status,
    ).toBe(409);
    expect((await api.postReceipt(owner.headers, grnId, true)).status).toBe(200);
    const after = await get(portal, `/supplier-portal/asns/${first}`);
    expect(after.body.data).toMatchObject({ status: "received", goodsReceipt: { id: grnId } });

    const second = newId();
    await asn(second, 3000);
    const cancelled = await post(portal, `/supplier-portal/asns/${second}/cancel`, {
      reason: "Lorry broke down",
    });
    expect(cancelled.body.data.status).toBe("cancelled");
  });
});

describe("supplier documents (SRM-10)", () => {
  it("are uploaded by the supplier or staff, read only by their supplier, and expiry reminded once", async () => {
    const { portal, otherPortal, owner, supplier } = await world();
    const upload = async (headers: Headers) => {
      const res = await request(app)
        .post("/api/v1/files")
        .set(headers)
        .field("purpose", "supplier_document")
        .attach("file", PDF, { filename: "licence.pdf", contentType: "application/pdf" });
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      return res.body.data.id as string;
    };
    const today = businessDateOf(new Date());
    const soon = addBusinessDays(today, 10);
    const id = newId();
    const added = await post(portal, "/supplier-portal/documents", {
      id,
      type: "trade_licence",
      title: "Trade licence 2026-27",
      fileId: await upload(portal),
      issuedOn: addBusinessDays(today, -300),
      expiresOn: soon,
    });
    expect(added.status, JSON.stringify(added.body)).toBe(201);
    expect(added.body.data).toMatchObject({
      state: "expiring",
      daysToExpiry: 10,
      uploadedBySupplier: true,
    });
    const content = await get(portal, `/supplier-portal/documents/${id}/content`);
    expect(content.status).toBe(200);
    expect((content.body as Buffer).subarray(0, 5).toString()).toBe("%PDF-");
    expect((await get(otherPortal, `/supplier-portal/documents/${id}`)).status).toBe(404);
    expect((await get(otherPortal, `/supplier-portal/documents/${id}/content`)).status).toBe(404);

    const staffAdded = await post(owner.headers, `/supplier-documents/suppliers/${supplier.id}`, {
      id: newId(),
      type: "agreement",
      title: "Supply agreement",
      fileId: await upload(owner.headers),
      expiresOn: addBusinessDays(today, -1),
    });
    expect(staffAdded.body.data).toMatchObject({ state: "expired", uploadedBySupplier: false });
    const listed = await get(owner.headers, `/supplier-documents?supplierId=${supplier.id}`);
    expect(listed.body.data).toHaveLength(2);
    const portalList = await get(portal, "/supplier-portal/documents?state=expired");
    expect(portalList.body.data.map((row: { title: string }) => row.title)).toEqual([
      "Supply agreement",
    ]);

    const first = await remindExpiring(systemContext("test"));
    expect(first.notified).toBe(4);
    expect((await remindExpiring(systemContext("test"))).notified).toBe(0);
    const withdrawn = await post(portal, `/supplier-portal/documents/${id}/withdraw`, {
      reason: "Renewed",
    });
    expect(withdrawn.body.data.isActive).toBe(false);
  });
});

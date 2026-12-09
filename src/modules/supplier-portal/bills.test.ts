import { businessDateOf } from "@supershop/shared";
import { eq } from "drizzle-orm";
import request from "supertest";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { db } from "../../db/client";
import { goodsReceiptItems, qualityChecks, suppliers } from "../../db/schema";
import { newId } from "../../lib/ids";
import { resetRateLimits } from "../../middleware/rate-limit";
import { buildSupplier, systemRole } from "../../test/builders";
import { insertTestVariant } from "../inventory/test-helpers";
import { api, app, scene, staff, type Headers } from "../purchasing/test-support";
import { supplierUser } from "./test-helpers";

beforeAll(async () => {
  await systemRole(db, "supplier");
});
beforeEach(() => resetRateLimits());

const portalGet = (headers: Headers, path: string) =>
  request(app).get(`/api/v1/supplier-portal${path}`).set(headers);
const portalPost = (headers: Headers, path: string, body: object = {}) =>
  request(app).post(`/api/v1/supplier-portal${path}`).set(headers).send(body);
const get = (headers: Headers, path: string) => request(app).get(`/api/v1${path}`).set(headers);
const post = (headers: Headers, path: string, body: object = {}) =>
  request(app).post(`/api/v1${path}`).set(headers).send(body);

async function receive(
  headers: Headers,
  supplierId: string,
  orderId: string,
  variantId: string,
  qtyMilli: number,
  costPaisa: number,
) {
  const id = newId();
  const created = await api.createReceipt(headers, {
    id,
    supplierId,
    purchaseOrderId: orderId,
    lines: [{ variantId, qtyMilli, costPaisa }],
  });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const posted = await api.postReceipt(headers, id, true);
  expect(posted.status, JSON.stringify(posted.body)).toBe(200);
  return { id, number: posted.body.data.number as string };
}

describe("supplier bills, invoices and receiving outcome (SUP-07, SUP-08, SUP-17)", () => {
  it("matches order, receipt and invoice, ages the bills, and shows the receiving outcome", async () => {
    const { owner, approver, branch, supplier } = await scene();
    await db.update(suppliers).set({ paymentTermsDays: 30 }).where(eq(suppliers.id, supplier.id));
    const rice = await insertTestVariant(db, { name: "Miniket rice", saleType: "weight" });
    const orderId = newId();
    await api
      .createOrder(owner.headers, {
        id: orderId,
        supplierId: supplier.id,
        lines: [{ variantId: rice.variantId, qtyMilli: 20_000, costPaisa: 10_000 }],
      })
      .expect(201);
    await api.approveOrder(approver.headers, orderId).expect(200);

    // 10 kg at the order cost, then 10 kg at ৳105 (5 % dearer than ordered).
    const first = await receive(
      owner.headers,
      supplier.id,
      orderId,
      rice.variantId,
      10_000,
      10_000,
    );
    const second = await receive(
      owner.headers,
      supplier.id,
      orderId,
      rice.variantId,
      10_000,
      10_500,
    );
    const portal = await supplierUser(owner.headers, supplier.id);

    const bills = async () => (await portalGet(portal, "/bills?sort=businessDate")).body.data;
    const before = await bills();
    expect(before).toHaveLength(2);
    expect(before[0]).toMatchObject({
      goodsReceipt: { id: first.id },
      totalPaisa: 100_000,
      openPaisa: 100_000,
      bucket: "not_due",
      dueDate: expect.any(String),
      match: { status: "invoice_missing", issues: ["invoice_missing"] },
      invoice: null,
      scheduled: null,
    });
    expect(before[0].expectedPaymentDate).toBe(before[0].dueDate);
    expect(before[1].match).toEqual({
      status: "variance",
      issues: ["price_above_order", "invoice_missing"],
    });
    expect(before[1].expectedPaymentDate).toBeNull();

    // SUP-17: the supplier sends its invoice; a second one for the same receipt is refused.
    const invoiceId = newId();
    const sent = await portalPost(portal, "/invoices", {
      id: invoiceId,
      goodsReceiptId: first.id,
      invoiceNo: "RM-2026-0412",
      invoiceDate: businessDateOf(new Date()),
      subtotalPaisa: 100_000,
      vatPaisa: 0,
    });
    expect(sent.status, JSON.stringify(sent.body)).toBe(201);
    expect(sent.body.data).toMatchObject({
      status: "submitted",
      source: "portal",
      totalPaisa: 100_000,
      differencePaisa: 0,
      decidedBy: null,
    });
    const twice = await portalPost(portal, "/invoices", {
      id: newId(),
      goodsReceiptId: first.id,
      invoiceNo: "RM-2026-0413",
      invoiceDate: businessDateOf(new Date()),
      subtotalPaisa: 100_000,
      vatPaisa: 0,
    });
    expect(twice.body.error.details.rule).toBe("SUPPLIER_INVOICE_STATE");
    const sameNumber = await portalPost(portal, "/invoices", {
      id: newId(),
      goodsReceiptId: second.id,
      invoiceNo: "rm-2026-0412",
      invoiceDate: businessDateOf(new Date()),
      subtotalPaisa: 105_000,
      vatPaisa: 0,
    });
    expect(sameNumber.body.error.details[0].path).toBe("invoiceNo");
    // Invoiced ৳20 more than received on the second bill.
    const over = await portalPost(portal, "/invoices", {
      id: newId(),
      goodsReceiptId: second.id,
      invoiceNo: "RM-2026-0414",
      invoiceDate: businessDateOf(new Date()),
      subtotalPaisa: 107_000,
      vatPaisa: 0,
    });
    expect(over.body.data.differencePaisa).toBe(2_000);

    const after = await bills();
    expect(after[0].match).toEqual({ status: "matched", issues: [] });
    expect(after[0].invoice).toMatchObject({ id: invoiceId, status: "submitted" });
    expect(after[1].match.issues).toEqual(["price_above_order", "invoice_amount"]);

    // Staff see it, dispute the second, accept the first; the supplier withdraws the disputed one.
    const listed = await get(owner.headers, `/supplier-invoices?supplierId=${supplier.id}`);
    expect(listed.body.meta.total).toBe(2);
    // q (8.E2 follow-up): the invoice number, or the supplier's code or name, in any case.
    const byNumber = await get(owner.headers, "/supplier-invoices?q=rm-2026-0414");
    expect(byNumber.body.data.map((row: { invoiceNo: string }) => row.invoiceNo)).toEqual([
      "RM-2026-0414",
    ]);
    const byCode = await get(
      owner.headers,
      `/supplier-invoices?supplierId=${supplier.id}&q=${supplier.code.toLowerCase()}`,
    );
    expect(byCode.body.meta.total).toBe(2);
    const byName = await get(
      owner.headers,
      `/supplier-invoices?supplierId=${supplier.id}&q=${encodeURIComponent(supplier.name.slice(1).toUpperCase())}`,
    );
    expect(byName.body.meta.total).toBe(2);
    const none = await get(
      owner.headers,
      `/supplier-invoices?supplierId=${supplier.id}&q=no-such-invoice`,
    );
    expect(none.body.meta.total).toBe(0);
    const disputed = await post(owner.headers, `/supplier-invoices/${over.body.data.id}/decide`, {
      decision: "dispute",
      note: "We received 10 kg at ৳105: ৳1,050",
    });
    expect(disputed.body.data).toMatchObject({ status: "disputed" });
    await post(owner.headers, `/supplier-invoices/${invoiceId}/decide`, {
      decision: "accept",
    }).expect(200);
    const accepted = await portalGet(portal, `/invoices/${invoiceId}`);
    expect(accepted.body.data).toMatchObject({ status: "accepted", decidedBy: null });
    expect((await portalPost(portal, `/invoices/${invoiceId}/withdraw`)).status).toBe(422);
    await portalPost(portal, `/invoices/${over.body.data.id}/withdraw`).expect(200);

    // Ageing: both bills open and not yet due.
    const ageing = (await portalGet(portal, "/bills/ageing")).body.data;
    expect(ageing.buckets.not_due).toEqual({ count: 2, openPaisa: 205_000 });
    expect(ageing.openPaisa).toBe(205_000);
    const staffAgeing = await get(
      owner.headers,
      `/supplier-bills/ageing?supplierId=${supplier.id}`,
    );
    expect(staffAgeing.body.data.openPaisa).toBe(205_000);
    const variance = await get(
      owner.headers,
      `/supplier-bills?supplierId=${supplier.id}&match=variance`,
    );
    expect(
      variance.body.data.map((bill: { goodsReceipt: { id: string } }) => bill.goodsReceipt.id),
    ).toEqual([second.id]);
    expect(
      (await get(owner.headers, `/supplier-bills?supplierId=${supplier.id}&bucket=over_90`)).body
        .meta.total,
    ).toBe(0);

    // SUP-07: 2 kg quarantined as short-dated, 1 kg returned damaged.
    const [item] = await db
      .select()
      .from(goodsReceiptItems)
      .where(eq(goodsReceiptItems.goodsReceiptId, second.id));
    await db.insert(qualityChecks).values([
      {
        id: newId(),
        branchId: branch.id,
        goodsReceiptItemId: item?.id ?? "",
        result: "accept",
        qtyMilli: 8_000,
        checkedBy: owner.user.id,
      },
      {
        id: newId(),
        branchId: branch.id,
        goodsReceiptItemId: item?.id ?? "",
        result: "quarantine",
        qtyMilli: 2_000,
        reason: "Expires too soon",
        checkedBy: owner.user.id,
      },
    ]);
    const returned = await api.createReturn(owner.headers, {
      id: newId(),
      supplierId: supplier.id,
      goodsReceiptId: second.id,
      reason: "damaged",
      lines: [{ variantId: rice.variantId, qtyMilli: 1_000 }],
    });
    expect(returned.status, JSON.stringify(returned.body)).toBe(201);
    await api.postReturn(owner.headers, returned.body.data.id).expect(200);
    const outcome = await portalGet(portal, `/goods-receipts/${second.id}/outcome`);
    expect(outcome.status, JSON.stringify(outcome.body)).toBe(200);
    expect(outcome.body.data.mushak).toEqual({
      status: "not_required",
      reason: null,
      mushakNo: null,
    });
    expect(outcome.body.data.lines[0]).toMatchObject({
      orderedQtyMilli: 20_000,
      receivedQtyMilli: 10_000,
      shortQtyMilli: 0,
      acceptedQtyMilli: 8_000,
      quarantinedQtyMilli: 2_000,
      rejectedQtyMilli: 0,
      returnedDamagedQtyMilli: 1_000,
      qualityReasons: ["Expires too soon"],
    });
    const firstOutcome = await get(owner.headers, `/supplier-bills/receipts/${first.id}/outcome`);
    // 10 of 20 ordered arrived on the first receipt.
    expect(firstOutcome.body.data.lines[0]).toMatchObject({
      shortQtyMilli: 10_000,
      acceptedQtyMilli: 10_000,
    });
    // The second bill's open amount fell by the return.
    const reduced = (await bills())[1];
    expect(reduced).toMatchObject({ returnedPaisa: 10_500, openPaisa: 94_500 });
  });

  it("keeps each supplier to its own bills and invoices, and staff to their branches", async () => {
    const { owner, approver, supplier, branch } = await scene();
    const tea = await insertTestVariant(db, { name: "Tea" });
    const orderId = newId();
    await api
      .createOrder(owner.headers, {
        id: orderId,
        supplierId: supplier.id,
        lines: [{ variantId: tea.variantId, qtyMilli: 5_000, costPaisa: 20_000 }],
      })
      .expect(201);
    await api.approveOrder(approver.headers, orderId).expect(200);
    const bill = await receive(owner.headers, supplier.id, orderId, tea.variantId, 5_000, 20_000);

    // Staff key the paper invoice: recorded as accepted.
    const keyed = await post(owner.headers, "/supplier-invoices", {
      id: newId(),
      goodsReceiptId: bill.id,
      invoiceNo: "TEA/77",
      invoiceDate: businessDateOf(new Date()),
      subtotalPaisa: 100_000,
      vatPaisa: 0,
    });
    expect(keyed.status, JSON.stringify(keyed.body)).toBe(201);
    expect(keyed.body.data).toMatchObject({ source: "staff", status: "accepted" });

    const other = await buildSupplier(db);
    const outsider = await supplierUser(owner.headers, other.id);
    expect((await portalGet(outsider, `/invoices/${keyed.body.data.id}`)).status).toBe(404);
    expect((await portalGet(outsider, `/goods-receipts/${bill.id}/outcome`)).status).toBe(404);
    expect((await portalGet(outsider, "/bills")).body.data).toEqual([]);
    const stolen = await portalPost(outsider, "/invoices", {
      id: newId(),
      goodsReceiptId: bill.id,
      invoiceNo: "X-1",
      invoiceDate: businessDateOf(new Date()),
      subtotalPaisa: 1,
      vatPaisa: 0,
    });
    expect(stolen.body.error.details[0].path).toBe("goodsReceiptId");

    // Staff of another branch neither see the invoice nor the bill.
    const away = await scene();
    const clerk = await staff(away.branch.id, ["grn.view", "supplier_payment.view"]);
    expect((await get(clerk.headers, `/supplier-invoices/${keyed.body.data.id}`)).status).toBe(404);
    expect(
      (await get(clerk.headers, `/supplier-bills?supplierId=${supplier.id}`)).body.data,
    ).toEqual([]);
    expect((await get(clerk.headers, `/supplier-bills/receipts/${bill.id}/outcome`)).status).toBe(
      404,
    );
    const viewer = await staff(branch.id, ["grn.view"]);
    expect((await get(viewer.headers, "/supplier-bills")).status).toBe(403);
  });
});

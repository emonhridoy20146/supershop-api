import { createHash } from "node:crypto";
import { formatBDT, paisa } from "@supershop/shared";
import { desc, eq } from "drizzle-orm";
import request from "supertest";
import { beforeEach, describe, expect, it } from "vitest";
import { db } from "../../db/client";
import { auditLog, products, purchaseOrders, suppliers, variantPacks } from "../../db/schema";
import { newId } from "../../lib/ids";
import { resetRateLimits } from "../../middleware/rate-limit";
import { buildBranch, buildUnit } from "../../test/builders";
import { insertTestVariant } from "../inventory/test-helpers";
import {
  actor,
  api,
  app,
  pdfFonts,
  pdfText,
  PURCHASING_PERMISSIONS,
  scene,
  staff,
} from "./test-support";
import { setOwnerMayApproveOwn } from "../../test/owner-self-approval";

const URL = "/api/v1/purchase-orders";

beforeEach(() => {
  resetRateLimits();
});

async function twoLineOrder() {
  const base = await scene();
  const rice = await insertTestVariant(db, { name: "Miniket rice" });
  const oil = await insertTestVariant(db, { name: "Soybean oil", saleType: "volume" });
  const body = {
    id: newId(),
    supplierId: base.supplier.id,
    expectedDate: "2027-01-15",
    notes: "Deliver before noon",
    lines: [
      { variantId: rice.variantId, qtyMilli: 24_000, costPaisa: 12_550 },
      // 7.5 L for ৳1,000.00: the total is authoritative, the unit cost is derived (13333.33 → 13333).
      { variantId: oil.variantId, qtyMilli: 7500, lineTotalPaisa: 100_000 },
    ],
  };
  return { ...base, rice, oil, body };
}

async function auditActions(entityId: string): Promise<string[]> {
  const rows = await db.select().from(auditLog).where(eq(auditLog.entityId, entityId));
  return rows.sort((a, b) => a.seq - b.seq).map((row) => row.action);
}

describe("purchase order drafts (PUR-03)", () => {
  it("creates a draft once per id, with totals from unit cost or line total", async () => {
    const { owner, branch, supplier, body } = await twoLineOrder();
    const created = await api.createOrder(owner.headers, body);
    expect(created.status).toBe(201);
    expect(created.body.data).toMatchObject({
      id: body.id,
      number: null,
      status: "draft",
      branch: { id: branch.id },
      supplier: { id: supplier.id, code: supplier.code },
      expectedDate: "2027-01-15",
      lineCount: 2,
      subtotalPaisa: 401_200,
      totalPaisa: 401_200,
      createdBy: { id: owner.user.id },
      approvedBy: null,
      receipts: [],
    });
    expect(
      created.body.data.lines.map((line: Record<string, unknown>) => [
        line.lineNo,
        line.qtyMilli,
        line.costPaisa,
        line.lineTotalPaisa,
        line.receivedMilli,
      ]),
    ).toEqual([
      [1, 24_000, 12_550, 301_200, 0],
      [2, 7500, 13_333, 100_000, 0],
    ]);

    const again = await api.createOrder(owner.headers, { ...body, notes: "changed" });
    expect(again.status).toBe(200);
    expect(again.body.data.notes).toBe("Deliver before noon");
    const rows = await db.select().from(purchaseOrders).where(eq(purchaseOrders.id, body.id));
    expect(rows).toHaveLength(1);
    expect(await auditActions(body.id)).toEqual(["purchase_order.created"]);
  });

  it("refuses inactive suppliers, discontinued products, fractions of pieces and two cost fields", async () => {
    const { owner, supplier, rice, body } = await twoLineOrder();
    const line = { variantId: rice.variantId, qtyMilli: 1000, costPaisa: 100 };

    const fraction = await api.createOrder(owner.headers, {
      ...body,
      lines: [{ ...line, qtyMilli: 1500 }],
    });
    expect(fraction.body.error.details.rule).toBe("QTY_NOT_WHOLE");

    const both = await api.createOrder(owner.headers, {
      ...body,
      lines: [{ ...line, lineTotalPaisa: 100 }],
    });
    expect(both.status).toBe(400);

    await db
      .update(products)
      .set({ status: "discontinued" })
      .where(eq(products.id, rice.productId));
    const discontinued = await api.createOrder(owner.headers, { ...body, lines: [line] });
    expect(discontinued.status).toBe(422);
    expect(discontinued.body.error.details.rule).toBe("PRODUCT_DISCONTINUED");
    await db.update(products).set({ status: "active" }).where(eq(products.id, rice.productId));

    await db.update(suppliers).set({ isActive: false }).where(eq(suppliers.id, supplier.id));
    const inactive = await api.createOrder(owner.headers, body);
    expect(inactive.body.error.details.rule).toBe("SUPPLIER_INACTIVE");
    expect(await db.select().from(purchaseOrders).where(eq(purchaseOrders.id, body.id))).toEqual(
      [],
    );
  });

  it("edits and deletes drafts only", async () => {
    const { owner, approver, rice, body } = await twoLineOrder();
    await api.createOrder(owner.headers, body);
    const edited = await request(app)
      .patch(`${URL}/${body.id}`)
      .set(owner.headers)
      .send({
        notes: null,
        lines: [{ variantId: rice.variantId, qtyMilli: 10_000, costPaisa: 12_000 }],
      });
    expect(edited.status).toBe(200);
    expect(edited.body.data).toMatchObject({ notes: null, lineCount: 1, totalPaisa: 120_000 });

    const stale = await request(app)
      .patch(`${URL}/${body.id}`)
      .set(owner.headers)
      .send({ notes: "x", ifUnmodifiedSince: "2020-01-01T00:00:00.000Z" });
    expect(stale.status).toBe(409);
    expect(stale.body.error.details.reason).toBe("STALE");

    const other = { ...body, id: newId() };
    await api.createOrder(owner.headers, other);
    expect((await request(app).delete(`${URL}/${other.id}`).set(owner.headers)).status).toBe(204);
    expect((await api.getOrder(owner.headers, other.id)).status).toBe(404);

    expect((await api.approveOrder(approver.headers, body.id)).status).toBe(200);
    const editApproved = await request(app)
      .patch(`${URL}/${body.id}`)
      .set(owner.headers)
      .send({ notes: "late change" });
    expect(editApproved.status).toBe(409);
    expect(editApproved.body.error.details.reason).toBe("INVALID_STATE");
    const deleteApproved = await request(app).delete(`${URL}/${body.id}`).set(owner.headers);
    expect(deleteApproved.status).toBe(409);
    expect((await api.getOrder(owner.headers, body.id)).body.data.status).toBe("approved");
  });
});

describe("purchase order approval and status (PUR-03, docs/06 §12a)", () => {
  it("is never approved by its creator (the owner only when allowed); the number is issued at approval", async () => {
    const { owner, approver, branch, body } = await twoLineOrder();
    await api.createOrder(owner.headers, body);

    // D-272: with the owner's exemption switched off, the owner is a maker like anyone else.
    await setOwnerMayApproveOwn(owner.headers, false);
    const self = await api.approveOrder(owner.headers, body.id);
    expect(self.status).toBe(422);
    expect(self.body.error.details.rule).toBe("SELF_APPROVAL");
    expect((await api.getOrder(owner.headers, body.id)).body.data).toMatchObject({
      status: "draft",
      number: null,
    });

    const approved = await api.approveOrder(approver.headers, body.id);
    expect(approved.status).toBe(200);
    expect(approved.body.data).toMatchObject({
      status: "approved",
      approvedBy: { id: approver.user.id },
    });
    expect(approved.body.data.number).toMatch(new RegExp(`^PO-${branch.code}-\\d{4}-000001$`));
    expect(approved.body.data.approvedAt).not.toBeNull();

    const twice = await api.approveOrder(approver.headers, body.id);
    expect(twice.status).toBe(409);
    expect(await auditActions(body.id)).toEqual([
      "purchase_order.created",
      "purchase_order.approved",
    ]);

    // The next order of the branch takes the next number: none was used by the refused approval.
    const next = { ...body, id: newId() };
    await api.createOrder(owner.headers, next);
    const second = await api.approveOrder(approver.headers, next.id);
    expect(second.body.data.number).toMatch(/-000002$/);
  });

  it("cancels drafts and unreceived approved orders with a reason; closes open orders", async () => {
    const { owner, approver, body } = await twoLineOrder();
    await api.createOrder(owner.headers, body);
    const noReason = await request(app)
      .post(`${URL}/${body.id}/cancel`)
      .set(owner.headers)
      .send({});
    expect(noReason.status).toBe(400);
    const closeDraft = await request(app)
      .post(`${URL}/${body.id}/close`)
      .set(owner.headers)
      .send({ reason: "Not needed" });
    expect(closeDraft.status).toBe(409);
    const cancelled = await request(app)
      .post(`${URL}/${body.id}/cancel`)
      .set(owner.headers)
      .send({ reason: "Entered twice" });
    expect(cancelled.body.data).toMatchObject({
      status: "cancelled",
      number: null,
      cancelReason: "Entered twice",
      cancelledBy: { id: owner.user.id },
    });
    expect((await api.approveOrder(approver.headers, body.id)).status).toBe(409);

    const open = { ...body, id: newId() };
    await api.createOrder(owner.headers, open);
    await api.approveOrder(approver.headers, open.id);
    const closed = await request(app)
      .post(`${URL}/${open.id}/close`)
      .set(owner.headers)
      .send({ reason: "Supplier cannot deliver" });
    expect(closed.body.data).toMatchObject({
      status: "closed",
      closeReason: "Supplier cannot deliver",
      closedBy: { id: owner.user.id },
    });
    const cancelClosed = await request(app)
      .post(`${URL}/${open.id}/cancel`)
      .set(owner.headers)
      .send({ reason: "Too late" });
    expect(cancelClosed.status).toBe(409);

    // Nothing is received against a closed order.
    const receipt = await api.createReceipt(owner.headers, {
      id: newId(),
      supplierId: body.supplierId,
      purchaseOrderId: open.id,
      lines: [{ variantId: body.lines[0]?.variantId, qtyMilli: 1000, costPaisa: 100 }],
    });
    expect(receipt.body.error.details.rule).toBe("PO_NOT_OPEN");
  });

  it("goes partial → received through two receipts and never over-receives a line", async () => {
    const { owner, approver, supplier, rice, oil, body } = await twoLineOrder();
    await api.createOrder(owner.headers, body);
    await api.approveOrder(approver.headers, body.id);
    const receipt = (lines: object[]) => ({
      id: newId(),
      supplierId: supplier.id,
      purchaseOrderId: body.id,
      lines,
    });

    // First delivery: 10 of 24 pieces of rice and all the oil.
    const first = receipt([
      { variantId: rice.variantId, qtyMilli: 10_000, costPaisa: 12_550 },
      { variantId: oil.variantId, qtyMilli: 7500, lineTotalPaisa: 100_000 },
    ]);
    const firstDraft = await api.createReceipt(owner.headers, first);
    expect(firstDraft.status).toBe(201);
    // Lines are linked to the order's lines by product.
    const orderLines = (await api.getOrder(owner.headers, body.id)).body.data.lines;
    expect(
      firstDraft.body.data.lines.map(
        (line: { purchaseOrderItemId: string }) => line.purchaseOrderItemId,
      ),
    ).toEqual(orderLines.map((line: { id: string }) => line.id));
    expect((await api.postReceipt(owner.headers, first.id, true)).status).toBe(200);
    const partial = (await api.getOrder(owner.headers, body.id)).body.data;
    expect(partial.status).toBe("partial");
    expect(partial.lines.map((line: { receivedMilli: number }) => line.receivedMilli)).toEqual([
      10_000, 7500,
    ]);

    // 15 more pieces would make 25 of 24: refused, and nothing of that receipt is booked.
    const tooMany = receipt([{ variantId: rice.variantId, qtyMilli: 15_000, costPaisa: 12_550 }]);
    await api.createReceipt(owner.headers, tooMany);
    const refused = await api.postReceipt(owner.headers, tooMany.id, true);
    expect(refused.status).toBe(422);
    expect(refused.body.error.details).toMatchObject({
      rule: "PO_QTY_EXCEEDED",
      orderedMilli: 24_000,
      receivedMilli: 10_000,
      openMilli: 14_000,
      receivingMilli: 15_000,
    });

    const rest = receipt([{ variantId: rice.variantId, qtyMilli: 14_000, costPaisa: 12_550 }]);
    await api.createReceipt(owner.headers, rest);
    expect((await api.postReceipt(owner.headers, rest.id, true)).status).toBe(200);
    const received = (await api.getOrder(owner.headers, body.id)).body.data;
    expect(received.status).toBe("received");
    expect(received.lines.map((line: { receivedMilli: number }) => line.receivedMilli)).toEqual([
      24_000, 7500,
    ]);
    expect(
      received.receipts.map((row: { id: string; status: string }) => [row.id, row.status]),
    ).toEqual([
      [first.id, "posted"],
      [tooMany.id, "draft"],
      [rest.id, "posted"],
    ]);
    // A received order can be neither cancelled nor received against again.
    const cancel = await request(app)
      .post(`${URL}/${body.id}/cancel`)
      .set(owner.headers)
      .send({ reason: "Changed my mind" });
    expect(cancel.status).toBe(409);
    expect((await api.postReceipt(owner.headers, tooMany.id, true)).body.error.details.rule).toBe(
      "PO_NOT_OPEN",
    );
  });

  it("refuses a receipt for another supplier or against a draft order", async () => {
    const { owner, approver, rice, body } = await twoLineOrder();
    await api.createOrder(owner.headers, body);
    const line = { variantId: rice.variantId, qtyMilli: 1000, costPaisa: 100 };
    const draftOrder = await api.createReceipt(owner.headers, {
      id: newId(),
      supplierId: body.supplierId,
      purchaseOrderId: body.id,
      lines: [line],
    });
    expect(draftOrder.body.error.details.rule).toBe("PO_NOT_OPEN");
    await api.approveOrder(approver.headers, body.id);
    const [otherSupplier] = await db
      .insert(suppliers)
      .values({ id: newId(), code: `OTH${Date.now() % 100000}`, name: "Other supplier" })
      .returning();
    const mismatch = await api.createReceipt(owner.headers, {
      id: newId(),
      supplierId: otherSupplier?.id,
      purchaseOrderId: body.id,
      lines: [line],
    });
    expect(mismatch.status).toBe(422);
    expect(mismatch.body.error.details.rule).toBe("PO_SUPPLIER_MISMATCH");
  });
});

describe("purchase order access (docs/06-security.md §3)", () => {
  it("needs the purchase order permissions", async () => {
    const { branch, owner, body } = await twoLineOrder();
    await api.createOrder(owner.headers, body);
    const cashier = await actor({ roles: ["cashier"], branchIds: [branch.id] }, branch.id);
    expect((await request(app).get(URL).set(cashier.headers)).status).toBe(403);
    expect((await api.getOrder(cashier.headers, body.id)).status).toBe(403);
    expect((await api.createOrder(cashier.headers, { ...body, id: newId() })).status).toBe(403);

    // A viewer may read but not create, approve, cancel or share.
    const viewer = await staff(branch.id, ["po.view"]);
    expect((await api.getOrder(viewer.headers, body.id)).status).toBe(200);
    expect((await api.approveOrder(viewer.headers, body.id)).status).toBe(403);
    for (const action of ["cancel", "close"]) {
      const response = await request(app)
        .post(`${URL}/${body.id}/${action}`)
        .set(viewer.headers)
        .send({ reason: "No" });
      expect(response.status).toBe(403);
    }
    expect(
      (await request(app).post(`${URL}/${body.id}/share`).set(viewer.headers).send({})).status,
    ).toBe(403);
    expect((await request(app).get(URL)).status).toBe(401);
  });

  it("hides orders of other branches (404) and costs from callers without cost.view", async () => {
    const { branch, owner, body } = await twoLineOrder();
    await api.createOrder(owner.headers, body);
    const elsewhere = await buildBranch(db);
    const outsider = await staff(elsewhere.id, [...PURCHASING_PERMISSIONS, "cost.view"]);
    expect((await api.getOrder(outsider.headers, body.id)).status).toBe(404);
    expect((await api.approveOrder(outsider.headers, body.id)).status).toBe(404);
    expect((await request(app).get(`${URL}/${body.id}/pdf`).set(outsider.headers)).status).toBe(
      404,
    );
    expect(
      (
        await request(app)
          .patch(`${URL}/${body.id}`)
          .set(outsider.headers)
          .send({ notes: "mine now" })
      ).status,
    ).toBe(404);
    expect((await request(app).delete(`${URL}/${body.id}`).set(outsider.headers)).status).toBe(404);
    const theirs = await request(app).get(URL).set(outsider.headers);
    expect(theirs.body.data).toEqual([]);
    expect(
      (await request(app).get(`${URL}?branchId=${branch.id}`).set(outsider.headers)).status,
    ).toBe(403);
    // Re-using the id of a document the caller cannot see is a conflict, not a silent success.
    const reuse = await api.createOrder(outsider.headers, body);
    expect(reuse.status).toBe(409);
    expect(reuse.body.error.details.reason).toBe("ID_MISMATCH");

    const buyer = await staff(branch.id, PURCHASING_PERMISSIONS);
    const seen = await api.getOrder(buyer.headers, body.id);
    expect(seen.status).toBe(200);
    expect(seen.body.data).not.toHaveProperty("totalPaisa");
    expect(seen.body.data).not.toHaveProperty("subtotalPaisa");
    expect(seen.body.data.lines[0]).not.toHaveProperty("costPaisa");
    expect(seen.body.data.lines[0]).not.toHaveProperty("lineTotalPaisa");
    const listed = await request(app).get(`${URL}?status=draft`).set(buyer.headers);
    expect(listed.body.meta.total).toBe(1);
    expect(listed.body.data[0]).toMatchObject({ id: body.id, lineCount: 2 });
    expect(listed.body.data[0]).not.toHaveProperty("totalPaisa");
    const withCost = await request(app)
      .get(`${URL}?supplierId=${body.supplierId}&sort=-orderDate`)
      .set(owner.headers);
    expect(withCost.body.data[0].totalPaisa).toBe(401_200);
  });
});

describe("purchase order PDF (PUR-03)", () => {
  it("is a real PDF with the embedded ৳ font, the amounts and a draft watermark", async () => {
    const { owner, approver, branch, supplier, rice, body } = await twoLineOrder();
    await api.createOrder(owner.headers, body);
    const draft = await request(app).get(`${URL}/${body.id}/pdf`).set(owner.headers).buffer(true);
    expect(draft.status).toBe(200);
    expect(draft.headers["content-type"]).toBe("application/pdf");
    expect(draft.headers["content-disposition"]).toContain("purchase-order-draft.pdf");
    const draftPdf = draft.body as Buffer;
    expect(draftPdf.subarray(0, 5).toString()).toBe("%PDF-");
    expect(draftPdf.length).toBeGreaterThan(5000);
    expect(pdfFonts(draftPdf)).toEqual(["NotoSansBengali-Bold", "NotoSansBengali-Regular"]);
    const draftText = pdfText(draftPdf);
    expect(draftText).toContain("DRAFT");
    expect(draftText).toContain("PURCHASE ORDER");

    const approved = await api.approveOrder(approver.headers, body.id);
    const response = await request(app)
      .get(`${URL}/${body.id}/pdf`)
      .set(owner.headers)
      .buffer(true);
    // A long SKU may wrap at its hyphen in the narrow SKU column: "T19-" / "ED3DD32A".
    const unwrap = (value: string) => value.replace(/-\n/g, "-");
    const text = unwrap(pdfText(response.body as Buffer));
    expect(text).not.toContain("DRAFT");
    for (const expected of [
      "Test Shop",
      "BIN 123456789",
      branch.name,
      supplier.name,
      approved.body.data.number,
      rice.sku,
      "Miniket rice",
      "Deliver before noon",
      // Money is printed by formatBDT(), ৳ sign included.
      formatBDT(paisa(12_550)),
      formatBDT(paisa(301_200)),
      formatBDT(paisa(100_000)),
      formatBDT(paisa(401_200)),
      "Page 1 of 1",
    ]) {
      expect(text).toContain(expected);
    }
    expect(formatBDT(paisa(401_200))).toBe("৳4,012.00");

    // Without cost.view the document carries quantities only.
    const buyer = await staff(branch.id, ["po.view"]);
    const plain = await request(app).get(`${URL}/${body.id}/pdf`).set(buyer.headers).buffer(true);
    const plainText = unwrap(pdfText(plain.body as Buffer));
    expect(plainText).toContain(rice.sku);
    expect(plainText).not.toContain("৳");
  });
});

describe("purchase order share link (PUR-03)", () => {
  it("serves the approved order without a session until it expires or is revoked", async () => {
    const { owner, approver, supplier, rice, body } = await twoLineOrder();
    await api.createOrder(owner.headers, body);
    const early = await request(app).post(`${URL}/${body.id}/share`).set(owner.headers).send({});
    expect(early.status).toBe(409);
    const approved = await api.approveOrder(approver.headers, body.id);

    const shared = await request(app)
      .post(`${URL}/${body.id}/share`)
      .set(owner.headers)
      .send({ validDays: 7 });
    expect(shared.status).toBe(201);
    const { token, path, pdfPath, expiresAt } = shared.body.data;
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(path).toBe(`/api/v1/public/purchase-orders/${token}`);
    const days = (Date.parse(expiresAt) - Date.now()) / 86_400_000;
    expect(days).toBeGreaterThan(6.99);
    expect(days).toBeLessThanOrEqual(7);

    // Only the SHA-256 of the token is stored, and it never appears in the audit log.
    const [stored] = await db.select().from(purchaseOrders).where(eq(purchaseOrders.id, body.id));
    expect(stored?.shareTokenHash).toBe(createHash("sha256").update(token).digest("hex"));
    const audits = await db.select().from(auditLog).where(eq(auditLog.entityId, body.id));
    expect(audits.map((row) => row.action)).toContain("purchase_order.shared");
    expect(JSON.stringify(audits)).not.toContain(token);
    expect((await api.getOrder(owner.headers, body.id)).body.data.shareExpiresAt).toBe(expiresAt);
    expect(JSON.stringify((await api.getOrder(owner.headers, body.id)).body)).not.toContain(token);

    // No cookie, no Origin: the token is the credential.
    const open = await request(app).get(path);
    expect(open.status).toBe(200);
    expect(open.body.data).toMatchObject({
      number: approved.body.data.number,
      status: "approved",
      notes: "Deliver before noon",
      business: { name: "Test Shop", bin: "123456789" },
      supplier: { code: supplier.code, name: supplier.name },
      subtotalPaisa: 401_200,
      totalPaisa: 401_200,
      linkExpiresAt: expiresAt,
    });
    expect(open.body.data.lines[0]).toMatchObject({
      sku: rice.sku,
      qtyMilli: 24_000,
      costPaisa: 12_550,
      lineTotalPaisa: 301_200,
    });
    // Nothing internal: no ids of users, no names of staff.
    const publicJson = JSON.stringify(open.body);
    expect(publicJson).not.toContain(owner.user.id);
    expect(publicJson).not.toContain(owner.user.name);
    expect(publicJson).not.toContain(approver.user.name);
    expect(publicJson).not.toContain("createdBy");

    const pdf = await request(app).get(pdfPath).buffer(true);
    expect(pdf.status).toBe(200);
    expect((pdf.body as Buffer).subarray(0, 5).toString()).toBe("%PDF-");
    expect(pdfText(pdf.body as Buffer)).toContain(formatBDT(paisa(401_200)));

    // Unknown and malformed tokens are indistinguishable.
    const unknown = `${token.slice(0, -4)}${token.endsWith("AAAA") ? "BBBB" : "AAAA"}`;
    expect((await request(app).get(`/api/v1/public/purchase-orders/${unknown}`)).status).toBe(404);
    expect((await request(app).get("/api/v1/public/purchase-orders/short")).status).toBe(404);
    expect((await request(app).get(`/api/v1/public/purchase-orders/${unknown}/pdf`)).status).toBe(
      404,
    );

    // Expired.
    await db
      .update(purchaseOrders)
      .set({ shareExpiresAt: new Date(Date.now() - 1000) })
      .where(eq(purchaseOrders.id, body.id));
    expect((await request(app).get(path)).status).toBe(404);
    expect((await request(app).get(pdfPath)).status).toBe(404);

    // A new link replaces the old one; revoking kills it.
    const renewed = await request(app).post(`${URL}/${body.id}/share`).set(owner.headers).send({});
    expect(renewed.status).toBe(201);
    expect((await request(app).get(path)).status).toBe(404);
    expect((await request(app).get(renewed.body.data.path)).status).toBe(200);
    const revoked = await request(app).delete(`${URL}/${body.id}/share`).set(owner.headers);
    expect(revoked.status).toBe(204);
    expect((await request(app).get(renewed.body.data.path)).status).toBe(404);
    expect((await api.getOrder(owner.headers, body.id)).body.data.shareExpiresAt).toBeNull();
    expect(await auditActions(body.id)).toEqual([
      "purchase_order.created",
      "purchase_order.approved",
      "purchase_order.shared",
      "purchase_order.shared",
      "purchase_order.share_revoked",
    ]);
  });

  it("is rate-limited per network address", async () => {
    let limited = 0;
    for (let attempt = 0; attempt < 70; attempt += 1) {
      const response = await request(app).get(`/api/v1/public/purchase-orders/${"A".repeat(43)}`);
      if (response.status === 429) limited += 1;
      else expect(response.status).toBe(404);
    }
    expect(limited).toBeGreaterThan(0);
  });
});

describe("supplier order terms (PUR-10)", () => {
  it("flags lines below the minimum order or not in whole packs, and needs them confirmed", async () => {
    const { owner, approver, supplier } = await scene();
    const soap = await insertTestVariant(db, { name: "Soap" });
    const salt = await insertTestVariant(db, { name: "Salt" });
    const free = await insertTestVariant(db, { name: "Free terms" });
    const carton = await buildUnit(db);
    const packId = newId();
    await db
      .insert(variantPacks)
      .values({ id: packId, variantId: soap.variantId, unitId: carton.id, factorMilli: 12_000 });
    const terms = (variantId: string, body: object) =>
      request(app)
        .put(`/api/v1/suppliers/${supplier.id}/products/${variantId}`)
        .set(owner.headers)
        .send({ supplierSku: null, leadTimeDays: null, isPreferred: false, ...body });
    expect((await terms(soap.variantId, { packId, minOrderMilli: 30_000 })).status).toBe(201);
    expect((await terms(salt.variantId, { packId: null, minOrderMilli: 5000 })).status).toBe(201);

    const order = {
      id: newId(),
      supplierId: supplier.id,
      lines: [
        { variantId: soap.variantId, qtyMilli: 40_000, costPaisa: 3000 },
        { variantId: salt.variantId, qtyMilli: 2000, costPaisa: 4000 },
        { variantId: free.variantId, qtyMilli: 7000, costPaisa: 100 },
      ],
    };
    const created = await api.createOrder(owner.headers, order);
    expect(created.body.data.warnings).toEqual([
      expect.objectContaining({
        lineNo: 1,
        kind: "not_whole_packs",
        qtyMilli: 40_000,
        suggestedQtyMilli: 48_000,
        packMilli: 12_000,
      }),
      expect.objectContaining({
        lineNo: 2,
        kind: "below_min_order",
        qtyMilli: 2000,
        suggestedQtyMilli: 5000,
        minOrderMilli: 5000,
      }),
    ]);
    const refused = await api.approveOrder(approver.headers, order.id);
    expect(refused.status).toBe(422);
    expect(refused.body.error.details.rule).toBe("PO_WARNINGS_UNACKNOWLEDGED");

    // Taking the suggestions clears the warnings; confirming them approves as entered.
    const fixed = await request(app)
      .patch(`${URL}/${order.id}`)
      .set(owner.headers)
      .send({
        lines: [
          { variantId: soap.variantId, qtyMilli: 48_000, costPaisa: 3000 },
          { variantId: salt.variantId, qtyMilli: 2000, costPaisa: 4000 },
        ],
      });
    expect(fixed.body.data.warnings.map((warning: { kind: string }) => warning.kind)).toEqual([
      "below_min_order",
    ]);
    const approved = await request(app)
      .post(`${URL}/${order.id}/approve`)
      .set(approver.headers)
      .send({ acknowledgeWarnings: true });
    expect(approved.status).toBe(200);
    expect(approved.body.data).toMatchObject({ status: "approved", warnings: [] });
    const [row] = await db
      .select()
      .from(auditLog)
      .where(eq(auditLog.entityId, order.id))
      .orderBy(desc(auditLog.seq))
      .limit(1);
    expect(row?.after).toMatchObject({
      acknowledgedWarnings: [{ lineNo: 2, kind: "below_min_order" }],
    });
  });
});

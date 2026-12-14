import { priceCart, type PosCatalogDto } from "@supershop/shared";
import { and, eq } from "drizzle-orm";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { db } from "../../db/client";
import { auditLog } from "../../db/schema";
import { newId } from "../../lib/ids";
import { buildProduct, buildTerminal, TEST_PIN } from "../../test/builders";
import { setSmallTeamMode } from "../../test/owner-self-approval";
import { actor, api, app, scene, type Headers } from "../purchasing/test-support";

/**
 * D-273 (owner decision 2026-12-14): a shop run by a few people. One person holding the cashier
 * and manager roles does a day's work alone — receiving, selling, a POS approval with their own
 * PIN, a cash drop, a return, an adjustment above the limit, a purchase order and the close —
 * and every approval of their own work is recorded as a self-approval.
 */

const post = (headers: Headers, path: string, body: object = {}) =>
  request(app).post(`/api/v1${path}`).set(headers).send(body);

async function selfApprovals(actorId: string) {
  return db
    .select()
    .from(auditLog)
    .where(and(eq(auditLog.action, "approval.self"), eq(auditLog.actorId, actorId)));
}

describe("small-team operation (D-273)", () => {
  it("lets one cashier with the manager role run the shop, recording their own approvals", async () => {
    const { owner, branch, supplier } = await scene();
    await setSmallTeamMode(owner.headers, true);
    const threshold = await request(app)
      .put("/api/v1/settings/inventory.adjustmentApprovalThresholdPaisa")
      .set(owner.headers)
      .send({ value: 100 });
    expect(threshold.status, JSON.stringify(threshold.body)).toBe(200);
    const lead = await actor(
      { roles: ["cashier", "manager"], branchIds: [branch.id], pin: TEST_PIN },
      branch.id,
    );

    // Receiving goods.
    const item = await buildProduct(db, { variant: { pricePaisa: 12_000 } });
    const receiptId = newId();
    const receipt = await api.createReceipt(lead.headers, {
      id: receiptId,
      supplierId: supplier.id,
      lines: [{ variantId: item.variant.id, qtyMilli: 20_000, costPaisa: 9_000 }],
    });
    expect(receipt.status, JSON.stringify(receipt.body)).toBe(201);
    const posted = await api.postReceipt(lead.headers, receiptId, true);
    expect(posted.status, JSON.stringify(posted.body)).toBe(200);

    // A purchase order they raise and approve themselves.
    const orderId = newId();
    expect(
      (
        await api.createOrder(lead.headers, {
          id: orderId,
          supplierId: supplier.id,
          lines: [{ variantId: item.variant.id, qtyMilli: 10_000, costPaisa: 9_000 }],
        })
      ).status,
    ).toBe(201);
    const approvedOrder = await api.approveOrder(lead.headers, orderId);
    expect(approvedOrder.status, JSON.stringify(approvedOrder.body)).toBe(200);

    // The shift: open, sell, a POS approval with their own PIN, a cash drop, a return, close.
    const shiftId = newId();
    const terminal = await buildTerminal(db, { branchId: branch.id });
    const opened = await post(lead.headers, "/shifts", {
      id: shiftId,
      terminalId: terminal.id,
      openingFloatPaisa: 50_000,
    });
    expect(opened.status, JSON.stringify(opened.body)).toBe(201);
    const catalog: PosCatalogDto = (await request(app).get("/api/v1/pos/catalog").set(lead.headers))
      .body.data;
    const lines = [{ id: newId(), variantId: item.variant.id, qtyMilli: 2000 }];
    const payments = [{ method: "cash" as const, amountPaisa: 24_000 }];
    const priced = priceCart(
      { branchId: branch.id, channel: "pos", at: new Date().toISOString(), lines, payments },
      { items: catalog.items, promotions: catalog.promotions },
      catalog.rules,
    );
    const sale = await post(lead.headers, "/sales", {
      id: newId(),
      lines,
      payments,
      expectedTotalPaisa: priced.totals.totalPaisa,
    });
    expect(sale.status, JSON.stringify(sale.body)).toBe(201);

    const overrideId = newId();
    const override = await post(lead.headers, "/overrides", {
      id: overrideId,
      type: "credit_limit",
      approverId: lead.user.id,
      pin: TEST_PIN,
      reason: "Known customer",
    });
    expect(override.status, JSON.stringify(override.body)).toBe(201);

    const drop = await post(lead.headers, `/shifts/${shiftId}/cash-movements`, {
      id: newId(),
      type: "drop",
      amountPaisa: 20_000,
      reason: "To the safe",
    });
    expect(drop.status, JSON.stringify(drop.body)).toBe(201);

    const saleLine = (sale.body.data as { lines: { id: string }[] }).lines[0];
    if (!saleLine) throw new Error("no line");
    const returned = await post(lead.headers, `/sales/${sale.body.data.id as string}/returns`, {
      id: newId(),
      lines: [{ saleItemId: saleLine.id, qtyMilli: 1000 }],
      reason: "Damaged",
    });
    expect(returned.status, JSON.stringify(returned.body)).toBe(201);

    // An adjustment above the approval limit: submitted, then approved by the same person.
    const adjustmentId = newId();
    expect(
      (
        await post(lead.headers, "/adjustments", {
          id: adjustmentId,
          reason: "damage",
          lines: [{ variantId: item.variant.id, qtyMilli: -1000 }],
        })
      ).status,
    ).toBe(201);
    const submitted = await post(lead.headers, `/adjustments/${adjustmentId}/submit`);
    expect(submitted.body.data, JSON.stringify(submitted.body)).toMatchObject({
      status: "pending",
    });
    const approvedAdjustment = await post(lead.headers, `/adjustments/${adjustmentId}/approve`);
    expect(approvedAdjustment.status, JSON.stringify(approvedAdjustment.body)).toBe(200);
    expect(approvedAdjustment.body.data.status).toBe("posted");

    const closed = await post(lead.headers, `/shifts/${shiftId}/close`, {
      denominations: { "500": 1, "100": 3, "20": 2 },
    });
    expect(closed.status, JSON.stringify(closed.body)).toBe(200);

    // Each approval of their own work is on the record, in small-team mode.
    const rows = await selfApprovals(lead.user.id);
    expect(rows.map((row) => row.entityType).sort()).toEqual([
      "adjustment",
      "override",
      "purchase_order",
    ]);
    expect(rows.every((row) => (row.after as { basis?: string }).basis === "small_team")).toBe(
      true,
    );
  });
});

import { addBusinessDays, businessDateOf } from "@supershop/shared";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { db } from "../../db/client";
import { supplierProducts } from "../../db/schema";
import { newId } from "../../lib/ids";
import { buildBranch, buildSupplier } from "../../test/builders";
import { insertTestVariant } from "../inventory/test-helpers";
import { app, scene, staff, type Headers } from "../purchasing/test-support";
import { requireSecondPerson } from "../../test/owner-self-approval";

const post = (headers: Headers, path: string, body: object = {}) =>
  request(app).post(`/api/v1${path}`).set(headers).send(body);
const get = (headers: Headers, path: string) => request(app).get(`/api/v1${path}`).set(headers);

async function world() {
  const base = await scene();
  const other = await buildSupplier(db);
  const third = await buildSupplier(db);
  const a = await insertTestVariant(db, { pricePaisa: 20_000 });
  const b = await insertTestVariant(db, { pricePaisa: 9000 });
  await db.insert(supplierProducts).values({
    id: newId(),
    supplierId: base.supplier.id,
    variantId: a.variantId,
    isPreferred: true,
    lastCostPaisa: 10_000,
  });
  return { ...base, other, third, a, b };
}

describe("requisitions (SRM-01)", () => {
  it("drafts, approves by someone else, and consolidates into purchase orders", async () => {
    const { owner, approver, branch, supplier, other, a, b } = await world();
    const id = newId();
    const created = await post(owner.headers, "/requisitions", {
      id,
      neededBy: addBusinessDays(businessDateOf(new Date()), 7),
      lines: [
        { variantId: a.variantId, qtyMilli: 10_000 },
        { variantId: b.variantId, qtyMilli: 5000, note: "For the Eid display" },
      ],
    });
    expect(created.status).toBe(201);
    expect(created.body.data).toMatchObject({ status: "draft", branch: { id: branch.id } });
    expect(created.body.data.number).toMatch(/^REQ/);
    expect(created.body.data.lines[0].preferredSupplier).toMatchObject({ id: supplier.id });
    expect((await post(owner.headers, `/requisitions/${id}/submit`)).body.data.status).toBe(
      "submitted",
    );
    const [lineA, lineB] = created.body.data.lines;
    const approval = {
      lines: [
        { itemId: lineA.id, approvedMilli: 8000 },
        { itemId: lineB.id, approvedMilli: 5000 },
      ],
    };
    // D-272/D-273: with both exemptions off, every maker needs a second person.
    await requireSecondPerson(owner.headers);
    const own = await post(owner.headers, `/requisitions/${id}/approve`, approval);
    expect(own.body.error.details.rule).toBe("SELF_APPROVAL");
    const approved = await post(approver.headers, `/requisitions/${id}/approve`, approval);
    expect(approved.body.data).toMatchObject({
      status: "approved",
      decidedBy: { id: approver.user.id },
    });

    // B has no preferred supplier: choose one, and give a cost for it.
    const unchosen = await post(owner.headers, "/requisitions/consolidate", {
      requisitionIds: [id],
    });
    expect(unchosen.body.error.details.rule).toBe("SUPPLIER_NOT_CHOSEN");
    const noCost = await post(owner.headers, "/requisitions/consolidate", {
      requisitionIds: [id],
      suppliers: [{ variantId: b.variantId, supplierId: other.id }],
    });
    expect(noCost.body.error.details.rule).toBe("COST_UNKNOWN");
    const ordered = await post(owner.headers, "/requisitions/consolidate", {
      requisitionIds: [id],
      suppliers: [{ variantId: b.variantId, supplierId: other.id }],
      costs: [{ supplierId: other.id, variantId: b.variantId, costPaisa: 7000 }],
    });
    expect(ordered.status).toBe(201);
    const orders = ordered.body.data.purchaseOrders;
    expect(orders).toHaveLength(2);
    const bySupplier = (supplierId: string) =>
      orders.find((order: { supplier: { id: string } }) => order.supplier.id === supplierId);
    expect(bySupplier(supplier.id)).toMatchObject({ lineCount: 1, totalPaisa: 80_000 });
    expect(bySupplier(other.id)).toMatchObject({ lineCount: 1, totalPaisa: 35_000 });
    const po = await get(owner.headers, `/purchase-orders/${bySupplier(supplier.id).id}`);
    expect(po.body.data).toMatchObject({
      status: "draft",
      lines: [{ qtyMilli: 8000, costPaisa: 10_000 }],
    });
    expect(ordered.body.data.requisitions[0]).toMatchObject({ status: "ordered" });
    expect(ordered.body.data.requisitions[0].lines[0].purchaseOrder.id).toBe(
      bySupplier(supplier.id).id,
    );
    const again = await post(owner.headers, "/requisitions/consolidate", { requisitionIds: [id] });
    expect(again.status).toBe(400);
    const cancel = await post(owner.headers, `/requisitions/${id}/cancel`, {
      reason: "No longer needed",
    });
    expect(cancel.status).toBe(409);
  });

  it("keeps requisitions to the user's branches and rejects with a reason", async () => {
    const { owner, approver, a } = await world();
    const id = newId();
    await post(owner.headers, "/requisitions", {
      id,
      lines: [{ variantId: a.variantId, qtyMilli: 1000 }],
    });
    await post(owner.headers, `/requisitions/${id}/submit`);
    const rejected = await post(approver.headers, `/requisitions/${id}/reject`, {
      reason: "Overstocked",
    });
    expect(rejected.body.data).toMatchObject({ status: "rejected", decisionNote: "Overstocked" });
    const elsewhere = await buildBranch(db);
    const outsider = await staff(elsewhere.id, ["supplier.view", "requisition.create"]);
    expect((await get(outsider.headers, `/requisitions/${id}`)).status).toBe(404);
  });
});

describe("requests for quotation (SRM-02)", () => {
  it("collects quotations, compares them and awards lines onto purchase orders", async () => {
    const { owner, supplier, other, third, a, b } = await world();
    const id = newId();
    const created = await post(owner.headers, "/rfqs", {
      id,
      deadline: new Date(Date.now() + 3 * 86_400_000).toISOString(),
      lines: [
        { variantId: a.variantId, qtyMilli: 10_000 },
        { variantId: b.variantId, qtyMilli: 4000 },
      ],
      supplierIds: [supplier.id, other.id],
    });
    expect(created.status).toBe(201);
    expect(created.body.data.number).toMatch(/^RFQ/);
    const [lineA, lineB] = created.body.data.lines;
    const quote = (supplierId: string, lines: object[]) =>
      post(owner.headers, `/rfqs/${id}/quotations`, { supplierId, lines });
    expect((await quote(supplier.id, [{ rfqItemId: lineA.id, costPaisa: 9500 }])).status).toBe(409);
    expect((await post(owner.headers, `/rfqs/${id}/send`)).body.data.status).toBe("sent");
    expect(
      (await quote(third.id, [{ rfqItemId: lineA.id, costPaisa: 9000 }])).body.error.details.rule,
    ).toBe("SUPPLIER_NOT_INVITED");
    await quote(supplier.id, [
      { rfqItemId: lineA.id, costPaisa: 9500, leadDays: 2 },
      { rfqItemId: lineB.id, costPaisa: 6000 },
    ]);
    const compared = await quote(other.id, [{ rfqItemId: lineA.id, costPaisa: 9000, leadDays: 5 }]);
    expect(compared.status).toBe(200);
    const rowA = compared.body.data.lines.find(
      (line: { rfqItemId: string }) => line.rfqItemId === lineA.id,
    );
    expect(rowA.lastCostPaisa).toBeNull();
    expect(
      rowA.quotes.map(
        (offer: { supplier: { id: string }; isLowest: boolean; lineTotalPaisa: number }) => [
          offer.supplier.id,
          offer.isLowest,
          offer.lineTotalPaisa,
        ],
      ),
    ).toEqual([
      [other.id, true, 90_000],
      [supplier.id, false, 95_000],
    ]);
    expect(compared.body.data.supplierTotals).toEqual([
      expect.objectContaining({
        supplier: expect.objectContaining({ id: other.id }),
        linesQuoted: 1,
        totalPaisa: 90_000,
      }),
      expect.objectContaining({
        supplier: expect.objectContaining({ id: supplier.id }),
        linesQuoted: 2,
        totalPaisa: 119_000,
      }),
    ]);
    // A supplier that did not quote a line cannot win it.
    const notQuoted = await post(owner.headers, `/rfqs/${id}/award`, {
      lines: [
        { rfqItemId: lineA.id, supplierId: other.id },
        { rfqItemId: lineB.id, supplierId: other.id },
      ],
    });
    expect(notQuoted.body.error.details.rule).toBe("NOT_QUOTED");
    const awarded = await post(owner.headers, `/rfqs/${id}/award`, {
      lines: [
        { rfqItemId: lineA.id, supplierId: other.id },
        { rfqItemId: lineB.id, supplierId: supplier.id },
      ],
    });
    expect(awarded.status).toBe(200);
    expect(awarded.body.data.rfq).toMatchObject({
      status: "awarded",
      awardedBy: { id: owner.user.id },
    });
    expect(
      awarded.body.data.purchaseOrders
        .map((order: { supplier: { id: string }; totalPaisa: number }) => [
          order.supplier.id,
          order.totalPaisa,
        ])
        .sort(),
    ).toEqual(
      [
        [other.id, 90_000],
        [supplier.id, 24_000],
      ].sort(),
    );
    const after = await get(owner.headers, `/rfqs/${id}/comparison`);
    const winners = after.body.data.lines.flatMap(
      (line: { quotes: { awarded: boolean; supplier: { id: string } }[] }) =>
        line.quotes.filter((offer) => offer.awarded).map((offer) => offer.supplier.id),
    );
    expect(winners.sort()).toEqual([other.id, supplier.id].sort());
    expect((await post(owner.headers, `/rfqs/${id}/cancel`, { reason: "x" })).status).toBe(409);
  });
});

describe("supplier price lists (SRM-11)", () => {
  it("shows the cost change, needs a second person to approve, and sets the expected cost from its date", async () => {
    const { owner, approver, supplier, a } = await world();
    const today = businessDateOf(new Date());
    const id = newId();
    const created = await post(owner.headers, "/supplier-price-lists", {
      id,
      supplierId: supplier.id,
      effectiveFrom: today,
      lines: [{ variantId: a.variantId, costPaisa: 12_000 }],
    });
    expect(created.status).toBe(201);
    const sent = await post(owner.headers, `/supplier-price-lists/${id}/submit`);
    expect(sent.body.data).toMatchObject({ status: "submitted", increases: 1, decreases: 0 });
    expect(sent.body.data.lines[0]).toMatchObject({ previousCostPaisa: 10_000, changeBp: 2000 });
    // D-272/D-273: with both exemptions off, every maker (the owner too) needs a second person.
    await requireSecondPerson(owner.headers);
    const self = await post(owner.headers, `/supplier-price-lists/${id}/approve`, {});
    expect(self.body.error.details.rule).toBe("SAME_PREPARER");
    const approved = await post(approver.headers, `/supplier-price-lists/${id}/approve`, {
      note: "Agreed in the meeting",
    });
    expect(approved.body.data).toMatchObject({
      status: "approved",
      decidedBy: { id: approver.user.id },
    });

    // A later list approved for next month does not apply today.
    const later = newId();
    await post(owner.headers, "/supplier-price-lists", {
      id: later,
      supplierId: supplier.id,
      effectiveFrom: addBusinessDays(today, 30),
      lines: [{ variantId: a.variantId, costPaisa: 11_000 }],
    });
    await post(owner.headers, `/supplier-price-lists/${later}/submit`);
    await post(approver.headers, `/supplier-price-lists/${later}/approve`, {});
    const current = await get(
      owner.headers,
      `/supplier-price-lists/current?supplierId=${supplier.id}`,
    );
    expect(current.body.data).toEqual([
      expect.objectContaining({
        costPaisa: 12_000,
        source: "price_list",
        priceListId: id,
        effectiveFrom: today,
      }),
    ]);
    const nextMonth = await get(
      owner.headers,
      `/supplier-price-lists/current?supplierId=${supplier.id}&on=${addBusinessDays(today, 31)}`,
    );
    expect(nextMonth.body.data[0]).toMatchObject({ costPaisa: 11_000, priceListId: later });

    // Requisition orders take the approved list's cost.
    const req = newId();
    const made = await post(owner.headers, "/requisitions", {
      id: req,
      lines: [{ variantId: a.variantId, qtyMilli: 2000 }],
    });
    await post(owner.headers, `/requisitions/${req}/submit`);
    await post(approver.headers, `/requisitions/${req}/approve`, {
      lines: [{ itemId: made.body.data.lines[0].id, approvedMilli: 2000 }],
    });
    const ordered = await post(owner.headers, "/requisitions/consolidate", {
      requisitionIds: [req],
    });
    expect(ordered.body.data.purchaseOrders[0].totalPaisa).toBe(24_000);
    const editApproved = await request(app)
      .patch(`/api/v1/supplier-price-lists/${id}`)
      .set(owner.headers)
      .send({ note: "late edit" });
    expect(editApproved.status).toBe(409);
  });
});

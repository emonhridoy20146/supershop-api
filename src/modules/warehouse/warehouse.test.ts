import { eq, sql } from "drizzle-orm";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { db } from "../../db/client";
import { auditLog, branches, locations } from "../../db/schema";
import { newId } from "../../lib/ids";
import { buildBranch } from "../../test/builders";
import { insertTestVariant } from "../inventory/test-helpers";
import {
  actor,
  api,
  app,
  expectLevelsMatchMovements,
  scene,
  staff,
  type Headers,
} from "../purchasing/test-support";

/** docs/03 §1: every bin balance equals the sum of its movements, and bins never exceed levels. */
async function expectBinsConsistent(variantId: string): Promise<void> {
  const mismatched = await db.execute<{ n: number }>(
    sql`select count(*)::int as n from bin_stock s
        full join (select bin_id, variant_id, batch_id, sum(qty_milli) as qty from bin_movements
                   where variant_id = ${variantId} group by bin_id, variant_id, batch_id) m
          on m.bin_id = s.bin_id and m.variant_id = s.variant_id
         and m.batch_id is not distinct from s.batch_id
        where coalesce(s.variant_id, m.variant_id) = ${variantId}
          and coalesce(s.qty_milli, 0) <> coalesce(m.qty, 0)`,
  );
  expect(mismatched.rows[0]?.n).toBe(0);
  const over = await db.execute<{ n: number }>(
    sql`select count(*)::int as n from (
          select b.location_id, s.batch_id, sum(s.qty_milli) as binned from bin_stock s
          join bins b on b.id = s.bin_id where s.variant_id = ${variantId}
          group by b.location_id, s.batch_id) x
        left join stock_levels l on l.location_id = x.location_id and l.variant_id = ${variantId}
         and l.batch_id is not distinct from x.batch_id
        where x.binned > greatest(coalesce(l.qty_milli, 0), 0)`,
  );
  expect(over.rows[0]?.n).toBe(0);
}

async function auditActions(entityId: string): Promise<string[]> {
  const rows = await db.select().from(auditLog).where(eq(auditLog.entityId, entityId));
  return rows.sort((x, y) => x.seq - y.seq).map((row) => row.action);
}

const bins = {
  create: (headers: Headers, body: object) =>
    request(app).post("/api/v1/bins").set(headers).send(body),
  generate: (headers: Headers, body: object) =>
    request(app).post("/api/v1/bins/generate").set(headers).send(body),
  move: (headers: Headers, body: object) =>
    request(app).post("/api/v1/bins/moves").set(headers).send(body),
  get: (headers: Headers, id: string) => request(app).get(`/api/v1/bins/${id}`).set(headers),
};

const tasks = (headers: Headers, query: string) =>
  request(app).get(`/api/v1/putaway-tasks?${query}`).set(headers);
const complete = (headers: Headers, id: string, body: object) =>
  request(app).post(`/api/v1/putaway-tasks/${id}/complete`).set(headers).send(body);
const check = (headers: Headers, body: object) =>
  request(app).post("/api/v1/quality-checks").set(headers).send(body);

/** A branch whose sales floor is laid out in three bins, and a posted receipt of 22 pieces. */
async function warehouse(options: { capacity?: number | null } = {}) {
  const base = await scene();
  const a = await insertTestVariant(db, { pricePaisa: 15_000 });
  const floor = base.location("FLOOR");
  const made: Record<string, string> = {};
  for (const [code, zone] of [
    ["A-01", "A"],
    ["A-02", "A"],
    ["B-01", "B"],
  ] as const) {
    const created = await bins.create(base.owner.headers, {
      id: newId(),
      locationId: floor,
      code,
      zone,
      capacityMilli: options.capacity === undefined ? 30_000 : options.capacity,
    });
    expect(created.status).toBe(201);
    made[code] = created.body.data.id;
  }
  const receive = async (qtyMilli: number, freeQtyMilli = 0) => {
    const body = {
      id: newId(),
      supplierId: base.supplier.id,
      supplierInvoiceNo: `INV-${newId().slice(-5)}`,
      supplierInvoiceDate: "2026-11-20",
      lines: [{ variantId: a.variantId, qtyMilli, freeQtyMilli, costPaisa: 10_000 }],
    };
    expect((await api.createReceipt(base.owner.headers, body)).status).toBe(201);
    const posted = await api.postReceipt(base.owner.headers, body.id);
    expect(posted.status).toBe(200);
    return { id: body.id, itemId: posted.body.data.lines[0].id as string };
  };
  return { ...base, a, floor, bin: (code: string) => made[code] ?? "", receive };
}

describe("warehouse branches (WMS-01)", () => {
  it("creates a warehouse that has no tills, and keeps tills out of it", async () => {
    const owner = await actor({ roles: ["owner"] });
    const body = {
      id: newId(),
      code: `D${newId().slice(-3).toUpperCase()}`,
      name: "Central DC",
      type: "warehouse",
    };
    const created = await request(app).post("/api/v1/branches").set(owner.headers).send(body);
    expect(created.status).toBe(201);
    expect(created.body.data).toMatchObject({ type: "warehouse", terminalCount: 0 });
    const till = await request(app)
      .post("/api/v1/terminals")
      .set(owner.headers)
      .send({ id: newId(), branchId: body.id, code: "C1", name: "Counter 1", type: "web" });
    expect(till.status).toBe(422);
    expect(till.body.error.details.rule).toBe("WAREHOUSE_NO_TILLS");
    const listed = await request(app).get("/api/v1/branches?type=warehouse").set(owner.headers);
    expect(listed.body.data.map((branch: { id: string }) => branch.id)).toContain(body.id);
    expect(listed.body.data.every((branch: { type: string }) => branch.type === "warehouse")).toBe(
      true,
    );
  });

  it("refuses to turn a branch with active counters into a warehouse", async () => {
    const owner = await actor({ roles: ["owner"] });
    const branch = await buildBranch(db);
    const till = { id: newId(), branchId: branch.id, code: "C1", name: "Counter 1", type: "web" };
    expect(
      (await request(app).post("/api/v1/terminals").set(owner.headers).send(till)).status,
    ).toBe(201);
    const patch = () =>
      request(app)
        .patch(`/api/v1/branches/${branch.id}`)
        .set(owner.headers)
        .send({ type: "warehouse" });
    const refused = await patch();
    expect(refused.status).toBe(422);
    expect(refused.body.error.details).toMatchObject({
      rule: "WAREHOUSE_NO_TILLS",
      activeTerminals: 1,
    });
    await request(app)
      .post(`/api/v1/terminals/${till.id}/deactivate`)
      .set(owner.headers)
      .send({ reason: "Moved to the new DC" });
    expect((await patch()).body.data.type).toBe("warehouse");
    const reactivate = await request(app)
      .post(`/api/v1/terminals/${till.id}/activate`)
      .set(owner.headers)
      .send({});
    expect(reactivate.body.error.details.rule).toBe("WAREHOUSE_NO_TILLS");
    const [row] = await db.select().from(branches).where(eq(branches.id, branch.id));
    expect(row?.type).toBe("warehouse");
  });
});

describe("bins (WMS-02)", () => {
  it("creates, lays out, labels and edits bins; guards codes, capacity and stock", async () => {
    const { owner, branch, floor, a, bin, receive } = await warehouse();
    const duplicate = await bins.create(owner.headers, {
      id: newId(),
      locationId: floor,
      code: "a-01",
      zone: "A",
    });
    expect(duplicate.status).toBe(409);
    expect(duplicate.body.error.details).toMatchObject({ reason: "DUPLICATE", field: "code" });

    const layout = {
      locationId: floor,
      zone: "C",
      aisles: { from: 1, to: 2 },
      racks: { from: 1, to: 2 },
      shelves: { from: 1, to: 3 },
      capacityMilli: 50_000,
    };
    const generated = await bins.generate(owner.headers, layout);
    expect(generated.status).toBe(201);
    expect(generated.body.data.created).toHaveLength(12);
    expect(generated.body.data.created[0]).toMatchObject({
      code: "C-01-01-1",
      zone: "C",
      aisle: "01",
      rack: "01",
      shelf: "1",
      capacityMilli: 50_000,
      usedMilli: 0,
      freeMilli: 50_000,
      location: { code: "FLOOR" },
      branch: { id: branch.id },
    });
    const again = await bins.generate(owner.headers, { ...layout, shelves: { from: 1, to: 4 } });
    expect(again.body.data.created).toHaveLength(4);
    expect(again.body.data.skippedCodes).toHaveLength(12);

    const labels = await request(app)
      .post("/api/v1/bins/labels")
      .set(owner.headers)
      .send({ binIds: [generated.body.data.created[5].id] });
    expect(labels.body.data).toEqual([
      expect.objectContaining({
        code: "C-01-02-3",
        barcode: "C-01-02-3",
        locationCode: "FLOOR",
        path: "Zone C · Aisle 01 · Rack 02 · Shelf 3",
      }),
    ]);

    const listed = await request(app)
      .get(`/api/v1/bins?branchId=${branch.id}&zone=C&pageSize=100`)
      .set(owner.headers);
    expect(listed.body.meta.total).toBe(16);

    // Stock in a bin: its capacity cannot drop below it, and it cannot be deactivated.
    await receive(10_000);
    const [task] = (await tasks(owner.headers, `branchId=${branch.id}&status=open`)).body.data;
    expect((await complete(owner.headers, task.id, { binId: bin("A-01") })).status).toBe(200);
    const shrink = await request(app)
      .patch(`/api/v1/bins/${bin("A-01")}`)
      .set(owner.headers)
      .send({ capacityMilli: 5000 });
    expect(shrink.body.error.details.rule).toBe("BIN_CAPACITY_EXCEEDED");
    const off = await request(app)
      .patch(`/api/v1/bins/${bin("A-01")}`)
      .set(owner.headers)
      .send({ isActive: false });
    expect(off.body.error.details.rule).toBe("BIN_NOT_EMPTY");
    const detail = await bins.get(owner.headers, bin("A-01"));
    expect(detail.body.data).toMatchObject({
      usedMilli: 10_000,
      freeMilli: 20_000,
      productCount: 1,
    });
    expect(detail.body.data.stock).toEqual([
      expect.objectContaining({
        variant: expect.objectContaining({ id: a.variantId }),
        qtyMilli: 10_000,
      }),
    ]);
    const renamed = await request(app)
      .patch(`/api/v1/bins/${bin("B-01")}`)
      .set(owner.headers)
      .send({ isActive: false, capacityMilli: null });
    expect(renamed.body.data).toMatchObject({
      isActive: false,
      capacityMilli: null,
      freeMilli: null,
    });
    expect(await auditActions(bin("B-01"))).toEqual(["bin.created", "bin.updated"]);
  });

  it("closes bins to other branches and to users without the permission", async () => {
    const { owner, floor, bin } = await warehouse();
    const other = await buildBranch(db);
    const outsider = await staff(other.id, ["warehouse.view", "bin.manage", "putaway.perform"]);
    expect((await bins.get(outsider.headers, bin("A-01"))).status).toBe(404);
    const foreign = await bins.create(outsider.headers, {
      id: newId(),
      locationId: floor,
      code: "X-01",
      zone: "X",
    });
    expect(foreign.status).toBe(404);
    const viewer = await staff(other.id, ["warehouse.view"]);
    expect(
      (await bins.create(viewer.headers, { id: newId(), locationId: floor, code: "X", zone: "X" }))
        .status,
    ).toBe(403);
    expect((await request(app).get("/api/v1/bins").set(owner.headers)).status).toBe(200);
  });
});

describe("put-away (WMS-03)", () => {
  it("opens a task per received line, suggests a bin, and splits partial put-aways", async () => {
    const { owner, branch, a, bin, receive } = await warehouse();
    const receipt = await receive(20_000, 2000);
    const open = await tasks(owner.headers, `goodsReceiptId=${receipt.id}`);
    expect(open.body.data).toHaveLength(1);
    expect(open.body.data[0]).toMatchObject({
      qtyMilli: 22_000,
      status: "open",
      location: { code: "FLOOR" },
      goodsReceipt: { id: receipt.id, lineNo: 1 },
      suggestedBin: { code: "A-01", freeMilli: 30_000 },
      suggestionReason: "empty_bin",
    });
    const unbinned = await request(app)
      .get(`/api/v1/bins/unbinned?locationId=${open.body.data[0].location.id}`)
      .set(owner.headers);
    expect(unbinned.body.data).toEqual([
      expect.objectContaining({ onHandMilli: 22_000, binnedMilli: 0, unbinnedMilli: 22_000 }),
    ]);

    // 15 into A-02 (not the suggestion); 7 stay open with a fresh suggestion.
    const taskId = open.body.data[0].id;
    const partial = await complete(owner.headers, taskId, { binId: bin("A-02"), qtyMilli: 15_000 });
    expect(partial.body.data).toMatchObject({
      status: "done",
      qtyMilli: 15_000,
      doneBin: { code: "A-02" },
      doneBy: { id: owner.user.id },
    });
    expect((await complete(owner.headers, taskId, { binId: bin("A-02") })).status).toBe(200);
    const rest = await tasks(owner.headers, `goodsReceiptId=${receipt.id}&status=open`);
    expect(rest.body.data).toEqual([
      expect.objectContaining({
        qtyMilli: 7000,
        suggestedBin: expect.objectContaining({ code: "A-02", freeMilli: 15_000 }),
        suggestionReason: "same_product",
      }),
    ]);
    // A full bin refuses more than its room; a bin of another location is refused.
    const tooMuch = await receive(40_000);
    const [big] = (await tasks(owner.headers, `goodsReceiptId=${tooMuch.id}`)).body.data;
    expect(big.suggestedBin).toBeNull();
    const over = await complete(owner.headers, big.id, { binId: bin("A-02") });
    expect(over.body.error.details.rule).toBe("BIN_CAPACITY_EXCEEDED");
    const done = await complete(owner.headers, rest.body.data[0].id, { binId: bin("A-02") });
    expect(done.body.data.status).toBe("done");
    const cancelled = await request(app)
      .post(`/api/v1/putaway-tasks/${big.id}/cancel`)
      .set(owner.headers)
      .send({ reason: "Kept on the dock for cross-dock" });
    expect(cancelled.body.data.status).toBe("cancelled");
    const closed = await complete(owner.headers, big.id, { binId: bin("B-01") });
    expect(closed.body.error.details.rule).toBe("PUTAWAY_CLOSED");

    const stock = await request(app)
      .get(`/api/v1/bins/stock?branchId=${branch.id}&variantId=${a.variantId}`)
      .set(owner.headers);
    expect(stock.body.data).toEqual([
      expect.objectContaining({ bin: expect.objectContaining({ code: "A-02" }), qtyMilli: 22_000 }),
    ]);
    await expectBinsConsistent(a.variantId);
    await expectLevelsMatchMovements(a.variantId);
  });

  it("does not promise the same unbinned units to two tasks", async () => {
    const { owner, a, receive, floor } = await warehouse();
    const receipt = await receive(10_000);
    const manual = (qtyMilli: number) =>
      request(app)
        .post("/api/v1/putaway-tasks")
        .set(owner.headers)
        .send({ id: newId(), locationId: floor, variantId: a.variantId, qtyMilli });
    // The receipt's own task already covers all 10.
    expect((await manual(1000)).body.error.details.rule).toBe("BIN_STOCK_SHORT");
    const [task] = (await tasks(owner.headers, `goodsReceiptId=${receipt.id}`)).body.data;
    await request(app)
      .post(`/api/v1/putaway-tasks/${task.id}/cancel`)
      .set(owner.headers)
      .send({ reason: "Re-planned by hand" });
    expect((await manual(6000)).status).toBe(201);
    const over = await manual(5000);
    expect(over.body.error.details).toMatchObject({
      rule: "BIN_STOCK_SHORT",
      availableMilli: 4000,
    });
    const unbinned = await request(app)
      .get(`/api/v1/bins/unbinned?locationId=${floor}`)
      .set(owner.headers);
    expect(unbinned.body.data).toEqual([
      expect.objectContaining({ unbinnedMilli: 10_000, openTaskMilli: 6000 }),
    ]);
  });

  it("suggests a bin in the zone of the product's category", async () => {
    const { owner, branch, a, receive } = await warehouse();
    const [product] = await db
      .execute<{ category_id: string }>(
        sql`select p.category_id from variants v join products p on p.id = v.product_id where v.id = ${a.variantId}`,
      )
      .then((result) => result.rows);
    const zones = await request(app)
      .put(`/api/v1/putaway-tasks/zones?branchId=${branch.id}`)
      .set(owner.headers)
      .send({ rules: [{ categoryId: product?.category_id, zone: "b" }] });
    expect(zones.status).toBe(200);
    expect(zones.body.data).toEqual([expect.objectContaining({ zone: "B" })]);
    const receipt = await receive(5000);
    const [task] = (await tasks(owner.headers, `goodsReceiptId=${receipt.id}`)).body.data;
    expect(task).toMatchObject({
      suggestedBin: { code: "B-01" },
      suggestionReason: "category_zone",
    });
  });

  it("moves stock between bins idempotently and keeps bins within the location's stock", async () => {
    const { owner, a, bin, receive, location } = await warehouse({ capacity: null });
    const receipt = await receive(10_000);
    const [task] = (await tasks(owner.headers, `goodsReceiptId=${receipt.id}`)).body.data;
    await complete(owner.headers, task.id, { binId: bin("A-01") });
    const body = {
      id: newId(),
      variantId: a.variantId,
      qtyMilli: 4000,
      fromBinId: bin("A-01"),
      toBinId: bin("B-01"),
    };
    const moved = await bins.move(owner.headers, body);
    expect(moved.status).toBe(200);
    expect(moved.body.data).toMatchObject({
      from: { code: "A-01" },
      to: { code: "B-01" },
      qtyMilli: 4000,
    });
    expect((await bins.move(owner.headers, body)).status).toBe(200);
    expect((await bins.get(owner.headers, bin("B-01"))).body.data.usedMilli).toBe(4000);
    const short = await bins.move(owner.headers, { ...body, id: newId(), qtyMilli: 9000 });
    expect(short.body.error.details.rule).toBe("BIN_STOCK_SHORT");
    // Nothing is waiting outside the bins, so nothing can be binned from there.
    const fromDock = await bins.move(owner.headers, {
      ...body,
      id: newId(),
      fromBinId: null,
      qtyMilli: 1000,
    });
    expect(fromDock.body.error.details.rule).toBe("BIN_STOCK_SHORT");

    // Stock leaving the location (a move to damaged goods) leaves the bins too, pickable first.
    const relocated = await request(app)
      .post("/api/v1/stock-relocations")
      .set(owner.headers)
      .send({
        id: newId(),
        fromLocationId: location("FLOOR"),
        toLocationId: location("DMG"),
        reason: "Crushed cartons",
        lines: [{ variantId: a.variantId, qtyMilli: 7000 }],
      });
    expect(relocated.status).toBe(201);
    expect((await bins.get(owner.headers, bin("A-01"))).body.data.usedMilli).toBe(0);
    expect((await bins.get(owner.headers, bin("B-01"))).body.data.usedMilli).toBe(3000);
    await expectBinsConsistent(a.variantId);
    expect(await expectLevelsMatchMovements(a.variantId)).toBe(10_000);
  });
});

describe("quality checks (WMS-09)", () => {
  it("accepts, rejects and quarantines receipt lines; releases quarantine back to stock", async () => {
    const { owner, branch, a, receive, location } = await warehouse();
    const receipt = await receive(10_000);
    const quarantine = {
      id: newId(),
      goodsReceiptItemId: receipt.itemId,
      result: "quarantine",
      qtyMilli: 3000,
      reason: "Seal broken",
    };
    const held = await check(owner.headers, quarantine);
    expect(held.status).toBe(201);
    expect(held.body.data).toMatchObject({
      result: "quarantine",
      qtyMilli: 3000,
      goodsReceipt: { id: receipt.id },
      lineNo: 1,
      checkedBy: { id: owner.user.id },
      releasedAt: null,
    });
    expect((await check(owner.headers, quarantine)).status).toBe(200);
    const [quar] = await db
      .select()
      .from(locations)
      .where(sql`${locations.branchId} = ${branch.id} and ${locations.type} = 'quarantine'`);
    expect(quar).toMatchObject({ code: "QUAR", isSellable: false });
    const rejected = await check(owner.headers, {
      id: newId(),
      goodsReceiptItemId: receipt.itemId,
      result: "reject",
      qtyMilli: 1000,
      reason: "Expired on arrival",
    });
    expect(rejected.status).toBe(201);
    const accepted = await check(owner.headers, {
      id: newId(),
      goodsReceiptItemId: receipt.itemId,
      result: "accept",
      qtyMilli: 6000,
    });
    expect(accepted.status).toBe(201);
    const extra = await check(owner.headers, {
      id: newId(),
      goodsReceiptItemId: receipt.itemId,
      result: "accept",
      qtyMilli: 1,
    });
    expect(extra.body.error.details.rule).toBe("QUALITY_QTY_EXCEEDED");

    // Units moved out need no put-away: the open task shrank from 10 to 6.
    const [task] = (await tasks(owner.headers, `goodsReceiptId=${receipt.id}`)).body.data;
    expect(task).toMatchObject({ status: "open", qtyMilli: 6000 });
    const levels = await db.execute<{ code: string; qty: number }>(
      sql`select l.code, sum(s.qty_milli)::int as qty from stock_levels s join locations l on l.id = s.location_id
          where s.variant_id = ${a.variantId} group by l.code order by l.code`,
    );
    expect(levels.rows).toEqual([
      { code: "DMG", qty: 1000 },
      { code: "FLOOR", qty: 6000 },
      { code: "QUAR", qty: 3000 },
    ]);
    const summary = await request(app)
      .get(`/api/v1/quality-checks/receipts/${receipt.id}`)
      .set(owner.headers);
    expect(summary.body.data.lines).toEqual([
      expect.objectContaining({
        receivedMilli: 10_000,
        acceptedMilli: 6000,
        rejectedMilli: 1000,
        quarantinedMilli: 3000,
        uncheckedMilli: 0,
      }),
    ]);
    const openList = await request(app)
      .get(`/api/v1/quality-checks?branchId=${branch.id}&openQuarantine=true`)
      .set(owner.headers);
    expect(openList.body.data.map((row: { id: string }) => row.id)).toEqual([quarantine.id]);

    // Releasing needs `quality.release`; it then goes back to the floor with a put-away task.
    const checker = await staff(branch.id, ["warehouse.view", "quality.check"]);
    const denied = await request(app)
      .post(`/api/v1/quality-checks/${quarantine.id}/release`)
      .set(checker.headers)
      .send({ to: "stock", note: "Supplier confirmed the seal" });
    expect(denied.status).toBe(403);
    const released = await request(app)
      .post(`/api/v1/quality-checks/${quarantine.id}/release`)
      .set(owner.headers)
      .send({ to: "stock", note: "Supplier confirmed the seal" });
    expect(released.body.data).toMatchObject({
      releasedTo: "stock",
      releasedBy: { id: owner.user.id },
    });
    const twice = await request(app)
      .post(`/api/v1/quality-checks/${quarantine.id}/release`)
      .set(owner.headers)
      .send({ to: "damaged", note: "Again" });
    expect(twice.body.error.details.rule).toBe("QUALITY_NOT_RELEASABLE");
    const openTasks = await tasks(
      owner.headers,
      `branchId=${branch.id}&status=open&variantId=${a.variantId}`,
    );
    expect(
      openTasks.body.data
        .map((row: { qtyMilli: number; refType: string | null }) => [row.qtyMilli, row.refType])
        .sort(),
    ).toEqual([
      [3000, "quality_release"],
      [6000, null],
    ]);
    const floorQty = await db.execute<{ qty: number }>(
      sql`select coalesce(sum(qty_milli), 0)::int as qty from stock_levels
          where variant_id = ${a.variantId} and location_id = ${location("FLOOR")}`,
    );
    expect(floorQty.rows[0]?.qty).toBe(9000);
    expect(await auditActions(quarantine.id)).toEqual(["quality.checked", "quality.released"]);
    expect(await expectLevelsMatchMovements(a.variantId)).toBe(10_000);
  });

  it("checks only posted receipts of the user's branches", async () => {
    const { owner, a, supplier, receive } = await warehouse();
    const draft = {
      id: newId(),
      supplierId: supplier.id,
      supplierInvoiceNo: "INV-DRAFT",
      supplierInvoiceDate: "2026-11-20",
      lines: [{ variantId: a.variantId, qtyMilli: 1000, costPaisa: 10_000 }],
    };
    const created = await api.createReceipt(owner.headers, draft);
    const draftItem = created.body.data.lines[0].id;
    const notPosted = await check(owner.headers, {
      id: newId(),
      goodsReceiptItemId: draftItem,
      result: "accept",
      qtyMilli: 1000,
    });
    expect(notPosted.body.error.details.rule).toBe("RECEIPT_NOT_POSTED");
    const receipt = await receive(1000);
    const other = await buildBranch(db);
    const outsider = await staff(other.id, ["warehouse.view", "quality.check"]);
    const foreign = await check(outsider.headers, {
      id: newId(),
      goodsReceiptItemId: receipt.itemId,
      result: "accept",
      qtyMilli: 1000,
    });
    expect(foreign.status).toBe(404);
    const summary = await request(app)
      .get(`/api/v1/quality-checks/receipts/${receipt.id}`)
      .set(outsider.headers);
    expect(summary.status).toBe(404);
  });
});

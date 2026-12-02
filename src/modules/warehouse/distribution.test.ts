import { eq, sql } from "drizzle-orm";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { db } from "../../db/client";
import { branches, variantBranch } from "../../db/schema";
import { newId } from "../../lib/ids";
import { buildBranch } from "../../test/builders";
import { insertTestVariant } from "../inventory/test-helpers";
import { api, app, openingStock, scene, staff, type Headers } from "../purchasing/test-support";

const post = (headers: Headers, path: string, body: object = {}) =>
  request(app).post(`/api/v1${path}`).set(headers).send(body);
const get = (headers: Headers, path: string) => request(app).get(`/api/v1${path}`).set(headers);

/** docs/03 §3.1 per branch: levels equal their movements, and the cached on-hand equals both. */
async function expectStockConsistent(variantId: string): Promise<number> {
  const bad = await db.execute<{ n: number }>(
    sql`select count(*)::int as n from (
          select l.branch_id, sum(l.qty_milli) as levels,
            (select coalesce(sum(m.qty_milli), 0) from stock_movements m
              where m.variant_id = ${variantId} and m.branch_id = l.branch_id) as moved,
            (select c.on_hand_milli from variant_costs c
              where c.variant_id = ${variantId} and c.branch_id = l.branch_id) as cached
          from stock_levels l where l.variant_id = ${variantId} group by l.branch_id) x
        where x.levels <> x.moved or x.levels <> coalesce(x.cached, 0)`,
  );
  expect(bad.rows[0]?.n).toBe(0);
  const total = await db.execute<{ qty: number }>(
    sql`select coalesce(sum(qty_milli), 0)::int as qty from stock_levels where variant_id = ${variantId}`,
  );
  return total.rows[0]?.qty ?? 0;
}

async function levelsOf(variantId: string, branchId: string) {
  const result = await db.execute<{ code: string; qty: number }>(
    sql`select l.code, sum(s.qty_milli)::int as qty from stock_levels s
        join locations l on l.id = s.location_id
        where s.variant_id = ${variantId} and s.branch_id = ${branchId} and s.qty_milli <> 0
        group by l.code order by l.code`,
  );
  return Object.fromEntries(result.rows.map((row) => [row.code, row.qty]));
}

/**
 * A warehouse (the purchasing scene's branch, turned into a DC) holding 100 of A (60 of them in
 * bin A-01) and 20 of B, and a store with min/max for both and nothing on hand.
 */
async function network() {
  const base = await scene();
  const dc = base.branch;
  await db.update(branches).set({ type: "warehouse" }).where(eq(branches.id, dc.id));
  const store = await buildBranch(db);
  const dcHeaders = base.owner.headers;
  const storeHeaders = { ...base.owner.headers, "X-Branch-Id": store.id };
  const a = await insertTestVariant(db, { pricePaisa: 15_000 });
  const b = await insertTestVariant(db, { pricePaisa: 9_000 });
  expect(
    (
      await openingStock(dcHeaders, [
        { variantId: a.variantId, qtyMilli: 100_000, unitCostPaisa: 10_000 },
        { variantId: b.variantId, qtyMilli: 20_000, unitCostPaisa: 6_000 },
      ])
    ).status,
  ).toBe(201);
  const bin = await post(dcHeaders, "/bins", {
    id: newId(),
    locationId: base.location("FLOOR"),
    code: "A-01",
    zone: "A",
  });
  expect(bin.status).toBe(201);
  const binned = await post(dcHeaders, "/bins/moves", {
    id: newId(),
    variantId: a.variantId,
    qtyMilli: 60_000,
    fromBinId: null,
    toBinId: bin.body.data.id,
  });
  expect(binned.status).toBe(200);
  await db.insert(variantBranch).values([
    {
      id: newId(),
      variantId: a.variantId,
      branchId: store.id,
      minQtyMilli: 10_000,
      maxQtyMilli: 30_000,
    },
    {
      id: newId(),
      variantId: b.variantId,
      branchId: store.id,
      minQtyMilli: 5000,
      maxQtyMilli: 10_000,
    },
  ]);
  return { ...base, dc, store, dcHeaders, storeHeaders, a, b, binId: bin.body.data.id as string };
}

describe("replenishment → pick → ship → receive (WMS-04…07)", () => {
  it("runs a branch's request from the warehouse to its shelves", async () => {
    const { dc, store, dcHeaders, storeHeaders, a, b, binId } = await network();
    const setting = await request(app)
      .put("/api/v1/settings/inventory.replenishFromWarehouseId")
      .set(dcHeaders)
      .send({ value: dc.id, branchId: store.id });
    expect(setting.status).toBe(200);

    // WMS-04: drafted from min/max, sent, approved into a transfer.
    const id = newId();
    const drafted = await post(storeHeaders, "/replenishments/generate", { id });
    expect(drafted.status).toBe(201);
    expect(drafted.body.data).toMatchObject({
      status: "draft",
      source: "auto",
      fromBranch: { id: dc.id },
      toBranch: { id: store.id },
    });
    const lineOf = (variantId: string) =>
      drafted.body.data.lines.find(
        (line: { variant: { id: string } }) => line.variant.id === variantId,
      );
    expect(lineOf(a.variantId)).toMatchObject({
      requestedMilli: 30_000,
      warehouseAvailableMilli: 100_000,
      branchOnHandMilli: 0,
    });
    expect(lineOf(a.variantId).reason).toContain("Out of stock");
    expect(lineOf(b.variantId)).toMatchObject({ requestedMilli: 10_000 });
    expect((await post(storeHeaders, `/replenishments/${id}/submit`)).body.data.status).toBe(
      "requested",
    );
    const requester = await staff(store.id, ["stock.view", "replenishment.request"]);
    expect(
      (await post(requester.headers, `/replenishments/${id}/approve`, { lines: [] })).status,
    ).toBe(403);
    const approveBody = (bQty: number) => ({
      lines: [
        { itemId: lineOf(a.variantId).id, approvedMilli: 30_000 },
        { itemId: lineOf(b.variantId).id, approvedMilli: bQty },
      ],
    });
    expect(
      (await post(dcHeaders, `/replenishments/${id}/approve`, approveBody(12_000))).status,
    ).toBe(400);
    const approved = await post(dcHeaders, `/replenishments/${id}/approve`, approveBody(10_000));
    expect(approved.status).toBe(200);
    expect(approved.body.data).toMatchObject({
      status: "approved",
      transfer: { status: "requested" },
    });
    const transferId = approved.body.data.transfer.id as string;
    // What is promised is no longer free: a second request for 15 of B finds only 10.
    const second = newId();
    await post(storeHeaders, "/replenishments", {
      id: second,
      fromBranchId: dc.id,
      lines: [{ variantId: b.variantId, requestedMilli: 15_000 }],
    });
    await post(storeHeaders, `/replenishments/${second}/submit`);
    const secondLine = (await get(dcHeaders, `/replenishments/${second}`)).body.data.lines[0];
    expect(secondLine.warehouseAvailableMilli).toBe(10_000);
    const short = await post(dcHeaders, `/replenishments/${second}/approve`, {
      lines: [{ itemId: secondLine.id, approvedMilli: 15_000 }],
    });
    expect(short.body.error.details.rule).toBe("WAREHOUSE_STOCK_SHORT");

    // WMS-05: one pick list; A comes from bin A-01, B from unbinned stock.
    const lists = await post(dcHeaders, "/pick-lists", { transferIds: [transferId] });
    expect(lists.status).toBe(201);
    const [list] = lists.body.data;
    expect(list).toMatchObject({ waveNo: null, status: "open", totalMilli: 40_000 });
    expect(
      list.lines.map((line: { bin: { code: string } | null; qtyMilli: number }) => [
        line.bin?.code ?? null,
        line.qtyMilli,
      ]),
    ).toEqual([
      ["A-01", 30_000],
      [null, 10_000],
    ]);
    expect((await get(dcHeaders, `/replenishments/${id}`)).body.data.status).toBe("picking");
    const notPacked = await post(dcHeaders, "/shipments", { id: newId(), transferId });
    expect(notPacked.body.error.details.rule).toBe("SHIPMENT_NOT_PACKED");

    const [lineA, lineB] = list.lines;
    const pick = (line: { id: string }, body: object) =>
      post(dcHeaders, `/pick-lists/${list.id}/lines/${line.id}/pick`, body);
    const wrongBin = await pick(lineA, {
      pickedMilli: 30_000,
      binCode: "B-09",
      productCode: a.sku,
    });
    expect(wrongBin.body.error.details).toMatchObject({
      rule: "PICK_SCAN_MISMATCH",
      field: "binCode",
    });
    const wrongItem = await pick(lineA, {
      pickedMilli: 30_000,
      binCode: "A-01",
      productCode: b.sku,
    });
    expect(wrongItem.body.error.details).toMatchObject({
      rule: "PICK_SCAN_MISMATCH",
      field: "productCode",
    });
    expect((await post(dcHeaders, `/pick-lists/${list.id}/complete`)).body.error.details.rule).toBe(
      "PICK_INCOMPLETE",
    );
    expect(
      (await pick(lineA, { pickedMilli: 30_000, binCode: "A-01", productCode: a.sku })).status,
    ).toBe(200);
    const picked = await pick(lineB, { pickedMilli: 8000, productCode: b.sku });
    expect(picked.body.data).toMatchObject({ status: "picking", pickedMilli: 38_000 });
    expect((await get(dcHeaders, `/bins/${binId}`)).body.data.usedMilli).toBe(30_000);
    expect((await post(dcHeaders, `/pick-lists/${list.id}/complete`)).body.data.status).toBe(
      "picked",
    );
    expect((await post(dcHeaders, `/pick-lists/${list.id}/pack`)).body.data.status).toBe("packed");

    // WMS-06: packed, then dispatched with a vehicle and a driver.
    const shipmentId = newId();
    const packed = await post(dcHeaders, "/shipments", { id: shipmentId, transferId });
    expect(packed.status).toBe(201);
    expect(packed.body.data).toMatchObject({
      status: "packed",
      gatePassNo: null,
      crossDock: false,
    });
    const noVan = await post(dcHeaders, `/shipments/${shipmentId}/dispatch`, {
      driverName: "Rahim",
    });
    expect(noVan.body.error.details.rule).toBe("SHIPMENT_NEEDS_TRANSPORT");
    const van = await post(dcHeaders, "/vehicles", {
      id: newId(),
      regNo: `dhaka metro-${newId().slice(-4)}`,
      type: "van",
      capacityKg: 1500,
      branchId: dc.id,
    });
    expect(van.status).toBe(201);
    const sent = await post(dcHeaders, `/shipments/${shipmentId}/dispatch`, {
      vehicleId: van.body.data.id,
      driverName: "Rahim",
      driverPhone: "01711000000",
    });
    expect(sent.status).toBe(200);
    expect(sent.body.data).toMatchObject({
      status: "dispatched",
      vehicle: { id: van.body.data.id },
      driver: { name: "Rahim", phone: "01711000000" },
      transfer: { status: "dispatched" },
    });
    expect(sent.body.data.gatePassNo).toMatch(/^GP/);
    expect(sent.body.data.transfer.challanNo).not.toBeNull();
    type ShipLine = { itemId: string; variant: { id: string }; dispatchedMilli: number };
    const shipLine = (variantId: string): ShipLine =>
      sent.body.data.lines.find((line: ShipLine) => line.variant.id === variantId);
    expect(shipLine(a.variantId).dispatchedMilli).toBe(30_000);
    expect(shipLine(b.variantId).dispatchedMilli).toBe(8000);
    const pass = await get(dcHeaders, `/shipments/${shipmentId}/gate-pass`);
    expect(pass.body.data).toMatchObject({
      gatePassNo: sent.body.data.gatePassNo,
      vehicleRegNo: van.body.data.regNo,
      driverName: "Rahim",
      lineCount: 2,
      totalMilli: 38_000,
    });
    expect((await get(dcHeaders, `/replenishments/${id}`)).body.data.status).toBe("dispatched");
    const direct = await post(storeHeaders, `/transfers/${transferId}/receive`, {
      lines: sent.body.data.lines.map((line: { itemId: string }) => ({
        itemId: line.itemId,
        receivedMilli: 0,
      })),
    });
    expect(direct.body.error.details.rule).toBe("TRANSFER_HAS_SHIPMENT");

    // WMS-07: the store finds 2 of A missing and 2 more damaged.
    const shipA = shipLine(a.variantId);
    const shipB = shipLine(b.variantId);
    const received = await post(storeHeaders, `/shipments/${shipmentId}/receive`, {
      lines: [
        {
          itemId: shipA.itemId,
          receivedMilli: 28_000,
          damagedMilli: 2000,
          note: "Two cartons crushed",
        },
        { itemId: shipB.itemId, receivedMilli: 8000 },
      ],
    });
    expect(received.status).toBe(200);
    expect(received.body.data.status).toBe("received_with_discrepancy");
    expect(received.body.data.discrepancies).toEqual([
      expect.objectContaining({
        variant: expect.objectContaining({ id: a.variantId }),
        expectedMilli: 30_000,
        receivedMilli: 28_000,
        damagedMilli: 2000,
        differenceMilli: -2000,
        note: "Two cartons crushed",
      }),
    ]);
    // Shortage stays on the books until its transit-loss adjustment is approved.
    expect(await levelsOf(a.variantId, store.id)).toEqual({ DMG: 2000, FLOOR: 28_000 });
    expect(await levelsOf(b.variantId, store.id)).toEqual({ FLOOR: 8000 });
    expect(await levelsOf(a.variantId, dc.id)).toEqual({ FLOOR: 70_000 });
    expect((await get(dcHeaders, `/replenishments/${id}`)).body.data.status).toBe("received");
    expect(await expectStockConsistent(a.variantId)).toBe(100_000);
    expect(await expectStockConsistent(b.variantId)).toBe(20_000);
  });

  it("plans waves, guards permissions, and returns cancelled picks to put-away", async () => {
    const { dc, store, dcHeaders, a, binId } = await network();
    const other = await buildBranch(db);
    const transfer = async (toBranchId: string) => {
      const id = newId();
      const created = await post(dcHeaders, "/transfers", {
        id,
        fromBranchId: dc.id,
        toBranchId,
        lines: [{ variantId: a.variantId, qtyMilli: 5000 }],
      });
      expect(created.status).toBe(201);
      return id;
    };
    const t1 = await transfer(store.id);
    const t2 = await transfer(other.id);
    const picker = await staff(dc.id, ["stock.view", "warehouse.view", "pick.perform"]);
    const denied = await post(picker.headers, "/pick-lists", { transferIds: [t1, t2] });
    expect(denied.status).toBe(403);
    const wave = await post(dcHeaders, "/pick-lists", {
      transferIds: [t1, t2],
      assignedTo: picker.user.id,
    });
    expect(wave.status).toBe(201);
    const [first, second] = wave.body.data;
    expect(first.waveNo).not.toBeNull();
    expect(second.waveNo).toBe(first.waveNo);
    expect(first.assignedTo).toMatchObject({ id: picker.user.id });
    // Supervisors choose pickers and drivers without `user.view`.
    const supervisor = await staff(dc.id, [
      "stock.view",
      "warehouse.view",
      "pick.perform",
      "wave.manage",
      "transfer.view",
      "shipment.dispatch",
    ]);
    const pickers = await get(supervisor.headers, `/pick-lists/pickers?branchId=${dc.id}`);
    expect(pickers.status).toBe(200);
    expect(pickers.body.data).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: picker.user.id, openWork: 2 }),
        expect.objectContaining({ id: supervisor.user.id, openWork: 0 }),
      ]),
    );
    expect(Object.keys(pickers.body.data[0]).sort()).toEqual(["id", "name", "openWork", "phone"]);
    const drivers = await get(supervisor.headers, `/shipments/drivers?branchId=${dc.id}`);
    expect(drivers.body.data.map((row: { id: string }) => row.id)).toContain(picker.user.id);
    expect((await get(supervisor.headers, `/shipments/drivers?branchId=${other.id}`)).status).toBe(
      403,
    );
    const again = await post(dcHeaders, "/pick-lists", { transferIds: [t1] });
    expect(again.status).toBe(400);

    // The picker scans one line, then the list is cancelled: the units go back via put-away.
    const scanned = await post(
      picker.headers,
      `/pick-lists/${first.id}/lines/${first.lines[0].id}/pick`,
      {
        pickedMilli: 5000,
        binCode: "A-01",
        productCode: a.sku,
      },
    );
    expect(scanned.status).toBe(200);
    expect((await get(dcHeaders, `/bins/${binId}`)).body.data.usedMilli).toBe(55_000);
    const blocked = await post(dcHeaders, `/transfers/${t1}/cancel`, { reason: "Not needed" });
    expect(blocked.status).toBe(409);
    const cancelled = await post(dcHeaders, `/pick-lists/${first.id}/cancel`, {
      reason: "Order changed",
    });
    expect(cancelled.body.data.status).toBe("cancelled");
    const tasks = await get(dcHeaders, `/putaway-tasks?branchId=${dc.id}&status=open`);
    expect(tasks.body.data).toEqual([
      expect.objectContaining({
        qtyMilli: 5000,
        refType: "pick_cancel",
        suggestedBin: expect.objectContaining({ code: "A-01" }),
      }),
    ]);
    expect(
      (await post(dcHeaders, `/transfers/${t1}/cancel`, { reason: "Not needed" })).status,
    ).toBe(200);
  });
});

describe("cross-dock (WMS-08)", () => {
  it("forwards received goods to branches without put-away, within what is usable", async () => {
    const { dc, store, dcHeaders, storeHeaders, a, supplier } = await network();
    const receiptId = newId();
    await api.createReceipt(dcHeaders, {
      id: receiptId,
      supplierId: supplier.id,
      supplierInvoiceNo: "INV-XD1",
      supplierInvoiceDate: "2026-11-20",
      lines: [{ variantId: a.variantId, qtyMilli: 20_000, costPaisa: 10_000 }],
    });
    const posted = await api.postReceipt(dcHeaders, receiptId);
    expect(posted.status).toBe(200);
    const itemId = posted.body.data.lines[0].id;
    const tasks = await get(dcHeaders, `/putaway-tasks?goodsReceiptId=${receiptId}&status=open`);
    expect(tasks.body.data[0].qtyMilli).toBe(20_000);
    await post(dcHeaders, "/quality-checks", {
      id: newId(),
      goodsReceiptItemId: itemId,
      result: "reject",
      qtyMilli: 2000,
      reason: "Leaking",
    });
    const tooMany = await post(dcHeaders, "/shipments/cross-dock", {
      goodsReceiptId: receiptId,
      allocations: [
        { toBranchId: store.id, lines: [{ variantId: a.variantId, qtyMilli: 19_000 }] },
      ],
    });
    expect(tooMany.body.error.details).toMatchObject({
      rule: "CROSS_DOCK_QTY_EXCEEDED",
      availableMilli: 18_000,
    });
    const docked = await post(dcHeaders, "/shipments/cross-dock", {
      goodsReceiptId: receiptId,
      allocations: [
        { toBranchId: store.id, lines: [{ variantId: a.variantId, qtyMilli: 12_000 }] },
      ],
    });
    expect(docked.status).toBe(201);
    expect(docked.body.data).toEqual([
      expect.objectContaining({
        crossDock: true,
        status: "packed",
        goodsReceipt: { id: receiptId, number: posted.body.data.number },
        toBranch: expect.objectContaining({ id: store.id }),
      }),
    ]);
    // 20 received − 2 rejected − 12 forwarded = 6 left to put away.
    const left = await get(dcHeaders, `/putaway-tasks?goodsReceiptId=${receiptId}&status=open`);
    expect(left.body.data.map((task: { qtyMilli: number }) => task.qtyMilli)).toEqual([6000]);

    const shipment = docked.body.data[0];
    const van = await post(dcHeaders, "/vehicles", {
      id: newId(),
      regNo: `XD-${newId().slice(-6)}`,
      type: "truck",
    });
    const sent = await post(dcHeaders, `/shipments/${shipment.id}/dispatch`, {
      vehicleId: van.body.data.id,
      driverName: "Karim",
    });
    expect(sent.body.data.status).toBe("dispatched");
    const received = await post(storeHeaders, `/shipments/${shipment.id}/receive`, {
      lines: [{ itemId: sent.body.data.lines[0].itemId, receivedMilli: 12_000 }],
    });
    expect(received.body.data.status).toBe("received");
    expect(await levelsOf(a.variantId, store.id)).toEqual({ FLOOR: 12_000 });

    // A packed cross-dock can be cancelled; its goods get a put-away task back at the DC.
    const more = await post(dcHeaders, "/shipments/cross-dock", {
      goodsReceiptId: receiptId,
      allocations: [{ toBranchId: store.id, lines: [{ variantId: a.variantId, qtyMilli: 6000 }] }],
    });
    expect(more.status).toBe(201);
    const cancelled = await post(dcHeaders, `/shipments/${more.body.data[0].id}/cancel`, {
      reason: "Store closed for the day",
    });
    expect(cancelled.status).toBe(204);
    const back = await db.execute<{ n: number }>(
      sql`select count(*)::int as n from putaway_tasks where ref_type = 'cross_dock_cancel' and branch_id = ${dc.id}`,
    );
    expect(back.rows[0]?.n).toBe(1);
    const transferOf = more.body.data[0].transfer.id;
    expect(
      (await post(dcHeaders, `/transfers/${transferOf}/cancel`, { reason: "Not sent" })).status,
    ).toBe(200);
    await expectStockConsistent(a.variantId);
  });

  it("drafts overnight requests for stores that name their warehouse", async () => {
    const { dc, store, dcHeaders } = await network();
    await request(app)
      .put("/api/v1/settings/inventory.replenishFromWarehouseId")
      .set(dcHeaders)
      .send({ value: dc.id, branchId: store.id });
    const { generateAll } = await import("./replenishment.service");
    const { systemContext } = await import("../../lib/request-context");
    const first = await generateAll(systemContext("test"));
    expect(first.drafted).toBeGreaterThanOrEqual(1);
    const rows = await db.execute<{ n: number }>(
      sql`select count(*)::int as n from replenishment_requests
          where to_branch_id = ${store.id} and source = 'auto' and status = 'draft'`,
    );
    expect(rows.rows[0]?.n).toBe(1);
    await generateAll(systemContext("test"));
    const after = await db.execute<{ n: number }>(
      sql`select count(*)::int as n from replenishment_requests where to_branch_id = ${store.id}`,
    );
    expect(after.rows[0]?.n).toBe(1);
  });
});

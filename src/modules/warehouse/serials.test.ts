import { priceCart, type PosCatalogDto } from "@supershop/shared";
import { and, eq, sql } from "drizzle-orm";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { db } from "../../db/client";
import { products, serialEvents, serials } from "../../db/schema";
import { PG_ERROR } from "../../db/errors";
import { newId } from "../../lib/ids";
import { systemContext } from "../../lib/request-context";
import { resetRateLimits } from "../../middleware/rate-limit";
import { buildBranch, buildTerminal, uniqueBranchCode } from "../../test/builders";
import { expectPgError, withRollback } from "../../test/db";
import { insertTestVariant } from "../inventory/test-helpers";
import { api, app, openingStock, scene, staff, type Headers } from "../purchasing/test-support";
import { runDue } from "./count-plans.service";

const post = (headers: Headers, path: string, body: object = {}) =>
  request(app).post(`/api/v1${path}`).set(headers).send(body);
const get = (headers: Headers, path: string) => request(app).get(`/api/v1${path}`).set(headers);

/** A branch with an open till, a supplier, and a phone that tracks serials with 12 months' warranty. */
async function shop() {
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
  return { ...base, phone };
}

async function receivePhones(
  world: Awaited<ReturnType<typeof shop>>,
  serialNos: string[] | null,
  qtyMilli = 3000,
) {
  const id = newId();
  const created = await api.createReceipt(world.owner.headers, {
    id,
    supplierId: world.supplier.id,
    supplierInvoiceNo: `INV-${newId().slice(-6)}`,
    supplierInvoiceDate: "2026-11-20",
    lines: [{ variantId: world.phone.variantId, qtyMilli, costPaisa: 1_500_000 }],
  });
  const itemId = created.body.data.lines[0].id as string;
  return {
    id,
    itemId,
    post: () =>
      post(world.owner.headers, `/goods-receipts/${id}/post`, {
        acknowledgeWarnings: true,
        serials: serialNos ? [{ itemId, serialNos }] : [],
      }),
  };
}

async function sell(
  headers: Headers,
  lines: { variantId: string; qtyMilli: number; serialNos?: string[] }[],
) {
  const catalog: PosCatalogDto = (await get(headers, "/pos/catalog")).body.data;
  const withIds = lines.map((line) => ({ id: newId(), ...line }));
  const priced = priceCart(
    {
      branchId: catalog.branchId,
      channel: "pos",
      at: new Date().toISOString(),
      customerId: null,
      lines: withIds.map(({ id, variantId, qtyMilli }) => ({ id, variantId, qtyMilli })),
      payments: [{ method: "cash", amountPaisa: 100_000_000 }] as never,
      couponCodes: [],
    },
    { items: catalog.items, promotions: catalog.promotions, coupons: [], customer: null },
    catalog.rules,
  );
  return post(headers, "/sales", {
    id: newId(),
    lines: withIds,
    payments: [{ method: "cash", amountPaisa: priced.totals.totalPaisa }],
    expectedTotalPaisa: priced.totals.totalPaisa,
  });
}

describe("serial numbers and warranty (WMS-11, CAT-15, POS-24)", () => {
  it("captures serials at receipt, sells and returns them, and prints the warranty slip", async () => {
    const world = await shop();
    const { owner, branch, phone } = world;
    const catalog: PosCatalogDto = (await get(owner.headers, "/pos/catalog")).body.data;
    expect(catalog.items.find((item) => item.variantId === phone.variantId)).toMatchObject({
      trackSerial: true,
      warrantyMonths: 12,
    });

    const missing = await receivePhones(world, null);
    expect((await missing.post()).body.error.details).toMatchObject({
      rule: "SERIALS_REQUIRED",
      required: 3,
      given: 0,
    });
    const twice = await receivePhones(world, ["IMEI-1", "imei-1", "IMEI-3"]);
    expect((await twice.post()).body.error.details.rule).toBe("SERIAL_DUPLICATE");
    const good = await receivePhones(world, [
      "356938035643809",
      "356938035643817",
      "356938035643825",
    ]);
    const posted = await good.post();
    expect(posted.status).toBe(200);
    // The same serial cannot come in again for the product.
    const again = await receivePhones(world, ["356938035643809"], 1000);
    expect((await again.post()).body.error.details.rule).toBe("SERIAL_DUPLICATE");

    const listed = await get(
      owner.headers,
      `/serials?branchId=${branch.id}&variantId=${phone.variantId}`,
    );
    expect(listed.body.meta.total).toBe(3);
    expect(listed.body.data[0]).toMatchObject({
      status: "in_stock",
      goodsReceipt: { id: good.id },
      warrantyMonths: 12,
      inWarranty: false,
    });

    // POS-24: a counter sale must scan one in-stock serial per piece.
    const unscanned = await sell(owner.headers, [{ variantId: phone.variantId, qtyMilli: 1000 }]);
    expect(unscanned.body.error.details.rule).toBe("SERIALS_REQUIRED");
    const wrong = await sell(owner.headers, [
      { variantId: phone.variantId, qtyMilli: 1000, serialNos: ["999999999999999"] },
    ]);
    expect(wrong.body.error.details.rule).toBe("SERIAL_INVALID");
    const sold = await sell(owner.headers, [
      {
        variantId: phone.variantId,
        qtyMilli: 2000,
        serialNos: ["356938035643809", "356938035643817"],
      },
    ]);
    expect(sold.status).toBe(201);
    const sale = sold.body.data;
    const slip = await get(owner.headers, `/serials/warranty-slips/${sale.id}`);
    expect(slip.body.data).toMatchObject({ invoiceNo: sale.invoiceNo, soldOn: sale.businessDate });
    expect(slip.body.data.lines.map((line: { serialNo: string }) => line.serialNo).sort()).toEqual([
      "356938035643809",
      "356938035643817",
    ]);
    const year = Number(sale.businessDate.slice(0, 4)) + 1;
    expect(slip.body.data.lines[0].warrantyUntil).toBe(`${year}${sale.businessDate.slice(4)}`);
    const resell = await sell(owner.headers, [
      { variantId: phone.variantId, qtyMilli: 1000, serialNos: ["356938035643809"] },
    ]);
    expect(resell.body.error.details.rule).toBe("SERIAL_INVALID");

    // A return names the serials coming back; restocked ones are in stock again.
    const line = sale.lines[0];
    const noSerial = await post(owner.headers, `/sales/${sale.id}/returns`, {
      id: newId(),
      lines: [{ saleItemId: line.id, qtyMilli: 1000 }],
      reason: "Faulty screen",
    });
    expect(noSerial.body.error.details.rule).toBe("SERIALS_REQUIRED");
    const returned = await post(owner.headers, `/sales/${sale.id}/returns`, {
      id: newId(),
      lines: [
        { saleItemId: line.id, qtyMilli: 1000, restock: false, serialNos: ["356938035643817"] },
      ],
      reason: "Faulty screen",
    });
    expect(returned.status).toBe(201);
    const [unit] = (await get(owner.headers, `/serials?q=643817`)).body.data;
    expect(unit).toMatchObject({ status: "returned", sale: null, warrantyUntil: null });
    const detail = await get(owner.headers, `/serials/${unit.id}`);
    expect(detail.body.data.history.map((event: { event: string }) => event.event)).toEqual([
      "received",
      "sold",
      "returned",
    ]);
    const [stillSold] = (await get(owner.headers, `/serials?q=643809`)).body.data;
    expect(stillSold).toMatchObject({ status: "sold", inWarranty: true, sale: { id: sale.id } });

    // Corrections: scrap the faulty unit, register opening stock within what lacks a serial.
    expect(
      (await post(owner.headers, `/serials/${unit.id}/scrap`, { reason: "Sent back to the maker" }))
        .body.data.status,
    ).toBe("scrapped");
    await openingStock(owner.headers, [
      { variantId: phone.variantId, qtyMilli: 2000, unitCostPaisa: 1_500_000 },
    ]);
    const tooMany = await post(owner.headers, "/serials/register", {
      variantId: phone.variantId,
      serialNos: ["OLD-1", "OLD-2", "OLD-3", "OLD-4"],
    });
    // 4 units on hand (1 serial in stock, the scrapped one still awaiting destruction, 2 opening).
    expect(tooMany.body.error.details).toMatchObject({
      rule: "SERIALS_EXCEED_STOCK",
      availableUnits: 3,
    });
    const registered = await post(owner.headers, "/serials/register", {
      variantId: phone.variantId,
      serialNos: ["OLD-1", "OLD-2"],
      note: "Shelf stock before tracking",
    });
    expect(registered.status).toBe(201);
    const other = await buildBranch(db);
    const moved = await post(owner.headers, `/serials/${registered.body.data[0].id}/move`, {
      toBranchId: other.id,
      reason: "Sent with transfer",
    });
    expect(moved.body.data.branch.id).toBe(other.id);
    const corrected = await post(owner.headers, `/serials/${registered.body.data[1].id}/correct`, {
      serialNo: "356938035643825",
      reason: "Mistyped",
    });
    expect(corrected.body.error.details.rule).toBe("SERIAL_DUPLICATE");
    const outsider = await staff(other.id, ["stock.view", "serial.view"]);
    expect((await get(outsider.headers, `/serials/${unit.id}`)).status).toBe(404);
  });

  it("refuses serials on products that do not track them, and keeps the history append-only", async () => {
    const world = await shop();
    const plain = await insertTestVariant(db, { pricePaisa: 5000 });
    const id = newId();
    const created = await api.createReceipt(world.owner.headers, {
      id,
      supplierId: world.supplier.id,
      supplierInvoiceNo: "INV-PLAIN",
      supplierInvoiceDate: "2026-11-20",
      lines: [{ variantId: plain.variantId, qtyMilli: 1000, costPaisa: 3000 }],
    });
    const refused = await post(world.owner.headers, `/goods-receipts/${id}/post`, {
      acknowledgeWarnings: true,
      serials: [{ itemId: created.body.data.lines[0].id, serialNos: ["ABC123"] }],
    });
    expect(refused.status).toBe(400);
    await withRollback(async (tx) => {
      const [event] = await tx.select().from(serialEvents).limit(1);
      if (!event) return;
      await expectPgError(tx, PG_ERROR.APPEND_ONLY, (s) =>
        s.update(serialEvents).set({ note: "x" }).where(eq(serialEvents.id, event.id)),
      );
    });
    const weighed = await post(world.owner.headers, "/products", {
      id: newId(),
      name: "Loose rice",
      categoryId: plain.categoryId,
      baseUnitId: newId(),
      saleType: "weight",
      vatRateBp: 0,
      trackSerial: true,
      variants: [],
    });
    expect(weighed.status).toBe(400);
  });
});

describe("serials on transfers, supplier returns and write-offs (D-159, Q-SER1)", () => {
  it("moves named units with transfers, back to the supplier and off the books", async () => {
    const world = await shop();
    const { owner, approver, phone } = world;
    const tag = newId().slice(-6);
    const serial = (n: number) => `IMEI-${tag}-${n}`.toUpperCase();
    const receipt = await receivePhones(world, [1, 2, 3, 4, 5].map(serial), 5000);
    expect((await receipt.post()).status).toBe(200);
    const statusOf = async (serialNo: string) => {
      const [row] = await db
        .select({ status: serials.status, branchId: serials.branchId })
        .from(serials)
        .where(and(eq(serials.variantId, phone.variantId), eq(serials.serialNo, serialNo)));
      return row;
    };

    // A transfer to another branch carries its units by serial.
    const branchB = newId();
    await post(owner.headers, "/branches", {
      id: branchB,
      code: uniqueBranchCode(),
      name: "Second shop",
    }).expect(201);
    const transferId = newId();
    const created = await post(owner.headers, "/transfers", {
      id: transferId,
      fromBranchId: world.branch.id,
      toBranchId: branchB,
      lines: [{ variantId: phone.variantId, qtyMilli: 2000 }],
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const itemId = created.body.data.lines[0].id as string;
    const bare = await post(owner.headers, `/transfers/${transferId}/dispatch`, {
      lines: [{ itemId, qtyMilli: 2000 }],
    });
    expect(bare.body.error.details).toMatchObject({ rule: "SERIALS_REQUIRED", required: 2 });
    const sent = await post(owner.headers, `/transfers/${transferId}/dispatch`, {
      lines: [{ itemId, qtyMilli: 2000, serialNos: [serial(1), serial(2)] }],
    });
    expect(sent.status, JSON.stringify(sent.body)).toBe(200);
    expect(await statusOf(serial(1))).toMatchObject({ status: "in_transit" });

    // One arrives: the receiver names it; the other waits on the transit-loss adjustment.
    const unnamed = await post(owner.headers, `/transfers/${transferId}/receive`, {
      lines: [{ itemId, receivedMilli: 1000 }],
    });
    expect(unnamed.body.error.details.rule).toBe("SERIALS_REQUIRED");
    const received = await post(owner.headers, `/transfers/${transferId}/receive`, {
      lines: [{ itemId, receivedMilli: 1000, serialNos: [serial(1)] }],
    });
    expect(received.status, JSON.stringify(received.body)).toBe(200);
    expect(await statusOf(serial(1))).toEqual({ status: "in_stock", branchId: branchB });
    const [loss] = (await get(owner.headers, `/adjustments?branchId=${branchB}&status=pending`))
      .body.data as { id: string; lines: { serialNos: string[] }[] }[];
    expect(loss?.lines[0]?.serialNos).toEqual([serial(2)]);
    if (!loss) throw new Error("no transit loss raised");
    await post(approver.headers, `/adjustments/${loss.id}/approve`, { note: null }).expect(200);
    expect(await statusOf(serial(2))).toMatchObject({ status: "scrapped" });

    // Back to the supplier by serial.
    const returnId = newId();
    const draft = await api.createReturn(owner.headers, {
      id: returnId,
      supplierId: world.supplier.id,
      goodsReceiptId: receipt.id,
      reason: "damaged",
      lines: [{ variantId: phone.variantId, qtyMilli: 1000 }],
    });
    expect(draft.status, JSON.stringify(draft.body)).toBe(201);
    const returnItemId = draft.body.data.lines[0].id as string;
    expect((await api.postReturn(owner.headers, returnId)).body.error.details.rule).toBe(
      "SERIALS_REQUIRED",
    );
    const returned = await post(owner.headers, `/purchase-returns/${returnId}/post`, {
      serials: [{ itemId: returnItemId, serialNos: [serial(3)] }],
    });
    expect(returned.status, JSON.stringify(returned.body)).toBe(200);
    expect(await statusOf(serial(3))).toMatchObject({ status: "supplier_returned" });

    // Written off by serial: a destruction must name its units when drafted.
    const noSerials = await post(owner.headers, "/destructions", {
      id: newId(),
      reason: "damaged",
      method: "authority",
      methodNote: null,
      witnesses: ["Rahim Uddin, store manager", "Karim Mia, inspector"],
      authorityRef: null,
      lines: [{ variantId: phone.variantId, qtyMilli: 1000 }],
    });
    expect(noSerials.body.error.details.rule).toBe("SERIALS_REQUIRED");
    const destructionId = newId();
    const destroyed = await post(owner.headers, "/destructions", {
      id: destructionId,
      reason: "damaged",
      method: "authority",
      methodNote: null,
      witnesses: ["Rahim Uddin, store manager", "Karim Mia, inspector"],
      authorityRef: null,
      lines: [{ variantId: phone.variantId, qtyMilli: 1000, serialNos: [serial(4)] }],
    });
    expect(destroyed.status, JSON.stringify(destroyed.body)).toBe(201);
    await post(approver.headers, `/destructions/${destructionId}/approve`, { note: null }).expect(
      200,
    );
    expect(await statusOf(serial(4))).toMatchObject({ status: "scrapped" });
    expect(await statusOf(serial(5))).toMatchObject({ status: "in_stock" });
  });
});

describe("cycle-count plans (WMS-10)", () => {
  it("classes products by sales value and opens bin-ordered cycle counts when due", async () => {
    const world = await shop();
    const { owner, branch, location } = world;
    const fast = await insertTestVariant(db, { pricePaisa: 50_000 });
    const slow = await insertTestVariant(db, { pricePaisa: 1000 });
    await openingStock(owner.headers, [
      { variantId: fast.variantId, qtyMilli: 50_000, unitCostPaisa: 30_000 },
      { variantId: slow.variantId, qtyMilli: 50_000, unitCostPaisa: 500 },
    ]);
    const bin = await post(owner.headers, "/bins", {
      id: newId(),
      locationId: location("FLOOR"),
      code: "A-01",
      zone: "A",
    });
    await post(owner.headers, "/bins/moves", {
      id: newId(),
      variantId: fast.variantId,
      qtyMilli: 30_000,
      fromBinId: null,
      toBinId: bin.body.data.id,
    });
    expect(
      (await sell(owner.headers, [{ variantId: fast.variantId, qtyMilli: 5000 }])).status,
    ).toBe(201);
    expect(
      (await sell(owner.headers, [{ variantId: slow.variantId, qtyMilli: 1000 }])).status,
    ).toBe(201);

    const set = await request(app)
      .put(`/api/v1/count-plans?branchId=${branch.id}`)
      .set(owner.headers)
      .send({
        plans: [
          { abcClass: "A", frequencyDays: 7 },
          { abcClass: "C", frequencyDays: 90, isActive: false },
        ],
      });
    expect(set.status).toBe(200);
    const planA = set.body.data.find((plan: { abcClass: string }) => plan.abcClass === "A");
    expect(planA).toMatchObject({ frequencyDays: 7, isActive: true, lastRunAt: null });
    expect(planA.productCount).toBeGreaterThanOrEqual(1);

    const ran = await post(owner.headers, `/count-plans/${planA.id}/run`, {});
    expect(ran.status).toBe(200);
    expect(ran.body.data.plan.lastRunAt).not.toBeNull();
    const [count] = ran.body.data.stockCounts;
    expect(count.location.code).toBe("FLOOR");
    const sheet = await get(owner.headers, `/count-plans/sheets/${count.id}`);
    const fastLines = sheet.body.data.lines.filter(
      (line: { variant: { id: string } }) => line.variant.id === fast.variantId,
    );
    expect(
      fastLines.map((line: { bin: { code: string } | null; expectedMilli: number }) => [
        line.bin?.code ?? null,
        line.expectedMilli,
      ]),
    ).toEqual([
      ["A-01", 30_000],
      [null, 15_000],
    ]);
    expect(
      sheet.body.data.lines.some(
        (line: { variant: { id: string } }) => line.variant.id === slow.variantId,
      ),
    ).toBe(false);
    // Running again while the count is open skips the location; the job skips plans not due.
    const second = await post(owner.headers, `/count-plans/${planA.id}/run`, {});
    expect(second.body.data.skippedLocations.map((row: { code: string }) => row.code)).toEqual([
      "FLOOR",
    ]);
    const due = await runDue(systemContext("test"));
    const rows = await db.execute<{ n: number }>(
      sql`select count(*)::int as n from stock_counts where branch_id = ${branch.id}`,
    );
    expect(rows.rows[0]?.n).toBe(1);
    expect(due.counts).toBeGreaterThanOrEqual(0);
  });
});

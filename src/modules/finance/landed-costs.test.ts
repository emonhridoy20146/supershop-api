import { priceCart, type PosCatalogDto } from "@supershop/shared";
import { eq, sql } from "drizzle-orm";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { db } from "../../db/client";
import { PG_ERROR } from "../../db/errors";
import { landedCostLines } from "../../db/schema";
import { newId } from "../../lib/ids";
import { resetRateLimits } from "../../middleware/rate-limit";
import { buildSupplier, buildTerminal } from "../../test/builders";
import { expectPgError, withRollback } from "../../test/db";
import { insertTestVariant } from "../inventory/test-helpers";
import {
  api,
  app,
  costOf,
  scene,
  staff,
  supplierBalance,
  type Headers,
} from "../purchasing/test-support";

const post = (headers: Headers, path: string, body: object = {}) =>
  request(app).post(`/api/v1${path}`).set(headers).send(body);
const get = (headers: Headers, path: string) => request(app).get(`/api/v1${path}`).set(headers);

async function journal(sourceType: string, sourceId: string) {
  const result = await db.execute<{ key: string; debit: string; credit: string }>(
    sql`select a.system_key as key, sum(l.debit_paisa)::text as debit, sum(l.credit_paisa)::text as credit
        from journal_entries e join journal_lines l on l.journal_entry_id = e.id join accounts a on a.id = l.account_id
        where e.source_type = ${sourceType} and e.source_id = ${sourceId}
        group by a.system_key order by a.system_key`,
  );
  return Object.fromEntries(
    result.rows.map((row) => [row.key, Number(row.debit) - Number(row.credit)]),
  );
}

async function sell(headers: Headers, lines: { variantId: string; qtyMilli: number }[]) {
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

/** 10 kg rice at ৳100 and 5 L oil at ৳200 received; a transporter set up as a supplier. */
async function world() {
  resetRateLimits();
  const base = await scene();
  const till = await buildTerminal(db, { branchId: base.branch.id });
  await post(base.owner.headers, "/shifts", {
    id: newId(),
    terminalId: till.id,
    openingFloatPaisa: 100_000,
  }).expect(201);
  const rice = await insertTestVariant(db, { pricePaisa: 13_000 });
  const oil = await insertTestVariant(db, { pricePaisa: 26_000 });
  const transporter = await buildSupplier(db);
  const receiptId = newId();
  const created = await api.createReceipt(base.owner.headers, {
    id: receiptId,
    supplierId: base.supplier.id,
    supplierInvoiceNo: `INV-${newId().slice(-6)}`,
    supplierInvoiceDate: "2026-11-20",
    lines: [
      { variantId: rice.variantId, qtyMilli: 10_000, costPaisa: 10_000 },
      { variantId: oil.variantId, qtyMilli: 5000, costPaisa: 20_000 },
    ],
  });
  const [riceLine, oilLine] = created.body.data.lines as { id: string }[];
  expect((await api.postReceipt(base.owner.headers, receiptId, true)).status).toBe(200);
  return { ...base, rice, oil, transporter, receiptId, riceLine, oilLine };
}

describe("landed cost (FIN-01)", () => {
  it("spreads a charge by value, quantity or weight and raises the average of what is left", async () => {
    const { owner, branch, rice, oil, transporter, receiptId, riceLine, oilLine } = await world();
    const body = (extra: object) => ({
      goodsReceiptId: receiptId,
      type: "freight",
      basis: "value",
      amountPaisa: 30_000,
      ...extra,
    });

    // By value (৳1,000 each line): half each, all still on hand.
    const byValue = await post(owner.headers, "/landed-costs/preview", body({}));
    expect(byValue.status, JSON.stringify(byValue.body)).toBe(200);
    expect(byValue.body.data).toMatchObject({ capitalisedPaisa: 30_000, expensedPaisa: 0 });
    expect(
      byValue.body.data.lines.map((line: { amountPaisa: number }) => line.amountPaisa),
    ).toEqual([15_000, 15_000]);

    // Four kg of rice are sold before the freight bill arrives.
    expect(
      (await sell(owner.headers, [{ variantId: rice.variantId, qtyMilli: 4000 }])).status,
    ).toBe(201);

    // By quantity, ৳150: rice 10/15 = ৳100 (6 of 10 kg left: ৳60 to stock, ৳40 to COGS), oil ৳50.
    const id = newId();
    const created = await post(owner.headers, "/landed-costs", {
      ...body({ basis: "qty", amountPaisa: 15_000 }),
      id,
      supplierId: transporter.id,
      reference: "Truck DM-11-2233",
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body.data).toMatchObject({
      amountPaisa: 15_000,
      capitalisedPaisa: 11_000,
      expensedPaisa: 4000,
      supplier: { id: transporter.id },
      branch: { id: branch.id },
      lines: [
        { goodsReceiptItemId: riceLine?.id, amountPaisa: 10_000, capitalisedPaisa: 6000 },
        { goodsReceiptItemId: oilLine?.id, amountPaisa: 5000, capitalisedPaisa: 5000 },
      ],
    });
    expect(await journal("landed_cost", id)).toEqual({
      accounts_payable: -15_000,
      cogs: 4000,
      inventory: 11_000,
    });
    expect(await supplierBalance(transporter.id)).toBe(15_000);
    // Rice: 6 kg × ৳100 + ৳60 = ৳660 → ৳110/kg. Oil: 5 L × ৳200 + ৳50 → ৳210/L.
    expect((await costOf(rice.variantId, branch.id))?.avgCostPaisa).toBe(11_000);
    expect((await costOf(oil.variantId, branch.id))?.avgCostPaisa).toBe(21_000);
    // Posting again with the same id changes nothing.
    const again = await post(owner.headers, "/landed-costs", {
      ...body({ basis: "qty", amountPaisa: 15_000 }),
      id,
      supplierId: transporter.id,
    });
    expect(again.status).toBe(200);
    expect(await supplierBalance(transporter.id)).toBe(15_000);

    // By weight: each line needs one; weights entered once are kept for the receipt.
    const noWeight = await post(owner.headers, "/landed-costs/preview", body({ basis: "weight" }));
    expect(noWeight.status).toBe(400);
    const weighed = await post(owner.headers, "/landed-costs", {
      ...body({
        basis: "weight",
        type: "labour",
        amountPaisa: 3000,
        weights: [
          { goodsReceiptItemId: riceLine?.id, weightMilli: 10_000_000 },
          { goodsReceiptItemId: oilLine?.id, weightMilli: 5_000_000 },
        ],
      }),
      id: newId(),
      supplierId: transporter.id,
    });
    expect(weighed.status, JSON.stringify(weighed.body)).toBe(201);
    expect(
      weighed.body.data.lines.map((line: { amountPaisa: number }) => line.amountPaisa),
    ).toEqual([2000, 1000]);
    const reused = await post(owner.headers, "/landed-costs/preview", body({ basis: "weight" }));
    expect(reused.body.data.lines.map((line: { weightMilli: number }) => line.weightMilli)).toEqual(
      [10_000_000, 5_000_000],
    );

    const listed = await get(owner.headers, `/landed-costs?goodsReceiptId=${receiptId}`);
    expect(listed.body.meta.total).toBe(2);
    expect((await get(owner.headers, `/landed-costs/${id}`)).body.data.reference).toBe(
      "Truck DM-11-2233",
    );

    await withRollback(async (tx) => {
      await expectPgError(tx, PG_ERROR.APPEND_ONLY, (s) =>
        s
          .update(landedCostLines)
          .set({ amountPaisa: 1 })
          .where(eq(landedCostLines.landedCostId, id)),
      );
    });
  });

  it("takes only posted receipts, from staff who manage landed cost", async () => {
    const { owner, branch, rice, transporter } = await world();
    const draftId = newId();
    await api.createReceipt(owner.headers, {
      id: draftId,
      supplierId: transporter.id,
      supplierInvoiceNo: "D-1",
      supplierInvoiceDate: "2026-11-20",
      lines: [{ variantId: rice.variantId, qtyMilli: 1000, costPaisa: 10_000 }],
    });
    const draft = await post(owner.headers, "/landed-costs/preview", {
      goodsReceiptId: draftId,
      type: "freight",
      basis: "qty",
      amountPaisa: 500,
    });
    expect(draft.status).toBe(400);
    const clerk = await staff(branch.id, ["grn.view"]);
    expect((await get(clerk.headers, "/landed-costs")).status).toBe(403);
  });
});

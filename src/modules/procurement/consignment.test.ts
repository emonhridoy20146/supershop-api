import { businessDateOf, priceCart, type PosCatalogDto } from "@supershop/shared";
import { eq, sql } from "drizzle-orm";
import request from "supertest";
import { beforeAll, describe, expect, it } from "vitest";
import { db } from "../../db/client";
import { PG_ERROR } from "../../db/errors";
import { consignmentSettlementMovements, stockBatches, suppliers } from "../../db/schema";
import { newId } from "../../lib/ids";
import { resetRateLimits } from "../../middleware/rate-limit";
import { buildSupplier, buildTerminal, systemRole } from "../../test/builders";
import { expectPgError, withRollback } from "../../test/db";
import { insertTestVariant } from "../inventory/test-helpers";
import {
  api,
  app,
  expectLevelsMatchMovements,
  scene,
  staff,
  supplierBalance,
  type Headers,
} from "../purchasing/test-support";
import { supplierUser } from "../supplier-portal/test-helpers";
import { summarise } from "./consignment.service";

const post = (headers: Headers, path: string, body: object = {}) =>
  request(app).post(`/api/v1${path}`).set(headers).send(body);
const get = (headers: Headers, path: string) => request(app).get(`/api/v1${path}`).set(headers);
const patch = (headers: Headers, path: string, body: object) =>
  request(app).patch(`/api/v1${path}`).set(headers).send(body);

beforeAll(async () => {
  await systemRole(db, "supplier");
});

/** Journal lines of a source, by account system key (debit − credit). */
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

/** A branch with an open till and a dairy supplier that will supply on consignment. */
async function shop() {
  resetRateLimits();
  const base = await scene();
  const till = await buildTerminal(db, { branchId: base.branch.id });
  await post(base.owner.headers, "/shifts", {
    id: newId(),
    terminalId: till.id,
    openingFloatPaisa: 100_000,
  }).expect(201);
  const ghee = await insertTestVariant(db, { pricePaisa: 8000 });
  return { ...base, ghee };
}

function receipt(
  world: Awaited<ReturnType<typeof shop>>,
  line: { qtyMilli: number; costPaisa: number; vatPaisa?: number },
) {
  return {
    id: newId(),
    supplierId: world.supplier.id,
    supplierInvoiceNo: `CH-${newId().slice(-6)}`,
    supplierInvoiceDate: "2026-11-20",
    lines: [{ variantId: world.ghee.variantId, batchNo: "GH-11", ...line }],
  };
}

describe("consignment stock and settlement (SRM-09)", () => {
  it("carries consignment goods unowed, settles what was sold, and sends the rest back", async () => {
    const world = await shop();
    const { owner, branch, supplier, ghee } = world;

    // Only consignment.manage marks a supplier as consignment.
    const clerk = await staff(branch.id, ["supplier.view", "supplier.manage"]);
    const refused = await patch(clerk.headers, `/suppliers/${supplier.id}`, {
      isConsignment: true,
    });
    expect(refused.status).toBe(403);
    const marked = await patch(owner.headers, `/suppliers/${supplier.id}`, {
      isConsignment: true,
    });
    expect(marked.body.data.isConsignment).toBe(true);

    // No VAT on consignment receipts.
    const withVat = receipt(world, { qtyMilli: 10_000, costPaisa: 5000, vatPaisa: 750 });
    expect((await api.createReceipt(owner.headers, withVat)).status).toBe(201);
    const vatPost = await api.postReceipt(owner.headers, withVat.id, true);
    expect(vatPost.body.error.details.rule).toBe("CONSIGNMENT_VAT");

    // 10 jars at ৳50: into stock as the supplier's batch, against 2150, nothing on the ledger.
    const grn = receipt(world, { qtyMilli: 10_000, costPaisa: 5000 });
    await api.createReceipt(owner.headers, grn);
    const posted = await api.postReceipt(owner.headers, grn.id, true);
    expect(posted.status, JSON.stringify(posted.body)).toBe(200);
    expect(posted.body.data.consignment).toBe(true);
    expect(await supplierBalance(supplier.id)).toBe(0);
    expect(await journal("goods_receipt", grn.id)).toEqual({
      consignment_payable: -50_000,
      inventory: 50_000,
    });
    const [batch] = await db.select().from(stockBatches).where(eq(stockBatches.sourceId, grn.id));
    expect(batch).toMatchObject({ ownership: "consignment", consignmentSupplierId: supplier.id });
    const held = await get(owner.headers, `/consignment/stock?supplierId=${supplier.id}`);
    expect(held.body.data).toEqual([
      expect.objectContaining({
        supplier: expect.objectContaining({ id: supplier.id }),
        branch: expect.objectContaining({ id: branch.id }),
        onHandMilli: 10_000,
        valuePaisa: 50_000,
      }),
    ]);
    const stillOpen = await patch(owner.headers, `/suppliers/${supplier.id}`, {
      isConsignment: false,
    });
    expect(stillOpen.body.error.details).toMatchObject({
      rule: "CONSIGNMENT_OPEN",
      onHandMilli: 10_000,
    });

    // Nothing sold yet.
    const early = await post(owner.headers, "/consignment/settlements", {
      id: newId(),
      supplierId: supplier.id,
      branchId: branch.id,
    });
    expect(early.body.error.details.rule).toBe("NOTHING_TO_SETTLE");

    // An own supplier never gets the consignment batch back.
    const ownSupplier = await buildSupplier(db);
    const wrongReturn = {
      id: newId(),
      supplierId: ownSupplier.id,
      reason: "other",
      lines: [{ variantId: ghee.variantId, qtyMilli: 1000, costPaisa: 5000, batchId: batch?.id }],
    };
    expect((await api.createReturn(owner.headers, wrongReturn)).status).toBe(201);
    const wrongPost = await api.postReturn(owner.headers, wrongReturn.id);
    expect(wrongPost.body.error.details.rule).toBe("CONSIGNMENT_BATCH");

    // Four sold, one brought back: three are owed.
    const sold = await sell(owner.headers, [{ variantId: ghee.variantId, qtyMilli: 4000 }]);
    expect(sold.status, JSON.stringify(sold.body)).toBe(201);
    const back = await post(owner.headers, `/sales/${sold.body.data.id}/returns`, {
      id: newId(),
      lines: [{ saleItemId: sold.body.data.lines[0].id, qtyMilli: 1000 }],
      reason: "Changed mind",
    });
    expect(back.status, JSON.stringify(back.body)).toBe(201);
    const pending = await get(
      owner.headers,
      `/consignment/pending?supplierId=${supplier.id}&branchId=${branch.id}`,
    );
    expect(pending.body.data).toMatchObject({
      periodFrom: null,
      amountPaisa: 15_000,
      lines: [{ variant: { id: ghee.variantId }, soldMilli: 3000, costPaisa: 5000 }],
    });

    // Settling needs consignment.settle; it bills the supplier ledger once.
    const viewer = await staff(branch.id, ["consignment.manage", "supplier.view"]);
    const id = newId();
    const body = { id, supplierId: supplier.id, branchId: branch.id, note: "November" };
    expect((await post(viewer.headers, "/consignment/settlements", body)).status).toBe(403);
    const settled = await post(owner.headers, "/consignment/settlements", body);
    expect(settled.status, JSON.stringify(settled.body)).toBe(201);
    expect(settled.body.data).toMatchObject({
      amountPaisa: 15_000,
      note: "November",
      lines: [{ soldMilli: 3000, amountPaisa: 15_000 }],
    });
    expect(settled.body.data.number).toMatch(/^CSG/);
    expect(await supplierBalance(supplier.id)).toBe(15_000);
    expect(await journal("consignment_settlement", id)).toEqual({
      accounts_payable: -15_000,
      consignment_payable: 15_000,
    });
    expect((await post(owner.headers, "/consignment/settlements", body)).status).toBe(200);
    const twice = await post(owner.headers, "/consignment/settlements", { ...body, id: newId() });
    expect(twice.body.error.details.rule).toBe("CONSIGNMENT_PERIOD");
    const after = await get(
      owner.headers,
      `/consignment/pending?supplierId=${supplier.id}&branchId=${branch.id}`,
    );
    expect(after.body.data).toMatchObject({ amountPaisa: 0, lines: [] });
    const listed = await get(owner.headers, `/consignment/settlements?supplierId=${supplier.id}`);
    expect(listed.body.meta.total).toBe(1);

    // The seven unsold jars go back: 2150 is cleared, the ledger untouched.
    const returnId = newId();
    await api.createReturn(owner.headers, {
      id: returnId,
      supplierId: supplier.id,
      goodsReceiptId: grn.id,
      reason: "other",
      lines: [{ variantId: ghee.variantId, qtyMilli: 7000 }],
    });
    const returned = await api.postReturn(owner.headers, returnId);
    expect(returned.status, JSON.stringify(returned.body)).toBe(200);
    expect(returned.body.data.consignment).toBe(true);
    expect(await supplierBalance(supplier.id)).toBe(15_000);
    expect(await journal("purchase_return", returnId)).toEqual({
      consignment_payable: 35_000,
      inventory: -35_000,
    });
    const payable = await db.execute<{ net: string }>(
      sql`select coalesce(sum(l.credit_paisa - l.debit_paisa), 0)::text as net
          from journal_lines l join accounts a on a.id = l.account_id
          where a.system_key = 'consignment_payable'`,
    );
    expect(Number(payable.rows[0]?.net)).toBe(0);
    expect(
      (await get(owner.headers, `/consignment/stock?supplierId=${supplier.id}`)).body.data,
    ).toEqual([]);
    await expectLevelsMatchMovements(ghee.variantId);
    const unmarked = await patch(owner.headers, `/suppliers/${supplier.id}`, {
      isConsignment: false,
    });
    expect(unmarked.body.data.isConsignment).toBe(false);

    // The supplier sees its settlements in the portal; another supplier does not.
    const portal = await supplierUser(owner.headers, supplier.id);
    const stranger = await supplierUser(owner.headers, ownSupplier.id);
    expect((await get(portal, "/supplier-portal/me")).body.data).toMatchObject({
      isConsignment: false,
    });
    const mine = await get(portal, "/supplier-portal/consignment-settlements");
    expect(mine.body.data.map((row: { id: string }) => row.id)).toEqual([id]);
    expect(
      (await get(portal, `/supplier-portal/consignment-settlements/${id}`)).body.data,
    ).toMatchObject({
      amountPaisa: 15_000,
    });
    expect((await get(stranger, "/supplier-portal/consignment-settlements")).body.data).toEqual([]);
    expect((await get(stranger, `/supplier-portal/consignment-settlements/${id}`)).status).toBe(
      404,
    );

    // Settled movements are logged once and for good.
    await withRollback(async (tx) => {
      await expectPgError(tx, PG_ERROR.APPEND_ONLY, (s) =>
        s
          .delete(consignmentSettlementMovements)
          .where(eq(consignmentSettlementMovements.settlementId, id)),
      );
    });
  });

  it("bills the store's share of losses and records the supplier's Mushak-6.3 (D-159, Q-SRM2)", async () => {
    const world = await shop();
    const { owner, approver, branch, supplier, ghee } = world;
    await db.update(suppliers).set({ bin: "000777999" }).where(eq(suppliers.id, supplier.id));
    const terms = await patch(owner.headers, `/suppliers/${supplier.id}`, {
      isConsignment: true,
      consignmentShrinkageBearer: "shared",
    });
    expect(terms.body.error.details[0].path).toBe("consignmentSupplierShareBp");
    const marked = await patch(owner.headers, `/suppliers/${supplier.id}`, {
      isConsignment: true,
      consignmentShrinkageBearer: "shared",
      consignmentSupplierShareBp: 5000,
    });
    expect(marked.body.data).toMatchObject({
      consignmentShrinkageBearer: "shared",
      consignmentSupplierShareBp: 5000,
    });
    const grn = receipt(world, { qtyMilli: 10_000, costPaisa: 5000 });
    await api.createReceipt(owner.headers, grn);
    expect((await api.postReceipt(owner.headers, grn.id, true)).status).toBe(200);
    const [batch] = await db.select().from(stockBatches).where(eq(stockBatches.sourceId, grn.id));

    // Two sold, two damaged: the supplier bears half of the damage.
    expect(
      (await sell(owner.headers, [{ variantId: ghee.variantId, qtyMilli: 2000 }])).status,
    ).toBe(201);
    const adjustmentId = newId();
    await post(owner.headers, "/adjustments", {
      id: adjustmentId,
      reason: "damage",
      lines: [{ variantId: ghee.variantId, qtyMilli: -2000, batchId: batch?.id }],
    }).expect(201);
    const submitted = await post(owner.headers, `/adjustments/${adjustmentId}/submit`);
    expect(submitted.status, JSON.stringify(submitted.body)).toBe(200);
    if (submitted.body.data.status === "pending") {
      await post(approver.headers, `/adjustments/${adjustmentId}/approve`, { note: null }).expect(
        200,
      );
    }

    await request(app)
      .put("/api/v1/settings/purchasing.inputVatRecoverable")
      .set(owner.headers)
      .send({ value: true })
      .expect(200);
    try {
      const id = newId();
      const settled = await post(owner.headers, "/consignment/settlements", {
        id,
        supplierId: supplier.id,
        branchId: branch.id,
        mushak: { no: "6.3-CS-1", date: businessDateOf(new Date()), vatPaisa: 2_250 },
      });
      expect(settled.status, JSON.stringify(settled.body)).toBe(201);
      // ৳100 sold + ৳100 damaged, of which the supplier bears ৳50: ৳150 billed, plus ৳22.50 VAT.
      expect(settled.body.data).toMatchObject({
        amountPaisa: 15_000,
        supplierBornePaisa: 5_000,
        mushak: { no: "6.3-CS-1", bin: "000777999", vatPaisa: 2_250, vatClaimable: true },
        lines: [
          { soldMilli: 4000, lostMilli: 2000, supplierBornePaisa: 5_000, amountPaisa: 15_000 },
        ],
      });
      expect(await journal("consignment_settlement", id)).toEqual({
        accounts_payable: -17_250,
        consignment_payable: 20_000,
        input_vat: 2_250,
        shrinkage: -5_000,
      });
      expect(await supplierBalance(supplier.id)).toBe(17_250);
    } finally {
      await request(app)
        .put("/api/v1/settings/purchasing.inputVatRecoverable")
        .set(owner.headers)
        .send({ value: false });
    }
  });

  it("nets returns per SKU and leaves a SKU with nothing used up for later", () => {
    const at = new Date();
    const movement = (variantId: string, qtyMilli: number, costPaisa: number) => ({
      id: newId(),
      createdAt: at,
      variantId,
      qtyMilli,
      costPaisa,
      businessDate: "2026-11-30",
    });
    const result = summarise([
      movement("a", -2000, 5000),
      movement("a", -1000, 5300),
      movement("a", 1000, 5000),
      movement("b", 1500, 4000),
      movement("b", -500, 4000),
    ]);
    // a: 3 out (৳100 + ৳53) less 1 back (৳50) = 2 units, ৳103, ৳51.50 each.
    expect(result).toEqual([
      expect.objectContaining({
        variantId: "a",
        soldMilli: 2000,
        amountPaisa: 10_300,
        costPaisa: 5150,
      }),
    ]);
  });
});

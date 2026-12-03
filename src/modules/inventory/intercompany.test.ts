import {
  addPaisa,
  businessDateOf,
  lineAmount,
  milliQty,
  paisa,
  percentOf,
} from "@supershop/shared";
import { eq, sql } from "drizzle-orm";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { db } from "../../db/client";
import { products } from "../../db/schema";
import { newId } from "../../lib/ids";
import { uniqueBranchCode } from "../../test/builders";
import { app, scene, type Headers } from "../purchasing/test-support";
import { costOf, expectLevelsMatchMovements, onHand, openStock } from "./doc-test-helpers";
import { insertTestVariant } from "./test-helpers";

const post = (headers: Headers, path: string, body: object = {}) =>
  request(app).post(`/api/v1${path}`).set(headers).send(body);
const put = (headers: Headers, path: string, body: object) =>
  request(app).put(`/api/v1${path}`).set(headers).send(body);
const get = (headers: Headers, path: string) => request(app).get(`/api/v1${path}`).set(headers);

/** Journal of a source by system key, debit − credit (inter-branch lines left out). */
async function journal(sourceType: string, sourceId: string) {
  const result = await db.execute<{ key: string; amount: string }>(
    sql`select coalesce(a.system_key, a.code) as key, sum(l.debit_paisa - l.credit_paisa)::text as amount
        from journal_entries e join journal_lines l on l.journal_entry_id = e.id join accounts a on a.id = l.account_id
        where e.source_type = ${sourceType} and e.source_id = ${sourceId}
          and coalesce(a.system_key, '') <> 'inter_branch'
        group by 1 order by 1`,
  );
  return Object.fromEntries(result.rows.map((row) => [row.key, Number(row.amount)]));
}

function digits(count: number): string {
  return newId()
    .replace(/[^0-9]/g, "")
    .padStart(count, "7")
    .slice(-count);
}

/** A VAT-registered legal entity with one branch, a bank account and its safe. */
async function company(headers: Headers, name: string) {
  const entityId = newId();
  const code = [...digits(6)].map((c) => String.fromCharCode(65 + Number(c))).join("");
  const entity = await post(headers, "/legal-entities", {
    id: entityId,
    code,
    name: `${name} ${code}`,
    legalName: `${name} ${code} Limited`,
    bin: `00${digits(11)}`,
    vatRegistered: true,
  });
  expect(entity.status, JSON.stringify(entity.body)).toBe(201);
  const branchId = newId();
  await post(headers, "/branches", {
    id: branchId,
    code: uniqueBranchCode(),
    name: `${name} outlet`,
    legalEntityId: entityId,
  }).expect(201);
  const branchHeaders = { ...headers, "x-branch-id": branchId };
  const bankId = newId();
  await post(branchHeaders, "/cash-accounts", {
    id: bankId,
    type: "bank",
    name: `${name} bank ${bankId.slice(-4)}`,
    branchId,
    bankName: "Sonali Bank",
    accountNo: `55${digits(10)}`,
    openingBalancePaisa: 10_000_000,
  }).expect(201);
  return {
    entityId,
    name: `${name} ${code}`,
    bin: entity.body.data.bin as string,
    branchId,
    headers: branchHeaders,
    bankId,
  };
}

describe("inter-company sales between legal entities (D-159, Q-ORG13)", () => {
  it("sells with a Mushak-6.3, books both companies, registers the VAT and settles", async () => {
    const { owner } = await scene();
    const seller = await company(owner.headers, "Bakery");
    const buyer = await company(owner.headers, "Retail");
    const bread = await insertTestVariant(db, { name: "Sandwich bread" });
    const cake = await insertTestVariant(db, { name: "Fruit cake" });
    for (const item of [bread, cake]) {
      await db.update(products).set({ vatRateBp: 1500 }).where(eq(products.id, item.productId));
    }
    await openStock(app, seller.headers, [
      { variantId: bread.variantId, qtyMilli: 50_000, unitCostPaisa: 4_000 },
      { variantId: cake.variantId, qtyMilli: 20_000, unitCostPaisa: 20_000 },
    ]);
    // Lines without a price go at the seller's cost plus 12.5 %.
    await put(owner.headers, "/settings/inventory.interCompanyMarkupBp", {
      value: 1250,
      branchId: seller.branchId,
    }).expect(200);

    const transferId = newId();
    const requested = await post(buyer.headers, "/transfers", {
      id: transferId,
      fromBranchId: seller.branchId,
      toBranchId: buyer.branchId,
      lines: [
        { variantId: bread.variantId, qtyMilli: 30_000, unitPricePaisa: 5_000 },
        { variantId: cake.variantId, qtyMilli: 10_000 },
      ],
    });
    expect(requested.status, JSON.stringify(requested.body)).toBe(201);
    expect(requested.body.data.intercompany).toMatchObject({
      seller: { id: seller.entityId, name: seller.name, vatRegistered: true },
      buyer: { id: buyer.entityId, name: buyer.name },
      invoiceNo: null,
      totalPaisa: 0,
    });
    const lines = requested.body.data.lines as { id: string; variant: { id: string } }[];
    const lineOf = (variantId: string) => lines.find((line) => line.variant.id === variantId)?.id;

    // The seller sends 20 loaves at ৳50 and 10 cakes at the default price.
    const dispatched = await post(seller.headers, `/transfers/${transferId}/dispatch`, {
      lines: [
        { itemId: lineOf(bread.variantId), qtyMilli: 20_000 },
        { itemId: lineOf(cake.variantId), qtyMilli: 10_000 },
      ],
    });
    expect(dispatched.status, JSON.stringify(dispatched.body)).toBe(200);
    const cakePrice = addPaisa(paisa(20_000), percentOf(paisa(20_000), 1250));
    const breadNet = lineAmount(paisa(5_000), milliQty(20_000));
    const cakeNet = lineAmount(cakePrice, milliQty(10_000));
    const taxable = addPaisa(breadNet, cakeNet);
    const vat = addPaisa(percentOf(breadNet, 1500), percentOf(cakeNet, 1500));
    const total = addPaisa(taxable, vat);
    const cost = 20 * 4_000 + 10 * 20_000;
    const sale = dispatched.body.data;
    expect(sale.challanNo).toBeNull();
    expect(sale.intercompany).toMatchObject({
      taxablePaisa: taxable,
      vatPaisa: vat,
      totalPaisa: total,
      vatClaimable: true,
      outstandingPaisa: total,
    });
    const invoiceNo = sale.intercompany.invoiceNo as string;
    expect(invoiceNo).toBeTruthy();
    expect(
      (sale.lines as { variant: { id: string }; unitPricePaisa: number; vatRateBp: number }[]).map(
        (line) => [line.variant.id, line.unitPricePaisa, line.vatRateBp],
      ),
    ).toEqual(
      expect.arrayContaining([
        [bread.variantId, 5_000, 1500],
        [cake.variantId, cakePrice, 1500],
      ]),
    );
    // The seller's books: the sale, its VAT, its cost.
    expect(await journal("intercompany_sale", transferId)).toEqual({
      intercompany_receivable: total,
      intercompany_sales: -taxable,
      output_vat: -vat,
      cogs: cost,
      inventory: -cost,
    });
    // The buyer's: goods in transit at the price, input VAT, the payable.
    expect(await journal("transfer_dispatch", transferId)).toEqual({
      inventory: taxable,
      input_vat: vat,
      intercompany_payable: -total,
    });
    const pdf = await get(owner.headers, `/transfers/${transferId}/invoice.pdf`);
    expect(pdf.status).toBe(200);
    expect(pdf.headers["content-type"]).toContain("application/pdf");
    expect((await get(owner.headers, `/transfers/${transferId}/challan`)).status).toBe(409);

    // The buyer receives everything: the goods cost it the price, not the seller's cost.
    const received = await post(buyer.headers, `/transfers/${transferId}/receive`, {
      lines: [
        { itemId: lineOf(bread.variantId), receivedMilli: 20_000 },
        { itemId: lineOf(cake.variantId), receivedMilli: 10_000 },
      ],
    });
    expect(received.status, JSON.stringify(received.body)).toBe(200);
    expect(await costOf(bread.variantId, buyer.branchId)).toMatchObject({
      onHandMilli: 20_000,
      avgCostPaisa: 5_000,
    });
    expect((await costOf(cake.variantId, buyer.branchId)).avgCostPaisa).toBe(cakePrice);
    expect(await onHand(bread.variantId, seller.branchId)).toBe(30_000);
    expect(await journal("transfer_receipt", transferId)).toEqual({ inventory: 0 });
    await expectLevelsMatchMovements(bread.variantId, cake.variantId);

    // Registers: the seller's sale (per rate) and the buyer's purchase from the seller entity.
    const day = businessDateOf(new Date());
    const salesRegister = await get(
      owner.headers,
      `/vat/sales-register?from=${day}&to=${day}&branchId=${seller.branchId}`,
    );
    expect(salesRegister.status, JSON.stringify(salesRegister.body)).toBe(200);
    expect(salesRegister.body.data).toEqual([
      expect.objectContaining({
        kind: "sale",
        documentNumber: invoiceNo,
        buyerName: buyer.name,
        buyerBin: buyer.bin,
        vatRateBp: 1500,
        taxablePaisa: taxable,
        vatPaisa: vat,
        totalPaisa: total,
      }),
    ]);
    const purchaseRegister = await get(
      owner.headers,
      `/vat/purchase-register?from=${day}&to=${day}&branchId=${buyer.branchId}`,
    );
    expect(purchaseRegister.status, JSON.stringify(purchaseRegister.body)).toBe(200);
    expect(purchaseRegister.body.data).toEqual([
      expect.objectContaining({
        kind: "receipt",
        supplier: expect.objectContaining({ id: seller.entityId, name: seller.name }),
        supplierBin: seller.bin,
        mushakNo: invoiceNo,
        vatClaimable: true,
        taxablePaisa: taxable,
        vatPaisa: vat,
      }),
    ]);

    // The buyer pays part, then the rest; never more than is owed.
    const settle = (amountPaisa: number, id = newId()) =>
      post(owner.headers, `/transfers/${transferId}/settlements`, {
        id,
        amountPaisa,
        fromCashAccountId: buyer.bankId,
        toCashAccountId: seller.bankId,
        reference: "NEFT-221",
      });
    const firstId = newId();
    const first = await settle(100_000, firstId);
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(first.body.data.intercompany).toMatchObject({
      settledPaisa: 100_000,
      outstandingPaisa: total - 100_000,
    });
    // Out of the buyer's bank, into the seller's (each bank account has its own ledger account).
    const settlement = await journal("intercompany_settlement", firstId);
    expect(settlement).toMatchObject({
      intercompany_payable: 100_000,
      intercompany_receivable: -100_000,
    });
    expect(
      Object.entries(settlement)
        .filter(([key]) => !key.startsWith("intercompany"))
        .map(([, amount]) => amount)
        .sort((a, b) => a - b),
    ).toEqual([-100_000, 100_000]);
    await settle(100_000, firstId).expect(200);
    const tooMuch = await settle(total);
    expect(tooMuch.body.error.details).toMatchObject({
      rule: "INTERCOMPANY_SETTLEMENT",
      outstandingPaisa: total - 100_000,
    });
    const wrongSide = await post(owner.headers, `/transfers/${transferId}/settlements`, {
      id: newId(),
      amountPaisa: 1_000,
      fromCashAccountId: seller.bankId,
      toCashAccountId: buyer.bankId,
    });
    expect(wrongSide.body.error.details.rule).toBe("PAYMENT_ACCOUNT_INVALID");
    const rest = await settle(total - 100_000);
    expect(rest.body.data.intercompany).toMatchObject({
      outstandingPaisa: 0,
      settlements: [
        expect.objectContaining({ amountPaisa: 100_000, reference: "NEFT-221" }),
        expect.objectContaining({ amountPaisa: total - 100_000 }),
      ],
    });
  });
});

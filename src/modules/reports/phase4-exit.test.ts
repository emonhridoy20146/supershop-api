/**
 * Phase 4 exit check (docs/PROGRESS.md): over a scripted run of trading — purchases with VAT,
 * cash and credit sales, a return — the trial balance balances, the P&L gross profit equals the
 * gross-margin report, the VAT summary equals the VAT on the invoices and returns, and credit
 * ageing equals the customers' balances.
 */
import {
  businessDateOf,
  DEFAULT_CHART_OF_ACCOUNTS,
  priceCart,
  type PosCatalogDto,
} from "@supershop/shared";
import { and, eq, sql } from "drizzle-orm";
import request from "supertest";
import { afterAll, describe, expect, it } from "vitest";
import { db } from "../../db/client";
import { business, creditAccounts, customers, suppliers } from "../../db/schema";
import { newId } from "../../lib/ids";
import { buildProduct, buildTerminal, uniquePhone } from "../../test/builders";
import { actor } from "../inventory/doc-test-helpers";
import { api, app, scene, type Headers } from "../purchasing/test-support";

const today = businessDateOf(new Date());
const month = today.slice(0, 7);

let restore: Headers | null = null;
afterAll(async () => {
  if (restore) {
    await request(app)
      .put("/api/v1/settings/purchasing.inputVatRecoverable")
      .set(restore)
      .send({ value: false });
  }
  await db.update(business).set({ vatRegistered: false });
});

const codeOf = (key: string) => {
  const account = DEFAULT_CHART_OF_ACCOUNTS.find((row) => row.systemKey === key);
  if (!account) throw new Error(`no account ${key}`);
  return account.code;
};

async function report(headers: Headers, key: string, query: object) {
  const res = await request(app).get(`/api/v1/reports/${key}`).query(query).set(headers);
  expect(res.status, `${key}: ${JSON.stringify(res.body)}`).toBe(200);
  return res.body.data as {
    rows: { cells: Record<string, string | number | null> }[];
    totals: Record<string, number>;
  };
}

describe("phase 4 exit check", () => {
  it("keeps the books, the reports, VAT and credit in agreement", async () => {
    const { owner, branch, supplier } = await scene();
    restore = owner.headers;
    await db.update(business).set({ vatRegistered: true });
    const recoverable = await request(app)
      .put("/api/v1/settings/purchasing.inputVatRecoverable")
      .set(owner.headers)
      .send({ value: true });
    expect(recoverable.status).toBe(200);
    await db.update(suppliers).set({ bin: "000999111" }).where(eq(suppliers.id, supplier.id));

    // Purchases: 20 pieces at ৳150 + 15 % VAT, claimed with a Mushak-6.3.
    const item = await buildProduct(db, { vatRateBp: 1500, variant: { pricePaisa: 23_000 } });
    const receiptId = newId();
    await api.createReceipt(owner.headers, {
      id: receiptId,
      supplierId: supplier.id,
      supplierInvoiceNo: `INV-${receiptId.slice(-8)}`,
      mushakNo: "6.3-EXIT",
      mushakBin: "000999111",
      lines: [
        { variantId: item.variant.id, qtyMilli: 20_000, lineTotalPaisa: 345_000, vatPaisa: 45_000 },
      ],
    });
    expect((await api.postReceipt(owner.headers, receiptId, true)).status).toBe(200);

    // A customer on credit.
    const customerId = newId();
    await db.insert(customers).values({
      id: customerId,
      code: `C${customerId.slice(-7).toUpperCase()}`,
      name: "Exit Check Store",
      phone: uniquePhone(),
    });
    await request(app)
      .post("/api/v1/credit-accounts")
      .set(owner.headers)
      .send({ customerId, limitPaisa: 500_000, reason: "Regular" })
      .expect(201);

    // Sales: three cash bills of one piece, one credit bill of two pieces; one cash bill returned.
    const cashier = await actor({ roles: ["cashier"], branchIds: [branch.id] }, branch.id);
    await request(app)
      .post("/api/v1/shifts")
      .set(cashier.headers)
      .send({
        id: newId(),
        terminalId: (await buildTerminal(db, { branchId: branch.id })).id,
        openingFloatPaisa: 10_000,
      })
      .expect(201);
    const catalog: PosCatalogDto = (
      await request(app).get("/api/v1/pos/catalog").set(cashier.headers)
    ).body.data;
    const ring = async (qtyMilli: number, method: "cash" | "credit", amountPaisa: number) => {
      const lines = [{ id: newId(), variantId: item.variant.id, qtyMilli }];
      const payments = [{ method, amountPaisa }];
      const priced = priceCart(
        {
          branchId: branch.id,
          channel: "pos",
          at: new Date().toISOString(),
          lines,
          payments,
        },
        { items: catalog.items, promotions: catalog.promotions },
        catalog.rules,
      );
      const sold = await request(app)
        .post("/api/v1/sales")
        .set(cashier.headers)
        .send({
          id: newId(),
          lines,
          payments,
          expectedTotalPaisa: priced.totals.totalPaisa,
          ...(method === "credit" ? { customerId } : {}),
        });
      expect(sold.status, JSON.stringify(sold.body)).toBe(201);
      return sold.body.data as { id: string; lines: { id: string }[] };
    };
    const first = await ring(1000, "cash", 23_000);
    await ring(1000, "cash", 23_000);
    await ring(1000, "cash", 23_000);
    await ring(2000, "credit", 46_000);
    const manager = await actor({ roles: ["manager"], branchIds: [branch.id] }, branch.id);
    await request(app)
      .post("/api/v1/shifts")
      .set(manager.headers)
      .send({
        id: newId(),
        terminalId: (await buildTerminal(db, { branchId: branch.id })).id,
        openingFloatPaisa: 50_000,
      })
      .expect(201);
    const firstLine = first.lines[0];
    if (!firstLine) throw new Error("no line");
    await request(app)
      .post(`/api/v1/sales/${first.id}/returns`)
      .set(manager.headers)
      .send({
        id: newId(),
        lines: [{ saleItemId: firstLine.id, qtyMilli: 1000 }],
        reason: "Damaged",
      })
      .expect(201);

    const scope = { branchId: branch.id, from: today, to: today };

    // 1. The trial balance balances, for the branch and for the business.
    for (const query of [{ branchId: branch.id }, {}]) {
      const tb = await request(app)
        .get("/api/v1/accounts/trial-balance")
        .query(query)
        .set(owner.headers);
      expect(tb.status, JSON.stringify(tb.body)).toBe(200);
      expect(tb.body.data.totalDebitPaisa).toBe(tb.body.data.totalCreditPaisa);
    }

    // 2. P&L gross profit (sales less returns less cost of sales) equals the margin report.
    const pnl = await report(owner.headers, "profit_and_loss", scope);
    const amountOf = (key: string) =>
      Number(pnl.rows.find((row) => row.cells.code === codeOf(key))?.cells.amount ?? 0);
    const grossProfit = amountOf("sales") + amountOf("sales_returns") - amountOf("cogs");
    const margin = await report(owner.headers, "gross_margin", scope);
    // Four pieces sold net of the return: ৳800 without VAT, at ৳150 cost.
    expect(margin.totals).toMatchObject({ sales: 80_000, cost: 60_000, margin: 20_000 });
    expect(grossProfit).toBe(margin.totals.margin);

    // 3. The VAT summary equals the VAT on the branch's invoices less its returns.
    const [invoiceVat] = await db
      .execute<{ vat: string }>(
        sql`
      select (coalesce((select sum(vat_paisa) from sales where branch_id = ${branch.id}
          and status = 'completed' and to_char(business_date, 'YYYY-MM') = ${month}), 0)
        - coalesce((select sum(vat_paisa) from sale_returns where branch_id = ${branch.id}
          and to_char(business_date, 'YYYY-MM') = ${month}), 0))::text as vat`,
      )
      .then((result) => result.rows);
    const summary = await request(app)
      .get("/api/v1/vat/summary")
      .query({ month, branchId: branch.id })
      .set(owner.headers);
    expect(summary.status).toBe(200);
    expect(summary.body.data.output.netOutputVatPaisa).toBe(Number(invoiceVat?.vat));
    expect(summary.body.data.output.netOutputVatPaisa).toBe(12_000);
    expect(summary.body.data.input.netInputVatPaisa).toBe(45_000);

    // 4. Credit ageing equals the customers' balances.
    const ageing = await request(app)
      .get("/api/v1/credit-reports/ageing")
      .query({ branchId: branch.id })
      .set(owner.headers);
    expect(ageing.status).toBe(200);
    const [account] = await db
      .select()
      .from(creditAccounts)
      .where(and(eq(creditAccounts.customerId, customerId)));
    expect(ageing.body.data.totals.outstandingPaisa).toBe(account?.balancePaisa);
    expect(account?.balancePaisa).toBe(46_000);
  });
});

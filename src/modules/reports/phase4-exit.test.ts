/**
 * Phase 4 exit check (docs/PROGRESS.md): over a mixed month of trading — purchases with VAT and a
 * purchase return, cash and credit sales and a sales return, capital, a supplier payment, a credit
 * collection, an expense, a branch transfer and a damage adjustment — the trial balance balances,
 * the P&L gross profit equals the gross-margin report, the VAT summary equals the VAT on the
 * invoices and returns, credit ageing equals the customers' balances, and the stock valuation
 * equals the inventory account, branch by branch.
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
import { buildBranch, buildProduct, buildTerminal, uniquePhone } from "../../test/builders";
import { createDefaultCashAccounts } from "../accounting/default-cash-accounts";
import { actor } from "../inventory/doc-test-helpers";
import { api, app, scene, type Headers } from "../purchasing/test-support";
import { sealCustomer } from "../customers/sealed";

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
    await db.insert(customers).values(
      sealCustomer({
        id: customerId,
        code: `C${customerId.slice(-7).toUpperCase()}`,
        name: "Exit Check Store",
        phone: uniquePhone(),
      }),
    );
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

    // The rest of the month: two pieces go back to the supplier (at the receipt's price, so no
    // price variance), capital comes in, the supplier is paid, the customer pays part of the
    // credit, rent is paid, two pieces move to another branch and one is written off as damaged.
    const returnId = newId();
    const purchaseReturn = await api.createReturn(owner.headers, {
      id: returnId,
      supplierId: supplier.id,
      goodsReceiptId: receiptId,
      reason: "damaged",
      lines: [{ variantId: item.variant.id, qtyMilli: 2000 }],
    });
    expect(purchaseReturn.status, JSON.stringify(purchaseReturn.body)).toBe(201);
    expect((await api.postReturn(owner.headers, returnId)).status).toBe(200);

    await db.transaction((tx) => createDefaultCashAccounts(tx, branch.id, null));
    const cash = await request(app)
      .get("/api/v1/cash-accounts")
      .query({ branchId: branch.id })
      .set(owner.headers);
    const safe = cash.body.data.find(
      (row: { type: string; branch: { id: string } | null }) =>
        row.type === "safe" && row.branch?.id === branch.id,
    ).id as string;
    await request(app)
      .post("/api/v1/owner-transactions")
      .set(owner.headers)
      .send({
        id: newId(),
        type: "capital",
        cashAccountId: safe,
        amountPaisa: 1_000_000,
        note: "Capital",
      })
      .expect(201);
    const supplierPaid = await request(app)
      .post("/api/v1/supplier-payments")
      .set(owner.headers)
      .send({
        id: newId(),
        supplierId: supplier.id,
        method: "cash",
        cashAccountId: safe,
        amountPaisa: 100_000,
        allocations: [{ goodsReceiptId: receiptId, amountPaisa: 100_000 }],
      });
    expect(supplierPaid.status, JSON.stringify(supplierPaid.body)).toBe(201);
    const collected = await request(app)
      .post("/api/v1/customer-payments")
      .set(cashier.headers)
      .send({ id: newId(), customerId, method: "cash", amountPaisa: 20_000 });
    expect(collected.status, JSON.stringify(collected.body)).toBe(201);
    const categories = await request(app).get("/api/v1/expense-categories").set(owner.headers);
    const rent = categories.body.data.find((row: { name: string }) => row.name === "Rent")
      .id as string;
    const spent = await request(app)
      .post("/api/v1/expenses")
      .set(owner.headers)
      .send({ id: newId(), categoryId: rent, amountPaisa: 5_000, cashAccountId: safe });
    expect(spent.status, JSON.stringify(spent.body)).toBe(201);

    const other = await buildBranch(db);
    const transfer = await request(app)
      .post("/api/v1/transfers")
      .set(owner.headers)
      .send({
        id: newId(),
        fromBranchId: branch.id,
        toBranchId: other.id,
        lines: [{ variantId: item.variant.id, qtyMilli: 2000 }],
      });
    expect(transfer.status, JSON.stringify(transfer.body)).toBe(201);
    const transferLine = transfer.body.data.lines[0].id as string;
    await request(app)
      .post(`/api/v1/transfers/${transfer.body.data.id}/dispatch`)
      .set(owner.headers)
      .send({ lines: [{ itemId: transferLine, qtyMilli: 2000 }] })
      .expect(200);
    await request(app)
      .post(`/api/v1/transfers/${transfer.body.data.id}/receive`)
      .set(owner.headers)
      .send({ lines: [{ itemId: transferLine, receivedMilli: 2000 }] })
      .expect(200);

    const keeper = await actor({ roles: ["inventory"], branchIds: [branch.id] }, branch.id);
    const adjustmentId = newId();
    await request(app)
      .post("/api/v1/adjustments")
      .set(keeper.headers)
      .send({
        id: adjustmentId,
        reason: "damage",
        lines: [{ variantId: item.variant.id, qtyMilli: -1000 }],
      })
      .expect(201);
    const adjusted = await request(app)
      .post(`/api/v1/adjustments/${adjustmentId}/submit`)
      .set(keeper.headers)
      .send({});
    expect(adjusted.status, JSON.stringify(adjusted.body)).toBe(200);
    expect(adjusted.body.data.status).toBe("posted");

    const scope = { branchId: branch.id, from: today, to: today };

    // 1. The trial balance balances, for the branch and for the business.
    for (const query of [{}, { branchId: branch.id }]) {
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
    // ৳450 claimed on the bill less ৳45 given back with the two pieces returned.
    expect(summary.body.data.input.netInputVatPaisa).toBe(40_500);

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
    // ৳460 on credit, ৳200 of it collected.
    expect(account?.balancePaisa).toBe(26_000);

    // 5. The stock valuation equals the inventory account, at each branch.
    for (const [branchId, pieces] of [
      [branch.id, 11_000],
      [other.id, 2_000],
    ] as const) {
      const valued = await report(owner.headers, "stock_valuation", { branchId, asOf: today });
      const [ledger] = await db
        .execute<{ balance: string }>(
          sql`
        select coalesce(sum(l.debit_paisa - l.credit_paisa), 0)::text as balance
        from journal_lines l join accounts a on a.id = l.account_id
        where a.system_key = 'inventory' and l.branch_id = ${branchId}`,
        )
        .then((result) => result.rows);
      expect(valued.totals).toMatchObject({ qty: pieces });
      expect(valued.totals.value).toBe(Number(ledger?.balance));
    }
    // Nothing is left in transit.
    const [transit] = await db
      .execute<{ balance: string }>(
        sql`
      select coalesce(sum(l.debit_paisa - l.credit_paisa), 0)::text as balance
      from journal_lines l join accounts a on a.id = l.account_id
      join journal_entries e on e.id = l.journal_entry_id
      where a.system_key = 'inventory' and l.branch_id is null
        and e.source_id = ${transfer.body.data.id}`,
      )
      .then((result) => result.rows);
    expect(Number(transit?.balance)).toBe(0);
  });
});

import { addMonths, businessDateOf } from "@supershop/shared";
import { eq } from "drizzle-orm";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { createApp } from "../../app";
import { db } from "../../db/client";
import { creditMonthInvoices, customers, saleInvoices, sales } from "../../db/schema";
import { newId } from "../../lib/ids";
import { systemContext } from "../../lib/request-context";
import { buildBranch, buildTerminal } from "../../test/builders";
import { actor } from "../inventory/doc-test-helpers";
import * as ledgerService from "./credit-ledger.service";
import { issueLastMonth } from "./month-invoices.service";

const app = createApp();
const URL = "/api/v1/credit-month-invoices";

describe("monthly consolidated credit invoice (CRD-23, D-199)", () => {
  it("issues last month's invoice once, lists the sales and prints it", async () => {
    const branch = await buildBranch(db);
    const terminal = await buildTerminal(db, { branchId: branch.id });
    const owner = await actor({ roles: ["owner"] }, branch.id);
    const cashier = await actor({ roles: ["cashier"], branchIds: [branch.id] }, branch.id);
    const customerId = newId();
    await db.insert(customers).values({
      id: customerId,
      code: `C${customerId.slice(-7).toUpperCase()}`,
      name: "Madhupur High School",
      homeBranchId: branch.id,
    });
    const opened = await request(app).post("/api/v1/credit-accounts").set(owner.headers).send({
      customerId,
      limitPaisa: 5_000_000,
      termsDays: 15,
      accountType: "institutional",
      reason: "School canteen",
    });
    expect(opened.status, JSON.stringify(opened.body)).toBe(201);

    const today = businessDateOf(new Date());
    const sell = (totalPaisa: number) =>
      db.transaction(async (tx) => {
        const id = newId();
        const soldAt = new Date();
        const invoiceNo = `${terminal.code}-${id.slice(-10)}`;
        await tx.insert(sales).values({
          id,
          soldAt,
          branchId: branch.id,
          terminalId: terminal.id,
          cashierId: cashier.id,
          customerId,
          invoiceNo,
          businessDate: today,
          subtotalPaisa: totalPaisa,
          lineDiscountPaisa: 0,
          billDiscountPaisa: 0,
          discountPaisa: 0,
          netPaisa: totalPaisa,
          vatPaisa: 0,
          roundingPaisa: 0,
          totalPaisa,
          paidPaisa: totalPaisa,
          changePaisa: 0,
          creditPaisa: totalPaisa,
          vatRegistered: false,
          pricingHash: "0".repeat(64),
          pricingEngineVersion: "1",
        });
        await tx
          .insert(saleInvoices)
          .values({ invoiceNo, saleId: id, soldAt, branchId: branch.id, terminalId: terminal.id });
        await ledgerService.postDebit(tx, {
          customerId,
          branchId: branch.id,
          source: "sale",
          itemId: id,
          sale: { id, soldAt },
          reference: invoiceNo,
          businessDate: today,
          amountPaisa: totalPaisa,
          ledgerType: "sale",
          refType: "sale",
          refId: id,
          createdBy: cashier.id,
        });
        return invoiceNo;
      });
    const first = await sell(120_000);
    const second = await sell(80_000);

    // This month has not ended.
    const early = await request(app)
      .post(URL)
      .set(owner.headers)
      .send({ id: newId(), customerId, period: today.slice(0, 7) });
    expect(early.status).toBe(422);
    expect(early.body.error.details.rule).toBe("CREDIT_MONTH_INVOICE_INVALID");

    // The job on the 1st of next month issues this month's invoice.
    const nextMonth = new Date(`${addMonths(`${today.slice(0, 7)}-01`, 1)}T06:00:00Z`);
    const run = await issueLastMonth(systemContext("test"), nextMonth);
    expect(run).toMatchObject({ period: today.slice(0, 7) });
    expect(run.issued).toBeGreaterThanOrEqual(1);
    const again = await issueLastMonth(systemContext("test"), nextMonth);
    expect(again.issued).toBe(0);

    const [row] = await db
      .select()
      .from(creditMonthInvoices)
      .where(eq(creditMonthInvoices.customerId, customerId));
    expect(row).toBeDefined();
    const got = await request(app).get(`${URL}/${row?.id}`).set(owner.headers);
    expect(got.status, JSON.stringify(got.body)).toBe(200);
    expect(got.body.data).toMatchObject({
      period: today.slice(0, 7),
      customer: { id: customerId, accountType: "institutional" },
      totals: { totalPaisa: 200_000, creditPaisa: 200_000 },
      account: { openingBalancePaisa: 0, salesPaisa: 200_000, closingBalancePaisa: 200_000 },
    });
    expect(got.body.data.number).toMatch(/CMI/);
    expect(got.body.data.sales.map((s: { invoiceNo: string }) => s.invoiceNo).sort()).toEqual(
      [first, second].sort(),
    );
    const listed = await request(app).get(URL).query({ customerId }).set(owner.headers);
    expect(listed.body.meta.total).toBe(1);
    const pdf = await request(app).get(`${URL}/${row?.id}/invoice.pdf`).set(owner.headers);
    expect(pdf.status).toBe(200);
    expect(pdf.headers["content-type"]).toContain("application/pdf");

    // A cashier cannot issue; the document cannot be changed.
    const denied = await request(app)
      .post(URL)
      .set(cashier.headers)
      .send({ id: newId(), customerId, period: "2020-01" });
    expect(denied.status).toBe(403);
    await expect(
      db
        .update(creditMonthInvoices)
        .set({ totalPaisa: 1 })
        .where(eq(creditMonthInvoices.customerId, customerId)),
    ).rejects.toThrow();
  });
});

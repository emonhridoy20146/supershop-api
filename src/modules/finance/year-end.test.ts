import { businessDateOf, fiscalYearOf } from "@supershop/shared";
import { eq, sql } from "drizzle-orm";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { db } from "../../db/client";
import { accounts, suppliers } from "../../db/schema";
import { newId } from "../../lib/ids";
import { buildSupplier, uniqueBranchCode } from "../../test/builders";
import { app, scene, staff, supplierBalance, type Headers } from "../purchasing/test-support";

const post = (headers: Headers, path: string, body: object = {}) =>
  request(app).post(`/api/v1${path}`).set(headers).send(body);
const get = (headers: Headers, path: string) => request(app).get(`/api/v1${path}`).set(headers);

async function journal(sourceType: string, sourceId: string) {
  const result = await db.execute<{ key: string; debit: string; credit: string }>(
    sql`select coalesce(a.system_key, a.code) as key, sum(l.debit_paisa)::text as debit, sum(l.credit_paisa)::text as credit
        from journal_entries e join journal_lines l on l.journal_entry_id = e.id join accounts a on a.id = l.account_id
        where e.source_type = ${sourceType} and e.source_id = ${sourceId}
        group by 1 order by 1`,
  );
  return Object.fromEntries(
    result.rows.map((row) => [row.key, Number(row.debit) - Number(row.credit)]),
  );
}

async function world() {
  const { owner } = await scene();
  const made = await post(owner.headers, "/branches", {
    id: newId(),
    code: uniqueBranchCode(),
    name: "Head branch",
  });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  const branchId = made.body.data.id as string;
  const headers = { ...owner.headers, "x-branch-id": branchId };
  const bankId = newId();
  const bank = await post(headers, "/cash-accounts", {
    id: bankId,
    type: "bank",
    name: "Sonali current",
    branchId,
    bankName: "Sonali Bank",
    accountNo: "0123456789",
    openingBalancePaisa: 5_000_000,
  });
  expect(bank.status, JSON.stringify(bank.body)).toBe(201);
  return {
    owner,
    headers,
    branchId,
    bankId,
    bankCode: bank.body.data.ledgerAccount.code as string,
  };
}

async function systemAccount(key: string) {
  const [row] = await db.select().from(accounts).where(eq(accounts.systemKey, key));
  if (!row) throw new Error(`no ${key}`);
  return row.id;
}

describe("withholding at source (FIN-08, FIN-18)", () => {
  it("withholds VDS and TDS from a payment, certifies, deposits, and guards the void", async () => {
    const { headers, branchId, bankId, bankCode } = await world();
    const supplier = await buildSupplier(db);
    await db.update(suppliers).set({ bin: "0001234567890" }).where(eq(suppliers.id, supplier.id));
    const today = businessDateOf(new Date());
    const vdsId = newId();
    const vds = await post(headers, "/withholding-rules", {
      id: vdsId,
      type: "vds",
      name: "Transport VDS",
      rateBp: 500,
      higherRateBp: 750,
      appliesTo: { scope: "suppliers", supplierIds: [supplier.id], service: "Transport" },
      validFrom: "2026-07-01",
    });
    expect(vds.status, JSON.stringify(vds.body)).toBe(201);
    expect(vds.body.data.payableAccount.code).toBe("2210");
    const tdsId = newId();
    await post(headers, "/withholding-rules", {
      id: tdsId,
      type: "tds",
      name: "Supply TDS",
      rateBp: 300,
      appliesTo: { scope: "all_suppliers" },
      thresholdPaisa: 100_000,
      validFrom: "2026-07-01",
    }).expect(201);

    const pay = (amountPaisa: number, ruleIds: string[]) =>
      post(headers, "/supplier-payments", {
        id: newId(),
        supplierId: supplier.id,
        method: "bank",
        cashAccountId: bankId,
        amountPaisa,
        reference: `TRX-${newId().slice(-6)}`,
        withholdingRuleIds: ruleIds,
      });
    const off = await pay(200_000, [vdsId]);
    expect(off.body.error.details.rule).toBe("WITHHOLDING_NOT_APPLICABLE");
    await request(app)
      .put("/api/v1/settings/purchasing.withholdingEnabled")
      .set(headers)
      .send({ value: true })
      .expect(200);
    expect((await pay(50_000, [tdsId])).body.error.details.rule).toBe("WITHHOLDING_NOT_APPLICABLE");

    // ৳2,000 settled: 5 % VDS (the supplier has a BIN, paid by bank) and 3 % TDS withheld.
    const paid = await pay(200_000, [vdsId, tdsId]);
    expect(paid.status, JSON.stringify(paid.body)).toBe(201);
    expect(paid.body.data).toMatchObject({
      amountPaisa: 200_000,
      withheldPaisa: 16_000,
      paidPaisa: 184_000,
    });
    expect(await supplierBalance(supplier.id)).toBe(-200_000);
    expect(await journal("supplier_payment", paid.body.data.id)).toEqual({
      [bankCode]: -184_000,
      supplier_advances: 200_000,
      tds_payable: -6000,
      vds_payable: -10_000,
    });

    const due = await get(headers, `/withholdings?status=due&branchId=${branchId}`);
    expect(due.body.meta.total).toBe(2);
    const vdsRow = due.body.data.find((row: { type: string }) => row.type === "vds");
    const tdsRow = due.body.data.find((row: { type: string }) => row.type === "tds");
    expect(vdsRow).toMatchObject({ rateBp: 500, amountPaisa: 10_000, overdue: false });
    expect(vdsRow.certificateNo).toMatch(/^VDS/);
    expect(vdsRow.depositDueOn > today).toBe(true);
    const certificate = await get(headers, `/withholdings/${vdsRow.id}/certificate`);
    expect(certificate.status).toBe(200);
    expect(certificate.headers["content-type"]).toContain("application/pdf");

    const mixed = await post(headers, "/withholdings/deposit", {
      withholdingIds: [vdsRow.id, tdsRow.id],
      challanNo: "CH-1",
      cashAccountId: bankId,
    });
    expect(mixed.status).toBe(400);
    const deposited = await post(headers, "/withholdings/deposit", {
      withholdingIds: [vdsRow.id],
      challanNo: "A-CHALLAN-2026-0091",
      cashAccountId: bankId,
    });
    expect(deposited.status, JSON.stringify(deposited.body)).toBe(200);
    expect(deposited.body.data[0]).toMatchObject({
      depositedOn: today,
      challanNo: "A-CHALLAN-2026-0091",
    });
    const voided = await post(headers, `/supplier-payments/${paid.body.data.id}/void`, {
      reason: "Wrong supplier",
    });
    expect(voided.body.error.details.rule).toBe("WITHHOLDING_DEPOSITED");

    // A payment whose withholding is not deposited voids cleanly.
    const second = await pay(150_000, [tdsId]);
    expect(second.body.data.paidPaisa).toBe(145_500);
    const undone = await post(headers, `/supplier-payments/${second.body.data.id}/void`, {
      reason: "Duplicate",
    });
    expect(undone.status, JSON.stringify(undone.body)).toBe(200);
    expect(await journal("supplier_payment_void", second.body.data.id)).toMatchObject({
      [bankCode]: 145_500,
      tds_payable: 4500,
    });
    const after = await get(headers, `/withholdings?status=due&branchId=${branchId}`);
    expect(after.body.meta.total).toBe(1);
  });
});

describe("year-end closing and book exports (FIN-10, FIN-12, INT-08)", () => {
  it("closes a past year into retained earnings with audit adjustments, and exports the books", async () => {
    const { headers, branchId } = await world();
    const today = businessDateOf(new Date());
    const current = fiscalYearOf(today);
    const lastYear = current.startYear - 1;
    const inLastYear = `${lastYear + 1}-01-15`;
    const [expenses, income, capital] = await Promise.all([
      systemAccount("general_expenses"),
      systemAccount("other_income"),
      systemAccount("capital"),
    ]);
    const manual = (headersUsed: Headers, businessDate: string, lines: object[]) =>
      post(headersUsed, "/journal-entries", {
        id: newId(),
        businessDate,
        branchId,
        memo: "Year activity",
        lines,
      });
    await manual(headers, inLastYear, [
      { accountId: capital, debitPaisa: 80_000 },
      { accountId: income, creditPaisa: 80_000 },
    ]).expect(201);
    await manual(headers, inLastYear, [
      { accountId: expenses, debitPaisa: 30_000 },
      { accountId: capital, creditPaisa: 30_000 },
    ]).expect(201);

    const notEnded = await post(headers, `/fiscal-years/${current.startYear}/start-closing`);
    expect(notEnded.body.error.details.rule).toBe("FISCAL_YEAR_STATE");
    const early = await post(headers, `/fiscal-years/${lastYear}/close`);
    expect(early.body.error.details.rule).toBe("FISCAL_YEAR_STATE");
    const closing = await post(headers, `/fiscal-years/${lastYear}/start-closing`, {
      reason: "Year end",
    });
    expect(closing.status, JSON.stringify(closing.body)).toBe(200);
    expect(closing.body.data).toMatchObject({ status: "closing", profitPaisa: 50_000 });

    // Ordinary users are locked out; an audit adjustment still goes in.
    const clerk = await staff(branchId, ["account.view", "journal.create"]);
    const refused = await manual(clerk.headers, inLastYear, [
      { accountId: expenses, debitPaisa: 1000 },
      { accountId: capital, creditPaisa: 1000 },
    ]);
    expect(refused.body.error.details.rule).toBe("PERIOD_LOCKED");
    await manual(headers, inLastYear, [
      { accountId: expenses, debitPaisa: 5000 },
      { accountId: capital, creditPaisa: 5000 },
    ]).expect(201);

    const closed = await post(headers, `/fiscal-years/${lastYear}/close`);
    expect(closed.status, JSON.stringify(closed.body)).toBe(200);
    expect(closed.body.data).toMatchObject({ status: "closed", profitPaisa: 45_000 });
    const yearRow = await db.execute<{ id: string }>(
      sql`select id from fiscal_years where status = 'closed'`,
    );
    expect(await journal("fiscal_year_close", yearRow.rows[0]?.id ?? "")).toEqual({
      general_expenses: -35_000,
      other_income: 80_000,
      retained_earnings: -45_000,
    });
    expect((await post(headers, `/fiscal-years/${lastYear}/close`)).body.error.details.rule).toBe(
      "FISCAL_YEAR_STATE",
    );
    const listed = await get(headers, "/fiscal-years");
    expect(listed.body.data[0].startYear).toBe(current.startYear);

    // Exports of the closed year.
    const from = `${lastYear + 1}-01-01`;
    const to = `${lastYear + 1}-01-31`;
    const workbook = await get(headers, `/book-exports/auditor?from=${from}&to=${to}`)
      .buffer(true)
      .parse((res, done) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => done(null, Buffer.concat(chunks)));
      });
    expect(workbook.status).toBe(200);
    expect(workbook.headers["content-type"]).toContain("spreadsheetml");
    expect((workbook.body as Buffer).subarray(0, 2).toString()).toBe("PK");
    const tally = await get(
      headers,
      `/book-exports/accounting?from=${from}&to=${to}&format=tally_xml`,
    );
    expect(tally.status).toBe(200);
    const xml = tally.text;
    expect(xml).toContain("<ENVELOPE>");
    expect(xml.match(/<VOUCHER /g)).toHaveLength(3);
    expect(xml).toContain("<AMOUNT>-300.00</AMOUNT>");
    expect((await get(clerk.headers, `/book-exports/auditor?from=${from}&to=${to}`)).status).toBe(
      403,
    );
  });
});

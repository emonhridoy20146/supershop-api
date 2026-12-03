import { businessDateOf } from "@supershop/shared";
import { eq, sql } from "drizzle-orm";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { db } from "../../db/client";
import { suppliers } from "../../db/schema";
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
  const branchId = newId();
  await post(owner.headers, "/branches", {
    id: branchId,
    code: uniqueBranchCode(),
    name: "Lease branch",
  }).expect(201);
  const headers = { ...owner.headers, "x-branch-id": branchId };
  const bankId = newId();
  await post(headers, "/cash-accounts", {
    id: bankId,
    type: "bank",
    name: "Rent account",
    branchId,
    bankName: "Sonali Bank",
    accountNo: "0123456780",
    openingBalancePaisa: 50_000_000,
  }).expect(201);
  const landlord = await buildSupplier(db);
  await db
    .update(suppliers)
    .set({ bin: "0009876543210", tin: "123456789012" })
    .where(eq(suppliers.id, landlord.id));
  return { headers, branchId, bankId, landlordId: landlord.id };
}

/** The fiscal year (by start year) and quarter a date falls in. */
function fiscalQuarterOf(date: string): { fy: number; quarter: number } {
  const year = Number(date.slice(0, 4));
  const month = Number(date.slice(5, 7));
  return {
    fy: month >= 7 ? year : year - 1,
    quarter: Math.floor(((month - 7 + 12) % 12) / 3) + 1,
  };
}

describe("leases (FIN-13) and rent withholding (FIN-19)", () => {
  it("recognises a lease, books its months in order, and pays rent net of VDS and TDS", async () => {
    const { headers, branchId, bankId, landlordId } = await world();

    // ৳10,000 a month for 12 months at 12 % a year: present value ৳1,12,550.77.
    const leaseId = newId();
    const code = `L-${newId().slice(-6)}`;
    const body = {
      id: leaseId,
      code,
      description: "Shop floor, Ward 4 market",
      branchId,
      landlordId,
      startOn: "2026-07-01",
      termMonths: 12,
      monthlyRentPaisa: 1_000_000,
      discountRateBp: 1200,
    };
    const created = await post(headers, "/leases", body);
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body.data).toMatchObject({
      presentValuePaisa: 11_255_077,
      endOn: "2027-06-30",
      monthsBooked: 0,
      status: "active",
    });
    expect(created.body.data.schedule).toHaveLength(12);
    expect(created.body.data.schedule[0]).toMatchObject({
      month: "2026-07",
      interestPaisa: 112_551,
      principalPaisa: 887_449,
      depreciationPaisa: 937_923,
      booked: false,
    });
    expect(await journal("lease", leaseId)).toEqual({
      lease_liabilities: -11_255_077,
      rou_assets: 11_255_077,
    });
    await post(headers, "/leases", body).expect(200);
    const sameCode = await post(headers, "/leases", { ...body, id: newId() });
    expect(sameCode.body.error.details[0].path).toBe("code");

    // Months are booked in order and once.
    // An earlier month still open: the lease is skipped and reported, not the whole run refused.
    const skipped = await post(headers, "/leases/run", { month: "2026-08" });
    expect(skipped.status, JSON.stringify(skipped.body)).toBe(200);
    expect(skipped.body.data.booked).not.toContain(leaseId);
    expect(skipped.body.data.skipped).toContainEqual({
      leaseId,
      code,
      firstUnbookedMonth: "2026-07",
    });
    const july = await post(headers, "/leases/run", { month: "2026-07" });
    expect(july.status, JSON.stringify(july.body)).toBe(200);
    expect(july.body.data.booked).toContain(leaseId);
    const again = await post(headers, "/leases/run", { month: "2026-07" });
    expect(again.body.error.details.rule).toBe("LEASE_MONTH");
    const lease = (await get(headers, `/leases/${leaseId}`)).body.data;
    expect(lease).toMatchObject({
      monthsBooked: 1,
      liabilityPaisa: 11_255_077 + 112_551 - 1_000_000,
      rightOfUseNetPaisa: 11_255_077 - 937_923,
    });
    const monthId = await db.execute<{ id: string }>(
      sql`select id from lease_months where lease_id = ${leaseId} and month_no = 1`,
    );
    expect(await journal("lease_month", monthId.rows[0]?.id ?? "")).toEqual({
      accounts_payable: -1_000_000,
      lease_interest: 112_551,
      lease_liabilities: 1_000_000 - 112_551,
      rou_accumulated_depreciation: -937_923,
      rou_depreciation: 937_923,
    });
    // The month's rent is billed to the landlord.
    expect(await supplierBalance(landlordId)).toBe(1_000_000);
    const listed = await get(headers, `/leases?branchId=${branchId}`);
    expect(listed.body.data.map((row: { id: string }) => row.id)).toEqual([leaseId]);

    // Tax: book expense (depreciation + interest) against the rent of the same months.
    const tax = await get(headers, "/leases/tax?fiscalYearStart=2026");
    expect(
      tax.body.data.find((row: { lease: { id: string } }) => row.lease.id === leaseId),
    ).toEqual(
      expect.objectContaining({
        depreciationPaisa: 937_923,
        interestPaisa: 112_551,
        bookExpensePaisa: 1_050_474,
        rentPaisa: 1_000_000,
        differencePaisa: -50_474,
      }),
    );

    // FIN-19: rent paid with VDS at 15 % and TDS at 5 % (10 % without a valid PSR).
    await request(app)
      .put("/api/v1/settings/purchasing.withholdingEnabled")
      .set(headers)
      .send({ value: true })
      .expect(200);
    const vdsId = newId();
    await post(headers, "/withholding-rules", {
      id: vdsId,
      type: "vds",
      name: "House rent VDS",
      rateBp: 1500,
      appliesTo: { scope: "suppliers", supplierIds: [landlordId], service: "House rent" },
      validFrom: "2026-07-01",
    }).expect(201);
    const tdsId = newId();
    await post(headers, "/withholding-rules", {
      id: tdsId,
      type: "tds",
      name: "House rent TDS",
      rateBp: 500,
      higherRateBp: 1000,
      appliesTo: { scope: "suppliers", supplierIds: [landlordId], service: "House rent" },
      validFrom: "2026-07-01",
    }).expect(201);
    const pay = (amountPaisa: number) =>
      post(headers, "/supplier-payments", {
        id: newId(),
        supplierId: landlordId,
        method: "bank",
        cashAccountId: bankId,
        amountPaisa,
        reference: `RENT-${newId().slice(-6)}`,
        withholdingRuleIds: [vdsId, tdsId],
      });
    const noPsr = await pay(500_000);
    expect(noPsr.status, JSON.stringify(noPsr.body)).toBe(201);
    expect(noPsr.body.data).toMatchObject({ withheldPaisa: 75_000 + 50_000, paidPaisa: 375_000 });
    const today = businessDateOf(new Date());
    const psr = await request(app)
      .patch(`/api/v1/suppliers/${landlordId}`)
      .set(headers)
      .send({ psrValidUntil: "2099-06-30" });
    expect(psr.status, JSON.stringify(psr.body)).toBe(200);
    expect(psr.body.data.psrValidUntil).toBe("2099-06-30");
    const withPsr = await pay(500_000);
    expect(withPsr.body.data).toMatchObject({ withheldPaisa: 75_000 + 25_000, paidPaisa: 400_000 });
    expect(await supplierBalance(landlordId)).toBe(0);

    // FIN-18: the quarterly TDS return lists both, with the supplier's TIN.
    const { fy, quarter } = fiscalQuarterOf(today);
    const tdsReturn = await get(
      headers,
      `/withholdings/quarterly-return?type=tds&fiscalYearStart=${fy}&quarter=${quarter}`,
    );
    expect(tdsReturn.status, JSON.stringify(tdsReturn.body)).toBe(200);
    const ours = tdsReturn.body.data.rows.filter(
      (row: { supplier: { id: string } }) => row.supplier.id === landlordId,
    );
    expect(ours.map((row: { rateBp: number }) => row.rateBp).sort()).toEqual([1000, 500]);
    expect(ours[0]).toMatchObject({ supplier: { tin: "123456789012" }, depositedOn: null });
    expect(tdsReturn.body.data.totals.amountPaisa).toBeGreaterThanOrEqual(75_000);
    const sheet = await get(
      headers,
      `/withholdings/quarterly-return?type=vds&fiscalYearStart=${fy}&quarter=${quarter}&format=xlsx`,
    );
    expect(sheet.status).toBe(200);
    expect(sheet.headers["content-type"]).toContain("spreadsheetml");
  });
});

describe("advance tax (FIN-20)", () => {
  it("records advance tax owed to the supplier and adjusts it up to the balance", async () => {
    const { headers, branchId, landlordId } = await world();
    const before = (await get(headers, "/advance-tax/summary")).body.data;

    const entryId = newId();
    const recorded = await post(headers, "/advance-tax", {
      id: entryId,
      supplierId: landlordId,
      branchId,
      amountPaisa: 50_000,
      reference: "INV-AT-0091",
    });
    expect(recorded.status, JSON.stringify(recorded.body)).toBe(201);
    expect(recorded.body.data).toMatchObject({ kind: "collected", amountPaisa: 50_000 });
    expect(await journal("advance_tax", entryId)).toEqual({
      accounts_payable: -50_000,
      advance_tax: 50_000,
    });
    expect(await supplierBalance(landlordId)).toBe(50_000);
    await post(headers, "/advance-tax", {
      id: entryId,
      supplierId: landlordId,
      branchId,
      amountPaisa: 50_000,
      reference: "INV-AT-0091",
    }).expect(200);
    expect(await supplierBalance(landlordId)).toBe(50_000);
    const badReceipt = await post(headers, "/advance-tax", {
      id: newId(),
      supplierId: landlordId,
      branchId,
      amountPaisa: 1_000,
      goodsReceiptId: newId(),
      reference: "X",
    });
    expect(badReceipt.body.error.details[0].path).toBe("goodsReceiptId");

    const after = (await get(headers, "/advance-tax/summary")).body.data;
    expect(after.balancePaisa - before.balancePaisa).toBe(50_000);

    // Adjusted against income tax, never beyond what is left.
    const tooMuch = await post(headers, "/advance-tax/adjustments", {
      id: newId(),
      amountPaisa: after.balancePaisa + 1,
      reference: "Return 2025-26",
    });
    expect(tooMuch.body.error.details.rule).toBe("ADVANCE_TAX_EXCEEDED");
    const adjustId = newId();
    const adjusted = await post(headers, "/advance-tax/adjustments", {
      id: adjustId,
      amountPaisa: 20_000,
      reference: "Return 2025-26",
    });
    expect(adjusted.status, JSON.stringify(adjusted.body)).toBe(201);
    expect(await journal("advance_tax", adjustId)).toEqual({
      advance_tax: -20_000,
      income_tax_payable: 20_000,
    });
    const final = (await get(headers, "/advance-tax/summary")).body.data;
    expect(final.balancePaisa).toBe(after.balancePaisa - 20_000);
    const collected = await get(headers, `/advance-tax?kind=collected&supplierId=${landlordId}`);
    expect(collected.body.data.map((row: { id: string }) => row.id)).toEqual([entryId]);

    // A branch user sees their branch's collections but neither adjusts nor sums.
    const clerk = await staff(branchId, ["withholding.view", "withholding.manage"]);
    expect(
      (
        await post(clerk.headers, "/advance-tax/adjustments", {
          id: newId(),
          amountPaisa: 1,
          reference: "X",
        })
      ).status,
    ).toBe(403);
    expect((await get(clerk.headers, "/advance-tax/summary")).status).toBe(403);
    const seen = await get(clerk.headers, "/advance-tax");
    expect(seen.body.data.map((row: { id: string }) => row.id)).toEqual([entryId]);
  });
});

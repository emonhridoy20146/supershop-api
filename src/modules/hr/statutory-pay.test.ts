import {
  addBusinessDays,
  addMonths,
  businessDateOf,
  daysInclusive,
  lineAmount,
  maternityDailyRate,
  milliQty,
  paisa,
  periodBounds,
  proratePaisa,
} from "@supershop/shared";
import { sql } from "drizzle-orm";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { db } from "../../db/client";
import { newId } from "../../lib/ids";
import { uniqueBranchCode } from "../../test/builders";
import { app, scene, staff, type Headers } from "../purchasing/test-support";

const post = (headers: Headers, path: string, body: object = {}) =>
  request(app).post(`/api/v1${path}`).set(headers).send(body);
const put = (headers: Headers, path: string, body: object) =>
  request(app).put(`/api/v1${path}`).set(headers).send(body);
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
  const { owner, approver } = await scene();
  const branchId = newId();
  await post(owner.headers, "/branches", {
    id: branchId,
    code: uniqueBranchCode(),
    name: "Statutory pay branch",
  }).expect(201);
  const headers = { ...owner.headers, "x-branch-id": branchId };
  const bankId = newId();
  await post(headers, "/cash-accounts", {
    id: bankId,
    type: "bank",
    name: `Tax bank ${bankId.slice(-4)}`,
    branchId,
    bankName: "Sonali Bank",
    accountNo: `66${bankId.slice(-8).replace(/\D/g, "3")}`,
    openingBalancePaisa: 50_000_000,
  }).expect(201);
  const person = async (
    name: string,
    gender: "female" | "male",
    components: { component: string; amountPaisa: number }[],
  ) => {
    const login = await staff(branchId, ["hr.self"]);
    const id = newId();
    const joinedOn = "2024-01-01";
    await post(headers, "/employees", {
      id,
      name,
      gender,
      branchId,
      userId: login.user.id,
      joinedOn,
    }).expect(201);
    await post(headers, `/employees/${id}/salary-structures`, {
      id: newId(),
      effectiveFrom: joinedOn,
      components,
    }).expect(201);
    return { id };
  };
  return {
    owner: { headers },
    approver: { headers: { ...approver.headers, "x-branch-id": branchId } },
    branchId,
    bankId,
    person,
  };
}

interface Slip {
  employee: { id: string };
  lines: { code: string; amountPaisa: number }[];
}

describe("salary tax and maternity pay (HRM-15, HRM-17)", () => {
  it("withholds salary tax, pays maternity benefit in place of salary, and deposits the tax", async () => {
    const { owner, approver, branchId, bankId, person } = await world();
    const today = businessDateOf(new Date());
    const period = addMonths(today, -1).slice(0, 7);
    const { from, to, days } = periodBounds(period);
    const day = (n: number) => `${period}-${String(n).padStart(2, "0")}`;

    // ৳60,000 a month: ৳7,92,000 a year with two festival bonuses → ৳12,802.64 tax → ৳1,066.89 a month.
    const karim = await person("Karim", "male", [
      { component: "basic", amountPaisa: 3_600_000 },
      { component: "house_rent", amountPaisa: 1_800_000 },
      { component: "medical", amountPaisa: 600_000 },
    ]);
    const profile = await get(owner.headers, `/employees/${karim.id}/tax-profile`);
    expect(profile.status, JSON.stringify(profile.body)).toBe(200);
    expect(profile.body.data).toMatchObject({
      mode: "slab",
      estimate: { annualIncomePaisa: 79_200_000, annualTaxPaisa: 1_280_264, monthlyPaisa: 106_689 },
    });
    expect(
      (await put(owner.headers, `/employees/${karim.id}/tax-profile`, { mode: "fixed" })).status,
    ).toBe(400);

    // Nasrin: ৳30,000 a month, maternity leave from the 11th of the month.
    const nasrin = await person("Nasrin", "female", [
      { component: "basic", amountPaisa: 2_000_000 },
      { component: "house_rent", amountPaisa: 1_000_000 },
    ]);
    const male = await post(owner.headers, "/maternity-leaves", {
      id: newId(),
      employeeId: karim.id,
      noticeOn: day(1),
      expectedDeliveryOn: addBusinessDays(day(11), 30),
      startsOn: day(11),
      livingChildren: 0,
    });
    expect(male.body.error.details.rule).toBe("MATERNITY_LEAVE");
    const tooEarly = await post(owner.headers, "/maternity-leaves", {
      id: newId(),
      employeeId: nasrin.id,
      noticeOn: day(1),
      expectedDeliveryOn: addBusinessDays(day(11), 70),
      startsOn: day(11),
      livingChildren: 0,
    });
    expect(tooEarly.body.error.details[0].path).toBe("startsOn");
    const leaveId = newId();
    const leave = await post(owner.headers, "/maternity-leaves", {
      id: leaveId,
      employeeId: nasrin.id,
      noticeOn: day(1),
      expectedDeliveryOn: addBusinessDays(day(11), 30),
      startsOn: day(11),
      livingChildren: 1,
    });
    expect(leave.status, JSON.stringify(leave.body)).toBe(201);
    // No payslips yet: three months of salary over the calendar days of the three months before.
    const basisFrom = periodBounds(addMonths(from, -3).slice(0, 7)).from;
    const basisDays = daysInclusive(basisFrom, addBusinessDays(from, -1));
    const daily = maternityDailyRate(9_000_000, basisDays);
    expect(leave.body.data).toMatchObject({
      days: 120,
      endsOn: addBusinessDays(day(11), 119),
      benefitEligible: true,
      dailyRatePaisa: daily,
      benefitPaisa: lineAmount(daily, milliQty(120_000)),
      basis: { wagesPaisa: 9_000_000, daysWorked: basisDays },
    });
    const overlap = await post(owner.headers, "/maternity-leaves", {
      id: newId(),
      employeeId: nasrin.id,
      noticeOn: day(1),
      expectedDeliveryOn: addBusinessDays(day(20), 30),
      startsOn: day(20),
      livingChildren: 1,
    });
    expect(overlap.body.error.details.rule).toBe("MATERNITY_LEAVE");

    // The month's run.
    const runId = newId();
    const created = await post(owner.headers, "/payroll-runs", { id: runId, period, branchId });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const slips = (await get(owner.headers, `/payroll-runs/${runId}`)).body.data.payslips as Slip[];
    const line = (employeeId: string, code: string) =>
      slips.find((slip) => slip.employee.id === employeeId)?.lines.find((row) => row.code === code)
        ?.amountPaisa;
    expect(line(karim.id, "income_tax")).toBe(-106_689);
    expect(line(nasrin.id, "income_tax")).toBeUndefined();
    const leaveDays = daysInclusive(day(11), to);
    expect(line(nasrin.id, "maternity_leave")).toBe(
      -proratePaisa(paisa(3_000_000), leaveDays, days),
    );
    expect(line(nasrin.id, "maternity_benefit")).toBe(
      lineAmount(daily, milliQty(leaveDays * 1000)),
    );
    await post(approver.headers, `/payroll-runs/${runId}/approve`).expect(200);
    expect((await journal("payroll_run", runId)).salary_tax_payable).toBe(-106_689);

    // HRM-17: the month's withholding, deposited by challan.
    const fy =
      Number(period.slice(5, 7)) >= 7 ? Number(period.slice(0, 4)) : Number(period.slice(0, 4)) - 1;
    const months = await get(owner.headers, `/salary-tax?fiscalYearStart=${fy}`);
    expect(months.status, JSON.stringify(months.body)).toBe(200);
    const month = months.body.data.find((row: { period: string }) => row.period === period);
    expect(month.withheldPaisa).toBeGreaterThanOrEqual(106_689);
    expect(month).toMatchObject({ deposit: null, dueOn: `${today.slice(0, 7)}-15` });
    const depositId = newId();
    const deposited = await post(owner.headers, "/salary-tax/deposits", {
      id: depositId,
      period,
      cashAccountId: bankId,
      challanNo: "TR-6-2026-778",
      depositedOn: today,
    });
    expect(deposited.status, JSON.stringify(deposited.body)).toBe(200);
    const after = deposited.body.data.find((row: { period: string }) => row.period === period);
    expect(after.deposit).toMatchObject({
      challanNo: "TR-6-2026-778",
      amountPaisa: month.withheldPaisa,
    });
    expect((await journal("salary_tax_deposit", depositId)).salary_tax_payable).toBe(
      month.withheldPaisa,
    );
    const again = await post(owner.headers, "/salary-tax/deposits", {
      id: newId(),
      period,
      cashAccountId: bankId,
      challanNo: "TR-X",
      depositedOn: today,
    });
    expect(again.body.error.details.rule).toBe("SALARY_TAX_DEPOSIT");
    const certificate = await get(
      owner.headers,
      `/employees/${karim.id}/salary-tax-certificate?fiscalYearStart=${fy}`,
    );
    expect(certificate.body.data).toMatchObject({
      totalTaxPaisa: 106_689,
      months: [{ period, taxPaisa: 106_689, challanNo: "TR-6-2026-778" }],
    });
    const pdf = await get(
      owner.headers,
      `/employees/${karim.id}/salary-tax-certificate/pdf?fiscalYearStart=${fy}`,
    );
    expect(pdf.headers["content-type"]).toContain("application/pdf");

    // Two living children: leave without benefit.
    const third = await person("Shirin", "female", [
      { component: "basic", amountPaisa: 2_000_000 },
    ]);
    const unpaid = await post(owner.headers, "/maternity-leaves", {
      id: newId(),
      employeeId: third.id,
      noticeOn: today,
      expectedDeliveryOn: addBusinessDays(today, 40),
      startsOn: addBusinessDays(today, 10),
      livingChildren: 2,
    });
    expect(unpaid.body.data).toMatchObject({
      benefitEligible: false,
      ineligibleReason: "living_children",
      benefitPaisa: 0,
      status: "planned",
    });
    const cancelled = await post(owner.headers, `/maternity-leaves/${unpaid.body.data.id}/cancel`, {
      reason: "Recorded in error",
    });
    expect(cancelled.body.data.status).toBe("cancelled");
    // None mode: no tax.
    const none = await put(owner.headers, `/employees/${karim.id}/tax-profile`, { mode: "none" });
    expect(none.body.data).toMatchObject({ mode: "none", estimate: null });
  });
});

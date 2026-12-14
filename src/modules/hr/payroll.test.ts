import {
  addBusinessDays,
  addMonths,
  businessDateOf,
  completedServiceYears,
  overtimePay,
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
import { setOwnerMayApproveOwn } from "../../test/owner-self-approval";

const post = (headers: Headers, path: string, body: object = {}) =>
  request(app).post(`/api/v1${path}`).set(headers).send(body);
const put = (headers: Headers, path: string, body: object) =>
  request(app).put(`/api/v1${path}`).set(headers).send(body);
const get = (headers: Headers, path: string) => request(app).get(`/api/v1${path}`).set(headers);

/** Journal of a source by system key, debit − credit. */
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

interface Line {
  code: string;
  label: string;
  amountPaisa: number;
}
interface Slip {
  id: string;
  employee: { id: string };
  lines: Line[];
  grossPaisa: number;
  deductionsPaisa: number;
  netPaisa: number;
  overtimeMinutes: number;
  absentDays: number;
  paymentMethod: string;
}

/** A branch with its till and safe, a funded bank account, and cash in the safe. */
async function world() {
  const { owner, approver } = await scene();
  const branchId = newId();
  await post(owner.headers, "/branches", {
    id: branchId,
    code: uniqueBranchCode(),
    name: "Payroll branch",
  }).expect(201);
  const headers = { ...owner.headers, "x-branch-id": branchId };
  const bankId = newId();
  await post(headers, "/cash-accounts", {
    id: bankId,
    type: "bank",
    name: `Payroll bank ${bankId.slice(-4)}`,
    branchId,
    bankName: "Sonali Bank",
    accountNo: `55${bankId.slice(-8).replace(/\D/g, "7")}`,
    openingBalancePaisa: 50_000_000,
  }).expect(201);
  const accounts = await request(app).get("/api/v1/cash-accounts").query({ branchId }).set(headers);
  const safe = (accounts.body.data as { id: string; type: string }[]).find(
    (row) => row.type === "safe",
  );
  if (!safe) throw new Error("no safe");
  await post(headers, "/cash-transfers", {
    id: newId(),
    fromAccountId: bankId,
    toAccountId: safe.id,
    amountPaisa: 5_000_000,
  }).expect(201);
  const person = async (
    name: string,
    joinedOn: string,
    extra: object,
    components: { component: string; amountPaisa: number; label?: string }[] | null,
  ) => {
    const login = await staff(branchId, ["hr.self"]);
    const id = newId();
    await post(headers, "/employees", {
      id,
      name,
      branchId,
      userId: login.user.id,
      joinedOn,
      ...extra,
    }).expect(201);
    if (components) {
      await post(headers, `/employees/${id}/salary-structures`, {
        id: newId(),
        effectiveFrom: joinedOn,
        components,
      }).expect(201);
    }
    return { id, headers: login.headers };
  };
  return {
    owner: { headers },
    approver: { headers: { ...approver.headers, "x-branch-id": branchId } },
    branchId,
    bankId,
    safeId: safe.id,
    person,
  };
}

describe("payroll (HRM-06, HRM-07, HRM-08, HRM-16)", () => {
  it("prepares, adjusts, approves, posts and pays a month", async () => {
    const { owner, approver, branchId, bankId, safeId, person } = await world();
    const today = businessDateOf(new Date());
    const period = addMonths(today, -1).slice(0, 7);
    const { to, days } = periodBounds(period);
    const day = (n: number) => `${period}-${String(n).padStart(2, "0")}`;

    const rahima = await person(
      "Rahima",
      addMonths(day(1), -24),
      { paymentMethod: "bank", bankName: "Sonali Bank", bankAccountNo: "0123456789012" },
      [
        { component: "basic", amountPaisa: 1_500_000 },
        { component: "house_rent", amountPaisa: 750_000 },
        { component: "deduction", label: "Provident fund", amountPaisa: 25_000 },
      ],
    );
    const jamal = await person("Jamal", day(16), {}, [
      { component: "basic", amountPaisa: 900_000 },
    ]);
    await person("Sumi", day(1), {}, null);

    // Rahima: three rostered days — 3 h overtime on one, absent on one, unpaid leave on one.
    await put(owner.headers, "/rosters", {
      branchId,
      entries: [10, 11, 12].map((n) => ({
        kind: "shift",
        employeeId: rahima.id,
        workDate: day(n),
        shiftStart: "09:00",
        shiftEnd: "17:00",
      })),
    }).expect(200);
    const worked = await post(owner.headers, "/attendance/manual", {
      employeeId: rahima.id,
      workDate: day(10),
      clockIn: `${day(10)}T09:00:00+06:00`,
      clockOut: `${day(10)}T20:00:00+06:00`,
      note: "Stock count",
    });
    expect(worked.body.data).toMatchObject({ status: "present", overtimeMinutes: 180 });
    const unpaidType = newId();
    await post(owner.headers, "/leave-types", {
      id: unpaidType,
      code: "lwp",
      name: "Leave without pay",
      daysPerYear: 30,
      isPaid: false,
    }).expect(201);
    const leave = await post(rahima.headers, "/leave", {
      id: newId(),
      leaveTypeId: unpaidType,
      fromDate: day(12),
      toDate: day(12),
    });
    expect(leave.status, JSON.stringify(leave.body)).toBe(201);
    await post(owner.headers, `/leave/${leave.body.data.id}/decide`, {
      decision: "approve",
    }).expect(200);

    // An advance of ৳3,000, ৳2,000 a month.
    const advanceId = newId();
    const advance = await post(owner.headers, "/employee-advances", {
      id: advanceId,
      employeeId: rahima.id,
      givenOn: day(5),
      amountPaisa: 300_000,
      monthlyRecoveryPaisa: 200_000,
      cashAccountId: bankId,
    });
    expect(advance.status, JSON.stringify(advance.body)).toBe(201);
    expect(await journal("employee_advance", advanceId)).toMatchObject({ staff_advances: 300_000 });

    // The current month cannot be run yet.
    expect(
      (
        await post(owner.headers, "/payroll-runs", {
          id: newId(),
          period: today.slice(0, 7),
          branchId,
        })
      ).status,
    ).toBe(400);

    const runId = newId();
    const created = await post(owner.headers, "/payroll-runs", {
      id: runId,
      period,
      branchId,
      festivalBonus: true,
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const run = created.body.data;
    expect(run).toMatchObject({ status: "draft", employeeCount: 2, festivalBonus: true });
    expect(run.skipped).toEqual([expect.objectContaining({ reason: "no_salary_structure" })]);
    expect(run.payByOn > to).toBe(true);

    const slips = run.payslips as Slip[];
    const slipOf = (id: string) => {
      const slip = slips.find((row) => row.employee.id === id);
      if (!slip) throw new Error("no payslip");
      return slip;
    };
    const dayOff = proratePaisa(paisa(1_500_000), 2, days * 2);
    const overtime = overtimePay({
      basicPaisa: paisa(1_500_000),
      overtimeMinutes: 180,
      rateBp: 20_000,
      weeklyHours: 48,
    });
    const rahimaSlip = slipOf(rahima.id);
    expect(
      Object.fromEntries(rahimaSlip.lines.map((line) => [line.code, line.amountPaisa])),
    ).toEqual({
      basic: 1_500_000,
      house_rent: 750_000,
      overtime,
      festival_bonus: 1_500_000,
      absence: -dayOff,
      unpaid_leave: -dayOff,
      deduction: -25_000,
      advance: -200_000,
    });
    const rahimaGross = 1_500_000 + 750_000 + overtime + 1_500_000 - 2 * dayOff;
    expect(rahimaSlip).toMatchObject({
      grossPaisa: rahimaGross,
      deductionsPaisa: 225_000,
      netPaisa: rahimaGross - 225_000,
      overtimeMinutes: 180,
      absentDays: 1,
      paymentMethod: "bank",
    });
    // Jamal joined on the 16th: prorated, no bonus yet, paid in cash.
    const jamalSlip = slipOf(jamal.id);
    const jamalBasic = proratePaisa(paisa(900_000), days - 15, days);
    expect(jamalSlip).toMatchObject({
      grossPaisa: jamalBasic,
      netPaisa: jamalBasic,
      paymentMethod: "cash",
    });

    // One live run per person and month.
    const twice = await post(owner.headers, "/payroll-runs", { id: newId(), period, branchId });
    expect(twice.body.error.details.rule).toBe("PAYROLL_OVERLAP");

    // A one-off allowance; only adjustments can be removed.
    const adjusted = await post(
      owner.headers,
      `/payroll-runs/${runId}/payslips/${jamalSlip.id}/adjustments`,
      { kind: "earning", label: "Eid allowance", amountPaisa: 50_000 },
    );
    expect(adjusted.status, JSON.stringify(adjusted.body)).toBe(200);
    const jamalAfter = (adjusted.body.data.payslips as Slip[]).find(
      (row) => row.id === jamalSlip.id,
    );
    expect(jamalAfter?.netPaisa).toBe(jamalBasic + 50_000);
    const basicLine = jamalAfter?.lines.find((line) => line.code === "basic") as
      (Line & { id: string }) | undefined;
    expect(
      (
        await request(app)
          .delete(
            `/api/v1/payroll-runs/${runId}/payslips/${jamalSlip.id}/adjustments/${basicLine?.id}`,
          )
          .set(owner.headers)
      ).status,
    ).toBe(400);
    // Recalculating keeps the adjustment.
    const again = await post(owner.headers, `/payroll-runs/${runId}/recalculate`);
    expect(again.body.data.netPaisa).toBe(rahimaGross - 225_000 + jamalBasic + 50_000);

    // The preparer does not approve; someone else does, and it posts.
    // D-272: with the owner's exemption switched off, the owner is a maker like anyone else.
    await setOwnerMayApproveOwn(owner.headers, false);
    const self = await post(owner.headers, `/payroll-runs/${runId}/approve`);
    expect(self.body.error.details.rule).toBe("SELF_APPROVAL");
    const approved = await post(approver.headers, `/payroll-runs/${runId}/approve`);
    expect(approved.status, JSON.stringify(approved.body)).toBe(200);
    expect(approved.body.data.status).toBe("approved");
    const gross = rahimaGross + jamalBasic + 50_000;
    expect(await journal("payroll_run", runId)).toEqual({
      salaries: gross,
      staff_advances: -200_000,
      payroll_deductions: -25_000,
      salaries_payable: -(gross - 225_000),
    });
    const advances = await get(owner.headers, `/employee-advances?employeeId=${rahima.id}`);
    expect(advances.body.data[0]).toMatchObject({
      recoveredPaisa: 200_000,
      outstandingPaisa: 100_000,
    });
    expect(
      (await post(owner.headers, `/payroll-runs/${runId}/recalculate`)).body.error.details.rule,
    ).toBe("PAYROLL_STATE");

    // The bank file lists the bank payslips; the employee sees their approved payslip.
    const file = await get(approver.headers, `/payroll-runs/${runId}/payment-file?method=bank`);
    expect(file.status).toBe(200);
    expect(file.headers["content-type"]).toContain("text/csv");
    expect(file.text).toContain("0123456789012");
    const mine = await get(rahima.headers, "/payslips?mine=true");
    expect(mine.body.meta.total).toBe(1);
    expect(mine.body.data[0].netPaisa).toBe(rahimaGross - 225_000);
    // Recalculating made new payslips; the approved one is the employee's own.
    const ownSlipId = mine.body.data[0].id as string;
    expect((await get(rahima.headers, `/payslips/${ownSlipId}`)).status).toBe(200);
    expect((await get(jamal.headers, `/payslips/${ownSlipId}`)).status).toBe(404);
    const pdf = await get(rahima.headers, `/payslips/${ownSlipId}/pdf`);
    expect(pdf.status, JSON.stringify(pdf.body)).toBe(200);
    expect(pdf.headers["content-type"]).toBe("application/pdf");

    // Paying: the account must suit the method.
    const wrong = await post(approver.headers, `/payroll-runs/${runId}/payments`, {
      id: newId(),
      method: "bank",
      cashAccountId: safeId,
    });
    expect(wrong.body.error.details.rule).toBe("PAYMENT_ACCOUNT_INVALID");
    // HRM-18: no bank wages without the worker's written consent.
    const noConsent = await post(approver.headers, `/payroll-runs/${runId}/payments`, {
      id: newId(),
      method: "bank",
      cashAccountId: bankId,
    });
    expect(noConsent.body.error.details).toMatchObject({
      rule: "DIGITAL_WAGE_CONSENT",
      employeeIds: [rahima.id],
    });
    await post(owner.headers, `/employees/${rahima.id}/consents`, {
      id: newId(),
      kind: "digital_wage",
      grantedOn: "2026-01-01",
    }).expect(201);
    const bankBatch = newId();
    const paidBank = await post(approver.headers, `/payroll-runs/${runId}/payments`, {
      id: bankBatch,
      method: "bank",
      cashAccountId: bankId,
      reference: "BEFTN-1102",
    });
    expect(paidBank.status, JSON.stringify(paidBank.body)).toBe(200);
    expect(paidBank.body.data).toMatchObject({ status: "approved", paidCount: 1 });
    expect(paidBank.body.data.unpaidByMethod).toEqual({
      cash: jamalBasic + 50_000,
      bank: 0,
      mfs: 0,
    });
    expect(await journal("payroll_payment", bankBatch)).toMatchObject({
      salaries_payable: rahimaGross - 225_000,
    });
    // The same batch again changes nothing.
    await post(approver.headers, `/payroll-runs/${runId}/payments`, {
      id: bankBatch,
      method: "bank",
      cashAccountId: bankId,
    }).expect(200);
    const paidCash = await post(approver.headers, `/payroll-runs/${runId}/payments`, {
      id: newId(),
      method: "cash",
      cashAccountId: safeId,
    });
    expect(paidCash.body.data).toMatchObject({ status: "paid", paidCount: 2, overdue: false });
    const listed = await get(owner.headers, `/payroll-runs?period=${period}`);
    expect(listed.body.data[0]).toMatchObject({ id: runId, status: "paid" });

    // Payroll staff of another branch neither see the run nor may prepare one for every branch.
    const other = newId();
    await post(owner.headers, "/branches", {
      id: other,
      code: uniqueBranchCode(),
      name: "Other branch",
    }).expect(201);
    const clerk = await staff(other, ["payroll.view", "payroll.run"]);
    expect((await get(clerk.headers, `/payroll-runs/${runId}`)).status).toBe(404);
    expect((await get(clerk.headers, "/payroll-runs")).body.meta.total).toBe(0);
    expect(
      (await post(clerk.headers, "/payroll-runs", { id: newId(), period, branchId: null })).status,
    ).toBe(403);
  });

  it("leave skips rostered days off, and absence costs what the branch's method says (D-159)", async () => {
    const { owner, branchId, person } = await world();
    const period = addMonths(businessDateOf(new Date()), -1).slice(0, 7);
    const { days } = periodBounds(period);
    const day = (n: number) => `${period}-${String(n).padStart(2, "0")}`;
    const karim = await person("Karim", addMonths(day(1), -24), {}, [
      { component: "basic", amountPaisa: 1_200_000 },
      { component: "house_rent", amountPaisa: 600_000 },
    ]);
    // Shifts on the 10th, 12th and 15th; the 11th and 14th are days off.
    await put(owner.headers, "/rosters", {
      branchId,
      entries: [
        ...[10, 12, 15].map((n) => ({
          kind: "shift",
          employeeId: karim.id,
          workDate: day(n),
          shiftStart: "09:00",
          shiftEnd: "17:00",
        })),
        ...[11, 14].map((n) => ({ kind: "day_off", employeeId: karim.id, workDate: day(n) })),
      ],
    }).expect(200);
    const annual = newId();
    await post(owner.headers, "/leave-types", {
      id: annual,
      code: `AL${[...annual.replace(/-/g, "").slice(-6)].map((c) => String.fromCharCode(65 + (parseInt(c, 16) % 26))).join("")}`,
      name: `Annual leave ${annual.slice(-4)}`,
      daysPerYear: 14,
    }).expect(201);
    const leave = async (fromDate: string, toDate: string, days: number) => {
      const asked = await post(owner.headers, "/leave", {
        id: newId(),
        employeeId: karim.id,
        leaveTypeId: annual,
        fromDate,
        toDate,
      });
      expect(asked.status, JSON.stringify(asked.body)).toBe(201);
      expect(asked.body.data.days).toBe(days);
      await post(owner.headers, `/leave/${asked.body.data.id}/decide`, {
        decision: "approve",
      }).expect(200);
    };
    // On by default: the 11th (day off) is not charged; the 12th is.
    await leave(day(11), day(12), 1);
    const onlyOff = await post(owner.headers, "/leave", {
      id: newId(),
      employeeId: karim.id,
      leaveTypeId: annual,
      fromDate: day(14),
      toDate: day(14),
    });
    expect(onlyOff.body.error.details[0].path).toBe("fromDate");
    // Switched off for the branch, the day off counts.
    await put(owner.headers, "/settings/hr.leaveSkipsDayOff", {
      value: false,
      branchId,
    }).expect(200);
    await leave(day(14), day(15), 2);

    // The 10th is the only absence: one day of basic ÷ days in the month by default …
    const runId = newId();
    const created = await post(owner.headers, "/payroll-runs", { id: runId, period, branchId });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const absenceOf = (run: { payslips: Slip[] }) => {
      const slip = run.payslips.find((row) => row.employee.id === karim.id);
      expect(slip?.absentDays).toBe(1);
      return slip?.lines.find((line) => line.code === "absence")?.amountPaisa;
    };
    expect(absenceOf(created.body.data)).toBe(-proratePaisa(paisa(1_200_000), 2, days * 2));
    // … gross ÷ 30 or basic ÷ 30 when the branch says so.
    const withMethod = async (value: string) => {
      await put(owner.headers, "/settings/hr.absenceDeductionMethod", { value, branchId }).expect(
        200,
      );
      const again = await post(owner.headers, `/payroll-runs/${runId}/recalculate`);
      expect(again.status, JSON.stringify(again.body)).toBe(200);
      return absenceOf(again.body.data);
    };
    expect(await withMethod("gross_30")).toBe(-60_000);
    expect(await withMethod("basic_30")).toBe(-40_000);
  });

  it("settles an employee who leaves: dues, notice, advances, separation", async () => {
    const { owner, approver, branchId, bankId, person } = await world();
    const today = businessDateOf(new Date());
    const joinedOn = addMonths(today, -12 * 6 - 1);
    const karim = await person("Karim", joinedOn, {}, [
      { component: "basic", amountPaisa: 1_200_000 },
      { component: "house_rent", amountPaisa: 600_000 },
    ]);
    // Paid up to last month.
    const period = addMonths(today, -1).slice(0, 7);
    const runId = newId();
    await post(owner.headers, "/payroll-runs", { id: runId, period, branchId }).expect(201);
    await post(approver.headers, `/payroll-runs/${runId}/approve`).expect(200);
    await post(owner.headers, "/employee-advances", {
      id: newId(),
      employeeId: karim.id,
      amountPaisa: 100_000,
      monthlyRecoveryPaisa: 100_000,
      cashAccountId: bankId,
    }).expect(201);

    const id = newId();
    const prepared = await post(owner.headers, "/final-settlements", {
      id,
      employeeId: karim.id,
      separationType: "resignation",
      leftOn: today,
      noticeShortfallDays: 30,
    });
    expect(prepared.status, JSON.stringify(prepared.body)).toBe(201);
    const settlement = prepared.body.data;
    const years = completedServiceYears(joinedOn, today);
    const { days } = periodBounds(today.slice(0, 7));
    const worked = Number(today.slice(8, 10));
    const salary = proratePaisa(paisa(1_800_000), worked, days);
    expect(
      Object.fromEntries((settlement.lines as Line[]).map((line) => [line.code, line.amountPaisa])),
    ).toEqual({
      unpaid_salary: salary,
      service_benefit: proratePaisa(paisa(1_200_000), 14 * years, 30),
      notice_shortfall: -1_200_000,
      advance: -100_000,
    });
    expect(settlement).toMatchObject({ serviceYears: years, status: "draft" });
    expect(settlement.payByOn > addBusinessDays(today, 30)).toBe(true);
    expect(
      (
        await post(owner.headers, "/final-settlements", {
          id: newId(),
          employeeId: karim.id,
          separationType: "termination",
          leftOn: today,
        })
      ).body.error.details.rule,
    ).toBe("SETTLEMENT_BLOCKED");
    expect(
      (
        await post(owner.headers, "/final-settlements", {
          id: newId(),
          employeeId: karim.id,
          separationType: "resignation",
          leftOn: today,
          noticePayDays: 10,
        })
      ).status,
    ).toBe(400);

    // D-272: with the owner's exemption switched off, the owner is a maker like anyone else.
    await setOwnerMayApproveOwn(owner.headers, false);
    expect(
      (await post(owner.headers, `/final-settlements/${id}/approve`)).body.error.details.rule,
    ).toBe("SELF_APPROVAL");
    const approved = await post(approver.headers, `/final-settlements/${id}/approve`);
    expect(approved.status, JSON.stringify(approved.body)).toBe(200);
    expect(await journal("final_settlement", id)).toEqual({
      salaries: settlement.grossPaisa,
      staff_advances: -100_000,
      other_income: -1_200_000,
      salaries_payable: -settlement.netPaisa,
    });
    const employee = await get(owner.headers, `/employees/${karim.id}`);
    expect(employee.body.data).toMatchObject({
      status: "separated",
      leftOn: today,
      separationType: "resignation",
    });
    const paid = await post(approver.headers, `/final-settlements/${id}/pay`, {
      cashAccountId: bankId,
      reference: "CHQ-77",
    });
    expect(paid.status, JSON.stringify(paid.body)).toBe(200);
    expect(paid.body.data).toMatchObject({ status: "paid", paymentRef: "CHQ-77" });
    expect(await journal("final_settlement_payment", id)).toMatchObject({
      salaries_payable: settlement.netPaisa,
    });
    const list = await get(owner.headers, `/final-settlements?branchId=${branchId}&status=paid`);
    expect(list.body.meta.total).toBe(1);
    // Someone who has left is not in a later run.
    expect(
      (
        await post(owner.headers, "/employee-advances", {
          id: newId(),
          employeeId: karim.id,
          amountPaisa: 1_000,
          monthlyRecoveryPaisa: 1_000,
          cashAccountId: bankId,
        })
      ).status,
    ).toBe(400);
  });
});

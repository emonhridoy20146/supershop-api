import { addBusinessDays, businessDateOf } from "@supershop/shared";
import { sql } from "drizzle-orm";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { db } from "../../db/client";
import { newId } from "../../lib/ids";
import { systemContext } from "../../lib/request-context";
import { uniqueBranchCode } from "../../test/builders";
import { app, scene, staff, type Headers } from "../purchasing/test-support";
import { runRenewals } from "./compliance.service";

const post = (headers: Headers, path: string, body: object = {}) =>
  request(app).post(`/api/v1${path}`).set(headers).send(body);
const patch = (headers: Headers, path: string, body: object) =>
  request(app).patch(`/api/v1${path}`).set(headers).send(body);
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
    name: "Compliance branch",
  }).expect(201);
  const headers = { ...owner.headers, "x-branch-id": branchId };
  const bankId = newId();
  await post(headers, "/cash-accounts", {
    id: bankId,
    type: "bank",
    name: `Fines bank ${bankId.slice(-4)}`,
    branchId,
    bankName: "Sonali Bank",
    accountNo: `77${bankId.slice(-8).replace(/\D/g, "1")}`,
    openingBalancePaisa: 5_000_000,
  }).expect(201);
  return { owner: { headers }, branchId, bankId };
}

describe("compliance calendar module (CMP-01…05)", () => {
  it("keeps licences and scales, opens renewal tasks, and shows sites on expired permits", async () => {
    const { owner, branchId } = await world();
    const today = businessDateOf(new Date());
    const licence = (body: object) =>
      post(owner.headers, "/compliance/licences", {
        id: newId(),
        kind: "fire_licence",
        title: "Fire licence",
        number: `FL-${newId().slice(-5)}`,
        authority: "Fire Service and Civil Defence",
        branchId,
        ...body,
      });
    const fire = await licence({ issuedOn: "2025-12-01", expiresOn: addBusinessDays(today, 20) });
    expect(fire.status, JSON.stringify(fire.body)).toBe(201);
    expect(fire.body.data).toMatchObject({ state: "expiring", daysToExpiry: 20, openTaskId: null });
    const trade = await licence({
      kind: "trade_licence",
      title: "Trade licence",
      expiresOn: addBusinessDays(today, -3),
    });
    expect(trade.body.data.state).toBe("expired");
    const both = await post(owner.headers, "/compliance/licences", {
      id: newId(),
      kind: "dbid",
      title: "DBID",
      number: "X",
      branchId,
      legalEntityId: newId(),
    });
    expect(both.status).toBe(400);

    // Scales: unique serials, verification history.
    const serial = `SC-${newId().slice(-6)}`;
    const scaleId = newId();
    const scale = await post(owner.headers, "/compliance/scales", {
      id: scaleId,
      branchId,
      serialNo: serial,
      make: "Digi",
      capacityMilli: 30_000,
      verificationNo: "BSTI-WM-1",
      verifiedOn: addBusinessDays(today, -360),
      expiresOn: addBusinessDays(today, 5),
    });
    expect(scale.status, JSON.stringify(scale.body)).toBe(201);
    expect(scale.body.data).toMatchObject({
      state: "expiring",
      verifications: [{ verificationNo: "BSTI-WM-1" }],
    });
    const twin = await post(owner.headers, "/compliance/scales", {
      id: newId(),
      branchId,
      serialNo: serial.toLowerCase(),
      verificationNo: "X",
      verifiedOn: today,
      expiresOn: addBusinessDays(today, 365),
    });
    expect(twin.body.error.details[0].path).toBe("serialNo");

    // The daily job opens one task per licence/scale, once.
    await runRenewals(systemContext("test"));
    await runRenewals(systemContext("test"));
    const tasks = await get(owner.headers, `/compliance/tasks?branchId=${branchId}&status=open`);
    expect(tasks.body.meta.total).toBe(3);
    const tradeTask = tasks.body.data.find(
      (task: { subjectId: string }) => task.subjectId === trade.body.data.id,
    );
    expect(tradeTask).toMatchObject({ subjectType: "licence", overdue: true });

    const board = await get(owner.headers, "/compliance/dashboard");
    const site = board.body.data.expiredSites.find(
      (row: { branch: { id: string } }) => row.branch.id === branchId,
    );
    expect(site.licences).toEqual([
      expect.objectContaining({ id: trade.body.data.id, title: "Trade licence" }),
    ]);
    expect(board.body.data.counts.licencesExpired).toBeGreaterThanOrEqual(1);

    // Renewing replaces the old licence and closes its task; re-verifying closes the scale's.
    const renewed = await licence({
      kind: "trade_licence",
      title: "Trade licence",
      issuedOn: today,
      expiresOn: addBusinessDays(today, 365),
      renewsLicenceId: trade.body.data.id,
    });
    expect(renewed.status, JSON.stringify(renewed.body)).toBe(201);
    const old = await get(owner.headers, `/compliance/licences/${trade.body.data.id}`);
    expect(old.body.data).toMatchObject({ isActive: false, renewedById: renewed.body.data.id });
    const again = await licence({
      kind: "trade_licence",
      title: "Trade licence",
      renewsLicenceId: trade.body.data.id,
    });
    expect(again.body.error.details.rule).toBe("COMPLIANCE_STATE");
    const verified = await post(owner.headers, `/compliance/scales/${scaleId}/verify`, {
      verificationNo: "BSTI-WM-2",
      verifiedOn: today,
      expiresOn: addBusinessDays(today, 365),
    });
    expect(verified.body.data).toMatchObject({ state: "valid", openTaskId: null });
    expect(verified.body.data.verifications).toHaveLength(2);
    const open = await get(owner.headers, `/compliance/tasks?branchId=${branchId}&status=open`);
    expect(open.body.meta.total).toBe(1);
    const fireTask = open.body.data[0];
    const assigned = await patch(owner.headers, `/compliance/tasks/${fireTask.id}`, {
      note: "Application filed with the fire office",
      status: "done",
    });
    expect(assigned.body.data).toMatchObject({ status: "done" });
    const after = await get(owner.headers, "/compliance/dashboard");
    expect(
      after.body.data.expiredSites.find(
        (row: { branch: { id: string } }) => row.branch.id === branchId,
      ),
    ).toBeUndefined();

    // Staff of another branch see none of it.
    const away = await scene();
    const viewer = await staff(away.branch.id, ["compliance.view"]);
    expect((await get(viewer.headers, `/compliance/licences/${fire.body.data.id}`)).status).toBe(
      404,
    );
    expect((await get(viewer.headers, `/compliance/scales?branchId=${branchId}`)).status).toBe(403);
    expect(
      (await get(viewer.headers, "/compliance/calendar?from=2026-01-01&to=2026-02-01")).status,
    ).toBe(403);
  });

  it("records inspections, pays fines into the books, and keeps the filing calendar", async () => {
    const { owner, branchId, bankId } = await world();
    const today = businessDateOf(new Date());
    const id = newId();
    const visit = await post(owner.headers, "/compliance/inspections", {
      id,
      branchId,
      visitedOn: today,
      authority: "mobile_court",
      officerName: "Executive Magistrate",
      caseNo: "MC-2026-114",
      findings: "Expired juice on the shelf; price list not displayed",
      outcome: "fine",
      finePaisa: 1_000_000,
      correctiveActions: "Daily expiry check at opening",
      followUpOn: today,
    });
    expect(visit.status, JSON.stringify(visit.body)).toBe(201);
    expect(visit.body.data).toMatchObject({ finePaisa: 1_000_000, fine: null });
    const unpaid = await get(
      owner.headers,
      `/compliance/inspections?branchId=${branchId}&unpaid=true`,
    );
    expect(unpaid.body.meta.total).toBe(1);
    const paymentId = newId();
    const paid = await post(owner.headers, `/compliance/inspections/${id}/fine-payment`, {
      id: paymentId,
      cashAccountId: bankId,
      paidOn: today,
      reference: "Court receipt 4471",
    });
    expect(paid.status, JSON.stringify(paid.body)).toBe(200);
    expect(paid.body.data.fine).toMatchObject({ paidOn: today, reference: "Court receipt 4471" });
    const posted = await journal("inspection_fine", paymentId);
    expect(posted.fines_penalties).toBe(1_000_000);
    const twice = await post(owner.headers, `/compliance/inspections/${id}/fine-payment`, {
      id: newId(),
      cashAccountId: bankId,
      paidOn: today,
      reference: "again",
    });
    expect(twice.body.error.details.rule).toBe("COMPLIANCE_STATE");
    const closed = await post(owner.headers, `/compliance/inspections/${id}/follow-up/close`, {
      note: "Checked: shelves clear, price list up",
    });
    expect(closed.body.data.followUpClosedOn).toBe(today);

    // The calendar: VAT returns per entity, marked when filed; a second mark is refused.
    const month = today.slice(0, 7);
    const range = `from=${today.slice(0, 8)}01&to=${addBusinessDays(today, 70)}`;
    const calendar = await get(owner.headers, `/compliance/calendar?${range}`);
    expect(calendar.status, JSON.stringify(calendar.body)).toBe(200);
    const vat = calendar.body.data.find(
      (item: { kind: string; period: string }) =>
        item.kind === "vat_return" && item.period === month,
    );
    expect(vat).toMatchObject({ dueOn: expect.any(String), doneOn: null });
    expect(vat.status).not.toBe("done");
    const filed = await post(owner.headers, "/compliance/filings", {
      id: newId(),
      kind: "vat_return",
      period: month,
      legalEntityId: vat.legalEntity.id,
      filedOn: today,
      reference: "ACK-9.1-2211",
    });
    expect(filed.status, JSON.stringify(filed.body)).toBe(201);
    const marked = (await get(owner.headers, `/compliance/calendar?${range}`)).body.data.find(
      (item: { kind: string; period: string; legalEntity: { id: string } }) =>
        item.kind === "vat_return" &&
        item.period === month &&
        item.legalEntity.id === vat.legalEntity.id,
    );
    expect(marked).toMatchObject({ status: "done", reference: "ACK-9.1-2211" });
    const dup = await post(owner.headers, "/compliance/filings", {
      id: newId(),
      kind: "vat_return",
      period: month,
      legalEntityId: vat.legalEntity.id,
      filedOn: today,
      reference: "again",
    });
    expect(dup.body.error.details.rule).toBe("COMPLIANCE_STATE");
  });
});

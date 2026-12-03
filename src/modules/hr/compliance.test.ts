import { addBusinessDays, businessDateOf } from "@supershop/shared";
import { eq } from "drizzle-orm";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { db } from "../../db/client";
import { hrCaseEvents } from "../../db/schema";
import { newId } from "../../lib/ids";
import { resetRateLimits } from "../../middleware/rate-limit";
import { app, scene, staff, type Headers } from "../purchasing/test-support";

const post = (headers: Headers, path: string, body: object = {}) =>
  request(app).post(`/api/v1${path}`).set(headers).send(body);
const put = (headers: Headers, path: string, body: object) =>
  request(app).put(`/api/v1${path}`).set(headers).send(body);
const get = (headers: Headers, path: string) => request(app).get(`/api/v1${path}`).set(headers);

async function world() {
  resetRateLimits();
  const { owner, branch } = await scene();
  const person = async (name: string, gender: "female" | "male") => {
    const login = await staff(branch.id, ["hr.self"]);
    const id = newId();
    const created = await post(owner.headers, "/employees", {
      id,
      name,
      gender,
      branchId: branch.id,
      userId: login.user.id,
      joinedOn: "2026-01-01",
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    return { id, headers: login.headers };
  };
  return {
    owner,
    branch,
    nasrin: await person("Nasrin", "female"),
    karim: await person("Karim", "male"),
  };
}

describe("written consents (HRM-14, HRM-18)", () => {
  it("rosters a woman at night only with her consent for the day", async () => {
    const { owner, branch, nasrin, karim } = await world();
    const day = addBusinessDays(businessDateOf(new Date()), 10);
    const night = (employeeId: string, workDate: string) => ({
      kind: "shift",
      employeeId,
      workDate,
      shiftStart: "16:00",
      shiftEnd: "23:00",
    });
    // A man needs no consent; a woman does.
    await put(owner.headers, "/rosters", {
      branchId: branch.id,
      entries: [night(karim.id, day)],
    }).expect(200);
    const refused = await put(owner.headers, "/rosters", {
      branchId: branch.id,
      entries: [night(nasrin.id, day)],
    });
    expect(refused.body.error.details).toMatchObject({
      rule: "NIGHT_WORK_CONSENT",
      shifts: [{ employeeId: nasrin.id, workDate: day }],
    });
    // A day shift is fine without it.
    await put(owner.headers, "/rosters", {
      branchId: branch.id,
      entries: [{ ...night(nasrin.id, day), shiftStart: "09:00", shiftEnd: "17:00" }],
    }).expect(200);

    const consentId = newId();
    const granted = await post(owner.headers, `/employees/${nasrin.id}/consents`, {
      id: consentId,
      kind: "night_work",
      grantedOn: businessDateOf(new Date()),
    });
    expect(granted.status, JSON.stringify(granted.body)).toBe(201);
    const twice = await post(owner.headers, `/employees/${nasrin.id}/consents`, {
      id: newId(),
      kind: "night_work",
      grantedOn: businessDateOf(new Date()),
    });
    expect(twice.body.error.details[0].path).toBe("kind");
    await put(owner.headers, "/rosters", {
      branchId: branch.id,
      entries: [night(nasrin.id, day)],
    }).expect(200);

    // Withdrawn from a later day: nights after it are refused again.
    const later = addBusinessDays(day, 2);
    await post(owner.headers, `/employees/${nasrin.id}/consents/${consentId}/revoke`, {
      revokedOn: addBusinessDays(day, 1),
    }).expect(200);
    const afterWithdrawal = await put(owner.headers, "/rosters", {
      branchId: branch.id,
      entries: [night(nasrin.id, later)],
    });
    expect(afterWithdrawal.body.error.details.rule).toBe("NIGHT_WORK_CONSENT");
    const listed = await get(owner.headers, `/employees/${nasrin.id}/consents`);
    expect(listed.body.data).toEqual([
      expect.objectContaining({ kind: "night_work", revokedOn: addBusinessDays(day, 1) }),
    ]);
    // The employee's own login cannot record consents.
    expect(
      (
        await post(nasrin.headers, `/employees/${nasrin.id}/consents`, {
          id: newId(),
          kind: "digital_wage",
          grantedOn: businessDateOf(new Date()),
        })
      ).status,
    ).toBe(403);
  });
});

describe("harassment complaint committee and cases (HRM-19)", () => {
  it("keeps the committee to the guideline and logs a confidential case to its outcome", async () => {
    const { owner, nasrin, karim } = await world();
    const today = businessDateOf(new Date());
    const member = (body: object) =>
      post(owner.headers, "/hr-committee/members", { id: newId(), fromDate: today, ...body });
    // Earlier tests may have left members: end everyone first.
    const before = await get(owner.headers, "/hr-committee");
    for (const row of before.body.data.members as { id: string }[]) {
      await post(owner.headers, `/hr-committee/members/${row.id}/end`, { toDate: today });
    }
    const chair = await member({
      employeeId: nasrin.id,
      name: "Nasrin",
      gender: "female",
      role: "chair",
    });
    expect(chair.status, JSON.stringify(chair.body)).toBe(201);
    expect(chair.body.data.problems).toEqual(["fewer_than_five", "fewer_than_two_external"]);
    const second = await member({ name: "Another chair", gender: "female", role: "chair" });
    expect(second.body.error.details[0].path).toBe("role");
    await member({ employeeId: karim.id, name: "Karim", gender: "male", role: "member" });
    await member({ name: "Shirin Akter", gender: "female", role: "member" });
    await member({
      name: "Advocate Salma Khatun",
      gender: "female",
      role: "external_member",
      organisation: "Legal aid NGO",
    });
    const full = await member({
      name: "Dr. Rafiq",
      gender: "male",
      role: "external_member",
      organisation: "Upazila health complex",
    });
    expect(full.body.data.problems).toEqual([]);
    expect(full.body.data.members).toHaveLength(5);
    // Staff with self-service see who is on it.
    expect((await get(karim.headers, "/hr-committee")).body.data.members).toHaveLength(5);

    // The case register is for the committee only.
    expect((await get(karim.headers, "/hr-cases")).status).toBe(403);
    const caseId = newId();
    const opened = await post(owner.headers, "/hr-cases", {
      id: caseId,
      receivedOn: today,
      complainantEmployeeId: nasrin.id,
      respondentName: "A delivery contractor",
      summary: "Repeated remarks at the receiving dock",
    });
    expect(opened.status, JSON.stringify(opened.body)).toBe(201);
    expect(opened.body.data).toMatchObject({
      status: "received",
      complainant: { employeeId: nasrin.id, name: "Nasrin" },
      respondent: { employeeId: null, name: "A delivery contractor" },
      extended: false,
      overdue: false,
    });
    expect(opened.body.data.number).toMatch(/^HC-\d{6}$/);
    expect(opened.body.data.dueOn > today).toBe(true);
    const skip = await post(owner.headers, `/hr-cases/${caseId}/events`, {
      note: "Decided",
      status: "resolved",
      outcome: "Warning",
    });
    expect(skip.body.error.details.rule).toBe("HR_CASE_STATE");
    await post(owner.headers, `/hr-cases/${caseId}/events`, {
      note: "Committee met; statements taken",
      status: "investigating",
    }).expect(200);
    const extended = await post(owner.headers, `/hr-cases/${caseId}/events`, {
      note: "Witness away; inquiry extended",
      extend: true,
    });
    expect(extended.body.data.extended).toBe(true);
    expect(extended.body.data.dueOn > opened.body.data.dueOn).toBe(true);
    const closed = await post(owner.headers, `/hr-cases/${caseId}/events`, {
      note: "Findings shared with both parties",
      status: "resolved",
      outcome: "Contractor barred from the premises",
    });
    expect(closed.body.data).toMatchObject({
      status: "resolved",
      outcome: "Contractor barred from the premises",
      closedOn: today,
    });
    expect(closed.body.data.events).toHaveLength(4);
    const after = await post(owner.headers, `/hr-cases/${caseId}/events`, { note: "More" });
    expect(after.body.error.details.rule).toBe("HR_CASE_STATE");
    // The log cannot be edited.
    await expect(
      db.update(hrCaseEvents).set({ note: "changed" }).where(eq(hrCaseEvents.caseId, caseId)),
    ).rejects.toThrow();
  });
});

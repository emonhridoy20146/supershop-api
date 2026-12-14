import { addBusinessDays, businessDateOf } from "@supershop/shared";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { newId } from "../../lib/ids";
import { resetRateLimits } from "../../middleware/rate-limit";
import { app, scene, staff, type Headers } from "../purchasing/test-support";

const post = (headers: Headers, path: string, body: object = {}) =>
  request(app).post(`/api/v1${path}`).set(headers).send(body);
const put = (headers: Headers, path: string, body: object) =>
  request(app).put(`/api/v1${path}`).set(headers).send(body);
const get = (headers: Headers, path: string) => request(app).get(`/api/v1${path}`).set(headers);

/** The Saturday that starts a day's week. */
function weekStartOf(day: string): string {
  const weekday = new Date(`${day}T00:00:00Z`).getUTCDay();
  return addBusinessDays(day, -((weekday + 1) % 7));
}

/** `HH:MM` in Dhaka, `minutes` from now. */
function dhakaTime(minutes: number): string {
  const at = new Date(Date.now() + minutes * 60_000 + 6 * 3_600_000);
  return at.toISOString().slice(11, 16);
}

async function world() {
  resetRateLimits();
  const { owner, branch } = await scene();
  const person = async (name: string) => {
    const login = await staff(branch.id, ["hr.self"]);
    const id = newId();
    const created = await post(owner.headers, "/employees", {
      id,
      name,
      branchId: branch.id,
      userId: login.user.id,
      joinedOn: "2026-01-01",
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    return { id, code: created.body.data.code as string, headers: login.headers };
  };
  return {
    owner,
    branch,
    rahima: await person("Rahima"),
    jamal: await person("Jamal"),
    sumi: await person("Sumi"),
  };
}

describe("rosters and attendance (HRM-03, HRM-04, HRM-13, INT-07)", () => {
  it("plans weeks within the limits, clocks in and out, corrects and imports", async () => {
    const { owner, branch, rahima, jamal, sumi } = await world();
    const today = businessDateOf(new Date());
    const start = weekStartOf(addBusinessDays(today, 7));
    const days = Array.from({ length: 7 }, (_, index) => addBusinessDays(start, index));
    const shift = (
      employeeId: string,
      workDate: string,
      shiftStart = "09:00",
      shiftEnd = "17:00",
    ) => ({
      kind: "shift",
      employeeId,
      workDate,
      shiftStart,
      shiftEnd,
    });

    // Six 8-hour days and Friday off: fine.
    const planned = await put(owner.headers, "/rosters", {
      branchId: branch.id,
      entries: [
        ...days.slice(0, 6).map((day) => shift(rahima.id, day)),
        { kind: "day_off", employeeId: rahima.id, workDate: days[6] },
      ],
    });
    expect(planned.status, JSON.stringify(planned.body)).toBe(200);
    expect(planned.body.data).toHaveLength(7);
    // Seven days on, or a 12-hour day, is refused.
    const noRest = await put(owner.headers, "/rosters", {
      branchId: branch.id,
      entries: days.map((day) => shift(jamal.id, day)),
    });
    expect(noRest.body.error.details).toMatchObject({
      rule: "ROSTER_LIMIT",
      problems: ["no_day_off"],
    });
    const long = await put(owner.headers, "/rosters", {
      branchId: branch.id,
      entries: [shift(jamal.id, days[0] ?? "", "08:00", "20:00")],
    });
    expect(long.body.error.details.problems).toEqual(["day_over_10h"]);
    const night = await put(owner.headers, "/rosters", {
      branchId: branch.id,
      entries: [shift(jamal.id, days[0] ?? "", "22:00", "06:00")],
    });
    const nightShift = night.body.data.find(
      (row: { employee: { id: string } }) => row.employee.id === jamal.id,
    );
    expect(nightShift).toMatchObject({ endsNextDay: true, minutes: 480 });
    const seen = await get(
      owner.headers,
      `/rosters?branchId=${branch.id}&from=${days[0]}&to=${days[6]}&employeeId=${rahima.id}`,
    );
    expect(seen.body.data.filter((row: { isDayOff: boolean }) => row.isDayOff)).toHaveLength(1);

    // Jamal's shift began two hours ago (on yesterday's date just after midnight): clocking in
    // now is late.
    const shiftDay = businessDateOf(new Date(Date.now() - 120 * 60_000));
    await put(owner.headers, "/rosters", {
      branchId: branch.id,
      entries: [shift(jamal.id, shiftDay, dhakaTime(-120), dhakaTime(360))],
    }).expect(200);
    const clockedIn = await post(jamal.headers, "/attendance/clock", {
      action: "in",
      source: "pos",
    });
    expect(clockedIn.status, JSON.stringify(clockedIn.body)).toBe(200);
    expect(clockedIn.body.data).toMatchObject({ status: "late", source: "pos" });
    expect(clockedIn.body.data.lateMinutes).toBeGreaterThanOrEqual(115);
    const again = await post(jamal.headers, "/attendance/clock", { action: "in", source: "pos" });
    expect(again.body.error.details.rule).toBe("CLOCK_STATE");
    const out = await post(jamal.headers, "/attendance/clock", { action: "out", source: "pos" });
    expect(out.body.data.clockOut).not.toBeNull();
    // Self-service: one's own attendance, without attendance.view.
    const own = await get(jamal.headers, `/attendance/me?from=${shiftDay}&to=${today}`);
    expect(own.status, JSON.stringify(own.body)).toBe(200);
    expect(own.body.data).toEqual([
      expect.objectContaining({ id: clockedIn.body.data.id, status: "late" }),
    ]);
    expect((await get(jamal.headers, "/attendance")).status).toBe(403);

    // A phone clock-in without a set area waits for approval; with one, it must be inside.
    const phone = await post(rahima.headers, "/attendance/clock", {
      action: "in",
      source: "phone",
      lat: 23.8,
      lng: 90.4,
    });
    expect(phone.body.data.status).toBe("pending");
    expect((await post(rahima.headers, `/attendance/${phone.body.data.id}/approve`)).status).toBe(
      403,
    );
    const approved = await post(owner.headers, `/attendance/${phone.body.data.id}/approve`);
    expect(approved.body.data).toMatchObject({ status: "present" });
    await request(app)
      .put("/api/v1/settings/hr.clockInGeofence")
      .set(owner.headers)
      .send({ value: { lat: 23.8, lng: 90.4, radiusMeters: 150 }, branchId: branch.id })
      .expect(200);
    const far = await post(sumi.headers, "/attendance/clock", {
      action: "in",
      source: "phone",
      lat: 23.81,
      lng: 90.4,
    });
    expect(far.body.error.details).toMatchObject({
      rule: "OUTSIDE_GEOFENCE",
      distanceMeters: 1112,
    });
    const near = await post(sumi.headers, "/attendance/clock", {
      action: "in",
      source: "phone",
      lat: 23.8005,
      lng: 90.4,
    });
    expect(near.body.data.status).toBe("present");
    // Removing the area again stores a JSON null.
    const cleared = await request(app)
      .put("/api/v1/settings/hr.clockInGeofence")
      .set(owner.headers)
      .send({ value: null, branchId: branch.id });
    expect(cleared.status, JSON.stringify(cleared.body)).toBe(200);

    // Corrections: applied by a manager, waiting when asked for oneself.
    const yesterday = addBusinessDays(today, -1);
    const fixed = await post(owner.headers, "/attendance/manual", {
      employeeId: rahima.id,
      workDate: yesterday,
      clockIn: `${yesterday}T09:00:00+06:00`,
      clockOut: `${yesterday}T17:00:00+06:00`,
      note: "Forgot to clock in",
    });
    expect(fixed.body.data).toMatchObject({ status: "present", source: "manual" });
    expect(fixed.body.data.approvedBy).not.toBeNull();
    const asked = await post(sumi.headers, "/attendance/manual", {
      employeeId: sumi.id,
      workDate: yesterday,
      clockIn: `${yesterday}T10:00:00+06:00`,
      clockOut: null,
      note: "Phone was off",
    });
    expect(asked.body.data.status).toBe("pending");
    expect(
      (
        await post(sumi.headers, "/attendance/manual", {
          employeeId: rahima.id,
          workDate: yesterday,
          clockIn: null,
          clockOut: null,
          note: "Not mine",
        })
      ).status,
    ).toBe(403);

    // A device export: first and last punch of the day; unknown people are skipped.
    const twoDaysAgo = addBusinessDays(today, -2);
    const [y, m, d] = twoDaysAgo.split("-");
    const csv = [
      "AC-No.,Name,Time",
      `${jamal.code},Jamal,${d}/${m}/${y} 09:02`,
      `${jamal.code},Jamal,${d}/${m}/${y} 13:00`,
      `${jamal.code},Jamal,${d}/${m}/${y} 06:10 PM`,
      `E99999,Ghost,${d}/${m}/${y} 09:00`,
      `${jamal.code},Jamal,yesterday`,
    ].join("\n");
    const imported = await request(app)
      .post("/api/v1/attendance/import")
      .set(owner.headers)
      .field("branchId", branch.id)
      .attach("file", Buffer.from(csv), { filename: "zk.csv", contentType: "text/csv" });
    expect(imported.status, JSON.stringify(imported.body)).toBe(200);
    expect(imported.body.data).toMatchObject({ days: 2, created: 1, updated: 0 });
    expect(imported.body.data.skipped).toHaveLength(2);
    const day = await get(
      owner.headers,
      `/attendance?employeeId=${jamal.id}&from=${twoDaysAgo}&to=${twoDaysAgo}`,
    );
    expect(day.body.data[0]).toMatchObject({
      source: "device",
      clockIn: `${twoDaysAgo}T03:02:00.000Z`,
      clockOut: `${twoDaysAgo}T12:10:00.000Z`,
    });
  });
});

describe("leave and holidays (HRM-05)", () => {
  it("requests, checks balance and overlap, decides and cancels", async () => {
    const { owner, branch, rahima } = await world();
    // A year with 2026's calendar, far enough ahead that every leave is still in the future
    // (the approver may cancel only before leave starts).
    const year = 2037;
    const annual = newId();
    await post(owner.headers, "/leave-types", {
      id: annual,
      code: "al",
      name: "Annual leave",
      daysPerYear: 14,
    }).expect(201);
    await post(owner.headers, "/holidays", {
      id: newId(),
      date: "2037-12-16",
      name: "Victory Day",
    }).expect(201);
    expect((await get(rahima.headers, `/holidays?year=${year}`)).body.data).toHaveLength(1);

    const ask = (body: object) =>
      post(rahima.headers, "/leave", { id: newId(), leaveTypeId: annual, ...body });
    const first = await ask({
      fromDate: "2037-12-15",
      toDate: "2037-12-17",
      reason: "Family visit",
    });
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    expect(first.body.data).toMatchObject({ days: 2, status: "requested" });
    expect(
      (await ask({ fromDate: "2037-12-17", toDate: "2037-12-18" })).body.error.details.rule,
    ).toBe("LEAVE_OVERLAP");
    expect((await ask({ fromDate: "2037-12-20", toDate: "2038-01-02" })).status).toBe(400);
    const tooMuch = await ask({ fromDate: "2037-12-18", toDate: "2037-12-30" });
    expect(tooMuch.body.error.details).toMatchObject({
      rule: "LEAVE_BALANCE",
      availableDays: 12,
      requestedDays: 13,
    });
    const half = await ask({ fromDate: "2037-12-31", toDate: "2037-12-31", halfDay: true });
    expect(half.body.data.days).toBe(0.5);

    expect(
      (await post(rahima.headers, `/leave/${first.body.data.id}/decide`, { decision: "approve" }))
        .status,
    ).toBe(403);
    const decided = await post(owner.headers, `/leave/${first.body.data.id}/decide`, {
      decision: "approve",
    });
    expect(decided.body.data).toMatchObject({ status: "approved" });
    const balances = await get(rahima.headers, `/leave/balances?year=${year}`);
    expect(balances.body.data[0]).toMatchObject({
      entitledDays: 14,
      takenDays: 2,
      pendingDays: 0.5,
      availableDays: 11.5,
    });
    // The employee cannot cancel approved leave; the approver can, before it starts.
    expect((await post(rahima.headers, `/leave/${first.body.data.id}/cancel`)).status).toBe(400);
    const cancelled = await post(owner.headers, `/leave/${first.body.data.id}/cancel`);
    expect(cancelled.body.data.status).toBe("cancelled");
    const withdrawn = await post(rahima.headers, `/leave/${half.body.data.id}/cancel`);
    expect(withdrawn.body.data.status).toBe("cancelled");
    const mine = await get(rahima.headers, "/leave?mine=true");
    expect(mine.body.meta.total).toBe(2);
    const all = await get(owner.headers, `/leave?branchId=${branch.id}&status=cancelled`);
    expect(all.body.meta.total).toBe(2);
  });
});

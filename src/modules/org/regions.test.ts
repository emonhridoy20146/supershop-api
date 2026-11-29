import { and, asc, eq, isNotNull } from "drizzle-orm";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { createApp } from "../../app";
import { db } from "../../db/client";
import { auditLog, numberSeries } from "../../db/schema";
import { newId } from "../../lib/ids";
import {
  buildBranch,
  buildRole,
  buildSession,
  buildUser,
  uniqueBranchCode,
} from "../../test/builders";
import { cookieHeaders } from "../../test/http";

const app = createApp();

async function actor(options: Parameters<typeof buildUser>[1] = {}) {
  const built = await buildUser(db, options);
  const { token } = await buildSession(db, built.user.id);
  return { ...built, headers: cookieHeaders(token) };
}

let regionSequence = 0;
async function createRegion(
  headers: Record<string, string>,
  overrides: Record<string, unknown> = {},
) {
  regionSequence += 1;
  const res = await request(app)
    .post("/api/v1/regions")
    .set(headers)
    .send({
      id: newId(),
      code: `RG${regionSequence}`,
      name: `Region ${regionSequence}`,
      ...overrides,
    });
  return res;
}

const lateWeek = Array.from({ length: 7 }, (_, day) => ({
  day,
  closed: false,
  opens: "09:00",
  closes: "22:00",
}));

describe("regions (ORG-11)", () => {
  it("builds a tree of at most three levels, idempotently, with audited changes", async () => {
    const owner = await actor({ roles: ["owner"] });
    const division = await createRegion(owner.headers, { code: "dhk", name: "Dhaka Division" });
    expect(division.status).toBe(201);
    expect(division.body.data).toMatchObject({
      code: "DHK",
      depth: 1,
      parent: null,
      path: ["Dhaka Division"],
    });

    const again = await request(app)
      .post("/api/v1/regions")
      .set(owner.headers)
      .send({ id: division.body.data.id, code: "DHK", name: "Dhaka Division" });
    expect(again.status).toBe(200);

    const zone = await createRegion(owner.headers, {
      parentId: division.body.data.id,
      name: "Gazipur Zone",
    });
    const area = await createRegion(owner.headers, {
      parentId: zone.body.data.id,
      name: "Tongi Area",
    });
    expect(area.body.data).toMatchObject({
      depth: 3,
      path: ["Dhaka Division", "Gazipur Zone", "Tongi Area"],
      parent: { id: zone.body.data.id },
    });
    const tooDeep = await createRegion(owner.headers, { parentId: area.body.data.id });
    expect(tooDeep.body.error.details.rule).toBe("REGION_DEPTH");

    const duplicateName = await createRegion(owner.headers, { name: "dhaka division" });
    expect(duplicateName.body.error.details).toMatchObject({ reason: "DUPLICATE", field: "name" });
    const duplicateCode = await createRegion(owner.headers, { code: "DHK", name: "Elsewhere" });
    expect(duplicateCode.body.error.details).toMatchObject({ reason: "DUPLICATE", field: "code" });

    const cycle = await request(app)
      .patch(`/api/v1/regions/${division.body.data.id}`)
      .set(owner.headers)
      .send({ parentId: area.body.data.id });
    expect(cycle.body.error.details.rule).toBe("REGION_CYCLE");

    // Moving the zone (with its area) to the top keeps depths consistent.
    const moved = await request(app)
      .patch(`/api/v1/regions/${zone.body.data.id}`)
      .set(owner.headers)
      .send({ parentId: null });
    expect(moved.body.data).toMatchObject({ depth: 1, path: ["Gazipur Zone"] });
    const areaAfter = await request(app)
      .get(`/api/v1/regions/${area.body.data.id}`)
      .set(owner.headers);
    expect(areaAfter.body.data).toMatchObject({ depth: 2, path: ["Gazipur Zone", "Tongi Area"] });

    const roots = await request(app)
      .get("/api/v1/regions?parentId=root&pageSize=100")
      .set(owner.headers);
    const rootIds = roots.body.data.map((region: { id: string }) => region.id);
    expect(rootIds).toEqual(expect.arrayContaining([division.body.data.id, zone.body.data.id]));
    expect(rootIds).not.toContain(area.body.data.id);

    const actions = await db
      .select({ action: auditLog.action })
      .from(auditLog)
      .where(eq(auditLog.entityType, "region"))
      .orderBy(asc(auditLog.seq));
    expect(actions.map((row) => row.action)).toEqual([
      "region.created",
      "region.created",
      "region.created",
      "region.updated",
    ]);
  });

  it("groups branches: the branch filter includes sub-regions; a used region cannot close", async () => {
    const owner = await actor({ roles: ["owner"] });
    const north = await createRegion(owner.headers);
    const sub = await createRegion(owner.headers, { parentId: north.body.data.id });
    const branch = await request(app)
      .post("/api/v1/branches")
      .set(owner.headers)
      .send({
        id: newId(),
        code: uniqueBranchCode(),
        name: "Region branch",
        regionId: sub.body.data.id,
      });
    expect(branch.status).toBe(201);
    expect(branch.body.data.region).toMatchObject({ id: sub.body.data.id });

    const inNorth = await request(app)
      .get(`/api/v1/branches?regionId=${north.body.data.id}`)
      .set(owner.headers);
    expect(inNorth.body.data.map((row: { id: string }) => row.id)).toEqual([branch.body.data.id]);
    const counted = await request(app)
      .get(`/api/v1/regions/${north.body.data.id}`)
      .set(owner.headers);
    expect(counted.body.data).toMatchObject({ branchCount: 1, childCount: 1 });

    const inUse = await request(app)
      .post(`/api/v1/regions/${sub.body.data.id}/deactivate`)
      .set(owner.headers)
      .send({ reason: "Merged" });
    expect(inUse.body.error.details).toMatchObject({ rule: "REGION_IN_USE", activeBranches: 1 });

    await request(app)
      .patch(`/api/v1/branches/${branch.body.data.id}`)
      .set(owner.headers)
      .send({ regionId: null });
    const closed = await request(app)
      .post(`/api/v1/regions/${sub.body.data.id}/deactivate`)
      .set(owner.headers)
      .send({ reason: "Merged" });
    expect(closed.body.data.isActive).toBe(false);
    const assignInactive = await request(app)
      .patch(`/api/v1/branches/${branch.body.data.id}`)
      .set(owner.headers)
      .send({ regionId: sub.body.data.id });
    expect(assignInactive.body.error.details.rule).toBe("REGION_INACTIVE");
  });

  it("is company-wide master data: viewers read, only all-branch managers write", async () => {
    const owner = await actor({ roles: ["owner"] });
    const region = await createRegion(owner.headers);
    const viewerRole = await buildRole(db, { permissions: ["branch.view"] });
    const viewer = await actor({ roles: [viewerRole] });
    expect((await request(app).get("/api/v1/regions").set(viewer.headers)).status).toBe(200);
    expect((await createRegion(viewer.headers)).status).toBe(403);

    const scopedManagerRole = await buildRole(db, {
      permissions: ["branch.view", "branch.manage"],
    });
    const scoped = await actor({ roles: [scopedManagerRole] });
    const denied = await request(app)
      .patch(`/api/v1/regions/${region.body.data.id}`)
      .set(scoped.headers)
      .send({ name: "Renamed" });
    expect(denied.status).toBe(403);

    const cashier = await actor({ roles: ["cashier"] });
    expect((await request(app).get("/api/v1/regions").set(cashier.headers)).status).toBe(403);
  });
});

describe("branch profile, VAT fields and closing rule (ORG-10, 12, 15)", () => {
  it("stores the profile and VAT fields and reports a closing-hour breach", async () => {
    const owner = await actor({ roles: ["owner"] });
    const res = await request(app)
      .post("/api/v1/branches")
      .set(owner.headers)
      .send({
        id: newId(),
        code: uniqueBranchCode(),
        name: "Profile branch",
        openingHours: lateWeek,
        format: "supermarket",
        sizeClass: "medium",
        sellingAreaSqft: 4500,
        hasFreshSection: true,
        counterCount: 6,
        staffingTemplate: [
          { position: "Cashier", headcount: 6 },
          { position: "Floor staff", headcount: 4 },
        ],
        bin: "000123456-0102",
        vatRegistrationType: "central",
        vatRegisteredAddress: "House 1, Road 2, Gazipur",
        invoicePrefix: "gz",
      });
    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({
      format: "supermarket",
      sizeClass: "medium",
      sellingAreaSqft: 4500,
      hasFreshSection: true,
      counterCount: 6,
      bin: "0001234560102",
      vatRegistrationType: "central",
      invoicePrefix: "GZ",
      closingRule: { closesBy: "20:00", exempt: false, status: "breach" },
    });
    expect(res.body.data.staffingTemplate).toHaveLength(2);

    const exempt = await request(app)
      .patch(`/api/v1/branches/${res.body.data.id}`)
      .set(owner.headers)
      .send({ closingRuleExempt: true, closingRuleExemptionRef: "SRO 123/2026" });
    expect(exempt.body.data.closingRule).toMatchObject({
      exempt: true,
      exemptionRef: "SRO 123/2026",
      status: "exempt",
    });
    const expired = await request(app)
      .patch(`/api/v1/branches/${res.body.data.id}`)
      .set(owner.headers)
      .send({ closingRuleExemptUntil: "2020-01-01" });
    expect(expired.body.data.closingRule.status).toBe("breach");

    // Cross-field rules are checked against the stored values on update.
    const noRef = await request(app)
      .patch(`/api/v1/branches/${res.body.data.id}`)
      .set(owner.headers)
      .send({ closingRuleExemptionRef: null });
    expect(noRef.status).toBe(400);
    expect(noRef.body.error.details[0].path).toBe("closingRuleExemptionRef");
    const unitWithoutBin = await request(app)
      .patch(`/api/v1/branches/${res.body.data.id}`)
      .set(owner.headers)
      .send({ vatRegistrationType: "unit", bin: null });
    expect(unitWithoutBin.body.error.details[0].path).toBe("bin");

    const [audit] = await db
      .select()
      .from(auditLog)
      .where(and(eq(auditLog.action, "branch.updated"), eq(auditLog.entityId, res.body.data.id)));
    expect(audit?.after).toMatchObject({
      closingRuleExempt: true,
      closingRuleExemptionRef: "SRO 123/2026",
    });
  });

  it("gives counters the branch invoice prefix and re-prefixes them when it changes", async () => {
    const owner = await actor({ roles: ["owner"] });
    const branch = await request(app)
      .post("/api/v1/branches")
      .set(owner.headers)
      .send({ id: newId(), code: uniqueBranchCode(), name: "Prefix branch", invoicePrefix: "MS" });
    const terminalId = newId();
    await request(app)
      .post("/api/v1/terminals")
      .set(owner.headers)
      .send({
        id: terminalId,
        branchId: branch.body.data.id,
        code: "C1",
        name: "Counter 1",
        type: "web",
      });
    const series = () =>
      db
        .select()
        .from(numberSeries)
        .where(
          and(eq(numberSeries.branchId, branch.body.data.id), isNotNull(numberSeries.terminalId)),
        );
    expect((await series()).map((row) => row.prefix)).toEqual(["MS"]);

    await request(app)
      .patch(`/api/v1/branches/${branch.body.data.id}`)
      .set(owner.headers)
      .send({ invoicePrefix: "MSB" });
    expect((await series()).map((row) => row.prefix)).toEqual(["MSB"]);
    const poSeries = await db
      .select()
      .from(numberSeries)
      .where(
        and(
          eq(numberSeries.branchId, branch.body.data.id),
          eq(numberSeries.docType, "purchase_order"),
        ),
      );
    expect(poSeries[0]?.prefix).toBe("PO");
  });

  it("keeps branch-scoped managers away from other branches' profiles", async () => {
    const own = await buildBranch(db);
    const other = await buildBranch(db);
    const managerRole = await buildRole(db, { permissions: ["branch.view", "branch.manage"] });
    const manager = await actor({ roles: [managerRole], branchIds: [own.id] });
    const res = await request(app)
      .patch(`/api/v1/branches/${other.id}`)
      .set(manager.headers)
      .send({ counterCount: 3 });
    expect(res.status).toBe(404);
    const mine = await request(app)
      .patch(`/api/v1/branches/${own.id}`)
      .set(manager.headers)
      .send({ counterCount: 3 });
    expect(mine.body.data.counterCount).toBe(3);
  });
});

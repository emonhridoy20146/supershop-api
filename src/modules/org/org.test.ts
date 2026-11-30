import { businessDateOf, DOCUMENT_TYPES, fiscalYearOf } from "@supershop/shared";
import { and, eq } from "drizzle-orm";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { createApp } from "../../app";
import { db } from "../../db/client";
import { auditLog, numberSeries, sessions } from "../../db/schema";
import { newId } from "../../lib/ids";
import {
  buildBranch,
  buildBusiness,
  buildRole,
  buildSession,
  buildTerminal,
  buildUser,
  uniqueBranchCode,
} from "../../test/builders";
import { cookieHeaders } from "../../test/http";
import { issueNumber } from "./number-series.service";
import { getSetting } from "./settings.service";

const app = createApp();

async function actor(options: Parameters<typeof buildUser>[1] = {}) {
  const built = await buildUser(db, options);
  const { token } = await buildSession(db, built.user.id);
  return { ...built, headers: cookieHeaders(token) };
}

const week = Array.from({ length: 7 }, (_, day) => ({
  day,
  closed: day === 5,
  opens: day === 5 ? null : "09:00",
  closes: day === 5 ? null : "22:00",
}));

describe("business profile (ORG-01, ORG-05)", () => {
  it("reads and updates the profile and tax settings with an audited before/after", async () => {
    const business = await buildBusiness(db);
    const owner = await actor({ roles: ["owner"] });
    const read = await request(app).get("/api/v1/business").set(owner.headers);
    expect(read.body.data).toMatchObject({
      name: business.name,
      pricesIncludeVat: true,
      vatRegistered: false,
    });

    const res = await request(app).patch("/api/v1/business").set(owner.headers).send({
      legalName: "Test Shop Enterprise",
      bin: "000123456-0101",
      tin: "123456789012",
      phone: "02-9123456",
      vatRegistered: true,
      defaultVatRateBp: 1500,
      ifUnmodifiedSince: read.body.data.updatedAt,
    });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({
      bin: "0001234560101",
      phone: "029123456",
      vatRegistered: true,
    });
    const [entry] = await db.select().from(auditLog).where(eq(auditLog.action, "business.updated"));
    expect(entry?.before).toMatchObject({ vatRegistered: false, bin: null });
    expect(entry?.after).toMatchObject({ vatRegistered: true, bin: "0001234560101" });

    const stale = await request(app)
      .patch("/api/v1/business")
      .set(owner.headers)
      .send({ name: "Late edit", ifUnmodifiedSince: read.body.data.updatedAt });
    expect(stale.body.error.details.reason).toBe("STALE");
  });

  it("only links an uploaded logo and needs business.update", async () => {
    await buildBusiness(db);
    const owner = await actor({ roles: ["owner"] });
    const logo = await request(app)
      .patch("/api/v1/business")
      .set(owner.headers)
      .send({ logoFileId: newId() });
    expect(logo.status).toBe(400);
    expect(logo.body.error.details[0].path).toBe("logoFileId");
    const manager = await actor({ roles: ["manager"] });
    expect((await request(app).get("/api/v1/business").set(manager.headers)).status).toBe(200);
    expect(
      (await request(app).patch("/api/v1/business").set(manager.headers).send({ name: "X" }))
        .status,
    ).toBe(403);
  });
});

describe("branches (ORG-02)", () => {
  it("creates a branch with its number series, idempotently", async () => {
    const owner = await actor({ roles: ["owner"] });
    const body = {
      id: newId(),
      code: uniqueBranchCode().toLowerCase(),
      name: "Gazipur",
      openingHours: week,
    };
    const res = await request(app).post("/api/v1/branches").set(owner.headers).send(body);
    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({
      code: body.code.toUpperCase(),
      isActive: true,
      terminalCount: 0,
    });
    expect(res.body.data.openingHours).toHaveLength(7);
    const series = await db.select().from(numberSeries).where(eq(numberSeries.branchId, body.id));
    expect(series).toHaveLength(DOCUMENT_TYPES.length - 1);
    expect((await request(app).post("/api/v1/branches").set(owner.headers).send(body)).status).toBe(
      200,
    );

    const duplicate = await request(app)
      .post("/api/v1/branches")
      .set(owner.headers)
      .send({ ...body, id: newId() });
    expect(duplicate.body.error.details).toMatchObject({ reason: "DUPLICATE", field: "code" });
  });

  it("shows branch-scoped users only their own branches", async () => {
    const own = await buildBranch(db);
    const other = await buildBranch(db);
    const manager = await actor({ roles: ["manager"], branchIds: [own.id] });
    const list = await request(app).get("/api/v1/branches?status=all").set(manager.headers);
    expect(list.body.data.map((branch: { id: string }) => branch.id)).toEqual([own.id]);
    expect(
      (await request(app).get(`/api/v1/branches/${other.id}`).set(manager.headers)).status,
    ).toBe(404);
    expect((await request(app).post("/api/v1/branches").set(manager.headers).send({})).status).toBe(
      403,
    );
  });

  it("deactivates a branch so nobody can act in it, but never the last one", async () => {
    const owner = await actor({ roles: ["owner"] });
    const branch = await buildBranch(db);
    const res = await request(app)
      .post(`/api/v1/branches/${branch.id}/deactivate`)
      .set(owner.headers)
      .send({ reason: "Closed for renovation" });
    expect(res.body.data.isActive).toBe(false);
    const series = await request(app)
      .get(`/api/v1/number-series?branchId=${branch.id}`)
      .set(owner.headers);
    expect(series.status).toBe(200);

    await request(app).post(`/api/v1/branches/${branch.id}/activate`).set(owner.headers);
    const active = await request(app)
      .get("/api/v1/branches?status=active&pageSize=100")
      .set(owner.headers);
    for (const other of active.body.data as { id: string }[]) {
      if (other.id === branch.id) continue;
      await request(app)
        .post(`/api/v1/branches/${other.id}/deactivate`)
        .set(owner.headers)
        .send({ reason: "Test" });
    }
    const last = await request(app)
      .post(`/api/v1/branches/${branch.id}/deactivate`)
      .set(owner.headers)
      .send({ reason: "Test" });
    expect(last.body.error.details.rule).toBe("LAST_BRANCH");
  });
});

describe("terminals (ORG-03)", () => {
  it("creates a terminal with its own invoice series and refuses a duplicate code", async () => {
    const owner = await actor({ roles: ["owner"] });
    const branch = await buildBranch(db);
    const body = {
      id: newId(),
      branchId: branch.id,
      code: "c1",
      name: "Counter 1",
      type: "desktop",
    };
    const res = await request(app).post("/api/v1/terminals").set(owner.headers).send(body);
    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({
      code: "C1",
      type: "desktop",
      registered: false,
      branch: { id: branch.id },
    });
    const [invoices] = await db
      .select()
      .from(numberSeries)
      .where(and(eq(numberSeries.terminalId, body.id), eq(numberSeries.docType, "sale")));
    expect(invoices).toMatchObject({ prefix: "" });
    const duplicate = await request(app)
      .post("/api/v1/terminals")
      .set(owner.headers)
      .send({ ...body, id: newId() });
    expect(duplicate.body.error.details).toMatchObject({ reason: "DUPLICATE", field: "code" });
  });

  it("deactivation ends the sessions bound to the terminal", async () => {
    const owner = await actor({ roles: ["owner"] });
    const terminal = await buildTerminal(db);
    const cashier = await buildUser(db, { branchIds: [terminal.branchId] });
    const bound = await buildSession(db, cashier.user.id, {
      client: "desktop",
      terminalId: terminal.id,
    });
    const res = await request(app)
      .post(`/api/v1/terminals/${terminal.id}/deactivate`)
      .set(owner.headers)
      .send({ reason: "Replaced PC" });
    expect(res.body.data.isActive).toBe(false);
    const [session] = await db.select().from(sessions).where(eq(sessions.id, bound.session.id));
    expect(session?.revokedReason).toBe("revoked_by_admin");
  });

  it("is scoped to the viewer's branches", async () => {
    const own = await buildTerminal(db);
    const other = await buildTerminal(db);
    const viewerRole = await buildRole(db, { permissions: ["terminal.view"] });
    const viewer = await actor({ roles: [viewerRole], branchIds: [own.branchId] });
    const list = await request(app).get("/api/v1/terminals").set(viewer.headers);
    expect(list.body.data.map((terminal: { id: string }) => terminal.id)).toEqual([own.id]);
    expect(
      (await request(app).get(`/api/v1/terminals/${other.id}`).set(viewer.headers)).status,
    ).toBe(404);
  });
});

describe("settings", () => {
  it("falls back from branch to global to default, validates values and audits changes", async () => {
    const owner = await actor({ roles: ["owner"] });
    const branch = await buildBranch(db);
    const listed = await request(app)
      .get(`/api/v1/settings?branchId=${branch.id}`)
      .set(owner.headers);
    const returnWindow = listed.body.data.find(
      (s: { key: string }) => s.key === "sales.returnWindowDays",
    );
    expect(returnWindow).toMatchObject({ value: 7, source: "default", branchOverride: true });

    const global = await request(app)
      .put("/api/v1/settings/sales.returnWindowDays")
      .set(owner.headers)
      .send({ value: 10 });
    expect(global.body.data).toMatchObject({ value: 10, source: "global" });
    const override = await request(app)
      .put("/api/v1/settings/sales.returnWindowDays")
      .set(owner.headers)
      .send({ value: 3, branchId: branch.id });
    expect(override.body.data).toMatchObject({ value: 3, source: "branch", globalValue: 10 });
    expect(await getSetting("sales.returnWindowDays", branch.id)).toBe(3);
    expect(await getSetting("sales.returnWindowDays")).toBe(10);

    const removed = await request(app)
      .delete(`/api/v1/settings/sales.returnWindowDays?branchId=${branch.id}`)
      .set(owner.headers);
    expect(removed.body.data).toMatchObject({ value: 10, source: "global" });

    const invalid = await request(app)
      .put("/api/v1/settings/sales.cashRoundingStepPaisa")
      .set(owner.headers)
      .send({ value: 75 });
    expect(invalid.status).toBe(400);
    expect(invalid.body.error.details[0].path).toBe("value");
    const notBranch = await request(app)
      .put("/api/v1/settings/credit.offlineCapPaisa")
      .set(owner.headers)
      .send({ value: 100_000, branchId: branch.id });
    expect(notBranch.body.error.details.rule).toBe("SETTING_NOT_BRANCH_SCOPED");
    expect(
      (await request(app).put("/api/v1/settings/sales.nope").set(owner.headers).send({ value: 1 }))
        .status,
    ).toBe(404);

    const audits = await db.select().from(auditLog).where(eq(auditLog.entityType, "setting"));
    expect(audits.map((row) => row.action)).toEqual([
      "setting.changed",
      "setting.changed",
      "setting.override_removed",
    ]);
  });

  it("needs settings.update", async () => {
    const manager = await actor({ roles: ["manager"] });
    const res = await request(app)
      .put("/api/v1/settings/sales.returnWindowDays")
      .set(manager.headers)
      .send({ value: 1 });
    expect(res.status).toBe(403);
  });
});

describe("number series (ORG-08)", () => {
  it("issues gapless numbers under concurrency in the documented format", async () => {
    const branch = await buildBranch(db, { code: "QA" });
    const terminal = await buildTerminal(db, { branchId: branch.id, code: "C1" });
    const businessDate = businessDateOf(new Date());
    const numbers = await Promise.all(
      Array.from({ length: 20 }, () =>
        db.transaction((tx) =>
          issueNumber(tx, {
            branchId: branch.id,
            terminalId: terminal.id,
            docType: "sale",
            businessDate,
          }),
        ),
      ),
    );
    const expected = Array.from(
      { length: 20 },
      (_, index) =>
        `QA-C1-${fiscalYearOf(businessDate).code}-${String(index + 1).padStart(6, "0")}`,
    );
    expect([...numbers].sort()).toEqual(expected);

    const rolledBack = await db
      .transaction(async (tx) => {
        await issueNumber(tx, { branchId: branch.id, docType: "purchase_order", businessDate });
        throw new Error("abort");
      })
      .catch(() => "aborted");
    expect(rolledBack).toBe("aborted");
    const po = await db.transaction((tx) =>
      issueNumber(tx, { branchId: branch.id, docType: "purchase_order", businessDate }),
    );
    expect(po).toBe(`PO-QA-${fiscalYearOf(businessDate).code}-000001`);
  });

  it("restarts every series each fiscal year and keeps earlier years going (ORG-16)", async () => {
    const branch = await buildBranch(db, { code: "FY" });
    const terminal = await buildTerminal(db, { branchId: branch.id, code: "C1" });
    const issue = (businessDate: string, docType: "sale" | "goods_receipt" = "sale") =>
      db.transaction((tx) =>
        issueNumber(tx, { branchId: branch.id, terminalId: terminal.id, docType, businessDate }),
      );
    expect(await issue("2026-06-29")).toBe("FY-C1-2526-000001");
    expect(await issue("2026-06-30")).toBe("FY-C1-2526-000002");
    expect(await issue("2026-07-01")).toBe("FY-C1-2627-000001");
    expect(await issue("2027-01-15")).toBe("FY-C1-2627-000002");
    // A document dated in the earlier year (a late goods receipt) continues that year's count.
    expect(await issue("2026-06-30")).toBe("FY-C1-2526-000003");
    expect(await issue("2026-07-02", "goods_receipt")).toBe("GRN-FY-2627-000001");
    expect(await issue("2027-07-01")).toBe("FY-C1-2728-000001");
  });

  it("edits prefixes and only moves the next number forward", async () => {
    const owner = await actor({ roles: ["owner"] });
    const branch = await buildBranch(db);
    const created = await request(app)
      .post("/api/v1/branches")
      .set(owner.headers)
      .send({ id: newId(), code: uniqueBranchCode(), name: "Series test" });
    const list = await request(app)
      .get(`/api/v1/number-series?branchId=${created.body.data.id}`)
      .set(owner.headers);
    const po = list.body.data.find(
      (series: { docType: string }) => series.docType === "purchase_order",
    );
    expect(po.preview).toMatch(/^PO-/);

    const res = await request(app)
      .patch(`/api/v1/number-series/${po.id}`)
      .set(owner.headers)
      .send({ prefix: "pur", nextNumber: 500 });
    const fiscalYear = fiscalYearOf(businessDateOf(new Date()));
    expect(res.body.data).toMatchObject({
      prefix: "PUR",
      nextNumber: 500,
      fiscalYear: { code: fiscalYear.code, startsOn: fiscalYear.startsOn },
    });
    expect(res.body.data.preview).toMatch(new RegExp(`^PUR-.+-${fiscalYear.code}-000500$`));
    const back = await request(app)
      .patch(`/api/v1/number-series/${po.id}`)
      .set(owner.headers)
      .send({ nextNumber: 10 });
    expect(back.body.error.details.rule).toBe("NUMBER_SERIES_BACKWARDS");

    const manager = await actor({ roles: ["manager"], branchIds: [branch.id] });
    expect(
      (
        await request(app)
          .patch(`/api/v1/number-series/${po.id}`)
          .set(manager.headers)
          .send({ prefix: "X" })
      ).status,
    ).toBe(403);
  });
});

describe("company-wide changes by branch-scoped users (docs/06 §3, D-036)", () => {
  it("lets only users with every branch create branches or change the business profile", async () => {
    await buildBusiness(db);
    const branch = await buildBranch(db);
    const role = await buildRole(db, {
      permissions: ["branch.view", "branch.manage", "business.view", "business.update"],
    });
    const scoped = await actor({ roles: [role], branchIds: [branch.id] });

    const created = await request(app)
      .post("/api/v1/branches")
      .set(scoped.headers)
      .send({ id: newId(), code: uniqueBranchCode(), name: "Elsewhere", openingHours: week });
    expect(created.status).toBe(403);

    const profile = await request(app)
      .patch("/api/v1/business")
      .set(scoped.headers)
      .send({ defaultVatRateBp: 0 });
    expect(profile.status).toBe(403);
  });
});

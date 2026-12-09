import { LEGAL_HOLD_DOCUMENT_TYPES } from "@supershop/shared";
import { eq, inArray, sql } from "drizzle-orm";
import request from "supertest";
import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../../app";
import { db } from "../../db/client";
import { customers, legalHolds, sessions, smsMessages } from "../../db/schema";
import { newId } from "../../lib/ids";
import { resetRateLimits } from "../../middleware/rate-limit";
import {
  buildBranch,
  buildSession,
  buildSetting,
  buildUser,
  uniquePhone,
} from "../../test/builders";
import { actor } from "../inventory/doc-test-helpers";
import { archivePlan } from "../system/archive.service";
import { RETENTION_POLICIES, applyRetention } from "../system/retention.service";
import { HOLD_SCOPES, monthHeld, notHeld } from "./hold-scope";
import { findSubject } from "./legal-holds.repository";
import { assertNotHeld } from "./legal-holds.service";
import { sealCustomer } from "../customers/sealed";

const app = createApp();
const URL = "/api/v1/legal-holds";

beforeEach(() => resetRateLimits());

async function buildCustomer(): Promise<string> {
  const id = newId();
  await db.insert(customers).values(
    sealCustomer({
      id,
      code: `C${id.slice(-7).toUpperCase()}`,
      name: "Rahima Store",
      phone: uniquePhone(),
    }),
  );
  return id;
}

async function scene() {
  const branch = await buildBranch(db);
  const owner = await actor({ roles: ["owner"] }, branch.id);
  const otherOwner = await actor({ roles: ["owner"] }, branch.id);
  return { branch, owner, otherOwner };
}

const holdBody = (overrides: object = {}) => ({
  id: newId(),
  subjectType: "customer",
  periodFrom: "1996-01-01",
  periodTo: "1999-12-31",
  reference: "Court order 12/1999",
  reason: "Dispute over credit sales",
  ...overrides,
});

describe("legal holds (VAT-21, D-241)", () => {
  it("places a hold once, lists it, and needs a second person to release it", async () => {
    const { owner, otherOwner } = await scene();
    const customerId = await buildCustomer();
    const body = holdBody({ subjectId: customerId });

    const placed = await request(app).post(URL).set(owner.headers).send(body);
    expect(placed.status, JSON.stringify(placed.body)).toBe(201);
    expect(placed.body.data).toMatchObject({
      id: body.id,
      subjectType: "customer",
      subject: { id: customerId },
      status: "active",
      placedBy: { id: owner.id },
      releasedAt: null,
    });
    const again = await request(app).post(URL).set(owner.headers).send(body);
    expect(again.status).toBe(200);
    const clash = await request(app)
      .post(URL)
      .set(owner.headers)
      .send({ ...body, periodFrom: "1995-01-01" });
    expect(clash.status).toBe(409);

    const listed = await request(app)
      .get(`${URL}?subjectType=customer&subjectId=${customerId}`)
      .set(owner.headers);
    expect(listed.status).toBe(200);
    expect(listed.body.data.map((hold: { id: string }) => hold.id)).toEqual([body.id]);

    await expect(assertNotHeld("customer", customerId, "erase the customer")).rejects.toMatchObject(
      { code: "BUSINESS_RULE" },
    );

    const self = await request(app)
      .post(`${URL}/${body.id}/release`)
      .set(owner.headers)
      .send({ reason: "Case closed" });
    expect(self.status).toBe(422);
    expect(self.body.error.details).toMatchObject({ rule: "LEGAL_HOLD" });

    const released = await request(app)
      .post(`${URL}/${body.id}/release`)
      .set(otherOwner.headers)
      .send({ reason: "Case closed" });
    expect(released.status, JSON.stringify(released.body)).toBe(200);
    expect(released.body.data).toMatchObject({
      status: "released",
      releasedBy: { id: otherOwner.id },
      releaseReason: "Case closed",
    });
    const twice = await request(app)
      .post(`${URL}/${body.id}/release`)
      .set(otherOwner.headers)
      .send({ reason: "Again" });
    expect(twice.status).toBe(422);
    await expect(assertNotHeld("customer", customerId, "erase")).resolves.toBeUndefined();

    const active = await request(app).get(`${URL}?subjectId=${customerId}`).set(owner.headers);
    expect(active.body.data).toEqual([]);
    const all = await request(app)
      .get(`${URL}?subjectId=${customerId}&status=all`)
      .set(owner.headers);
    expect(all.body.data).toHaveLength(1);
  });

  it("lets the placer release when the two-person setting is off", async () => {
    const { owner } = await scene();
    const customerId = await buildCustomer();
    const body = holdBody({ subjectId: customerId });
    expect((await request(app).post(URL).set(owner.headers).send(body)).status).toBe(201);
    await buildSetting(db, "security.legalHoldTwoPersonRelease", false);
    try {
      const released = await request(app)
        .post(`${URL}/${body.id}/release`)
        .set(owner.headers)
        .send({ reason: "Withdrawn" });
      expect(released.status, JSON.stringify(released.body)).toBe(200);
    } finally {
      await buildSetting(db, "security.legalHoldTwoPersonRelease", true);
    }
  });

  it("checks the subject, the branch scope and the permission", async () => {
    const { branch, owner } = await scene();
    const elsewhere = await buildBranch(db);
    const officer = await actor({ roles: ["vat_officer"], branchIds: [branch.id] }, branch.id);
    const cashier = await actor({ roles: ["cashier"], branchIds: [branch.id] }, branch.id);

    const missing = await request(app)
      .post(URL)
      .set(owner.headers)
      .send(holdBody({ subjectId: newId() }));
    expect(missing.status).toBe(404);
    const invalid = await request(app)
      .post(URL)
      .set(owner.headers)
      .send(holdBody({ subjectType: "business", subjectId: newId() }));
    expect(invalid.status).toBe(400);
    const reversed = await request(app)
      .post(URL)
      .set(owner.headers)
      .send(holdBody({ subjectId: newId(), periodFrom: "1999-01-01", periodTo: "1998-01-01" }));
    expect(reversed.status).toBe(400);

    const branchHold = holdBody({ subjectType: "branch", subjectId: elsewhere.id });
    expect((await request(app).post(URL).set(owner.headers).send(branchHold)).status).toBe(201);

    const refused = await request(app).get(URL).set(cashier.headers);
    expect(refused.status).toBe(403);
    const placing = await request(app)
      .post(URL)
      .set(cashier.headers)
      .send(holdBody({ subjectType: "branch", subjectId: branch.id }));
    expect(placing.status).toBe(403);

    const hidden = await request(app).get(`${URL}/${branchHold.id}`).set(officer.headers);
    expect(hidden.status).toBe(404);
    const officerList = await request(app).get(`${URL}?status=all`).set(officer.headers);
    expect(officerList.status).toBe(200);
    expect(officerList.body.data.map((hold: { id: string }) => hold.id)).not.toContain(
      branchHold.id,
    );
    const shown = await request(app).get(`${URL}/${branchHold.id}`).set(owner.headers);
    expect(shown.body.data).toMatchObject({ branch: { id: elsewhere.id }, subjectType: "branch" });
  });

  it("refuses to delete a hold or change it after placing, except to release it", async () => {
    const { owner } = await scene();
    const body = holdBody({ subjectType: "branch", subjectId: (await buildBranch(db)).id });
    expect((await request(app).post(URL).set(owner.headers).send(body)).status).toBe(201);
    await expect(
      db.update(legalHolds).set({ reason: "Edited" }).where(eq(legalHolds.id, body.id)),
    ).rejects.toThrow();
    await expect(db.delete(legalHolds).where(eq(legalHolds.id, body.id))).rejects.toThrow();
  });

  it("reads every kind of document it can hold", async () => {
    const found = await Promise.all(
      LEGAL_HOLD_DOCUMENT_TYPES.map((type) => findSubject(db, "document", type, newId())),
    );
    expect(found.every((subject) => subject === null)).toBe(true);
  });
});

describe("legal holds stop retention and archiving (VAT-21, D-241)", () => {
  const runAt = new Date("2001-06-01T00:00:00Z");
  const ancient = new Date("1998-01-01T00:00:00Z");

  it("has a working scope for every table retention prunes", async () => {
    const pruned = RETENTION_POLICIES.filter((policy) => policy.batch)
      .flatMap((policy) => policy.tables)
      .filter((table) => !["notification_reads", "cart_items"].includes(table));
    expect(pruned.filter((table) => !(table in HOLD_SCOPES))).toEqual([]);
    await Promise.all(
      Object.keys(HOLD_SCOPES).map((table) =>
        db.execute(sql`select 1 from ${sql.identifier(table)} where ${notHeld(table)} limit 1`),
      ),
    );
    expect(() => notHeld("sales")).toThrow();
  });

  it("keeps a held customer's texts and a held user's sessions past their period", async () => {
    const { owner, otherOwner } = await scene();
    const customerId = await buildCustomer();
    const { user } = await buildUser(db);
    const old = { createdAt: ancient, lastSeenAt: ancient, expiresAt: ancient };
    const { session: heldSession } = await buildSession(db, user.id, old);

    const sms = { template: "otp", purpose: "otp", provider: "log" } as const;
    const heldSms = newId();
    const freeSms = newId();
    await db.insert(smsMessages).values([
      {
        ...sms,
        id: heldSms,
        customerId,
        toPhone: "8801711000003",
        body: "Kept",
        createdAt: ancient,
      },
      { ...sms, id: freeSms, toPhone: "8801711000004", body: "Blanked", createdAt: ancient },
    ]);
    const holds = [
      holdBody({ subjectId: customerId }),
      holdBody({ subjectType: "user", subjectId: user.id }),
    ];
    const placed = await Promise.all(
      holds.map((body) => request(app).post(URL).set(owner.headers).send(body)),
    );
    expect(placed.map((res) => res.status)).toEqual([201, 201]);

    await applyRetention(runAt);

    const texts = await db
      .select({ id: smsMessages.id, body: smsMessages.body })
      .from(smsMessages)
      .where(inArray(smsMessages.id, [heldSms, freeSms]));
    expect(texts.find((row) => row.id === heldSms)?.body).toBe("Kept");
    expect(texts.find((row) => row.id === freeSms)?.body).toBe("");
    const left = await db.select().from(sessions).where(eq(sessions.id, heldSession.id));
    expect(left).toHaveLength(1);

    await Promise.all(
      holds.map((body) =>
        request(app)
          .post(`${URL}/${body.id}/release`)
          .set(otherOwner.headers)
          .send({ reason: "Case closed" }),
      ),
    );
    await applyRetention(runAt);
    const after = await db.select().from(smsMessages).where(eq(smsMessages.id, heldSms));
    expect(after[0]?.body).toBe("");
  });

  it("keeps a held month on the main storage", () => {
    const row = (partition: string) => ({ table: "sales", partition, tablespace: "pg_default" });
    const plan = archivePlan([row("sales_p202410"), row("sales_p202411")], {
      tablespace: "archive_hdd",
      afterMonths: 24,
      now: new Date("2026-12-09T00:00:00Z"),
      held: [{ periodFrom: "2024-11-15", periodTo: "2024-11-20" }],
    });
    expect(plan.map((item) => item.partition)).toEqual(["sales_p202410"]);
    expect(monthHeld("2024-12", [{ periodFrom: "2024-11-15", periodTo: null }])).toBe(true);
    expect(monthHeld("2024-10", [{ periodFrom: "2024-11-15", periodTo: null }])).toBe(false);
  });
});

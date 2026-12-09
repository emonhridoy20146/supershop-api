import { and, eq, sql } from "drizzle-orm";
import request from "supertest";
import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../../app";
import { db } from "../../db/client";
import { breachIncidentEvents, notifications, processingActivities } from "../../db/schema";
import { newId } from "../../lib/ids";
import { resetRateLimits } from "../../middleware/rate-limit";
import { buildBranch } from "../../test/builders";
import { actor } from "../inventory/doc-test-helpers";
import { warnBreachDeadlines } from "./governance.service";

const app = createApp();
const ACTIVITIES = "/api/v1/privacy/activities";
const BREACHES = "/api/v1/privacy/breaches";

beforeEach(() => resetRateLimits());

async function scene() {
  const branch = await buildBranch(db);
  const owner = await actor({ roles: ["owner"] }, branch.id);
  const cashier = await actor({ roles: ["cashier"], branchIds: [branch.id] }, branch.id);
  return { branch, owner, cashier };
}

const activityBody = (ownerId: string) => ({
  id: newId(),
  name: "Loyalty programme",
  purpose: "Give points on purchases and send the balance",
  lawfulBasis: "consent",
  subjects: ["customer"],
  dataClasses: ["identity", "contact", "behavioural"],
  recipients: ["SMS gateway"],
  retention: "Six years after the last purchase",
  securityMeasures: "Role-based access, sealed phone numbers",
  ownerId,
});

describe("processing register (CUS-14, D-243)", () => {
  it("keeps every version, refuses a stale edit and retires an activity", async () => {
    const { owner } = await scene();
    const body = activityBody(owner.id);
    const created = await request(app).post(ACTIVITIES).set(owner.headers).send(body);
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body.data).toMatchObject({ version: 1, status: "current", keepUntil: null });
    expect((await request(app).post(ACTIVITIES).set(owner.headers).send(body)).status).toBe(200);

    const revision = { ...body, id: undefined, version: 1, changeNote: "Added WhatsApp" };
    const revised = await request(app)
      .post(`${ACTIVITIES}/${body.id}/revisions`)
      .set(owner.headers)
      .send({ ...revision, recipients: ["SMS gateway", "WhatsApp"] });
    expect(revised.status, JSON.stringify(revised.body)).toBe(200);
    expect(revised.body.data).toMatchObject({
      version: 2,
      recipients: ["SMS gateway", "WhatsApp"],
    });
    const stale = await request(app)
      .post(`${ACTIVITIES}/${body.id}/revisions`)
      .set(owner.headers)
      .send(revision);
    expect(stale.status).toBe(409);

    const retired = await request(app)
      .post(`${ACTIVITIES}/${body.id}/retire`)
      .set(owner.headers)
      .send({ version: 2, reason: "Programme ended" });
    expect(retired.status, JSON.stringify(retired.body)).toBe(200);
    expect(retired.body.data).toMatchObject({ version: 3, status: "retired" });
    expect(new Date(retired.body.data.keepUntil).getUTCFullYear()).toBe(
      new Date().getUTCFullYear() + 5,
    );

    const detail = await request(app).get(`${ACTIVITIES}/${body.id}`).set(owner.headers);
    expect(detail.body.data.versions.map((v: { version: number }) => v.version)).toEqual([3, 2, 1]);
    const current = await request(app).get(ACTIVITIES).set(owner.headers);
    expect(current.body.data.map((a: { activityId: string }) => a.activityId)).not.toContain(
      body.id,
    );
    const all = await request(app).get(`${ACTIVITIES}?status=all&pageSize=100`).set(owner.headers);
    expect(all.status).toBe(200);

    await expect(
      db
        .update(processingActivities)
        .set({ name: "Changed" })
        .where(eq(processingActivities.activityId, body.id)),
    ).rejects.toThrow();
  });

  it("is kept by privacy managers and read by viewers only", async () => {
    const { owner, cashier } = await scene();
    expect((await request(app).get(ACTIVITIES).set(cashier.headers)).status).toBe(403);
    const posted = await request(app)
      .post(ACTIVITIES)
      .set(cashier.headers)
      .send(activityBody(owner.id));
    expect(posted.status).toBe(403);
  });
});

describe("breach workflow (CUS-14, D-243)", () => {
  it("runs from report to close, with the notices the risk needs", async () => {
    const { branch, owner, cashier } = await scene();
    const id = newId();
    const reported = await request(app)
      .post(BREACHES)
      .set(cashier.headers)
      .send({
        id,
        title: "Delivery sheet lost",
        description: "A rider lost the day's delivery sheets with names and phones",
        detectedAt: new Date(Date.now() - 3_600_000).toISOString(),
        branchId: branch.id,
      });
    expect(reported.status, JSON.stringify(reported.body)).toBe(201);
    expect(reported.body.data).toMatchObject({ status: "open", risk: null, overdue: false });
    expect(reported.body.data.number.startsWith("BRC-")).toBe(true);
    const due = new Date(reported.body.data.authorityDueAt).getTime();
    expect(due - new Date(reported.body.data.detectedAt).getTime()).toBe(72 * 3_600_000);
    expect((await request(app).get(`${BREACHES}/${id}`).set(cashier.headers)).status).toBe(403);
    const told = await db
      .select()
      .from(notifications)
      .where(
        and(
          eq(notifications.type, "privacy.breach_reported"),
          sql`${notifications.data}->>'breachId' = ${id}`,
        ),
      );
    expect(told).toHaveLength(1);

    const url = `${BREACHES}/${id}`;
    const early = await request(app)
      .post(`${url}/contain`)
      .set(owner.headers)
      .send({ note: "Sheets recovered" });
    expect(early.status).toBe(422);
    const assessed = await request(app)
      .post(`${url}/assess`)
      .set(owner.headers)
      .send({
        risk: "high",
        dataClasses: ["identity", "contact", "location"],
        subjectsAffected: 42,
        note: "Names, phones and addresses",
      });
    expect(assessed.status, JSON.stringify(assessed.body)).toBe(200);
    expect(assessed.body.data).toMatchObject({
      status: "assessed",
      authorityNoticeRequired: true,
      subjectsNoticeRequired: true,
    });
    await request(app).post(`${url}/contain`).set(owner.headers).send({ note: "Recovered" });
    const notYet = await request(app)
      .post(`${url}/close`)
      .set(owner.headers)
      .send({ lessons: "Use the app" });
    expect(notYet.status).toBe(422);

    const now = new Date().toISOString();
    const authority = await request(app)
      .post(`${url}/authority-notice`)
      .set(owner.headers)
      .send({ notifiedAt: now, reference: "DPA-2026-0042", note: "Filed online" });
    expect(authority.status, JSON.stringify(authority.body)).toBe(200);
    const people = await request(app)
      .post(`${url}/subject-notice`)
      .set(owner.headers)
      .send({ notifiedAt: now, method: "sms", subjectsNotified: 42, note: "Texted everyone" });
    expect(people.status, JSON.stringify(people.body)).toBe(200);
    const closed = await request(app)
      .post(`${url}/close`)
      .set(owner.headers)
      .send({ lessons: "Delivery sheets move to the rider app" });
    expect(closed.status, JSON.stringify(closed.body)).toBe(200);
    expect(closed.body.data.status).toBe("closed");
    expect(closed.body.data.events.map((event: { kind: string }) => event.kind)).toEqual([
      "reported",
      "assessed",
      "contained",
      "authority_notified",
      "subjects_notified",
      "closed",
    ]);
    const after = await request(app)
      .post(`${url}/notes`)
      .set(owner.headers)
      .send({ note: "Late note" });
    expect(after.status).toBe(422);
    await expect(
      db.delete(breachIncidentEvents).where(eq(breachIncidentEvents.incidentId, id)),
    ).rejects.toThrow();
  });

  it("warns the owners before the authority deadline and marks a late breach overdue", async () => {
    const { owner } = await scene();
    const id = newId();
    const detectedAt = new Date(Date.now() - 80 * 3_600_000).toISOString();
    const reported = await request(app).post(BREACHES).set(owner.headers).send({
      id,
      title: "Laptop stolen",
      description: "The office laptop with customer exports was stolen",
      detectedAt,
    });
    expect(reported.status, JSON.stringify(reported.body)).toBe(201);
    expect(reported.body.data.overdue).toBe(true);
    const first = await warnBreachDeadlines();
    expect(first.warned).toBeGreaterThanOrEqual(1);
    const again = await warnBreachDeadlines();
    const late = await db
      .select()
      .from(notifications)
      .where(sql`${notifications.data}->>'key' = ${`${id}:late`}`);
    expect(late).toHaveLength(1);
    expect(again.warned).toBeGreaterThanOrEqual(0);

    const future = await request(app)
      .post(BREACHES)
      .set(owner.headers)
      .send({
        id: newId(),
        title: "Typo",
        description: "Wrong time",
        detectedAt: new Date(Date.now() + 3_600_000).toISOString(),
      });
    expect(future.status).toBe(422);
  });
});

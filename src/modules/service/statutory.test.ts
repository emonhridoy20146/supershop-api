import { addBusinessDays, businessDateOf } from "@supershop/shared";
import { and, eq, sql } from "drizzle-orm";
import request from "supertest";
import { beforeAll, describe, expect, it } from "vitest";
import { db } from "../../db/client";
import { consumerCaseEvents, notifications, tickets } from "../../db/schema";
import { newId } from "../../lib/ids";
import { systemRole } from "../../test/builders";
import { app, crmScene } from "../crm/test-support";
import { actor } from "../inventory/doc-test-helpers";
import type { Headers } from "../purchasing/test-support";
import { remindDeadlines } from "./consumer-cases.service";
import { alertStatutory } from "./tickets.service";

const post = (headers: Headers, path: string, body: object = {}) =>
  request(app).post(`/api/v1${path}`).set(headers).send(body);
const get = (headers: Headers, path: string) => request(app).get(`/api/v1${path}`).set(headers);
const HOUR = 3_600_000;

const alertsFor = (type: string, field: string, id: string) =>
  db
    .select()
    .from(notifications)
    .where(and(eq(notifications.type, type), sql`${notifications.data}->>${field} = ${id}`));

beforeAll(async () => {
  await systemRole(db, "cashier");
  await systemRole(db, "manager");
});

describe("online complaints answered within the legal time (SVC-06)", () => {
  it("runs the 72-hour clock, warns, escalates and reports", async () => {
    const world = await crmScene();
    const owner = world.owner.headers;
    const ticket = (channel: string) => ({
      id: newId(),
      branchId: world.branch.id,
      contactName: "Online shopper",
      contactPhone: "01711000000",
      channel,
      category: "complaint",
      subject: "Wrong item delivered",
      description: "I ordered mustard oil and got soybean oil",
    });

    const online = ticket("whatsapp");
    const opened = await post(owner, "/tickets", online);
    expect(opened.status, JSON.stringify(opened.body)).toBe(201);
    const due = Date.parse(opened.body.data.statutory.dueAt);
    expect(due - Date.parse(opened.body.data.createdAt)).toBe(72 * HOUR);
    expect(opened.body.data.statutory).toMatchObject({ respondedAt: null, breached: false });
    const counter = await post(owner, "/tickets", ticket("counter"));
    expect(counter.body.data.statutory).toBeNull();

    // Not resolved before the customer has a reply.
    const early = await post(owner, `/tickets/${online.id}/status`, {
      status: "resolved",
      resolutionCode: "explained",
    });
    expect(early.status).toBe(422);
    expect(early.body.error.details).toMatchObject({ rule: "TICKET_REPLY_REQUIRED" });
    await post(owner, `/tickets/${counter.body.data.id}/status`, {
      status: "resolved",
      resolutionCode: "explained",
    }).expect(200);

    // Test set-up only: the deadline is an hour away, so the desk is warned (once).
    await db
      .update(tickets)
      .set({ statutoryDueAt: new Date(Date.now() + HOUR) })
      .where(eq(tickets.id, online.id));
    expect(await alertStatutory()).toBeGreaterThanOrEqual(1);
    await alertStatutory();
    const warned = await alertsFor("ticket.statutory", "ticketId", online.id);
    expect(warned).toHaveLength(1);
    expect(warned[0]?.data).toMatchObject({ breached: false });

    // Test set-up only: the deadline has passed; the managers hear too.
    await db
      .update(tickets)
      .set({ statutoryDueAt: new Date(Date.now() - HOUR) })
      .where(eq(tickets.id, online.id));
    await alertStatutory();
    await alertStatutory();
    const escalated = await alertsFor("ticket.statutory", "ticketId", online.id);
    expect(escalated).toHaveLength(3);
    expect(escalated.filter((row) => row.roleKey === "manager")).toHaveLength(1);
    const breached = await get(owner, `/tickets?statutory=breached&branchId=${world.branch.id}`);
    expect(breached.body.data.map((row: { id: string }) => row.id)).toEqual([online.id]);

    await post(owner, `/tickets/${online.id}/messages`, {
      id: newId(),
      kind: "reply",
      body: "Sorry — the right oil is on its way.",
    }).expect(200);
    const resolved = await post(owner, `/tickets/${online.id}/status`, {
      status: "resolved",
      resolutionCode: "replaced",
    });
    expect(resolved.status, JSON.stringify(resolved.body)).toBe(200);
    expect(resolved.body.data.statutory).toMatchObject({ breached: true });

    const today = businessDateOf(new Date());
    const report = await get(
      owner,
      `/tickets/statutory-report?branchId=${world.branch.id}&from=${today}&to=${today}`,
    );
    expect(report.status, JSON.stringify(report.body)).toBe(200);
    expect(report.body.data).toMatchObject({
      responseHours: 72,
      received: 1,
      answeredInTime: 0,
      answeredLate: 1,
      waiting: 0,
      overdue: 0,
      complianceBp: 0,
      branches: [
        expect.objectContaining({ branch: expect.objectContaining({ id: world.branch.id }) }),
      ],
    });
  });
});

describe("consumer-rights cases (SVC-07)", () => {
  it("logs a DNCRP case from notice to fine paid, with reminders", async () => {
    const world = await crmScene();
    const owner = world.owner.headers;
    const today = businessDateOf(new Date());
    const tag = newId().slice(-8);
    const id = newId();
    const body = {
      id,
      branchId: world.branch.id,
      referenceNo: `DNCRP/${tag}`,
      receivedOn: today,
      respondBy: today,
      complainantName: "Rahim Uddin",
      complainantPhone: "01711000000",
      allegation: "Sold expired milk powder",
      sections: ["51"],
    };
    const opened = await post(owner, "/consumer-cases", body);
    expect(opened.status, JSON.stringify(opened.body)).toBe(201);
    expect(opened.body.data).toMatchObject({
      status: "received",
      authority: "dncrp",
      replyOverdue: false,
      events: [expect.objectContaining({ kind: "received" })],
    });
    await post(owner, "/consumer-cases", body).expect(200);
    expect((await post(owner, "/consumer-cases", { ...body, id: newId() })).status).toBe(409);
    expect((await get(world.cashier.headers, "/consumer-cases")).status).toBe(403);

    // The reply is due today: one reminder a day.
    expect(await remindDeadlines()).toBeGreaterThanOrEqual(1);
    await remindDeadlines();
    expect(await alertsFor("consumer_case.reply_due", "caseId", id)).toHaveLength(1);

    const paidEarly = await post(owner, `/consumer-cases/${id}/payment`, {
      paidOn: today,
      reference: "Challan 1",
    });
    expect(paidEarly.body.error.details).toMatchObject({ rule: "CONSUMER_CASE_NOT_DECIDED" });

    const step = (kind: string, extra: object = {}) =>
      post(owner, `/consumer-cases/${id}/events`, {
        id: newId(),
        kind,
        occurredOn: today,
        note: `${kind} ${tag}`,
        ...extra,
      });
    expect((await step("response_submitted")).body.data.status).toBe("responded");
    const tomorrow = addBusinessDays(today, 1);
    const hearing = await step("hearing_scheduled", { hearingOn: tomorrow });
    expect(hearing.body.data).toMatchObject({ status: "hearing", nextHearingOn: tomorrow });
    await remindDeadlines();
    await remindDeadlines();
    expect(await alertsFor("consumer_case.hearing", "caseId", id)).toHaveLength(1);

    const decided = await post(owner, `/consumer-cases/${id}/decision`, {
      outcome: "penalised",
      decidedOn: today,
      note: "Fined under section 51",
      finePaisa: 5_000_000,
      complainantSharePaisa: 1_250_000,
    });
    expect(decided.status, JSON.stringify(decided.body)).toBe(200);
    expect(decided.body.data).toMatchObject({
      status: "penalised",
      finePaisa: 5_000_000,
      complainantSharePaisa: 1_250_000,
      nextHearingOn: null,
    });
    const afterDecision = await step("hearing_held");
    expect(afterDecision.body.error.details).toMatchObject({ rule: "CONSUMER_CASE_CLOSED" });
    expect((await step("note")).status).toBe(200);

    const paid = await post(owner, `/consumer-cases/${id}/payment`, {
      paidOn: today,
      reference: `Challan ${tag}`,
    });
    expect(paid.status, JSON.stringify(paid.body)).toBe(200);
    expect(paid.body.data).toMatchObject({ paidOn: today, paymentReference: `Challan ${tag}` });
    expect(
      (await post(owner, `/consumer-cases/${id}/payment`, { paidOn: today, reference: "Again" }))
        .status,
    ).toBe(409);
    expect(paid.body.data.events.map((event: { kind: string }) => event.kind)).toEqual([
      "received",
      "response_submitted",
      "hearing_scheduled",
      "decision",
      "note",
      "payment",
    ]);

    const listed = await get(
      owner,
      `/consumer-cases?branchId=${world.branch.id}&open=false&q=${tag}`,
    );
    expect(listed.body.data.map((row: { id: string }) => row.id)).toEqual([id]);

    // The history is append-only.
    await expect(
      db
        .update(consumerCaseEvents)
        .set({ note: "changed" })
        .where(eq(consumerCaseEvents.caseId, id)),
    ).rejects.toThrow();
  });

  it("flags an overdue reply and keeps links to the branch", async () => {
    const world = await crmScene();
    const other = await crmScene();
    const manager = await actor(
      { roles: ["manager"], branchIds: [world.branch.id] },
      world.branch.id,
    );
    const today = businessDateOf(new Date());
    const ticket = await post(other.owner.headers, "/tickets", {
      id: newId(),
      branchId: other.branch.id,
      contactName: "Someone",
      contactPhone: "01711000000",
      channel: "counter",
      category: "complaint",
      subject: "Elsewhere",
      description: "Another branch",
    });
    const base = {
      branchId: world.branch.id,
      authority: "mobile_court",
      receivedOn: addBusinessDays(today, -3),
      respondBy: addBusinessDays(today, -1),
      complainantName: "Karim",
      allegation: "Overcharged above MRP",
    };
    const wrongBranch = await post(manager.headers, "/consumer-cases", {
      ...base,
      id: newId(),
      referenceNo: `MC/${newId().slice(-8)}`,
      ticketId: ticket.body.data.id,
    });
    expect(wrongBranch.status).toBe(400);
    const opened = await post(manager.headers, "/consumer-cases", {
      ...base,
      id: newId(),
      referenceNo: `MC/${newId().slice(-8)}`,
    });
    expect(opened.status, JSON.stringify(opened.body)).toBe(201);
    expect(opened.body.data.replyOverdue).toBe(true);
    const stranger = await actor(
      { roles: ["manager"], branchIds: [other.branch.id] },
      other.branch.id,
    );
    expect((await get(stranger.headers, `/consumer-cases/${opened.body.data.id}`)).status).toBe(
      404,
    );
  });
});

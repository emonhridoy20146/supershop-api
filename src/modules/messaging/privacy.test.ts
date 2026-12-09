import { businessDateOf } from "@supershop/shared";
import { eq } from "drizzle-orm";
import request from "supertest";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { env } from "../../config/env";
import { db } from "../../db/client";
import { inboundSms } from "../../db/schema";
import { newId } from "../../lib/ids";
import { resetRateLimits } from "../../middleware/rate-limit";
import { systemRole, uniquePhone } from "../../test/builders";
import { pricingCustomer } from "../pos/snapshot.service";
import { app, scene, staff } from "../purchasing/test-support";
import { shopper } from "../store/test-support";

const SECRET = "inbound-secret-123456";

beforeAll(async () => {
  await systemRole(db, "customer");
});
beforeEach(() => {
  resetRateLimits();
});
afterEach(() => {
  Object.assign(env, { SMS_INBOUND_SECRET: undefined });
});

function today() {
  return businessDateOf(new Date());
}

async function newCustomer(headers: Record<string, string>, body: object) {
  return request(app)
    .post("/api/v1/customers")
    .set(headers)
    .send({ id: newId(), name: "Customer", phone: uniquePhone(), ...body });
}

function inbound(id: string, from: string, text: string, secret: string | null = SECRET) {
  const req = request(app).post("/api/v1/webhooks/sms");
  return (secret ? req.set("X-Sms-Inbound-Secret", secret) : req).send({ id, from, text });
}

describe("consent beyond messages (7.E7, CUS-07, CUS-08, CUS-13)", () => {
  it("earns points only after a yes to loyalty", async () => {
    const { owner } = await scene();
    const plain = await newCustomer(owner.headers, {});
    expect(plain.status, JSON.stringify(plain.body)).toBe(201);
    expect(plain.body.data.loyaltyConsent).toBe(false);
    const member = await newCustomer(owner.headers, { loyaltyConsent: true });
    expect(member.body.data.loyaltyConsent).toBe(true);
    const facts = (id: string) =>
      pricingCustomer(db, { customerId: id, today: today(), limitPeriods: new Map() });
    expect((await facts(plain.body.data.id))?.earnsPoints).toBe(false);
    expect((await facts(member.body.data.id))?.earnsPoints).toBe(true);
    // Leaving the programme from the customer form stops earning.
    const left = await request(app)
      .patch(`/api/v1/customers/${member.body.data.id}`)
      .set(owner.headers)
      .send({ loyaltyConsent: false });
    expect(left.status, JSON.stringify(left.body)).toBe(200);
    expect(left.body.data.loyaltyConsent).toBe(false);
    expect((await facts(member.body.data.id))?.earnsPoints).toBe(false);
  });

  it("needs a guardian for a minor's yes; withdrawals always count", async () => {
    const { owner } = await scene();
    const refused = await newCustomer(owner.headers, {
      birthDate: "2015-05-01",
      marketingConsent: true,
    });
    expect(refused.status).toBe(422);
    expect(refused.body.error.details.rule).toBe("GUARDIAN_CONSENT_REQUIRED");
    const child = await newCustomer(owner.headers, { birthDate: "2015-05-01" });
    const childId = child.body.data.id as string;
    const alone = await request(app).post("/api/v1/consents").set(owner.headers).send({
      id: newId(),
      customerId: childId,
      purpose: "marketing",
      action: "grant",
      source: "counter",
    });
    expect(alone.status).toBe(422);
    const withGuardian = await request(app)
      .post("/api/v1/consents")
      .set(owner.headers)
      .send({
        id: newId(),
        customerId: childId,
        purpose: "marketing",
        action: "grant",
        source: "paper_form",
        guardian: { name: "Rina Akter", phone: "01711000000", relationship: "mother" },
      });
    expect(withGuardian.status, JSON.stringify(withGuardian.body)).toBe(201);
    const data = withGuardian.body.data;
    expect(data.minor).toBe(true);
    expect(data.history[0].guardian).toMatchObject({ name: "Rina Akter", relationship: "mother" });
    expect(data.history[0].guardian.phone).not.toBe("01711000000");
    expect(
      data.states.find(
        (s: { purpose: string; channel: string }) =>
          s.purpose === "marketing" && s.channel === "sms",
      ).allowed,
    ).toBe(true);
    // A yes recorded before the birth date showed a minor no longer counts.
    const teen = await newCustomer(owner.headers, { loyaltyConsent: true });
    const teenId = teen.body.data.id as string;
    const nowMinor = await request(app)
      .patch(`/api/v1/customers/${teenId}`)
      .set(owner.headers)
      .send({ birthDate: "2012-03-03" });
    expect(nowMinor.body.data.loyaltyConsent).toBe(false);
  });

  it("takes the guardian on the customer form and enrols at the counter (D-201)", async () => {
    const { owner, branch } = await scene();
    const guardian = { name: "Rina Akter", phone: "01711000000", relationship: "mother" };
    const child = await newCustomer(owner.headers, {
      birthDate: "2014-02-02",
      loyaltyConsent: true,
      marketingConsent: true,
      guardian,
    });
    expect(child.status, JSON.stringify(child.body)).toBe(201);
    expect(child.body.data.loyaltyConsent).toBe(true);
    // Update: a minor's yes from the form needs the guardian too.
    const minor = await newCustomer(owner.headers, { birthDate: "2014-02-02" });
    const minorId = minor.body.data.id as string;
    const refused = await request(app)
      .patch(`/api/v1/customers/${minorId}`)
      .set(owner.headers)
      .send({ loyaltyConsent: true });
    expect(refused.status).toBe(422);
    const granted = await request(app)
      .patch(`/api/v1/customers/${minorId}`)
      .set(owner.headers)
      .send({ loyaltyConsent: true, guardian });
    expect(granted.status, JSON.stringify(granted.body)).toBe(200);
    expect(granted.body.data.loyaltyConsent).toBe(true);
    const onlyGuardian = await request(app)
      .patch(`/api/v1/customers/${minorId}`)
      .set(owner.headers)
      .send({ guardian });
    expect(onlyGuardian.status).toBe(400);

    // Counter enrolment by a cashier-like user (no customer.update).
    const cashier = await staff(branch.id, ["customer.view", "customer.loyalty_enrol"]);
    const adult = await newCustomer(owner.headers, {});
    const adultId = adult.body.data.id as string;
    const enrolId = newId();
    const enrol = (id: string, body: object) =>
      request(app)
        .post(`/api/v1/customers/${id}/loyalty-enrolment`)
        .set(cashier.headers)
        .send(body);
    const first = await enrol(adultId, { id: enrolId });
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    expect(first.body.data.loyaltyConsent).toBe(true);
    expect((await enrol(adultId, { id: enrolId })).status).toBe(200);
    expect((await enrol(adultId, { id: newId() })).status).toBe(200);
    const kid = await newCustomer(owner.headers, { birthDate: "2016-06-06" });
    const kidId = kid.body.data.id as string;
    const noGuardian = await enrol(kidId, { id: newId() });
    expect(noGuardian.status).toBe(422);
    expect(noGuardian.body.error.details.rule).toBe("GUARDIAN_CONSENT_REQUIRED");
    expect((await enrol(kidId, { id: newId(), guardian })).status).toBe(201);
    const outsider = await staff(branch.id, ["customer.view"]);
    const denied = await request(app)
      .post(`/api/v1/customers/${adultId}/loyalty-enrolment`)
      .set(outsider.headers)
      .send({ id: newId() });
    expect(denied.status).toBe(403);
  });

  it("withdraws by SMS keyword and from the customer's own account", async () => {
    const { owner } = await scene();
    const headers = await shopper();
    const account = await request(app).get("/api/v1/store/account").set(headers);
    const phone = account.body.data.customer.phone as string;
    const customerId = account.body.data.customer.id as string;

    // Own account: give marketing and loyalty, then withdraw.
    const own = (purpose: string, action: string) =>
      request(app)
        .post("/api/v1/store/consents")
        .set(headers)
        .send({ id: newId(), purpose, action, source: "app" });
    expect((await own("marketing", "grant")).status).toBe(201);
    expect((await own("loyalty", "grant")).status).toBe(201);
    const mine = await request(app).get("/api/v1/store/consents").set(headers);
    expect(mine.status).toBe(200);
    expect(mine.body.data.customerId).toBe(customerId);
    expect(mine.body.data.history).toHaveLength(2);

    // The hook is off without a secret, and refuses a wrong one.
    expect((await inbound("m1", `88${phone}`, "STOP ALL")).status).toBe(404);
    Object.assign(env, { SMS_INBOUND_SECRET: SECRET });
    expect((await inbound("m1", `88${phone}`, "STOP ALL", "wrong-secret-0000000")).status).toBe(
      401,
    );
    const stop = await inbound("m1", `+88${phone}`, "stop all");
    expect(stop.status, JSON.stringify(stop.body)).toBe(200);
    expect(stop.body.data).toEqual({ outcome: "consent", consents: 3 });
    const again = await inbound("m1", `88${phone}`, "stop all");
    expect(again.body.data.outcome).toBe("duplicate");
    expect((await inbound("m2", "8801900000000", "STOP")).body.data.outcome).toBe("unknown_number");
    expect((await inbound("m3", `88${phone}`, "hello")).body.data.outcome).toBe("no_keyword");
    const after = await request(app)
      .get("/api/v1/consents")
      .query({ customerId })
      .set(owner.headers);
    const allowed = (purpose: string) =>
      after.body.data.states.some(
        (s: { purpose: string; allowed: boolean }) => s.purpose === purpose && s.allowed,
      );
    expect(allowed("marketing")).toBe(false);
    expect(allowed("loyalty")).toBe(false);
    expect(after.body.data.history[0].source).toBe("sms_reply");

    // START gives marketing on SMS only.
    expect((await inbound("m4", `88${phone}`, "START")).body.data.outcome).toBe("consent");
    const started = await request(app)
      .get("/api/v1/consents")
      .query({ customerId })
      .set(owner.headers);
    const marketing = started.body.data.states.filter(
      (s: { purpose: string }) => s.purpose === "marketing",
    );
    expect(
      marketing
        .filter((s: { allowed: boolean }) => s.allowed)
        .map((s: { channel: string }) => s.channel),
    ).toEqual(["sms"]);

    // The log is append-only.
    await expect(
      db.update(inboundSms).set({ outcome: "x" }).where(eq(inboundSms.providerRef, "m1")),
    ).rejects.toThrow();
  });
});

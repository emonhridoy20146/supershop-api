import { businessDateOf } from "@supershop/shared";
import { eq } from "drizzle-orm";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { db } from "../../db/client";
import { campaignMessages, coupons, pointsLedger, settings } from "../../db/schema";
import { newId } from "../../lib/ids";
import { buildProduct } from "../../test/builders";
import { openStock } from "../inventory/doc-test-helpers";
import { staff } from "../purchasing/test-support";
import { devOutbox } from "../sms/provider";
import { runAll } from "./automations.service";
import { dispatch } from "./campaigns.service";
import { qualifyAll } from "./referrals.service";
import { app, crmScene, newCustomer, sell, type Headers } from "./test-support";

const phone = (n: number) => `0171${String(n).padStart(7, "0")}`;
let phoneSeq = Math.floor(Math.random() * 9_000_000);
const nextPhone = () => phone((phoneSeq += 1));

async function setSetting(key: string, value: unknown) {
  await db
    .insert(settings)
    .values({ id: newId(), scope: "global", key, value })
    .onConflictDoUpdate({
      target: [settings.scope, settings.branchId, settings.key],
      set: { value },
    });
}

// NTF-06 (D-212): these tests run at any hour, so the promotional window is open all day.
beforeAll(async () => {
  await setSetting("sms.promoSendWindow", { from: "00:00", to: "24:00" });
});

afterAll(async () => {
  for (const key of [
    "sms.promoSendWindow",
    "loyalty.enabled",
    "loyalty.referralEnabled",
    "loyalty.referralMinSpendPaisa",
  ]) {
    await db.delete(settings).where(eq(settings.key, key));
  }
});

async function staticSegment(headers: Headers, customerIds: string[]) {
  const id = newId();
  await request(app)
    .post("/api/v1/segments")
    .set(headers)
    .send({ id, name: `List ${id.slice(-8)}`, isDynamic: false })
    .expect(201);
  await request(app)
    .post(`/api/v1/segments/${id}/members`)
    .set(headers)
    .send({ action: "add", customerIds })
    .expect(200);
  return id;
}

async function couponPromotion(headers: Headers) {
  const oil = await buildProduct(db, { variant: { pricePaisa: 20_000 } });
  const res = await request(app)
    .post("/api/v1/promotions")
    .set(headers)
    .send({
      id: newId(),
      name: `Members ${newId().slice(-6)}`,
      config: { type: "percent", percentBp: 1000 },
      targets: [{ type: "variant", id: oil.variant.id }],
      couponOnly: true,
      startsAt: new Date(Date.now() - 3_600_000).toISOString(),
    });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.data.id as string;
}

describe("campaigns (MKT-03) with personal coupons (MKT-08)", () => {
  it("sends to consenting members only, throttled, with a coupon and a stop link", async () => {
    const { owner, cashier } = await crmScene();
    const yesPhone = nextPhone();
    const yes = await newCustomer(cashier.headers, {
      name: "Yes Customer",
      phone: yesPhone,
      marketingConsent: true,
    });
    const no = await newCustomer(cashier.headers, { name: "No Consent", phone: nextPhone() });
    const silent = await newCustomer(cashier.headers, {
      name: "No Phone",
      marketingConsent: true,
    });
    const segmentId = await staticSegment(owner.headers, [yes, no, silent]);
    const promotionId = await couponPromotion(owner.headers);
    const id = newId();
    const body = {
      id,
      name: "Eid offer",
      segmentId,
      channel: "sms",
      text: "Hi {name}, 10% off with {coupon}",
      promotionId,
    };
    const created = await request(app).post("/api/v1/campaigns").set(owner.headers).send(body);
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body.data).toMatchObject({ status: "draft", stats: { recipients: 0 } });

    const launched = await request(app)
      .post(`/api/v1/campaigns/${id}/actions`)
      .set(owner.headers)
      .send({ action: "launch" });
    expect(launched.status, JSON.stringify(launched.body)).toBe(200);
    expect(launched.body.data).toMatchObject({
      status: "sending",
      stats: { recipients: 3, queued: 3 },
    });
    const again = await request(app)
      .post(`/api/v1/campaigns/${id}/actions`)
      .set(owner.headers)
      .send({ action: "launch" });
    expect(again.status).toBe(409);

    await setSetting("sms.campaignPerMinute", 1);
    await dispatch(new Date());
    const throttled = await request(app).get(`/api/v1/campaigns/${id}`).set(owner.headers);
    expect(throttled.body.data.stats.queued).toBe(2);
    await db.delete(settings).where(eq(settings.key, "sms.campaignPerMinute"));
    await dispatch(new Date());

    const done = await request(app).get(`/api/v1/campaigns/${id}`).set(owner.headers);
    expect(done.body.data).toMatchObject({
      status: "completed",
      stats: { recipients: 3, queued: 0, sent: 1, skipped: 2 },
    });
    const list = await request(app).get(`/api/v1/campaigns/${id}/messages`).set(owner.headers);
    const byCustomer = new Map(
      list.body.data.map((m: { customer: { id: string } }) => [m.customer.id, m]),
    );
    expect(byCustomer.get(yes)).toMatchObject({ status: "sent", channel: "sms" });
    expect(byCustomer.get(no)).toMatchObject({ status: "skipped", skipReason: "no_consent" });
    expect(byCustomer.get(silent)).toMatchObject({ status: "skipped", skipReason: "no_address" });

    const sent = devOutbox().filter((sms) => sms.to === yesPhone);
    expect(sent).toHaveLength(1);
    const text = sent[0]?.text ?? "";
    const [coupon] = await db.select().from(coupons).where(eq(coupons.customerId, yes));
    expect(coupon).toMatchObject({ promotionId, maxUses: 1 });
    expect(text).toContain(`Hi Yes Customer, 10% off with ${coupon?.code ?? "?"}`);
    const stop = /\/u\/([0-9a-f]{57})/.exec(text)?.[1];
    expect(stop).toBeDefined();

    // The stop link withdraws marketing consent; the next campaign skips them.
    const view = await request(app).get(`/api/v1/public/unsubscribe/${stop ?? ""}`);
    expect(view.body.data).toMatchObject({ channel: "sms", unsubscribed: false });
    const tampered = `${(stop ?? "").slice(0, -1)}${(stop ?? "").endsWith("0") ? "1" : "0"}`;
    expect((await request(app).get(`/api/v1/public/unsubscribe/${tampered}`)).status).toBe(404);
    const confirmed = await request(app)
      .post(`/api/v1/public/unsubscribe/${stop ?? ""}`)
      .send({});
    expect(confirmed.body.data.unsubscribed).toBe(true);
    const consent = await request(app).get(`/api/v1/consents?customerId=${yes}`).set(owner.headers);
    expect(consent.body.data.history[0]).toMatchObject({
      purpose: "marketing",
      action: "withdraw",
      source: "unsubscribe_link",
      channel: null,
    });
  });

  it("needs campaign.send to launch and only edits drafts", async () => {
    const { branch, owner, cashier } = await crmScene();
    const someone = await newCustomer(cashier.headers, { name: "Somebody" });
    const segmentId = await staticSegment(owner.headers, [someone]);
    const marketer = await staff(branch.id, [
      "customer.view",
      "segment.view",
      "campaign.view",
      "campaign.manage",
    ]);
    const id = newId();
    const body = { name: "Weekend", segmentId, channel: "email", text: "Weekend deals, {name}" };
    expect(
      (
        await request(app)
          .post("/api/v1/campaigns")
          .set(marketer.headers)
          .send({ id, ...body })
      ).status,
    ).toBe(201);
    const launch = await request(app)
      .post(`/api/v1/campaigns/${id}/actions`)
      .set(marketer.headers)
      .send({ action: "launch" });
    expect(launch.status).toBe(403);
    const scheduled = new Date(Date.now() + 86_400_000).toISOString();
    await request(app)
      .patch(`/api/v1/campaigns/${id}`)
      .set(marketer.headers)
      .send({ ...body, scheduledAt: scheduled })
      .expect(200);
    const later = await request(app)
      .post(`/api/v1/campaigns/${id}/actions`)
      .set(owner.headers)
      .send({ action: "launch" });
    expect(later.body.data.status).toBe("scheduled");
    expect(
      (await request(app).patch(`/api/v1/campaigns/${id}`).set(marketer.headers).send(body)).status,
    ).toBe(409);
    const cancelled = await request(app)
      .post(`/api/v1/campaigns/${id}/actions`)
      .set(owner.headers)
      .send({ action: "cancel" });
    expect(cancelled.body.data).toMatchObject({ status: "cancelled", stats: { skipped: 1 } });
  });
});

describe("automations (MKT-04) and feedback (MKT-10)", () => {
  it("asks for feedback after a purchase and counts the answer in the NPS", async () => {
    const { branch, owner, cashier } = await crmScene();
    const rice = await buildProduct(db, { variant: { pricePaisa: 10_000 } });
    await openStock(app, owner.headers, [
      { variantId: rice.variant.id, qtyMilli: 10_000, unitCostPaisa: 8000 },
    ]);
    const buyerPhone = nextPhone();
    const buyer = await newCustomer(cashier.headers, {
      name: "Feedback Giver",
      phone: buyerPhone,
      marketingConsent: true,
    });
    const id = newId();
    const created = await request(app)
      .post("/api/v1/automations")
      .set(owner.headers)
      .send({
        id,
        name: `After purchase ${id.slice(-6)}`,
        trigger: "after_purchase",
        delay: 1,
        channel: "sms",
        text: "Thanks {name}! How was it? {feedback}",
        isActive: true,
      });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    await sell(cashier.headers, buyer, rice.variant.id, 1000);

    // The next day the automation finds the sale; once only.
    const tomorrow = new Date(Date.now() + 86_400_000);
    await runAll(tomorrow);
    await runAll(tomorrow);
    const queued = await db
      .select()
      .from(campaignMessages)
      .where(eq(campaignMessages.automationId, id));
    expect(queued.filter((row) => row.customerId === buyer)).toHaveLength(1);
    await dispatch(tomorrow);
    const text = devOutbox().find((sms) => sms.to === buyerPhone)?.text ?? "";
    const token = /\/f\/([A-Za-z0-9_-]{32})/.exec(text)?.[1] ?? "";
    expect(token).not.toBe("");

    const form = await request(app).get(`/api/v1/public/feedback/${token}`);
    expect(form.status).toBe(200);
    expect(form.body.data).toMatchObject({
      answered: false,
      expired: false,
      customerName: "Feedback",
    });
    expect((await request(app).post(`/api/v1/public/feedback/${token}`).send({})).status).toBe(400);
    const answered = await request(app)
      .post(`/api/v1/public/feedback/${token}`)
      .send({ nps: 10, rating: 5, comment: "Fresh rice" });
    expect(answered.status, JSON.stringify(answered.body)).toBe(200);
    expect(answered.body.data.answered).toBe(true);
    expect(
      (await request(app).post(`/api/v1/public/feedback/${token}`).send({ nps: 0 })).status,
    ).toBe(409);

    // Staff record a detractor at the counter.
    await request(app)
      .post("/api/v1/feedback")
      .set(cashier.headers)
      .send({ id: newId(), branchId: branch.id, customerId: buyer, nps: 3, comment: "Queue" })
      .expect(201);
    const summary = await request(app)
      .get(`/api/v1/feedback/summary?branchId=${branch.id}`)
      .set(owner.headers);
    expect(summary.body.data).toMatchObject({
      responses: 2,
      npsResponses: 2,
      promoters: 1,
      detractors: 1,
      nps: 0,
      requestsSent: 1,
      requestsAnswered: 1,
    });
    expect(summary.body.data.ratings[4]).toBe(1);
    const listed = await request(app)
      .get(`/api/v1/feedback?branchId=${branch.id}&band=detractor`)
      .set(owner.headers);
    expect(listed.body.data).toHaveLength(1);
    expect((await request(app).get("/api/v1/feedback").set(cashier.headers)).status).toBe(403);
  });

  it("greets customers on their birthday and needs campaign.send to switch on", async () => {
    const { branch, owner, cashier } = await crmScene();
    const today = new Date();
    const md = businessDateOf(today).slice(5, 10);
    const born = await newCustomer(cashier.headers, {
      name: "Birthday Person",
      phone: nextPhone(),
      marketingConsent: true,
      birthDate: `1990-${md === "02-29" ? "02-28" : md}`,
    });
    const marketer = await staff(branch.id, [
      "customer.view",
      "segment.view",
      "campaign.view",
      "campaign.manage",
    ]);
    const id = newId();
    const body = {
      name: `Birthday ${id.slice(-6)}`,
      trigger: "birthday",
      channel: "sms",
      text: "Happy birthday {name}!",
    };
    expect(
      (
        await request(app)
          .post("/api/v1/automations")
          .set(marketer.headers)
          .send({ id, ...body, isActive: true })
      ).status,
    ).toBe(403);
    await request(app)
      .post("/api/v1/automations")
      .set(marketer.headers)
      .send({ id, ...body })
      .expect(201);
    await request(app)
      .patch(`/api/v1/automations/${id}`)
      .set(owner.headers)
      .send({ ...body, isActive: true })
      .expect(200);
    await runAll(today);
    await runAll(today);
    const rows = await db
      .select()
      .from(campaignMessages)
      .where(eq(campaignMessages.automationId, id));
    expect(rows.filter((row) => row.customerId === born)).toHaveLength(1);
  });
});

describe("referrals (MKT-07)", () => {
  it("rewards both customers once the new one spends enough", async () => {
    const { owner, cashier } = await crmScene();
    await setSetting("loyalty.enabled", true);
    await setSetting("loyalty.referralMinSpendPaisa", 15_000);
    const rice = await buildProduct(db, { variant: { pricePaisa: 10_000 } });
    await openStock(app, owner.headers, [
      { variantId: rice.variant.id, qtyMilli: 10_000, unitCostPaisa: 8000 },
    ]);
    const referrer = await newCustomer(cashier.headers, { name: "Old Friend" });
    const newcomer = await newCustomer(cashier.headers, { name: "New Friend" });
    const code = await request(app).get(`/api/v1/referrals/codes/${referrer}`).set(cashier.headers);
    expect(code.status).toBe(200);
    expect(code.body.data.code).toMatch(/^[2-9A-HJ-NP-Z]{7}$/);

    const id = newId();
    const off = await request(app)
      .post("/api/v1/referrals")
      .set(cashier.headers)
      .send({ id, refereeId: newcomer, referrerCode: code.body.data.code });
    expect(off.status).toBe(422);
    await setSetting("loyalty.referralEnabled", true);
    const self = await request(app)
      .post("/api/v1/referrals")
      .set(cashier.headers)
      .send({ id: newId(), refereeId: referrer, referrerId: referrer });
    expect(self.body.error.details.rule).toBe("REFERRAL_INVALID");
    const made = await request(app)
      .post("/api/v1/referrals")
      .set(cashier.headers)
      .send({ id, refereeId: newcomer, referrerCode: code.body.data.code.toLowerCase() });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    expect(made.body.data).toMatchObject({ status: "pending", referrer: { id: referrer } });

    await sell(cashier.headers, newcomer, rice.variant.id, 1000);
    expect((await qualifyAll()).rewarded).toBe(0);
    await sell(cashier.headers, newcomer, rice.variant.id, 1000);
    await qualifyAll();
    const after = await request(app).get(`/api/v1/referrals/${id}`).set(owner.headers);
    expect(after.body.data).toMatchObject({
      status: "rewarded",
      referrerPoints: 100,
      refereePoints: 50,
    });
    const points = await db.select().from(pointsLedger).where(eq(pointsLedger.refId, id));
    expect(points.map((row) => row.points).sort((a, b) => a - b)).toEqual([50, 100]);
    expect((await qualifyAll()).rewarded).toBe(0);
    const twice = await request(app)
      .post("/api/v1/referrals")
      .set(cashier.headers)
      .send({ id: newId(), refereeId: newcomer, referrerId: referrer });
    expect(twice.status).toBe(422);
  });
});

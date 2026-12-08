import { dhakaMinuteOf } from "@supershop/shared";
import { and, eq } from "drizzle-orm";
import request from "supertest";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { db } from "../../db/client";
import { campaignMessages, settings, smsMessages } from "../../db/schema";
import { newId } from "../../lib/ids";
import { resetRateLimits } from "../../middleware/rate-limit";
import { dispatch } from "../crm/campaigns.service";
import { crmScene, newCustomer } from "../crm/test-support";
import { app, staff, type Headers } from "../purchasing/test-support";
import { sendSms } from "../sms/sms.service";
import { sendServiceUpdate } from "./messaging.service";
import { PROMO_PROBLEMS } from "./promo-guard";
import { logChannelProvider, setChannelProviderForTests, type ChannelProvider } from "./providers";

const DNC = "/api/v1/do-not-call";
let phoneSeq = Math.floor(Math.random() * 9_000_000);
const nextPhone = () => `0181${String((phoneSeq += 1)).padStart(7, "0")}`;

async function setWindow(value: { from: string; to: string } | null) {
  await db.delete(settings).where(eq(settings.key, "sms.promoSendWindow"));
  if (value) {
    await db.insert(settings).values({
      id: newId(),
      scope: "global",
      key: "sms.promoSendWindow",
      value,
    });
  }
}

/** A window that is shut right now, whatever the hour. */
function shutWindow(): { from: string; to: string } {
  return dhakaMinuteOf(new Date()) >= 2
    ? { from: "00:00", to: "00:01" }
    : { from: "23:00", to: "23:30" };
}

const promo = (to: string) =>
  sendSms({ to, template: "marketing_message", values: { text: "Eid offer", optout: "" } });

const errorOf = async (id: string) =>
  (await db.select().from(smsMessages).where(eq(smsMessages.id, id)))[0]?.error ?? null;

beforeEach(async () => {
  resetRateLimits();
  await setWindow({ from: "00:00", to: "24:00" });
});
afterEach(() => setChannelProviderForTests("whatsapp", undefined));
afterAll(() => setWindow(null));

describe("promotional send rules (NTF-06, D-212)", () => {
  it("keeps the do-not-call list: add, import, mask, remove with a reason", async () => {
    const { owner, branch } = await crmScene();
    const phone = nextPhone();
    const id = newId();
    const added = await request(app)
      .post(DNC)
      .set(owner.headers)
      .send({ id, phone, reason: "Asked at the counter" });
    expect(added.status, JSON.stringify(added.body)).toBe(201);
    expect(added.body.data).toMatchObject({ phone, source: "staff", removedAt: null });
    expect((await request(app).post(DNC).set(owner.headers).send({ id, phone })).status).toBe(200);
    const twice = await request(app).post(DNC).set(owner.headers).send({ id: newId(), phone });
    expect(twice.status).toBe(409);

    const other = nextPhone();
    const imported = await request(app)
      .post(`${DNC}/import`)
      .set(owner.headers)
      .send({ phones: [other, phone, "12345", other] });
    expect(imported.status, JSON.stringify(imported.body)).toBe(200);
    expect(imported.body.data).toEqual({
      added: 1,
      alreadyListed: 1,
      invalid: [{ line: 3, value: "12345" }],
    });

    // A viewer sees masked numbers and cannot change the list.
    const viewer = await staff(branch.id, ["sms.view"]);
    const seen = await request(app).get(`${DNC}?q=${phone}`).set(viewer.headers);
    expect(seen.status).toBe(200);
    expect(seen.body.data).toHaveLength(1);
    expect(seen.body.data[0].phone).not.toBe(phone);
    expect(
      (await request(app).post(DNC).set(viewer.headers).send({ id: newId(), phone: other })).status,
    ).toBe(403);

    const removed = await request(app)
      .post(`${DNC}/${id}/remove`)
      .set(owner.headers)
      .send({ reason: "Customer asked for offers again" });
    expect(removed.status, JSON.stringify(removed.body)).toBe(200);
    expect(removed.body.data).toMatchObject({
      removedBy: { id: owner.user.id },
      removeReason: "Customer asked for offers again",
    });
    expect(
      (await request(app).post(`${DNC}/${id}/remove`).set(owner.headers).send({ reason: "Again" }))
        .status,
    ).toBe(409);
    const history = await request(app).get(`${DNC}?status=removed&q=${phone}`).set(owner.headers);
    expect(history.body.data).toMatchObject([{ id, phone }]);
    // Off the list, the number may be listed again.
    expect(
      (await request(app).post(DNC).set(owner.headers).send({ id: newId(), phone })).status,
    ).toBe(201);
  });

  it("sends promotional SMS only in the window, once a day, never to a listed number", async () => {
    const { owner } = await crmScene();
    const phone = nextPhone();
    const first = await promo(phone);
    expect(first.status).toBe("sent");
    const second = await promo(phone);
    expect(second.status).toBe("skipped");
    expect(await errorOf(second.id)).toBe(PROMO_PROBLEMS.daily);
    // Service messages are not promotions: they still go.
    const service = await sendSms({
      to: phone,
      template: "order_delivered",
      values: { order: "ORD-1", name: "R", total: "Tk 1.00" },
    });
    expect(service.status).toBe("sent");

    const listed = nextPhone();
    await request(app)
      .post(DNC)
      .set(owner.headers)
      .send({ id: newId(), phone: listed })
      .expect(201);
    const blocked = await promo(listed);
    expect(blocked.status).toBe("skipped");
    expect(await errorOf(blocked.id)).toBe(PROMO_PROBLEMS.doNotCall);

    await setWindow(shutWindow());
    const late = await promo(nextPhone());
    expect(late.status).toBe("skipped");
    expect(await errorOf(late.id)).toBe(PROMO_PROBLEMS.window);
  });

  it("holds campaign messages outside the window and for tomorrow after today's message", async () => {
    const { owner, cashier } = await crmScene();
    const busyPhone = nextPhone();
    const busy = await newCustomer(cashier.headers, {
      name: "Busy",
      phone: busyPhone,
      marketingConsent: true,
    });
    const listedPhone = nextPhone();
    const listed = await newCustomer(cashier.headers, {
      name: "Listed",
      phone: listedPhone,
      marketingConsent: true,
    });
    const fresh = await newCustomer(cashier.headers, {
      name: "Fresh",
      phone: nextPhone(),
      marketingConsent: true,
    });
    await request(app)
      .post(DNC)
      .set(owner.headers)
      .send({ id: newId(), phone: listedPhone })
      .expect(201);
    expect((await promo(busyPhone)).status).toBe("sent");

    const segmentId = newId();
    await request(app)
      .post("/api/v1/segments")
      .set(owner.headers)
      .send({ id: segmentId, name: `Rules ${segmentId.slice(-8)}`, isDynamic: false })
      .expect(201);
    await request(app)
      .post(`/api/v1/segments/${segmentId}/members`)
      .set(owner.headers)
      .send({ action: "add", customerIds: [busy, listed, fresh] })
      .expect(200);
    const campaignId = newId();
    await request(app)
      .post("/api/v1/campaigns")
      .set(owner.headers)
      .send({ id: campaignId, name: "Rules", segmentId, channel: "sms", text: "Hi {name}" })
      .expect(201);
    await request(app)
      .post(`/api/v1/campaigns/${campaignId}/actions`)
      .set(owner.headers)
      .send({ action: "launch" })
      .expect(200);

    await setWindow(shutWindow());
    expect(await dispatch(new Date())).toEqual({ sent: 0, completed: 0 });
    await setWindow({ from: "00:00", to: "24:00" });
    await dispatch(new Date());

    const rows = await db
      .select()
      .from(campaignMessages)
      .where(eq(campaignMessages.campaignId, campaignId));
    const of = (customerId: string) => rows.find((row) => row.customerId === customerId);
    expect(of(fresh)).toMatchObject({ status: "sent" });
    expect(of(listed)).toMatchObject({ status: "skipped", skipReason: "do_not_call" });
    // Already had today's promotion: waits, still queued, for tomorrow's window.
    expect(of(busy)).toMatchObject({ status: "queued", claimedAt: null });
    expect(of(busy)?.notBefore?.getTime()).toBeGreaterThan(Date.now());
    const [campaign] = await db
      .select({ status: campaignMessages.status })
      .from(campaignMessages)
      .where(
        and(eq(campaignMessages.campaignId, campaignId), eq(campaignMessages.status, "queued")),
      );
    expect(campaign).toBeDefined();
    const listedMessages = await request(app)
      .get(`/api/v1/campaigns/${campaignId}/messages?status=queued`)
      .set(owner.headers);
    expect(listedMessages.status, JSON.stringify(listedMessages.body)).toBe(200);
    expect(listedMessages.body.data).toEqual([
      expect.objectContaining({
        customer: expect.objectContaining({ id: busy }),
        heldBy: "daily_cap",
      }),
    ]);
    expect(listedMessages.body.data[0].notBefore).not.toBeNull();
  });
});

describe("WhatsApp first for receipts and order updates (NTF-07, D-212)", () => {
  async function mapWhatsapp(headers: Headers, key: string) {
    const res = await request(app)
      .put(`/api/v1/messages/whatsapp-templates/${key}`)
      .set(headers)
      .send({ name: `${key}_v1`, language: "en" });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
  }
  const update = (phone: string, branchId: string) =>
    sendServiceUpdate({
      template: "order_delivered",
      values: { name: "R", order: "ORD-7", total: "Tk 10.00" },
      phone,
      branchId,
    });

  it("tries WhatsApp, then SMS when the customer has no WhatsApp", async () => {
    const { owner, branch } = await crmScene();
    // WhatsApp not set up: straight to SMS.
    const plain = await update(nextPhone(), branch.id);
    expect(plain.attempts.map((attempt) => [attempt.channel, attempt.status])).toEqual([
      ["sms", "sent"],
    ]);

    setChannelProviderForTests("whatsapp", logChannelProvider("whatsapp"));
    await mapWhatsapp(owner.headers, "order_delivered");
    const viaWhatsapp = await update(nextPhone(), branch.id);
    expect(viaWhatsapp).toMatchObject({ channel: "whatsapp" });

    const notOnWhatsapp: ChannelProvider = {
      name: "down",
      send: () => Promise.resolve({ ok: false, error: "WhatsApp refused (131026)" }),
    };
    setChannelProviderForTests("whatsapp", notOnWhatsapp);
    const fallback = await update(nextPhone(), branch.id);
    expect(fallback.attempts.map((attempt) => [attempt.channel, attempt.status])).toEqual([
      ["whatsapp", "failed"],
      ["sms", "sent"],
    ]);

    // The branch may turn it off.
    setChannelProviderForTests("whatsapp", logChannelProvider("whatsapp"));
    await request(app)
      .put("/api/v1/settings/sms.whatsappFirst")
      .set(owner.headers)
      .send({ value: false, branchId: branch.id })
      .expect(200);
    const smsOnly = await update(nextPhone(), branch.id);
    expect(smsOnly).toMatchObject({ channel: "sms" });
    await db
      .delete(settings)
      .where(and(eq(settings.key, "sms.whatsappFirst"), eq(settings.branchId, branch.id)));
  });
});

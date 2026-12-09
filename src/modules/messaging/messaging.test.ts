import { createHmac } from "node:crypto";
import { eq } from "drizzle-orm";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { env } from "../../config/env";
import { db } from "../../db/client";
import { channelMessages, customerConsents, customers, smsMessages, users } from "../../db/schema";
import { newId } from "../../lib/ids";
import { resetRateLimits } from "../../middleware/rate-limit";
import { expectPgError, withRollback } from "../../test/db";
import { app, scene, staff, type Headers } from "../purchasing/test-support";
import { systemRole } from "../../test/builders";
import { shopper } from "../store/test-support";
import {
  setSmsFallbackProviderForTests,
  setSmsProviderForTests,
  type SmsProvider,
} from "../sms/provider";
import { sendSms } from "../sms/sms.service";
import { sendMessage, sendServiceUpdate } from "./messaging.service";
import {
  devChannelOutbox,
  logChannelProvider,
  setChannelProviderForTests,
  type ChannelProvider,
} from "./providers";

const get = (headers: Headers, path: string) => request(app).get(`/api/v1${path}`).set(headers);
const post = (headers: Headers, path: string, body: object = {}) =>
  request(app).post(`/api/v1${path}`).set(headers).send(body);
const put = (headers: Headers, path: string, body: object = {}) =>
  request(app).put(`/api/v1${path}`).set(headers).send(body);

const failingSms: SmsProvider = {
  name: "down",
  send: () => Promise.resolve({ ok: false, error: "gateway unreachable (TimeoutError)" }),
};
const failingChannel: ChannelProvider = {
  name: "down",
  send: () => Promise.resolve({ ok: false, error: "WhatsApp refused (131026): not on WhatsApp" }),
};

beforeEach(() => {
  resetRateLimits();
  setChannelProviderForTests("email", logChannelProvider("email"));
  setChannelProviderForTests("push", logChannelProvider("push"));
  setChannelProviderForTests("whatsapp", logChannelProvider("whatsapp"));
});
afterEach(() => {
  setSmsProviderForTests(null);
  setSmsFallbackProviderForTests(undefined);
  for (const channel of ["email", "push", "whatsapp"] as const) {
    setChannelProviderForTests(channel, undefined);
  }
});

let phoneSeq = 0;
async function customer(headers: Headers, extra: object = {}) {
  phoneSeq += 1;
  const id = newId();
  const phone = `0171${String(Date.now()).slice(-5)}${String(phoneSeq).padStart(2, "0")}`;
  const res = await post(headers, "/customers", {
    id,
    name: `Rahima ${String(phoneSeq)}`,
    phone,
    email: `rahima${String(phoneSeq)}.${id.slice(-6)}@example.com`,
    ...extra,
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return { id, phone };
}

async function mapWhatsapp(headers: Headers, key: string) {
  const res = await put(headers, `/messages/whatsapp-templates/${key}`, {
    name: `${key}_v1`,
    language: "en",
  });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
}

describe("message dispatcher and channels (INT-04, D-166)", () => {
  it("sends WhatsApp with its approved template, else falls back to SMS", async () => {
    const { owner } = await scene();
    const rahima = await customer(owner.headers);
    const values = { name: "Rahima", order: "ORD-7", total: "Tk 500.00", slot: "today 5-7 pm" };

    // No WhatsApp template mapped yet: WhatsApp is passed over and the SMS goes.
    const first = await sendMessage({
      template: "order_confirmed",
      values,
      channels: ["whatsapp", "sms"],
      customerId: rahima.id,
    });
    expect(first.channel).toBe("sms");
    expect(first.attempts.map((attempt) => attempt.channel)).toEqual(["sms"]);

    await mapWhatsapp(owner.headers, "order_confirmed");
    const second = await sendMessage({
      template: "order_confirmed",
      values,
      channels: ["whatsapp", "sms"],
      customerId: rahima.id,
    });
    expect(second.channel).toBe("whatsapp");
    const sent = devChannelOutbox().at(-1);
    expect(sent?.request.whatsapp).toMatchObject({
      name: "order_confirmed_v1",
      language: "en",
      params: [expect.any(String), "Rahima", "ORD-7", "Tk 500.00", "today 5-7 pm"],
    });
    expect(sent?.request.to).toBe(rahima.phone);

    // WhatsApp refuses (the number is not on WhatsApp): the SMS replaces it.
    setChannelProviderForTests("whatsapp", failingChannel);
    const third = await sendMessage({
      template: "order_confirmed",
      values,
      channels: ["whatsapp", "sms"],
      customerId: rahima.id,
    });
    expect(third.channel).toBe("sms");
    const [failed, replaced] = third.attempts;
    expect(failed).toMatchObject({ channel: "whatsapp", status: "failed" });
    const [smsRow] = await db
      .select()
      .from(smsMessages)
      .where(eq(smsMessages.id, replaced?.id ?? ""));
    expect(smsRow).toMatchObject({ fallbackOfId: failed?.id, customerId: rahima.id });
  });

  it("fails over to the second SMS gateway when the first is down", async () => {
    setSmsProviderForTests(failingSms);
    const okGateway: SmsProvider = {
      name: "second",
      send: () => Promise.resolve({ ok: true, providerRef: "ref-2" }),
    };
    setSmsFallbackProviderForTests(okGateway);
    const sent = await sendSms({
      to: "01712000999",
      template: "order_delivered",
      values: { order: "X" },
    });
    expect(sent.status).toBe("sent");
    const [row] = await db.select().from(smsMessages).where(eq(smsMessages.id, sent.id));
    expect(row).toMatchObject({ provider: "second", providerRef: "ref-2", status: "sent" });

    setSmsFallbackProviderForTests(failingSms);
    const failed = await sendSms({
      to: "01712000999",
      template: "order_delivered",
      values: { order: "Y" },
    });
    expect(failed.status).toBe("failed");
    const [failedRow] = await db.select().from(smsMessages).where(eq(smsMessages.id, failed.id));
    expect(failedRow?.error).toContain("down");
    expect(failedRow?.costPaisa).toBe(0);
  });

  it("pushes to the user's signed-in devices and signs out tokens FCM no longer knows", async () => {
    const { branch } = await scene();
    const rider = await staff(branch.id, ["task.view"]);
    const token = `fcm-token-${newId()}`;
    const registered = await post(rider.headers, "/push-devices", {
      token,
      platform: "android",
      app: "staff",
    });
    expect(registered.status, JSON.stringify(registered.body)).toBe(200);
    expect((await get(rider.headers, "/push-devices")).body.data).toHaveLength(1);

    const pushed = await sendMessage({
      template: "order_out_for_delivery",
      values: { order: "ORD-9", total: "Tk 10.00", rider: "Karim", name: "R" },
      channels: ["push"],
      userId: rider.user.id,
    });
    expect(pushed.channel).toBe("push");
    expect(devChannelOutbox().at(-1)?.request.to).toBe(token);
    const [row] = await db
      .select()
      .from(channelMessages)
      .where(eq(channelMessages.id, pushed.id ?? ""));
    expect(row?.toAddress).not.toContain(token);

    setChannelProviderForTests("push", {
      name: "fcm",
      send: () => Promise.resolve({ ok: false, error: "push refused (UNREGISTERED)", gone: true }),
    });
    const gone = await sendMessage({
      template: "order_out_for_delivery",
      values: { order: "ORD-9", total: "Tk 10.00", rider: "Karim", name: "R" },
      channels: ["push"],
      userId: rider.user.id,
    });
    expect(gone.channel).toBeNull();
    expect((await get(rider.headers, "/push-devices")).body.data).toHaveLength(0);
  });

  it("pushes order updates to the customer's app with the order id and channel, before SMS (10.7)", async () => {
    const { branch } = await scene();
    await systemRole(db, "customer");
    const shopperHeaders = await shopper();
    const token = `fcm-token-${newId()}`;
    const registered = await post(shopperHeaders, "/push-devices", {
      token,
      platform: "android",
      app: "customer",
    });
    expect(registered.status, JSON.stringify(registered.body)).toBe(200);
    // A customer account is not a staff app, and staff are not the customer app.
    const asStaffApp = await post(shopperHeaders, "/push-devices", {
      token: `x-${newId()}`,
      platform: "android",
      app: "staff",
    });
    expect(asStaffApp.status).toBe(403);
    const rider = await staff(branch.id, ["task.view"]);
    const asCustomerApp = await post(rider.headers, "/push-devices", {
      token: `y-${newId()}`,
      platform: "android",
      app: "customer",
    });
    expect(asCustomerApp.status).toBe(403);

    const me = await get(shopperHeaders, "/auth/me");
    const [account] = await db.select().from(users).where(eq(users.id, me.body.data.user.id));
    const orderId = newId();
    const sent = await sendServiceUpdate({
      template: "order_confirmed",
      values: { order: "ORD-10", name: "Shopper", total: "Tk 10.00", slot: "today" },
      customerId: account?.customerId ?? null,
      branchId: branch.id,
      related: { type: "order", id: orderId },
    });
    expect(sent.channel).toBe("push");
    const pushed = devChannelOutbox().at(-1)?.request;
    expect(pushed?.to).toBe(token);
    expect(pushed?.push).toEqual({ data: { orderId }, androidChannel: "orders" });
  });

  it("lists every channel in one log, masked, with filters and branch scope", async () => {
    const { owner, branch } = await scene();
    const rahima = await customer(owner.headers);
    await sendMessage({
      template: "order_delivered",
      values: { order: "ORD-1", name: "R", total: "Tk 1.00" },
      channels: ["email"],
      customerId: rahima.id,
    });
    await sendMessage({
      template: "order_delivered",
      values: { order: "ORD-1", name: "R", total: "Tk 1.00" },
      channels: ["sms"],
      customerId: rahima.id,
    });
    const log = await get(owner.headers, `/messages?customerId=${rahima.id}`);
    expect(log.status, JSON.stringify(log.body)).toBe(200);
    expect(log.body.data.map((row: { channel: string }) => row.channel).sort()).toEqual([
      "email",
      "sms",
    ]);
    for (const row of log.body.data as { to: string; customer: { id: string } }[]) {
      expect(row.to).toContain("***");
      expect(row.customer.id).toBe(rahima.id);
    }
    const emails = await get(owner.headers, `/messages?customerId=${rahima.id}&channel=email`);
    expect(emails.body.data).toHaveLength(1);
    expect(emails.body.data[0].subject).toContain("ORD-1");

    const clerk = await staff(branch.id, ["customer.view"]);
    expect((await get(clerk.headers, "/messages")).status).toBe(403);
    const viewer = await staff(branch.id, ["message.view"]);
    expect((await get(viewer.headers, `/messages?customerId=${rahima.id}`)).body.data).toHaveLength(
      2,
    );
  });

  it("reports the channels and sends audited test messages", async () => {
    const { owner } = await scene();
    const channels = await get(owner.headers, "/messages/channels");
    expect(channels.body.data).toEqual(
      expect.arrayContaining([expect.objectContaining({ channel: "email", configured: true })]),
    );
    const sent = await post(owner.headers, "/messages/test", {
      channel: "email",
      to: "owner@example.com",
      text: "Does e-mail work?",
    });
    expect(sent.status, JSON.stringify(sent.body)).toBe(200);
    expect(sent.body.data).toMatchObject({ channel: "email", status: "sent" });
    setChannelProviderForTests("email", null);
    const off = await post(owner.headers, "/messages/test", {
      channel: "email",
      to: "owner@example.com",
      text: "Still there?",
    });
    expect(off.body.data).toMatchObject({ status: "skipped", provider: "none" });
  });
});

describe("consent per purpose and channel (CUS-07, D-166)", () => {
  it("records consents append-only, keeps the marketing flag and stops messages it does not allow", async () => {
    const { owner, branch } = await scene();
    const rahima = await customer(owner.headers, { marketingConsent: true });
    const initial = await get(owner.headers, `/consents?customerId=${rahima.id}`);
    expect(initial.status).toBe(200);
    expect(initial.body.data.history).toHaveLength(1);
    expect(initial.body.data.history[0]).toMatchObject({
      purpose: "marketing",
      action: "grant",
      noticeVersion: "1",
    });

    const clerk = await staff(branch.id, ["customer.view"]);
    const refused = await post(clerk.headers, "/consents", {
      id: newId(),
      customerId: rahima.id,
      purpose: "fulfilment",
      action: "withdraw",
      source: "counter",
    });
    expect(refused.status).toBe(403);

    const id = newId();
    const withdrawn = await post(owner.headers, "/consents", {
      id,
      customerId: rahima.id,
      purpose: "fulfilment",
      channel: "sms",
      action: "withdraw",
      source: "paper_form",
      note: "Asked at the counter",
    });
    expect(withdrawn.status, JSON.stringify(withdrawn.body)).toBe(201);
    const state = (
      withdrawn.body.data.states as { purpose: string; channel: string; allowed: boolean }[]
    ).filter((row) => row.purpose === "fulfilment");
    expect(state.find((row) => row.channel === "sms")?.allowed).toBe(false);
    expect(state.find((row) => row.channel === "email")?.allowed).toBe(true);

    // Service SMS stop; e-mail still goes.
    const result = await sendMessage({
      template: "order_delivered",
      values: { order: "ORD-3", name: "R", total: "Tk 1.00" },
      channels: ["sms", "email"],
      customerId: rahima.id,
    });
    expect(result.attempts.map((attempt) => [attempt.channel, attempt.status])).toEqual([
      ["sms", "skipped"],
      ["email", "sent"],
    ]);
    // Direct SMS sends honour it too (found by the number).
    const direct = await sendSms({
      to: rahima.phone,
      template: "order_delivered",
      values: { order: "Z" },
    });
    expect(direct.status).toBe("skipped");

    // Unticking marketing on the customer form is a withdrawal.
    const updated = await request(app)
      .patch(`/api/v1/customers/${rahima.id}`)
      .set(owner.headers)
      .send({ marketingConsent: false });
    expect(updated.status, JSON.stringify(updated.body)).toBe(200);
    const after = await get(owner.headers, `/consents?customerId=${rahima.id}`);
    expect(after.body.data.history[0]).toMatchObject({
      purpose: "marketing",
      action: "withdraw",
      source: "staff",
    });

    await withRollback(async (tx) => {
      await expectPgError(tx, "SS001", () =>
        tx.update(customerConsents).set({ action: "grant" }).where(eq(customerConsents.id, id)),
      );
    });
  });

  it("takes WhatsApp delivery reports and STOP replies through the signed webhook", async () => {
    const { owner } = await scene();
    const rahima = await customer(owner.headers, { marketingConsent: true });
    await mapWhatsapp(owner.headers, "order_delivered");
    const sent = await sendMessage({
      template: "order_delivered",
      values: { order: "ORD-5", name: "R", total: "Tk 1.00" },
      channels: ["whatsapp"],
      customerId: rahima.id,
    });
    const [row] = await db
      .select()
      .from(channelMessages)
      .where(eq(channelMessages.id, sent.id ?? ""));
    const ref = row?.providerRef ?? "";
    Object.assign(env, {
      WHATSAPP_APP_SECRET: "test-app-secret",
      WHATSAPP_VERIFY_TOKEN: "verify-me-please",
    });
    const payload = JSON.stringify({
      entry: [
        {
          changes: [
            {
              value: {
                statuses: [{ id: ref, status: "read" }],
                messages: [{ from: `88${rahima.phone}`, type: "text", text: { body: "stop" } }],
              },
            },
          ],
        },
      ],
    });
    const signature = `sha256=${createHmac("sha256", "test-app-secret").update(payload).digest("hex")}`;
    const unsigned = await request(app)
      .post("/api/v1/webhooks/whatsapp")
      .set("Content-Type", "application/json")
      .send(payload);
    expect(unsigned.status).toBe(401);
    const signed = await request(app)
      .post("/api/v1/webhooks/whatsapp")
      .set("Content-Type", "application/json")
      .set("X-Hub-Signature-256", signature)
      .send(payload);
    expect(signed.status, JSON.stringify(signed.body)).toBe(200);
    expect(signed.body.data).toEqual({ statuses: 1, consents: 1, messages: 0 });
    const [read] = await db
      .select()
      .from(channelMessages)
      .where(eq(channelMessages.id, sent.id ?? ""));
    expect(read).toMatchObject({ status: "read" });
    expect(read?.readAt).not.toBeNull();
    const consents = await get(owner.headers, `/consents?customerId=${rahima.id}`);
    expect(consents.body.data.history[0]).toMatchObject({
      purpose: "marketing",
      channel: "whatsapp",
      action: "withdraw",
      source: "whatsapp_reply",
      recordedBy: null,
    });
    // Marketing on other channels is unchanged; the customer flag too.
    const [flag] = await db.select().from(customers).where(eq(customers.id, rahima.id));
    expect(flag?.marketingConsent).toBe(true);

    const verified = await request(app).get(
      "/api/v1/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=verify-me-please&hub.challenge=12345",
    );
    expect(verified.status).toBe(200);
    expect(verified.text).toBe("12345");
    const wrong = await request(app).get(
      "/api/v1/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=nope-nope-nope&hub.challenge=1",
    );
    expect(wrong.status).toBe(403);
  });
});

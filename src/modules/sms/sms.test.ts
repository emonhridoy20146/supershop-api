import { businessDateOf, businessDateStart } from "@supershop/shared";
import { and, eq } from "drizzle-orm";
import request from "supertest";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../../app";
import { db } from "../../db/client";
import { notifications, smsMessages, users } from "../../db/schema";
import { buildBranch } from "../../test/builders";
import { actor } from "../inventory/doc-test-helpers";
import { devOutbox, setSmsProviderForTests, sslWirelessProvider } from "./provider";
import { ownerSummaryDue, sendOwnerDailySummary, sendSms } from "./sms.service";

const app = createApp();
type Headers = Record<string, string>;

async function setSetting(headers: Headers, key: string, value: unknown) {
  const res = await request(app).put(`/api/v1/settings/${key}`).set(headers).send({ value });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
}

let restore: Headers | null = null;
afterEach(() => {
  setSmsProviderForTests(null);
  vi.unstubAllGlobals();
});
afterAll(async () => {
  if (restore) await setSetting(restore, "sms.monthlyBudgetPaisa", 200_000);
});

async function rowOf(id: string) {
  const [row] = await db.select().from(smsMessages).where(eq(smsMessages.id, id));
  return row;
}

describe("SMS service (NTF-01, NTF-02, NTF-04)", () => {
  it("sends through the gateway, logs every message and never stores a sign-in code", async () => {
    const otp = await sendSms({
      to: "+880 1712-000111",
      template: "otp",
      values: { code: "482913", minutes: "5" },
    });
    expect(otp.status).toBe("sent");
    const otpRow = await rowOf(otp.id);
    expect(otpRow).toMatchObject({
      toPhone: "01712000111",
      purpose: "otp",
      provider: "log",
      segments: 1,
    });
    expect(otpRow?.body).not.toContain("482913");
    expect(otpRow?.body).toContain("******");
    expect(otpRow?.costPaisa).toBe(35);
    // What would have gone out (the log provider keeps it outside production).
    expect(devOutbox().at(-1)?.text).toContain("482913");

    const bad = await sendSms({
      to: "029123456",
      template: "order_delivered",
      values: { order: "ORD-1" },
    });
    expect(bad.status).toBe("failed");
    expect(await rowOf(bad.id)).toMatchObject({ status: "failed", costPaisa: 0 });

    // A gateway failure is logged, costs nothing and does not throw.
    setSmsProviderForTests({
      name: "test",
      send: () => Promise.resolve({ ok: false, error: "gateway refused (401): bad token" }),
    });
    const refused = await sendSms({
      to: "01712000222",
      template: "order_delivered",
      values: { order: "ORD-2" },
    });
    expect(refused.status).toBe("failed");
    expect(await rowOf(refused.id)).toMatchObject({
      provider: "test",
      costPaisa: 0,
      error: "gateway refused (401): bad token",
    });
  });

  it("skips messages over the monthly budget but still sends sign-in codes, and alerts the owner", async () => {
    const branch = await buildBranch(db);
    const owner = await actor({ roles: ["owner"] }, branch.id);
    restore = owner.headers;
    const before = await request(app).get("/api/v1/sms/budget").set(owner.headers);
    expect(before.status).toBe(200);
    // Room for exactly one more single-part message.
    await setSetting(owner.headers, "sms.monthlyBudgetPaisa", before.body.data.spentPaisa + 35);

    const first = await sendSms({
      to: "01712000333",
      template: "order_delivered",
      values: { order: "ORD-3" },
    });
    expect(first.status).toBe("sent");
    const second = await sendSms({
      to: "01712000333",
      template: "order_delivered",
      values: { order: "ORD-4" },
    });
    expect(second.status).toBe("skipped");
    expect(await rowOf(second.id)).toMatchObject({
      costPaisa: 0,
      error: "The monthly SMS budget is used up",
    });
    const code = await sendSms({
      to: "01712000333",
      template: "otp",
      values: { code: "111222", minutes: "5" },
    });
    expect(code.status).toBe("sent");

    const alerts = await db
      .select()
      .from(notifications)
      .where(and(eq(notifications.type, "sms.budget"), eq(notifications.roleKey, "owner")));
    expect(alerts.some((row) => (row.data as { level?: number }).level === 100)).toBe(true);

    const after = await request(app).get("/api/v1/sms/budget").set(owner.headers);
    expect(after.body.data.usedBp).toBeGreaterThanOrEqual(10_000);
    expect(after.body.data.remainingPaisa).toBe(0);
    expect(after.body.data.counts.skipped).toBeGreaterThanOrEqual(1);

    const log = await request(app)
      .get("/api/v1/sms/messages")
      .query({ status: "skipped", pageSize: 5 })
      .set(owner.headers);
    expect(log.status).toBe(200);
    expect(log.body.data[0].toPhone).toBe("0171****333");
    expect(log.body.data[0].route).toBe("masking");
    const promotional = await request(app)
      .get("/api/v1/sms/messages")
      .query({ route: "non_masking", pageSize: 5 })
      .set(owner.headers);
    expect(promotional.status).toBe(200);
    await setSetting(owner.headers, "sms.monthlyBudgetPaisa", 200_000);
  });

  it("lets the shop change a template within its placeholders, and put the default back", async () => {
    const branch = await buildBranch(db);
    const owner = await actor({ roles: ["owner"] }, branch.id);
    const cashier = await actor({ roles: ["cashier"], branchIds: [branch.id] }, branch.id);
    expect((await request(app).get("/api/v1/sms/templates").set(cashier.headers)).status).toBe(403);
    const list = await request(app).get("/api/v1/sms/templates").set(owner.headers);
    expect(list.status).toBe(200);
    expect(list.body.data.map((row: { key: string }) => row.key)).toContain("receipt_link");

    const wrong = await request(app)
      .put("/api/v1/sms/templates/order_delivered")
      .set(owner.headers)
      .send({ body: "Delivered {order}, password {password}" });
    expect(wrong.status).toBe(422);
    expect(wrong.body.error.details).toMatchObject({
      rule: "SMS_TEMPLATE_INVALID",
      unknown: ["password"],
    });
    const noCode = await request(app)
      .put("/api/v1/sms/templates/otp")
      .set(owner.headers)
      .send({ body: "Your {shop} code" });
    expect(noCode.status).toBe(422);

    const changed = await request(app)
      .put("/api/v1/sms/templates/order_delivered")
      .set(owner.headers)
      .send({ body: "{shop}: order {order} delivered. Thanks, {name}!" });
    expect(changed.status, JSON.stringify(changed.body)).toBe(200);
    expect(changed.body.data).toMatchObject({ isDefault: false });
    const sent = await sendSms({
      to: "01712000444",
      template: "order_delivered",
      values: { order: "ORD-5", name: "Rina" },
    });
    expect((await rowOf(sent.id))?.body).toMatch(/order ORD-5 delivered\. Thanks, Rina!$/);

    const reset = await request(app)
      .put("/api/v1/sms/templates/order_delivered")
      .set(owner.headers)
      .send({ body: null });
    expect(reset.body.data).toMatchObject({ isDefault: true });
  });
});

describe("owner's daily summary (NTF-02)", () => {
  it("texts each owner with a phone the day's figures when switched on", async () => {
    const branch = await buildBranch(db);
    const owner = await actor({ roles: ["owner"] }, branch.id);
    await db.update(users).set({ phone: "01799000555" }).where(eq(users.id, owner.id));
    expect(await sendOwnerDailySummary()).toEqual({ sent: 0, skipped: 0, waiting: false });
    await setSetting(owner.headers, "sms.ownerDailySummary", true);
    // 23:50 in Dhaka: due even if some shift was left open (RPT-08 fallback).
    const late = new Date(businessDateStart(businessDateOf(new Date())).getTime() + 1_430 * 60_000);
    try {
      const result = await sendOwnerDailySummary(late);
      expect(result.sent).toBeGreaterThanOrEqual(1);
      const texts = () =>
        db
          .select()
          .from(smsMessages)
          .where(and(eq(smsMessages.relatedType, "user"), eq(smsMessages.relatedId, owner.id)));
      const [row] = await texts();
      // Once a day: the next run leaves this owner out.
      await sendOwnerDailySummary(late);
      expect(await texts()).toHaveLength(1);
      expect(row).toMatchObject({
        template: "owner_daily_summary",
        toPhone: "01799000555",
        status: "sent",
      });
      expect(row?.body).toMatch(/sales Tk [\d,.]+ in \d+ bills, cash in hand Tk/);
    } finally {
      await setSetting(owner.headers, "sms.ownerDailySummary", false);
    }
  });
});

describe("when the owner's summary is due (RPT-08, D-228)", () => {
  const day = businessDateStart("2026-12-09").getTime();
  const at = (minutes: number) => new Date(day + minutes * 60_000);
  it("waits for the day's last shift to close, then sends; 23:45 at the latest", () => {
    expect(ownerSummaryDue({ today: 3, open: 1 }, at(21 * 60))).toBe(false);
    expect(ownerSummaryDue({ today: 3, open: 0 }, at(21 * 60))).toBe(true);
    // No shift opened yet today: wait (a shop that has not opened, or opens late).
    expect(ownerSummaryDue({ today: 0, open: 0 }, at(19 * 60))).toBe(false);
    expect(ownerSummaryDue({ today: 3, open: 2 }, at(23 * 60 + 44))).toBe(false);
    expect(ownerSummaryDue({ today: 3, open: 2 }, at(23 * 60 + 45))).toBe(true);
    expect(ownerSummaryDue({ today: 0, open: 0 }, at(23 * 60 + 45))).toBe(true);
  });
});

describe("SSL Wireless gateway adapter (NTF-01)", () => {
  const gateway = sslWirelessProvider({
    url: "https://sms.example.test/api/v3/send-sms",
    token: "secret-token",
    senderId: "SUPERSHOP",
  });
  const request = {
    messageId: "01938a3e-5f1c-7a2b-8c3d-4e5f6a7b8c9d",
    to: "01712345678",
    text: "Hi",
    template: "order_delivered",
    route: "masking" as const,
  };

  it("posts the message and reads the reference", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          status: "SUCCESS",
          status_code: 200,
          smsinfo: [{ sms_status: "SUCCESS", reference_id: "R-77" }],
        }),
        { status: 200 },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);
    expect(await gateway.send(request)).toEqual({ ok: true, providerRef: "R-77" });
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://sms.example.test/api/v3/send-sms");
    expect(JSON.parse(String(init.body))).toMatchObject({
      api_token: "secret-token",
      sid: "SUPERSHOP",
      msisdn: "8801712345678",
      sms: "Hi",
    });
  });

  it("reports refusals and outages without the token", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({ status: "FAILED", status_code: 4001, error_message: "Invalid token" }),
          {
            status: 200,
          },
        ),
      ),
    );
    const refused = await gateway.send(request);
    expect(refused).toEqual({ ok: false, error: "gateway refused (4001): Invalid token" });
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("fetch failed")));
    const down = await gateway.send(request);
    expect(down).toEqual({ ok: false, error: "gateway unreachable (TypeError)" });
    expect(JSON.stringify([refused, down])).not.toContain("secret-token");
  });

  it("sends promotions by the non-masking sender, and not at all without one (NTF-05)", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          status: "SUCCESS",
          status_code: 200,
          smsinfo: [{ sms_status: "SUCCESS", reference_id: "R-78" }],
        }),
        { status: 200 },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);
    const promo = { ...request, template: "offer", route: "non_masking" as const };
    expect(await gateway.send(promo)).toEqual({
      ok: false,
      error: "no non-masking sender is set up for promotional SMS",
    });
    expect(fetchMock).not.toHaveBeenCalled();
    const both = sslWirelessProvider({
      url: "https://sms.example.test/api/v3/send-sms",
      token: "secret-token",
      senderId: "SUPERSHOP",
      nonMasking: { senderId: "8809612345678", token: "promo-token" },
    });
    expect(await both.send(promo)).toEqual({ ok: true, providerRef: "R-78" });
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(JSON.parse(String(init.body))).toMatchObject({
      api_token: "promo-token",
      sid: "8809612345678",
    });
  });
});

import { addBusinessDays, businessDateOf } from "@supershop/shared";
import { and, desc, eq } from "drizzle-orm";
import request from "supertest";
import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../../app";
import { db } from "../../db/client";
import { auditLog, customers, smsMessages } from "../../db/schema";
import { newId } from "../../lib/ids";
import { resetRateLimits } from "../../middleware/rate-limit";
import { buildBranch } from "../../test/builders";
import { actor } from "../inventory/doc-test-helpers";
import { dueReminderToday, sendDueReminders } from "./credit-notify.service";
import { sealCustomer } from "../customers/sealed";

const app = createApp();

beforeEach(() => resetRateLimits());

function randomPhone(): string {
  return `018${String(Math.floor(Math.random() * 1e8)).padStart(8, "3")}`;
}

/** A credit customer with one opening balance due on `dueDate` (none when it is null). */
async function scene(phone: string | null, dueDate: string | null) {
  const branch = await buildBranch(db);
  const owner = await actor({ roles: ["owner"] }, branch.id);
  const manager = await actor({ roles: ["manager"], branchIds: [branch.id] }, branch.id);
  const customerId = newId();
  await db.insert(customers).values(
    sealCustomer({
      id: customerId,
      code: `C${customerId.slice(-7).toUpperCase()}`,
      name: "Rahim",
      phone,
      homeBranchId: branch.id,
    }),
  );
  await request(app)
    .post("/api/v1/credit-accounts")
    .set(owner.headers)
    .send({ customerId, limitPaisa: 1_000_000, reason: "Known" })
    .expect(201);
  if (dueDate) {
    await request(app)
      .post(`/api/v1/credit-accounts/${customerId}/opening-balances`)
      .set(manager.headers)
      .send({ id: newId(), amountPaisa: 25_000, dueDate, reference: "Khata", reason: "Paper book" })
      .expect(201);
  }
  return { branch, owner, manager, customerId };
}

async function reminders(customerId: string) {
  return db
    .select({ body: smsMessages.body })
    .from(smsMessages)
    .where(
      and(
        eq(smsMessages.template, "due_reminder"),
        eq(smsMessages.relatedType, "customer"),
        eq(smsMessages.relatedId, customerId),
      ),
    )
    .orderBy(desc(smsMessages.createdAt));
}

describe("which day a reminder goes (CRD-08, D-228)", () => {
  const rules = { daysBefore: 2, overdueEveryDays: 7 };
  it("reminds before the due date, the day after it and then every few days", () => {
    expect(dueReminderToday("2026-12-12", "2026-12-10", rules)).toBe(true);
    expect(dueReminderToday("2026-12-12", "2026-12-11", rules)).toBe(false);
    expect(dueReminderToday("2026-12-12", "2026-12-12", rules)).toBe(false);
    expect(dueReminderToday("2026-12-12", "2026-12-13", rules)).toBe(true);
    expect(dueReminderToday("2026-12-12", "2026-12-14", rules)).toBe(false);
    expect(dueReminderToday("2026-12-12", "2026-12-20", rules)).toBe(true);
    expect(dueReminderToday("2026-12-12", "2026-12-27", rules)).toBe(true);
    expect(
      dueReminderToday("2026-12-12", "2026-12-20", { daysBefore: 0, overdueEveryDays: 0 }),
    ).toBe(false);
    expect(
      dueReminderToday("2026-12-12", "2026-12-12", { daysBefore: 0, overdueEveryDays: 0 }),
    ).toBe(true);
  });
});

describe("due reminders by SMS (CRD-08, D-228)", () => {
  it("staff send one now with the amount, due date and balance, audited and rate-limited", async () => {
    const phone = randomPhone();
    const today = businessDateOf(new Date());
    const s = await scene(phone, today);
    const url = `/api/v1/credit-accounts/${s.customerId}/due-reminder`;
    const sent = await request(app).post(url).set(s.manager.headers).send();
    expect(sent.status, JSON.stringify(sent.body)).toBe(200);
    expect(sent.body.data).toMatchObject({
      amountPaisa: 25_000,
      dueDate: today,
      overdue: false,
      balancePaisa: 25_000,
    });
    expect(sent.body.data.sms.to).not.toContain(phone.slice(3, 8));
    const [sms] = await reminders(s.customerId);
    expect(sms?.body).toContain(today);
    expect(sms?.body).toContain("Balance");
    expect(sms?.body).toContain("250");
    const audited = await db
      .select({ action: auditLog.action })
      .from(auditLog)
      .where(
        and(eq(auditLog.entityId, s.customerId), eq(auditLog.action, "credit.due_reminder_sent")),
      );
    expect(audited).toHaveLength(1);

    const results = await Promise.all(
      [1, 2, 3].map(() => request(app).post(url).set(s.manager.headers).send()),
    );
    expect(results.map((res) => res.status)).toContain(429);
  });

  it("refuses an account with nothing open, a customer without a mobile and other roles", async () => {
    const empty = await scene(randomPhone(), null);
    const nothing = await request(app)
      .post(`/api/v1/credit-accounts/${empty.customerId}/due-reminder`)
      .set(empty.manager.headers)
      .send();
    expect(nothing.status).toBe(422);
    expect(nothing.body.error.details.rule).toBe("NOTHING_DUE");

    const noPhone = await scene(null, businessDateOf(new Date()));
    const url = `/api/v1/credit-accounts/${noPhone.customerId}/due-reminder`;
    const refused = await request(app).post(url).set(noPhone.manager.headers).send();
    expect(refused.status).toBe(422);
    expect(refused.body.error.details.rule).toBe("CUSTOMER_NO_PHONE");
    const picker = await actor(
      { roles: ["picker"], branchIds: [noPhone.branch.id] },
      noPhone.branch.id,
    );
    expect((await request(app).post(url).set(picker.headers).send()).status).toBe(403);
  });

  it("the morning job reminds two days ahead, once a day", async () => {
    const now = new Date();
    const dueDate = addBusinessDays(businessDateOf(now), 2);
    const s = await scene(randomPhone(), dueDate);
    const first = await sendDueReminders(now);
    expect(first.due).toBeGreaterThanOrEqual(1);
    expect(await reminders(s.customerId)).toHaveLength(1);
    const again = await sendDueReminders(now);
    expect(again.skipped).toBeGreaterThanOrEqual(1);
    expect(await reminders(s.customerId)).toHaveLength(1);
  });
});

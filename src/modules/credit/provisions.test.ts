import { addBusinessDays, businessDateOf } from "@supershop/shared";
import { and, eq } from "drizzle-orm";
import request from "supertest";
import { afterAll, describe, expect, it } from "vitest";
import { createApp } from "../../app";
import { db } from "../../db/client";
import { auditLog, creditAccounts, customers, journalEntries, journalLines } from "../../db/schema";
import { newId } from "../../lib/ids";
import { buildBranch, uniquePhone } from "../../test/builders";
import { actor } from "../inventory/doc-test-helpers";
import { applyAutoHolds, refreshAllOverdue } from "./credit-ledger.service";
import { sealCustomer } from "../customers/sealed";

const app = createApp();
const URL = "/api/v1/credit-accounts";
const today = businessDateOf(new Date());
type Headers = Record<string, string>;

const DEFAULT_RATES = { d0to7: 0, d8to15: 0, d16to30: 500, d31to60: 2500, over60: 5000 };
let restoreWith: Headers | null = null;

async function setRates(headers: Headers, value: Record<string, number>) {
  const res = await request(app)
    .put("/api/v1/settings/credit.provisionRatesBp")
    .set(headers)
    .send({ value });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
}

afterAll(async () => {
  if (restoreWith) await setRates(restoreWith, DEFAULT_RATES);
});

async function account(limitPaisa = 500_000) {
  const branch = await buildBranch(db);
  const owner = await actor({ roles: ["owner"] }, branch.id);
  const manager = await actor({ roles: ["manager"], branchIds: [branch.id] }, branch.id);
  const customerId = newId();
  await db.insert(customers).values(
    sealCustomer({
      id: customerId,
      code: `C${customerId.slice(-7).toUpperCase()}`,
      name: "Karim Traders",
      phone: uniquePhone(),
    }),
  );
  const opened = await request(app)
    .post(URL)
    .set(owner.headers)
    .send({ customerId, limitPaisa, reason: "Regular customer" });
  expect(opened.status, JSON.stringify(opened.body)).toBe(201);
  const opening = async (amountPaisa: number, dueDate: string) => {
    const res = await request(app)
      .post(`${URL}/${customerId}/opening-balances`)
      .set(manager.headers)
      .send({ id: newId(), amountPaisa, dueDate, reference: "Khata", reason: "From the book" });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
  };
  return { branch, owner, manager, customerId, opening };
}

async function accountRow(customerId: string) {
  const [row] = await db
    .select()
    .from(creditAccounts)
    .where(eq(creditAccounts.customerId, customerId));
  return row;
}

describe("automatic hold (CRD-18)", () => {
  it("holds an account overdue beyond grace and lifts the hold once it is clear", async () => {
    const { owner, customerId, opening } = await account();
    await opening(20_000, addBusinessDays(today, -5));
    await refreshAllOverdue();
    const first = await applyAutoHolds();
    expect(first.held).toBeGreaterThanOrEqual(1);
    expect(await accountRow(customerId)).toMatchObject({ status: "hold", autoHold: true });
    const view = await request(app).get(`${URL}/${customerId}`).set(owner.headers);
    expect(view.body.data).toMatchObject({ status: "hold", autoHold: true });
    expect(view.body.data.statusReason).toContain("overdue beyond the grace days");
    const [audited] = await db
      .select()
      .from(auditLog)
      .where(and(eq(auditLog.entityId, customerId), eq(auditLog.action, "credit.auto_hold")));
    expect(audited).toBeDefined();

    // Running again changes nothing.
    await applyAutoHolds();
    expect(await accountRow(customerId)).toMatchObject({ status: "hold", autoHold: true });

    // Settled (written off here), the hold the system put on comes off by itself.
    const off = await request(app)
      .post(`${URL}/${customerId}/write-off`)
      .set(owner.headers)
      .send({ id: newId(), reason: "Shop closed" });
    expect(off.status, JSON.stringify(off.body)).toBe(201);
    const second = await applyAutoHolds();
    expect(second.released).toBeGreaterThanOrEqual(1);
    expect(await accountRow(customerId)).toMatchObject({
      status: "active",
      autoHold: false,
      statusReason: null,
    });
  });

  it("holds an account over its limit, and never lifts a hold a person put on", async () => {
    const over = await account(10_000);
    await over.opening(15_000, addBusinessDays(today, 20));
    await applyAutoHolds();
    const held = await accountRow(over.customerId);
    expect(held).toMatchObject({ status: "hold", autoHold: true });
    expect(held?.statusReason).toContain("over the limit");

    // A manager takes the decision over: the hold is now theirs.
    const manual = await request(app)
      .post(`${URL}/${over.customerId}/status`)
      .set(over.owner.headers)
      .send({ status: "hold", reason: "Talked to the customer" });
    expect(manual.status, JSON.stringify(manual.body)).toBe(200);
    expect(await accountRow(over.customerId)).toMatchObject({ status: "hold", autoHold: false });
    const limit = await request(app)
      .post(`${URL}/${over.customerId}/limit`)
      .set(over.owner.headers)
      .send({ limitPaisa: 50_000, reason: "Raised" });
    expect(limit.status, JSON.stringify(limit.body)).toBe(200);
    await applyAutoHolds();
    expect(await accountRow(over.customerId)).toMatchObject({ status: "hold", autoHold: false });
  });
});

describe("doubtful-debt provision (CRD-22)", () => {
  it("previews, posts by branch, refuses an unchanged repost and releases", async () => {
    const { branch, owner, manager, customerId, opening } = await account();
    restoreWith = owner.headers;
    await opening(40_000, addBusinessDays(today, 20));
    await opening(10_001, addBusinessDays(today, 20));
    await setRates(owner.headers, { ...DEFAULT_RATES, d0to7: 1_000 });

    const denied = await request(app).get("/api/v1/credit-provisions/preview").set(manager.headers);
    expect(denied.status).toBe(403);

    const preview = await request(app).get("/api/v1/credit-provisions/preview").set(owner.headers);
    expect(preview.status, JSON.stringify(preview.body)).toBe(200);
    const mine = (body: { branches: { branch: { id: string } }[] }) =>
      body.branches.find((row) => row.branch.id === branch.id);
    // 10% of 50,001 paisa, half up.
    expect(mine(preview.body.data)).toMatchObject({
      requiredPaisa: 5_000,
      currentPaisa: 0,
      changePaisa: 5_000,
    });
    expect(preview.body.data.buckets[0]).toMatchObject({ bucket: "d0to7", rateBp: 1_000 });

    const id = newId();
    const posted = await request(app)
      .post("/api/v1/credit-provisions")
      .set(owner.headers)
      .send({ id, reason: "Month end" });
    expect(posted.status, JSON.stringify(posted.body)).toBe(201);
    expect(posted.body.data).toMatchObject({ id, asOf: today, reason: "Month end" });
    expect(mine(posted.body.data)).toMatchObject({ changePaisa: 5_000 });
    const again = await request(app)
      .post("/api/v1/credit-provisions")
      .set(owner.headers)
      .send({ id, reason: "Month end" });
    expect(again.status).toBe(200);

    const [entry] = await db
      .select()
      .from(journalEntries)
      .where(
        and(eq(journalEntries.sourceType, "credit_provision"), eq(journalEntries.sourceId, id)),
      );
    expect(entry?.id).toBe(posted.body.data.journalEntryId);
    const lines = await db
      .select()
      .from(journalLines)
      .where(
        and(
          eq(journalLines.journalEntryId, posted.body.data.journalEntryId),
          eq(journalLines.branchId, branch.id),
        ),
      );
    expect(lines.map((line) => [line.debitPaisa, line.creditPaisa]).sort()).toEqual(
      [
        [0, 5_000],
        [5_000, 0],
      ].sort(),
    );

    const unchanged = await request(app)
      .post("/api/v1/credit-provisions")
      .set(owner.headers)
      .send({ id: newId(), reason: "Again" });
    expect(unchanged.status).toBe(422);
    expect(unchanged.body.error.details.rule).toBe("PROVISION_UNCHANGED");

    // The bills are written off: the provision for this branch is released.
    const off = await request(app)
      .post(`${URL}/${customerId}/write-off`)
      .set(owner.headers)
      .send({ id: newId(), reason: "Shop closed" });
    expect(off.status).toBe(201);
    const release = await request(app)
      .post("/api/v1/credit-provisions")
      .set(owner.headers)
      .send({ id: newId(), reason: "After write-off" });
    expect(release.status, JSON.stringify(release.body)).toBe(201);
    expect(mine(release.body.data)).toMatchObject({
      requiredPaisa: 0,
      currentPaisa: 5_000,
      changePaisa: -5_000,
    });

    const history = await request(app).get("/api/v1/credit-provisions").set(owner.headers);
    expect(history.status).toBe(200);
    expect(history.body.meta.total).toBeGreaterThanOrEqual(2);
    const future = await request(app)
      .get("/api/v1/credit-provisions/preview")
      .query({ asOf: addBusinessDays(today, 1) })
      .set(owner.headers);
    expect(future.status).toBe(400);
  });
});

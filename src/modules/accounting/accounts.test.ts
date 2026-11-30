import { addBusinessDays, businessDateOf, priceCart, type PosCatalogDto } from "@supershop/shared";
import { eq } from "drizzle-orm";
import request from "supertest";
import { afterAll, describe, expect, it } from "vitest";
import { createApp } from "../../app";
import { db } from "../../db/client";
import { auditLog, business, cashAccounts } from "../../db/schema";
import { newId } from "../../lib/ids";
import {
  buildBusiness,
  buildProduct,
  buildRole,
  buildTerminal,
  uniqueBranchCode,
} from "../../test/builders";
import { actor, branchScene, openStock } from "../inventory/doc-test-helpers";

const app = createApp();

async function ensureBusiness() {
  const [row] = await db.select().from(business).limit(1);
  return row ?? (await buildBusiness(db));
}

afterAll(async () => {
  await db.update(business).set({ periodLockDate: null });
});

describe("chart of accounts (ACC-01)", () => {
  it("lists the system accounts, adds sub-accounts and protects the system ones", async () => {
    const { owner } = await branchScene();
    const listed = await request(app).get("/api/v1/accounts").set(owner.headers);
    expect(listed.status).toBe(200);
    const all: { id: string; code: string; type: string; systemKey: string | null }[] =
      listed.body.data;
    const general = all.find((account) => account.systemKey === "general_expenses");
    const sales = all.find((account) => account.systemKey === "sales");
    if (!general || !sales) throw new Error("system accounts missing");

    const code = String(70_000 + Math.floor(Math.random() * 9_999));
    const id = newId();
    const created = await request(app)
      .post("/api/v1/accounts")
      .set(owner.headers)
      .send({ id, code, name: "Generator fuel", type: "expense", parentId: general.id });
    expect(created.status).toBe(201);
    expect(created.body.data).toMatchObject({ code, parentId: general.id, systemKey: null });
    // Same id again: idempotent.
    const replay = await request(app)
      .post("/api/v1/accounts")
      .set(owner.headers)
      .send({ id, code, name: "Generator fuel", type: "expense", parentId: general.id });
    expect(replay.status).toBe(200);

    const duplicate = await request(app)
      .post("/api/v1/accounts")
      .set(owner.headers)
      .send({ id: newId(), code, name: "Another", type: "expense", parentId: null });
    expect(duplicate.status).toBe(409);

    const wrongParent = await request(app)
      .post("/api/v1/accounts")
      .set(owner.headers)
      .send({ id: newId(), code: `${code}1`, name: "Odd", type: "expense", parentId: sales.id });
    expect(wrongParent.status).toBe(422);
    expect(wrongParent.body.error.details.rule).toBe("ACCOUNT_PARENT_TYPE");

    const offSystem = await request(app)
      .patch(`/api/v1/accounts/${sales.id}`)
      .set(owner.headers)
      .send({ isActive: false });
    expect(offSystem.status).toBe(422);
    expect(offSystem.body.error.details.rule).toBe("ACCOUNT_SYSTEM");

    const renamed = await request(app)
      .patch(`/api/v1/accounts/${id}`)
      .set(owner.headers)
      .send({ name: "Generator diesel", isActive: false });
    expect(renamed.status).toBe(200);
    expect(renamed.body.data).toMatchObject({ name: "Generator diesel", isActive: false });
    const audits = await db.select().from(auditLog).where(eq(auditLog.entityId, id));
    expect(audits.map((row) => row.action).sort()).toEqual(["account.created", "account.updated"]);
  });

  it("closes the endpoints to staff without the accounting permissions", async () => {
    const { keeper } = await branchScene();
    expect((await request(app).get("/api/v1/accounts").set(keeper.headers)).status).toBe(403);
    const posted = await request(app)
      .post("/api/v1/accounts")
      .set(keeper.headers)
      .send({ id: newId(), code: "9999", name: "X", type: "expense", parentId: null });
    expect(posted.status).toBe(403);
  });

  it("gives every new branch its till and safe cash accounts", async () => {
    const { owner } = await branchScene();
    const res = await request(app)
      .post("/api/v1/branches")
      .set(owner.headers)
      .send({ id: newId(), code: uniqueBranchCode(), name: "Cash branch" });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const rows = await db
      .select()
      .from(cashAccounts)
      .where(eq(cashAccounts.branchId, res.body.data.id));
    expect(rows.map((row) => row.type).sort()).toEqual(["safe", "till"]);
  });
});

describe("trial balance (ACC-06, ACC-02)", () => {
  it("balances to zero after a scripted day in a branch", async () => {
    const { branch, owner } = await branchScene();
    const terminal = await buildTerminal(db, { branchId: branch.id });
    const cashier = await actor({ roles: ["cashier"], branchIds: [branch.id] }, branch.id);
    const shift = await request(app)
      .post("/api/v1/shifts")
      .set(cashier.headers)
      .send({ id: newId(), terminalId: terminal.id, openingFloatPaisa: 50_000 });
    expect(shift.status).toBe(201);
    const rice = await buildProduct(db, { vatRateBp: 0, variant: { pricePaisa: 7_500 } });
    const oil = await buildProduct(db, { vatRateBp: 1500, variant: { pricePaisa: 23_050 } });
    await openStock(app, owner.headers, [
      { variantId: rice.variant.id, qtyMilli: 50_000, unitCostPaisa: 6_000 },
      { variantId: oil.variant.id, qtyMilli: 10_000, unitCostPaisa: 18_000 },
    ]);
    const catalog: PosCatalogDto = (
      await request(app).get("/api/v1/pos/catalog").set(cashier.headers)
    ).body.data;
    for (const [variantId, qtyMilli] of [
      [rice.variant.id, 3_000],
      [oil.variant.id, 1_000],
      [rice.variant.id, 2_000],
    ] as const) {
      const lines = [{ id: newId(), variantId, qtyMilli }];
      const payments = [{ method: "cash" as const, amountPaisa: 100_000 }];
      const priced = priceCart(
        { branchId: branch.id, channel: "pos", at: new Date().toISOString(), lines, payments },
        { items: catalog.items, promotions: catalog.promotions },
        catalog.rules,
      );
      const sold = await request(app)
        .post("/api/v1/sales")
        .set(cashier.headers)
        .send({ id: newId(), lines, payments, expectedTotalPaisa: priced.totals.totalPaisa });
      expect(sold.status, JSON.stringify(sold.body)).toBe(201);
    }

    const today = businessDateOf(new Date());
    const tb = await request(app)
      .get("/api/v1/accounts/trial-balance")
      .query({ branchId: branch.id, from: today, to: today })
      .set(owner.headers);
    expect(tb.status).toBe(200);
    const data = tb.body.data;
    expect(data.rows.length).toBeGreaterThan(3);
    expect(data.totalDebitPaisa).toBe(data.totalCreditPaisa);
    expect(
      data.rows.reduce((sum: number, row: { balancePaisa: number }) => sum + row.balancePaisa, 0),
    ).toBe(0);
    const byKey = (code: string) =>
      data.rows.find((row: { account: { code: string } }) => row.account.code === code);
    expect(byKey("1100")).toBeDefined();

    // The whole company balances too.
    const all = await request(app).get("/api/v1/accounts/trial-balance").set(owner.headers);
    expect(all.status).toBe(200);
    expect(all.body.data.totalDebitPaisa).toBe(all.body.data.totalCreditPaisa);

    // A branch user must pick a branch, and only one of theirs.
    const accountant = await actor({ roles: ["accountant"], branchIds: [branch.id] }, branch.id);
    const noBranch = await request(app)
      .get("/api/v1/accounts/trial-balance")
      .set(accountant.headers);
    expect(noBranch.status).toBe(422);
    const other = await branchScene();
    const foreign = await request(app)
      .get("/api/v1/accounts/trial-balance")
      .query({ branchId: other.branch.id })
      .set(accountant.headers);
    expect(foreign.status).toBe(403);
  });
});

describe("accounting period (ORG-09, ACC-07)", () => {
  it("locks up to yesterday, refuses the future, and lets only the owner reopen", async () => {
    await ensureBusiness();
    const { owner, branch } = await branchScene();
    const role = await buildRole(db, { permissions: ["account.view", "period_lock.update"] });
    const closer = await actor({ roles: [role], branchIds: [branch.id] }, branch.id);
    const today = businessDateOf(new Date());
    const yesterday = addBusinessDays(today, -1);
    const lastWeek = addBusinessDays(today, -7);
    try {
      const future = await request(app)
        .patch("/api/v1/accounting-period")
        .set(owner.headers)
        .send({ periodLockDate: today, reason: "Month end" });
      expect(future.status).toBe(422);
      expect(future.body.error.details.rule).toBe("PERIOD_LOCK_INVALID");

      const locked = await request(app)
        .patch("/api/v1/accounting-period")
        .set(closer.headers)
        .send({ periodLockDate: yesterday, reason: "Books closed" });
      expect(locked.status).toBe(200);
      expect(locked.body.data.periodLockDate).toBe(yesterday);

      const back = await request(app)
        .patch("/api/v1/accounting-period")
        .set(closer.headers)
        .send({ periodLockDate: lastWeek, reason: "Fix an entry" });
      expect(back.status).toBe(422);

      const reopened = await request(app)
        .patch("/api/v1/accounting-period")
        .set(owner.headers)
        .send({ periodLockDate: null, reason: "Correct a supplier bill" });
      expect(reopened.status).toBe(200);
      expect(reopened.body.data.periodLockDate).toBeNull();
      const audits = await db.select().from(auditLog).where(eq(auditLog.action, "period.updated"));
      expect(audits.some((row) => row.reason === "Correct a supplier bill")).toBe(true);

      const noReason = await request(app)
        .patch("/api/v1/accounting-period")
        .set(owner.headers)
        .send({ periodLockDate: yesterday });
      expect(noReason.status).toBe(400);
    } finally {
      await db.update(business).set({ periodLockDate: null });
    }
  });
});

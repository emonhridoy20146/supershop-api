import { addBusinessDays, businessDateOf } from "@supershop/shared";
import { and, eq } from "drizzle-orm";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { db } from "../../db/client";
import {
  accounts,
  cashMovements,
  expenses,
  journalEntries,
  journalLines,
  recurringExpenses,
} from "../../db/schema";
import { newId } from "../../lib/ids";
import { buildTerminal, uniqueBranchCode } from "../../test/builders";
import { actor } from "../inventory/doc-test-helpers";
import { app, scene, type Headers } from "../purchasing/test-support";

const today = businessDateOf(new Date());

async function setup() {
  const { owner } = await scene();
  const res = await request(app)
    .post("/api/v1/branches")
    .set(owner.headers)
    .send({ id: newId(), code: uniqueBranchCode(), name: "Expense branch" });
  expect(res.status).toBe(201);
  const branchId = res.body.data.id as string;
  const headers = { ...owner.headers, "x-branch-id": branchId };
  const cash = await request(app).get("/api/v1/cash-accounts").query({ branchId }).set(headers);
  const own = (type: string) =>
    cash.body.data.find(
      (row: { type: string; branch: { id: string } | null }) =>
        row.type === type && row.branch?.id === branchId,
    ).id as string;
  const categories = await request(app).get("/api/v1/expense-categories").set(headers);
  expect(categories.status).toBe(200);
  const category = (name: string) =>
    categories.body.data.find((row: { name: string }) => row.name === name).id as string;
  return { owner, headers, branchId, safe: own("safe"), till: own("till"), category };
}

async function capital(headers: Headers, cashAccountId: string, amountPaisa: number) {
  const res = await request(app)
    .post("/api/v1/owner-transactions")
    .set(headers)
    .send({ id: newId(), type: "capital", cashAccountId, amountPaisa, note: "Opening cash" });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.data;
}

async function journalBySystemKey(sourceType: string, sourceId: string) {
  const entries = await db
    .select()
    .from(journalEntries)
    .where(and(eq(journalEntries.sourceType, sourceType), eq(journalEntries.sourceId, sourceId)));
  const net = new Map<string, number>();
  for (const entry of entries) {
    const rows = await db
      .select({
        key: accounts.systemKey,
        code: accounts.code,
        debit: journalLines.debitPaisa,
        credit: journalLines.creditPaisa,
      })
      .from(journalLines)
      .innerJoin(accounts, eq(accounts.id, journalLines.accountId))
      .where(eq(journalLines.journalEntryId, entry.id));
    for (const row of rows) {
      const key = row.key ?? row.code;
      net.set(key, (net.get(key) ?? 0) + row.debit - row.credit);
    }
  }
  return { entries: entries.length, net: Object.fromEntries(net) };
}

function expense(headers: Headers, body: object) {
  return request(app).post("/api/v1/expenses").set(headers).send(body);
}

describe("expenses (ACC-03, ACC-08) and owner transactions (ACC-04)", () => {
  it("records capital, expenses, salaries and advances, and reverses one", async () => {
    const { owner, headers, branchId, safe, category } = await setup();
    const rent = category("Rent");
    const short = await expense(headers, {
      id: newId(),
      categoryId: rent,
      amountPaisa: 1_000,
      cashAccountId: safe,
    });
    expect(short.body.error.details.rule).toBe("CASH_INSUFFICIENT");

    const put = await capital(headers, safe, 1_000_000);
    expect(put.number).toMatch(/OW/);
    expect((await journalBySystemKey("owner_transaction", put.id)).net).toEqual({
      cash_safe: 1_000_000,
      capital: -1_000_000,
    });

    const id = newId();
    const paid = await expense(headers, {
      id,
      categoryId: rent,
      amountPaisa: 250_000,
      cashAccountId: safe,
      payee: "Landlord",
    });
    expect(paid.status, JSON.stringify(paid.body)).toBe(201);
    expect(paid.body.data).toMatchObject({
      kind: "expense",
      category: { id: rent },
      amountPaisa: 250_000,
    });
    expect(paid.body.data.number).toMatch(/EX/);
    expect((await journalBySystemKey("expense", id)).net).toEqual({
      rent: 250_000,
      cash_safe: -250_000,
    });

    const staff = await actor({ roles: ["cashier"], branchIds: [branchId] }, branchId);
    expect(
      (
        await expense(headers, {
          id: newId(),
          kind: "salary",
          categoryId: category("Salaries and wages"),
          amountPaisa: 100,
          cashAccountId: safe,
        })
      ).status,
    ).toBe(400);
    const salary = await expense(headers, {
      id: newId(),
      kind: "salary",
      categoryId: category("Salaries and wages"),
      amountPaisa: 120_000,
      cashAccountId: safe,
      staffUserId: staff.id,
    });
    expect(salary.status).toBe(201);
    expect(salary.body.data.staff).toMatchObject({ id: staff.id });
    const advanceId = newId();
    const advance = await expense(headers, {
      id: advanceId,
      kind: "staff_advance",
      categoryId: category("Salaries and wages"),
      amountPaisa: 30_000,
      cashAccountId: safe,
      staffUserId: staff.id,
    });
    expect(advance.status).toBe(201);
    expect((await journalBySystemKey("expense", advanceId)).net).toEqual({
      staff_advances: 30_000,
      cash_safe: -30_000,
    });

    const reversed = await request(app)
      .post(`/api/v1/expenses/${id}/reverse`)
      .set(headers)
      .send({ reason: "Paid twice" });
    expect(reversed.status).toBe(200);
    expect(reversed.body.data).toMatchObject({
      reversalReason: "Paid twice",
      reversedBy: { id: owner.user.id },
    });
    expect(await journalBySystemKey("expense", id)).toEqual({
      entries: 2,
      net: { rent: 0, cash_safe: 0 },
    });
    expect(
      (
        await request(app)
          .post(`/api/v1/expenses/${id}/reverse`)
          .set(headers)
          .send({ reason: "Again" })
      ).body.error.details.rule,
    ).toBe("ALREADY_REVERSED");

    const listed = await request(app)
      .get("/api/v1/expenses")
      .query({ branchId, state: "active" })
      .set(headers);
    expect(listed.body.meta).toMatchObject({ total: 2, activePaisa: 150_000 });

    const drawing = await request(app)
      .post("/api/v1/owner-transactions")
      .set(headers)
      .send({ id: newId(), type: "drawing", cashAccountId: safe, amountPaisa: 50_000 });
    expect(drawing.status).toBe(201);
    const drawings = await request(app)
      .get("/api/v1/owner-transactions")
      .query({ branchId, type: "drawing" })
      .set(headers);
    expect(drawings.body.meta.total).toBe(1);
  });

  it("pays from the till through the payer's drawer and puts it back on reversal", async () => {
    const { headers, branchId, till, category } = await setup();
    const terminal = await buildTerminal(db, { branchId });
    expect(
      (
        await request(app)
          .post("/api/v1/shifts")
          .set(headers)
          .send({ id: newId(), terminalId: terminal.id, openingFloatPaisa: 50_000 })
      ).status,
    ).toBe(201);
    const id = newId();
    const paid = await expense(headers, {
      id,
      categoryId: category("General expenses"),
      amountPaisa: 2_000,
      cashAccountId: till,
      payee: "Tea for staff",
    });
    expect(paid.status, JSON.stringify(paid.body)).toBe(201);
    expect(
      (
        await request(app)
          .post(`/api/v1/expenses/${id}/reverse`)
          .set(headers)
          .send({ reason: "Wrong" })
      ).status,
    ).toBe(200);
    const moves = await db.select().from(cashMovements).where(eq(cashMovements.refId, id));
    expect(moves.map((move) => [move.type, move.amountPaisa]).sort()).toEqual([
      ["cash_in", 2_000],
      ["cash_out", -2_000],
    ]);
    // Owner money never goes through a till.
    const viaTill = await request(app)
      .post("/api/v1/owner-transactions")
      .set(headers)
      .send({ id: newId(), type: "capital", cashAccountId: till, amountPaisa: 100 });
    expect(viaTill.body.error.details.rule).toBe("PAYMENT_ACCOUNT_INVALID");
  });

  it("adds categories only on expense accounts and generates recurring expenses once per month", async () => {
    const { headers, branchId, safe, category } = await setup();
    const [sales] = await db.select().from(accounts).where(eq(accounts.systemKey, "sales"));
    const [general] = await db
      .select()
      .from(accounts)
      .where(eq(accounts.systemKey, "general_expenses"));
    if (!sales || !general) throw new Error("accounts missing");
    const bad = await request(app)
      .post("/api/v1/expense-categories")
      .set(headers)
      .send({ id: newId(), name: `Odd ${newId().slice(-5)}`, accountId: sales.id });
    expect(bad.body.error.details.rule).toBe("EXPENSE_CATEGORY_INVALID");
    const good = await request(app)
      .post("/api/v1/expense-categories")
      .set(headers)
      .send({ id: newId(), name: `Generator ${newId().slice(-5)}`, accountId: general.id });
    expect(good.status).toBe(201);

    await capital(headers, safe, 500_000);
    const recurringId = newId();
    const created = await request(app)
      .post("/api/v1/recurring-expenses")
      .set(headers)
      .send({
        id: recurringId,
        categoryId: category("Electricity, water and gas"),
        amountPaisa: 40_000,
        dayOfMonth: 1,
        cashAccountId: safe,
      });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    // As if it had been set up about two months ago.
    const twoMonthsAgo = new Date(`${addBusinessDays(today, -62)}T06:00:00Z`);
    await db
      .update(recurringExpenses)
      .set({ createdAt: twoMonthsAgo })
      .where(eq(recurringExpenses.id, recurringId));
    const run = await request(app)
      .post("/api/v1/recurring-expenses/generate")
      .set(headers)
      .send({ branchId });
    expect(run.status, JSON.stringify(run.body)).toBe(200);
    const generated = await db.select().from(expenses).where(eq(expenses.recurringId, recurringId));
    expect(generated.length).toBeGreaterThanOrEqual(2);
    expect(
      generated.every((row) => row.businessDate.endsWith("-01") && row.amountPaisa === 40_000),
    ).toBe(true);
    const again = await request(app)
      .post("/api/v1/recurring-expenses/generate")
      .set(headers)
      .send({ branchId });
    expect(again.body.data.created).toBe(0);
    const listed = await request(app)
      .get("/api/v1/recurring-expenses")
      .query({ branchId })
      .set(headers);
    const item = listed.body.data.find((row: { id: string }) => row.id === recurringId);
    expect(item.nextDueOn > today).toBe(true);
    expect(item.lastGeneratedOn).toBe(
      generated
        .map((row) => row.businessDate)
        .sort()
        .at(-1),
    );

    const fromTill = await request(app)
      .patch(`/api/v1/recurring-expenses/${recurringId}`)
      .set(headers)
      .send({ cashAccountId: (await setup()).till });
    expect(fromTill.status).toBe(422);
  });
});

describe("manual journal entries (ACC-05)", () => {
  it("posts balanced entries, refuses sub-ledger accounts, and reverses them", async () => {
    const { headers, branchId } = await setup();
    const keyed = async (key: string) => {
      const [row] = await db.select().from(accounts).where(eq(accounts.systemKey, key));
      if (!row) throw new Error(key);
      return row.id;
    };
    const id = newId();
    const body = {
      id,
      businessDate: today,
      branchId,
      memo: "Bank charges for November",
      lines: [
        { accountId: await keyed("general_expenses"), debitPaisa: 11_500 },
        { accountId: await keyed("bank"), creditPaisa: 11_500 },
      ],
    };
    const posted = await request(app).post("/api/v1/journal-entries").set(headers).send(body);
    expect(posted.status, JSON.stringify(posted.body)).toBe(201);
    expect(posted.body.data).toMatchObject({ sourceType: "manual", totalPaisa: 11_500 });
    expect(posted.body.data.lines).toHaveLength(2);
    expect(
      (await request(app).post("/api/v1/journal-entries").set(headers).send(body)).status,
    ).toBe(200);

    const locked = await request(app)
      .post("/api/v1/journal-entries")
      .set(headers)
      .send({
        ...body,
        id: newId(),
        lines: [
          { accountId: await keyed("inventory"), debitPaisa: 100 },
          { accountId: await keyed("capital"), creditPaisa: 100 },
        ],
      });
    expect(locked.body.error.details.rule).toBe("JOURNAL_ACCOUNT_LOCKED");

    const reversed = await request(app)
      .post(`/api/v1/journal-entries/${posted.body.data.id}/reverse`)
      .set(headers)
      .send({ reason: "Charged twice" });
    expect(reversed.status).toBe(200);
    expect(reversed.body.data.reversalOfId).toBe(posted.body.data.id);
    const original = await request(app)
      .get(`/api/v1/journal-entries/${posted.body.data.id}`)
      .set(headers);
    expect(original.body.data.reversedById).toBe(reversed.body.data.id);

    const listed = await request(app)
      .get("/api/v1/journal-entries")
      .query({ branchId, sourceType: "manual" })
      .set(headers);
    expect(listed.body.meta.total).toBe(2);

    const cashier = await actor({ roles: ["cashier"], branchIds: [branchId] }, branchId);
    expect(
      (await request(app).post("/api/v1/journal-entries").set(cashier.headers).send(body)).status,
    ).toBe(403);
  });
});

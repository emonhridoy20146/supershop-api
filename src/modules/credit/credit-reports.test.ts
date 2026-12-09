import { addBusinessDays, businessDateOf } from "@supershop/shared";
import { and, eq } from "drizzle-orm";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { createApp } from "../../app";
import { db } from "../../db/client";
import { accounts, creditInvoices, customers, journalEntries, journalLines } from "../../db/schema";
import { newId } from "../../lib/ids";
import { buildBranch, uniquePhone } from "../../test/builders";
import { actor } from "../inventory/doc-test-helpers";
import { sealCustomer } from "../customers/sealed";

const app = createApp();
const URL = "/api/v1/credit-accounts";
const today = businessDateOf(new Date());

async function world() {
  const branch = await buildBranch(db);
  const owner = await actor({ roles: ["owner"] }, branch.id);
  const manager = await actor({ roles: ["manager"], branchIds: [branch.id] }, branch.id);
  const customerId = newId();
  const phone = uniquePhone();
  await db.insert(customers).values(
    sealCustomer({
      id: customerId,
      code: `C${customerId.slice(-7).toUpperCase()}`,
      name: "Rahima Store",
      phone,
    }),
  );
  const opened = await request(app)
    .post(URL)
    .set(owner.headers)
    .send({ customerId, limitPaisa: 500_000, reason: "Regular customer" });
  expect(opened.status).toBe(201);
  const opening = async (amountPaisa: number, dueDate: string, reference: string) => {
    const id = newId();
    const res = await request(app)
      .post(`${URL}/${customerId}/opening-balances`)
      .set(manager.headers)
      .send({ id, amountPaisa, dueDate, reference, reason: "From the paper book" });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    return id;
  };
  const old = await opening(20_000, addBusinessDays(today, -10), "Khata p. 3");
  const fresh = await opening(15_000, addBusinessDays(today, 20), "Khata p. 9");
  return { branch, owner, manager, customerId, old, fresh, phone };
}

describe("credit ageing, overdue list and statement (CRD-07, CRD-09)", () => {
  it("ages open bills, lists the overdue ones and prints a statement", async () => {
    const { branch, owner, customerId, old, fresh, phone } = await world();
    const ageingAt = (asOf: string) =>
      request(app)
        .get("/api/v1/credit-reports/ageing")
        .query({ branchId: branch.id, asOf })
        .set(owner.headers);
    const ageing = await ageingAt(today);
    expect(ageing.status, JSON.stringify(ageing.body)).toBe(200);
    expect(ageing.body.data.rows).toHaveLength(1);
    expect(ageing.body.data.rows[0]).toMatchObject({
      customer: { id: customerId },
      outstandingPaisa: 35_000,
      overduePaisa: 20_000,
      oldestDueDate: addBusinessDays(today, -10),
      items: 2,
      buckets: { d0to7: 35_000, d8to15: 0, d16to30: 0, d31to60: 0, over60: 0 },
    });
    expect(ageing.body.data.totals.outstandingPaisa).toBe(35_000);
    // Forty days on, both bills are 40 days old and both are past due.
    const later = (await ageingAt(addBusinessDays(today, 40))).body.data.rows[0];
    expect(later).toMatchObject({ overduePaisa: 35_000, buckets: { d31to60: 35_000, d0to7: 0 } });

    const overdue = await request(app)
      .get("/api/v1/credit-reports/overdue")
      .query({ branchId: branch.id })
      .set(owner.headers);
    expect(overdue.status).toBe(200);
    expect(overdue.body.data.map((row: { id: string }) => row.id)).toEqual([old]);
    expect(overdue.body.data[0]).toMatchObject({
      daysOverdue: 10,
      customer: { name: "Rahima Store" },
    });
    expect(overdue.body.meta.outstandingPaisa).toBe(20_000);
    const lateOnly = await request(app)
      .get("/api/v1/credit-reports/overdue")
      .query({ branchId: branch.id, minDaysOverdue: 11 })
      .set(owner.headers);
    expect(lateOnly.body.meta.total).toBe(0);

    const statement = await request(app).get(`${URL}/${customerId}/statement`).set(owner.headers);
    expect(statement.status).toBe(200);
    expect(statement.body.data).toMatchObject({
      customer: { id: customerId, phone },
      openingBalancePaisa: 0,
      debitsPaisa: 35_000,
      creditsPaisa: 0,
      closingBalancePaisa: 35_000,
      limitPaisa: 500_000,
    });
    expect(statement.body.data.entries).toHaveLength(2);
    expect(statement.body.data.openItems.map((item: { id: string }) => item.id).sort()).toEqual(
      [old, fresh].sort(),
    );

    const pdf = await request(app)
      .get(`${URL}/${customerId}/statement.pdf`)
      .set(owner.headers)
      .buffer(true)
      .parse((res, callback) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => callback(null, Buffer.concat(chunks)));
      });
    expect(pdf.status).toBe(200);
    expect(pdf.headers["content-type"]).toBe("application/pdf");
    expect((pdf.body as Buffer).subarray(0, 4).toString()).toBe("%PDF");
  });
});

describe("bad debt write-off (CRD-12)", () => {
  it("writes off named bills and then the rest, posting bad debt", async () => {
    const { owner, manager, customerId, old } = await world();
    const body = {
      id: newId(),
      items: [{ itemId: old, amountPaisa: 20_000 }],
      reason: "Moved away",
    };
    expect(
      (await request(app).post(`${URL}/${customerId}/write-off`).set(manager.headers).send(body))
        .status,
    ).toBe(403);
    const written = await request(app)
      .post(`${URL}/${customerId}/write-off`)
      .set(owner.headers)
      .send(body);
    expect(written.status, JSON.stringify(written.body)).toBe(201);
    expect(written.body.data).toEqual({ written: 20_000, created: true });
    expect(
      (await request(app).post(`${URL}/${customerId}/write-off`).set(owner.headers).send(body))
        .status,
    ).toBe(200);
    const [item] = await db.select().from(creditInvoices).where(eq(creditInvoices.id, old));
    expect(item).toMatchObject({ status: "written_off", creditedPaisa: 20_000 });

    const [entry] = await db
      .select()
      .from(journalEntries)
      .where(
        and(
          eq(journalEntries.sourceType, "credit_write_off"),
          eq(journalEntries.sourceId, body.id),
        ),
      );
    if (!entry) throw new Error("no journal entry");
    const lines = await db
      .select({
        key: accounts.systemKey,
        debit: journalLines.debitPaisa,
        credit: journalLines.creditPaisa,
      })
      .from(journalLines)
      .innerJoin(accounts, eq(accounts.id, journalLines.accountId))
      .where(eq(journalLines.journalEntryId, entry.id));
    expect(lines.map((line) => [line.key, line.debit - line.credit]).sort()).toEqual([
      ["accounts_receivable", -20_000],
      ["bad_debt", 20_000],
    ]);

    const rest = await request(app)
      .post(`${URL}/${customerId}/write-off`)
      .set(owner.headers)
      .send({ id: newId(), reason: "Shop closed down" });
    expect(rest.body.data.written).toBe(15_000);
    const account = await request(app).get(`${URL}/${customerId}`).set(owner.headers);
    expect(account.body.data.balancePaisa).toBe(0);
    const nothing = await request(app)
      .post(`${URL}/${customerId}/write-off`)
      .set(owner.headers)
      .send({ id: newId(), reason: "Again" });
    expect(nothing.body.error.details.rule).toBe("CREDIT_EXCEEDS_BALANCE");
  });
});

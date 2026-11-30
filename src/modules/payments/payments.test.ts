import { addBusinessDays, businessDateOf } from "@supershop/shared";
import { and, eq } from "drizzle-orm";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { db } from "../../db/client";
import {
  accounts,
  cashAccounts,
  cashMovements,
  cheques,
  journalEntries,
  journalLines,
  supplierPayments,
} from "../../db/schema";
import { newId } from "../../lib/ids";
import { buildSupplier, buildTerminal } from "../../test/builders";
import { createDefaultCashAccounts } from "../accounting/default-cash-accounts";
import { ensureSystemAccounts } from "../accounting/posting.repository";
import { insertTestVariant } from "../inventory/test-helpers";
import {
  actor,
  api,
  app,
  scene,
  staff,
  supplierBalance,
  type Headers,
} from "../purchasing/test-support";

const today = businessDateOf(new Date());

async function bankAccount(branchId: string | null) {
  return db.transaction(async (tx) => {
    await ensureSystemAccounts(tx);
    const [ledger] = await tx.select().from(accounts).where(eq(accounts.systemKey, "bank"));
    if (!ledger) throw new Error("no bank account");
    const [row] = await tx
      .insert(cashAccounts)
      .values({
        id: newId(),
        branchId,
        type: "bank",
        name: `Bank ${newId().slice(-6)}`,
        bankName: "Sonali Bank",
        accountNo: "0011223344",
        ledgerAccountId: ledger.id,
      })
      .returning();
    if (!row) throw new Error("insert failed");
    return row;
  });
}

async function branchCash(branchId: string) {
  await db.transaction((tx) => createDefaultCashAccounts(tx, branchId, null));
  const rows = await db.select().from(cashAccounts).where(eq(cashAccounts.branchId, branchId));
  const of = (type: string) => {
    const row = rows.find((candidate) => candidate.type === type);
    if (!row) throw new Error(`no ${type}`);
    return row;
  };
  return { till: of("till"), safe: of("safe") };
}

/** A posted bill of `totalPaisa` (10 pieces) from the supplier. */
async function postedBill(headers: Headers, supplierId: string, totalPaisa: number) {
  const variant = await insertTestVariant(db, { pricePaisa: 50_000 });
  const id = newId();
  const created = await api.createReceipt(headers, {
    id,
    supplierId,
    supplierInvoiceNo: `INV-${id.slice(-8)}`,
    lines: [{ variantId: variant.variantId, qtyMilli: 10_000, lineTotalPaisa: totalPaisa }],
  });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const posted = await api.postReceipt(headers, id, true);
  expect(posted.status, JSON.stringify(posted.body)).toBe(200);
  return { id, number: posted.body.data.number as string };
}

function pay(headers: Headers, body: object) {
  return request(app).post("/api/v1/supplier-payments").set(headers).send(body);
}

async function journalOf(sourceType: string, sourceId: string) {
  const [entry] = await db
    .select()
    .from(journalEntries)
    .where(and(eq(journalEntries.sourceType, sourceType), eq(journalEntries.sourceId, sourceId)));
  if (!entry) return null;
  const rows = await db
    .select({
      key: accounts.systemKey,
      debit: journalLines.debitPaisa,
      credit: journalLines.creditPaisa,
    })
    .from(journalLines)
    .innerJoin(accounts, eq(accounts.id, journalLines.accountId))
    .where(eq(journalLines.journalEntryId, entry.id));
  return Object.fromEntries(rows.map((row) => [row.key, row.debit - row.credit]));
}

describe("supplier payments (PAY-01)", () => {
  it("pays bills, keeps the rest as an advance, applies it later and voids", async () => {
    const { branch, owner, supplier } = await scene();
    const other = await buildSupplier(db);
    const bank = await bankAccount(null);
    const first = await postedBill(owner.headers, supplier.id, 100_000);
    const second = await postedBill(owner.headers, supplier.id, 60_000);
    const foreign = await postedBill(owner.headers, other.id, 10_000);
    expect(await supplierBalance(supplier.id)).toBe(160_000);

    const id = newId();
    const paid = await pay(owner.headers, {
      id,
      supplierId: supplier.id,
      method: "bank",
      cashAccountId: bank.id,
      amountPaisa: 150_000,
      reference: "NPSB-55102",
      allocations: [{ goodsReceiptId: first.id, amountPaisa: 100_000 }],
    });
    expect(paid.status, JSON.stringify(paid.body)).toBe(201);
    expect(paid.body.data).toMatchObject({
      method: "bank",
      branch: { id: branch.id },
      amountPaisa: 150_000,
      allocatedPaisa: 100_000,
      unallocatedPaisa: 50_000,
      allocations: [{ goodsReceipt: { id: first.id }, amountPaisa: 100_000 }],
    });
    expect(paid.body.data.number).toMatch(/SP/);
    expect(await supplierBalance(supplier.id)).toBe(10_000);
    expect(await journalOf("supplier_payment", id)).toEqual({
      accounts_payable: 100_000,
      supplier_advances: 50_000,
      bank: -150_000,
    });
    // Same id again: idempotent.
    const replay = await pay(owner.headers, {
      id,
      supplierId: supplier.id,
      method: "bank",
      cashAccountId: bank.id,
      amountPaisa: 150_000,
      reference: "NPSB-55102",
    });
    expect(replay.status).toBe(200);

    const open = await request(app)
      .get("/api/v1/payables/open-bills")
      .query({ supplierId: supplier.id })
      .set(owner.headers);
    expect(
      open.body.data.map((bill: { id: string; openPaisa: number }) => [bill.id, bill.openPaisa]),
    ).toEqual([[second.id, 60_000]]);

    const allocate = (allocations: object[]) =>
      request(app)
        .post(`/api/v1/supplier-payments/${id}/allocate`)
        .set(owner.headers)
        .send({ allocations });
    expect(
      (await allocate([{ goodsReceiptId: second.id, amountPaisa: 60_000 }])).body.error.details
        .rule,
    ).toBe("ALLOCATION_INVALID");
    expect(
      (await allocate([{ goodsReceiptId: foreign.id, amountPaisa: 5_000 }])).body.error.details
        .rule,
    ).toBe("ALLOCATION_INVALID");
    expect((await allocate([{ goodsReceiptId: first.id, amountPaisa: 1 }])).status).toBe(422);
    const applied = await allocate([{ goodsReceiptId: second.id, amountPaisa: 50_000 }]);
    expect(applied.status).toBe(200);
    expect(applied.body.data).toMatchObject({ unallocatedPaisa: 0, allocatedPaisa: 150_000 });
    const [allocationEntry] = await db
      .select()
      .from(journalEntries)
      .where(eq(journalEntries.sourceType, "supplier_payment_allocation"))
      .orderBy(journalEntries.postedAt);
    expect(allocationEntry).toBeDefined();
    expect(await supplierBalance(supplier.id)).toBe(10_000);

    // Overpaying a bill at creation is refused too.
    const over = await pay(owner.headers, {
      id: newId(),
      supplierId: supplier.id,
      method: "bank",
      cashAccountId: bank.id,
      amountPaisa: 20_000,
      reference: "NPSB-1",
      allocations: [{ goodsReceiptId: second.id, amountPaisa: 20_000 }],
    });
    expect(over.body.error.details.rule).toBe("ALLOCATION_INVALID");

    const voidIt = (headers: Headers) =>
      request(app)
        .post(`/api/v1/supplier-payments/${id}/void`)
        .set(headers)
        .send({ reason: "Wrong supplier" });
    const accountant = await actor({ roles: ["accountant"], branchIds: [branch.id] }, branch.id);
    expect((await voidIt(accountant.headers)).status).toBe(403);
    const voided = await voidIt(owner.headers);
    expect(voided.status).toBe(200);
    expect(voided.body.data).toMatchObject({
      voidReason: "Wrong supplier",
      voidedBy: { id: owner.user.id },
    });
    expect(await supplierBalance(supplier.id)).toBe(160_000);
    expect(await journalOf("supplier_payment_void", id)).toEqual({
      accounts_payable: -150_000,
      bank: 150_000,
    });
    const reopened = await request(app)
      .get("/api/v1/payables/open-bills")
      .query({ supplierId: supplier.id })
      .set(owner.headers);
    expect(reopened.body.data).toHaveLength(2);
    expect((await voidIt(owner.headers)).body.error.details.rule).toBe("PAYMENT_VOIDED");

    const listed = await request(app)
      .get("/api/v1/supplier-payments")
      .query({ supplierId: supplier.id, state: "voided" })
      .set(owner.headers);
    expect(listed.body.data.map((row: { id: string }) => row.id)).toEqual([id]);
    expect(listed.body.meta.total).toBe(1);

    // The supplier's statement names the payment and its void.
    const statement = await request(app)
      .get(`/api/v1/suppliers/${supplier.id}/ledger`)
      .set(owner.headers);
    expect(statement.status).toBe(200);
    const numbers = JSON.stringify(statement.body.data);
    expect(numbers).toContain(paid.body.data.number);
  });

  it("pays cash from the payer's drawer and refuses what the drawer does not hold", async () => {
    const { branch, owner, supplier } = await scene();
    const { till, safe } = await branchCash(branch.id);
    const terminal = await buildTerminal(db, { branchId: branch.id });
    const body = {
      supplierId: supplier.id,
      method: "cash",
      cashAccountId: till.id,
      amountPaisa: 30_000,
    };
    expect((await pay(owner.headers, { ...body, id: newId() })).body.error.details.rule).toBe(
      "SHIFT_NOT_OPEN",
    );
    const shift = await request(app)
      .post("/api/v1/shifts")
      .set(owner.headers)
      .send({ id: newId(), terminalId: terminal.id, openingFloatPaisa: 20_000 });
    expect(shift.status).toBe(201);
    expect((await pay(owner.headers, { ...body, id: newId() })).body.error.details.rule).toBe(
      "CASH_INSUFFICIENT",
    );
    const id = newId();
    const paid = await pay(owner.headers, { ...body, id, amountPaisa: 15_000 });
    expect(paid.status, JSON.stringify(paid.body)).toBe(201);
    const moves = await db.select().from(cashMovements).where(eq(cashMovements.refId, id));
    expect(moves.map((move) => [move.type, move.amountPaisa])).toEqual([["cash_out", -15_000]]);
    expect(await journalOf("supplier_payment", id)).toEqual({
      supplier_advances: 15_000,
      cash_tills: -15_000,
    });
    expect(await supplierBalance(supplier.id)).toBe(-15_000);

    // The safe pays without a drawer; a bank method cannot use it.
    expect(
      (await pay(owner.headers, { ...body, id: newId(), cashAccountId: safe.id })).status,
    ).toBe(201);
    const wrong = await pay(owner.headers, {
      ...body,
      id: newId(),
      method: "bank",
      reference: "X1",
      cashAccountId: safe.id,
    });
    expect(wrong.body.error.details.rule).toBe("PAYMENT_ACCOUNT_INVALID");

    const voided = await request(app)
      .post(`/api/v1/supplier-payments/${id}/void`)
      .set(owner.headers)
      .send({ reason: "Supplier returned the cash" });
    expect(voided.status).toBe(200);
    const back = await db.select().from(cashMovements).where(eq(cashMovements.refId, id));
    expect(back.map((move) => move.type).sort()).toEqual(["cash_in", "cash_out"]);
  });

  it("closes the endpoints to staff without payment permissions", async () => {
    const { branch, supplier } = await scene();
    const viewer = await staff(branch.id, ["supplier.view", "supplier_payment.view"]);
    expect((await request(app).get("/api/v1/supplier-payments").set(viewer.headers)).status).toBe(
      200,
    );
    const refused = await pay(viewer.headers, {
      id: newId(),
      supplierId: supplier.id,
      method: "cash",
      cashAccountId: newId(),
      amountPaisa: 100,
    });
    expect(refused.status).toBe(403);
    const keeper = await staff(branch.id, ["product.view"]);
    expect((await request(app).get("/api/v1/payables/ageing").set(keeper.headers)).status).toBe(
      403,
    );
    expect((await request(app).get("/api/v1/cheques").set(keeper.headers)).status).toBe(403);
  });
});

describe("cheques (PAY-06)", () => {
  it("writes a cheque for a payment; a bounce voids the payment, a clear keeps it", async () => {
    const { owner, supplier, branch } = await scene();
    const bank = await bankAccount(branch.id);
    const bill = await postedBill(owner.headers, supplier.id, 40_000);
    const chequePayment = (id: string, number: string, allocate = true) =>
      pay(owner.headers, {
        id,
        supplierId: supplier.id,
        method: "cheque",
        cashAccountId: bank.id,
        amountPaisa: 40_000,
        cheque: { bank: "Sonali Bank", number, dueDate: addBusinessDays(today, 5) },
        allocations: allocate ? [{ goodsReceiptId: bill.id, amountPaisa: 40_000 }] : [],
      });
    const number = `C${newId().slice(-8)}`;
    const id = newId();
    const paid = await chequePayment(id, number);
    expect(paid.status, JSON.stringify(paid.body)).toBe(201);
    expect(paid.body.data.cheque).toMatchObject({ number, status: "pending" });
    const chequeId = paid.body.data.cheque.id as string;
    expect((await chequePayment(newId(), number, false)).status).toBe(409);
    expect(await supplierBalance(supplier.id)).toBe(0);

    const calendar = await request(app)
      .get("/api/v1/payables/calendar")
      .query({ from: today, to: addBusinessDays(today, 10), branchId: branch.id })
      .set(owner.headers);
    expect(calendar.status).toBe(200);
    const chequeDay = calendar.body.data.days.find(
      (day: { date: string }) => day.date === addBusinessDays(today, 5),
    );
    expect(chequeDay.cheques.map((cheque: { id: string }) => cheque.id)).toContain(chequeId);

    const bounced = await request(app)
      .post(`/api/v1/cheques/${chequeId}/status`)
      .set(owner.headers)
      .send({ status: "bounced", note: "Insufficient funds" });
    expect(bounced.status, JSON.stringify(bounced.body)).toBe(200);
    expect(bounced.body.data).toMatchObject({ status: "bounced", supplierPaymentId: id });
    const [voided] = await db.select().from(supplierPayments).where(eq(supplierPayments.id, id));
    expect(voided?.voidReason).toMatch(/bounced: Insufficient funds/);
    expect(await supplierBalance(supplier.id)).toBe(40_000);
    expect(
      (
        await request(app)
          .post(`/api/v1/cheques/${chequeId}/status`)
          .set(owner.headers)
          .send({ status: "cleared" })
      ).body.error.details.rule,
    ).toBe("CHEQUE_STATUS");

    // A second cheque clears; the payment can no longer be voided.
    const id2 = newId();
    const second = await chequePayment(id2, `${number}B`);
    expect(second.status).toBe(201);
    const cleared = await request(app)
      .post(`/api/v1/cheques/${second.body.data.cheque.id}/status`)
      .set(owner.headers)
      .send({ status: "cleared" });
    expect(cleared.status).toBe(200);
    const refused = await request(app)
      .post(`/api/v1/supplier-payments/${id2}/void`)
      .set(owner.headers)
      .send({ reason: "Late" });
    expect(refused.body.error.details.rule).toBe("CHEQUE_STATUS");
  });

  it("registers a received cheque and clears it into a bank account", async () => {
    const { owner, branch } = await scene();
    const bank = await bankAccount(branch.id);
    const id = newId();
    const body = {
      id,
      direction: "received",
      partyType: "other",
      partyId: null,
      partyName: "Hossain Enterprise",
      bank: "BRAC Bank",
      number: `R${newId().slice(-8)}`,
      amountPaisa: 75_000,
      issueDate: today,
      dueDate: addBusinessDays(today, 3),
    };
    const created = await request(app).post("/api/v1/cheques").set(owner.headers).send(body);
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const noAccount = await request(app)
      .post(`/api/v1/cheques/${id}/status`)
      .set(owner.headers)
      .send({ status: "cleared" });
    expect(noAccount.body.error.details.rule).toBe("PAYMENT_ACCOUNT_INVALID");
    const cleared = await request(app)
      .post(`/api/v1/cheques/${id}/status`)
      .set(owner.headers)
      .send({ status: "cleared", cashAccountId: bank.id });
    expect(cleared.body.data).toMatchObject({ status: "cleared", cashAccount: { id: bank.id } });
    const listed = await request(app)
      .get("/api/v1/cheques")
      .query({ direction: "received", status: "cleared", branchId: branch.id })
      .set(owner.headers);
    expect(listed.body.data.map((row: { id: string }) => row.id)).toEqual([id]);
    const [row] = await db.select().from(cheques).where(eq(cheques.id, id));
    expect(row?.statusChangedAt).not.toBeNull();
  });
});

describe("payables (PAY-02)", () => {
  it("ages open bills by days past the supplier's terms and shows advances", async () => {
    const { owner, branch } = await scene();
    const supplier = await buildSupplier(db, { paymentTermsDays: 15 });
    const bank = await bankAccount(null);
    await postedBill(owner.headers, supplier.id, 80_000);
    await postedBill(owner.headers, supplier.id, 20_000);
    const advance = await pay(owner.headers, {
      id: newId(),
      supplierId: supplier.id,
      method: "bank",
      cashAccountId: bank.id,
      amountPaisa: 5_000,
      reference: "ADV-1",
    });
    expect(advance.status).toBe(201);
    const ageing = (asOf: string) =>
      request(app)
        .get("/api/v1/payables/ageing")
        .query({ asOf, branchId: branch.id })
        .set(owner.headers);
    const now = (await ageing(today)).body.data;
    const row = now.rows.find(
      (candidate: { supplier: { id: string } }) => candidate.supplier.id === supplier.id,
    );
    expect(row).toMatchObject({ openPaisa: 100_000, advancePaisa: 5_000, bills: 2 });
    expect(row.buckets.notDue).toBe(100_000);
    const later = (await ageing(addBusinessDays(today, 15 + 45))).body.data;
    const aged = later.rows.find(
      (candidate: { supplier: { id: string } }) => candidate.supplier.id === supplier.id,
    );
    expect(aged.buckets).toEqual({ notDue: 0, d1to30: 0, d31to60: 100_000, d61to90: 0, over90: 0 });
    expect(later.totals.openPaisa).toBe(
      later.rows.reduce(
        (sum: number, candidate: { openPaisa: number }) => sum + candidate.openPaisa,
        0,
      ),
    );
  });
});

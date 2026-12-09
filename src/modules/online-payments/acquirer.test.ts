import { createHash } from "node:crypto";
import { businessDateOf, parseEmvQr } from "@supershop/shared";
import { and, eq } from "drizzle-orm";
import request from "supertest";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../../app";
import { db } from "../../db/client";
import { accounts, files, journalEntries, journalLines, paymentIntents } from "../../db/schema";
import { newId } from "../../lib/ids";
import { resetRateLimits } from "../../middleware/rate-limit";
import { buildBranch, buildTerminal } from "../../test/builders";
import { actor } from "../inventory/doc-test-helpers";

const app = createApp();
const today = () => businessDateOf(new Date());

const MERCHANT = {
  tag: "26",
  guid: "bd.gov.bb.bangla-qr",
  mcc: "5411",
  merchantName: "SuperShop",
  city: "Bogura",
  callback: false,
};

beforeEach(() => resetRateLimits());

type Headers = Record<string, string>;

async function put(headers: Headers, key: string, value: unknown, branchId?: string) {
  const res = await request(app)
    .put(`/api/v1/settings/${key}`)
    .set(headers)
    .send(branchId ? { value, branchId } : { value });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
}

async function journalOf(sourceType: string, sourceId: string) {
  const rows = await db
    .select({
      key: accounts.systemKey,
      debit: journalLines.debitPaisa,
      credit: journalLines.creditPaisa,
    })
    .from(journalLines)
    .innerJoin(journalEntries, eq(journalEntries.id, journalLines.journalEntryId))
    .innerJoin(accounts, eq(accounts.id, journalLines.accountId))
    .where(and(eq(journalEntries.sourceType, sourceType), eq(journalEntries.sourceId, sourceId)));
  return rows.reduce<Record<string, number>>((net, row) => {
    const key = row.key ?? "";
    return { ...net, [key]: (net[key] ?? 0) + row.debit - row.credit };
  }, {});
}

let owner: Awaited<ReturnType<typeof actor>> | null = null;

afterAll(async () => {
  // The central account is business-wide: leave it unset for other tests.
  if (owner) await put(owner.headers, "payments.banglaQrSettlementAccountId", null);
});

/** Two outlets under one merchant account; the first has its sub-merchant id. */
async function outlets() {
  const merchantId = `MID${newId().slice(-8).toUpperCase()}`;
  const a = await buildBranch(db);
  const b = await buildBranch(db);
  const tillA = await buildTerminal(db, { branchId: a.id });
  const tillB = await buildTerminal(db, { branchId: b.id });
  const boss = await actor({ roles: ["owner"] }, a.id);
  owner = boss;
  const accountant = await actor({ roles: ["accountant"], branchIds: [a.id, b.id] }, a.id);
  const cashierA = await actor({ roles: ["cashier"], branchIds: [a.id] }, a.id);
  const cashierB = await actor({ roles: ["cashier"], branchIds: [b.id] }, b.id);
  await put(
    boss.headers,
    "payments.banglaQrMerchant",
    {
      ...MERCHANT,
      merchantId,
      subMerchantId: "OUT01",
    },
    a.id,
  );
  await put(boss.headers, "payments.banglaQrMerchant", { ...MERCHANT, merchantId }, b.id);
  const bank = async (name: string) => {
    const id = newId();
    await request(app)
      .post("/api/v1/cash-accounts")
      .set(boss.headers)
      .send({
        id,
        type: "bank",
        name: `${name} ${id.slice(-6)}`,
        branchId: a.id,
        bankName: "Sonali Bank",
        accountNo: String(Math.floor(Math.random() * 1e10)).padStart(10, "1"),
      })
      .expect(201);
    return id;
  };
  const shift = async (headers: Headers, terminalId: string) =>
    request(app)
      .post("/api/v1/shifts")
      .set(headers)
      .send({ id: newId(), terminalId, openingFloatPaisa: 0 })
      .expect(201);
  await shift(cashierA.headers, tillA.id);
  await shift(cashierB.headers, tillB.id);
  /** A QR at the counter, paid and confirmed with a transaction id. */
  const paidQr = async (headers: Headers, terminalId: string, amountPaisa: number) => {
    const created = await request(app)
      .post("/api/v1/online-payments/intents/qr")
      .set(headers)
      .send({ id: newId(), terminalId, amountPaisa });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const transactionId = `BQ${newId().slice(-10).toUpperCase()}`;
    const confirmed = await request(app)
      .post(`/api/v1/online-payments/intents/${created.body.data.id}/confirm`)
      .set(headers)
      .send({ transactionId });
    expect(confirmed.status, JSON.stringify(confirmed.body)).toBe(200);
    return { ...created.body.data, transactionId } as {
      id: string;
      qrPayload: string;
      transactionId: string;
    };
  };
  return {
    a,
    b,
    tillA,
    tillB,
    boss,
    accountant,
    cashierA,
    cashierB,
    merchantId,
    bank,
    paidQr,
  };
}

function importFile(headers: Headers, csv: string, fields: Record<string, string>) {
  const call = request(app)
    .post("/api/v1/online-payments/settlements/import")
    .set(headers)
    .attach("file", Buffer.from(csv), { filename: "settlement.csv", contentType: "text/csv" });
  return Object.entries(fields).reduce((form, [key, value]) => form.field(key, value), call);
}

describe("Bangla QR acquirer set-up and settlement files (PAY-11, D-203)", () => {
  it("names each outlet in its QR and matches the acquirer's file outlet by outlet", async () => {
    const s = await outlets();
    const setup = await request(app)
      .get("/api/v1/online-payments/bangla-qr/setup")
      .set(s.boss.headers);
    expect(setup.status, JSON.stringify(setup.body)).toBe(200);
    const outletOf = (id: string) =>
      setup.body.data.outlets.find((row: { branch: { id: string } }) => row.branch.id === id);
    expect(outletOf(s.a.id)).toMatchObject({ ownAccount: true, problems: [] });
    expect(outletOf(s.b.id).problems).toEqual([
      "Shares the merchant account with other outlets but has no sub-merchant id",
    ]);

    // The QR carries the sub-merchant id; the payment keeps it.
    const qrA = await s.paidQr(s.cashierA.headers, s.tillA.id, 20_000);
    expect(parseEmvQr(qrA.qrPayload).get("26")).toContain("0205OUT01");
    const [stored] = await db.select().from(paymentIntents).where(eq(paymentIntents.id, qrA.id));
    expect(stored?.subMerchantId).toBe("OUT01");
    await put(
      s.boss.headers,
      "payments.banglaQrMerchant",
      { ...MERCHANT, merchantId: s.merchantId, subMerchantId: "OUT02" },
      s.b.id,
    );
    const qrB = await s.paidQr(s.cashierB.headers, s.tillB.id, 15_000);

    // The central account must be a bank account; settlements of QR money must use it.
    const central = await s.bank("QR settlement");
    const other = await s.bank("Other");
    const till = await request(app)
      .put("/api/v1/settings/payments.banglaQrSettlementAccountId")
      .set(s.boss.headers)
      .send({ value: newId() });
    expect(till.status).toBe(400);
    await put(s.boss.headers, "payments.banglaQrSettlementAccountId", central);

    const csv = [
      "Txn Date,Transaction ID,Sub-Merchant ID,Transaction Type,Amount,MDR",
      `${today()},${qrA.transactionId},OUT01,Purchase,200.00,1.40`,
      `${today()},${qrB.transactionId},OUT01,Purchase,150.00,1.05`,
      `${today()},NOTOURS99,OUT02,Purchase,"1,000.00",7.00`,
    ].join("\n");
    const fields = {
      id: newId(),
      provider: "bangla_qr",
      settledOn: today(),
      reference: `BQS-${newId().slice(-8)}`,
    };
    const elsewhere = await importFile(s.accountant.headers, csv, {
      ...fields,
      cashAccountId: other,
    });
    expect(elsewhere.body.error.details.rule).toBe("SETTLEMENT_MISMATCH");
    const wrongNet = await importFile(s.accountant.headers, csv, { ...fields, netPaisa: "1" });
    expect(wrongNet.status).toBe(400);
    const byCashier = await importFile(s.cashierA.headers, csv, fields);
    expect(byCashier.status).toBe(403);

    const imported = await importFile(s.accountant.headers, csv, {
      ...fields,
      netPaisa: String(20_000 + 15_000 + 100_000 - 140 - 105 - 700),
    });
    expect(imported.status, JSON.stringify(imported.body)).toBe(201);
    expect(imported.body.data).toMatchObject({
      cashAccount: { id: central },
      grossPaisa: 135_000,
      feePaisa: 945,
      matchedLines: 1,
      exceptionLines: 2,
    });
    expect(
      imported.body.data.lines.map((line: { match: string; subMerchantId: string }) => [
        line.match,
        line.subMerchantId,
      ]),
    ).toEqual([
      ["payment", "OUT01"],
      ["outlet_mismatch", "OUT01"],
      ["unmatched", "OUT02"],
    ]);
    const posted = await request(app)
      .post(`/api/v1/online-payments/settlements/${fields.id}/post`)
      .set(s.accountant.headers)
      .send({ acceptExceptions: true, note: "Acquirer to correct the outlet of one line" });
    expect(posted.status, JSON.stringify(posted.body)).toBe(200);
  });

  it("records a chargeback, answers it, books the loss and matches the acquirer's debit", async () => {
    const s = await outlets();
    const central = await s.bank("QR settlement");
    await put(s.boss.headers, "payments.banglaQrSettlementAccountId", central);
    const qr = await s.paidQr(s.cashierA.headers, s.tillA.id, 30_000);
    const caseReference = `CB-${newId().slice(-8)}`;
    const body = {
      id: newId(),
      intentId: qr.id,
      caseReference,
      reason: "not_authorised",
      amountPaisa: 30_000,
      openedOn: today(),
      respondBy: today(),
    };
    const byCashier = await request(app)
      .post("/api/v1/online-payments/disputes")
      .set(s.cashierA.headers)
      .send(body);
    expect(byCashier.status).toBe(403);
    const tooMuch = await request(app)
      .post("/api/v1/online-payments/disputes")
      .set(s.accountant.headers)
      .send({ ...body, amountPaisa: 30_001 });
    expect(tooMuch.body.error.details?.rule, JSON.stringify(tooMuch.body)).toBe(
      "PAYMENT_DISPUTE_INVALID",
    );
    const opened = await request(app)
      .post("/api/v1/online-payments/disputes")
      .set(s.accountant.headers)
      .send(body);
    expect(opened.status, JSON.stringify(opened.body)).toBe(201);
    expect(opened.body.data).toMatchObject({
      status: "open",
      provider: "bangla_qr",
      branch: { id: s.a.id },
      payment: { intentId: qr.id, transactionId: qr.transactionId },
    });
    const retried = await request(app)
      .post("/api/v1/online-payments/disputes")
      .set(s.accountant.headers)
      .send(body);
    expect(retried.status).toBe(200);
    const sameCase = await request(app)
      .post("/api/v1/online-payments/disputes")
      .set(s.accountant.headers)
      .send({ ...body, id: newId(), amountPaisa: 1 });
    expect(sameCase.status).toBe(409);

    // The answer, with a CCTV still as evidence.
    const fileId = newId();
    await db.insert(files).values({
      id: fileId,
      storageKey: `test/${fileId}`,
      purpose: "dispute_evidence",
      visibility: "private",
      mime: "image/png",
      size: 10,
      sha256: createHash("sha256").update(fileId).digest("hex"),
      originalName: "cctv.png",
      uploadedBy: s.accountant.user.id,
    });
    const answered = await request(app)
      .post(`/api/v1/online-payments/disputes/${body.id}/respond`)
      .set(s.accountant.headers)
      .send({ response: "Payer seen at the counter at 18:05", evidenceFileIds: [fileId] });
    expect(answered.status, JSON.stringify(answered.body)).toBe(200);
    expect(answered.body.data).toMatchObject({
      status: "responded",
      respondedBy: { id: s.accountant.user.id },
      evidence: [{ id: fileId, name: "cctv.png" }],
    });

    // Lost: the acquirer takes ৳250 back; booked as a loss against MFS receipts.
    const lost = await request(app)
      .post(`/api/v1/online-payments/disputes/${body.id}/resolve`)
      .set(s.accountant.headers)
      .send({ outcome: "lost", lostPaisa: 25_000, note: "Acquirer sided with the payer" });
    expect(lost.status, JSON.stringify(lost.body)).toBe(200);
    expect(lost.body.data).toMatchObject({ status: "lost", lostPaisa: 25_000 });
    expect(await journalOf("payment_dispute", body.id)).toEqual({
      payment_dispute_losses: 25_000,
      mfs_clearing: -25_000,
    });
    const closed = await request(app)
      .post(`/api/v1/online-payments/disputes/${body.id}/resolve`)
      .set(s.accountant.headers)
      .send({ outcome: "won", note: "Again" });
    expect(closed.status).toBe(409);

    // The acquirer's file shows the payment and the chargeback debit.
    const csv = [
      "Transaction ID,Outlet ID,Type,Amount,Fee",
      `${qr.transactionId},OUT01,Purchase,300.00,2.10`,
      `${caseReference},OUT01,Chargeback,250.00,0`,
    ].join("\n");
    const id = newId();
    const imported = await importFile(s.accountant.headers, csv, {
      id,
      provider: "bangla_qr",
      settledOn: today(),
      reference: `BQS-${newId().slice(-8)}`,
    });
    expect(imported.status, JSON.stringify(imported.body)).toBe(201);
    expect(imported.body.data.lines.map((line: { match: string }) => line.match)).toEqual([
      "payment",
      "dispute",
    ]);
    expect(imported.body.data.lines[1].disputeId).toBe(body.id);
    const posted = await request(app)
      .post(`/api/v1/online-payments/settlements/${id}/post`)
      .set(s.accountant.headers)
      .send({});
    expect(posted.status, JSON.stringify(posted.body)).toBe(200);
    expect(await journalOf("payment_settlement", id)).toMatchObject({
      mfs_clearing: -30_000 + 25_000,
      gateway_fees: 210,
    });
    const after = await request(app)
      .get(`/api/v1/online-payments/disputes/${body.id}`)
      .set(s.accountant.headers);
    expect(after.body.data.settlementId).toBe(id);

    // Overdue list: live disputes past their deadline.
    const late = await request(app)
      .post("/api/v1/online-payments/disputes")
      .set(s.accountant.headers)
      .send({
        ...body,
        id: newId(),
        caseReference: `CB-${newId().slice(-8)}`,
        amountPaisa: 5_000,
        openedOn: "2026-01-01",
        respondBy: "2026-01-05",
      });
    expect(late.status, JSON.stringify(late.body)).toBe(201);
    const overdue = await request(app)
      .get("/api/v1/online-payments/disputes?overdue=true&pageSize=100")
      .set(s.accountant.headers);
    expect(overdue.body.data.map((row: { id: string }) => row.id)).toContain(late.body.data.id);
    expect(overdue.body.data.map((row: { id: string }) => row.id)).not.toContain(body.id);
    // The disputes of one payment.
    const ofIntent = await request(app)
      .get(`/api/v1/online-payments/disputes?intentId=${body.intentId}&pageSize=100`)
      .set(s.accountant.headers);
    expect(ofIntent.body.data.map((row: { id: string }) => row.id).sort()).toEqual(
      [body.id, late.body.data.id].sort(),
    );
    // Nothing is left of the payment to dispute.
    const more = await request(app)
      .post("/api/v1/online-payments/disputes")
      .set(s.accountant.headers)
      .send({ ...body, id: newId(), caseReference: `CB-${newId().slice(-8)}`, amountPaisa: 1 });
    expect(more.body.error.details.rule).toBe("PAYMENT_DISPUTE_INVALID");
  });
});

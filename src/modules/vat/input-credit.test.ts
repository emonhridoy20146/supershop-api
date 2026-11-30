import { addBusinessDays, businessDateOf } from "@supershop/shared";
import { and, eq } from "drizzle-orm";
import request from "supertest";
import { afterAll, describe, expect, it } from "vitest";
import { db } from "../../db/client";
import {
  accounts,
  cashAccounts,
  journalEntries,
  journalLines,
  suppliers,
  vatAdjustments,
} from "../../db/schema";
import { newId } from "../../lib/ids";
import { ensureSystemAccounts } from "../accounting/posting.repository";
import { insertTestVariant } from "../inventory/test-helpers";
import { api, app, scene, type Headers } from "../purchasing/test-support";
import { takeBackUnpaid } from "./input-credit.service";

const today = businessDateOf(new Date());
const month = today.slice(0, 7);

async function setRecoverable(headers: Headers, value: boolean) {
  const res = await request(app)
    .put("/api/v1/settings/purchasing.inputVatRecoverable")
    .set(headers)
    .send({ value });
  expect(res.status).toBe(200);
}

let restore: Headers | null = null;
afterAll(async () => {
  if (restore) await setRecoverable(restore, false);
});

async function journalOf(sourceType: string, sourceId: string) {
  const [entry] = await db
    .select()
    .from(journalEntries)
    .where(and(eq(journalEntries.sourceType, sourceType), eq(journalEntries.sourceId, sourceId)));
  if (!entry) return {};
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

async function bankAccount(branchId: string) {
  return db.transaction(async (tx) => {
    await ensureSystemAccounts(tx);
    const [ledger] = await tx.select().from(accounts).where(eq(accounts.systemKey, "bank"));
    if (!ledger) throw new Error("no bank ledger");
    const [row] = await tx
      .insert(cashAccounts)
      .values({
        id: newId(),
        branchId,
        type: "bank",
        name: `Bank ${newId().slice(-6)}`,
        bankName: "Sonali Bank",
        accountNo: "0099887766",
        ledgerAccountId: ledger.id,
      })
      .returning();
    if (!row) throw new Error("insert failed");
    return row;
  });
}

interface TrackerRow {
  goodsReceipt: { id: string };
  status: string;
  problems: string[];
}

describe("input-credit tracker and VAT adjustments (VAT-15, VAT-16)", () => {
  it("tracks claims, takes back unpaid large bills and claims late with a Mushak-6.3", async () => {
    const { owner, branch, supplier } = await scene();
    restore = owner.headers;
    await setRecoverable(owner.headers, true);
    await db.update(suppliers).set({ bin: "000444555" }).where(eq(suppliers.id, supplier.id));

    // ৳1,00,000 + ৳15,000 VAT each: above the ৳1 lakh bank-payment threshold.
    const bill = async (mushak: boolean, lineTotalPaisa = 11_500_000, vatPaisa = 1_500_000) => {
      const item = await insertTestVariant(db, { pricePaisa: 20_000 });
      const id = newId();
      const created = await api.createReceipt(owner.headers, {
        id,
        supplierId: supplier.id,
        supplierInvoiceNo: `INV-${id.slice(-8)}`,
        ...(mushak ? { mushakNo: `6.3-${id.slice(-4)}`, mushakBin: "000444555" } : {}),
        lines: [{ variantId: item.variantId, qtyMilli: 10_000, lineTotalPaisa, vatPaisa }],
      });
      expect(created.status, JSON.stringify(created.body)).toBe(201);
      const posted = await api.postReceipt(owner.headers, id, true);
      expect(posted.status, JSON.stringify(posted.body)).toBe(200);
      return id;
    };
    const unpaid = await bill(true);
    const paid = await bill(true);
    const late = await bill(false, 230_000, 30_000);

    const bank = await bankAccount(branch.id);
    const payment = await request(app)
      .post("/api/v1/supplier-payments")
      .set(owner.headers)
      .send({
        id: newId(),
        supplierId: supplier.id,
        method: "bank",
        cashAccountId: bank.id,
        amountPaisa: 11_500_000,
        reference: "NPSB-1",
        allocations: [{ goodsReceiptId: paid, amountPaisa: 11_500_000 }],
      });
    expect(payment.status, JSON.stringify(payment.body)).toBe(201);

    const track = async () => {
      const res = await request(app)
        .get("/api/v1/vat/input-credit")
        .query({ branchId: branch.id })
        .set(owner.headers);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      const rows = res.body.data as TrackerRow[];
      const of = (id: string) => rows.find((row) => row.goodsReceipt.id === id);
      return { of, body: res.body };
    };
    let view = await track();
    expect(view.of(unpaid)).toMatchObject({
      status: "at_risk",
      problems: ["bank_payment_due"],
      claimedVatPaisa: 1_500_000,
      bankPayment: {
        required: true,
        dueDate: addBusinessDays(today, 120),
        bankPaidPaisa: 0,
        requiredPaisa: 11_500_000,
      },
    });
    expect(view.of(paid)).toMatchObject({
      status: "claimed",
      bankPayment: { required: true, bankPaidPaisa: 11_500_000 },
    });
    expect(view.of(late)).toMatchObject({
      status: "claimable_late",
      problems: ["no_mushak"],
      claimedVatPaisa: 0,
      bankPayment: { required: false },
    });
    expect(view.body.meta.totals.atRiskVatPaisa).toBe(1_500_000);

    // Late claim: refused past the deadline, then made with a fresh Mushak-6.3.
    const claimUrl = `/api/v1/vat/input-credit/${late}/claim`;
    const expired = await request(app)
      .post(claimUrl)
      .set(owner.headers)
      .send({
        id: newId(),
        mushakNo: "6.3-OLD",
        mushakDate: addBusinessDays(today, -250),
        reason: "Found in the file",
      });
    expect(expired.status).toBe(422);
    expect(expired.body.error.details.rule).toBe("VAT_CLAIM_EXPIRED");
    const claimId = newId();
    const claimBody = {
      id: claimId,
      mushakNo: "6.3-2201",
      mushakDate: today,
      reason: "Mushak-6.3 arrived after the goods",
    };
    const claimed = await request(app).post(claimUrl).set(owner.headers).send(claimBody);
    expect(claimed.status, JSON.stringify(claimed.body)).toBe(201);
    expect(claimed.body.data).toMatchObject({
      kind: "decreasing",
      reason: "late_claim",
      vatPaisa: 30_000,
      mushakNo: "6.3-2201",
      goodsReceipt: { id: late },
    });
    expect(claimed.body.data.number).toMatch(/VA/);
    expect(await journalOf("vat_adjustment", claimId)).toMatchObject({
      input_vat: 30_000,
      input_vat_adjustments: -30_000,
    });
    expect((await request(app).post(claimUrl).set(owner.headers).send(claimBody)).status).toBe(200);
    const twice = await request(app)
      .post(claimUrl)
      .set(owner.headers)
      .send({ ...claimBody, id: newId() });
    expect(twice.status).toBe(422);
    expect(twice.body.error.details.rule).toBe("VAT_CLAIM_INVALID");
    const onClaimed = await request(app)
      .post(`/api/v1/vat/input-credit/${paid}/claim`)
      .set(owner.headers)
      .send({ ...claimBody, id: newId() });
    expect(onClaimed.status).toBe(422);

    // The daily check, run after the 120 days: only the unpaid bill loses its credit, once.
    const later = new Date(Date.now() + 130 * 86_400_000);
    const first = await takeBackUnpaid(later);
    expect(first.adjusted).toBeGreaterThanOrEqual(1);
    const [takeBack] = await db
      .select()
      .from(vatAdjustments)
      .where(and(eq(vatAdjustments.goodsReceiptId, unpaid), eq(vatAdjustments.kind, "increasing")));
    expect(takeBack).toMatchObject({ reason: "bank_payment_missing", vatPaisa: 1_500_000 });
    expect(await journalOf("vat_adjustment", takeBack?.id ?? "")).toMatchObject({
      input_vat: -1_500_000,
      input_vat_adjustments: 1_500_000,
    });
    await takeBackUnpaid(later);
    expect(await db.$count(vatAdjustments, eq(vatAdjustments.goodsReceiptId, unpaid))).toBe(1);
    expect(await db.$count(vatAdjustments, eq(vatAdjustments.goodsReceiptId, paid))).toBe(0);

    view = await track();
    expect(view.of(unpaid)).toMatchObject({ status: "taken_back", claimedVatPaisa: 0 });
    expect(view.of(late)).toMatchObject({ status: "late_claimed", claimedVatPaisa: 30_000 });

    const list = await request(app)
      .get("/api/v1/vat/adjustments")
      .query({ branchId: branch.id })
      .set(owner.headers);
    expect(list.status).toBe(200);
    expect(list.body.meta.total).toBe(2);

    // The month's summary carries this month's late claim as a decreasing adjustment.
    const summary = await request(app)
      .get("/api/v1/vat/summary")
      .query({ month, branchId: branch.id })
      .set(owner.headers);
    expect(summary.status).toBe(200);
    expect(summary.body.data.adjustments).toEqual({ increasingPaisa: 0, decreasingPaisa: 30_000 });
  });
});

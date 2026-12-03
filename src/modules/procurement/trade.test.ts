import { businessDateOf } from "@supershop/shared";
import { eq, sql } from "drizzle-orm";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { db } from "../../db/client";
import { PG_ERROR } from "../../db/errors";
import { debitNotes, suppliers } from "../../db/schema";
import { newId } from "../../lib/ids";
import { expectPgError, withRollback } from "../../test/db";
import { insertTestVariant } from "../inventory/test-helpers";
import { api, app, scene, staff, supplierBalance, type Headers } from "../purchasing/test-support";
import { periodsEndedBefore } from "./trade.service";

const post = (headers: Headers, path: string, body: object = {}) =>
  request(app).post(`/api/v1${path}`).set(headers).send(body);
const get = (headers: Headers, path: string) => request(app).get(`/api/v1${path}`).set(headers);

function thisMonth() {
  const today = businessDateOf(new Date());
  const [year, month] = today.split("-").map(Number) as [number, number];
  const last = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const prefix = today.slice(0, 8);
  return { from: `${prefix}01`, to: `${prefix}${String(last).padStart(2, "0")}` };
}

/** Journal lines of a source, by account system key. */
async function journal(sourceType: string, sourceId: string) {
  const result = await db.execute<{ key: string; debit: string; credit: string }>(
    sql`select a.system_key as key, sum(l.debit_paisa)::text as debit, sum(l.credit_paisa)::text as credit
        from journal_entries e join journal_lines l on l.journal_entry_id = e.id join accounts a on a.id = l.account_id
        where e.source_type = ${sourceType} and e.source_id = ${sourceId} and a.system_key <> 'inter_branch'
        group by a.system_key order by a.system_key`,
  );
  return Object.fromEntries(
    result.rows.map((row) => [row.key, Number(row.debit) - Number(row.credit)]),
  );
}

async function world() {
  const base = await scene();
  const a = await insertTestVariant(db, { pricePaisa: 20_000 });
  // ৳1,00,000.00 bought this month (no VAT).
  const id = newId();
  await api.createReceipt(base.owner.headers, {
    id,
    supplierId: base.supplier.id,
    supplierInvoiceNo: `INV-${newId().slice(-6)}`,
    supplierInvoiceDate: businessDateOf(new Date()),
    lines: [{ variantId: a.variantId, qtyMilli: 1_000_000, costPaisa: 10_000 }],
  });
  expect((await api.postReceipt(base.owner.headers, id, true)).status).toBe(200);
  return { ...base, a };
}

describe("trade terms and rebates (SRM-03, 04)", () => {
  it("accrues slab rebates and fees per calendar month, once, and settles them by debit note", async () => {
    const { owner, supplier } = await world();
    const month = thisMonth();
    const term = (type: string, config: object, name: string) =>
      post(owner.headers, "/supplier-terms", {
        id: newId(),
        supplierId: supplier.id,
        type,
        name,
        config,
        validFrom: month.from,
      });
    const bad = await term("volume_rebate", { period: "month", slabs: [] }, "Broken");
    expect(bad.status).toBe(400);
    const rebate = await term(
      "volume_rebate",
      {
        period: "month",
        slabs: [
          { fromPaisa: 0, rateBp: 100 },
          { fromPaisa: 5_000_000, rateBp: 250 },
        ],
      },
      "Monthly volume rebate",
    );
    expect(rebate.status).toBe(201);
    expect(rebate.body.data).toMatchObject({ accrues: true, type: "volume_rebate" });
    await term("listing_fee", { amountPaisa: 500_000, period: "once" }, "New listing");
    await term("payment_discount", { rateBp: 200, withinDays: 7 }, "2% in 7 days");
    const terms = await get(owner.headers, `/supplier-terms?supplierId=${supplier.id}`);
    expect(terms.body.data).toHaveLength(3);

    const partial = await post(owner.headers, "/rebates/accrue", {
      periodFrom: month.from,
      periodTo: `${month.from.slice(0, 8)}15`,
    });
    expect(partial.body.error.details.rule).toBe("NOT_CALENDAR_PERIOD");
    const run = await post(owner.headers, "/rebates/accrue", {
      periodFrom: month.from,
      periodTo: month.to,
    });
    expect(run.status).toBe(201);
    const byType = (type: string) =>
      run.body.data.accrued.find((row: { term: { type: string } }) => row.term.type === type);
    // ৳1,00,000 reaches the 2.5 % slab: ৳2,500 on the whole amount.
    expect(byType("volume_rebate")).toMatchObject({
      basisPaisa: 10_000_000,
      amountPaisa: 250_000,
      outstandingPaisa: 250_000,
    });
    expect(byType("listing_fee")).toMatchObject({ amountPaisa: 500_000 });
    expect(run.body.data.skipped).toBe(0);
    const accrual = byType("volume_rebate");
    // D-159 (Q-SRM1): a volume rebate lowers the cost of sales; a listing fee is income.
    expect(await journal("rebate_accrual", accrual.id)).toEqual({
      rebates_receivable: 250_000,
      purchase_rebates: -250_000,
    });
    expect(await journal("rebate_accrual", byType("listing_fee").id)).toEqual({
      rebates_receivable: 500_000,
      supplier_income: -500_000,
    });
    const again = await post(owner.headers, "/rebates/accrue", {
      periodFrom: month.from,
      periodTo: month.to,
    });
    expect(again.body.data).toMatchObject({ accrued: [], skipped: 2 });

    // Settlement: part, too much, the rest.
    const before = await supplierBalance(supplier.id);
    const part = await post(owner.headers, `/rebates/${accrual.id}/settle`, {
      id: newId(),
      amountPaisa: 100_000,
    });
    expect(part.status).toBe(200);
    expect(part.body.data.accrual).toMatchObject({
      settledPaisa: 100_000,
      outstandingPaisa: 150_000,
    });
    expect(part.body.data.debitNote).toMatchObject({
      amountPaisa: 100_000,
      rebateAccrualId: accrual.id,
    });
    expect(part.body.data.debitNote.number).toMatch(/^DBN/);
    expect(await journal("debit_note", part.body.data.debitNote.id)).toEqual({
      accounts_payable: 100_000,
      rebates_receivable: -100_000,
    });
    expect(await supplierBalance(supplier.id)).toBe(before - 100_000);
    const over = await post(owner.headers, `/rebates/${accrual.id}/settle`, {
      id: newId(),
      amountPaisa: 150_001,
    });
    expect(over.body.error.details.rule).toBe("OVER_SETTLED");
    const rest = await post(owner.headers, `/rebates/${accrual.id}/settle`, { id: newId() });
    expect(rest.body.data.accrual.outstandingPaisa).toBe(0);
    const open = await get(owner.headers, `/rebates?supplierId=${supplier.id}&open=true`);
    expect(open.body.data.map((row: { term: { type: string } }) => row.term.type)).toEqual([
      "listing_fee",
    ]);
    const viewer = await staff((await scene()).branch.id, ["supplier.view"]);
    expect((await get(viewer.headers, "/rebates")).status).toBe(403);
  });

  it("knows which calendar periods ended before a day", () => {
    expect(periodsEndedBefore("2027-02-01")).toEqual([{ from: "2027-01-01", to: "2027-01-31" }]);
    expect(periodsEndedBefore("2027-04-01")).toEqual([
      { from: "2027-03-01", to: "2027-03-31" },
      { from: "2027-01-01", to: "2027-03-31" },
    ]);
    expect(periodsEndedBefore("2027-01-01")).toEqual([
      { from: "2026-12-01", to: "2026-12-31" },
      { from: "2026-10-01", to: "2026-12-31" },
      { from: "2026-01-01", to: "2026-12-31" },
    ]);
  });
});

describe("claims and debit notes (SRM-05)", () => {
  it("settles a price difference against cost and gives back its input VAT on a Mushak-6.8 (D-159)", async () => {
    const { owner, supplier } = await world();
    await db.update(suppliers).set({ bin: "000777888" }).where(eq(suppliers.id, supplier.id));
    const item = await insertTestVariant(db, { pricePaisa: 15_000 });
    await request(app)
      .put("/api/v1/settings/purchasing.inputVatRecoverable")
      .set(owner.headers)
      .send({ value: true })
      .expect(200);
    try {
      const receiptId = newId();
      await api.createReceipt(owner.headers, {
        id: receiptId,
        supplierId: supplier.id,
        mushakNo: `6.3-${newId().slice(-5)}`,
        mushakDate: businessDateOf(new Date()),
        mushakVatPaisa: 15_000,
        lines: [
          {
            variantId: item.variantId,
            qtyMilli: 10_000,
            lineTotalPaisa: 115_000,
            vatPaisa: 15_000,
          },
        ],
      });
      expect((await api.postReceipt(owner.headers, receiptId, true)).body.data.vatClaimable).toBe(
        true,
      );
      const claimId = newId();
      await post(owner.headers, "/supplier-claims", {
        id: claimId,
        supplierId: supplier.id,
        type: "price_difference",
        refType: "goods_receipt",
        refId: receiptId,
        amountPaisa: 11_500,
        description: "Billed above the agreed price",
      }).expect(201);
      await post(owner.headers, `/supplier-claims/${claimId}/accept`, {
        acceptedPaisa: 11_500,
        note: null,
      }).expect(200);
      const noteId = newId();
      await post(owner.headers, `/supplier-claims/${claimId}/settle`, {
        debitNoteId: noteId,
      }).expect(200);
      // ৳115 back: ৳100 off the cost of sales, ৳15 of input VAT given back.
      expect(await journal("debit_note", noteId)).toEqual({
        accounts_payable: 11_500,
        purchase_rebates: -10_000,
        input_vat: -1_500,
      });
      const notes = await db.execute<{ kind: string; vat: string }>(
        sql`select kind::text as kind, vat_paisa::text as vat from vat_notes
          where source_type = 'supplier_claim' and source_id = ${claimId}`,
      );
      expect(notes.rows).toEqual([{ kind: "debit", vat: "1500" }]);
    } finally {
      await request(app)
        .put("/api/v1/settings/purchasing.inputVatRecoverable")
        .set(owner.headers)
        .send({ value: false });
    }
  });

  it("raises, accepts for less, settles with a debit note, and keeps posted notes immutable", async () => {
    const { owner, supplier, branch } = await world();
    const id = newId();
    const raised = await post(owner.headers, "/supplier-claims", {
      id,
      supplierId: supplier.id,
      type: "expiry",
      amountPaisa: 120_000,
      description: "12 packs past expiry on arrival",
    });
    expect(raised.status).toBe(201);
    expect(raised.body.data).toMatchObject({ status: "raised", branch: { id: branch.id } });
    expect(raised.body.data.number).toMatch(/^CLM/);
    expect(
      (await post(owner.headers, `/supplier-claims/${id}/settle`, { debitNoteId: newId() })).status,
    ).toBe(409);
    const tooMuch = await post(owner.headers, `/supplier-claims/${id}/accept`, {
      acceptedPaisa: 130_000,
    });
    expect(tooMuch.status).toBe(400);
    const accepted = await post(owner.headers, `/supplier-claims/${id}/accept`, {
      acceptedPaisa: 100_000,
      note: "Two packs were our handling",
    });
    expect(accepted.body.data).toMatchObject({ status: "accepted", acceptedPaisa: 100_000 });
    const before = await supplierBalance(supplier.id);
    const noteId = newId();
    const settled = await post(owner.headers, `/supplier-claims/${id}/settle`, {
      debitNoteId: noteId,
    });
    expect(settled.body.data).toMatchObject({ status: "settled", debitNote: { id: noteId } });
    expect(await supplierBalance(supplier.id)).toBe(before - 100_000);
    expect(await journal("debit_note", noteId)).toEqual({
      accounts_payable: 100_000,
      supplier_income: -100_000,
    });

    const rejectedId = newId();
    await post(owner.headers, "/supplier-claims", {
      id: rejectedId,
      supplierId: supplier.id,
      type: "short_supply",
      amountPaisa: 5000,
      description: "One carton short",
    });
    const rejected = await post(owner.headers, `/supplier-claims/${rejectedId}/reject`, {
      reason: "Signed as complete",
    });
    expect(rejected.body.data.status).toBe("rejected");

    const manual = await post(owner.headers, "/debit-notes", {
      id: newId(),
      supplierId: supplier.id,
      amountPaisa: 25_050,
      reason: "Price difference on invoice INV-1",
    });
    expect(manual.status).toBe(201);
    const listed = await get(owner.headers, `/debit-notes?supplierId=${supplier.id}`);
    expect(listed.body.meta.total).toBe(2);
    await withRollback(async (tx) => {
      await expectPgError(tx, PG_ERROR.APPEND_ONLY, (s) =>
        s.update(debitNotes).set({ amountPaisa: 1 }).where(eq(debitNotes.id, noteId)),
      );
    });
    const ledger = await db.execute<{ n: number }>(
      sql`select count(*)::int as n from supplier_ledger where supplier_id = ${supplier.id} and type = 'debit_note'`,
    );
    expect(ledger.rows[0]?.n).toBe(2);
  });
});

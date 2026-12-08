import {
  addBusinessDays,
  businessDateOf,
  priceCart,
  type PosCatalogDto,
  type PricingCustomer,
} from "@supershop/shared";
import { and, eq, inArray, sql } from "drizzle-orm";
import request from "supertest";
import { beforeAll, describe, expect, it } from "vitest";
import { db } from "../../db/client";
import {
  accounts,
  cashAccounts,
  journalEntries,
  journalLines,
  saleReturns,
  sales,
} from "../../db/schema";
import { newId } from "../../lib/ids";
import { buildProduct, buildSupplier, buildTerminal, systemRole } from "../../test/builders";
import { ensureSystemAccounts } from "../accounting/posting.repository";
import { app, crmScene, newCustomer } from "../crm/test-support";
import { openStock } from "../inventory/doc-test-helpers";

type Headers = Record<string, string>;
const CLAIMS = "/api/v1/funder-claims";
const today = () => businessDateOf(new Date());
const yesterday = () => addBusinessDays(today(), -1);

beforeAll(async () => {
  await systemRole(db, "cashier");
});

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
  return rows.reduce<Record<string, number>>((sums, row) => {
    const key = row.key ?? "other";
    return { ...sums, [key]: (sums[key] ?? 0) + row.debit - row.credit };
  }, {});
}

async function ring(
  headers: Headers,
  customerId: string,
  variantId: string,
  payments: (total: number) => object[] = (total) => [{ method: "cash", amountPaisa: total }],
) {
  const catalog: PosCatalogDto = (await request(app).get("/api/v1/pos/catalog").set(headers)).body
    .data;
  const customer: PricingCustomer = (
    await request(app).get(`/api/v1/pos/customers/${customerId}`).set(headers)
  ).body.data;
  const lines = [{ id: newId(), variantId, qtyMilli: 1000 }];
  const priced = priceCart(
    {
      branchId: catalog.branchId,
      channel: "pos",
      at: new Date().toISOString(),
      customerId,
      lines,
      payments: [],
      couponCodes: [],
    },
    { items: catalog.items, promotions: catalog.promotions, coupons: [], customer },
    catalog.rules,
  );
  const res = await request(app)
    .post("/api/v1/sales")
    .set(headers)
    .send({
      id: newId(),
      customerId,
      lines,
      payments: payments(priced.totals.totalPaisa),
      couponCodes: [],
      expectedTotalPaisa: priced.totals.totalPaisa,
    });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.data as { id: string; lines: { id: string }[] };
}

/** Test set-up only: the bills were rung up yesterday, so a claim may cover them. */
async function moveToYesterday(saleIds: string[], returnIds: string[]) {
  await db.transaction(async (tx) => {
    await tx.execute(sql`set local session_replication_role = replica`);
    await tx.update(sales).set({ businessDate: yesterday() }).where(inArray(sales.id, saleIds));
    if (returnIds.length > 0) {
      await tx
        .update(saleReturns)
        .set({ businessDate: yesterday() })
        .where(inArray(saleReturns.id, returnIds));
    }
  });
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

async function promotion(headers: Headers, variantId: string, funding: object) {
  const res = await request(app)
    .post("/api/v1/promotions")
    .set(headers)
    .send({
      id: newId(),
      name: `Funded ${newId().slice(-6)}`,
      config: { type: "percent", percentBp: 1000 },
      targets: [{ type: "variant", id: variantId }],
      startsAt: new Date(Date.now() - 60_000).toISOString(),
      funding,
    });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.data.id as string;
}

describe("funder claims (PRC-15, PRC-16, PRC-19, D-192)", () => {
  it("claims a bank's share and points once, takes its payment and writes off the rest", async () => {
    const world = await crmScene();
    const tag = newId().slice(-6).toUpperCase();
    const prefix = `6${Date.now() % 100_000}`.padEnd(6, "0");
    const bank = await request(app)
      .post("/api/v1/promotion-funders")
      .set(world.owner.headers)
      .send({
        id: newId(),
        code: `CB${tag}`,
        name: `Claim Bank ${tag}`,
        kind: "bank",
        cardBinPrefixes: [prefix],
        acceptsRewardPoints: true,
      })
      .expect(201);
    const bankId = bank.body.data.id as string;
    const oil = await buildProduct(db, { name: `Oil ${tag}`, variant: { pricePaisa: 20_000 } });
    const soap = await buildProduct(db, { name: `Soap ${tag}`, variant: { pricePaisa: 5000 } });
    await openStock(app, world.owner.headers, [
      { variantId: oil.variant.id, qtyMilli: 10_000, unitCostPaisa: 15_000 },
      { variantId: soap.variant.id, qtyMilli: 10_000, unitCostPaisa: 3000 },
    ]);
    // The bank pays half of a 10 % discount: ৳10 a bottle of oil.
    await promotion(world.owner.headers, oil.variant.id, {
      source: "bank",
      funderId: bankId,
      shareBp: 5000,
    });
    const customer = await newCustomer(world.owner.headers, { name: `Claim Buyer ${tag}` });
    const first = await ring(world.cashier.headers, customer, oil.variant.id);
    const second = await ring(world.cashier.headers, customer, oil.variant.id);
    const points = await ring(world.cashier.headers, customer, soap.variant.id, (total) => [
      { method: "bank_points", amountPaisa: 2000, cardBin: `${prefix}11` },
      { method: "cash", amountPaisa: total - 2000 },
    ]);
    const counter = await buildTerminal(db, { branchId: world.branch.id });
    await request(app)
      .post("/api/v1/shifts")
      .set(world.owner.headers)
      .send({ id: newId(), terminalId: counter.id, openingFloatPaisa: 100_000 })
      .expect(201);
    const returned = await request(app)
      .post(`/api/v1/sales/${second.id}/returns`)
      .set(world.owner.headers)
      .send({
        id: newId(),
        lines: [{ saleItemId: second.lines[0]?.id, qtyMilli: 1000 }],
        reason: "Customer changed their mind",
      });
    expect(returned.status, JSON.stringify(returned.body)).toBe(201);
    await moveToYesterday([first.id, second.id, points.id], [returned.body.data.id]);

    const recon = async () =>
      (
        await request(app)
          .get(`${CLAIMS}/reconciliation?branchId=${world.branch.id}`)
          .set(world.owner.headers)
          .expect(200)
      ).body.data;
    const before = await recon();
    expect(before).toMatchObject({ ledgerPaisa: 3000, explainedPaisa: 3000, differencePaisa: 0 });
    expect(before.rows).toEqual([
      expect.objectContaining({
        funder: { id: bankId, name: `Claim Bank ${tag}` },
        unclaimedPaisa: 3000,
      }),
    ]);

    const body = (overrides: object = {}) => ({
      id: newId(),
      branchId: world.branch.id,
      source: "bank",
      funderId: bankId,
      from: yesterday(),
      to: yesterday(),
      ...overrides,
    });
    const open = await request(app)
      .post(CLAIMS)
      .set(world.owner.headers)
      .send(body({ to: today() }));
    expect(open.body.error.details.rule).toBe("FUNDER_CLAIM_PERIOD_OPEN");
    const notAllowed = await request(app).post(CLAIMS).set(world.cashier.headers).send(body());
    expect(notAllowed.status).toBe(403);

    const claimBody = body({ note: "November week 2" });
    const claim = await request(app).post(CLAIMS).set(world.owner.headers).send(claimBody);
    expect(claim.status, JSON.stringify(claim.body)).toBe(201);
    expect(claim.body.data).toMatchObject({
      source: "bank",
      funder: { id: bankId },
      claimedPaisa: 3000,
      outstandingPaisa: 3000,
      lineCount: 4,
      status: "open",
      supplierClaim: null,
    });
    expect(
      claim.body.data.lines.map((line: { source: string; amountPaisa: number }) => [
        line.source,
        line.amountPaisa,
      ]),
    ).toEqual(
      expect.arrayContaining([
        ["sale_promotion", 1000],
        ["sale_promotion", 1000],
        ["return_promotion", -1000],
        ["bank_points", 2000],
      ]),
    );
    await request(app).post(CLAIMS).set(world.owner.headers).send(claimBody).expect(200);
    // Every line is claimed: nothing is left for a second claim.
    const again = await request(app).post(CLAIMS).set(world.owner.headers).send(body());
    expect(again.body.error.details.rule).toBe("FUNDER_CLAIM_EMPTY");

    const file = await request(app)
      .get(`${CLAIMS}/${claimBody.id}/file`)
      .set(world.owner.headers)
      .expect(200);
    expect(file.headers["content-type"]).toContain("text/csv");
    expect(file.text).toContain(claim.body.data.number);
    expect(file.text).toContain("Reward points redeemed");
    expect(file.text).toContain(`${prefix}11`);

    const account = await bankAccount(world.branch.id);
    const receipt = {
      id: newId(),
      amountPaisa: 2000,
      cashAccountId: account.id,
      receivedOn: today(),
      reference: "BEFTN 1234",
    };
    const paid = await request(app)
      .post(`${CLAIMS}/${claimBody.id}/receipts`)
      .set(world.owner.headers)
      .send(receipt);
    expect(paid.status, JSON.stringify(paid.body)).toBe(200);
    expect(paid.body.data).toMatchObject({ receivedPaisa: 2000, outstandingPaisa: 1000 });
    expect(await journalOf("funder_claim_receipt", receipt.id)).toMatchObject({
      bank: 2000,
      funder_receivable: -2000,
    });
    const tooMuch = await request(app)
      .post(`${CLAIMS}/${claimBody.id}/receipts`)
      .set(world.owner.headers)
      .send({ ...receipt, id: newId(), amountPaisa: 1500 });
    expect(tooMuch.body.error.details.rule).toBe("FUNDER_CLAIM_OVERPAID");

    const closed = await request(app)
      .post(`${CLAIMS}/${claimBody.id}/close`)
      .set(world.owner.headers)
      .send({ reason: "The bank disputes one bill" });
    expect(closed.status, JSON.stringify(closed.body)).toBe(200);
    expect(closed.body.data).toMatchObject({
      status: "closed",
      writtenOffPaisa: 1000,
      outstandingPaisa: 0,
      closeReason: "The bank disputes one bill",
    });
    expect(await journalOf("funder_claim", claimBody.id)).toMatchObject({
      promotion_funding_income: 1000,
      funder_receivable: -1000,
    });
    const after = await recon();
    expect(after).toMatchObject({ ledgerPaisa: 0, explainedPaisa: 0, differencePaisa: 0 });
  });

  it("bills a supplier's share back through a supplier claim and its debit note", async () => {
    const world = await crmScene();
    const tag = newId().slice(-6).toUpperCase();
    const supplier = await buildSupplier(db);
    const oil = await buildProduct(db, { name: `Oil ${tag}`, variant: { pricePaisa: 20_000 } });
    await openStock(app, world.owner.headers, [
      { variantId: oil.variant.id, qtyMilli: 10_000, unitCostPaisa: 15_000 },
    ]);
    await promotion(world.owner.headers, oil.variant.id, {
      source: "supplier",
      funderId: supplier.id,
      shareBp: 10_000,
    });
    const customer = await newCustomer(world.owner.headers, { name: `Bill-back ${tag}` });
    const sale = await ring(world.cashier.headers, customer, oil.variant.id);
    await moveToYesterday([sale.id], []);

    const id = newId();
    const claim = await request(app).post(CLAIMS).set(world.owner.headers).send({
      id,
      branchId: world.branch.id,
      source: "supplier",
      funderId: supplier.id,
      from: yesterday(),
      to: yesterday(),
    });
    expect(claim.status, JSON.stringify(claim.body)).toBe(201);
    expect(claim.body.data).toMatchObject({
      claimedPaisa: 2000,
      supplier: { id: supplier.id },
      supplierClaim: { status: "raised" },
    });
    const supplierClaimId = claim.body.data.supplierClaim.id as string;
    // A bill-back cannot be paid in here: it goes through the supplier claim.
    const direct = await request(app)
      .post(`${CLAIMS}/${id}/close`)
      .set(world.owner.headers)
      .send({ reason: "No" });
    expect(direct.status).toBe(409);

    await request(app)
      .post(`/api/v1/supplier-claims/${supplierClaimId}/accept`)
      .set(world.owner.headers)
      .send({ acceptedPaisa: 1500, note: "Agreed ৳15" })
      .expect(200);
    const debitNoteId = newId();
    const settled = await request(app)
      .post(`/api/v1/supplier-claims/${supplierClaimId}/settle`)
      .set(world.owner.headers)
      .send({ debitNoteId });
    expect(settled.status, JSON.stringify(settled.body)).toBe(200);
    expect(await journalOf("debit_note", debitNoteId)).toMatchObject({ funder_receivable: -1500 });
    const done = await request(app).get(`${CLAIMS}/${id}`).set(world.owner.headers).expect(200);
    expect(done.body.data).toMatchObject({
      status: "closed",
      receivedPaisa: 1500,
      writtenOffPaisa: 500,
      outstandingPaisa: 0,
      supplierClaim: { status: "settled" },
    });

    // A supplier claim of this type is never raised by hand.
    const manual = await request(app)
      .post("/api/v1/supplier-claims")
      .set(world.owner.headers)
      .send({
        id: newId(),
        supplierId: supplier.id,
        type: "promotion_funding",
        amountPaisa: 1000,
        description: "By hand",
      });
    expect(manual.status).toBe(400);
  });
});

import { priceCart, type PosCatalogDto, type PricingCustomer } from "@supershop/shared";
import { and, eq } from "drizzle-orm";
import request from "supertest";
import { beforeAll, describe, expect, it } from "vitest";
import { db } from "../../db/client";
import { accounts, journalEntries, journalLines, salePayments } from "../../db/schema";
import { newId } from "../../lib/ids";
import { buildProduct, buildTerminal, systemRole } from "../../test/builders";
import { app, crmScene, newCustomer } from "../crm/test-support";
import { openStock } from "../inventory/doc-test-helpers";

type Headers = Record<string, string>;
const FUNDERS = "/api/v1/promotion-funders";

beforeAll(async () => {
  await systemRole(db, "cashier");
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
  return rows.reduce<Record<string, number>>((sums, row) => {
    const key = row.key ?? "other";
    return { ...sums, [key]: (sums[key] ?? 0) + row.debit - row.credit };
  }, {});
}

async function catalogOf(headers: Headers): Promise<PosCatalogDto> {
  return (await request(app).get("/api/v1/pos/catalog").set(headers)).body.data;
}

/** Rings up one line at the counter, paid as given (the rest in cash). */
async function ring(
  headers: Headers,
  customerId: string,
  variantId: string,
  payments: (total: number) => object[] = (total) => [{ method: "cash", amountPaisa: total }],
) {
  const catalog = await catalogOf(headers);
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
  return request(app)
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
}

describe("promotion funders (PRC-15, PRC-16, PRC-19, D-191)", () => {
  it("keeps a register of funding banks and MFS providers", async () => {
    const world = await crmScene();
    const tag = newId().slice(-6).toUpperCase();
    const body = {
      id: newId(),
      code: `CTY${tag}`,
      name: `City Bank ${tag}`,
      kind: "bank",
      cardBinPrefixes: ["412345"],
      acceptsRewardPoints: true,
      claimEmail: "claims@example.com",
    };
    const created = await request(app).post(FUNDERS).set(world.owner.headers).send(body);
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body.data).toMatchObject({
      code: body.code,
      kind: "bank",
      cardBinPrefixes: ["412345"],
      acceptsRewardPoints: true,
      isActive: true,
    });
    // The same request again is a no-op; another funder with the code is refused.
    await request(app).post(FUNDERS).set(world.owner.headers).send(body).expect(200);
    const taken = await request(app)
      .post(FUNDERS)
      .set(world.owner.headers)
      .send({ ...body, id: newId() });
    expect(taken.status).toBe(409);

    const wallet = await request(app)
      .post(FUNDERS)
      .set(world.owner.headers)
      .send({
        id: newId(),
        code: `BK${tag}`,
        name: "bKash",
        kind: "mfs",
        cardBinPrefixes: ["4111"],
      });
    expect(wallet.status).toBe(400);
    expect(wallet.body.error.details[0].path).toBe("cardBinPrefixes");
    const pointsWithoutBins = await request(app)
      .post(FUNDERS)
      .set(world.owner.headers)
      .send({
        id: newId(),
        code: `XB${tag}`,
        name: "X Bank",
        kind: "bank",
        acceptsRewardPoints: true,
      });
    expect(pointsWithoutBins.status).toBe(400);

    const notAllowed = await request(app)
      .post(FUNDERS)
      .set(world.cashier.headers)
      .send({ ...body, id: newId(), code: `NO${tag}` });
    expect(notAllowed.status).toBe(403);

    const edited = await request(app)
      .patch(`${FUNDERS}/${body.id}`)
      .set(world.owner.headers)
      .send({ cardBinPrefixes: ["412345", "512345"], contactName: "Card desk" });
    expect(edited.status, JSON.stringify(edited.body)).toBe(200);
    expect(edited.body.data).toMatchObject({
      cardBinPrefixes: ["412345", "512345"],
      contactName: "Card desk",
    });
    const found = await request(app)
      .get(`${FUNDERS}?kind=bank&q=${encodeURIComponent(body.code)}`)
      .set(world.owner.headers)
      .expect(200);
    expect(found.body.data.map((row: { id: string }) => row.id)).toEqual([body.id]);
  });

  it("accrues the funder's share, caps it, and gives it back on a return", async () => {
    const world = await crmScene();
    const tag = newId().slice(-6).toUpperCase();
    const bank = await request(app)
      .post(FUNDERS)
      .set(world.owner.headers)
      .send({ id: newId(), code: `FB${tag}`, name: `Funding Bank ${tag}`, kind: "bank" })
      .expect(201);
    const oil = await buildProduct(db, { name: `Oil ${tag}`, variant: { pricePaisa: 20_000 } });
    await openStock(app, world.owner.headers, [
      { variantId: oil.variant.id, qtyMilli: 10_000, unitCostPaisa: 15_000 },
    ]);
    const customer = await newCustomer(world.owner.headers, { name: `Oil Buyer ${tag}` });

    // Unknown funders are refused; per-customer caps need a members-only offer.
    const promotion = (funding: object) =>
      request(app)
        .post("/api/v1/promotions")
        .set(world.owner.headers)
        .send({
          id: newId(),
          name: `Bank week ${tag}`,
          config: { type: "percent", percentBp: 1000 },
          targets: [{ type: "variant", id: oil.variant.id }],
          startsAt: new Date(Date.now() - 60_000).toISOString(),
          funding,
        });
    const unknown = await promotion({ source: "bank", funderId: newId(), shareBp: 5000 });
    expect(unknown.body.error.details.rule).toBe("FUNDER_UNKNOWN");
    const perCustomer = await promotion({
      source: "bank",
      funderId: bank.body.data.id,
      shareBp: 5000,
      perCustomerCapPaisa: 1000,
    });
    expect(perCustomer.status).toBe(400);
    // The bank pays half the discount, at most ৳15 over the whole campaign.
    const offer = await promotion({
      source: "bank",
      funderId: bank.body.data.id,
      shareBp: 5000,
      campaignCapPaisa: 1500,
    });
    expect(offer.status, JSON.stringify(offer.body)).toBe(201);
    expect(offer.body.data.funding).toMatchObject({ campaignCapPaisa: 1500 });

    const sold = await ring(world.cashier.headers, customer, oil.variant.id);
    expect(sold.status, JSON.stringify(sold.body)).toBe(201);
    expect(sold.body.data.totals.totalPaisa).toBe(18_000);
    expect(sold.body.data.promotions).toMatchObject([
      { fundedPaisa: 1000, funder: { id: bank.body.data.id, kind: "bank" } },
    ]);
    const saleJournal = await journalOf("sale", sold.body.data.id);
    expect(saleJournal).toMatchObject({
      funder_receivable: 1000,
      promotion_funding_income: -1000,
    });

    // ৳5 of the bank's ৳15 is left: it covers a further ৳10 of discount.
    const catalog = await catalogOf(world.cashier.headers);
    const listed = catalog.promotions.find((row) => row.id === offer.body.data.id);
    expect(listed?.remainingBudgetPaisa).toBe(1000);

    // Returns are a manager's: the owner takes this one at a second counter.
    const counter = await buildTerminal(db, { branchId: world.branch.id });
    await request(app)
      .post("/api/v1/shifts")
      .set(world.owner.headers)
      .send({ id: newId(), terminalId: counter.id, openingFloatPaisa: 100_000 })
      .expect(201);
    const returned = await request(app)
      .post(`/api/v1/sales/${sold.body.data.id}/returns`)
      .set(world.owner.headers)
      .send({
        id: newId(),
        lines: [{ saleItemId: sold.body.data.lines[0].id, qtyMilli: 1000 }],
        reason: "Customer changed their mind",
      });
    expect(returned.status, JSON.stringify(returned.body)).toBe(201);
    expect(await journalOf("sale_return", returned.body.data.id)).toMatchObject({
      funder_receivable: -1000,
      promotion_funding_income: 1000,
    });
    expect(returned.body.data).toMatchObject({
      fundedPaisa: 1000,
      promotions: [{ fundedPaisa: 1000, funder: { id: bank.body.data.id } }],
    });
  });

  it("matches a bank reward-points tender to its bank by the card BIN", async () => {
    const world = await crmScene();
    const tag = newId().slice(-6).toUpperCase();
    const prefix = `7${Date.now() % 100_000}`.padEnd(6, "0");
    const bank = await request(app)
      .post(FUNDERS)
      .set(world.owner.headers)
      .send({
        id: newId(),
        code: `RP${tag}`,
        name: `Points Bank ${tag}`,
        kind: "bank",
        cardBinPrefixes: [prefix],
        acceptsRewardPoints: true,
      })
      .expect(201);
    const soap = await buildProduct(db, { name: `Soap ${tag}`, variant: { pricePaisa: 5000 } });
    await openStock(app, world.owner.headers, [
      { variantId: soap.variant.id, qtyMilli: 10_000, unitCostPaisa: 3000 },
    ]);
    const customer = await newCustomer(world.owner.headers, { name: `Soap Buyer ${tag}` });
    const pointsOf = (cardBin: string | null) => (total: number) => [
      { method: "bank_points", amountPaisa: 2000, cardBin },
      { method: "cash", amountPaisa: total - 2000 },
    ];

    const noCard = await ring(world.cashier.headers, customer, soap.variant.id, pointsOf(null));
    expect(noCard.status).toBe(422);
    expect(noCard.body.error.details.rule).toBe("BANK_POINTS_UNKNOWN_BANK");
    const otherBank = await ring(
      world.cashier.headers,
      customer,
      soap.variant.id,
      pointsOf("99999999"),
    );
    expect(otherBank.status).toBe(422);

    const paid = await ring(
      world.cashier.headers,
      customer,
      soap.variant.id,
      pointsOf(`${prefix}12`),
    );
    expect(paid.status, JSON.stringify(paid.body)).toBe(201);
    const rows = await db
      .select()
      .from(salePayments)
      .where(eq(salePayments.saleId, paid.body.data.id));
    const points = rows.find((row) => row.method === "bank_points");
    expect(points?.funderId).toBe(bank.body.data.id);
    expect(await journalOf("sale", paid.body.data.id)).toMatchObject({ funder_receivable: 2000 });
  });
});

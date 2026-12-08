import {
  addBusinessDays,
  businessDateOf,
  businessDaysBetween,
  divRoundHalfUp,
  investorShareOf,
} from "@supershop/shared";
import request from "supertest";
import { beforeAll, describe, expect, it } from "vitest";
import { db } from "../../db/client";
import { newId } from "../../lib/ids";
import { buildCategory, buildProduct, systemRole } from "../../test/builders";
import { app, crmScene, newCustomer, sell } from "../crm/test-support";
import { actor, openStock } from "../inventory/doc-test-helpers";
import type { Headers } from "../purchasing/test-support";
import { chargeRent } from "./investors.service";

const post = (headers: Headers, path: string, body: object = {}) =>
  request(app).post(`/api/v1${path}`).set(headers).send(body);
const get = (headers: Headers, path: string) => request(app).get(`/api/v1${path}`).set(headers);

beforeAll(async () => {
  await systemRole(db, "cashier");
  await systemRole(db, "accountant");
});

describe("investor stores (FRN-01, 02, 04)", () => {
  it("signs an agreement, reports store gross margin and charges the investor", async () => {
    const world = await crmScene();
    const owner = world.owner.headers;
    const accountant = await actor(
      { roles: ["accountant"], branchIds: [world.branch.id] },
      world.branch.id,
    );
    const tag = newId().slice(-6).toUpperCase();
    const today = businessDateOf(new Date());

    const investorId = newId();
    const investor = {
      id: investorId,
      code: `inv-${tag}`,
      name: `Investor ${tag}`,
      phone: "01711000000",
      bankName: "Sonali Bank",
      bankAccountNo: "0123456789",
    };
    expect((await post(accountant.headers, "/investors", investor)).status).toBe(403);
    const added = await post(owner, "/investors", investor);
    expect(added.status, JSON.stringify(added.body)).toBe(201);
    expect(added.body.data).toMatchObject({ code: `INV-${tag}`, balancePaisa: 0 });
    expect((await post(owner, "/investors", { ...investor, id: newId() })).status).toBe(409);

    const storeId = newId();
    const rent = 3_000_000;
    const agreement = {
      id: storeId,
      investorId,
      branchId: world.branch.id,
      startsOn: today,
      investedPaisa: 500_000_000,
      profitShareBp: 4000,
      monthlyRentPaisa: rent,
      agreementRef: `AGR-${tag}`,
    };
    const signed = await post(owner, "/investor-stores", agreement);
    expect(signed.status, JSON.stringify(signed.body)).toBe(201);
    expect(signed.body.data).toMatchObject({ current: true, profitShareBp: 4000 });
    const clash = await post(owner, "/investor-stores", {
      ...agreement,
      id: newId(),
      startsOn: addBusinessDays(today, -30),
      endsOn: today,
    });
    expect(clash.body.error.details).toMatchObject({ rule: "INVESTOR_STORE_OVERLAP" });

    // A sale in the store shows in its gross margin.
    const category = await buildCategory(db, { name: `Rice ${tag}` });
    const rice = await buildProduct(db, {
      name: `Rice ${tag}`,
      categoryId: category.id,
      variant: { pricePaisa: 8_000 },
    });
    await openStock(app, owner, [
      { variantId: rice.variant.id, qtyMilli: 20_000, unitCostPaisa: 6_000 },
    ]);
    const customer = await newCustomer(owner, { name: `Rice Buyer ${tag}` });
    await sell(world.cashier.headers, customer, rice.variant.id, 5_000);
    const pnl = await get(
      accountant.headers,
      `/investor-stores/${storeId}/pnl?from=${today}&to=${today}`,
    );
    expect(pnl.status, JSON.stringify(pnl.body)).toBe(200);
    const totals = pnl.body.data.totals;
    expect(totals.salesPaisa).toBeGreaterThan(0);
    expect(totals.costOfSalesPaisa).toBe(30_000);
    expect(totals.grossProfitPaisa).toBe(
      totals.netSalesPaisa - totals.costOfSalesPaisa + totals.rebatesPaisa,
    );
    expect(totals.investorSharePaisa).toBe(investorShareOf(totals.grossProfitPaisa, 4000));
    expect(pnl.body.data.months).toHaveLength(1);

    // Electricity charged by accounts, then the month's rent by the job (once, prorated).
    const electricity = {
      id: newId(),
      investorStoreId: storeId,
      kind: "electricity",
      chargedOn: today,
      amountPaisa: 1_250_000,
      description: `DESCO bill ${tag}`,
    };
    const charged = await post(accountant.headers, "/investor-charges", electricity);
    expect(charged.status, JSON.stringify(charged.body)).toBe(201);
    await post(accountant.headers, "/investor-charges", electricity).expect(200);
    const outside = await post(accountant.headers, "/investor-charges", {
      ...electricity,
      id: newId(),
      chargedOn: addBusinessDays(today, -1),
    });
    expect(outside.body.error.details).toMatchObject({
      rule: "INVESTOR_CHARGE_OUTSIDE_AGREEMENT",
    });
    expect(await chargeRent()).toBeGreaterThanOrEqual(1);
    await chargeRent();
    const monthStart = `${today.slice(0, 7)}-01`;
    const monthEnd = addBusinessDays(
      `${addBusinessDays(`${today.slice(0, 7)}-28`, 4).slice(0, 7)}-01`,
      -1,
    );
    const expectedRent = Number(
      divRoundHalfUp(
        BigInt(rent) * BigInt(businessDaysBetween(today, monthEnd) + 1),
        BigInt(businessDaysBetween(monthStart, monthEnd) + 1),
      ),
    );
    const rents = await get(
      accountant.headers,
      `/investor-charges?investorStoreId=${storeId}&kind=rent`,
    );
    expect(rents.body.data).toEqual([
      expect.objectContaining({ source: "monthly_rent", amountPaisa: expectedRent }),
    ]);
    expect((await get(owner, `/investors/${investorId}`)).body.data.balancePaisa).toBe(
      -(1_250_000 + expectedRent),
    );

    // A charge not yet settled may be cancelled, once.
    await post(accountant.headers, `/investor-charges/${electricity.id}/void`, {
      reason: "Billed to the wrong store",
    }).expect(200);
    expect(
      (
        await post(accountant.headers, `/investor-charges/${electricity.id}/void`, {
          reason: "Again",
        })
      ).status,
    ).toBe(409);
    const account = await get(accountant.headers, `/investors/${investorId}/ledger`);
    expect(account.body.data.entries.map((entry: { kind: string }) => entry.kind)).toEqual([
      "charge",
      "charge",
      "charge_void",
    ]);
    expect(account.body.data.closingPaisa).toBe(-expectedRent);

    // The agreement ends, never before its last charge.
    const early = await post(owner, `/investor-stores/${storeId}/end`, {
      endsOn: today,
      note: "Investor sold out",
    });
    expect(early.status, JSON.stringify(early.body)).toBe(200);
    expect(early.body.data).toMatchObject({ endsOn: today });
    const listed = await get(
      accountant.headers,
      `/investor-stores?investorId=${investorId}&current=true`,
    );
    expect(listed.body.meta.total).toBe(1);
  });
});

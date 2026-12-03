import { and, eq } from "drizzle-orm";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { db } from "../../db/client";
import { supplierPayments } from "../../db/schema";
import { newId } from "../../lib/ids";
import { uniqueBranchCode } from "../../test/builders";
import { insertTestVariant } from "../inventory/test-helpers";
import { testMobile } from "../supplier-portal/test-helpers";
import { app, scene, staff, supplierBalance, type Headers } from "../purchasing/test-support";

const post = (headers: Headers, path: string, body: object = {}) =>
  request(app).post(`/api/v1${path}`).set(headers).send(body);
const put = (headers: Headers, path: string, body: object) =>
  request(app).put(`/api/v1${path}`).set(headers).send(body);
const get = (headers: Headers, path: string) => request(app).get(`/api/v1${path}`).set(headers);

describe("farmer procurement (PUR-13)", () => {
  it("onboards farmers, grades produce at the benchmark and pays by mobile wallet", async () => {
    const { owner } = await scene();
    const centre = newId();
    await post(owner.headers, "/branches", {
      id: centre,
      code: uniqueBranchCode(),
      name: "Kurigram collection centre",
    }).expect(201);
    const headers = { ...owner.headers, "x-branch-id": centre };
    const wallet = newId();
    await post(headers, "/cash-accounts", {
      id: wallet,
      type: "mfs",
      name: "Centre bKash",
      branchId: centre,
      openingBalancePaisa: 1_000_000,
    }).expect(201);
    const potato = await insertTestVariant(db, { saleType: "weight", name: "Potato" });

    // Farmers: phone, NID and wallet; no trade papers.
    const farmer = async (name: string, extra: object = {}) => {
      const id = newId();
      const created = await post(headers, "/farmers", {
        id,
        name,
        phone: testMobile(),
        address: "Char Rajibpur, Kurigram",
        mfsProvider: "bkash",
        ...extra,
      });
      expect(created.status, JSON.stringify(created.body)).toBe(201);
      return created.body.data as { id: string; phone: string; code: string };
    };
    const karim = await farmer("Abdul Karim", { nidNo: "1991234567890" });
    const rahela = await farmer("Rahela Begum");
    expect(karim.code).toMatch(/^F-\d{9}$/);
    const again = await post(headers, "/farmers", {
      id: newId(),
      name: "Same phone",
      phone: karim.phone,
      address: "x",
      mfsProvider: "nagad",
    });
    expect(again.body.error.details[0].path).toBe("phone");
    const collector = await staff(centre, ["supplier.view", "farm.collect"]);
    expect((await get(collector.headers, `/farmers/${karim.id}`)).body.data.nidNo).toBe("••••7890");

    // No collection without today's benchmark.
    const collect = (farmerId: string, lines: object[]) =>
      post(collector.headers, "/farm-collections", {
        id: newId(),
        branchId: centre,
        farmerId,
        lines,
      });
    const early = await collect(karim.id, [
      { variantId: potato.variantId, grade: "A", qtyMilli: 10_000 },
    ]);
    expect(early.body.error.details.rule).toBe("FARM_BENCHMARK_MISSING");
    const set = await put(headers, "/farm-benchmarks", {
      branchId: centre,
      prices: [{ variantId: potato.variantId, pricePaisa: 4_000 }],
    });
    expect(set.status, JSON.stringify(set.body)).toBe(200);
    expect(set.body.data[0].gradePrices).toEqual({ A: 4_000, B: 3_600, C: 3_000 });

    // Graded: 10 kg A at ৳40 + 5 kg B at ৳36 = ৳580; 4 kg C at ৳30 = ৳120.
    const first = await collect(karim.id, [
      { variantId: potato.variantId, grade: "A", qtyMilli: 10_000 },
      { variantId: potato.variantId, grade: "B", qtyMilli: 5_000 },
    ]);
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    expect(first.body.data).toMatchObject({ totalPaisa: 58_000, paid: false });
    expect(first.body.data.goodsReceipt.number).toEqual(expect.any(String));
    await collect(rahela.id, [{ variantId: potato.variantId, grade: "C", qtyMilli: 4_000 }]).expect(
      201,
    );
    expect(await supplierBalance(karim.id)).toBe(58_000);
    expect(
      (await get(headers, `/farm-collections?branchId=${centre}&paid=false`)).body.meta.total,
    ).toBe(2);

    // Payout: one MFS payment per farmer, from a wallet account only.
    expect(
      (
        await post(collector.headers, "/farm-payouts", {
          id: newId(),
          branchId: centre,
          cashAccountId: wallet,
          reference: "X",
        })
      ).status,
    ).toBe(403);
    const accounts = await request(app)
      .get("/api/v1/cash-accounts")
      .query({ branchId: centre })
      .set(headers);
    const safe = (accounts.body.data as { id: string; type: string }[]).find(
      (row) => row.type === "safe",
    );
    const wrong = await post(headers, "/farm-payouts", {
      id: newId(),
      branchId: centre,
      cashAccountId: safe?.id,
      reference: "BATCH-1",
    });
    expect(wrong.body.error.details.rule).toBe("PAYMENT_ACCOUNT_INVALID");
    const payoutId = newId();
    const payout = await post(headers, "/farm-payouts", {
      id: payoutId,
      branchId: centre,
      cashAccountId: wallet,
      reference: "BKASH-BULK-0412",
    });
    expect(payout.status, JSON.stringify(payout.body)).toBe(201);
    expect(payout.body.data).toMatchObject({ totalPaisa: 70_000 });
    expect(payout.body.data.farmers).toHaveLength(2);
    expect(await supplierBalance(karim.id)).toBe(0);
    expect(await supplierBalance(rahela.id)).toBe(0);
    const register = await get(headers, `/farm-payouts?branchId=${centre}`);
    expect(register.body.meta.total).toBe(1);
    expect(register.body.data[0]).toMatchObject({ id: payoutId, reference: "BKASH-BULK-0412" });
    // The same payout again pays nobody twice.
    await post(headers, "/farm-payouts", {
      id: payoutId,
      branchId: centre,
      cashAccountId: wallet,
      reference: "BKASH-BULK-0412",
    }).expect(200);
    const karimPayments = await db
      .select()
      .from(supplierPayments)
      .where(and(eq(supplierPayments.supplierId, karim.id), eq(supplierPayments.method, "mfs")));
    expect(karimPayments).toHaveLength(1);
    expect(
      (await get(headers, `/farm-collections?branchId=${centre}&paid=false`)).body.meta.total,
    ).toBe(0);
    const nothing = await post(headers, "/farm-payouts", {
      id: newId(),
      branchId: centre,
      cashAccountId: wallet,
      reference: "BKASH-BULK-0413",
    });
    expect(nothing.status).toBe(400);
  });
});

import { businessDateOf, measureLoyaltyDay } from "@supershop/shared";
import { and, eq, sql } from "drizzle-orm";
import request from "supertest";
import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../../app";
import { db } from "../../db/client";
import { accounts, business, customers, journalLines } from "../../db/schema";
import { newId } from "../../lib/ids";
import { systemContext } from "../../lib/request-context";
import { buildBranch } from "../../test/builders";
import * as points from "../customers/points.service";
import { actor } from "../inventory/doc-test-helpers";
import * as posting from "./posting.service";
import { sealCustomer } from "../customers/sealed";

const app = createApp();
const FIRST_DAY = "2024-01-10";
const SECOND_DAY = "2024-01-11";

beforeEach(async () => {
  await db.update(business).set({ periodLockDate: null });
});

async function balanceOf(systemKey: string): Promise<number> {
  const [row] = await db
    .select({
      balance: sql<string>`coalesce(sum(${journalLines.creditPaisa} - ${journalLines.debitPaisa}), 0)::text`,
    })
    .from(journalLines)
    .innerJoin(accounts, eq(accounts.id, journalLines.accountId))
    .where(and(eq(accounts.systemKey, systemKey)));
  return Number(row?.balance ?? 0);
}

describe("loyalty points liability (FIN-15, D-205)", () => {
  it("measures each finished day once and books the liability", async () => {
    const branch = await buildBranch(db);
    const owner = await actor({ roles: ["owner"] }, branch.id);
    const customerId = newId();
    await db.insert(customers).values(
      sealCustomer({
        id: customerId,
        code: `C${customerId.slice(-7).toUpperCase()}`,
        name: "Points customer",
        phone: null,
        homeBranchId: branch.id,
      }),
    );

    // The first run measures the day asked for and recognises the points outstanding then.
    const first = await request(app)
      .post("/api/v1/loyalty-liability/run")
      .set(owner.headers)
      .send({ through: FIRST_DAY });
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(first.body.data).toMatchObject({ measured: 1, measuredThrough: FIRST_DAY });
    const opening = first.body.data.runs[0] as {
      closingPoints: number;
      closingLiabilityPaisa: number;
    };

    // The next day: 1 000 points earned and 400 redeemed with sales; 400 taka paid in points.
    await db.transaction(async (tx) => {
      const ref = { customerId, branchId: branch.id, businessDate: SECOND_DAY, createdBy: null };
      await points.post(tx, {
        ...ref,
        type: "earn",
        points: 1_000,
        refType: "sale",
        refId: newId(),
      });
      await points.post(tx, {
        ...ref,
        type: "redeem",
        points: -400,
        refType: "sale",
        refId: newId(),
      });
      await posting.post(tx, systemContext("test"), {
        sourceType: "sale",
        sourceId: newId(),
        businessDate: SECOND_DAY,
        branchId: branch.id,
        memo: "Paid with points",
        lines: [
          { account: "loyalty_expense", debitPaisa: 40_000 },
          { account: "sales", creditPaisa: 40_000 },
        ],
      });
    });
    const second = await request(app)
      .post("/api/v1/loyalty-liability/run")
      .set(owner.headers)
      .send({ through: SECOND_DAY });
    expect(second.status, JSON.stringify(second.body)).toBe(200);
    const run = second.body.data.runs.at(-1);
    expect(run).toMatchObject({
      businessDate: SECOND_DAY,
      openingPoints: opening.closingPoints,
      openingLiabilityPaisa: opening.closingLiabilityPaisa,
      movements: { earnedWithSales: 1_000, redeemed: 400, granted: 0 },
    });
    const expected = measureLoyaltyDay({
      openingPoints: opening.closingPoints,
      openingLiabilityPaisa: opening.closingLiabilityPaisa,
      firstRun: false,
      movements: run.movements,
      faceValuePaisa: 40_000,
      settings: {
        redeemValuePaisa: 100,
        expectedRedemptionBp: 10_000,
        pointsPerUnit: 1,
        earnUnitPaisa: 10_000,
      },
    });
    expect(run.result).toMatchObject({ deferredPaisa: 99_010, reclassifiedPaisa: 40_000 });
    expect(run.closingLiabilityPaisa).toBe(expected.closingLiabilityPaisa);
    expect(run.closingPoints).toBe(opening.closingPoints + 600);
    // The liability account holds what the runs say.
    expect(await balanceOf("loyalty_liability")).toBe(run.closingLiabilityPaisa);

    // A day is measured once; a day not over yet cannot be.
    const again = await request(app)
      .post("/api/v1/loyalty-liability/run")
      .set(owner.headers)
      .send({ through: SECOND_DAY });
    expect(again.body.data.measured).toBe(0);
    // The business day in Dhaka (after 18:00 UTC it is already tomorrow there).
    const today = businessDateOf(new Date());
    const early = await request(app)
      .post("/api/v1/loyalty-liability/run")
      .set(owner.headers)
      .send({ through: today });
    expect(early.status).toBe(400);

    const viewed = await request(app)
      .get(`/api/v1/loyalty-liability?from=${SECOND_DAY}`)
      .set(owner.headers);
    expect(viewed.status).toBe(200);
    expect(viewed.body.data).toMatchObject({
      enabled: true,
      measuredThrough: SECOND_DAY,
      liabilityPaisa: run.closingLiabilityPaisa,
    });
    expect(viewed.body.data.runs).toHaveLength(1);
  });

  it("needs accounting permissions", async () => {
    const branch = await buildBranch(db);
    const cashier = await actor({ roles: ["cashier"], branchIds: [branch.id] }, branch.id);
    expect(
      (await request(app).post("/api/v1/loyalty-liability/run").set(cashier.headers).send({}))
        .status,
    ).toBe(403);
    expect((await request(app).get("/api/v1/loyalty-liability").set(cashier.headers)).status).toBe(
      403,
    );
  });
});

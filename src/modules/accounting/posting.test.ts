import { priceCart, type PosCatalogDto } from "@supershop/shared";
import { and, eq, isNull } from "drizzle-orm";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { createApp } from "../../app";
import { db } from "../../db/client";
import { accounts, business, journalEntries, journalLines } from "../../db/schema";
import { AppError } from "../../lib/errors";
import { newId } from "../../lib/ids";
import { systemContext } from "../../lib/request-context";
import { buildBranch, buildBusiness, buildProduct, buildTerminal } from "../../test/builders";
import { withRollback } from "../../test/db";
import { actor, openStock } from "../inventory/doc-test-helpers";
import * as posting from "./posting.service";

const app = createApp();

async function linesBySystemKey(sourceType: string, sourceId: string) {
  const [entry] = await db
    .select()
    .from(journalEntries)
    .where(
      and(
        eq(journalEntries.sourceType, sourceType),
        eq(journalEntries.sourceId, sourceId),
        isNull(journalEntries.reversalOfId),
      ),
    );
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
  const net = new Map<string, number>();
  for (const row of rows)
    net.set(row.key ?? "?", (net.get(row.key ?? "?") ?? 0) + row.debit - row.credit);
  return { entry, net: Object.fromEntries(net) };
}

describe("posting service (ACC-02, ACC-07)", () => {
  it("posts balanced entries once per document and refuses the closed period", () =>
    withRollback(async (tx) => {
      const branch = await buildBranch(tx);
      const context = systemContext(newId());
      const sourceId = newId();
      const lines = [
        { account: "cash_tills" as const, debitPaisa: 1000 },
        { account: "sales" as const, creditPaisa: 1000 },
      ];
      await posting.post(tx, context, {
        sourceType: "test",
        sourceId,
        businessDate: "2026-11-30",
        branchId: branch.id,
        lines,
      });
      await expect(
        posting.post(tx, context, {
          sourceType: "test",
          sourceId,
          businessDate: "2026-11-30",
          branchId: branch.id,
          lines,
        }),
      ).rejects.toBeInstanceOf(AppError);
      await expect(
        posting.post(tx, context, {
          sourceType: "test",
          sourceId: newId(),
          businessDate: "2026-11-30",
          branchId: branch.id,
          lines: [
            { account: "cash_tills", debitPaisa: 1000 },
            { account: "sales", creditPaisa: 999 },
          ],
        }),
      ).rejects.toThrow(/does not balance/);
      const reversal = await posting.reverse(tx, context, {
        sourceType: "test",
        sourceId,
        businessDate: "2026-11-30",
      });
      const swapped = await tx
        .select()
        .from(journalLines)
        .where(eq(journalLines.journalEntryId, reversal));
      expect(swapped.map((line) => [line.debitPaisa, line.creditPaisa]).sort()).toEqual([
        [0, 1000],
        [1000, 0],
      ]);
      if ((await tx.select().from(business).limit(1)).length === 0) await buildBusiness(tx);
      await tx.update(business).set({ periodLockDate: "2026-11-30" });
      await expect(
        posting.post(tx, context, {
          sourceType: "test",
          sourceId: newId(),
          businessDate: "2026-11-30",
          branchId: branch.id,
          lines,
        }),
      ).rejects.toMatchObject({ details: { rule: "PERIOD_LOCKED" } });
    }));

  it("journals a sale: payments, sales net of VAT, output VAT, rounding and cost of goods", async () => {
    const branch = await buildBranch(db);
    const terminal = await buildTerminal(db, { branchId: branch.id });
    const owner = await actor({ roles: ["owner"] }, branch.id);
    const cashier = await actor({ roles: ["cashier"], branchIds: [branch.id] }, branch.id);
    await request(app)
      .post("/api/v1/shifts")
      .set(cashier.headers)
      .send({ id: newId(), terminalId: terminal.id, openingFloatPaisa: 50_000 })
      .expect(201);
    const oil = await buildProduct(db, { vatRateBp: 1500, variant: { pricePaisa: 23_050 } });
    await openStock(app, owner.headers, [
      { variantId: oil.variant.id, qtyMilli: 10_000, unitCostPaisa: 18_000 },
    ]);
    const catalog: PosCatalogDto = (
      await request(app).get("/api/v1/pos/catalog").set(cashier.headers)
    ).body.data;
    const lines = [{ id: newId(), variantId: oil.variant.id, qtyMilli: 2000 }];
    const payments = [
      { method: "bkash", amountPaisa: 20_000, reference: "TRX1234567" },
      { method: "cash", amountPaisa: 30_000 },
    ];
    const priced = priceCart(
      {
        branchId: branch.id,
        channel: "pos",
        at: new Date().toISOString(),
        lines,
        payments: payments as never,
      },
      { items: catalog.items, promotions: catalog.promotions },
      catalog.rules,
    );
    const sold = await request(app)
      .post("/api/v1/sales")
      .set(cashier.headers)
      .send({ id: newId(), lines, payments, expectedTotalPaisa: priced.totals.totalPaisa });
    expect(sold.status).toBe(201);
    const { totals } = sold.body.data;
    const journal = await linesBySystemKey("sale", sold.body.data.id);
    expect(journal?.entry.branchId).toBe(branch.id);
    expect(journal?.net).toEqual({
      mfs_clearing: 20_000,
      cash_tills: 30_000 - totals.changePaisa,
      sales: -(totals.netPaisa - totals.vatPaisa),
      ...(totals.vatPaisa !== 0 ? { output_vat: -totals.vatPaisa } : {}),
      ...(totals.roundingPaisa !== 0 ? { cash_rounding: -totals.roundingPaisa } : {}),
      cogs: 36_000,
      inventory: -36_000,
    });
    expect(Object.values(journal?.net ?? {}).reduce((sum, value) => sum + value, 0)).toBe(0);
  });
});

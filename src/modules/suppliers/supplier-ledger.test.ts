import { addPaisa, businessDateOf, paisa, subtractPaisa, type Paisa } from "@supershop/shared";
import { asc, eq, sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { db, type Tx } from "../../db/client";
import { PG_ERROR } from "../../db/errors";
import { business, supplierBalances, supplierLedger } from "../../db/schema";
import { AppError } from "../../lib/errors";
import { newId } from "../../lib/ids";
import { systemContext } from "../../lib/request-context";
import { buildBranch, buildBusiness, buildSupplier } from "../../test/builders";
import { expectPgError, withRollback } from "../../test/db";
import * as supplierLedgerService from "./supplier-ledger.service";

const context = systemContext("supplier-ledger-test");
const today = businessDateOf(new Date());

function entriesOf(database: Tx | typeof db, supplierId: string) {
  return database
    .select()
    .from(supplierLedger)
    .where(eq(supplierLedger.supplierId, supplierId))
    .orderBy(asc(supplierLedger.createdAt), asc(supplierLedger.id));
}

async function cachedBalance(database: Tx | typeof db, supplierId: string) {
  const [row] = await database
    .select()
    .from(supplierBalances)
    .where(eq(supplierBalances.supplierId, supplierId));
  return row?.balancePaisa;
}

describe("supplier ledger service", () => {
  it("posts credits and debits with a running balance and keeps the cached balance equal", async () => {
    await withRollback(async (tx) => {
      const supplier = await buildSupplier(tx);
      const branch = await buildBranch(tx);
      const purchase = await supplierLedgerService.post(tx, context, {
        supplierId: supplier.id,
        branchId: branch.id,
        businessDate: today,
        type: "purchase",
        refType: "goods_receipt",
        refId: newId(),
        creditPaisa: paisa(1_250_050),
        note: "Bill 114",
      });
      expect(purchase).toMatchObject({
        creditPaisa: 1_250_050,
        debitPaisa: 0,
        balanceAfterPaisa: 1_250_050,
        branchId: branch.id,
        note: "Bill 114",
      });
      const payment = await supplierLedgerService.post(tx, context, {
        supplierId: supplier.id,
        branchId: branch.id,
        businessDate: today,
        type: "payment",
        refType: "supplier_payment",
        refId: newId(),
        debitPaisa: paisa(2_000_000),
      });
      // Paid more than owed: the supplier now owes us.
      expect(payment).toMatchObject({ debitPaisa: 2_000_000, balanceAfterPaisa: -749_950 });
      expect(await cachedBalance(tx, supplier.id)).toBe(-749_950);
      expect(payment.createdAt.getTime()).toBeGreaterThanOrEqual(purchase.createdAt.getTime());
    });
  });

  it("is idempotent per document: a retried post returns the first entry and writes nothing", async () => {
    await withRollback(async (tx) => {
      const supplier = await buildSupplier(tx);
      const entry = {
        supplierId: supplier.id,
        branchId: null,
        businessDate: today,
        type: "purchase",
        refType: "goods_receipt",
        refId: newId(),
        creditPaisa: paisa(50_000),
      } as const;
      const first = await supplierLedgerService.post(tx, context, entry);
      const again = await supplierLedgerService.post(tx, context, entry);
      expect(again.id).toBe(first.id);
      expect(await entriesOf(tx, supplier.id)).toHaveLength(1);
      expect(await cachedBalance(tx, supplier.id)).toBe(50_000);

      // The same document under another entry type is a different entry.
      await supplierLedgerService.post(tx, context, {
        ...entry,
        type: "adjustment",
        creditPaisa: paisa(100),
      });
      expect(await cachedBalance(tx, supplier.id)).toBe(50_100);

      // A retry that does not match what was posted is a bug in the caller, never a second entry.
      await expect(
        supplierLedgerService.post(tx, context, { ...entry, creditPaisa: paisa(60_000) }),
      ).rejects.toThrow(/already posted/);
    });
  });

  it("refuses entries without exactly one valid side", async () => {
    await withRollback(async (tx) => {
      const supplier = await buildSupplier(tx);
      const base = {
        supplierId: supplier.id,
        branchId: null,
        businessDate: today,
        type: "adjustment",
        refType: "supplier",
        refId: newId(),
      } as const;
      await expect(
        supplierLedgerService.post(tx, context, { ...base, creditPaisa: paisa(-1) }),
      ).rejects.toThrow(/whole number of paisa/);
      await expect(
        supplierLedgerService.post(tx, context, {
          ...base,
          creditPaisa: 10.5 as Paisa,
        }),
      ).rejects.toThrow(/whole number of paisa/);
      expect(await entriesOf(tx, supplier.id)).toHaveLength(0);
    });
  });

  it("refuses a business date on or before the period lock (docs/07 §13)", async () => {
    await withRollback(async (tx) => {
      const shop = await buildBusiness(tx);
      await tx
        .update(business)
        .set({ periodLockDate: "2026-06-30" })
        .where(eq(business.id, shop.id));
      const supplier = await buildSupplier(tx);
      const post = (businessDate: string) =>
        supplierLedgerService.post(tx, context, {
          supplierId: supplier.id,
          branchId: null,
          businessDate,
          type: "purchase",
          refType: "goods_receipt",
          refId: newId(),
          creditPaisa: paisa(1_000),
        });
      for (const locked of ["2026-06-30", "2026-01-15"]) {
        const error: unknown = await post(locked).catch((caught: unknown) => caught);
        expect(error).toBeInstanceOf(AppError);
        expect((error as AppError).code).toBe("BUSINESS_RULE");
        expect((error as AppError).details).toMatchObject({
          rule: "PERIOD_LOCKED",
          periodLockDate: "2026-06-30",
        });
      }
      expect(await entriesOf(tx, supplier.id)).toHaveLength(0);
      expect((await post("2026-07-01")).balanceAfterPaisa).toBe(1_000);
    });
  });

  it("is append-only: the database refuses UPDATE and DELETE on ledger rows", async () => {
    await withRollback(async (tx) => {
      const supplier = await buildSupplier(tx);
      const entry = await supplierLedgerService.post(tx, context, {
        supplierId: supplier.id,
        branchId: null,
        businessDate: today,
        type: "purchase",
        refType: "goods_receipt",
        refId: newId(),
        creditPaisa: paisa(5_000),
      });
      await expectPgError(tx, PG_ERROR.APPEND_ONLY, (savepoint) =>
        savepoint
          .update(supplierLedger)
          .set({ creditPaisa: 1 })
          .where(eq(supplierLedger.id, entry.id)),
      );
      await expectPgError(tx, PG_ERROR.APPEND_ONLY, (savepoint) =>
        savepoint.delete(supplierLedger).where(eq(supplierLedger.id, entry.id)),
      );
    });
  });

  it("keeps the running balance exact under 20 concurrent posts to one supplier", async () => {
    const supplier = await buildSupplier(db);
    const branch = await buildBranch(db);
    const posts = Array.from({ length: 20 }, (_, index) => {
      const amount = paisa(1_000 + index * 37);
      return db.transaction((tx) =>
        supplierLedgerService.post(tx, context, {
          supplierId: supplier.id,
          branchId: branch.id,
          businessDate: today,
          type: index % 3 === 0 ? "payment" : "purchase",
          refType: index % 3 === 0 ? "supplier_payment" : "goods_receipt",
          refId: newId(),
          ...(index % 3 === 0 ? { debitPaisa: amount } : { creditPaisa: amount }),
        }),
      );
    });
    await Promise.all(posts);

    const entries = await entriesOf(db, supplier.id);
    expect(entries).toHaveLength(20);
    // In created order every entry continues exactly from the one before it.
    let running = paisa(0);
    let previousCreatedAt = 0;
    for (const entry of entries) {
      running = subtractPaisa(addPaisa(running, paisa(entry.creditPaisa)), paisa(entry.debitPaisa));
      expect(entry.balanceAfterPaisa).toBe(running);
      expect(entry.createdAt.getTime()).toBeGreaterThanOrEqual(previousCreatedAt);
      previousCreatedAt = entry.createdAt.getTime();
    }
    // created_at is strictly increasing per supplier, to the microsecond.
    const [order] = await db
      .select({
        distinct: sql<number>`count(distinct ${supplierLedger.createdAt})::int`.mapWith(Number),
        sum: sql<number>`sum(${supplierLedger.creditPaisa} - ${supplierLedger.debitPaisa})::bigint`.mapWith(
          Number,
        ),
      })
      .from(supplierLedger)
      .where(eq(supplierLedger.supplierId, supplier.id));
    expect(order?.distinct).toBe(20);
    // Invariant 2 of docs/03-database.md §3: cached balance = last balance_after = sum of the ledger.
    expect(await cachedBalance(db, supplier.id)).toBe(running);
    expect(order?.sum).toBe(running);
    expect(entries.at(-1)?.balanceAfterPaisa).toBe(running);
  });

  it("creates the balance row once when the first posts of a supplier race", async () => {
    const supplier = await buildSupplier(db);
    await Promise.all(
      Array.from({ length: 6 }, () =>
        db.transaction((tx) =>
          supplierLedgerService.post(tx, context, {
            supplierId: supplier.id,
            branchId: null,
            businessDate: today,
            type: "purchase",
            refType: "goods_receipt",
            refId: newId(),
            creditPaisa: paisa(100),
          }),
        ),
      ),
    );
    expect(await cachedBalance(db, supplier.id)).toBe(600);
  });

  it("posts a retried document once even when the retries run at the same time", async () => {
    const supplier = await buildSupplier(db);
    const refId = newId();
    const rows = await Promise.all(
      Array.from({ length: 5 }, () =>
        db.transaction((tx) =>
          supplierLedgerService.post(tx, context, {
            supplierId: supplier.id,
            branchId: null,
            businessDate: today,
            type: "purchase",
            refType: "goods_receipt",
            refId,
            creditPaisa: paisa(7_500),
          }),
        ),
      ),
    );
    expect(new Set(rows.map((row) => row.id)).size).toBe(1);
    expect(await entriesOf(db, supplier.id)).toHaveLength(1);
    expect(await cachedBalance(db, supplier.id)).toBe(7_500);
  });
});

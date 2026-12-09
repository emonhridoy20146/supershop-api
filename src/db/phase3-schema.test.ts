import { businessDateOf, type PromotionConfig } from "@supershop/shared";
import { eq, sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { newId } from "../lib/ids";
import { buildBranch, buildProduct, buildTerminal, buildUser } from "../test/builders";
import { expectPgError, withRollback } from "../test/db";
import type { Tx } from "./client";
import { PG_ERROR } from "./errors";
import {
  cashMovements,
  creditAccounts,
  creditInvoices,
  customerLedger,
  customerPoints,
  customers,
  overrides,
  pointsLedger,
  priceTiers,
  promotions,
  promotionTargets,
  saleInvoices,
  saleItems,
  salePayments,
  sales,
  shifts,
} from "./schema";
import { sealCustomer, type CustomerInsert } from "../modules/customers/sealed";

async function scene(tx: Tx) {
  const branch = await buildBranch(tx);
  const terminal = await buildTerminal(tx, { branchId: branch.id });
  const { user: cashier } = await buildUser(tx, { roles: ["cashier"], branchIds: [branch.id] });
  const { variant } = await buildProduct(tx);
  return { branch, terminal, cashier, variant };
}

type Scene = Awaited<ReturnType<typeof scene>>;

let invoiceSeq = 0;

/** A ৳180.00 cash sale of two units at ৳90.00 (VAT 15 % inclusive), with its invoice anchor. */
async function insertSale(
  tx: Tx,
  { branch, terminal, cashier, variant }: Scene,
  soldAt = new Date(),
) {
  const id = newId();
  invoiceSeq += 1;
  const invoiceNo = `${terminal.code}-T${Date.now().toString(36)}${invoiceSeq}`;
  const businessDate = businessDateOf(soldAt);
  await tx.insert(sales).values({
    id,
    soldAt,
    branchId: branch.id,
    terminalId: terminal.id,
    cashierId: cashier.id,
    invoiceNo,
    businessDate,
    subtotalPaisa: 18_000,
    lineDiscountPaisa: 0,
    billDiscountPaisa: 0,
    discountPaisa: 0,
    netPaisa: 18_000,
    vatPaisa: 2348,
    roundingPaisa: 0,
    totalPaisa: 18_000,
    paidPaisa: 20_000,
    changePaisa: 2000,
    vatRegistered: true,
    pricingHash: "a".repeat(64),
    pricingEngineVersion: "1",
  });
  await tx.insert(saleInvoices).values({
    invoiceNo,
    saleId: id,
    soldAt,
    branchId: branch.id,
    terminalId: terminal.id,
  });
  const itemId = newId();
  await tx.insert(saleItems).values({
    id: itemId,
    soldAt,
    saleId: id,
    lineNo: 1,
    lineRef: newId(),
    variantId: variant.id,
    skuSnapshot: variant.sku,
    nameSnapshot: variant.name,
    qtyMilli: 2000,
    listUnitPricePaisa: 9000,
    unitPricePaisa: 9000,
    priceSource: "base",
    grossPaisa: 18_000,
    discountPaisa: 0,
    lineTotalPaisa: 18_000,
    billDiscountPaisa: 0,
    netPaisa: 18_000,
    vatRateBp: 1500,
    vatPaisa: 2348,
    pointsEligiblePaisa: 18_000,
    unitCostPaisa: 7000,
  });
  await tx.insert(salePayments).values({
    id: newId(),
    soldAt,
    saleId: id,
    lineNo: 1,
    method: "cash",
    amountPaisa: 20_000,
  });
  return { id, soldAt, invoiceNo, itemId };
}

async function partitionOf(tx: Tx, table: string, id: string): Promise<string | undefined> {
  const result = await tx.execute<{ name: string }>(
    sql`select tableoid::regclass::text as name from ${sql.identifier(table)} where id = ${id}`,
  );
  return result.rows[0]?.name;
}

function monthSuffix(at: Date): string {
  return businessDateOf(at).slice(0, 7).replace("-", "");
}

async function insertCustomer(tx: Tx, overrides: Partial<CustomerInsert> = {}) {
  const id = newId();
  const [row] = await tx
    .insert(customers)
    .values(
      sealCustomer({
        id,
        code: `C${id.slice(-8).toUpperCase()}`,
        name: "Rahima Begum",
        ...overrides,
      }),
    )
    .returning();
  if (!row) throw new Error("insert failed");
  return row;
}

describe("sales tables", () => {
  it("store a sale and its lines in the month's partitions, with unique invoice numbers", () =>
    withRollback(async (tx) => {
      const world = await scene(tx);
      const sale = await insertSale(tx, world);
      const month = monthSuffix(sale.soldAt);
      expect(await partitionOf(tx, "sales", sale.id)).toBe(`sales_p${month}`);
      expect(await partitionOf(tx, "sale_items", sale.itemId)).toBe(`sale_items_p${month}`);

      // The invoice number and the sale id are unique across every month (the anchor table).
      await expectPgError(tx, PG_ERROR.UNIQUE_VIOLATION, (sp) =>
        sp.insert(saleInvoices).values({
          invoiceNo: sale.invoiceNo,
          saleId: newId(),
          soldAt: sale.soldAt,
          branchId: world.branch.id,
          terminalId: world.terminal.id,
        }),
      );
      // A line needs its sale in the same partition key.
      await expectPgError(tx, PG_ERROR.FOREIGN_KEY_VIOLATION, (sp) =>
        sp.insert(salePayments).values({
          id: newId(),
          soldAt: new Date(sale.soldAt.getTime() + 1),
          saleId: sale.id,
          lineNo: 2,
          method: "bkash",
          amountPaisa: 100,
        }),
      );
    }));

  it("refuse totals that do not add up", () =>
    withRollback(async (tx) => {
      const world = await scene(tx);
      const sale = await insertSale(tx, world);
      await expectPgError(tx, PG_ERROR.CHECK_VIOLATION, (sp) =>
        sp.insert(saleItems).values({
          id: newId(),
          soldAt: sale.soldAt,
          saleId: sale.id,
          lineNo: 2,
          lineRef: newId(),
          variantId: world.variant.id,
          skuSnapshot: "X",
          nameSnapshot: "X",
          qtyMilli: 1000,
          listUnitPricePaisa: 9000,
          unitPricePaisa: 9000,
          priceSource: "base",
          grossPaisa: 9000,
          discountPaisa: 500,
          // gross − discount is 8500
          lineTotalPaisa: 9000,
          billDiscountPaisa: 0,
          netPaisa: 9000,
          vatRateBp: 1500,
          vatPaisa: 1174,
          pointsEligiblePaisa: 9000,
          unitCostPaisa: 7000,
        }),
      );
    }));

  it("are immutable after insert except the void, review and fiscal fields", () =>
    withRollback(async (tx) => {
      const world = await scene(tx);
      const sale = await insertSale(tx, world);
      await expectPgError(tx, PG_ERROR.IMMUTABLE_UPDATE, (sp) =>
        sp.update(sales).set({ customerId: null, notes: "changed" }).where(eq(sales.id, sale.id)),
      );
      await expectPgError(tx, PG_ERROR.IMMUTABLE_UPDATE, (sp) =>
        sp.update(saleItems).set({ unitCostPaisa: 1 }).where(eq(saleItems.id, sale.itemId)),
      );
      await expectPgError(tx, PG_ERROR.POSTED_DELETE, (sp) =>
        sp.delete(saleItems).where(eq(saleItems.id, sale.itemId)),
      );
      await expectPgError(tx, PG_ERROR.POSTED_DELETE, (sp) =>
        sp.delete(sales).where(eq(sales.id, sale.id)),
      );

      // Returns move returned_milli, never past the quantity sold.
      await tx.update(saleItems).set({ returnedMilli: 1000 }).where(eq(saleItems.id, sale.itemId));
      await expectPgError(tx, PG_ERROR.CHECK_VIOLATION, (sp) =>
        sp.update(saleItems).set({ returnedMilli: 2001 }).where(eq(saleItems.id, sale.itemId)),
      );

      // A void needs its reason and approver, and is final.
      await expectPgError(tx, PG_ERROR.CHECK_VIOLATION, (sp) =>
        sp.update(sales).set({ status: "voided" }).where(eq(sales.id, sale.id)),
      );
      await tx
        .update(sales)
        .set({
          status: "voided",
          voidedAt: new Date(),
          voidedBy: world.cashier.id,
          voidReason: "Wrong customer",
        })
        .where(eq(sales.id, sale.id));
      await expectPgError(tx, PG_ERROR.IMMUTABLE_UPDATE, (sp) =>
        sp
          .update(sales)
          .set({ status: "completed", voidedAt: null, voidedBy: null, voidReason: null })
          .where(eq(sales.id, sale.id)),
      );
      await tx.update(sales).set({ needsReview: true }).where(eq(sales.id, sale.id));
    }));
});

describe("shifts and cash", () => {
  it("allow one open shift per terminal and freeze a closed shift", () =>
    withRollback(async (tx) => {
      const { branch, terminal, cashier } = await scene(tx);
      const now = new Date();
      const shift = {
        branchId: branch.id,
        terminalId: terminal.id,
        cashierId: cashier.id,
        businessDate: businessDateOf(now),
        openedAt: now,
        openingFloatPaisa: 500_000,
      };
      const id = newId();
      await tx.insert(shifts).values({ id, number: `SH-${id.slice(-8)}`, ...shift });
      await expectPgError(tx, PG_ERROR.UNIQUE_VIOLATION, (sp) =>
        sp.insert(shifts).values({ id: newId(), number: `SH-${newId().slice(-8)}`, ...shift }),
      );
      // Closing needs the count, the expected cash and the variance together.
      await expectPgError(tx, PG_ERROR.CHECK_VIOLATION, (sp) =>
        sp.update(shifts).set({ status: "closed", closedAt: now }).where(eq(shifts.id, id)),
      );
      await tx
        .update(shifts)
        .set({
          status: "closed",
          closedAt: now,
          closedBy: cashier.id,
          expectedCashPaisa: 500_000,
          countedCashPaisa: 499_000,
          variancePaisa: -1000,
        })
        .where(eq(shifts.id, id));
      await expectPgError(tx, PG_ERROR.IMMUTABLE_UPDATE, (sp) =>
        sp.update(shifts).set({ countedCashPaisa: 500_000 }).where(eq(shifts.id, id)),
      );
      await expectPgError(tx, PG_ERROR.POSTED_DELETE, (sp) =>
        sp.delete(shifts).where(eq(shifts.id, id)),
      );
      // The terminal can open its next shift.
      await tx.insert(shifts).values({ id: newId(), number: `SH-${newId().slice(-8)}`, ...shift });
    }));

  it("keeps cash movements append-only in monthly partitions", () =>
    withRollback(async (tx) => {
      const { branch, terminal, cashier } = await scene(tx);
      const now = new Date();
      const shiftId = newId();
      await tx.insert(shifts).values({
        id: shiftId,
        number: `SH-${shiftId.slice(-8)}`,
        branchId: branch.id,
        terminalId: terminal.id,
        cashierId: cashier.id,
        businessDate: businessDateOf(now),
        openedAt: now,
        openingFloatPaisa: 100_000,
      });
      const id = newId();
      await tx.insert(cashMovements).values({
        id,
        createdAt: now,
        shiftId,
        branchId: branch.id,
        terminalId: terminal.id,
        type: "float",
        amountPaisa: 100_000,
        businessDate: businessDateOf(now),
      });
      expect(await partitionOf(tx, "cash_movements", id)).toBe(
        `cash_movements_p${monthSuffix(now)}`,
      );
      await expectPgError(tx, PG_ERROR.APPEND_ONLY, (sp) =>
        sp.update(cashMovements).set({ amountPaisa: 1 }).where(eq(cashMovements.id, id)),
      );
      await expectPgError(tx, PG_ERROR.APPEND_ONLY, (sp) =>
        sp.delete(cashMovements).where(eq(cashMovements.id, id)),
      );
      await expectPgError(tx, PG_ERROR.APPEND_ONLY, (sp) =>
        sp.execute(sql`truncate cash_movements`),
      );
      await expectPgError(tx, PG_ERROR.APPEND_ONLY, (sp) =>
        sp.execute(sql.raw(`truncate cash_movements_p${monthSuffix(now)}`)),
      );
    }));
});

describe("customers, points and credit", () => {
  it("keeps one customer per phone number (by its blind index) and only valid plain numbers", () =>
    withRollback(async (tx) => {
      await insertCustomer(tx, { phone: "01711000001" });
      await expectPgError(tx, PG_ERROR.UNIQUE_VIOLATION, (sp) =>
        sp.insert(customers).values(
          sealCustomer({
            id: newId(),
            code: "C-DUP",
            name: "Someone else",
            phone: "01711000001",
          }),
        ),
      );
      await expectPgError(tx, PG_ERROR.CHECK_VIOLATION, (sp) =>
        // Plain numbers from before CUS-12 are still checked; sealed ones are checked by the API.
        sp
          .insert(customers)
          .values({ id: newId(), code: "C-BAD", name: "X", legacyPhone: "0171100" }),
      );
      // Customers are deactivated, never deleted (they are synced to the desktop POS).
      const customer = await insertCustomer(tx);
      await expectPgError(tx, PG_ERROR.POSTED_DELETE, (sp) =>
        sp.delete(customers).where(eq(customers.id, customer.id)),
      );
    }));

  it("keeps the points and customer ledgers append-only and the balances non-negative", () =>
    withRollback(async (tx) => {
      const customer = await insertCustomer(tx);
      const today = businessDateOf(new Date());
      const pointsId = newId();
      await tx.insert(pointsLedger).values({
        id: pointsId,
        customerId: customer.id,
        type: "earn",
        points: 18,
        balanceAfter: 18,
        businessDate: today,
        expiresOn: "2027-11-30",
      });
      await tx.insert(customerPoints).values({ customerId: customer.id, balance: 18 });
      await expectPgError(tx, PG_ERROR.APPEND_ONLY, (sp) =>
        sp.update(pointsLedger).set({ points: 99 }).where(eq(pointsLedger.id, pointsId)),
      );
      await expectPgError(tx, PG_ERROR.CHECK_VIOLATION, (sp) =>
        sp
          .update(customerPoints)
          .set({ balance: -1 })
          .where(eq(customerPoints.customerId, customer.id)),
      );

      await tx.insert(creditAccounts).values({
        customerId: customer.id,
        limitPaisa: 500_000,
        termsDays: 30,
      });
      const ledgerId = newId();
      await tx.insert(customerLedger).values({
        id: ledgerId,
        customerId: customer.id,
        businessDate: today,
        type: "opening",
        debitPaisa: 10_000,
        balanceAfterPaisa: 10_000,
      });
      await expectPgError(tx, PG_ERROR.APPEND_ONLY, (sp) =>
        sp.delete(customerLedger).where(eq(customerLedger.id, ledgerId)),
      );
      // One side only.
      await expectPgError(tx, PG_ERROR.CHECK_VIOLATION, (sp) =>
        sp.insert(customerLedger).values({
          id: newId(),
          customerId: customer.id,
          businessDate: today,
          type: "adjustment",
          debitPaisa: 100,
          creditPaisa: 100,
          balanceAfterPaisa: 10_000,
        }),
      );
    }));

  it("lets an open credit invoice change only by payments, credits and status", () =>
    withRollback(async (tx) => {
      const world = await scene(tx);
      const customer = await insertCustomer(tx);
      const sale = await insertSale(tx, world);
      await tx.insert(creditInvoices).values({
        id: sale.id,
        source: "sale",
        saleId: sale.id,
        saleSoldAt: sale.soldAt,
        customerId: customer.id,
        branchId: world.branch.id,
        invoiceNo: sale.invoiceNo,
        businessDate: businessDateOf(sale.soldAt),
        amountPaisa: 18_000,
        dueDate: "2026-12-31",
      });
      await tx
        .update(creditInvoices)
        .set({ paidPaisa: 8000, creditedPaisa: 10_000, status: "paid" })
        .where(eq(creditInvoices.saleId, sale.id));
      await expectPgError(tx, PG_ERROR.CHECK_VIOLATION, (sp) =>
        sp
          .update(creditInvoices)
          .set({ paidPaisa: 8001 })
          .where(eq(creditInvoices.saleId, sale.id)),
      );
      await expectPgError(tx, PG_ERROR.IMMUTABLE_UPDATE, (sp) =>
        sp
          .update(creditInvoices)
          .set({ amountPaisa: 30_000 })
          .where(eq(creditInvoices.saleId, sale.id)),
      );
      // A sale item needs a real sale; an opening balance needs none, but no sale either.
      await expectPgError(tx, PG_ERROR.FOREIGN_KEY_VIOLATION, (sp) =>
        sp.insert(creditInvoices).values({
          id: newId(),
          source: "sale",
          saleId: newId(),
          saleSoldAt: sale.soldAt,
          customerId: customer.id,
          branchId: world.branch.id,
          invoiceNo: "NONE",
          businessDate: businessDateOf(sale.soldAt),
          amountPaisa: 100,
          dueDate: "2026-12-31",
        }),
      );
      const opening = {
        id: newId(),
        source: "opening" as const,
        customerId: customer.id,
        branchId: world.branch.id,
        invoiceNo: "Khata p. 14",
        businessDate: "2026-01-15",
        amountPaisa: 50_000,
        dueDate: "2026-02-14",
      };
      await expectPgError(tx, PG_ERROR.CHECK_VIOLATION, (sp) =>
        sp.insert(creditInvoices).values({ ...opening, saleId: sale.id, saleSoldAt: sale.soldAt }),
      );
      await tx.insert(creditInvoices).values(opening);
    }));
});

describe("promotions and overrides", () => {
  const config: PromotionConfig = { type: "percent", percentBp: 1000 };

  it("keeps a promotion's config type equal to its type and versions it with its targets", () =>
    withRollback(async (tx) => {
      const { variant } = await scene(tx);
      const id = newId();
      await expectPgError(tx, PG_ERROR.CHECK_VIOLATION, (sp) =>
        sp.insert(promotions).values({
          id: newId(),
          name: "Wrong",
          type: "amount",
          config,
          startsAt: new Date(),
        }),
      );
      const [created] = await tx
        .insert(promotions)
        .values({ id, name: "10 % off", type: "percent", config, startsAt: new Date() })
        .returning();
      const before = created?.syncVersion ?? 0;
      expect(before).toBeGreaterThan(0);
      await tx.insert(promotionTargets).values({
        id: newId(),
        promotionId: id,
        targetType: "variant",
        targetId: variant.id,
      });
      const [after] = await tx.select().from(promotions).where(eq(promotions.id, id));
      expect(after?.syncVersion).toBeGreaterThan(before);
      await expectPgError(tx, PG_ERROR.POSTED_DELETE, (sp) =>
        sp.delete(promotions).where(eq(promotions.id, id)),
      );

      const tierId = newId();
      await tx.insert(priceTiers).values({
        id: tierId,
        variantId: variant.id,
        minQtyMilli: 6000,
        pricePaisa: 8500,
      });
      await expectPgError(tx, PG_ERROR.POSTED_DELETE, (sp) =>
        sp.delete(priceTiers).where(eq(priceTiers.id, tierId)),
      );
      await tx.update(priceTiers).set({ isActive: false }).where(eq(priceTiers.id, tierId));
    }));

  it("records an approval once and never lets it be rewritten or removed", () =>
    withRollback(async (tx) => {
      const { branch, terminal, cashier } = await scene(tx);
      const { user: manager } = await buildUser(tx, { roles: ["manager"], branchIds: [branch.id] });
      const id = newId();
      await tx.insert(overrides).values({
        id,
        branchId: branch.id,
        terminalId: terminal.id,
        type: "discount",
        requestedBy: cashier.id,
        approvedBy: manager.id,
        reason: "Damaged box",
        details: { billDiscountBp: 1500 },
        expiresAt: new Date(Date.now() + 5 * 60_000),
      });
      // Used: the reference and the time go together.
      await expectPgError(tx, PG_ERROR.CHECK_VIOLATION, (sp) =>
        sp.update(overrides).set({ usedAt: new Date() }).where(eq(overrides.id, id)),
      );
      await tx
        .update(overrides)
        .set({ usedAt: new Date(), refType: "sale", refId: newId() })
        .where(eq(overrides.id, id));
      await expectPgError(tx, PG_ERROR.IMMUTABLE_UPDATE, (sp) =>
        sp.update(overrides).set({ approvedBy: cashier.id }).where(eq(overrides.id, id)),
      );
      await expectPgError(tx, PG_ERROR.POSTED_DELETE, (sp) =>
        sp.delete(overrides).where(eq(overrides.id, id)),
      );
    }));
});

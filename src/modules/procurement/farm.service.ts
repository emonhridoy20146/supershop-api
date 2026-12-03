/**
 * Farmer procurement (PUR-13, D-148). Farmers are suppliers onboarded with a phone, an NID and a
 * mobile wallet — no BIN, TIN or trade licence. Each collection centre (a branch) sets a daily
 * benchmark price per product; a collection grades each line, pays benchmark × the grade's factor
 * (`purchasing.farmGradeFactorsBp`) and is posted as a goods receipt at the centre. A payout pays
 * the centre's unpaid collections to each farmer's wallet as ordinary supplier payments by MFS.
 *
 * A collection or payout row is written first with its documents' ids; the receipt (or payments)
 * follow, each idempotent on its id, so repeating the request finishes an interrupted one.
 */
import {
  BUSINESS_RULES,
  CONFLICT_REASONS,
  addPaisa,
  businessDateOf,
  createGoodsReceiptBodySchema,
  createSupplierPaymentBodySchema,
  farmLineTotal,
  farmUnitPrice,
  milliQty,
  paisa,
  type FarmBenchmarkDto,
  type FarmCollectionDto,
  type FarmPayoutDto,
  type FarmerDto,
  type MfsProvider,
  type createFarmCollectionBodySchema,
  type createFarmPayoutBodySchema,
  type createFarmerBodySchema,
  type farmCollectionListQuerySchema,
  type farmPayoutListQuerySchema,
  type farmerListQuerySchema,
  type setBenchmarksBodySchema,
} from "@supershop/shared";
import type { z } from "zod";
import { db, type DbOrTx } from "../../db/client";
import { AppError, conflictError, notFound, ruleError } from "../../lib/errors";
import { newId } from "../../lib/ids";
import type { AuthedContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import { assertBranchInScope, branchRefs, isBranchVisible } from "../inventory/scope";
import { getSetting } from "../org/settings.service";
import { usableAccount } from "../payments/cash-out";
import * as payments from "../payments/supplier-payments.service";
import { findPayment } from "../payments/supplier-payments.repository";
import { userRefs } from "../purchasing/common";
import { findReceipt } from "../purchasing/goods-receipts.repository";
import * as receipts from "../purchasing/goods-receipts.service";
import * as repository from "./farm.repository";
import type { FarmCollectionRow, FarmPayoutRow } from "./farm.repository";

function invalid(path: string, message: string): AppError {
  return new AppError("VALIDATION_FAILED", "Check the highlighted fields", [{ path, message }]);
}

/** The acting context in a given branch (receipts and payments work in the acting branch). */
function inBranch(context: AuthedContext, branchId: string): AuthedContext {
  return { ...context, branchId };
}

// Farmers ---------------------------------------------------------------------------------------

async function farmerDtos(
  context: AuthedContext,
  rows: readonly NonNullable<Awaited<ReturnType<typeof repository.findFarmer>>>[],
): Promise<FarmerDto[]> {
  const ids = rows.map((row) => row.id);
  const [wallets, unpaid] = await Promise.all([
    repository.walletsOf(db, ids),
    repository.unpaidByFarmer(db, ids),
  ]);
  const full = context.actor.permissions.has("farm.manage");
  return rows.map((row) => {
    const wallet = wallets.get(row.id);
    return {
      id: row.id,
      code: row.code,
      name: row.name,
      phone: row.phone,
      nidNo: row.nidNo && !full ? `••••${row.nidNo.slice(-4)}` : row.nidNo,
      address: row.address,
      wallet: wallet ? { provider: wallet.provider as MfsProvider, number: wallet.number } : null,
      isActive: row.isActive,
      unpaidPaisa: unpaid.get(row.id) ?? 0,
      createdAt: row.createdAt.toISOString(),
    };
  });
}

export async function getFarmer(context: AuthedContext, id: string): Promise<FarmerDto> {
  const row = await repository.findFarmer(db, id);
  if (!row) throw notFound("Farmer");
  const [dto] = await farmerDtos(context, [row]);
  if (!dto) throw notFound("Farmer");
  return dto;
}

export async function listFarmers(
  context: AuthedContext,
  query: z.output<typeof farmerListQuerySchema>,
): Promise<{ rows: FarmerDto[]; total: number }> {
  const { page, pageSize, sort, q } = query;
  const result = await repository.listFarmers(db, { q }, { page, pageSize, sort });
  return { rows: await farmerDtos(context, result.rows), total: result.total };
}

/** Onboards a farmer (idempotent on `id`); one farmer per mobile number. */
export async function createFarmer(
  context: AuthedContext,
  body: z.output<typeof createFarmerBodySchema>,
): Promise<{ farmer: FarmerDto; created: boolean }> {
  const existing = await repository.findFarmer(db, body.id);
  if (existing) {
    if (existing.phone !== body.phone) {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "A different farmer already has this id");
    }
    return { farmer: await getFarmer(context, existing.id), created: false };
  }
  const code = `F-${body.phone.slice(-9)}`;
  if (await repository.codeTaken(db, code)) {
    throw invalid("phone", "A farmer with this mobile number is already registered");
  }
  await db.transaction(async (tx) => {
    await repository.insertFarmer(
      tx,
      {
        id: body.id,
        code,
        name: body.name,
        phone: body.phone,
        address: body.address,
        nidNo: body.nidNo,
        notes: body.note,
        isFarmer: true,
        createdBy: context.actor.id,
        updatedBy: context.actor.id,
      },
      {
        id: newId(),
        supplierId: body.id,
        type: "mfs",
        provider: body.mfsProvider,
        accountName: body.name,
        accountNo: body.mfsNumber ?? body.phone,
        isDefault: true,
        createdBy: context.actor.id,
        updatedBy: context.actor.id,
      },
    );
    await audit.record(tx, context, {
      action: "farmer.created",
      entityType: "supplier",
      entityId: body.id,
      after: {
        code,
        name: body.name,
        address: body.address,
        nidNo: body.nidNo ? `••••${body.nidNo.slice(-4)}` : null,
        wallet: body.mfsProvider,
      },
    });
  });
  return { farmer: await getFarmer(context, body.id), created: true };
}

// Benchmarks ------------------------------------------------------------------------------------

async function gradeFactors(database: DbOrTx, branchId: string) {
  return getSetting("purchasing.farmGradeFactorsBp", branchId, database);
}

export async function benchmarks(
  context: AuthedContext,
  query: { branchId: string; date?: string | undefined },
): Promise<FarmBenchmarkDto[]> {
  assertBranchInScope(context, query.branchId);
  const date = query.date ?? businessDateOf(new Date());
  const [rows, factors] = await Promise.all([
    repository.benchmarksOn(db, query.branchId, date),
    gradeFactors(db, query.branchId),
  ]);
  const users = await userRefs(
    db,
    rows.map((row) => row.price.createdBy),
  );
  return rows.map(({ price, variant }) => ({
    variant,
    priceDate: price.priceDate,
    pricePaisa: price.pricePaisa,
    gradePrices: {
      A: farmUnitPrice(paisa(price.pricePaisa), factors.A),
      B: farmUnitPrice(paisa(price.pricePaisa), factors.B),
      C: farmUnitPrice(paisa(price.pricePaisa), factors.C),
    },
    setBy: users(price.createdBy),
  }));
}

/** Sets the day's benchmark prices at a centre; never for a day already past. */
export async function setBenchmarks(
  context: AuthedContext,
  body: z.output<typeof setBenchmarksBodySchema>,
): Promise<FarmBenchmarkDto[]> {
  assertBranchInScope(context, body.branchId);
  const today = businessDateOf(new Date());
  const priceDate = body.priceDate ?? today;
  if (priceDate < today) throw invalid("priceDate", "A past day's prices stay as they were");
  await db.transaction(async (tx) => {
    for (const row of body.prices) {
      await repository.upsertBenchmark(tx, {
        id: newId(),
        branchId: body.branchId,
        variantId: row.variantId,
        priceDate,
        pricePaisa: row.pricePaisa,
        createdBy: context.actor.id,
      });
    }
    await audit.record(tx, context, {
      action: "farm_benchmark.set",
      entityType: "farm_benchmark",
      entityId: null,
      branchId: body.branchId,
      after: { priceDate, prices: body.prices },
    });
  });
  return benchmarks(context, { branchId: body.branchId, date: priceDate });
}

// Collections -----------------------------------------------------------------------------------

async function collectionDtos(
  database: DbOrTx,
  rows: readonly FarmCollectionRow[],
): Promise<FarmCollectionDto[]> {
  const [lines, branches, users] = await Promise.all([
    repository.linesOf(
      database,
      rows.map((row) => row.id),
    ),
    branchRefs(
      database,
      rows.map((row) => row.branchId),
    ),
    userRefs(
      database,
      rows.map((row) => row.createdBy),
    ),
  ]);
  const out: FarmCollectionDto[] = [];
  for (const row of rows) {
    const farmer = await repository.findFarmer(database, row.supplierId);
    const branch = branches.get(row.branchId);
    if (!farmer || !branch) throw notFound("Farm collection");
    const number = await receipts.receiptNumber(database, row.goodsReceiptId);
    out.push({
      id: row.id,
      branch,
      farmer: { id: farmer.id, code: farmer.code, name: farmer.name },
      collectedOn: row.collectedOn,
      goodsReceipt: { id: row.goodsReceiptId, number },
      lines: lines
        .filter(({ line }) => line.collectionId === row.id)
        .map(({ line, variant }) => ({
          variant,
          grade: line.grade,
          qtyMilli: line.qtyMilli,
          benchmarkPaisa: line.benchmarkPaisa,
          gradeFactorBp: line.gradeFactorBp,
          unitPricePaisa: line.unitPricePaisa,
          lineTotalPaisa: line.lineTotalPaisa,
        })),
      totalPaisa: row.totalPaisa,
      payoutId: row.payoutId,
      paid: row.payoutId !== null,
      note: row.note,
      createdAt: row.createdAt.toISOString(),
      createdBy: users(row.createdBy),
    });
  }
  return out;
}

export async function getCollection(
  context: AuthedContext,
  id: string,
): Promise<FarmCollectionDto> {
  const row = await repository.findCollection(db, id);
  if (!row || !isBranchVisible(context, row.branchId)) throw notFound("Farm collection");
  const [dto] = await collectionDtos(db, [row]);
  if (!dto) throw notFound("Farm collection");
  return dto;
}

export async function listCollections(
  context: AuthedContext,
  query: z.output<typeof farmCollectionListQuerySchema>,
): Promise<{ rows: FarmCollectionDto[]; total: number }> {
  if (query.branchId) assertBranchInScope(context, query.branchId);
  const { page, pageSize, sort, ...filters } = query;
  const result = await repository.listCollections(
    db,
    { ...filters, scope: context.actor.branchIds },
    { page, pageSize, sort },
  );
  return { rows: await collectionDtos(db, result.rows), total: result.total };
}

/** Creates and posts the collection's goods receipt (idempotent on its id). */
async function postReceipt(context: AuthedContext, row: FarmCollectionRow): Promise<void> {
  const lines = await repository.linesOf(db, [row.id]);
  const scoped = inBranch(context, row.branchId);
  await receipts.create(
    scoped,
    createGoodsReceiptBodySchema.parse({
      id: row.goodsReceiptId,
      supplierId: row.supplierId,
      businessDate: row.collectedOn,
      notes: `Farm collection${row.note ? `: ${row.note}` : ""}`,
      lines: lines.map(({ line }) => ({
        variantId: line.variantId,
        qtyMilli: line.qtyMilli,
        costPaisa: line.unitPricePaisa,
      })),
    }),
  );
  await receipts.post(scoped, row.goodsReceiptId, { acknowledgeWarnings: true });
  // The payable the receipt booked is what the farmer is owed.
  const posted = await findReceipt(db, row.goodsReceiptId);
  if (posted?.totalPaisa !== row.totalPaisa) {
    throw new AppError(
      "INTERNAL",
      `farm collection ${row.id}: receipt total ${String(posted?.totalPaisa)} ≠ ${row.totalPaisa}`,
    );
  }
}

/** Receives graded produce from a farmer at a centre, priced at today's benchmark. */
export async function createCollection(
  context: AuthedContext,
  body: z.output<typeof createFarmCollectionBodySchema>,
): Promise<{ collection: FarmCollectionDto; created: boolean }> {
  const existing = await repository.findCollection(db, body.id);
  if (existing) {
    if (existing.supplierId !== body.farmerId || existing.branchId !== body.branchId) {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "A different collection has this id");
    }
    // Finishes an interrupted one: the receipt is created and posted at most once.
    await postReceipt(context, existing);
    return { collection: await getCollection(context, existing.id), created: false };
  }
  assertBranchInScope(context, body.branchId);
  const farmer = await repository.findFarmer(db, body.farmerId);
  if (!farmer || !farmer.isActive) throw invalid("farmerId", "Choose an active farmer");
  const today = businessDateOf(new Date());
  const [prices, factors] = await Promise.all([
    repository.benchmarksOn(db, body.branchId, today),
    gradeFactors(db, body.branchId),
  ]);
  const byVariant = new Map(prices.map(({ price }) => [price.variantId, price.pricePaisa]));
  const missing = body.lines.filter((line) => !byVariant.has(line.variantId));
  if (missing.length > 0) {
    throw ruleError(
      BUSINESS_RULES.FARM_BENCHMARK_MISSING,
      "Set today's benchmark price for every product first",
      { variantIds: [...new Set(missing.map((line) => line.variantId))] },
    );
  }
  const priced = body.lines.map((line, index) => {
    const benchmark = paisa(byVariant.get(line.variantId) ?? 0);
    const factor = factors[line.grade];
    const unit = farmUnitPrice(benchmark, factor);
    return {
      id: newId(),
      collectionId: body.id,
      lineNo: index + 1,
      variantId: line.variantId,
      grade: line.grade,
      qtyMilli: line.qtyMilli,
      benchmarkPaisa: benchmark,
      gradeFactorBp: factor,
      unitPricePaisa: unit,
      lineTotalPaisa: farmLineTotal(unit, milliQty(line.qtyMilli)),
    };
  });
  const total = addPaisa(paisa(0), ...priced.map((line) => paisa(line.lineTotalPaisa)));
  if (total <= 0) throw invalid("lines", "The produce is worth nothing at these grades");
  const row = await db.transaction(async (tx) => {
    const created = {
      id: body.id,
      branchId: body.branchId,
      supplierId: farmer.id,
      collectedOn: today,
      goodsReceiptId: newId(),
      totalPaisa: total,
      note: body.note,
      createdBy: context.actor.id,
    };
    await repository.insertCollection(tx, created, priced);
    await audit.record(tx, context, {
      action: "farm_collection.received",
      entityType: "farm_collection",
      entityId: body.id,
      branchId: body.branchId,
      after: {
        farmerId: farmer.id,
        lines: priced.map((line) => ({
          variantId: line.variantId,
          grade: line.grade,
          qtyMilli: line.qtyMilli,
          unitPricePaisa: line.unitPricePaisa,
        })),
        totalPaisa: total,
      },
    });
    return created;
  });
  const stored = await repository.findCollection(db, row.id);
  if (!stored) throw notFound("Farm collection");
  await postReceipt(context, stored);
  return { collection: await getCollection(context, body.id), created: true };
}

// Payouts ---------------------------------------------------------------------------------------

async function payoutDto(database: DbOrTx, row: FarmPayoutRow): Promise<FarmPayoutDto> {
  const [lines, collections, branches, users] = await Promise.all([
    repository.payoutLines(database, row.id),
    repository.collectionsOfPayout(database, row.id),
    branchRefs(database, [row.branchId]),
    userRefs(database, [row.createdBy]),
  ]);
  const branch = branches.get(row.branchId);
  if (!branch) throw notFound("Farm payout");
  const farmers = [];
  for (const line of lines) {
    const farmer = await repository.findFarmer(database, line.supplierId);
    if (!farmer) throw notFound("Farmer");
    farmers.push({
      farmer: { id: farmer.id, code: farmer.code, name: farmer.name },
      wallet: { provider: line.walletProvider as MfsProvider, number: line.walletNumber },
      amountPaisa: line.amountPaisa,
      supplierPaymentId: line.supplierPaymentId,
      collections: collections.filter((collection) => collection.supplierId === line.supplierId)
        .length,
    });
  }
  return {
    id: row.id,
    branch,
    paidOn: row.paidOn,
    reference: row.reference,
    totalPaisa: row.totalPaisa,
    farmers,
    createdAt: row.createdAt.toISOString(),
    createdBy: users(row.createdBy),
  };
}

export async function getPayout(context: AuthedContext, id: string): Promise<FarmPayoutDto> {
  const row = await repository.findPayout(db, id);
  if (!row || !isBranchVisible(context, row.branchId)) throw notFound("Farm payout");
  return payoutDto(db, row);
}

export async function listPayouts(
  context: AuthedContext,
  query: z.output<typeof farmPayoutListQuerySchema>,
): Promise<{ rows: FarmPayoutDto[]; total: number }> {
  if (query.branchId) assertBranchInScope(context, query.branchId);
  const { page, pageSize, sort, ...filters } = query;
  const result = await repository.listPayouts(
    db,
    { ...filters, scope: context.actor.branchIds },
    { page, pageSize, sort },
  );
  const rows: FarmPayoutDto[] = [];
  for (const row of result.rows) rows.push(await payoutDto(db, row));
  return { rows, total: result.total };
}

/** Pays each farmer's share as a supplier payment by MFS (idempotent on each payment's id). */
async function makePayments(context: AuthedContext, row: FarmPayoutRow): Promise<void> {
  const [lines, collections] = await Promise.all([
    repository.payoutLines(db, row.id),
    repository.collectionsOfPayout(db, row.id),
  ]);
  const scoped = inBranch(context, row.branchId);
  for (const line of lines) {
    if (await findPayment(db, line.supplierPaymentId)) continue;
    await payments.create(
      scoped,
      createSupplierPaymentBodySchema.parse({
        id: line.supplierPaymentId,
        supplierId: line.supplierId,
        method: "mfs",
        cashAccountId: row.cashAccountId,
        amountPaisa: line.amountPaisa,
        businessDate: row.paidOn,
        reference: row.reference,
        note: `Farm payout to ${line.walletProvider} ${line.walletNumber}`,
        allocations: collections
          .filter((collection) => collection.supplierId === line.supplierId)
          .map((collection) => ({
            goodsReceiptId: collection.goodsReceiptId,
            amountPaisa: collection.totalPaisa,
          })),
      }),
    );
  }
}

export async function createPayout(
  context: AuthedContext,
  body: z.output<typeof createFarmPayoutBodySchema>,
): Promise<{ payout: FarmPayoutDto; created: boolean }> {
  const existing = await repository.findPayout(db, body.id);
  if (existing) {
    if (existing.branchId !== body.branchId || existing.cashAccountId !== body.cashAccountId) {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "A different payout has this id");
    }
    await makePayments(context, existing);
    return { payout: await getPayout(context, existing.id), created: false };
  }
  assertBranchInScope(context, body.branchId);
  const today = businessDateOf(new Date());
  const row = await db.transaction(async (tx) => {
    const account = await usableAccount(tx, body.cashAccountId, body.branchId, {
      allowTill: false,
    });
    if (account.type !== "mfs") {
      throw ruleError(
        BUSINESS_RULES.PAYMENT_ACCOUNT_INVALID,
        "Farmers are paid from a mobile-wallet account",
        { field: "cashAccountId" },
      );
    }
    const unpaid = await repository.lockUnpaid(tx, body.branchId, body.collectionIds);
    if (body.collectionIds && unpaid.length !== new Set(body.collectionIds).size) {
      throw invalid("collectionIds", "Choose unpaid collections of this centre");
    }
    if (unpaid.length === 0) throw invalid("collectionIds", "Nothing is left to pay");
    const farmerIds = [...new Set(unpaid.map((collection) => collection.supplierId))];
    const wallets = await repository.walletsOf(tx, farmerIds);
    const withoutWallet = farmerIds.filter((id) => !wallets.has(id));
    if (withoutWallet.length > 0) {
      throw ruleError(
        BUSINESS_RULES.PAYMENT_ACCOUNT_INVALID,
        "Some farmers have no mobile wallet on record",
        { farmerIds: withoutWallet },
      );
    }
    const lines = farmerIds.map((supplierId) => {
      const wallet = wallets.get(supplierId);
      return {
        id: newId(),
        payoutId: body.id,
        supplierId,
        amountPaisa: addPaisa(
          paisa(0),
          ...unpaid
            .filter((collection) => collection.supplierId === supplierId)
            .map((collection) => paisa(collection.totalPaisa)),
        ),
        supplierPaymentId: newId(),
        walletProvider: wallet?.provider ?? "",
        walletNumber: wallet?.number ?? "",
      };
    });
    const total = addPaisa(paisa(0), ...lines.map((line) => paisa(line.amountPaisa)));
    const payout = {
      id: body.id,
      branchId: body.branchId,
      cashAccountId: account.id,
      paidOn: today,
      reference: body.reference,
      totalPaisa: total,
      createdBy: context.actor.id,
    };
    await repository.insertPayout(tx, payout, lines);
    await repository.markPaidOut(
      tx,
      unpaid.map((collection) => collection.id),
      body.id,
    );
    await audit.record(tx, context, {
      action: "farm_payout.made",
      entityType: "farm_payout",
      entityId: body.id,
      branchId: body.branchId,
      after: {
        cashAccountId: account.id,
        reference: body.reference,
        farmers: lines.length,
        collections: unpaid.length,
        totalPaisa: total,
      },
    });
    return payout;
  });
  const stored = await repository.findPayout(db, row.id);
  if (!stored) throw notFound("Farm payout");
  await makePayments(context, stored);
  return { payout: await getPayout(context, body.id), created: true };
}

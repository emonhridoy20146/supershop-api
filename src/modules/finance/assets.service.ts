/**
 * Fixed assets and depreciation (FIN-02, FIN-14, D-139). An asset is bought on credit, paid
 * from a cash account or brought in as capital; monthly runs depreciate it in the accounting book
 * (posted) and, when it has one, the tax book (kept for the tax computation, not posted).
 * Disposal books the gain or loss against what has been depreciated.
 */
import {
  BUSINESS_RULES,
  CONFLICT_REASONS,
  addPaisa,
  businessDateOf,
  depreciationThrough,
  paisa,
  subtractPaisa,
  type DepreciationBasis,
  type DepreciationBook,
  type DepreciationRunDto,
  type FixedAssetBookDto,
  type FixedAssetDto,
  type createDepreciationRunBodySchema,
  type createFixedAssetBodySchema,
  type depreciationRunListQuerySchema,
  type disposeFixedAssetBodySchema,
  type fixedAssetListQuerySchema,
  type updateFixedAssetBodySchema,
} from "@supershop/shared";
import { sql } from "drizzle-orm";
import type { z } from "zod";
import { db, type DbOrTx, type Tx } from "../../db/client";
import { AppError, conflictError, forbidden, notFound, ruleError } from "../../lib/errors";
import { newId } from "../../lib/ids";
import { changesOf } from "../../lib/objects";
import type { AuthedContext } from "../../lib/request-context";
import * as posting from "../accounting/posting.service";
import { accountsByKey, ensureSystemAccounts } from "../accounting/posting.repository";
import * as audit from "../audit/audit.service";
import { idTaken } from "../inventory/doc-support";
import { assertBranchInScope, branchRefs, isBranchVisible } from "../inventory/scope";
import { payOut, usableAccount } from "../payments/cash-out";
import { userRefs } from "../purchasing/common";
import * as supplierLedger from "../suppliers/supplier-ledger.service";
import { requireActiveSupplier } from "../suppliers/suppliers.service";
import * as repository from "./assets.repository";
import type { FixedAssetRow } from "./assets.repository";

function invalid(path: string, message: string): AppError {
  return new AppError("VALIDATION_FAILED", "Check the highlighted fields", [{ path, message }]);
}

/** The last day of a `YYYY-MM` month. */
function lastDayOf(period: string): string {
  const [year, month] = period.split("-").map(Number) as [number, number];
  const day = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return `${period}-${String(day).padStart(2, "0")}`;
}

/** The asset's depreciation inputs in a book, or null when it keeps no such book. */
export function basisOf(asset: FixedAssetRow, book: DepreciationBook): DepreciationBasis | null {
  const startMonth = asset.acquiredOn.slice(0, 7);
  if (book === "accounting") {
    return {
      basisPaisa: asset.costPaisa,
      salvagePaisa: asset.salvagePaisa,
      method: asset.method,
      lifeMonths: asset.method === "straight_line" ? asset.lifeMonths : null,
      rateBp: asset.rateBp,
      startMonth,
    };
  }
  if (asset.taxMethod === null || asset.taxRateBp === null) return null;
  return {
    basisPaisa: Math.min(asset.costPaisa, asset.taxCostCapPaisa ?? asset.costPaisa),
    salvagePaisa: 0,
    method: asset.taxMethod,
    lifeMonths: null,
    rateBp: asset.taxRateBp,
    startMonth,
  };
}

async function toDtos(database: DbOrTx, rows: readonly FixedAssetRow[]): Promise<FixedAssetDto[]> {
  const ids = rows.map((row) => row.id);
  const [branches, accountMap, accounting, tax] = await Promise.all([
    branchRefs(
      database,
      rows.map((row) => row.branchId),
    ),
    repository.accountRefs(
      database,
      rows.map((row) => row.assetAccountId),
    ),
    repository.bookedOf(database, "accounting", ids),
    repository.bookedOf(database, "tax", ids),
  ]);
  return rows.map((row) => {
    const branch = branches.get(row.branchId);
    const account = accountMap.get(row.assetAccountId);
    if (!branch || !account) throw notFound("Fixed asset");
    const book = (
      booked: { amountPaisa: number; lastPeriod: string | null } | undefined,
      basisPaisa: number,
    ): FixedAssetBookDto => ({
      accumulatedPaisa: booked?.amountPaisa ?? 0,
      bookValuePaisa: subtractPaisa(paisa(basisPaisa), paisa(booked?.amountPaisa ?? 0)),
      lastPeriod: booked?.lastPeriod ?? null,
    });
    const taxBasis = basisOf(row, "tax");
    return {
      id: row.id,
      code: row.code,
      name: row.name,
      category: row.category,
      branch,
      acquiredOn: row.acquiredOn,
      costPaisa: row.costPaisa,
      salvagePaisa: row.salvagePaisa,
      method: row.method,
      lifeMonths: row.lifeMonths,
      rateBp: row.rateBp,
      taxMethod: row.taxMethod,
      taxRateBp: row.taxRateBp,
      taxCostCapPaisa: row.taxCostCapPaisa,
      assetAccount: { id: account.id, code: account.code, name: account.name },
      status: row.status,
      disposedOn: row.disposedOn,
      disposalProceedsPaisa: row.disposalProceedsPaisa,
      serialNo: row.serialNo,
      note: row.note,
      accounting: book(accounting.get(row.id), row.costPaisa),
      tax: taxBasis ? book(tax.get(row.id), taxBasis.basisPaisa) : null,
      updatedAt: row.updatedAt.toISOString(),
    };
  });
}

async function toDto(row: FixedAssetRow): Promise<FixedAssetDto> {
  const [dto] = await toDtos(db, [row]);
  if (!dto) throw notFound("Fixed asset");
  return dto;
}

async function loadVisible(context: AuthedContext, id: string): Promise<FixedAssetRow> {
  const row = await repository.findAsset(db, id);
  if (!row || !isBranchVisible(context, row.branchId)) throw notFound("Fixed asset");
  return row;
}

export async function get(context: AuthedContext, id: string): Promise<FixedAssetDto> {
  return toDto(await loadVisible(context, id));
}

export async function list(
  context: AuthedContext,
  query: z.output<typeof fixedAssetListQuerySchema>,
): Promise<{ rows: FixedAssetDto[]; total: number }> {
  if (query.branchId) assertBranchInScope(context, query.branchId);
  const { page, pageSize, sort, ...filters } = query;
  const result = await repository.listAssets(
    db,
    { ...filters, scope: context.actor.branchIds },
    { page, pageSize, sort },
  );
  return { rows: await toDtos(db, result.rows), total: result.total };
}

/** The asset account: one of the chart's asset accounts, in use; default "Fixed assets". */
async function assetAccountId(tx: Tx, chosen: string | null): Promise<string> {
  if (chosen === null) {
    await ensureSystemAccounts(tx);
    const fixed = (await accountsByKey(tx, ["fixed_assets"])).get("fixed_assets");
    if (!fixed) throw notFound("Account");
    return fixed.id;
  }
  const account = (await repository.accountRefs(tx, [chosen])).get(chosen);
  if (!account || !account.isActive || account.type !== "asset" || account.systemKey !== null) {
    throw invalid("assetAccountId", "Choose an asset account of the chart that is in use");
  }
  return account.id;
}

/** Records an acquisition and how it was paid for. Idempotent on `id`. */
export async function create(
  context: AuthedContext,
  body: z.output<typeof createFixedAssetBodySchema>,
): Promise<{ asset: FixedAssetDto; created: boolean }> {
  const existing = await repository.findAsset(db, body.id);
  if (existing) {
    if (!isBranchVisible(context, existing.branchId)) throw idTaken();
    if (existing.code !== body.code) {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "A different asset already has this id");
    }
    return { asset: await toDto(existing), created: false };
  }
  assertBranchInScope(context, body.branchId);
  const today = businessDateOf(new Date());
  if (body.acquiredOn > today) {
    throw invalid("acquiredOn", "An asset cannot be acquired in the future");
  }
  if (await repository.isCodeTaken(db, body.code)) {
    throw invalid("code", "Another asset already uses this code");
  }
  await db.transaction(async (tx) => {
    const accountId = await assetAccountId(tx, body.assetAccountId);
    const now = new Date();
    await repository.insertAsset(tx, {
      id: body.id,
      code: body.code,
      name: body.name,
      category: body.category,
      branchId: body.branchId,
      acquiredOn: body.acquiredOn,
      costPaisa: body.costPaisa,
      salvagePaisa: body.salvagePaisa,
      method: body.method,
      lifeMonths: body.lifeMonths,
      rateBp: body.rateBp,
      taxMethod: body.taxMethod,
      taxRateBp: body.taxRateBp,
      taxCostCapPaisa: body.taxCostCapPaisa,
      assetAccountId: accountId,
      serialNo: body.serialNo,
      note: body.note,
      createdAt: now,
      updatedAt: now,
      createdBy: context.actor.id,
      updatedBy: context.actor.id,
    });
    const memo = `Fixed asset ${body.code} · ${body.name}`;
    let credit: posting.PostingLine;
    const { funding } = body;
    if (funding.source === "supplier") {
      const supplier = await requireActiveSupplier(tx, funding.supplierId);
      await supplierLedger.post(tx, context, {
        supplierId: supplier.id,
        branchId: body.branchId,
        businessDate: body.acquiredOn,
        type: "purchase",
        refType: "fixed_asset",
        refId: body.id,
        creditPaisa: body.costPaisa,
        note: memo,
      });
      credit = { account: "accounts_payable", creditPaisa: body.costPaisa };
    } else if (funding.source === "cash") {
      const account = await usableAccount(tx, funding.cashAccountId, body.branchId, {
        allowTill: false,
      });
      await payOut(tx, {
        account,
        branchId: body.branchId,
        amountPaisa: body.costPaisa,
        actorId: context.actor.id,
        refType: "fixed_asset",
        refId: body.id,
        reason: memo,
      });
      credit = { account: { id: account.ledgerAccountId }, creditPaisa: body.costPaisa };
    } else {
      credit = { account: "capital", creditPaisa: body.costPaisa };
    }
    await posting.post(tx, context, {
      sourceType: "fixed_asset",
      sourceId: body.id,
      businessDate: body.acquiredOn,
      branchId: body.branchId,
      memo,
      lines: [{ account: { id: accountId }, debitPaisa: body.costPaisa }, credit],
    });
    await audit.record(tx, context, {
      action: "fixed_asset.created",
      entityType: "fixed_asset",
      entityId: body.id,
      branchId: body.branchId,
      after: { ...body, assetAccountId: accountId },
    });
  });
  return { asset: await get(context, body.id), created: true };
}

/** Edits the descriptive fields; amounts, dates and methods are fixed once acquired. */
export async function update(
  context: AuthedContext,
  id: string,
  body: z.output<typeof updateFixedAssetBodySchema>,
): Promise<FixedAssetDto> {
  await loadVisible(context, id);
  await db.transaction(async (tx) => {
    const current = await repository.lockAsset(tx, id);
    if (!current) throw notFound("Fixed asset");
    if (
      body.ifUnmodifiedSince &&
      current.updatedAt.getTime() > Date.parse(body.ifUnmodifiedSince)
    ) {
      throw conflictError(CONFLICT_REASONS.STALE, "Someone else changed this asset. Reload.");
    }
    const updated = await repository.updateAsset(tx, id, {
      ...changesOf(body),
      updatedAt: new Date(),
      updatedBy: context.actor.id,
    });
    await audit.record(tx, context, {
      action: "fixed_asset.updated",
      entityType: "fixed_asset",
      entityId: id,
      branchId: current.branchId,
      before: { name: current.name, category: current.category, serialNo: current.serialNo },
      after: { name: updated.name, category: updated.category, serialNo: updated.serialNo },
    });
  });
  return get(context, id);
}

/**
 * Sells or writes off an asset: cost and accumulated depreciation leave the books; proceeds go
 * to the chosen cash account; the difference is a gain or loss (4920).
 */
export async function dispose(
  context: AuthedContext,
  id: string,
  body: z.output<typeof disposeFixedAssetBodySchema>,
): Promise<FixedAssetDto> {
  await loadVisible(context, id);
  const today = businessDateOf(new Date());
  await db.transaction(async (tx) => {
    const asset = await repository.lockAsset(tx, id);
    if (!asset) throw notFound("Fixed asset");
    assertBranchInScope(context, asset.branchId);
    if (asset.status !== "active") {
      throw ruleError(BUSINESS_RULES.ASSET_NOT_ACTIVE, `${asset.code} is already ${asset.status}`, {
        status: asset.status,
      });
    }
    if (body.disposedOn > today || body.disposedOn < asset.acquiredOn) {
      throw invalid("disposedOn", "Between the acquisition date and today");
    }
    const accumulated = paisa(
      (await repository.bookedOf(tx, "accounting", [id])).get(id)?.amountPaisa ?? 0,
    );
    const lines: posting.PostingLine[] = [
      { account: "accumulated_depreciation", debitPaisa: accumulated },
      { account: { id: asset.assetAccountId }, creditPaisa: asset.costPaisa },
    ];
    if (body.proceedsPaisa > 0 && body.cashAccountId) {
      const account = await usableAccount(tx, body.cashAccountId, asset.branchId, {
        allowTill: false,
      });
      lines.push({ account: { id: account.ledgerAccountId }, debitPaisa: body.proceedsPaisa });
    }
    const recovered = addPaisa(accumulated, paisa(body.proceedsPaisa));
    if (recovered > asset.costPaisa) {
      lines.push({
        account: "asset_disposal",
        creditPaisa: subtractPaisa(recovered, paisa(asset.costPaisa)),
        memo: "Gain on disposal",
      });
    } else if (recovered < asset.costPaisa) {
      lines.push({
        account: "asset_disposal",
        debitPaisa: subtractPaisa(paisa(asset.costPaisa), recovered),
        memo: body.status === "written_off" ? "Written off" : "Loss on disposal",
      });
    }
    await posting.post(tx, context, {
      sourceType: "fixed_asset_disposal",
      sourceId: id,
      businessDate: body.disposedOn,
      branchId: asset.branchId,
      memo: `${body.status === "written_off" ? "Write-off" : "Disposal"} of ${asset.code} · ${asset.name}`,
      lines,
    });
    await repository.updateAsset(tx, id, {
      status: body.status,
      disposedOn: body.disposedOn,
      disposalProceedsPaisa: body.proceedsPaisa,
      updatedAt: new Date(),
      updatedBy: context.actor.id,
    });
    await audit.record(tx, context, {
      action: "fixed_asset.disposed",
      entityType: "fixed_asset",
      entityId: id,
      branchId: asset.branchId,
      before: { status: asset.status },
      after: {
        status: body.status,
        disposedOn: body.disposedOn,
        proceedsPaisa: body.proceedsPaisa,
        accumulatedPaisa: accumulated,
      },
      reason: body.reason,
    });
  });
  return get(context, id);
}

async function runDtos(
  database: DbOrTx,
  rows: readonly repository.DepreciationRunRow[],
): Promise<DepreciationRunDto[]> {
  const lines = await repository.runLines(
    database,
    rows.map((row) => row.id),
  );
  const [branches, user] = await Promise.all([
    branchRefs(
      database,
      lines.map(({ asset }) => asset.branchId),
    ),
    userRefs(
      database,
      rows.map((row) => row.createdBy),
    ),
  ]);
  return rows.map((row) => {
    const createdBy = user(row.createdBy);
    if (!createdBy) throw notFound("Depreciation run");
    return {
      id: row.id,
      book: row.book,
      period: row.period,
      totalPaisa: row.totalPaisa,
      lines: lines
        .filter(({ line }) => line.runId === row.id)
        .flatMap(({ line, asset }) => {
          const branch = branches.get(asset.branchId);
          return branch
            ? [
                {
                  asset: { id: asset.id, code: asset.code, name: asset.name },
                  branch,
                  amountPaisa: line.amountPaisa,
                  bookValuePaisa: line.bookValuePaisa,
                },
              ]
            : [];
        }),
      journalEntryId: row.journalEntryId,
      createdAt: row.createdAt.toISOString(),
      createdBy,
    };
  });
}

/**
 * FIN-02/14: depreciates every active asset in a book for a month — what is due through the
 * month less what was booked, so a skipped month is caught up. Runs go forward only. The
 * accounting book posts Dr depreciation / Cr accumulated depreciation per branch. Idempotent on
 * `id`.
 */
export async function run(
  context: AuthedContext,
  body: z.output<typeof createDepreciationRunBodySchema>,
): Promise<{ run: DepreciationRunDto; created: boolean }> {
  const existing = await repository.findRun(db, body.id);
  if (existing) return { run: await getRun(existing.id), created: false };
  const today = businessDateOf(new Date());
  if (body.period > today.slice(0, 7)) {
    throw ruleError(BUSINESS_RULES.DEPRECIATION_PERIOD, `${body.period} has not started yet`, {
      period: body.period,
    });
  }
  const lastDay = lastDayOf(body.period);
  await db.transaction(async (tx) => {
    // One run at a time per book.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`depreciation:${body.book}`}))`);
    const latest = await repository.latestRun(tx, body.book);
    if (latest && body.period <= latest.period) {
      throw ruleError(
        BUSINESS_RULES.DEPRECIATION_PERIOD,
        `The ${body.book} book is depreciated up to ${latest.period}`,
        { lastPeriod: latest.period },
      );
    }
    const assets = await repository.activeAssetsBy(tx, lastDay);
    for (const asset of assets) {
      if (!isBranchVisible(context, asset.branchId)) {
        throw forbidden("A depreciation run covers every branch; ask someone who sees them all");
      }
    }
    const booked = await repository.bookedOf(
      tx,
      body.book,
      assets.map((asset) => asset.id),
    );
    const lines: { assetId: string; branchId: string; amount: number; bookValue: number }[] = [];
    for (const asset of assets) {
      const basis = basisOf(asset, body.book);
      if (!basis) continue;
      const already = booked.get(asset.id)?.amountPaisa ?? 0;
      const due = depreciationThrough(basis, body.period);
      if (due <= already) continue;
      const amount = subtractPaisa(due, paisa(already));
      lines.push({
        assetId: asset.id,
        branchId: asset.branchId,
        amount,
        bookValue: subtractPaisa(paisa(basis.basisPaisa), due),
      });
    }
    const totalPaisa = addPaisa(paisa(0), ...lines.map((line) => paisa(line.amount)));
    let journalEntryId: string | null = null;
    if (body.book === "accounting" && totalPaisa > 0) {
      const byBranch = new Map<string, number>();
      for (const line of lines) {
        byBranch.set(
          line.branchId,
          addPaisa(paisa(byBranch.get(line.branchId) ?? 0), paisa(line.amount)),
        );
      }
      journalEntryId = await posting.post(tx, context, {
        sourceType: "depreciation_run",
        sourceId: body.id,
        businessDate: lastDay < today ? lastDay : today,
        branchId: null,
        memo: `Depreciation ${body.period}`,
        lines: [...byBranch].flatMap(([branchId, amount]) => [
          { account: "depreciation" as const, debitPaisa: amount, branchId },
          { account: "accumulated_depreciation" as const, creditPaisa: amount, branchId },
        ]),
      });
    }
    await repository.insertRun(
      tx,
      {
        id: body.id,
        book: body.book,
        period: body.period,
        totalPaisa,
        journalEntryId,
        createdBy: context.actor.id,
      },
      lines.map((line) => ({
        id: newId(),
        runId: body.id,
        assetId: line.assetId,
        amountPaisa: line.amount,
        bookValuePaisa: line.bookValue,
      })),
    );
    await audit.record(tx, context, {
      action: "depreciation_run.posted",
      entityType: "depreciation_run",
      entityId: body.id,
      branchId: null,
      after: { book: body.book, period: body.period, totalPaisa, assets: lines.length },
    });
  });
  return { run: await getRun(body.id), created: true };
}

async function getRun(id: string): Promise<DepreciationRunDto> {
  const row = await repository.findRun(db, id);
  if (!row) throw notFound("Depreciation run");
  const [dto] = await runDtos(db, [row]);
  if (!dto) throw notFound("Depreciation run");
  return dto;
}

export async function getDepreciationRun(
  _context: AuthedContext,
  id: string,
): Promise<DepreciationRunDto> {
  return getRun(id);
}

export async function listRuns(
  _context: AuthedContext,
  query: z.output<typeof depreciationRunListQuerySchema>,
): Promise<{ rows: DepreciationRunDto[]; total: number }> {
  const { page, pageSize, sort, book } = query;
  const result = await repository.listRuns(db, { book }, { page, pageSize, sort });
  return { rows: await runDtos(db, result.rows), total: result.total };
}

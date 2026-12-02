/**
 * Landed cost (FIN-01, D-138): a charge billed after a goods receipt — freight, labour, customs,
 * insurance — spread over the receipt's lines by value, quantity or weight. The share of units
 * still on hand goes into the branch's average cost; the share of units already gone goes to
 * cost of goods sold. The billing party is owed it on the supplier ledger.
 */
import {
  addPaisa,
  allocate,
  subtractPaisa,
  businessDateOf,
  capitalisedShare,
  paisa,
  type LandedCostDto,
  type LandedCostLineDto,
  type LandedCostPreviewDto,
  type createLandedCostBodySchema,
  type landedCostListQuerySchema,
  type previewLandedCostBodySchema,
} from "@supershop/shared";
import type { z } from "zod";
import { db, type DbOrTx, type Tx } from "../../db/client";
import { AppError, notFound } from "../../lib/errors";
import { newId } from "../../lib/ids";
import type { AuthedContext } from "../../lib/request-context";
import * as posting from "../accounting/posting.service";
import * as audit from "../audit/audit.service";
import { idTaken } from "../inventory/doc-support";
import { assertBranchInScope, branchRefs, isBranchVisible, lineVariants } from "../inventory/scope";
import * as ledger from "../inventory/stock-ledger.service";
import { supplierRefs, userRefs } from "../purchasing/common";
import * as receiptsRepository from "../purchasing/goods-receipts.repository";
import * as supplierLedger from "../suppliers/supplier-ledger.service";
import { requireActiveSupplier } from "../suppliers/suppliers.service";
import * as repository from "./landed-costs.repository";
import type { LandedCostRow } from "./landed-costs.repository";

const REF_TYPE = "landed_cost";

function invalid(path: string, message: string): AppError {
  return new AppError("VALIDATION_FAILED", "Check the highlighted fields", [{ path, message }]);
}

type Shape = z.output<typeof previewLandedCostBodySchema>;

interface PlannedLine {
  readonly itemId: string;
  readonly lineNo: number;
  readonly variantId: string;
  readonly qtyMilli: number;
  readonly valuePaisa: number;
  readonly weightMilli: number | null;
  readonly amountPaisa: number;
}

/** The receipt (posted, in scope) and each line's share of the amount. */
async function plan(database: DbOrTx, context: AuthedContext, body: Shape) {
  const receipt = await receiptsRepository.findReceipt(database, body.goodsReceiptId);
  if (!receipt || !isBranchVisible(context, receipt.branchId)) throw notFound("Goods receipt");
  assertBranchInScope(context, receipt.branchId);
  if (receipt.status !== "posted") {
    throw invalid("goodsReceiptId", "Post the goods receipt first");
  }
  const items = (await receiptsRepository.receiptItems(database, receipt.id)).sort(
    (a, b) => a.lineNo - b.lineNo,
  );
  const given = new Map(body.weights.map((row) => [row.goodsReceiptItemId, row.weightMilli]));
  for (const [index, row] of body.weights.entries()) {
    if (!items.some((item) => item.id === row.goodsReceiptItemId)) {
      throw invalid(`weights.${index}.goodsReceiptItemId`, "This line is not on the receipt");
    }
  }
  const stored = await repository.weightsOf(
    database,
    items.map((item) => item.id),
  );
  const lines = items.map((item) => {
    const qtyMilli = Math.max(item.qtyMilli + item.freeQtyMilli - item.returnedMilli, 0);
    const weightMilli = given.get(item.id) ?? stored.get(item.id) ?? null;
    return { item, qtyMilli, weightMilli };
  });
  const weights = lines.map(({ item, qtyMilli, weightMilli }, index) => {
    if (qtyMilli === 0) return 0;
    if (body.basis === "qty") return qtyMilli;
    if (body.basis === "value") return item.netValuePaisa ?? 0;
    if (weightMilli === null) {
      throw invalid("weights", `Enter the weight of line ${index + 1}`);
    }
    return weightMilli;
  });
  if (weights.every((weight) => weight === 0)) {
    throw invalid("basis", "Nothing on this receipt can carry the cost on this basis");
  }
  const shares = allocate(paisa(body.amountPaisa), weights);
  const planned: PlannedLine[] = lines.map(({ item, qtyMilli, weightMilli }, index) => ({
    itemId: item.id,
    lineNo: item.lineNo,
    variantId: item.variantId,
    qtyMilli,
    valuePaisa: item.netValuePaisa ?? 0,
    weightMilli,
    amountPaisa: shares[index] ?? 0,
  }));
  return { receipt, planned };
}

/**
 * Splits each SKU's share between stock and COGS by the units still on hand. Lines of the same
 * SKU are taken together, so units on hand are never counted twice.
 */
function split(
  planned: readonly PlannedLine[],
  onHand: (variantId: string, receivedMilli: number, amountPaisa: number) => number,
): Map<string, { capitalisedPaisa: number; expensedPaisa: number }> {
  const result = new Map<string, { capitalisedPaisa: number; expensedPaisa: number }>();
  const bySku = new Map<string, PlannedLine[]>();
  for (const line of planned) {
    const list = bySku.get(line.variantId) ?? [];
    list.push(line);
    bySku.set(line.variantId, list);
  }
  for (const [variantId, list] of bySku) {
    const received = list.reduce((sum, line) => sum + line.qtyMilli, 0);
    const amount = addPaisa(...list.map((line) => paisa(line.amountPaisa)));
    const capitalised = onHand(variantId, received, amount);
    const parts =
      capitalised > 0
        ? allocate(
            paisa(capitalised),
            list.map((line) => line.amountPaisa),
          )
        : list.map(() => paisa(0));
    list.forEach((line, index) => {
      const capitalisedPaisa = parts[index] ?? paisa(0);
      result.set(line.itemId, {
        capitalisedPaisa,
        expensedPaisa: subtractPaisa(paisa(line.amountPaisa), capitalisedPaisa),
      });
    });
  }
  return result;
}

async function lineDtos(
  database: DbOrTx,
  planned: readonly PlannedLine[],
  splits: ReadonlyMap<string, { capitalisedPaisa: number; expensedPaisa: number }>,
): Promise<LandedCostLineDto[]> {
  const variants = await lineVariants(
    database,
    planned.map((line) => line.variantId),
  );
  return planned.map((line) => {
    const variant = variants.get(line.variantId);
    if (!variant) throw notFound("Product");
    const share = splits.get(line.itemId) ?? { capitalisedPaisa: 0, expensedPaisa: 0 };
    return {
      goodsReceiptItemId: line.itemId,
      lineNo: line.lineNo,
      variant,
      qtyMilli: line.qtyMilli,
      valuePaisa: line.valuePaisa,
      weightMilli: line.weightMilli,
      amountPaisa: line.amountPaisa,
      capitalisedPaisa: share.capitalisedPaisa,
      expensedPaisa: share.expensedPaisa,
    };
  });
}

function totals(lines: readonly LandedCostLineDto[]) {
  return {
    capitalisedPaisa: addPaisa(paisa(0), ...lines.map((line) => paisa(line.capitalisedPaisa))),
    expensedPaisa: addPaisa(paisa(0), ...lines.map((line) => paisa(line.expensedPaisa))),
  };
}

/** What a landed cost would do, at today's stock. */
export async function preview(context: AuthedContext, body: Shape): Promise<LandedCostPreviewDto> {
  const { receipt, planned } = await plan(db, context, body);
  const stock = await repository.onHandOf(
    db,
    receipt.branchId,
    planned.map((line) => line.variantId),
  );
  const splits = split(
    planned,
    (variantId, received, amount) =>
      capitalisedShare(amount, received, stock.get(variantId) ?? 0).capitalisedPaisa,
  );
  const lines = await lineDtos(db, planned, splits);
  return {
    goodsReceipt: { id: receipt.id, number: receipt.number },
    basis: body.basis,
    amountPaisa: body.amountPaisa,
    lines,
    ...totals(lines),
  };
}

async function toDtos(database: DbOrTx, rows: readonly LandedCostRow[]): Promise<LandedCostDto[]> {
  const receiptRows = await Promise.all(
    rows.map((row) => receiptsRepository.findReceipt(database, row.goodsReceiptId)),
  );
  const receipts = new Map(
    receiptRows.flatMap((receipt) => (receipt ? [[receipt.id, receipt] as const] : [])),
  );
  const [lineRows, suppliers, branches, user] = await Promise.all([
    repository.linesOf(
      database,
      rows.map((row) => row.id),
    ),
    supplierRefs(
      database,
      rows.flatMap((row) => (row.supplierId ? [row.supplierId] : [])),
    ),
    branchRefs(
      database,
      [...receipts.values()].map((receipt) => receipt.branchId),
    ),
    userRefs(
      database,
      rows.map((row) => row.createdBy),
    ),
  ]);
  const items = new Map(
    (
      await receiptsRepository.findReceiptItems(
        database,
        lineRows.map((line) => line.goodsReceiptItemId),
      )
    ).map((item) => [item.id, item]),
  );
  const weights = await repository.weightsOf(database, [...items.keys()]);
  const result: LandedCostDto[] = [];
  for (const row of rows) {
    const receipt = receipts.get(row.goodsReceiptId);
    const branch = receipt ? branches.get(receipt.branchId) : undefined;
    const supplier = row.supplierId ? suppliers.get(row.supplierId) : undefined;
    const createdBy = user(row.createdBy);
    if (!receipt || !branch || !supplier || !createdBy) throw notFound("Landed cost");
    const planned: PlannedLine[] = [];
    const splits = new Map<string, { capitalisedPaisa: number; expensedPaisa: number }>();
    for (const line of lineRows.filter((candidate) => candidate.landedCostId === row.id)) {
      const item = items.get(line.goodsReceiptItemId);
      if (!item) continue;
      planned.push({
        itemId: item.id,
        lineNo: item.lineNo,
        variantId: item.variantId,
        qtyMilli: line.qtyMilli,
        valuePaisa: item.netValuePaisa ?? 0,
        weightMilli: row.basis === "weight" ? (weights.get(item.id) ?? null) : null,
        amountPaisa: line.amountPaisa,
      });
      splits.set(item.id, {
        capitalisedPaisa: line.capitalisedPaisa,
        expensedPaisa: subtractPaisa(paisa(line.amountPaisa), paisa(line.capitalisedPaisa)),
      });
    }
    planned.sort((a, b) => a.lineNo - b.lineNo);
    const lines = await lineDtos(database, planned, splits);
    result.push({
      id: row.id,
      type: row.type,
      goodsReceipt: { id: receipt.id, number: receipt.number },
      branch,
      supplier,
      basis: row.basis,
      amountPaisa: row.amountPaisa,
      reference: row.reference,
      businessDate: row.businessDate,
      lines,
      ...totals(lines),
      journalEntryId: row.journalEntryId,
      createdAt: row.createdAt.toISOString(),
      createdBy,
    });
  }
  return result;
}

async function toDto(row: LandedCostRow): Promise<LandedCostDto> {
  const [dto] = await toDtos(db, [row]);
  if (!dto) throw notFound("Landed cost");
  return dto;
}

/** Posts a landed cost: average costs, journal and the billing party's ledger. Idempotent on `id`. */
export async function create(
  context: AuthedContext,
  body: z.output<typeof createLandedCostBodySchema>,
): Promise<{ landedCost: LandedCostDto; created: boolean }> {
  const existing = await repository.findLandedCost(db, body.id);
  if (existing) {
    const receipt = await receiptsRepository.findReceipt(db, existing.goodsReceiptId);
    if (!receipt || !isBranchVisible(context, receipt.branchId)) throw idTaken();
    return { landedCost: await toDto(existing), created: false };
  }
  const today = businessDateOf(new Date());
  const businessDate = body.businessDate ?? today;
  if (businessDate > today) {
    throw invalid("businessDate", "A landed cost cannot be dated in the future");
  }
  await db.transaction(async (tx: Tx) => {
    // The receipt row is the lock: one landed cost at a time per receipt.
    const locked = await receiptsRepository.lockReceipt(tx, body.goodsReceiptId);
    if (!locked) throw notFound("Goods receipt");
    const supplier = await requireActiveSupplier(tx, body.supplierId);
    const { receipt, planned } = await plan(tx, context, body);
    await repository.saveWeights(tx, body.weights);
    const splits = new Map<string, { capitalisedPaisa: number; expensedPaisa: number }>();
    const bySku = new Map<string, PlannedLine[]>();
    for (const line of planned) {
      const list = bySku.get(line.variantId) ?? [];
      list.push(line);
      bySku.set(line.variantId, list);
    }
    // The stock ledger decides what it can carry (units on hand now) and raises the average.
    for (const [variantId, list] of bySku) {
      const amount = addPaisa(...list.map((line) => paisa(line.amountPaisa)));
      if (amount === 0) continue;
      const { capitalisedPaisa } = await ledger.revalue(tx, {
        branchId: receipt.branchId,
        variantId,
        valuePaisa: amount,
        receivedMilli: list.reduce((sum, line) => sum + line.qtyMilli, 0),
      });
      const parts =
        capitalisedPaisa > 0
          ? allocate(
              paisa(capitalisedPaisa),
              list.map((line) => line.amountPaisa),
            )
          : list.map(() => paisa(0));
      list.forEach((line, index) => {
        const capitalised = parts[index] ?? paisa(0);
        splits.set(line.itemId, {
          capitalisedPaisa: capitalised,
          expensedPaisa: subtractPaisa(paisa(line.amountPaisa), capitalised),
        });
      });
    }
    const capitalisedPaisa = addPaisa(
      ...planned.map((line) => paisa(splits.get(line.itemId)?.capitalisedPaisa ?? 0)),
    );
    const expensedPaisa = addPaisa(
      ...planned.map((line) => paisa(splits.get(line.itemId)?.expensedPaisa ?? 0)),
    );
    const memo = `${body.type} on goods receipt ${receipt.number ?? ""}`.trim();
    const journalEntryId = await posting.post(tx, context, {
      sourceType: REF_TYPE,
      sourceId: body.id,
      businessDate,
      branchId: receipt.branchId,
      memo: `Landed cost: ${memo}`,
      lines: [
        { account: "inventory", debitPaisa: capitalisedPaisa },
        { account: "cogs", debitPaisa: expensedPaisa, memo: "Landed cost on goods already gone" },
        { account: "accounts_payable", creditPaisa: body.amountPaisa },
      ],
    });
    await supplierLedger.post(tx, context, {
      supplierId: supplier.id,
      branchId: receipt.branchId,
      businessDate,
      type: "purchase",
      refType: REF_TYPE,
      refId: body.id,
      creditPaisa: body.amountPaisa,
      note: body.reference ? `${memo} (${body.reference})` : memo,
    });
    await repository.insertLandedCost(
      tx,
      {
        id: body.id,
        goodsReceiptId: receipt.id,
        type: body.type,
        basis: body.basis,
        amountPaisa: body.amountPaisa,
        supplierId: supplier.id,
        reference: body.reference,
        businessDate,
        journalEntryId,
        createdBy: context.actor.id,
      },
      planned
        .filter((line) => line.amountPaisa > 0)
        .map((line) => ({
          id: newId(),
          landedCostId: body.id,
          goodsReceiptItemId: line.itemId,
          qtyMilli: line.qtyMilli,
          amountPaisa: line.amountPaisa,
          capitalisedPaisa: splits.get(line.itemId)?.capitalisedPaisa ?? 0,
        })),
    );
    await audit.record(tx, context, {
      action: "landed_cost.posted",
      entityType: "landed_cost",
      entityId: body.id,
      branchId: receipt.branchId,
      after: {
        goodsReceiptId: receipt.id,
        type: body.type,
        basis: body.basis,
        amountPaisa: body.amountPaisa,
        capitalisedPaisa,
        expensedPaisa,
        supplierId: supplier.id,
      },
    });
  });
  const row = await repository.findLandedCost(db, body.id);
  if (!row) throw notFound("Landed cost");
  return { landedCost: await toDto(row), created: true };
}

export async function list(
  context: AuthedContext,
  query: z.output<typeof landedCostListQuerySchema>,
): Promise<{ rows: LandedCostDto[]; total: number }> {
  if (query.branchId) assertBranchInScope(context, query.branchId);
  const { page, pageSize, sort, ...filters } = query;
  const result = await repository.listLandedCosts(
    db,
    { ...filters, scope: context.actor.branchIds },
    { page, pageSize, sort },
  );
  return { rows: await toDtos(db, result.rows), total: result.total };
}

export async function get(context: AuthedContext, id: string): Promise<LandedCostDto> {
  const row = await repository.findLandedCost(db, id);
  const receipt = row ? await receiptsRepository.findReceipt(db, row.goodsReceiptId) : undefined;
  if (!row || !receipt || !isBranchVisible(context, receipt.branchId)) {
    throw notFound("Landed cost");
  }
  return toDto(row);
}

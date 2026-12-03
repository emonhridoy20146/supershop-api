/**
 * PUR-12 (D-148): label-data verification at receiving. While a receipt is a draft, the receiver
 * records what each line's label says (MRP, manufacture and expiry dates, BSTI and BFSA numbers);
 * it is compared with the product master (shared `labelIssues`). The label's MRP and expiry go
 * onto the line. When the receipt is posted, a non-compliant line is quarantined or blocks the
 * posting (`purchasing.labelNonCompliance`), and every line must be checked when
 * `purchasing.labelCheckRequired` is on.
 */
import {
  BUSINESS_RULES,
  LABEL_ISSUE_LABELS,
  businessDateOf,
  labelIssues,
  type LabelCheckDto,
  type LabelIssue,
  type labelCheckBodySchema,
} from "@supershop/shared";
import { eq, inArray } from "drizzle-orm";
import type { z } from "zod";
import { db, type DbOrTx, type Tx } from "../../db/client";
import {
  goodsReceiptItems,
  goodsReceiptLabelChecks,
  products,
  variants,
} from "../../db/schema";
import { AppError, notFound, ruleError } from "../../lib/errors";
import { newId } from "../../lib/ids";
import type { AuthedContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import { isBranchVisible } from "../inventory/scope";
import { getSetting } from "../org/settings.service";
import { recordQualityCheck } from "../warehouse/quality.service";
import * as receiptsRepository from "./goods-receipts.repository";
import { userRefs } from "./common";

type CheckRow = typeof goodsReceiptLabelChecks.$inferSelect;

async function dtos(
  database: DbOrTx,
  rows: readonly CheckRow[],
  lineNos: ReadonlyMap<string, number>,
): Promise<LabelCheckDto[]> {
  const users = await userRefs(
    database,
    rows.map((row) => row.checkedBy),
  );
  return rows
    .map((row) => ({
      goodsReceiptItemId: row.goodsReceiptItemId,
      lineNo: lineNos.get(row.goodsReceiptItemId) ?? 0,
      mrpPaisa: row.mrpPaisa,
      mfgDate: row.mfgDate,
      expiryDate: row.expiryDate,
      bstiNo: row.bstiNo,
      bfsaNo: row.bfsaNo,
      note: row.note,
      issues: row.issues as LabelIssue[],
      compliant: row.issues.length === 0,
      checkedAt: row.checkedAt.toISOString(),
      checkedBy: users(row.checkedBy),
    }))
    .sort((a, b) => a.lineNo - b.lineNo);
}

export function checksOfItems(database: DbOrTx, itemIds: readonly string[]) {
  if (itemIds.length === 0) return Promise.resolve([]);
  return database
    .select()
    .from(goodsReceiptLabelChecks)
    .where(inArray(goodsReceiptLabelChecks.goodsReceiptItemId, [...itemIds]));
}

export async function list(context: AuthedContext, receiptId: string): Promise<LabelCheckDto[]> {
  const receipt = await receiptsRepository.findReceipt(db, receiptId);
  if (!receipt || !isBranchVisible(context, receipt.branchId)) throw notFound("Goods receipt");
  const items = await receiptsRepository.receiptItems(db, receiptId);
  const rows = await checksOfItems(
    db,
    items.map((item) => item.id),
  );
  return dtos(db, rows, new Map(items.map((item) => [item.id, item.lineNo])));
}

/** Records (or re-records) a draft line's label. */
export async function check(
  context: AuthedContext,
  receiptId: string,
  itemId: string,
  body: z.output<typeof labelCheckBodySchema>,
): Promise<LabelCheckDto[]> {
  await db.transaction(async (tx) => {
    const receipt = await receiptsRepository.lockReceipt(tx, receiptId);
    if (!receipt || !isBranchVisible(context, receipt.branchId)) throw notFound("Goods receipt");
    if (receipt.status !== "draft") {
      throw new AppError("VALIDATION_FAILED", "Check the highlighted fields", [
        { path: "id", message: "Labels are checked before the receipt is posted" },
      ]);
    }
    const [line] = await tx
      .select({
        item: goodsReceiptItems,
        mrpPaisa: variants.mrpPaisa,
        pricePaisa: variants.pricePaisa,
        trackExpiry: products.trackExpiry,
        bstiLicenceNo: products.bstiLicenceNo,
        bfsaNo: products.bfsaNo,
        bfsaValidUntil: products.bfsaValidUntil,
      })
      .from(goodsReceiptItems)
      .innerJoin(variants, eq(variants.id, goodsReceiptItems.variantId))
      .innerJoin(products, eq(products.id, variants.productId))
      .where(eq(goodsReceiptItems.id, itemId));
    if (!line || line.item.goodsReceiptId !== receiptId) throw notFound("Receipt line");
    const minDaysToExpiry = await getSetting("purchasing.minDaysToExpiry", receipt.branchId, tx);
    const issues = labelIssues({
      label: body,
      product: line,
      today: businessDateOf(new Date()),
      minDaysToExpiry,
    });
    const values = {
      branchId: receipt.branchId,
      mrpPaisa: body.mrpPaisa,
      mfgDate: body.mfgDate,
      expiryDate: body.expiryDate,
      bstiNo: body.bstiNo,
      bfsaNo: body.bfsaNo,
      note: body.note,
      issues,
      checkedAt: new Date(),
      checkedBy: context.actor.id,
    };
    await tx
      .insert(goodsReceiptLabelChecks)
      .values({ goodsReceiptItemId: itemId, ...values })
      .onConflictDoUpdate({ target: goodsReceiptLabelChecks.goodsReceiptItemId, set: values });
    // What the label says is what the line carries (MRP for the shelf, expiry for the batch).
    await tx
      .update(goodsReceiptItems)
      .set({
        ...(body.mrpPaisa !== null ? { mrpPaisa: body.mrpPaisa } : {}),
        ...(body.expiryDate !== null ? { expiryDate: body.expiryDate } : {}),
      })
      .where(eq(goodsReceiptItems.id, itemId));
    await audit.record(tx, context, {
      action: "goods_receipt.label_checked",
      entityType: "goods_receipt",
      entityId: receiptId,
      branchId: receipt.branchId,
      after: { lineNo: line.item.lineNo, ...body, issues },
    });
  });
  return list(context, receiptId);
}

/**
 * Called by posting, inside its transaction, before stock moves: refuses what must not be
 * posted. Returns the lines to quarantine once posted.
 */
export async function assertPostable(
  tx: Tx,
  receipt: { readonly id: string; readonly branchId: string },
  items: readonly { readonly id: string; readonly lineNo: number }[],
): Promise<{ itemId: string; reason: string }[]> {
  const [required, onFailure, checks] = await Promise.all([
    getSetting("purchasing.labelCheckRequired", receipt.branchId, tx),
    getSetting("purchasing.labelNonCompliance", receipt.branchId, tx),
    checksOfItems(
      tx,
      items.map((item) => item.id),
    ),
  ]);
  const byItem = new Map(checks.map((row) => [row.goodsReceiptItemId, row]));
  if (required) {
    const unchecked = items.filter((item) => !byItem.has(item.id)).map((item) => item.lineNo);
    if (unchecked.length > 0) {
      throw ruleError(
        BUSINESS_RULES.LABEL_CHECK,
        `Check the label of line ${unchecked.join(", ")} first`,
        { uncheckedLines: unchecked },
      );
    }
  }
  const failing = items.filter((item) => (byItem.get(item.id)?.issues.length ?? 0) > 0);
  if (failing.length === 0) return [];
  if (onFailure === "block") {
    throw ruleError(
      BUSINESS_RULES.LABEL_CHECK,
      `The label of line ${failing.map((item) => item.lineNo).join(", ")} is not compliant`,
      {
        nonCompliantLines: failing.map((item) => ({
          lineNo: item.lineNo,
          issues: byItem.get(item.id)?.issues ?? [],
        })),
      },
    );
  }
  return failing.map((item) => ({
    itemId: item.id,
    reason: `Label: ${(byItem.get(item.id)?.issues ?? [])
      .map((issue) => LABEL_ISSUE_LABELS[issue as LabelIssue])
      .join("; ")}`,
  }));
}

/** After posting: the non-compliant lines go to quarantine (WMS-09), in the same transaction. */
export async function quarantineFailing(
  tx: Tx,
  context: AuthedContext,
  lines: readonly { itemId: string; reason: string }[],
): Promise<void> {
  for (const line of lines) {
    const [item] = await tx
      .select({ qty: goodsReceiptItems.qtyMilli, free: goodsReceiptItems.freeQtyMilli })
      .from(goodsReceiptItems)
      .where(eq(goodsReceiptItems.id, line.itemId));
    if (!item) continue;
    await recordQualityCheck(tx, context, {
      id: newId(),
      itemId: line.itemId,
      result: "quarantine",
      qtyMilli: item.qty + item.free,
      reason: line.reason,
    });
  }
}

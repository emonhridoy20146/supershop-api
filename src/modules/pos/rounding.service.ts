/**
 * POS-27 (D-195): the rounding ledger. Each sale or return writes its cash rounding here, and each
 * piece of change kept for a customer (wallet or points), in the document's own transaction; the
 * rows are append-only. Read by cashier-report users per branch and shift.
 */
import type {
  RoundingEntryDto,
  RoundingSummaryDto,
  roundingLedgerQuerySchema,
} from "@supershop/shared";
import type { z } from "zod";
import { db, type Tx } from "../../db/client";
import { pageWindow } from "../../lib/pagination";
import type { AuthedContext } from "../../lib/request-context";
import { assertBranchInScope } from "../inventory/scope";
import { num } from "../reports/report-kit";
import * as repository from "./rounding.repository";
import type { RoundingInsert } from "./rounding.repository";

export async function record(tx: Tx, rows: readonly RoundingInsert[]): Promise<void> {
  await repository.insertEntries(tx, rows);
}

function filtersOf(
  context: AuthedContext,
  query: z.output<typeof roundingLedgerQuerySchema>,
): repository.RoundingFilters {
  if (query.branchId) assertBranchInScope(context, query.branchId);
  return {
    from: query.from,
    to: query.to,
    branchId: query.branchId,
    shiftId: query.shiftId,
    kind: query.kind,
    branchIds: context.actor.branchIds === "all" ? "all" : [...context.actor.branchIds],
  };
}

export async function list(
  context: AuthedContext,
  query: z.output<typeof roundingLedgerQuerySchema>,
): Promise<{ rows: RoundingEntryDto[]; total: number; summary: RoundingSummaryDto[] }> {
  const filters = filtersOf(context, query);
  const [page, summary] = await Promise.all([
    repository.listEntries(db, filters, { ...pageWindow(query), direction: query.sort.direction }),
    repository.summaryOf(db, filters),
  ]);
  return {
    rows: page.rows.map(({ entry, branch, invoiceNo, customer }) => ({
      id: entry.id,
      kind: entry.kind,
      businessDate: entry.businessDate,
      branch,
      shiftId: entry.shiftId,
      sale: entry.saleId && invoiceNo ? { id: entry.saleId, invoiceNo } : null,
      saleReturnId: entry.saleReturnId,
      customer: customer?.id ? customer : null,
      amountPaisa: entry.amountPaisa,
      points: entry.points,
      createdAt: entry.createdAt.toISOString(),
    })),
    total: page.total,
    summary: summary.map((row) => ({
      kind: row.kind,
      count: row.count,
      amountPaisa: num(row.amountPaisa),
      points: row.points,
    })),
  };
}

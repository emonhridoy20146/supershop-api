/**
 * Tax compliance (task 6.E5, D-150).
 *
 * - FIN-18: the quarterly withholding return — every VDS or TDS amount withheld in a quarter of
 *   the fiscal year, with certificate, deposit and challan, as JSON or a spreadsheet.
 * - FIN-20: advance tax a supplier collected from the business on its bill. It is owed to the
 *   supplier with the goods (Dr advance tax / Cr accounts payable) and kept as an asset until it
 *   is adjusted against income tax payable in a return or assessment, never beyond its balance.
 */
import {
  BUSINESS_RULES,
  CONFLICT_REASONS,
  addPaisa,
  businessDateOf,
  fiscalQuarterRange,
  formatPercentBp,
  formatTakaPlain,
  paisa,
  subtractPaisa,
  type AdvanceTaxEntryDto,
  type AdvanceTaxSummaryDto,
  type WithholdingReturnDto,
  type adjustAdvanceTaxBodySchema,
  type advanceTaxListQuerySchema,
  type recordAdvanceTaxBodySchema,
  type withholdingReturnQuerySchema,
} from "@supershop/shared";
import { and, asc, desc, eq, gte, inArray, isNull, lte, sql } from "drizzle-orm";
import type { z } from "zod";
import { db, type DbOrTx, type Tx } from "../../db/client";
import { advanceTaxEntries, goodsReceipts, suppliers, withholdings } from "../../db/schema";
import { AppError, conflictError, notFound, ruleError } from "../../lib/errors";
import { pageWindow } from "../../lib/pagination";
import type { AuthedContext } from "../../lib/request-context";
import * as posting from "../accounting/posting.service";
import * as audit from "../audit/audit.service";
import { CONTENT_TYPES, writeXlsx } from "../imports/tabular";
import { assertBranchInScope, branchRefs } from "../inventory/scope";
import { supplierRefs, userRefs } from "../purchasing/common";
import * as supplierLedger from "../suppliers/supplier-ledger.service";

// Quarterly withholding return (FIN-18) -----------------------------------------------------------

export async function withholdingReturn(
  context: AuthedContext,
  query: z.output<typeof withholdingReturnQuerySchema>,
): Promise<WithholdingReturnDto> {
  const quarter = query.quarter as 1 | 2 | 3 | 4;
  const { from, to } = fiscalQuarterRange(query.fiscalYearStart, quarter);
  const scope = context.actor.branchIds;
  const rows =
    scope !== "all" && scope.size === 0
      ? []
      : await db
          .select({
            withholding: withholdings,
            supplier: {
              id: suppliers.id,
              name: suppliers.name,
              bin: suppliers.bin,
              tin: suppliers.tin,
            },
          })
          .from(withholdings)
          .innerJoin(suppliers, eq(suppliers.id, withholdings.supplierId))
          .where(
            and(
              eq(withholdings.type, query.type),
              gte(withholdings.businessDate, from),
              lte(withholdings.businessDate, to),
              isNull(withholdings.voidedAt),
              scope === "all" ? undefined : inArray(withholdings.branchId, [...scope]),
            ),
          )
          .orderBy(asc(withholdings.businessDate), asc(withholdings.certificateNo));
  const today = businessDateOf(new Date());
  const lines = rows.map(({ withholding: row, supplier }) => ({
    certificateNo: row.certificateNo,
    businessDate: row.businessDate,
    supplier,
    basePaisa: row.basePaisa,
    rateBp: row.rateBp,
    amountPaisa: row.amountPaisa,
    depositedOn: row.depositedOn,
    challanNo: row.challanNo,
    depositDueOn: row.depositDueOn,
    late: row.depositedOn === null ? row.depositDueOn < today : row.depositedOn > row.depositDueOn,
  }));
  const total = (pick: (line: (typeof lines)[number]) => number) =>
    addPaisa(paisa(0), ...lines.map((line) => paisa(pick(line))));
  const amount = total((line) => line.amountPaisa);
  const deposited = total((line) => (line.depositedOn === null ? 0 : line.amountPaisa));
  return {
    type: query.type,
    fiscalYearStart: query.fiscalYearStart,
    quarter,
    from,
    to,
    rows: lines,
    totals: {
      basePaisa: total((line) => line.basePaisa),
      amountPaisa: amount,
      depositedPaisa: deposited,
      undepositedPaisa: subtractPaisa(amount, deposited),
      lateCount: lines.filter((line) => line.late).length,
    },
  };
}

export async function exportWithholdingReturn(
  context: AuthedContext,
  query: z.output<typeof withholdingReturnQuerySchema>,
): Promise<{ bytes: Buffer; contentType: string; fileName: string }> {
  const data = await withholdingReturn(context, query);
  const fileName = `${data.type}-return-${data.fiscalYearStart}-Q${data.quarter}.${query.format}`;
  if (query.format === "json") {
    return {
      bytes: Buffer.from(JSON.stringify(data, null, 2)),
      contentType: "application/json",
      fileName,
    };
  }
  const money = (amount: number) => formatTakaPlain(paisa(amount));
  const rows: string[][] = data.rows.map((row) => [
    row.certificateNo ?? "",
    row.businessDate,
    row.supplier.name,
    row.supplier.bin ?? "",
    row.supplier.tin ?? "",
    money(row.basePaisa),
    formatPercentBp(row.rateBp),
    money(row.amountPaisa),
    row.depositDueOn,
    row.depositedOn ?? "",
    row.challanNo ?? "",
    row.late ? "Late" : "",
  ]);
  rows.push([
    "Total",
    "",
    "",
    "",
    "",
    money(data.totals.basePaisa),
    "",
    money(data.totals.amountPaisa),
    "",
    "",
    "",
    String(data.totals.lateCount),
  ]);
  const bytes = await writeXlsx([
    {
      name: `${data.type.toUpperCase()} Q${data.quarter}`,
      header: [
        "Certificate",
        "Date",
        "Supplier",
        "BIN",
        "TIN",
        "Base",
        "Rate",
        "Withheld",
        "Deposit due",
        "Deposited on",
        "Challan",
        "Late",
      ],
      rows,
    },
  ]);
  return { bytes, contentType: CONTENT_TYPES.xlsx, fileName };
}

// Advance tax (FIN-20) ----------------------------------------------------------------------------

type EntryRow = typeof advanceTaxEntries.$inferSelect;

function invalid(path: string, message: string): AppError {
  return new AppError("VALIDATION_FAILED", "Check the highlighted fields", [{ path, message }]);
}

async function dtos(database: DbOrTx, rows: readonly EntryRow[]): Promise<AdvanceTaxEntryDto[]> {
  const [supplierMap, branches, users] = await Promise.all([
    supplierRefs(
      database,
      rows.flatMap((row) => (row.supplierId ? [row.supplierId] : [])),
    ),
    branchRefs(
      database,
      rows.flatMap((row) => (row.branchId ? [row.branchId] : [])),
    ),
    userRefs(
      database,
      rows.map((row) => row.createdBy),
    ),
  ]);
  return rows.map((row) => ({
    id: row.id,
    kind: row.kind,
    businessDate: row.businessDate,
    supplier: row.supplierId ? (supplierMap.get(row.supplierId) ?? null) : null,
    branch: row.branchId ? (branches.get(row.branchId) ?? null) : null,
    goodsReceiptId: row.goodsReceiptId,
    amountPaisa: row.amountPaisa,
    reference: row.reference,
    note: row.note,
    journalEntryId: row.journalEntryId,
    createdAt: row.createdAt.toISOString(),
    createdBy: users(row.createdBy),
  }));
}

async function balance(database: DbOrTx): Promise<AdvanceTaxSummaryDto> {
  const rows = await database
    .select({
      kind: advanceTaxEntries.kind,
      total: sql<string>`coalesce(sum(${advanceTaxEntries.amountPaisa}), 0)`,
    })
    .from(advanceTaxEntries)
    .groupBy(advanceTaxEntries.kind);
  const of = (kind: string) => paisa(Number(rows.find((row) => row.kind === kind)?.total ?? 0));
  const collected = of("collected");
  const adjusted = of("adjusted");
  return {
    collectedPaisa: collected,
    adjustedPaisa: adjusted,
    balancePaisa: subtractPaisa(collected, adjusted),
  };
}

/** Advance tax is a business-wide asset: only a user who sees every branch adjusts or sums it. */
function assertAllBranches(context: AuthedContext): void {
  if (context.actor.branchIds !== "all") {
    throw new AppError("FORBIDDEN", "Advance tax is adjusted by a user who sees every branch");
  }
}

export async function summary(context: AuthedContext): Promise<AdvanceTaxSummaryDto> {
  assertAllBranches(context);
  return balance(db);
}

export async function list(
  context: AuthedContext,
  query: z.output<typeof advanceTaxListQuerySchema>,
): Promise<{ rows: AdvanceTaxEntryDto[]; total: number }> {
  const scope = context.actor.branchIds;
  // A branch-scoped user sees the collections of their branches; adjustments are business-wide.
  const where = and(
    scope === "all"
      ? undefined
      : scope.size === 0
        ? sql`false`
        : inArray(advanceTaxEntries.branchId, [...scope]),
    query.kind ? eq(advanceTaxEntries.kind, query.kind) : undefined,
    query.supplierId ? eq(advanceTaxEntries.supplierId, query.supplierId) : undefined,
    query.from ? gte(advanceTaxEntries.businessDate, query.from) : undefined,
    query.to ? lte(advanceTaxEntries.businessDate, query.to) : undefined,
  );
  const { limit, offset } = pageWindow(query);
  const order =
    query.sort.direction === "asc"
      ? [asc(advanceTaxEntries.businessDate), asc(advanceTaxEntries.createdAt)]
      : [desc(advanceTaxEntries.businessDate), desc(advanceTaxEntries.createdAt)];
  const [rows, [count]] = await Promise.all([
    db
      .select()
      .from(advanceTaxEntries)
      .where(where)
      .orderBy(...order)
      .limit(limit)
      .offset(offset),
    db
      .select({ total: sql<number>`count(*)::int` })
      .from(advanceTaxEntries)
      .where(where),
  ]);
  return { rows: await dtos(db, rows), total: count?.total ?? 0 };
}

async function existing(id: string): Promise<EntryRow | undefined> {
  const [row] = await db.select().from(advanceTaxEntries).where(eq(advanceTaxEntries.id, id));
  return row;
}

async function lockAdvanceTax(tx: Tx): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext('supershop.advance-tax'))`);
}

/** Records advance tax a supplier charged (idempotent on `id`). */
export async function record(
  context: AuthedContext,
  body: z.output<typeof recordAdvanceTaxBodySchema>,
): Promise<{ entry: AdvanceTaxEntryDto; created: boolean }> {
  const found = await existing(body.id);
  if (found) {
    if (
      found.kind !== "collected" ||
      found.supplierId !== body.supplierId ||
      found.amountPaisa !== body.amountPaisa
    ) {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "A different entry already has this id");
    }
    const [dto] = await dtos(db, [found]);
    if (!dto) throw notFound("Advance tax entry");
    return { entry: dto, created: false };
  }
  assertBranchInScope(context, body.branchId);
  const [supplier] = await db.select().from(suppliers).where(eq(suppliers.id, body.supplierId));
  if (!supplier) throw invalid("supplierId", "Choose a supplier");
  if (body.goodsReceiptId) {
    const [receipt] = await db
      .select({ supplierId: goodsReceipts.supplierId, branchId: goodsReceipts.branchId })
      .from(goodsReceipts)
      .where(eq(goodsReceipts.id, body.goodsReceiptId));
    if (!receipt || receipt.supplierId !== supplier.id || receipt.branchId !== body.branchId) {
      throw invalid("goodsReceiptId", "Choose a receipt from this supplier at this branch");
    }
  }
  const businessDate = body.businessDate ?? businessDateOf(new Date());
  const memo = `Advance tax collected by ${supplier.name} (${body.reference})`;
  await db.transaction(async (tx) => {
    const journalEntryId = await posting.post(tx, context, {
      sourceType: "advance_tax",
      sourceId: body.id,
      businessDate,
      branchId: body.branchId,
      memo,
      lines: [
        { account: "advance_tax", debitPaisa: body.amountPaisa },
        { account: "accounts_payable", creditPaisa: body.amountPaisa },
      ],
    });
    await supplierLedger.post(tx, context, {
      supplierId: supplier.id,
      branchId: body.branchId,
      businessDate,
      type: "advance_tax",
      refType: "advance_tax",
      refId: body.id,
      creditPaisa: paisa(body.amountPaisa),
      note: memo,
    });
    await tx.insert(advanceTaxEntries).values({
      id: body.id,
      kind: "collected",
      businessDate,
      supplierId: supplier.id,
      branchId: body.branchId,
      goodsReceiptId: body.goodsReceiptId,
      amountPaisa: body.amountPaisa,
      reference: body.reference,
      note: body.note,
      journalEntryId,
      createdBy: context.actor.id,
    });
    await audit.record(tx, context, {
      action: "advance_tax.recorded",
      entityType: "advance_tax",
      entityId: body.id,
      branchId: body.branchId,
      after: { ...body, businessDate },
    });
  });
  const row = await existing(body.id);
  const [dto] = row ? await dtos(db, [row]) : [];
  if (!dto) throw notFound("Advance tax entry");
  return { entry: dto, created: true };
}

/** Adjusts advance tax against income tax payable, never beyond what is left (idempotent). */
export async function adjust(
  context: AuthedContext,
  body: z.output<typeof adjustAdvanceTaxBodySchema>,
): Promise<{ entry: AdvanceTaxEntryDto; created: boolean }> {
  assertAllBranches(context);
  const found = await existing(body.id);
  if (found) {
    if (found.kind !== "adjusted" || found.amountPaisa !== body.amountPaisa) {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "A different entry already has this id");
    }
    const [dto] = await dtos(db, [found]);
    if (!dto) throw notFound("Advance tax entry");
    return { entry: dto, created: false };
  }
  const businessDate = body.businessDate ?? businessDateOf(new Date());
  await db.transaction(async (tx) => {
    await lockAdvanceTax(tx);
    const { balancePaisa } = await balance(tx);
    if (body.amountPaisa > balancePaisa) {
      throw ruleError(
        BUSINESS_RULES.ADVANCE_TAX_EXCEEDED,
        "That is more advance tax than is left to adjust",
        { balancePaisa },
      );
    }
    const journalEntryId = await posting.post(tx, context, {
      sourceType: "advance_tax",
      sourceId: body.id,
      businessDate,
      branchId: null,
      memo: `Advance tax adjusted (${body.reference})`,
      lines: [
        { account: "income_tax_payable", debitPaisa: body.amountPaisa },
        { account: "advance_tax", creditPaisa: body.amountPaisa },
      ],
    });
    await tx.insert(advanceTaxEntries).values({
      id: body.id,
      kind: "adjusted",
      businessDate,
      amountPaisa: body.amountPaisa,
      reference: body.reference,
      note: body.note,
      journalEntryId,
      createdBy: context.actor.id,
    });
    await audit.record(tx, context, {
      action: "advance_tax.adjusted",
      entityType: "advance_tax",
      entityId: body.id,
      branchId: null,
      after: { ...body, businessDate },
    });
  });
  const row = await existing(body.id);
  const [dto] = row ? await dtos(db, [row]) : [];
  if (!dto) throw notFound("Advance tax entry");
  return { entry: dto, created: true };
}

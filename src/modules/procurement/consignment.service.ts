/**
 * Consignment stock and settlement (SRM-09, D-137).
 *
 * A consignment supplier's goods come in through a goods receipt as consignment batches: they
 * are carried in inventory against "consignment goods payable" (2150), not owed on the supplier
 * ledger. What is used up of them — sold net of sales returns, adjusted or counted away,
 * destroyed, repacked — becomes owed to the supplier: a settlement moves that value from 2150 to
 * accounts payable and credits the supplier ledger, at each batch's cost. Unsold goods go back
 * by purchase return against 2150.
 */
import {
  BUSINESS_RULES,
  addBusinessDays,
  addPaisa,
  subtractPaisa,
  businessDateOf,
  divRoundHalfUp,
  percentOf,
  lineAmount,
  milliQty,
  paisa,
  type ConsignmentLineDto,
  type ConsignmentPendingDto,
  type ConsignmentSettlementDto,
  type ConsignmentStockRowDto,
  type consignmentPendingQuerySchema,
  type consignmentSettlementListQuerySchema,
  type consignmentStockQuerySchema,
  type createConsignmentSettlementBodySchema,
} from "@supershop/shared";
import type { z } from "zod";
import { db, type DbOrTx } from "../../db/client";
import { AppError, notFound, ruleError } from "../../lib/errors";
import { newId } from "../../lib/ids";
import type { AuthedContext } from "../../lib/request-context";
import * as posting from "../accounting/posting.service";
import * as audit from "../audit/audit.service";
import { idTaken } from "../inventory/doc-support";
import { assertBranchInScope, branchRefs, isBranchVisible, lineVariants } from "../inventory/scope";
import { issueNumber } from "../org/number-series.service";
import { sumPaisa, supplierRefs, userRefs } from "../purchasing/common";
import { getSetting } from "../org/settings.service";
import * as supplierLedger from "../suppliers/supplier-ledger.service";
import * as suppliersRepository from "../suppliers/suppliers.repository";
import * as repository from "./consignment.repository";
import type { ConsignmentSettlementRow } from "./consignment.repository";

const REF_TYPE = "consignment_settlement";

interface Movement {
  readonly id: string;
  readonly createdAt: Date;
  readonly variantId: string;
  readonly qtyMilli: number;
  readonly costPaisa: number;
  readonly businessDate: string;
  /** The stock movement type; losses (adjustments, counts, destructions) may be the supplier's. */
  readonly type?: string;
}

interface Summary {
  readonly variantId: string;
  readonly soldMilli: number;
  /** Billed to us: what was used up, less the losses the supplier bears. */
  readonly amountPaisa: number;
  readonly costPaisa: number;
  readonly lostMilli: number;
  readonly supplierBornePaisa: number;
  readonly movements: readonly Movement[];
}

/** D-159 (Q-SRM2): movements that are losses rather than sales or use. */
const LOSS_TYPES: ReadonlySet<string> = new Set(["adjustment", "count", "destruction"]);

/**
 * Per SKU: units used up (outgoing movements count, sales returns and gains give back) and their
 * value at each batch's cost. A SKU whose net is not positive waits for a later settlement. The
 * supplier's share (`supplierShareBp`) of the net losses is not billed (D-159, Q-SRM2).
 */
export function summarise(movements: readonly Movement[], supplierShareBp = 0): Summary[] {
  const bySku = new Map<string, Movement[]>();
  for (const movement of movements) {
    const list = bySku.get(movement.variantId) ?? [];
    list.push(movement);
    bySku.set(movement.variantId, list);
  }
  const summaries: Summary[] = [];
  for (const [variantId, list] of bySku) {
    let soldMilli = 0;
    let lostMilli = 0;
    let used = paisa(0);
    let givenBack = paisa(0);
    let lossUsed = paisa(0);
    let lossBack = paisa(0);
    for (const movement of list) {
      const value = lineAmount(paisa(movement.costPaisa), milliQty(Math.abs(movement.qtyMilli)));
      const loss = movement.type !== undefined && LOSS_TYPES.has(movement.type);
      soldMilli -= movement.qtyMilli;
      if (loss) lostMilli -= movement.qtyMilli;
      if (movement.qtyMilli < 0) {
        used = addPaisa(used, value);
        if (loss) lossUsed = addPaisa(lossUsed, value);
      } else {
        givenBack = addPaisa(givenBack, value);
        if (loss) lossBack = addPaisa(lossBack, value);
      }
    }
    if (soldMilli <= 0 || used <= givenBack) continue;
    // Positive here, so the subtraction cannot go below zero.
    const net = subtractPaisa(used, givenBack);
    const lossNet = lossUsed > lossBack ? subtractPaisa(lossUsed, lossBack) : paisa(0);
    const supplierBornePaisa = Math.min(
      supplierShareBp > 0 ? percentOf(lossNet, supplierShareBp) : 0,
      net,
    );
    const costPaisa = Number(divRoundHalfUp(BigInt(net) * 1000n, BigInt(soldMilli)));
    summaries.push({
      variantId,
      soldMilli,
      amountPaisa: net - supplierBornePaisa,
      costPaisa,
      lostMilli: Math.max(lostMilli, 0),
      supplierBornePaisa,
      movements: list,
    });
  }
  return summaries;
}

/** The supplier's share of losses under its consignment terms (D-159, Q-SRM2). */
export function supplierShareBp(supplier: {
  readonly consignmentShrinkageBearer: string;
  readonly consignmentSupplierShareBp: number;
}): number {
  if (supplier.consignmentShrinkageBearer === "supplier") return 10_000;
  if (supplier.consignmentShrinkageBearer === "shared") return supplier.consignmentSupplierShareBp;
  return 0;
}

async function lineDtos(
  database: DbOrTx,
  lines: readonly {
    variantId: string;
    soldMilli: number;
    costPaisa: number;
    amountPaisa: number;
    lostMilli: number;
    supplierBornePaisa: number;
  }[],
): Promise<ConsignmentLineDto[]> {
  const variants = await lineVariants(
    database,
    lines.map((line) => line.variantId),
  );
  return lines
    .flatMap((line) => {
      const variant = variants.get(line.variantId);
      return variant
        ? [
            {
              variant,
              soldMilli: line.soldMilli,
              costPaisa: line.costPaisa,
              amountPaisa: line.amountPaisa,
              lostMilli: line.lostMilli,
              supplierBornePaisa: line.supplierBornePaisa,
            },
          ]
        : [];
    })
    .sort((a, b) => a.variant.sku.localeCompare(b.variant.sku));
}

/** Builds settlement DTOs; `database` must be able to read the settlements' items. */
export async function settlementDtos(
  database: DbOrTx,
  rows: readonly ConsignmentSettlementRow[],
): Promise<ConsignmentSettlementDto[]> {
  const [items, suppliers, branches, user] = await Promise.all([
    repository.settlementItems(
      database,
      rows.map((row) => row.id),
    ),
    supplierRefs(
      database,
      rows.map((row) => row.supplierId),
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
  const result: ConsignmentSettlementDto[] = [];
  for (const row of rows) {
    const supplier = suppliers.get(row.supplierId);
    const branch = branches.get(row.branchId);
    const createdBy = user(row.createdBy);
    if (!supplier || !branch || !createdBy) throw notFound("Consignment settlement");
    result.push({
      id: row.id,
      number: row.number,
      supplier,
      branch,
      periodFrom: row.periodFrom,
      periodTo: row.periodTo,
      amountPaisa: row.amountPaisa,
      note: row.note,
      supplierBornePaisa: row.supplierBornePaisa,
      mushak:
        row.mushakNo !== null && row.mushakDate !== null
          ? {
              no: row.mushakNo,
              date: row.mushakDate,
              bin: row.mushakBin,
              vatPaisa: row.vatPaisa,
              vatClaimable: row.vatClaimable,
            }
          : null,
      lines: await lineDtos(
        database,
        items.filter((item) => item.settlementId === row.id),
      ),
      journalEntryId: row.journalEntryId,
      createdAt: row.createdAt.toISOString(),
      createdBy,
    });
  }
  return result;
}

async function settlementDto(row: ConsignmentSettlementRow): Promise<ConsignmentSettlementDto> {
  const [dto] = await settlementDtos(db, [row]);
  if (!dto) throw notFound("Consignment settlement");
  return dto;
}

/** Goods of consignment suppliers held, per supplier, branch and SKU, at the batches' costs. */
export async function stock(
  context: AuthedContext,
  query: z.output<typeof consignmentStockQuerySchema>,
): Promise<ConsignmentStockRowDto[]> {
  if (query.branchId) assertBranchInScope(context, query.branchId);
  const batches = await repository.heldBatches(db, {
    scope: context.actor.branchIds,
    supplierId: query.supplierId,
    branchId: query.branchId,
  });
  const groups = new Map<
    string,
    { supplierId: string; branchId: string; variantId: string; qty: number; value: number }
  >();
  for (const batch of batches) {
    const key = `${batch.supplierId}:${batch.branchId}:${batch.variantId}`;
    const group = groups.get(key) ?? {
      supplierId: batch.supplierId,
      branchId: batch.branchId,
      variantId: batch.variantId,
      qty: 0,
      value: 0,
    };
    group.qty += batch.qtyMilli;
    group.value = addPaisa(
      paisa(group.value),
      lineAmount(paisa(batch.costPaisa), milliQty(batch.qtyMilli)),
    );
    groups.set(key, group);
  }
  const list = [...groups.values()];
  const [suppliers, branches, variants] = await Promise.all([
    supplierRefs(
      db,
      list.map((group) => group.supplierId),
    ),
    branchRefs(
      db,
      list.map((group) => group.branchId),
    ),
    lineVariants(
      db,
      list.map((group) => group.variantId),
    ),
  ]);
  return list
    .flatMap((group) => {
      const supplier = suppliers.get(group.supplierId);
      const branch = branches.get(group.branchId);
      const variant = variants.get(group.variantId);
      return supplier && branch && variant
        ? [{ supplier, branch, variant, onHandMilli: group.qty, valuePaisa: group.value }]
        : [];
    })
    .sort(
      (a, b) =>
        a.supplier.name.localeCompare(b.supplier.name) ||
        a.branch.code.localeCompare(b.branch.code) ||
        a.variant.sku.localeCompare(b.variant.sku),
    );
}

function assertNotFuture(day: string, today: string): void {
  if (day > today) {
    throw new AppError("VALIDATION_FAILED", "Check the highlighted fields", [
      { path: "periodTo", message: "A settlement cannot cover days that have not happened yet" },
    ]);
  }
}

/** SRM-09: the sale-triggered liability not settled yet, up to a day. */
export async function pending(
  context: AuthedContext,
  query: z.output<typeof consignmentPendingQuerySchema>,
): Promise<ConsignmentPendingDto> {
  assertBranchInScope(context, query.branchId);
  const today = businessDateOf(new Date());
  const through = query.through ?? today;
  const supplier = (await supplierRefs(db, [query.supplierId])).get(query.supplierId);
  const branch = (await branchRefs(db, [query.branchId])).get(query.branchId);
  if (!supplier) throw notFound("Supplier");
  if (!branch) throw notFound("Branch");
  const last = await repository.lastSettlement(db, query.supplierId, query.branchId);
  const terms = await suppliersRepository.findSupplier(db, query.supplierId);
  const summaries = summarise(
    await repository.unsettledMovements(db, {
      supplierId: query.supplierId,
      branchId: query.branchId,
      through,
    }),
    terms ? supplierShareBp(terms) : 0,
  );
  return {
    supplier,
    branch,
    periodFrom: last ? addBusinessDays(last.periodTo, 1) : null,
    periodTo: through,
    lines: await lineDtos(db, summaries),
    amountPaisa: sumPaisa(summaries.map((line) => line.amountPaisa)),
  };
}

/**
 * Settles what was used up of a supplier's goods at a branch up to a day: one bill on the
 * supplier ledger, 2150 → accounts payable in the books. Idempotent on `id`.
 */
export async function settle(
  context: AuthedContext,
  body: z.output<typeof createConsignmentSettlementBodySchema>,
): Promise<{ settlement: ConsignmentSettlementDto; created: boolean }> {
  const existing = await repository.findSettlement(db, body.id);
  if (existing) {
    if (!isBranchVisible(context, existing.branchId)) throw idTaken();
    return { settlement: await settlementDto(existing), created: false };
  }
  assertBranchInScope(context, body.branchId);
  const today = businessDateOf(new Date());
  const periodTo = body.periodTo ?? today;
  assertNotFuture(periodTo, today);
  await db.transaction(async (tx) => {
    // One settlement at a time per supplier: the supplier row is the lock.
    const supplier = await suppliersRepository.lockSupplier(tx, body.supplierId);
    if (!supplier) throw notFound("Supplier");
    const last = await repository.lastSettlement(tx, body.supplierId, body.branchId);
    if (last && periodTo <= last.periodTo) {
      throw ruleError(
        BUSINESS_RULES.CONSIGNMENT_PERIOD,
        `${supplier.name} is already settled up to ${last.periodTo}`,
        { lastPeriodTo: last.periodTo },
      );
    }
    const movements = await repository.unsettledMovements(tx, {
      supplierId: body.supplierId,
      branchId: body.branchId,
      through: periodTo,
    });
    const summaries = summarise(movements, supplierShareBp(supplier));
    if (summaries.length === 0) {
      throw ruleError(
        BUSINESS_RULES.NOTHING_TO_SETTLE,
        `Nothing of ${supplier.name}'s goods was sold or used up to ${periodTo}`,
        { periodTo },
      );
    }
    const amountPaisa = sumPaisa(summaries.map((line) => line.amountPaisa));
    const supplierBornePaisa = sumPaisa(summaries.map((line) => line.supplierBornePaisa));
    // D-159 (Q-SRM2): the supplier's Mushak-6.3; its VAT is input VAT when recoverable with a BIN.
    const mushakBin = body.mushak ? (body.mushak.bin ?? supplier.bin) : null;
    const vatPaisa = body.mushak?.vatPaisa ?? 0;
    const vatClaimable =
      vatPaisa > 0 &&
      mushakBin !== null &&
      (await getSetting("purchasing.inputVatRecoverable", undefined, tx));
    const settled = summaries.flatMap((line) => line.movements);
    const earliest = settled.reduce(
      (day, movement) => (movement.businessDate < day ? movement.businessDate : day),
      periodTo,
    );
    const periodFrom = last ? addBusinessDays(last.periodTo, 1) : earliest;
    const number = await issueNumber(tx, {
      branchId: body.branchId,
      docType: "consignment_settlement",
      businessDate: today,
    });
    const journalEntryId = await posting.post(tx, context, {
      sourceType: REF_TYPE,
      sourceId: body.id,
      businessDate: today,
      branchId: body.branchId,
      memo: `Consignment settlement ${number}`,
      lines: [
        {
          account: "consignment_payable",
          debitPaisa: addPaisa(paisa(amountPaisa), paisa(supplierBornePaisa)),
        },
        { account: vatClaimable ? "input_vat" : "cogs", debitPaisa: vatPaisa },
        { account: "accounts_payable", creditPaisa: addPaisa(paisa(amountPaisa), paisa(vatPaisa)) },
        { account: "shrinkage", creditPaisa: supplierBornePaisa, memo: "Borne by the supplier" },
      ],
    });
    // All of it borne by the supplier: nothing is billed.
    if (addPaisa(paisa(amountPaisa), paisa(vatPaisa)) > 0) {
      await supplierLedger.post(tx, context, {
        supplierId: body.supplierId,
        branchId: body.branchId,
        businessDate: today,
        type: "consignment",
        refType: REF_TYPE,
        refId: body.id,
        creditPaisa: addPaisa(amountPaisa, paisa(vatPaisa)),
        note: `Consignment sales ${periodFrom} to ${periodTo}`,
      });
    }
    await repository.insertSettlement(
      tx,
      {
        id: body.id,
        number,
        supplierId: body.supplierId,
        branchId: body.branchId,
        periodFrom,
        periodTo,
        amountPaisa,
        note: body.note,
        supplierBornePaisa,
        mushakNo: body.mushak?.no ?? null,
        mushakDate: body.mushak?.date ?? null,
        mushakBin,
        vatPaisa,
        vatClaimable,
        journalEntryId,
        createdBy: context.actor.id,
      },
      summaries.map((line) => ({
        id: newId(),
        settlementId: body.id,
        variantId: line.variantId,
        soldMilli: line.soldMilli,
        costPaisa: line.costPaisa,
        amountPaisa: line.amountPaisa,
        lostMilli: line.lostMilli,
        supplierBornePaisa: line.supplierBornePaisa,
      })),
      settled.map((movement) => ({
        id: newId(),
        settlementId: body.id,
        movementId: movement.id,
        movementCreatedAt: movement.createdAt,
      })),
    );
    await audit.record(tx, context, {
      action: "consignment_settlement.posted",
      entityType: "consignment_settlement",
      entityId: body.id,
      branchId: body.branchId,
      after: {
        number,
        supplierId: body.supplierId,
        periodFrom,
        periodTo,
        amountPaisa,
        lines: summaries.length,
        movements: settled.length,
      },
      reason: body.note,
    });
  });
  const row = await repository.findSettlement(db, body.id);
  if (!row) throw notFound("Consignment settlement");
  return { settlement: await settlementDto(row), created: true };
}

export async function list(
  context: AuthedContext,
  query: z.output<typeof consignmentSettlementListQuerySchema>,
): Promise<{ rows: ConsignmentSettlementDto[]; total: number }> {
  if (query.branchId) assertBranchInScope(context, query.branchId);
  const { page, pageSize, sort, ...filters } = query;
  const result = await repository.listSettlements(
    db,
    { ...filters, scope: context.actor.branchIds },
    { page, pageSize, sort },
  );
  return { rows: await settlementDtos(db, result.rows), total: result.total };
}

export async function get(context: AuthedContext, id: string): Promise<ConsignmentSettlementDto> {
  const row = await repository.findSettlement(db, id);
  if (!row || !isBranchVisible(context, row.branchId)) throw notFound("Consignment settlement");
  return settlementDto(row);
}

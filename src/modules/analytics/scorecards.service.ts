/**
 * Scorecards (task 7.14, D-177): suppliers (SRM-06), warehouses (WMS-12) and staff (HRM-12).
 * Rates are basis points, worked out in integers; the supplier score weighs its measures by the
 * `purchasing.supplierScoreWeights` setting.
 */
import {
  addBusinessDays,
  businessDateOf,
  divRoundHalfUp,
  type StaffPerformanceRowDto,
  type staffPerformanceQuerySchema,
  type SupplierScorecardRowDto,
  type supplierScorecardQuerySchema,
  type SupplierScoreWeights,
  type WarehouseScorecardRowDto,
  type warehouseScorecardQuerySchema,
} from "@supershop/shared";
import type { z } from "zod";
import { db, type DbOrTx } from "../../db/client";
import { reportDb } from "../../db/replica";
import type { AuthedContext } from "../../lib/request-context";
import { assertBranchInScope } from "../inventory/scope";
import { getSetting } from "../org/settings.service";
import { listBranchScope } from "../purchasing/common";
import { num, type SqlRow } from "../reports/report-kit";
import * as repo from "./scorecards.repository";

const BP = 10_000;
const BP_BIG = 10_000n;
const ZERO = 0n;
const MINUTES_PER_HOUR = 60;
/** A 10 % reject or claim rate takes the quality or claims part of the score to zero. */
const RATE_ZERO_AT_BP = 1000;
const SCORE_MAX = 100;

type Branches = readonly string[] | "all";

const today = () => businessDateOf(new Date());

export function branchesOf(context: AuthedContext, branchId: string | undefined): Branches {
  if (branchId) assertBranchInScope(context, branchId);
  return listBranchScope(context, branchId);
}

function ratioBp(part: number, whole: number): number | null {
  if (whole === 0) return null;
  return Number(divRoundHalfUp(BigInt(part) * BP_BIG, BigInt(whole)));
}

const perUnit = (amount: number, units: number, scale: number): number | null =>
  units === 0 ? null : Number(divRoundHalfUp(BigInt(amount) * BigInt(scale), BigInt(units)));

/** 100 % at no rejects or claims, falling to 0 at `RATE_ZERO_AT_BP`. */
function inverseRate(rateBp: number | null): number | null {
  if (rateBp === null) return null;
  return Math.max(
    0,
    BP - Math.min(BP, Number(divRoundHalfUp(BigInt(rateBp) * BP_BIG, BigInt(RATE_ZERO_AT_BP)))),
  );
}

// SRM-06 -----------------------------------------------------------------------------------------

/** The weighted average of the parts a supplier has, as 0–100. */
export function supplierScore(
  parts: Readonly<Record<keyof SupplierScoreWeights, number | null>>,
  weights: SupplierScoreWeights,
): number | null {
  const present = (Object.keys(weights) as (keyof SupplierScoreWeights)[]).flatMap((key) => {
    const value = parts[key];
    return value === null || weights[key] === 0 ? [] : [{ value, weight: weights[key] }];
  });
  const weight = present.reduce((sum, part) => sum + part.weight, 0);
  if (weight === 0) return null;
  const total = present.reduce((sum, part) => sum + BigInt(part.value) * BigInt(part.weight), ZERO);
  return Number(divRoundHalfUp(total * BigInt(SCORE_MAX), BigInt(weight) * BP_BIG));
}

function supplierRow(row: SqlRow, weights: SupplierScoreWeights): SupplierScorecardRowDto {
  const due = num(row.due);
  const ordered = num(row.ordered);
  const purchases = num(row.purchases);
  const lines = num(row.lines);
  const changed = num(row.changed);
  const onTimeBp = ratioBp(num(row.on_time), due);
  const fillRateBp = ratioBp(num(row.received), ordered);
  const rejectBp = ratioBp(num(row.rejected), purchases);
  const priceStabilityBp = ratioBp(lines - changed, lines);
  const claimBp = ratioBp(num(row.claim_amount), purchases);
  return {
    supplier: { id: String(row.id), name: String(row.name) },
    ordersDue: due,
    ordersOnTime: num(row.on_time),
    onTimeBp,
    orderedMilli: ordered,
    receivedMilli: num(row.received),
    fillRateBp,
    purchasesPaisa: purchases,
    rejectedPaisa: num(row.rejected),
    rejectBp,
    receiptLines: lines,
    priceChangedLines: changed,
    priceStabilityBp,
    avgCostChangeBp: row.avg_change === null ? null : num(row.avg_change),
    claims: num(row.claims),
    claimPaisa: num(row.claim_amount),
    claimBp,
    score: supplierScore(
      {
        onTimeBp,
        fillRateBp,
        qualityBp: inverseRate(rejectBp),
        priceBp: priceStabilityBp,
        claimsBp: inverseRate(claimBp),
      },
      weights,
    ),
  };
}

/** Supplier rows for a period; orders count as due only once their expected day has passed. */
export async function supplierRows(
  input: {
    readonly from: string;
    readonly to: string;
    readonly branchIds: Branches;
    readonly supplierId: string | undefined;
  },
  /** SUP-15 (D-211): the supplier portal reads its own card inside `asSupplier()`. */
  database: DbOrTx = db,
): Promise<SupplierScorecardRowDto[]> {
  const yesterday = addBusinessDays(today(), -1);
  const weights = await getSetting("purchasing.supplierScoreWeights");
  const rows = await repo.supplierFacts(database, {
    ...input,
    dueThrough: input.to < yesterday ? input.to : yesterday,
  });
  return rows.map((row) => supplierRow(row, weights));
}

const SUPPLIER_SORT: Readonly<Record<string, (row: SupplierScorecardRowDto) => number | string>> = {
  score: (row) => row.score ?? -1,
  name: (row) => row.supplier.name,
  onTime: (row) => row.onTimeBp ?? -1,
  fillRate: (row) => row.fillRateBp ?? -1,
  purchases: (row) => row.purchasesPaisa,
};

/** Sorts and pages rows already worked out (scorecards have one row per supplier or person). */
function page<T>(
  rows: readonly T[],
  query: {
    readonly page: number;
    readonly pageSize: number;
    readonly sort: { readonly field: string; readonly direction: "asc" | "desc" };
  },
  sorts: Readonly<Record<string, (row: T) => number | string>>,
  name: (row: T) => string,
): { rows: T[]; total: number } {
  const key = sorts[query.sort.field] ?? (() => 0);
  const sign = query.sort.direction === "desc" ? -1 : 1;
  const compare = (a: T, b: T): number => {
    const left = key(a);
    const right = key(b);
    const order =
      typeof left === "number" && typeof right === "number"
        ? left - right
        : String(left).localeCompare(String(right));
    return sign * order || name(a).localeCompare(name(b));
  };
  const offset = (query.page - 1) * query.pageSize;
  return {
    rows: [...rows].sort(compare).slice(offset, offset + query.pageSize),
    total: rows.length,
  };
}

export async function supplierScorecards(
  context: AuthedContext,
  query: z.output<typeof supplierScorecardQuerySchema>,
): Promise<{ rows: SupplierScorecardRowDto[]; total: number }> {
  const rows = await supplierRows({
    from: query.from,
    to: query.to,
    branchIds: branchesOf(context, query.branchId),
    supplierId: query.supplierId,
  });
  return page(rows, query, SUPPLIER_SORT, (row) => row.supplier.name);
}

// WMS-12 -----------------------------------------------------------------------------------------

export async function warehouseRows(input: {
  readonly from: string;
  readonly to: string;
  readonly branchIds: Branches;
}): Promise<WarehouseScorecardRowDto[]> {
  const rows = await repo.warehouseFacts(await reportDb(), input);
  return rows.map((row) => {
    const lines = num(row.lines);
    const ordered = num(row.ordered);
    const capacity = num(row.capacity);
    return {
      branch: { id: String(row.id), name: String(row.name) },
      pickLists: num(row.lists),
      pickLines: lines,
      exactLines: num(row.exact),
      pickAccuracyBp: ratioBp(num(row.exact), lines),
      orderedMilli: ordered,
      pickedMilli: num(row.picked),
      fillRateBp: ratioBp(num(row.picked), ordered),
      putaways: num(row.putaways),
      dockToStockMinutes: row.minutes === null ? null : num(row.minutes),
      capacityMilli: capacity,
      usedMilli: num(row.used),
      spaceUtilisationBp: ratioBp(num(row.used), capacity),
    };
  });
}

export async function warehouseScorecards(
  context: AuthedContext,
  query: z.output<typeof warehouseScorecardQuerySchema>,
): Promise<WarehouseScorecardRowDto[]> {
  return warehouseRows({
    from: query.from,
    to: query.to,
    branchIds: branchesOf(context, query.branchId),
  });
}

// HRM-12 -----------------------------------------------------------------------------------------

export async function staffRows(input: {
  readonly from: string;
  readonly to: string;
  readonly branchIds: Branches;
  readonly userId: string | undefined;
}): Promise<StaffPerformanceRowDto[]> {
  const rows = await repo.staffFacts(await reportDb(), input);
  return rows.map((row) => {
    const minutes = num(row.minutes);
    const bills = num(row.bills);
    const voids = num(row.voids);
    const attendance = {
      present: num(row.present),
      late: num(row.late),
      absent: num(row.absent),
      onLeave: num(row.on_leave),
    };
    const expected = attendance.present + attendance.late + attendance.absent;
    return {
      user: { id: String(row.id), name: String(row.name) },
      employee:
        row.employee_id === null
          ? null
          : { id: String(row.employee_id), code: String(row.employee_code) },
      shifts: num(row.shifts),
      minutesOnShift: minutes,
      bills,
      salesPaisa: num(row.sales),
      itemsMilli: num(row.items),
      salesPerHourPaisa: perUnit(num(row.sales), minutes, MINUTES_PER_HOUR),
      itemsPerMinuteMilli: perUnit(num(row.items), minutes, 1),
      voids,
      voidRateBp: ratioBp(voids, bills + voids),
      attendance,
      attendanceBp: ratioBp(attendance.present + attendance.late, expected),
    };
  });
}

const STAFF_SORT: Readonly<Record<string, (row: StaffPerformanceRowDto) => number | string>> = {
  name: (row) => row.user.name,
  sales: (row) => row.salesPaisa,
  salesPerHour: (row) => row.salesPerHourPaisa ?? -1,
  itemsPerMinute: (row) => row.itemsPerMinuteMilli ?? -1,
  voidRate: (row) => row.voidRateBp ?? -1,
};

export async function staffPerformance(
  context: AuthedContext,
  query: z.output<typeof staffPerformanceQuerySchema>,
): Promise<{ rows: StaffPerformanceRowDto[]; total: number }> {
  const rows = await staffRows({
    from: query.from,
    to: query.to,
    branchIds: branchesOf(context, query.branchId),
    userId: query.userId,
  });
  return page(rows, query, STAFF_SORT, (row) => row.user.name);
}

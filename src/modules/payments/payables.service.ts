/**
 * PAY-02: what is owed to suppliers, bill by bill. A bill is due its date plus the supplier's
 * payment terms; it is open while its total exceeds its posted returns and the live payments
 * applied to it. Ageing and the due calendar are built from the open bills; advances
 * (unallocated payments) are shown beside them, not netted, until they are applied.
 */
import {
  addBusinessDays,
  addPaisa,
  businessDateOf,
  businessDaysBetween,
  paisa,
  PAYABLE_AGEING_BUCKETS,
  payableAgeingBucket,
  subtractPaisa,
  type OpenBillDto,
  type PayableAgeingBucket,
  type PayableAgeingDto,
  type PayableAgeingRowDto,
  type PaymentCalendarDto,
} from "@supershop/shared";
import { db } from "../../db/client";
import type { AuthedContext } from "../../lib/request-context";
import { assertBranchInScope } from "../inventory/scope";
import { listBranchScope } from "../purchasing/common";
import { toChequeDto } from "./cheques.service";
import * as chequesRepository from "./cheques.repository";
import * as paymentsRepository from "./supplier-payments.repository";

type OpenBillRow = Awaited<ReturnType<typeof paymentsRepository.openBills>>[number];

function toOpenBill(row: OpenBillRow, asOf: string): OpenBillDto {
  const returnedPaisa = Number(row.returnedPaisa);
  const paidPaisa = Number(row.paidPaisa);
  return {
    id: row.receipt.id,
    number: row.receipt.number,
    supplierInvoiceNo: row.receipt.supplierInvoiceNo,
    supplier: row.supplier,
    branch: row.branch,
    businessDate: row.receipt.businessDate,
    dueDate: row.dueDate,
    totalPaisa: row.receipt.totalPaisa,
    returnedPaisa,
    paidPaisa,
    openPaisa: subtractPaisa(
      paisa(row.receipt.totalPaisa),
      addPaisa(paisa(returnedPaisa), paisa(paidPaisa)),
    ),
    daysOverdue: businessDaysBetween(row.dueDate, asOf),
  };
}

function scopeOf(context: AuthedContext, branchId: string | undefined) {
  if (branchId) assertBranchInScope(context, branchId);
  return listBranchScope(context, branchId);
}

export async function openBills(
  context: AuthedContext,
  query: {
    supplierId?: string | undefined;
    branchId?: string | undefined;
    asOf?: string | undefined;
  },
): Promise<OpenBillDto[]> {
  const asOf = query.asOf ?? businessDateOf(new Date());
  const rows = await paymentsRepository.openBills(db, {
    supplierId: query.supplierId,
    branchIds: scopeOf(context, query.branchId),
  });
  return rows.map((row) => toOpenBill(row, asOf));
}

function emptyBuckets(): Record<PayableAgeingBucket, number> {
  return Object.fromEntries(PAYABLE_AGEING_BUCKETS.map((bucket) => [bucket, 0])) as Record<
    PayableAgeingBucket,
    number
  >;
}

export async function ageing(
  context: AuthedContext,
  query: { branchId?: string | undefined; asOf?: string | undefined },
): Promise<PayableAgeingDto> {
  const asOf = query.asOf ?? businessDateOf(new Date());
  const branchIds = scopeOf(context, query.branchId);
  const bills = (await paymentsRepository.openBills(db, { branchIds })).map((row) =>
    toOpenBill(row, asOf),
  );
  const advances = await paymentsRepository.advancesBySupplier(db, branchIds);
  const bySupplier = new Map<
    string,
    { buckets: Record<PayableAgeingBucket, number>; open: number; bills: number }
  >();
  for (const bill of bills) {
    const entry = bySupplier.get(bill.supplier.id) ?? {
      buckets: emptyBuckets(),
      open: 0,
      bills: 0,
    };
    const bucket = payableAgeingBucket(bill.daysOverdue);
    entry.buckets[bucket] = addPaisa(paisa(entry.buckets[bucket]), paisa(bill.openPaisa));
    entry.open = addPaisa(paisa(entry.open), paisa(bill.openPaisa));
    entry.bills += 1;
    bySupplier.set(bill.supplier.id, entry);
  }
  const supplierIds = [...new Set([...bySupplier.keys(), ...advances.keys()])];
  const refs = await paymentsRepository.suppliersByIds(db, supplierIds);
  const rows: PayableAgeingRowDto[] = supplierIds
    .flatMap((id) => {
      const supplier = refs.get(id);
      if (!supplier) return [];
      const entry = bySupplier.get(id);
      return [
        {
          supplier,
          buckets: entry?.buckets ?? emptyBuckets(),
          openPaisa: entry?.open ?? 0,
          advancePaisa: advances.get(id) ?? 0,
          bills: entry?.bills ?? 0,
        },
      ];
    })
    .sort((a, b) => b.openPaisa - a.openPaisa || a.supplier.name.localeCompare(b.supplier.name));
  const totals = emptyBuckets();
  for (const row of rows) {
    for (const bucket of PAYABLE_AGEING_BUCKETS) {
      totals[bucket] = addPaisa(paisa(totals[bucket]), paisa(row.buckets[bucket]));
    }
  }
  return {
    asOf,
    branchId: query.branchId ?? null,
    rows,
    totals: {
      ...totals,
      openPaisa: addPaisa(...rows.map((row) => paisa(row.openPaisa))),
      advancePaisa: addPaisa(...rows.map((row) => paisa(row.advancePaisa))),
    },
  };
}

/** At most a quarter per request: the calendar is a planning view. */
const MAX_CALENDAR_DAYS = 92;

export async function calendar(
  context: AuthedContext,
  query: { from: string; to: string; branchId?: string | undefined },
): Promise<PaymentCalendarDto> {
  const to =
    businessDaysBetween(query.from, query.to) > MAX_CALENDAR_DAYS
      ? addBusinessDays(query.from, MAX_CALENDAR_DAYS)
      : query.to;
  const branchIds = scopeOf(context, query.branchId);
  const bills = (await paymentsRepository.openBills(db, { branchIds, dueTo: to })).map((row) =>
    toOpenBill(row, query.from),
  );
  const cheques = (
    await chequesRepository.pendingIssuedDue(db, { branchIds, from: query.from, to })
  ).map(toChequeDto);
  const overdue = bills.filter((bill) => bill.dueDate < query.from);
  const days: PaymentCalendarDto["days"][number][] = [];
  for (let date = query.from; date <= to; date = addBusinessDays(date, 1)) {
    const dayBills = bills.filter((bill) => bill.dueDate === date);
    const dayCheques = cheques.filter((cheque) => cheque.dueDate === date);
    if (dayBills.length === 0 && dayCheques.length === 0) continue;
    days.push({
      date,
      bills: dayBills,
      cheques: dayCheques,
      billsPaisa: addPaisa(...dayBills.map((bill) => paisa(bill.openPaisa))),
      chequesPaisa: addPaisa(...dayCheques.map((cheque) => paisa(cheque.amountPaisa))),
    });
  }
  return {
    from: query.from,
    to,
    overdue: {
      bills: overdue.length,
      openPaisa: addPaisa(...overdue.map((bill) => paisa(bill.openPaisa))),
    },
    days,
  };
}

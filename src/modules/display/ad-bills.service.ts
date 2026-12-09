/**
 * ADS-02 (D-225): proof of play per ad booking, and billing ads to the supplier.
 *
 * Proof of play counts what a booking delivered: completed plays of its playlist's pictures
 * (display placements; started plays and seconds shown are reported too) or views the server
 * served (sponsored products, with the taps on them), by day and by branch, against what the
 * booking promised.
 *
 * A bill is a tax invoice (Mushak-6.3, its own `ad_invoice` series at the booking branch) set
 * against what the shop owes the supplier: the supplier ledger is debited the total; the journal
 * credits supplier income with the net and output VAT with the VAT, at the standard rate when the
 * booking branch's legal entity is VAT-registered. The net is what the booking costs up to the
 * bill's date (`adChargePaisa`: the fixed fee, or the delivered units at the rate up to the
 * budget) less what earlier bills not cancelled charged. Bills of a booking follow one another;
 * only the latest may be cancelled, which reverses its journal and supplier-ledger rows. Both show
 * in the VAT sales register (the bill as a sale, its cancellation as a return).
 */
import {
  BUSINESS_RULES,
  CONFLICT_REASONS,
  adChargePaisa,
  adUnitOf,
  businessDateOf,
  formatBDT,
  paisa,
  percentOf,
  subtractPaisa,
  addPaisa,
  type AdBillDto,
  type AdPerformanceDto,
  type adBillListQuerySchema,
  type adPerformanceQuerySchema,
  type cancelAdBillBodySchema,
  type createAdBillBodySchema,
} from "@supershop/shared";
import { and, asc, desc, eq, gte, lte, type SQL } from "drizzle-orm";
import type { z } from "zod";
import { db, type DbOrTx } from "../../db/client";
import { adBookingBills } from "../../db/schema";
import { conflictError, notFound, ruleError } from "../../lib/errors";
import { pageWindow } from "../../lib/pagination";
import { PdfLayout } from "../../lib/pdf-layout";
import type { AuthedContext } from "../../lib/request-context";
import * as posting from "../accounting/posting.service";
import * as audit from "../audit/audit.service";
import { assertBranchInScope, branchRefs } from "../inventory/scope";
import { issueNumber } from "../org/number-series.service";
import { sellerIdentity } from "../org/seller-identity";
import { fieldError, userRefs } from "../purchasing/common";
import { shareBp } from "../reports/report-kit";
import { statutoryValue } from "../statutory/statutory.service";
import * as supplierLedger from "../suppliers/supplier-ledger.service";
import * as repository from "./ad-bills.repository";
import type { BillListRow, PortalBookingRow } from "./ad-bills.repository";
import { findVisible } from "./ad-bookings.service";

const SOURCE_TYPE = "ad_bill";
const MAX_MEMO = 500;
const DATE_LENGTH = 10;
const money = (value: number) => formatBDT(paisa(value));

type PerformanceQuery = z.output<typeof adPerformanceQuerySchema>;

const later = (a: string, b: string) => (a > b ? a : b);
const earlier = (a: string, b: string) => (a < b ? a : b);

/** Proof of play of a booking (staff and the supplier portal share it). */
export async function performanceOf(
  database: DbOrTx,
  booking: PortalBookingRow,
  query: PerformanceQuery,
  now = new Date(),
): Promise<AdPerformanceDto> {
  const today = businessDateOf(now);
  const lastDay = earlier(booking.endsOn, today);
  const from = later(query.from ?? booking.startsOn, booking.startsOn);
  const to = earlier(query.to ?? lastDay, lastDay);
  const [rows, toDate, bills] = await Promise.all([
    from <= to ? repository.deliveries(database, booking, from, to) : Promise.resolve([]),
    booking.startsOn <= lastDay
      ? repository.unitsThrough(database, booking, lastDay)
      : Promise.resolve(0),
    repository.postedBills(database, booking.id),
  ]);
  const branches = await branchRefs(database, [...new Set(rows.map((row) => row.branchId))]);
  const sum = (pick: (row: repository.DeliveryRow) => number, list = rows) =>
    list.reduce((total, row) => total + pick(row), 0);
  const delivered = sum((row) => row.units);
  const excluded = sum((row) => row.excluded);
  const clicks = sum((row) => row.clicks);
  const dates = [...new Set(rows.map((row) => row.date))];
  const branchIds = [...new Set(rows.map((row) => row.branchId))];
  const unit = adUnitOf(booking.placement);
  const charge = adChargePaisa(
    {
      pricing: booking.pricing,
      amountPaisa: paisa(booking.amountPaisa),
      ratePerThousandPaisa:
        booking.ratePerThousandPaisa === null ? null : paisa(booking.ratePerThousandPaisa),
    },
    toDate,
  );
  const billed = addPaisa(...bills.map((bill) => paisa(bill.netPaisa)));
  return {
    bookingId: booking.id,
    number: booking.number,
    placement: booking.placement,
    unit,
    from,
    to,
    delivered,
    deliveredToDate: toDate,
    excluded,
    guaranteedUnits: booking.guaranteedUnits,
    guaranteeBp: booking.guaranteedUnits === null ? null : shareBp(toDate, booking.guaranteedUnits),
    plays:
      unit === "play"
        ? {
            started: sum((row) => row.started),
            completed: delivered,
            playedMs: sum((row) => row.playedMs),
          }
        : null,
    clicks,
    clickThroughBp: unit === "view" ? shareBp(clicks, delivered) : null,
    byDay: dates.map((date) => {
      const day = rows.filter((row) => row.date === date);
      return {
        date,
        units: sum((row) => row.units, day),
        excluded: sum((row) => row.excluded, day),
        clicks: sum((row) => row.clicks, day),
      };
    }),
    byBranch: branchIds.flatMap((branchId) => {
      const branch = branches.get(branchId);
      const own = rows.filter((row) => row.branchId === branchId);
      return branch
        ? [
            {
              branch,
              units: sum((row) => row.units, own),
              excluded: sum((row) => row.excluded, own),
              clicks: sum((row) => row.clicks, own),
            },
          ]
        : [];
    }),
    charge: {
      toDatePaisa: charge,
      billedPaisa: billed,
      unbilledPaisa: Math.max(0, subtractPaisa(charge, billed)),
    },
  };
}

async function bookingColumns(
  context: AuthedContext,
  database: DbOrTx,
  id: string,
): Promise<PortalBookingRow> {
  await findVisible(context, database, id);
  const row = await repository.findBookingColumns(database, id);
  if (!row) throw notFound("Ad booking");
  return row;
}

export async function performance(
  context: AuthedContext,
  id: string,
  query: PerformanceQuery,
): Promise<AdPerformanceDto> {
  return performanceOf(db, await bookingColumns(context, db, id), query);
}

/** Bills as DTOs; the supplier portal passes `withPeople: false` (it may not read users). */
export async function billDtos(
  database: DbOrTx,
  rows: readonly BillListRow[],
  withPeople = true,
): Promise<AdBillDto[]> {
  const [branches, users] = await Promise.all([
    branchRefs(
      database,
      rows.map((row) => row.branchId),
    ),
    withPeople
      ? userRefs(
          database,
          rows.flatMap((row) => [row.createdBy, row.cancelledBy]),
        )
      : Promise.resolve(() => null),
  ]);
  return rows.map((row) => {
    const branch = branches.get(row.branchId);
    if (!branch) throw notFound("Branch");
    return {
      id: row.id,
      number: row.number,
      booking: { id: row.bookingId, number: row.bookingNumber, name: row.bookingName },
      supplier: { id: row.supplierId, name: row.supplierName, bin: row.supplierBin },
      branch,
      businessDate: row.businessDate,
      throughDate: row.throughDate,
      unit: adUnitOf(row.placement),
      unitsFrom: row.unitsFrom,
      unitsTo: row.unitsTo,
      netPaisa: row.netPaisa,
      vatRateBp: row.vatRateBp,
      vatPaisa: row.vatPaisa,
      totalPaisa: row.totalPaisa,
      status: row.status,
      note: row.note,
      createdBy: users(row.createdBy),
      createdAt: row.createdAt.toISOString(),
      cancelledBy: users(row.cancelledBy),
      cancelledAt: row.cancelledAt?.toISOString() ?? null,
      cancelReason: row.cancelReason,
    };
  });
}

async function visibleBill(context: AuthedContext, id: string): Promise<BillListRow> {
  const row = await repository.findBill(db, id);
  const scope = context.actor.branchIds;
  if (!row || (scope !== "all" && !scope.has(row.branchId))) throw notFound("Ad bill");
  return row;
}

export async function getBill(context: AuthedContext, id: string): Promise<AdBillDto> {
  const [dto] = await billDtos(db, [await visibleBill(context, id)]);
  if (!dto) throw notFound("Ad bill");
  return dto;
}

const BILL_SORT = { businessDate: adBookingBills.businessDate, number: adBookingBills.number };

export async function listBills(
  context: AuthedContext,
  query: z.output<typeof adBillListQuerySchema>,
): Promise<{ rows: AdBillDto[]; total: number }> {
  if (query.branchId) assertBranchInScope(context, query.branchId);
  const scope = context.actor.branchIds;
  const scoped: SQL | undefined = scope === "all" ? undefined : repository.billBranchIn([...scope]);
  const where = and(
    scoped,
    query.branchId ? eq(adBookingBills.branchId, query.branchId) : undefined,
    query.supplierId ? eq(adBookingBills.supplierId, query.supplierId) : undefined,
    query.bookingId ? eq(adBookingBills.bookingId, query.bookingId) : undefined,
    query.status ? eq(adBookingBills.status, query.status) : undefined,
    query.from ? gte(adBookingBills.businessDate, query.from) : undefined,
    query.to ? lte(adBookingBills.businessDate, query.to) : undefined,
  );
  const direction = query.sort.direction === "asc" ? asc : desc;
  const result = await repository.listBills(
    db,
    where,
    direction(BILL_SORT[query.sort.field]),
    pageWindow(query),
  );
  return { rows: await billDtos(db, result.rows), total: result.total };
}

/** The standard VAT rate on the date when the booking branch's entity is VAT-registered. */
async function vatRateFor(branchId: string, date: string, database: DbOrTx): Promise<number> {
  const identity = await sellerIdentity(database, branchId);
  return identity.vatRegistered ? statutoryValue("vat.standardRateBp", date, database) : 0;
}

export async function createBill(
  context: AuthedContext,
  bookingId: string,
  body: z.output<typeof createAdBillBodySchema>,
): Promise<{ bill: AdBillDto; created: boolean }> {
  const existing = await repository.findBill(db, body.id);
  if (existing) {
    if (existing.bookingId !== bookingId) {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "A bill of another booking has this id");
    }
    return { bill: await getBill(context, body.id), created: false };
  }
  await db.transaction(async (tx) => {
    const visible = await findVisible(context, tx, bookingId);
    assertBranchInScope(context, visible.branchId);
    const locked = await repository.lockBookingForBill(tx, bookingId);
    const booking = await repository.findBookingColumns(tx, bookingId);
    if (!locked || !booking) throw notFound("Ad booking");
    if (booking.status === "draft") {
      throw conflictError(CONFLICT_REASONS.INVALID_STATE, "Book the ad before billing it");
    }
    const today = businessDateOf(new Date());
    const through = body.throughDate ?? earlier(today, booking.endsOn);
    const bills = await repository.postedBills(tx, bookingId);
    const last = bills[0];
    if (through > today) throw fieldError("throughDate", "Bill only what is delivered so far");
    if (through < booking.startsOn) {
      throw fieldError("throughDate", "The booking had not started by then");
    }
    if (last && through < last.throughDate) {
      throw fieldError("throughDate", `The last bill already runs to ${last.throughDate}`);
    }
    const unitsTo = await repository.unitsThrough(tx, booking, earlier(through, booking.endsOn));
    const unitsFrom = last?.unitsTo ?? 0;
    const charge = adChargePaisa(
      {
        pricing: booking.pricing,
        amountPaisa: paisa(booking.amountPaisa),
        ratePerThousandPaisa:
          booking.ratePerThousandPaisa === null ? null : paisa(booking.ratePerThousandPaisa),
      },
      unitsTo,
    );
    const net = subtractPaisa(charge, addPaisa(...bills.map((bill) => paisa(bill.netPaisa))));
    if (net <= 0) {
      throw ruleError(BUSINESS_RULES.NOTHING_TO_BILL, "There is nothing more to bill on this ad", {
        bookingId,
        chargePaisa: charge,
      });
    }
    const vatRateBp = await vatRateFor(booking.branchId, today, tx);
    const vatPaisa = percentOf(net, vatRateBp);
    const totalPaisa = addPaisa(net, vatPaisa);
    const number = await issueNumber(tx, {
      branchId: booking.branchId,
      docType: "ad_invoice",
      businessDate: today,
    });
    const journalEntryId = await posting.post(tx, context, {
      sourceType: SOURCE_TYPE,
      sourceId: body.id,
      businessDate: today,
      branchId: booking.branchId,
      memo: `Ad invoice ${number} for ${booking.number}`,
      lines: [
        { account: "accounts_payable", debitPaisa: totalPaisa },
        { account: "supplier_income", creditPaisa: net },
        ...(vatPaisa > 0 ? [{ account: "output_vat" as const, creditPaisa: vatPaisa }] : []),
      ],
    });
    await supplierLedger.post(tx, context, {
      supplierId: booking.supplierId,
      branchId: booking.branchId,
      businessDate: today,
      type: "debit_note",
      refType: "ad_bill",
      refId: body.id,
      debitPaisa: totalPaisa,
      note: `Ad invoice ${number} (${booking.number})`,
    });
    await repository.insertBill(tx, {
      id: body.id,
      number,
      bookingId,
      branchId: booking.branchId,
      supplierId: booking.supplierId,
      businessDate: today,
      throughDate: through,
      unitsFrom,
      unitsTo: Math.max(unitsTo, unitsFrom),
      netPaisa: net,
      vatRateBp,
      vatPaisa,
      totalPaisa,
      note: body.note,
      journalEntryId,
      createdBy: context.actor.id,
    });
    await audit.record(tx, context, {
      action: "ad_bill.posted",
      entityType: "ad_bill",
      entityId: body.id,
      branchId: booking.branchId,
      after: {
        number,
        bookingId,
        throughDate: through,
        unitsFrom,
        unitsTo,
        netPaisa: net,
        vatRateBp,
        vatPaisa,
        totalPaisa,
      },
    });
  });
  return { bill: await getBill(context, body.id), created: true };
}

export async function cancelBill(
  context: AuthedContext,
  id: string,
  body: z.output<typeof cancelAdBillBodySchema>,
): Promise<AdBillDto> {
  await db.transaction(async (tx) => {
    const seen = await visibleBill(context, id);
    await repository.lockBookingForBill(tx, seen.bookingId);
    const bill = await repository.lockBill(tx, id);
    if (!bill) throw notFound("Ad bill");
    if (bill.status !== "posted") {
      throw conflictError(CONFLICT_REASONS.INVALID_STATE, "The ad bill is already cancelled");
    }
    const [latest] = await repository.postedBills(tx, bill.bookingId);
    if (latest?.id !== bill.id) {
      throw conflictError(
        CONFLICT_REASONS.INVALID_STATE,
        `Cancel the later bill ${latest?.number ?? ""} first`.trim(),
      );
    }
    const today = businessDateOf(new Date());
    await posting.reverse(tx, context, {
      sourceType: SOURCE_TYPE,
      sourceId: id,
      businessDate: today,
      memo: `Cancelled ad invoice ${bill.number}: ${body.reason}`.slice(0, MAX_MEMO),
    });
    await supplierLedger.post(tx, context, {
      supplierId: bill.supplierId,
      branchId: bill.branchId,
      businessDate: today,
      type: "adjustment",
      refType: "ad_bill_cancel",
      refId: id,
      creditPaisa: paisa(bill.totalPaisa),
      note: `Cancelled ad invoice ${bill.number}`,
    });
    await repository.updateBill(tx, id, {
      status: "cancelled",
      cancelledBy: context.actor.id,
      cancelledAt: new Date(),
      cancelBusinessDate: today,
      cancelReason: body.reason,
    });
    await audit.record(tx, context, {
      action: "ad_bill.cancelled",
      entityType: "ad_bill",
      entityId: id,
      branchId: bill.branchId,
      before: { status: bill.status },
      after: { status: "cancelled", reason: body.reason, totalPaisa: bill.totalPaisa },
      reason: body.reason,
    });
  });
  return getBill(context, id);
}

const UNIT_LABELS = { play: "Completed plays", view: "Views served" } as const;
const DESCRIPTION_SHARE = 0.6;
const AMOUNT_SHARE = 0.4;
const BP_PER_PERCENT = 100;

/** The bill as a tax invoice (Mushak-6.3) for the supplier. */
export async function billPdfOf(dto: AdBillDto): Promise<{ bytes: Buffer; fileName: string }> {
  const identity = await sellerIdentity(db, dto.branch.id);
  const businessName = identity.legalName ?? identity.name;
  const title = `Tax invoice ${dto.number}`;
  const layout = new PdfLayout(title, businessName);
  layout.header({
    businessName,
    businessLines: [
      identity.address ?? "",
      identity.bin ? `BIN ${identity.bin}` : "Not VAT-registered",
    ].filter((line) => line.length > 0),
    title,
    subtitleLines: [
      `Mushak-6.3 · ${dto.businessDate}`,
      dto.status === "cancelled"
        ? `Cancelled ${dto.cancelledAt?.slice(0, DATE_LENGTH) ?? ""}`
        : "Posted",
    ],
  });
  layout.blocks([
    {
      label: "Billed to",
      lines: [dto.supplier.name, dto.supplier.bin ? `BIN ${dto.supplier.bin}` : "No BIN"],
    },
    { label: "Ad booking", lines: [dto.booking.number, dto.booking.name] },
  ]);
  layout.table(
    "Advertising service",
    [
      { label: "Description", share: DESCRIPTION_SHARE, align: "left" as const },
      { label: "Amount", share: AMOUNT_SHARE, align: "right" as const },
    ],
    [
      [`${dto.booking.name}, delivered to ${dto.throughDate}`, money(dto.netPaisa)],
      [
        `${UNIT_LABELS[dto.unit]} billed: ${dto.unitsFrom.toLocaleString("en-US")} to ${dto.unitsTo.toLocaleString("en-US")}`,
        "",
      ],
    ],
    "No lines",
  );
  layout.pairs([
    ["Value before VAT", money(dto.netPaisa)],
    [`VAT ${(dto.vatRateBp / BP_PER_PERCENT).toString()}%`, money(dto.vatPaisa)],
    ["Total", money(dto.totalPaisa)],
  ]);
  layout.paragraph(
    "Set against the amount the shop owes the supplier, as shown on the supplier statement.",
  );
  layout.signatures(["Prepared by", "Authorised by"]);
  const bytes = await layout.finish(`${businessName} · ${title}`);
  return { bytes, fileName: `ad-invoice-${dto.number}.pdf` };
}

export async function billPdf(
  context: AuthedContext,
  id: string,
): Promise<{ bytes: Buffer; fileName: string }> {
  return billPdfOf(await getBill(context, id));
}

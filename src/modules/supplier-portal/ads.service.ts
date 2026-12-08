/**
 * ADS-02 (D-225): the supplier's own ad bookings in the supplier portal — booked and cancelled
 * ones (never drafts), their proof of play and their bills with the tax invoice. Every query runs
 * inside `asSupplier()`, so row-level security (migration 0163) returns only this supplier's rows.
 */
import {
  businessDateOf,
  type AdBillDto,
  type AdPerformanceDto,
  type SupplierAdBookingDto,
  type adBillListQuerySchema,
  type adPerformanceQuerySchema,
  type supplierAdBookingListQuerySchema,
} from "@supershop/shared";
import { and, asc, desc, eq, gte, lte } from "drizzle-orm";
import type { z } from "zod";
import type { Tx } from "../../db/client";
import { adBookingBills, adBookings } from "../../db/schema";
import { notFound } from "../../lib/errors";
import { pageWindow } from "../../lib/pagination";
import type { AuthedContext } from "../../lib/request-context";
import { branchRefs } from "../inventory/scope";
import * as bills from "../display/ad-bills.service";
import * as repository from "../display/ad-bills.repository";
import type { PortalBookingRow } from "../display/ad-bills.repository";
import { branchesOf, productsOf } from "../display/ad-bookings.repository";
import { supplierIdOf } from "./portal.service";
import { asSupplier } from "./scope";

async function dtos(tx: Tx, rows: readonly PortalBookingRow[]): Promise<SupplierAdBookingDto[]> {
  const ids = rows.map((row) => row.id);
  const [branchRows, creatives, products] = await Promise.all([
    branchesOf(tx, ids),
    repository.creativeColumns(tx, ids),
    productsOf(tx, ids),
  ]);
  const branches = await branchRefs(
    tx,
    branchRows.map((row) => row.branchId),
  );
  const today = businessDateOf(new Date());
  return rows.map((row) => ({
    id: row.id,
    number: row.number,
    name: row.name,
    placement: row.placement,
    status: row.status,
    live: row.status === "confirmed" && row.startsOn <= today && row.endsOn >= today,
    startsOn: row.startsOn,
    endsOn: row.endsOn,
    branches: branchRows
      .filter((entry) => entry.bookingId === row.id)
      .flatMap((entry) => {
        const ref = branches.get(entry.branchId);
        return ref ? [ref] : [];
      }),
    pricing: row.pricing,
    amountPaisa: row.amountPaisa,
    ratePerThousandPaisa: row.ratePerThousandPaisa,
    guaranteedUnits: row.guaranteedUnits,
    creatives: creatives
      .filter((creative) => creative.bookingId === row.id)
      .map((creative) => ({
        id: creative.id,
        durationSeconds: creative.durationSeconds,
        title: creative.title,
      })),
    products: products
      .filter((product) => product.bookingId === row.id)
      .map((product) => ({ id: product.productId, name: product.name })),
    slots: row.slots,
    keywords: row.keywords,
    cancelledAt: row.cancelledAt?.toISOString() ?? null,
  }));
}

const BOOKING_SORT = { startsOn: adBookings.startsOn, number: adBookings.number };

export async function bookings(
  context: AuthedContext,
  query: z.output<typeof supplierAdBookingListQuerySchema>,
): Promise<{ rows: SupplierAdBookingDto[]; total: number }> {
  const supplierId = await supplierIdOf(context);
  return asSupplier(supplierId, async (tx) => {
    const direction = query.sort.direction === "asc" ? asc : desc;
    const result = await repository.listBookingColumns(
      tx,
      and(
        eq(adBookings.supplierId, supplierId),
        query.placement ? eq(adBookings.placement, query.placement) : undefined,
        query.status ? eq(adBookings.status, query.status) : undefined,
      ),
      direction(BOOKING_SORT[query.sort.field]),
      pageWindow(query),
    );
    return { rows: await dtos(tx, result.rows), total: result.total };
  });
}

async function ownBooking(tx: Tx, id: string): Promise<PortalBookingRow> {
  const row = await repository.findBookingColumns(tx, id);
  if (!row) throw notFound("Ad booking");
  return row;
}

export async function booking(context: AuthedContext, id: string): Promise<SupplierAdBookingDto> {
  return asSupplier(await supplierIdOf(context), async (tx) => {
    const [dto] = await dtos(tx, [await ownBooking(tx, id)]);
    if (!dto) throw notFound("Ad booking");
    return dto;
  });
}

export async function performance(
  context: AuthedContext,
  id: string,
  query: z.output<typeof adPerformanceQuerySchema>,
): Promise<AdPerformanceDto> {
  return asSupplier(await supplierIdOf(context), async (tx) =>
    bills.performanceOf(tx, await ownBooking(tx, id), query),
  );
}

const BILL_SORT = { businessDate: adBookingBills.businessDate, number: adBookingBills.number };

export async function billList(
  context: AuthedContext,
  query: z.output<typeof adBillListQuerySchema>,
): Promise<{ rows: AdBillDto[]; total: number }> {
  const supplierId = await supplierIdOf(context);
  return asSupplier(supplierId, async (tx) => {
    const direction = query.sort.direction === "asc" ? asc : desc;
    const result = await repository.listBills(
      tx,
      and(
        eq(adBookingBills.supplierId, supplierId),
        query.bookingId ? eq(adBookingBills.bookingId, query.bookingId) : undefined,
        query.status ? eq(adBookingBills.status, query.status) : undefined,
        query.from ? gte(adBookingBills.businessDate, query.from) : undefined,
        query.to ? lte(adBookingBills.businessDate, query.to) : undefined,
      ),
      direction(BILL_SORT[query.sort.field]),
      pageWindow(query),
    );
    return { rows: await bills.billDtos(tx, result.rows, false), total: result.total };
  });
}

export async function billPdf(
  context: AuthedContext,
  id: string,
): Promise<{ bytes: Buffer; fileName: string }> {
  const dto = await asSupplier(await supplierIdOf(context), async (tx) => {
    const row = await repository.findBill(tx, id);
    if (!row) throw notFound("Ad bill");
    const [found] = await bills.billDtos(tx, [row], false);
    if (!found) throw notFound("Ad bill");
    return found;
  });
  return bills.billPdfOf(dto);
}

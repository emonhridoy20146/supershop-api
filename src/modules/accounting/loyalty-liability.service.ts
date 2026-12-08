/**
 * FIN-15 (D-205): the IFRS 15 loyalty points liability. Each business day, once it is over, is
 * measured once (`measureLoyaltyDay` in shared, portfolio method) and booked as one company-level
 * journal. The daily job measures every day not yet measured up to yesterday; an accountant can
 * run the same catch-up by hand. Off (`loyalty.deferRevenue`): nothing is measured.
 */
import {
  addBusinessDays,
  businessDateOf,
  businessDaysBetween,
  measureLoyaltyDay,
  type LoyaltyDayResult,
  type LoyaltyLiabilityDto,
  type LoyaltyLiabilityRunDto,
  type loyaltyLiabilityQuerySchema,
  type runLoyaltyLiabilityBodySchema,
  type SystemAccountKey,
} from "@supershop/shared";
import type { z } from "zod";
import { db, type Tx } from "../../db/client";
import { AppError } from "../../lib/errors";
import { newId } from "../../lib/ids";
import type { AuthedContext, RequestContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import { getSetting } from "../org/settings.service";
import * as posting from "./posting.service";
import * as repository from "./loyalty-liability.repository";
import type { LoyaltyLiabilityRunRow } from "./loyalty-liability.repository";

/** At most this many days are measured in one call (the rest on the next run). */
const MAX_DAYS_PER_RUN = 400;

type Amounts = Omit<LoyaltyDayResult, "closingPoints" | "closingLiabilityPaisa">;

/** One booking: `amount` debits `debit` and credits `credit`; a negative amount the other way. */
interface Booking {
  readonly amount: number;
  readonly debit: SystemAccountKey;
  readonly credit: SystemAccountKey;
  readonly memo: string;
}

function bookings(result: Amounts): Booking[] {
  return [
    {
      amount: result.reclassifiedPaisa,
      debit: "sales",
      credit: "loyalty_expense",
      memo: "Points paid with and kept as change: from loyalty expense to sales",
    },
    {
      amount: result.openingRecognisedPaisa,
      debit: "loyalty_expense",
      credit: "loyalty_liability",
      memo: "Points outstanding when measurement began",
    },
    {
      amount: result.deferredPaisa,
      debit: "sales",
      credit: "loyalty_liability",
      memo: "Revenue deferred for points earned",
    },
    {
      amount: result.grantedPaisa,
      debit: "loyalty_expense",
      credit: "loyalty_liability",
      memo: "Points given without a sale",
    },
    {
      amount: result.changePaisa,
      debit: "sales",
      credit: "loyalty_liability",
      memo: "Change kept as points",
    },
    {
      amount: result.releasedPaisa,
      debit: "loyalty_liability",
      credit: "sales",
      memo: "Revenue recognised on points redeemed",
    },
    {
      amount: result.reversedPaisa,
      debit: "loyalty_liability",
      credit: "sales",
      memo: "Points taken back by returns",
    },
    {
      amount: result.removedPaisa,
      debit: "loyalty_liability",
      credit: "loyalty_expense",
      memo: "Points taken off by hand",
    },
    {
      amount: result.breakagePaisa,
      debit: "loyalty_liability",
      credit: "loyalty_breakage",
      memo: "Points expired (breakage)",
    },
  ];
}

function journalLines(result: Amounts) {
  return bookings(result)
    .filter((booking) => booking.amount !== 0)
    .flatMap((booking) => {
      const amount = Math.abs(booking.amount);
      const [debit, credit] =
        booking.amount > 0 ? [booking.debit, booking.credit] : [booking.credit, booking.debit];
      return [
        { account: debit, debitPaisa: amount, memo: booking.memo },
        { account: credit, creditPaisa: amount, memo: booking.memo },
      ];
    });
}

async function measureDay(
  tx: Tx,
  context: RequestContext,
  date: string,
  previous: LoyaltyLiabilityRunRow | undefined,
): Promise<LoyaltyLiabilityRunRow> {
  const [movements, faceValuePaisa, openingPoints, settings] = await Promise.all([
    repository.dayMovements(tx, date),
    repository.faceValue(tx, date),
    previous ? Promise.resolve(previous.closingPoints) : repository.pointsBefore(tx, date),
    Promise.all([
      getSetting("loyalty.redeemValuePaisa", undefined, tx),
      getSetting("loyalty.expectedRedemptionBp", undefined, tx),
      getSetting("loyalty.pointsPerUnit", undefined, tx),
      getSetting("loyalty.earnUnitPaisa", undefined, tx),
    ]),
  ]);
  const [redeemValuePaisa, expectedRedemptionBp, pointsPerUnit, earnUnitPaisa] = settings;
  const measured = measureLoyaltyDay({
    openingPoints,
    openingLiabilityPaisa: previous?.closingLiabilityPaisa ?? 0,
    firstRun: previous === undefined,
    movements,
    faceValuePaisa,
    settings: { redeemValuePaisa, expectedRedemptionBp, pointsPerUnit, earnUnitPaisa },
  });
  const { closingPoints, closingLiabilityPaisa, ...result } = measured;
  const id = newId();
  const lines = journalLines(result);
  const journalEntryId =
    lines.length === 0
      ? null
      : await posting.post(tx, context, {
          sourceType: "loyalty_liability_run",
          sourceId: id,
          businessDate: date,
          branchId: null,
          memo: `Loyalty points liability for ${date} (IFRS 15)`,
          lines,
        });
  const row = {
    id,
    businessDate: date,
    openingPoints,
    closingPoints,
    openingLiabilityPaisa: previous?.closingLiabilityPaisa ?? 0,
    closingLiabilityPaisa,
    movements: { ...movements },
    result: { ...result },
    expectedRedemptionBp,
    journalEntryId,
    createdAt: new Date(),
    createdBy: context.actor?.id ?? null,
  };
  await repository.insert(tx, row);
  await audit.record(tx, context, {
    action: "loyalty_liability.measured",
    entityType: "loyalty_liability_run",
    entityId: id,
    branchId: null,
    after: { businessDate: date, closingPoints, closingLiabilityPaisa, journalEntryId },
  });
  return row;
}

/** Measures every day not yet measured, up to `through` (default yesterday). */
export async function runThrough(
  context: RequestContext,
  through?: string,
  now = new Date(),
): Promise<{ measured: number; through: string | null }> {
  const yesterday = addBusinessDays(businessDateOf(now), -1);
  const last = through ?? yesterday;
  if (last > yesterday) {
    throw new AppError("VALIDATION_FAILED", "Only a day that is over can be measured", [
      { path: "through", message: `Use ${yesterday} or earlier` },
    ]);
  }
  if (!(await getSetting("loyalty.deferRevenue"))) return { measured: 0, through: null };
  return db.transaction(async (tx) => {
    await repository.lockRuns(tx);
    const latest = await repository.latest(tx);
    // The first measurement starts with the last day asked for.
    const first = latest ? addBusinessDays(latest.businessDate, 1) : last;
    const days = Array.from(
      { length: Math.min(Math.max(businessDaysBetween(first, last) + 1, 0), MAX_DAYS_PER_RUN) },
      (_, index) => addBusinessDays(first, index),
    );
    const final = await days.reduce<Promise<LoyaltyLiabilityRunRow | undefined>>(
      async (previous, date) => measureDay(tx, context, date, await previous),
      Promise.resolve(latest),
    );
    return { measured: days.length, through: final?.businessDate ?? null };
  });
}

function toDto(row: LoyaltyLiabilityRunRow): LoyaltyLiabilityRunDto {
  return {
    businessDate: row.businessDate,
    openingPoints: row.openingPoints,
    closingPoints: row.closingPoints,
    openingLiabilityPaisa: row.openingLiabilityPaisa,
    closingLiabilityPaisa: row.closingLiabilityPaisa,
    movements: row.movements,
    result: row.result,
    expectedRedemptionBp: row.expectedRedemptionBp,
    journalEntryId: row.journalEntryId,
    createdAt: row.createdAt.toISOString(),
  };
}

export async function view(
  _context: AuthedContext,
  query: z.output<typeof loyaltyLiabilityQuerySchema>,
): Promise<LoyaltyLiabilityDto> {
  const [enabled, latest, runs] = await Promise.all([
    getSetting("loyalty.deferRevenue"),
    repository.latest(db),
    repository.list(db, query),
  ]);
  return {
    enabled,
    measuredThrough: latest?.businessDate ?? null,
    liabilityPaisa: latest?.closingLiabilityPaisa ?? 0,
    outstandingPoints: latest?.closingPoints ?? 0,
    runs: runs.map(toDto),
  };
}

export async function run(
  context: AuthedContext,
  body: z.output<typeof runLoyaltyLiabilityBodySchema>,
): Promise<LoyaltyLiabilityDto & { readonly measured: number }> {
  const done = await runThrough(context, body.through);
  const range = done.through ? { from: addBusinessDays(done.through, 1 - done.measured) } : {};
  return { ...(await view(context, range)), measured: done.measured };
}

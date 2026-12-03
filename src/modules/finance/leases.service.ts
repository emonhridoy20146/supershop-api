/**
 * Leases under IFRS 16 (FIN-13, FIN-19; D-150). Recording a lease fixes its schedule (shared
 * `leaseSchedule`) and books the right-of-use asset against the lease liability at the present
 * value of the rent. Booking a month (in order) depreciates the asset, unwinds the interest and
 * bills the month's rent to the landlord (a supplier): Dr lease liabilities / Cr accounts payable,
 * so rent is paid as an ordinary supplier payment — with its VDS and TDS withheld together and
 * deposited on separate challans (FIN-19). Tax is on the cash rent: the tax report sets each
 * year's book expense (depreciation + interest) against the rent of the same months.
 */
import {
  BUSINESS_RULES,
  CONFLICT_REASONS,
  addMonths,
  addPaisa,
  leasePresentValueOf,
  leaseRents,
  leaseScheduleOf,
  paisa,
  periodBounds,
  subtractPaisa,
  type LeaseChangeDto,
  type LeaseDto,
  type LeaseEscalation,
  type LeaseRentTiming,
  type LeaseRunResultDto,
  type LeaseTaxRowDto,
  type createLeaseBodySchema,
  type leaseListQuerySchema,
  type renewLeaseBodySchema,
  type terminateLeaseBodySchema,
} from "@supershop/shared";
import { and, asc, desc, eq, inArray, isNull } from "drizzle-orm";
import type { z } from "zod";
import { db, type DbOrTx, type Tx } from "../../db/client";
import { leaseChanges, leaseMonths, leases, suppliers } from "../../db/schema";
import { AppError, conflictError, notFound, ruleError } from "../../lib/errors";
import { newId } from "../../lib/ids";
import type { AuthedContext } from "../../lib/request-context";
import { pageWindow } from "../../lib/pagination";
import * as posting from "../accounting/posting.service";
import * as audit from "../audit/audit.service";
import { assertBranchInScope, branchRefs, isBranchVisible } from "../inventory/scope";
import { userRefs } from "../purchasing/common";
import * as supplierLedger from "../suppliers/supplier-ledger.service";

type LeaseRow = typeof leases.$inferSelect;
type MonthRow = typeof leaseMonths.$inferSelect;

function invalid(path: string, message: string): AppError {
  return new AppError("VALIDATION_FAILED", "Check the highlighted fields", [{ path, message }]);
}

function monthOf(startOn: string, offset: number): string {
  return addMonths(`${startOn.slice(0, 7)}-01`, offset).slice(0, 7);
}

function timingOf(row: LeaseRow): LeaseRentTiming {
  return row.rentTiming === "advance" ? "advance" : "arrears";
}

function sum(
  rows: readonly MonthRow[],
  key: "depreciationPaisa" | "principalPaisa" | "interestPaisa" | "rentPaisa",
) {
  return addPaisa(paisa(0), ...rows.map((row) => paisa(row[key])));
}

async function dtos(
  database: DbOrTx,
  rows: readonly LeaseRow[],
  detail: boolean,
): Promise<LeaseDto[]> {
  if (rows.length === 0) return [];
  const changes = await database
    .select()
    .from(leaseChanges)
    .where(
      inArray(
        leaseChanges.leaseId,
        rows.map((row) => row.id),
      ),
    )
    .orderBy(asc(leaseChanges.createdAt));
  const [months, branches, landlords, users] = await Promise.all([
    database
      .select()
      .from(leaseMonths)
      .where(
        inArray(
          leaseMonths.leaseId,
          rows.map((row) => row.id),
        ),
      )
      .orderBy(asc(leaseMonths.monthNo)),
    branchRefs(
      database,
      rows.map((row) => row.branchId),
    ),
    database
      .select({ id: suppliers.id, code: suppliers.code, name: suppliers.name })
      .from(suppliers)
      .where(
        inArray(
          suppliers.id,
          rows.map((row) => row.landlordId),
        ),
      ),
    userRefs(
      database,
      rows.map((row) => row.createdBy),
    ),
  ]);
  return rows.map((row) => {
    const branch = branches.get(row.branchId);
    const landlord = landlords.find((candidate) => candidate.id === row.landlordId);
    if (!branch || !landlord) throw notFound("Lease");
    const own = months.filter((month) => month.leaseId === row.id);
    const booked = own.filter((month) => month.bookedAt !== null);
    const last = booked.at(-1);
    return {
      id: row.id,
      code: row.code,
      description: row.description,
      branch,
      landlord,
      startOn: row.startOn,
      endOn: periodBounds(monthOf(row.startOn, row.termMonths - 1)).to,
      termMonths: row.termMonths,
      monthlyRentPaisa: row.monthlyRentPaisa,
      discountRateBp: row.discountRateBp,
      presentValuePaisa: row.presentValuePaisa,
      rentTiming: timingOf(row),
      escalation: row.escalation ?? null,
      rightOfUseCostPaisa: row.presentValuePaisa + row.remeasurementPaisa,
      terminatedOn: row.terminatedOn,
      changes: changes
        .filter((change) => change.leaseId === row.id)
        .map((change): LeaseChangeDto => ({
          id: change.id,
          kind: change.kind === "termination" ? "termination" : "renewal",
          effectiveMonth: change.effectiveMonth,
          liabilityBeforePaisa: change.liabilityBeforePaisa,
          liabilityAfterPaisa: change.liabilityAfterPaisa,
          rightOfUseAdjustmentPaisa: change.rightOfUseAdjustmentPaisa,
          penaltyPaisa: change.penaltyPaisa,
          gainPaisa: change.gainPaisa,
          reason: change.reason,
          createdAt: change.createdAt.toISOString(),
        })),
      monthsBooked: booked.length,
      liabilityPaisa:
        row.status === "terminated" ? 0 : last ? last.closingPaisa : row.presentValuePaisa,
      rightOfUseNetPaisa:
        row.status === "terminated"
          ? 0
          : subtractPaisa(
              paisa(row.presentValuePaisa + row.remeasurementPaisa),
              sum(booked, "depreciationPaisa"),
            ),
      status: row.status,
      note: row.note,
      ...(detail
        ? {
            schedule: own.map((month) => ({
              monthNo: month.monthNo,
              month: month.month,
              openingPaisa: month.openingPaisa,
              interestPaisa: month.interestPaisa,
              rentPaisa: month.rentPaisa,
              principalPaisa: month.principalPaisa,
              closingPaisa: month.closingPaisa,
              depreciationPaisa: month.depreciationPaisa,
              booked: month.bookedAt !== null,
            })),
          }
        : {}),
      createdAt: row.createdAt.toISOString(),
      createdBy: users(row.createdBy),
    };
  });
}

export async function get(context: AuthedContext, id: string): Promise<LeaseDto> {
  const [row] = await db.select().from(leases).where(eq(leases.id, id));
  if (!row || !isBranchVisible(context, row.branchId)) throw notFound("Lease");
  const [dto] = await dtos(db, [row], true);
  if (!dto) throw notFound("Lease");
  return dto;
}

export async function list(
  context: AuthedContext,
  query: z.output<typeof leaseListQuerySchema>,
): Promise<{ rows: LeaseDto[]; total: number }> {
  if (query.branchId) assertBranchInScope(context, query.branchId);
  const scope = context.actor.branchIds;
  if (scope !== "all" && scope.size === 0) return { rows: [], total: 0 };
  const where = and(
    scope === "all" ? undefined : inArray(leases.branchId, [...scope]),
    query.branchId ? eq(leases.branchId, query.branchId) : undefined,
    query.status ? eq(leases.status, query.status) : undefined,
  );
  const column = query.sort.field === "startOn" ? leases.startOn : leases.code;
  const { limit, offset } = pageWindow(query);
  const rows = await db
    .select()
    .from(leases)
    .where(where)
    .orderBy(query.sort.direction === "asc" ? asc(column) : desc(column))
    .limit(limit)
    .offset(offset);
  const all = await db.select({ id: leases.id }).from(leases).where(where);
  return { rows: await dtos(db, rows, false), total: all.length };
}

/** Records a lease and recognises it (idempotent on `id`). */
export async function create(
  context: AuthedContext,
  body: z.output<typeof createLeaseBodySchema>,
): Promise<{ lease: LeaseDto; created: boolean }> {
  const [existing] = await db.select().from(leases).where(eq(leases.id, body.id));
  if (existing) {
    if (existing.code !== body.code || existing.monthlyRentPaisa !== body.monthlyRentPaisa) {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "A different lease already has this id");
    }
    return { lease: await get(context, existing.id), created: false };
  }
  assertBranchInScope(context, body.branchId);
  const [landlord] = await db.select().from(suppliers).where(eq(suppliers.id, body.landlordId));
  if (!landlord || !landlord.isActive) throw invalid("landlordId", "Choose an active supplier");
  const [taken] = await db.select({ id: leases.id }).from(leases).where(eq(leases.code, body.code));
  if (taken) throw invalid("code", "Another lease already uses this code");
  // D-159 (Q-FIN13): escalating rents, paid in arrears or in advance.
  const rents = leaseRents({
    monthlyRentPaisa: body.monthlyRentPaisa,
    months: body.termMonths,
    escalation: body.escalation,
  });
  const presentValuePaisa = leasePresentValueOf({
    rents,
    rateBp: body.discountRateBp,
    timing: body.rentTiming,
  });
  const rows = leaseScheduleOf({
    rents,
    rateBp: body.discountRateBp,
    timing: body.rentTiming,
    liabilityPaisa: presentValuePaisa,
    rightOfUsePaisa: presentValuePaisa,
  });
  await db.transaction(async (tx) => {
    const journalEntryId = await posting.post(tx, context, {
      sourceType: "lease",
      sourceId: body.id,
      businessDate: body.startOn,
      branchId: body.branchId,
      memo: `Lease ${body.code}: right-of-use asset`,
      lines: [
        { account: "rou_assets", debitPaisa: presentValuePaisa },
        { account: "lease_liabilities", creditPaisa: presentValuePaisa },
      ],
    });
    await tx.insert(leases).values({
      id: body.id,
      code: body.code,
      description: body.description,
      branchId: body.branchId,
      landlordId: landlord.id,
      startOn: body.startOn,
      termMonths: body.termMonths,
      monthlyRentPaisa: body.monthlyRentPaisa,
      discountRateBp: body.discountRateBp,
      presentValuePaisa,
      rentTiming: body.rentTiming,
      escalation: body.escalation,
      note: body.note,
      journalEntryId,
      createdBy: context.actor.id,
    });
    await tx.insert(leaseMonths).values(
      rows.map((row) => ({
        id: newId(),
        leaseId: body.id,
        month: monthOf(body.startOn, row.monthNo - 1),
        ...row,
      })),
    );
    await audit.record(tx, context, {
      action: "lease.created",
      entityType: "lease",
      entityId: body.id,
      branchId: body.branchId,
      after: { ...body, presentValuePaisa },
    });
  });
  return { lease: await get(context, body.id), created: true };
}

/**
 * Books one month of every lease the caller sees that falls in it: depreciation, interest and
 * the rent billed to the landlord. A lease's months are booked in order and once.
 */
export async function bookMonth(context: AuthedContext, month: string): Promise<LeaseRunResultDto> {
  const scope = context.actor.branchIds;
  const due = await db
    .select({ lease: leases, month: leaseMonths })
    .from(leaseMonths)
    .innerJoin(leases, eq(leases.id, leaseMonths.leaseId))
    .where(
      and(
        eq(leaseMonths.month, month),
        isNull(leaseMonths.bookedAt),
        eq(leases.status, "active"),
        scope === "all" ? undefined : inArray(leases.branchId, [...scope]),
      ),
    );
  if (due.length === 0) {
    throw ruleError(BUSINESS_RULES.LEASE_MONTH, `No lease has ${month} left to book`);
  }
  const { from, to } = periodBounds(month);
  const booked: string[] = [];
  const skipped: LeaseRunResultDto["skipped"][number][] = [];
  for (const { lease, month: row } of due) {
    const done = await db.transaction(async (tx) => {
      // Lock the lease so two runs of the same month book it once.
      await tx.select({ id: leases.id }).from(leases).where(eq(leases.id, lease.id)).for("update");
      const [earliest] = await tx
        .select({ id: leaseMonths.id, month: leaseMonths.month })
        .from(leaseMonths)
        .where(and(eq(leaseMonths.leaseId, lease.id), isNull(leaseMonths.bookedAt)))
        .orderBy(asc(leaseMonths.monthNo))
        .limit(1);
      if (earliest?.id !== row.id) {
        // An earlier month is still open (or this one was booked meanwhile): report, don't
        // hold up the other leases.
        if (earliest) {
          skipped.push({ leaseId: lease.id, code: lease.code, firstUnbookedMonth: earliest.month });
        }
        return false;
      }
      // Rent in advance falls due on the month's first day, in arrears on its last.
      const billedOn = timingOf(lease) === "advance" ? from : to;
      const journalEntryId = await posting.post(tx, context, {
        sourceType: "lease_month",
        sourceId: row.id,
        businessDate: billedOn,
        branchId: lease.branchId,
        memo: `Lease ${lease.code} ${month}`,
        lines: [
          { account: "rou_depreciation", debitPaisa: row.depreciationPaisa },
          { account: "rou_accumulated_depreciation", creditPaisa: row.depreciationPaisa },
          { account: "lease_interest", debitPaisa: row.interestPaisa },
          { account: "lease_liabilities", creditPaisa: row.interestPaisa },
          { account: "lease_liabilities", debitPaisa: row.rentPaisa },
          { account: "accounts_payable", creditPaisa: row.rentPaisa },
        ],
      });
      await supplierLedger.post(tx, context, {
        supplierId: lease.landlordId,
        branchId: lease.branchId,
        businessDate: billedOn,
        type: "rent",
        refType: "lease_month",
        refId: row.id,
        creditPaisa: paisa(row.rentPaisa),
        note: `Rent ${month}, lease ${lease.code}`,
      });
      await tx
        .update(leaseMonths)
        .set({ bookedAt: new Date(), journalEntryId })
        .where(eq(leaseMonths.id, row.id));
      if (row.monthNo === lease.termMonths) {
        await tx.update(leases).set({ status: "ended" }).where(eq(leases.id, lease.id));
      }
      await audit.record(tx, context, {
        action: "lease.booked",
        entityType: "lease",
        entityId: lease.id,
        branchId: lease.branchId,
        after: {
          month,
          depreciationPaisa: row.depreciationPaisa,
          interestPaisa: row.interestPaisa,
          rentPaisa: row.rentPaisa,
        },
      });
      return true;
    });
    if (done) booked.push(lease.id);
  }
  return { booked, skipped };
}

/** FIN-13: book expense against the cash rent of the same months, per lease, for a tax year. */
export async function taxReport(
  context: AuthedContext,
  fiscalYearStart: number,
): Promise<LeaseTaxRowDto[]> {
  const from = `${fiscalYearStart}-07`;
  const to = `${fiscalYearStart + 1}-06`;
  const scope = context.actor.branchIds;
  const rows = await db
    .select({ lease: leases, month: leaseMonths })
    .from(leaseMonths)
    .innerJoin(leases, eq(leases.id, leaseMonths.leaseId))
    .where(scope === "all" ? undefined : inArray(leases.branchId, [...scope]))
    .orderBy(asc(leases.code), asc(leaseMonths.monthNo));
  const byLease = new Map<string, { lease: LeaseRow; months: MonthRow[] }>();
  for (const row of rows) {
    if (row.month.bookedAt === null || row.month.month < from || row.month.month > to) continue;
    const entry = byLease.get(row.lease.id) ?? { lease: row.lease, months: [] };
    entry.months.push(row.month);
    byLease.set(row.lease.id, entry);
  }
  return [...byLease.values()].map(({ lease, months }) => {
    const depreciation = sum(months, "depreciationPaisa");
    const interest = sum(months, "interestPaisa");
    const book = addPaisa(depreciation, interest);
    const rent = sum(months, "rentPaisa");
    return {
      lease: { id: lease.id, code: lease.code, description: lease.description },
      depreciationPaisa: depreciation,
      interestPaisa: interest,
      bookExpensePaisa: book,
      rentPaisa: rent,
      differencePaisa: subtractPaisa(rent, book),
    };
  });
}

// ---------------------------------------------------------------------------------------------
// D-159 (Q-FIN13): renewal (re-measurement) and early termination

type LockedLease = { lease: LeaseRow; months: MonthRow[] };

async function lockLease(tx: Tx, context: AuthedContext, id: string): Promise<LockedLease> {
  const [lease] = await tx.select().from(leases).where(eq(leases.id, id)).for("update");
  if (!lease || !isBranchVisible(context, lease.branchId)) throw notFound("Lease");
  if (lease.status !== "active") {
    throw conflictError(CONFLICT_REASONS.INVALID_STATE, `This lease has ${lease.status}`, {
      status: lease.status,
    });
  }
  const months = await tx
    .select()
    .from(leaseMonths)
    .where(eq(leaseMonths.leaseId, id))
    .orderBy(asc(leaseMonths.monthNo));
  return { lease, months };
}

/** What the lease carries now: the liability and the right-of-use asset's cost and net. */
function carrying({ lease, months }: LockedLease) {
  const booked = months.filter((month) => month.bookedAt !== null);
  const last = booked.at(-1);
  const costPaisa = lease.presentValuePaisa + lease.remeasurementPaisa;
  const depreciatedPaisa = Number(sum(booked, "depreciationPaisa"));
  return {
    booked,
    open: months.filter((month) => month.bookedAt === null),
    liabilityPaisa: last ? last.closingPaisa : lease.presentValuePaisa,
    costPaisa,
    depreciatedPaisa,
    netPaisa: costPaisa - depreciatedPaisa,
  };
}

/**
 * Renews (extends) a lease: the months not booked yet and the added ones are re-measured at the
 * revised rate from the first unbooked month (IFRS 16 §40); the change in the liability adjusts the
 * right-of-use asset — a decrease beyond the asset's carrying amount is a gain.
 */
export async function renew(
  context: AuthedContext,
  id: string,
  body: z.output<typeof renewLeaseBodySchema>,
): Promise<LeaseDto> {
  await db.transaction(async (tx) => {
    const [done] = await tx.select().from(leaseChanges).where(eq(leaseChanges.id, body.id));
    if (done) {
      if (done.leaseId !== id) {
        throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "A different change has this id");
      }
      return;
    }
    const locked = await lockLease(tx, context, id);
    const { lease } = locked;
    const now = carrying(locked);
    if (lease.termMonths + body.extraMonths > 720) {
      throw invalid("extraMonths", "A lease runs at most 60 years");
    }
    const lastRent = locked.months.at(-1)?.rentPaisa ?? lease.monthlyRentPaisa;
    const escalation: LeaseEscalation | null =
      body.escalation === undefined ? (lease.escalation ?? null) : body.escalation;
    const rents = [
      ...now.open.map((month) => month.rentPaisa),
      ...leaseRents({
        monthlyRentPaisa: body.monthlyRentPaisa ?? lastRent,
        months: body.extraMonths,
        escalation,
      }),
    ];
    const rateBp = body.discountRateBp ?? lease.discountRateBp;
    const timing = timingOf(lease);
    const newLiability = Number(leasePresentValueOf({ rents, rateBp, timing }));
    const change = newLiability - now.liabilityPaisa;
    // A fall in the liability first comes off the asset; beyond it, it is a gain.
    const assetChange = change >= 0 ? change : -Math.min(-change, now.netPaisa);
    const gainPaisa = assetChange - change;
    const firstNo = (now.booked.at(-1)?.monthNo ?? 0) + 1;
    const effectiveMonth = monthOf(lease.startOn, firstNo - 1);
    const rows = leaseScheduleOf({
      rents,
      rateBp,
      timing,
      liabilityPaisa: newLiability,
      rightOfUsePaisa: now.netPaisa + assetChange,
      firstMonthNo: firstNo,
    });
    const effectiveOn = periodBounds(effectiveMonth).from;
    const journalEntryId =
      change !== 0
        ? await posting.post(tx, context, {
            sourceType: "lease_change",
            sourceId: body.id,
            businessDate: effectiveOn,
            branchId: lease.branchId,
            memo: `Lease ${lease.code} renewed: liability re-measured`,
            lines:
              change > 0
                ? [
                    { account: "rou_assets", debitPaisa: change },
                    { account: "lease_liabilities", creditPaisa: change },
                  ]
                : [
                    { account: "lease_liabilities", debitPaisa: -change },
                    { account: "rou_assets", creditPaisa: -assetChange },
                    { account: "asset_disposal", creditPaisa: gainPaisa },
                  ],
          })
        : null;
    for (const month of now.open) {
      await tx.delete(leaseMonths).where(eq(leaseMonths.id, month.id));
    }
    await tx.insert(leaseMonths).values(
      rows.map((row) => ({
        id: newId(),
        leaseId: id,
        month: monthOf(lease.startOn, row.monthNo - 1),
        ...row,
      })),
    );
    await tx
      .update(leases)
      .set({
        termMonths: lease.termMonths + body.extraMonths,
        discountRateBp: rateBp,
        escalation,
        remeasurementPaisa: lease.remeasurementPaisa + assetChange,
      })
      .where(eq(leases.id, id));
    await tx.insert(leaseChanges).values({
      id: body.id,
      leaseId: id,
      branchId: lease.branchId,
      kind: "renewal",
      effectiveMonth,
      liabilityBeforePaisa: now.liabilityPaisa,
      liabilityAfterPaisa: newLiability,
      rightOfUseAdjustmentPaisa: assetChange,
      gainPaisa,
      reason: body.reason,
      details: { extraMonths: body.extraMonths, rateBp, firstRentPaisa: rents[0] ?? null },
      journalEntryId,
      createdBy: context.actor.id,
    });
    await audit.record(tx, context, {
      action: "lease.renewed",
      entityType: "lease",
      entityId: id,
      branchId: lease.branchId,
      before: { termMonths: lease.termMonths, liabilityPaisa: now.liabilityPaisa },
      after: { termMonths: lease.termMonths + body.extraMonths, liabilityPaisa: newLiability },
      reason: body.reason,
    });
  });
  return get(context, id);
}

/**
 * Ends a lease early from `fromMonth`: every earlier month must be booked, no later one is. The
 * liability and the right-of-use asset come off, a payment for ending early is billed to the
 * landlord, and the difference is a gain or loss (IFRS 16 §46).
 */
export async function terminate(
  context: AuthedContext,
  id: string,
  body: z.output<typeof terminateLeaseBodySchema>,
): Promise<LeaseDto> {
  await db.transaction(async (tx) => {
    const [done] = await tx.select().from(leaseChanges).where(eq(leaseChanges.id, body.id));
    if (done) {
      if (done.leaseId !== id) {
        throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "A different change has this id");
      }
      return;
    }
    const locked = await lockLease(tx, context, id);
    const { lease } = locked;
    const target = locked.months.find((month) => month.month === body.fromMonth);
    if (!target) throw invalid("fromMonth", "The lease does not run in that month");
    const now = carrying(locked);
    const earlierOpen = now.open.find((month) => month.monthNo < target.monthNo);
    if (earlierOpen) {
      throw ruleError(
        BUSINESS_RULES.LEASE_MONTH,
        `Book ${earlierOpen.month} first; a lease ends after its used months are booked`,
        { firstUnbookedMonth: earlierOpen.month },
      );
    }
    if (target.bookedAt !== null) {
      throw ruleError(BUSINESS_RULES.LEASE_MONTH, `${body.fromMonth} is booked already`, {
        month: body.fromMonth,
      });
    }
    const endedOn =
      target.monthNo === 1
        ? lease.startOn
        : periodBounds(monthOf(lease.startOn, target.monthNo - 2)).to;
    // Liability and accumulated depreciation off, the asset's cost off, the payment owed.
    const gainPaisa = now.liabilityPaisa + now.depreciatedPaisa - now.costPaisa - body.penaltyPaisa;
    const journalEntryId = await posting.post(tx, context, {
      sourceType: "lease_change",
      sourceId: body.id,
      businessDate: endedOn,
      branchId: lease.branchId,
      memo: `Lease ${lease.code} ended early`,
      lines: [
        { account: "lease_liabilities", debitPaisa: now.liabilityPaisa },
        { account: "rou_accumulated_depreciation", debitPaisa: now.depreciatedPaisa },
        { account: "rou_assets", creditPaisa: now.costPaisa },
        { account: "accounts_payable", creditPaisa: body.penaltyPaisa },
        gainPaisa >= 0
          ? { account: "asset_disposal", creditPaisa: gainPaisa }
          : { account: "asset_disposal", debitPaisa: -gainPaisa },
      ],
    });
    if (body.penaltyPaisa > 0) {
      await supplierLedger.post(tx, context, {
        supplierId: lease.landlordId,
        branchId: lease.branchId,
        businessDate: endedOn,
        type: "rent",
        refType: "lease_change",
        refId: body.id,
        creditPaisa: paisa(body.penaltyPaisa),
        note: `Ending lease ${lease.code} early`,
      });
    }
    for (const month of now.open) {
      await tx.delete(leaseMonths).where(eq(leaseMonths.id, month.id));
    }
    await tx
      .update(leases)
      .set({ status: "terminated", terminatedOn: endedOn })
      .where(eq(leases.id, id));
    await tx.insert(leaseChanges).values({
      id: body.id,
      leaseId: id,
      branchId: lease.branchId,
      kind: "termination",
      effectiveMonth: body.fromMonth,
      liabilityBeforePaisa: now.liabilityPaisa,
      liabilityAfterPaisa: 0,
      rightOfUseAdjustmentPaisa: -now.netPaisa,
      penaltyPaisa: body.penaltyPaisa,
      gainPaisa,
      reason: body.reason,
      journalEntryId,
      createdBy: context.actor.id,
    });
    await audit.record(tx, context, {
      action: "lease.terminated",
      entityType: "lease",
      entityId: id,
      branchId: lease.branchId,
      before: { status: lease.status, liabilityPaisa: now.liabilityPaisa },
      after: { status: "terminated", fromMonth: body.fromMonth, gainPaisa },
      reason: body.reason,
    });
  });
  return get(context, id);
}

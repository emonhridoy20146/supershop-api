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
  leaseSchedule,
  paisa,
  periodBounds,
  subtractPaisa,
  type LeaseDto,
  type LeaseRunResultDto,
  type LeaseTaxRowDto,
  type createLeaseBodySchema,
  type leaseListQuerySchema,
} from "@supershop/shared";
import { and, asc, desc, eq, inArray, isNull } from "drizzle-orm";
import type { z } from "zod";
import { db, type DbOrTx } from "../../db/client";
import { leaseMonths, leases, suppliers } from "../../db/schema";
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
      monthsBooked: booked.length,
      liabilityPaisa: last ? last.closingPaisa : row.presentValuePaisa,
      rightOfUseNetPaisa: subtractPaisa(
        paisa(row.presentValuePaisa),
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
  const { presentValuePaisa, rows } = leaseSchedule({
    monthlyRentPaisa: body.monthlyRentPaisa,
    months: body.termMonths,
    rateBp: body.discountRateBp,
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
  const { to } = periodBounds(month);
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
      const journalEntryId = await posting.post(tx, context, {
        sourceType: "lease_month",
        sourceId: row.id,
        businessDate: to,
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
        businessDate: to,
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

/**
 * MKT-07 (task 7.6, D-168): the referral programme. Each customer has a referral code; a new
 * customer who names one is recorded as referred (once, never by themself, and only while they
 * have bought nothing yet). Job `referral-qualify` (hourly) rewards both with loyalty points when
 * the new customer's spend (sales less returns) reaches `loyalty.referralMinSpendPaisa` within
 * `loyalty.referralWindowDays`; past the window the referral lapses. A referrer is rewarded at most
 * `loyalty.referralMonthlyCap` times a calendar month (later ones stay pending until next month).
 */
import { randomInt } from "node:crypto";
import {
  BUSINESS_RULES,
  CONFLICT_REASONS,
  addBusinessDays,
  businessDateEnd,
  businessDateOf,
  businessDateStart,
  type ReferralCodeDto,
  type ReferralDto,
  type cancelReferralBodySchema,
  type createReferralBodySchema,
  type referralListQuerySchema,
} from "@supershop/shared";
import { and, eq, gte, lt, or, type SQL } from "drizzle-orm";
import type { z } from "zod";
import { db } from "../../db/client";
import { referrals } from "../../db/schema";
import { AppError, conflictError, notFound, ruleError } from "../../lib/errors";
import { newId } from "../../lib/ids";
import { pageWindow } from "../../lib/pagination";
import { systemContext, type AuthedContext, type RequestContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import * as pointsService from "../customers/points.service";
import { getSetting } from "../org/settings.service";
import * as repository from "./referrals.repository";
import type { ReferralRow } from "./referrals.repository";

const CODE_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";

function randomReferralCode(): string {
  let code = "";
  for (let i = 0; i < 7; i += 1) code += CODE_ALPHABET.charAt(randomInt(CODE_ALPHABET.length));
  return code;
}

/** The customer's code, made the first time it is asked for. */
export async function codeOf(customerId: string): Promise<ReferralCodeDto> {
  const customer = await repository.customerBrief(db, customerId);
  if (!customer) throw notFound("Customer");
  let code = customer.referralCode;
  while (code === null) {
    const candidate = randomReferralCode();
    if (await repository.setReferralCode(db, customerId, candidate)) code = candidate;
    else code = (await repository.customerBrief(db, customerId))?.referralCode ?? null;
  }
  const counts = await repository.countsOf(db, customerId);
  return { customerId, code, referrals: counts.total, rewarded: counts.rewarded };
}

async function toDtos(rows: readonly ReferralRow[]): Promise<ReferralDto[]> {
  const people = await repository.customersOf(
    db,
    rows.flatMap((row) => [row.referrerId, row.refereeId]),
  );
  const person = (id: string) => {
    const found = people.get(id);
    return { id, name: found?.name ?? "", code: found?.code ?? "" };
  };
  return rows.map((row) => ({
    id: row.id,
    referrer: person(row.referrerId),
    referee: person(row.refereeId),
    status: row.status,
    qualifyBy: row.qualifyBy,
    qualifyingSale: row.qualifyingSaleId
      ? { id: row.qualifyingSaleId, number: row.qualifyingSaleNumber ?? "" }
      : null,
    referrerPoints: row.referrerPoints,
    refereePoints: row.refereePoints,
    cancelReason: row.cancelReason,
    createdAt: row.createdAt.toISOString(),
    rewardedAt: row.rewardedAt?.toISOString() ?? null,
  }));
}

export async function get(id: string): Promise<ReferralDto> {
  const row = await repository.findReferral(db, id);
  if (!row) throw notFound("Referral");
  const [dto] = await toDtos([row]);
  if (!dto) throw notFound("Referral");
  return dto;
}

export async function list(
  query: z.output<typeof referralListQuerySchema>,
): Promise<{ rows: ReferralDto[]; total: number }> {
  const filters: (SQL | undefined)[] = [
    query.status ? eq(referrals.status, query.status) : undefined,
    query.customerId
      ? or(eq(referrals.referrerId, query.customerId), eq(referrals.refereeId, query.customerId))
      : undefined,
    query.from ? gte(referrals.createdAt, businessDateStart(query.from)) : undefined,
    query.to ? lt(referrals.createdAt, businessDateEnd(query.to)) : undefined,
  ];
  const { rows, total } = await repository.listReferrals(
    db,
    and(...filters),
    query.sort.direction === "asc",
    pageWindow(query),
  );
  return { rows: await toDtos(rows), total };
}

function invalid(path: string, message: string): AppError {
  return new AppError("VALIDATION_FAILED", "Check the highlighted fields", [{ path, message }]);
}

export async function create(
  context: AuthedContext,
  body: z.output<typeof createReferralBodySchema>,
): Promise<{ referral: ReferralDto; created: boolean }> {
  const existing = await repository.findReferral(db, body.id);
  if (existing) {
    if (existing.refereeId !== body.refereeId) {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "A different referral has this id");
    }
    return { referral: await get(body.id), created: false };
  }
  if (!(await getSetting("loyalty.referralEnabled", undefined, db))) {
    throw ruleError(BUSINESS_RULES.REFERRAL_INVALID, "The referral programme is switched off");
  }
  const referrer = body.referrerCode
    ? await repository.customerByCode(db, body.referrerCode)
    : await repository.customerBrief(db, body.referrerId ?? "");
  if (!referrer?.isActive) {
    throw invalid(
      body.referrerCode ? "referrerCode" : "referrerId",
      "No active customer has this code",
    );
  }
  const referee = await repository.customerBrief(db, body.refereeId);
  if (!referee?.isActive)
    throw invalid("refereeId", "This customer does not exist or is deactivated");
  if (referee.id === referrer.id) {
    throw ruleError(BUSINESS_RULES.REFERRAL_INVALID, "A customer cannot refer themself");
  }
  if (await repository.hasPurchases(db, referee.id)) {
    throw ruleError(
      BUSINESS_RULES.REFERRAL_INVALID,
      "Only a new customer, before their first purchase, can be referred",
    );
  }
  const days = await getSetting("loyalty.referralWindowDays", undefined, db);
  const today = businessDateOf(new Date());
  try {
    await db.transaction(async (tx) => {
      await repository.insertReferral(tx, {
        id: body.id,
        referrerId: referrer.id,
        refereeId: referee.id,
        qualifyBy: addBusinessDays(today, days),
        createdBy: context.actor.id,
      });
      await audit.record(tx, context, {
        action: "referral.created",
        entityType: "referral",
        entityId: body.id,
        branchId: context.branchId,
        after: { referrerId: referrer.id, refereeId: referee.id },
      });
    });
  } catch (error) {
    if (repository.isRefereeTaken(error)) {
      throw ruleError(BUSINESS_RULES.REFERRAL_INVALID, "This customer was referred already");
    }
    throw error;
  }
  return { referral: await get(body.id), created: true };
}

export async function cancel(
  context: AuthedContext,
  id: string,
  body: z.output<typeof cancelReferralBodySchema>,
): Promise<ReferralDto> {
  await db.transaction(async (tx) => {
    const row = await repository.lockReferral(tx, id);
    if (!row) throw notFound("Referral");
    if (row.status !== "pending" && row.status !== "qualified") {
      throw conflictError(
        CONFLICT_REASONS.INVALID_STATE,
        "Only a referral not yet rewarded can be cancelled",
      );
    }
    await repository.updateReferral(tx, id, {
      status: "cancelled",
      cancelReason: body.reason,
      cancelledAt: new Date(),
      cancelledBy: context.actor.id,
    });
    await audit.record(tx, context, {
      action: "referral.cancelled",
      entityType: "referral",
      entityId: id,
      branchId: null,
      before: { status: row.status },
      after: { status: "cancelled" },
      reason: body.reason,
    });
  });
  return get(id);
}

/** Job `referral-qualify`: rewards qualified referrals and lapses the expired ones. */
export async function qualifyAll(
  now = new Date(),
  context: RequestContext = systemContext(`job:referral-qualify:${newId()}`),
): Promise<{ rewarded: number; lapsed: number }> {
  const today = businessDateOf(now);
  const minSpend = await getSetting("loyalty.referralMinSpendPaisa", undefined, db);
  const referrerPoints = await getSetting("loyalty.referrerPoints", undefined, db);
  const refereePoints = await getSetting("loyalty.refereePoints", undefined, db);
  const cap = await getSetting("loyalty.referralMonthlyCap", undefined, db);
  let rewarded = 0;
  let lapsed = 0;
  for (const pending of await repository.pendingReferrals(db)) {
    const spend = await repository.spendSinceReferral(db, pending);
    const qualified =
      pending.status === "qualified" || (spend.totalPaisa >= minSpend && spend.lastSaleId !== null);
    if (!qualified) {
      if (pending.qualifyBy < today) {
        await db.transaction(async (tx) => {
          const row = await repository.lockReferral(tx, pending.id);
          if (row?.status !== "pending") return;
          await repository.updateReferral(tx, pending.id, {
            status: "cancelled",
            cancelReason: "No qualifying purchase in time",
            cancelledAt: now,
          });
          await audit.record(tx, context, {
            action: "referral.cancelled",
            entityType: "referral",
            entityId: pending.id,
            branchId: null,
            before: { status: "pending" },
            after: { status: "cancelled", reason: "lapsed" },
          });
          lapsed += 1;
        });
      }
      continue;
    }
    if ((await repository.rewardedThisMonth(db, pending.referrerId, today)) >= cap) {
      // Over this month's cap: kept as qualified (it no longer lapses) and paid next month.
      if (pending.status === "pending") {
        await db.transaction((tx) =>
          repository.updateReferral(tx, pending.id, {
            status: "qualified",
            qualifyingSaleId: spend.lastSaleId,
            qualifyingSaleNumber: spend.lastSaleNumber,
          }),
        );
      }
      continue;
    }
    await db.transaction(async (tx) => {
      const row = await repository.lockReferral(tx, pending.id);
      if (row?.status !== "pending" && row?.status !== "qualified") return;
      const post = (customerId: string, points: number) =>
        points > 0
          ? pointsService.post(tx, {
              customerId,
              branchId: spend.branchId,
              type: "earn",
              points,
              businessDate: today,
              refType: "referral",
              refId: pending.id,
              note: "Referral reward",
              createdBy: null,
            })
          : Promise.resolve(null);
      await post(pending.referrerId, referrerPoints);
      await post(pending.refereeId, refereePoints);
      await repository.updateReferral(tx, pending.id, {
        status: "rewarded",
        qualifyingSaleId: row.qualifyingSaleId ?? spend.lastSaleId,
        qualifyingSaleNumber: row.qualifyingSaleNumber ?? spend.lastSaleNumber,
        referrerPoints,
        refereePoints,
        rewardedAt: now,
      });
      await audit.record(tx, context, {
        action: "referral.rewarded",
        entityType: "referral",
        entityId: pending.id,
        branchId: spend.branchId,
        before: { status: row.status },
        after: { status: "rewarded", referrerPoints, refereePoints, spendPaisa: spend.totalPaisa },
      });
      rewarded += 1;
    });
  }
  return { rewarded, lapsed };
}

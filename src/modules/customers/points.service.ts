/**
 * The loyalty points ledger (CUS-03, docs/07 §11): the only writer of `points_ledger` and the
 * cached `customer_points` balance, always together, under a lock on the balance row. Earned
 * points (and points added by hand) are lots that expire `loyalty.expiryMonths` after the day
 * they were earned, oldest first, by the nightly job.
 */
import {
  BUSINESS_RULES,
  businessDateOf,
  expiringPoints,
  pointsExpiryDate,
  type PointsEntryType,
} from "@supershop/shared";
import { db, type Tx } from "../../db/client";
import { AppError, ruleError } from "../../lib/errors";
import { newId } from "../../lib/ids";
import type { RequestContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import { getSetting } from "../org/settings.service";
import * as pointsRepository from "./points.repository";

/** The sign each entry type must have. */
const SIGN: Readonly<Record<PointsEntryType, 1 | -1 | 0>> = {
  earn: 1,
  redeem: -1,
  reverse: -1,
  restore: 1,
  expire: -1,
  adjust: 0,
  change: 0,
};

export interface PointsPosting {
  readonly id?: string;
  readonly customerId: string;
  readonly branchId: string | null;
  readonly type: PointsEntryType;
  /** Signed: earned and restored points are positive, everything else negative. */
  readonly points: number;
  readonly businessDate: string;
  readonly refType?: string | null;
  readonly refId?: string | null;
  readonly note?: string | null;
  readonly createdBy: string | null;
  /**
   * Take only what the balance holds instead of refusing (reversing points the customer has
   * already spent). The result says how many points were really posted.
   */
  readonly clampToBalance?: boolean;
  /** Points moved between customers (CUS-06) keep their earliest expiry instead of a new one. */
  readonly expiresOn?: string | null;
}

export interface PointsPosted {
  readonly id: string | null;
  readonly points: number;
  readonly balanceAfter: number;
}

/** Posts one entry; the caller's transaction also holds the document it belongs to. */
export async function post(tx: Tx, posting: PointsPosting): Promise<PointsPosted> {
  const sign = SIGN[posting.type];
  if (
    !Number.isSafeInteger(posting.points) ||
    posting.points === 0 ||
    (sign !== 0 && Math.sign(posting.points) !== sign)
  ) {
    throw new AppError("INTERNAL", `invalid ${posting.type} points: ${posting.points}`);
  }
  const balance = await pointsRepository.lockBalance(tx, posting.customerId);
  let points = posting.points;
  if (balance + points < 0) {
    if (!posting.clampToBalance) {
      throw ruleError(
        BUSINESS_RULES.POINTS_INSUFFICIENT,
        "The customer does not have enough points",
        {
          balance,
          needed: -points,
        },
      );
    }
    points = -balance;
  }
  if (points === 0) return { id: null, points: 0, balanceAfter: balance };
  let expiresOn: string | null = null;
  if (points > 0 && posting.expiresOn !== undefined) {
    expiresOn = posting.expiresOn;
  } else if (points > 0 && (posting.type === "earn" || posting.type === "adjust")) {
    const months = await getSetting("loyalty.expiryMonths", undefined, tx);
    expiresOn = months > 0 ? pointsExpiryDate(posting.businessDate, months) : null;
  }
  const id = posting.id ?? newId();
  const balanceAfter = balance + points;
  await pointsRepository.insertEntry(tx, {
    id,
    customerId: posting.customerId,
    branchId: posting.branchId,
    type: posting.type,
    points,
    balanceAfter,
    businessDate: posting.businessDate,
    expiresOn,
    refType: posting.refType ?? null,
    refId: posting.refId ?? null,
    note: posting.note ?? null,
    createdBy: posting.createdBy,
  });
  await pointsRepository.setBalance(tx, posting.customerId, balanceAfter);
  return { id, points, balanceAfter };
}

/** Points that the nightly expiry takes now for one customer (0 when none are due). */
export async function expireDue(
  tx: Tx,
  context: RequestContext,
  customerId: string,
  today: string,
): Promise<number> {
  await pointsRepository.lockBalance(tx, customerId);
  const facts = await pointsRepository.expiryFacts(tx, customerId);
  const due = expiringPoints({
    lots: facts.lots.map((lot) => ({
      id: lot.id,
      points: lot.points,
      earnedOn: lot.earnedOn,
      expiresOn: lot.expiresOn ?? "9999-12-31",
    })),
    usedPoints: facts.usedPoints,
    today,
  });
  if (due.points === 0) return 0;
  const posted = await post(tx, {
    customerId,
    branchId: null,
    type: "expire",
    points: -due.points,
    businessDate: today,
    refType: "points_expiry",
    note: `Expired ${due.lots.length} lot(s)`,
    createdBy: null,
    clampToBalance: true,
  });
  if (posted.points === 0) return 0;
  await audit.record(tx, context, {
    action: "points.expired",
    entityType: "customer",
    entityId: customerId,
    branchId: null,
    after: { points: -posted.points, balanceAfter: posted.balanceAfter, lots: due.lots },
  });
  return -posted.points;
}

/** The nightly run over every customer with a lot that has come due. */
export async function expireAllDue(
  context: RequestContext,
  now = new Date(),
): Promise<{ customers: number; points: number }> {
  const today = businessDateOf(now);
  const customerIds = await pointsRepository.customersWithDueLots(db, today);
  let points = 0;
  let customers = 0;
  for (const customerId of customerIds) {
    const expired = await db.transaction((tx) => expireDue(tx, context, customerId, today));
    if (expired > 0) {
      customers += 1;
      points += expired;
    }
  }
  return { customers, points };
}

/** What expires within `days` if not used, and when the next lot expires (FIFO). */
export async function expiringSoon(
  customerId: string,
  now = new Date(),
  days = 30,
): Promise<{ points: number; nextExpiryOn: string | null }> {
  const facts = await pointsRepository.expiryFacts(db, customerId);
  const horizon = businessDateOf(new Date(now.getTime() + days * 86_400_000));
  const lots = facts.lots.map((lot) => ({
    id: lot.id,
    points: lot.points,
    earnedOn: lot.earnedOn,
    expiresOn: lot.expiresOn ?? "9999-12-31",
  }));
  const due = expiringPoints({ lots, usedPoints: facts.usedPoints, today: horizon });
  const next = lots
    .filter((lot) => due.lots.some((d) => d.lotId === lot.id))
    .map((lot) => lot.expiresOn)
    .sort()[0];
  return { points: due.points, nextExpiryOn: next ?? null };
}

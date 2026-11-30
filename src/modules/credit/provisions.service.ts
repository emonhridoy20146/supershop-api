/**
 * CRD-22: the doubtful-debt provision. Open credit bills are aged (days since the bill) and each
 * age bucket is provided for at its rate (`credit.provisionRatesBp`), by branch. Posting moves
 * the provision account to what is needed: Dr doubtful-debt expense / Cr provision for an
 * increase, the reverse for a release. It is kept apart from write-off: a write-off removes a
 * bill from receivables (bad debt), the provision only estimates what may not be collected.
 * Company-wide, owner only (`credit.write_off`).
 */
import {
  addPaisa,
  BUSINESS_RULES,
  businessDateOf,
  businessDaysBetween,
  CONFLICT_REASONS,
  CREDIT_AGEING_BUCKETS,
  creditAgeingBucket,
  paisa,
  provisionFor,
  subtractPaisa,
  type CreditAgeingBucket,
  type CreditProvisionBranchDto,
  type CreditProvisionDto,
  type CreditProvisionPreviewDto,
} from "@supershop/shared";
import { asc } from "drizzle-orm";
import { db, type DbOrTx } from "../../db/client";
import { branches } from "../../db/schema";
import { AppError, conflictError, notFound, ruleError } from "../../lib/errors";
import { pageWindow } from "../../lib/pagination";
import type { AuthedContext } from "../../lib/request-context";
import * as posting from "../accounting/posting.service";
import * as audit from "../audit/audit.service";
import { getSetting } from "../org/settings.service";
import * as reportsRepository from "./credit-reports.repository";
import * as provisionsRepository from "./provisions.repository";
import type { CreditProvisionView } from "./provisions.repository";

type Buckets = Record<CreditAgeingBucket, number>;

function emptyBuckets(): Buckets {
  return Object.fromEntries(CREDIT_AGEING_BUCKETS.map((bucket) => [bucket, 0])) as Buckets;
}

/** What the open bills need against what the provision account holds, by branch. */
export async function computeProvision(
  database: DbOrTx,
  asOf: string,
): Promise<CreditProvisionPreviewDto> {
  const [rates, items, balances, branchRows] = await Promise.all([
    getSetting("credit.provisionRatesBp", undefined, database),
    reportsRepository.openItems(database, { branchIds: "all", asOf }),
    provisionsRepository.provisionBalances(database),
    database
      .select({ id: branches.id, code: branches.code, name: branches.name })
      .from(branches)
      .orderBy(asc(branches.code)),
  ]);
  const outstanding = new Map<string, Buckets>();
  for (const { item } of items) {
    const open = subtractPaisa(
      subtractPaisa(paisa(item.amountPaisa), paisa(item.paidPaisa)),
      paisa(item.creditedPaisa),
    );
    if (open <= 0) continue;
    const bucket = creditAgeingBucket(businessDaysBetween(item.businessDate, asOf));
    const byBucket = outstanding.get(item.branchId) ?? emptyBuckets();
    byBucket[bucket] = addPaisa(paisa(byBucket[bucket]), open);
    outstanding.set(item.branchId, byBucket);
  }
  const bucketTotals = emptyBuckets();
  const bucketRequired = emptyBuckets();
  const branchList: CreditProvisionBranchDto[] = [];
  for (const branch of branchRows) {
    const byBucket = outstanding.get(branch.id) ?? emptyBuckets();
    let required = paisa(0);
    for (const bucket of CREDIT_AGEING_BUCKETS) {
      const need = provisionFor(paisa(byBucket[bucket]), rates[bucket]);
      required = addPaisa(required, need);
      bucketTotals[bucket] = addPaisa(paisa(bucketTotals[bucket]), paisa(byBucket[bucket]));
      bucketRequired[bucket] = addPaisa(paisa(bucketRequired[bucket]), need);
    }
    const current = balances.get(branch.id) ?? 0;
    if (required === 0 && current === 0) continue;
    branchList.push({
      branch,
      requiredPaisa: required,
      currentPaisa: current,
      changePaisa: subtractPaisa(required, paisa(current)),
    });
  }
  if ((balances.get(null) ?? 0) !== 0) {
    // Every provision line is posted with a branch; a company-level balance means a manual entry.
    throw new AppError("INTERNAL", "the provision account has a balance without a branch");
  }
  const requiredPaisa = addPaisa(...branchList.map((row) => paisa(row.requiredPaisa)));
  const currentPaisa = addPaisa(...branchList.map((row) => paisa(row.currentPaisa)));
  return {
    asOf,
    buckets: CREDIT_AGEING_BUCKETS.map((bucket) => ({
      bucket,
      outstandingPaisa: bucketTotals[bucket],
      rateBp: rates[bucket],
      requiredPaisa: bucketRequired[bucket],
    })),
    branches: branchList,
    requiredPaisa,
    currentPaisa,
    changePaisa: subtractPaisa(requiredPaisa, currentPaisa),
  };
}

function assertAsOf(asOf: string, today: string) {
  if (asOf > today) {
    throw new AppError("VALIDATION_FAILED", "The provision date cannot be in the future", [
      { path: "asOf", message: "Use today or an earlier date" },
    ]);
  }
}

export async function preview(
  _context: AuthedContext,
  query: { asOf?: string | undefined },
): Promise<CreditProvisionPreviewDto> {
  const today = businessDateOf(new Date());
  const asOf = query.asOf ?? today;
  assertAsOf(asOf, today);
  return computeProvision(db, asOf);
}

interface StoredDetail {
  readonly buckets: CreditProvisionPreviewDto["buckets"];
  readonly branches: CreditProvisionPreviewDto["branches"];
}

function dto(view: CreditProvisionView): CreditProvisionDto {
  const { provision } = view;
  const detail = provision.detail as unknown as StoredDetail;
  return {
    id: provision.id,
    asOf: provision.asOf,
    buckets: detail.buckets,
    branches: detail.branches,
    requiredPaisa: provision.requiredPaisa,
    currentPaisa: provision.previousPaisa,
    changePaisa: provision.changePaisa,
    reason: provision.reason,
    journalEntryId: provision.journalEntryId,
    createdBy:
      provision.createdBy && view.userName !== null
        ? { id: provision.createdBy, name: view.userName }
        : null,
    createdAt: provision.createdAt.toISOString(),
  };
}

export async function get(_context: AuthedContext, id: string): Promise<CreditProvisionDto> {
  const view = await provisionsRepository.find(db, id);
  if (!view) throw notFound("Provision");
  return dto(view);
}

export async function list(
  _context: AuthedContext,
  query: { page: number; pageSize: number },
): Promise<{ rows: CreditProvisionDto[]; total: number }> {
  const { rows, total } = await provisionsRepository.list(db, pageWindow(query));
  return { rows: rows.map(dto), total };
}

/** Posts the change in the provision. Idempotent on `id`. */
export async function post(
  context: AuthedContext,
  body: { readonly id: string; readonly asOf?: string | undefined; readonly reason: string },
): Promise<{ provision: CreditProvisionDto; created: boolean }> {
  const today = businessDateOf(new Date());
  const asOf = body.asOf ?? today;
  assertAsOf(asOf, today);
  const created = await db.transaction(async (tx) => {
    // One provision posting at a time: they read and move the same account balance.
    await provisionsRepository.lockProvisions(tx);
    const existing = await provisionsRepository.find(tx, body.id);
    if (existing) {
      if (existing.provision.asOf !== asOf) {
        throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "A different provision has this id");
      }
      return false;
    }
    const latest = await provisionsRepository.latestAsOf(tx);
    if (latest !== null && asOf < latest) {
      throw new AppError("VALIDATION_FAILED", `A provision is posted already as of ${latest}`, [
        { path: "asOf", message: `Use ${latest} or later` },
      ]);
    }
    const figures = await computeProvision(tx, asOf);
    const moving = figures.branches.filter((row) => row.changePaisa !== 0);
    if (moving.length === 0) {
      throw ruleError(
        BUSINESS_RULES.PROVISION_UNCHANGED,
        "The provision already matches what the open bills need",
        { requiredPaisa: figures.requiredPaisa },
      );
    }
    const journalEntryId = await posting.post(tx, context, {
      sourceType: "credit_provision",
      sourceId: body.id,
      businessDate: asOf,
      branchId: null,
      memo: `Doubtful-debt provision as of ${asOf}: ${body.reason}`,
      lines: moving.flatMap((row) => {
        const amount = Math.abs(row.changePaisa);
        const increase = row.changePaisa > 0;
        return [
          {
            account: "doubtful_debt_expense" as const,
            branchId: row.branch.id,
            ...(increase ? { debitPaisa: amount } : { creditPaisa: amount }),
          },
          {
            account: "doubtful_debt_provision" as const,
            branchId: row.branch.id,
            ...(increase ? { creditPaisa: amount } : { debitPaisa: amount }),
          },
        ];
      }),
    });
    await provisionsRepository.insert(tx, {
      id: body.id,
      asOf,
      requiredPaisa: figures.requiredPaisa,
      previousPaisa: figures.currentPaisa,
      changePaisa: figures.changePaisa,
      detail: { buckets: figures.buckets, branches: figures.branches },
      reason: body.reason,
      journalEntryId,
      createdBy: context.actor.id,
    });
    await audit.record(tx, context, {
      action: "credit.provision_posted",
      entityType: "credit_provision",
      entityId: body.id,
      branchId: null,
      before: { provisionPaisa: figures.currentPaisa },
      after: { provisionPaisa: figures.requiredPaisa, asOf },
      reason: body.reason,
    });
    return true;
  });
  return { provision: await get(context, body.id), created };
}

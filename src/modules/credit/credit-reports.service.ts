/**
 * CRD-07/09/12: credit ageing and the overdue list, the customer statement (JSON and PDF), and
 * writing off bad debt. Ageing buckets each open bill by its age (days since the bill); the
 * overdue list is what is past its due date. A write-off (owner, `credit.write_off`) settles the
 * named bills — or everything owed — as written off and posts bad-debt expense against
 * receivables.
 */
import {
  addBusinessDays,
  addPaisa,
  BUSINESS_RULES,
  businessDateOf,
  businessDaysBetween,
  CONFLICT_REASONS,
  CREDIT_AGEING_BUCKETS,
  creditAgeingBucket,
  paisa,
  subtractPaisa,
  type CreditAgeingBucket,
  type CreditAgeingDto,
  type CreditAgeingRowDto,
  type CreditItemDto,
  type CreditOverdueItemDto,
  type CustomerStatementDto,
  type SortSpec,
} from "@supershop/shared";
import { db } from "../../db/client";
import { conflictError, notFound, ruleError } from "../../lib/errors";
import { pageWindow } from "../../lib/pagination";
import type { AuthedContext } from "../../lib/request-context";
import * as posting from "../accounting/posting.service";
import * as audit from "../audit/audit.service";
import { assertBranchInScope, resolveBranchId } from "../inventory/scope";
import { listBranchScope } from "../purchasing/common";
import * as accountsService from "./credit-accounts.service";
import * as ledgerRepository from "./credit-ledger.repository";
import * as ledgerService from "./credit-ledger.service";
import * as reportsRepository from "./credit-reports.repository";
import type { OpenItemView } from "./credit-reports.repository";

function outstandingOf(item: OpenItemView["item"]): number {
  return subtractPaisa(
    subtractPaisa(paisa(item.amountPaisa), paisa(item.paidPaisa)),
    paisa(item.creditedPaisa),
  );
}

function itemDto(view: OpenItemView, asOf: string): CreditItemDto {
  const { item } = view;
  return {
    id: item.id,
    source: item.source,
    saleId: item.saleId,
    reference: item.invoiceNo,
    branch: view.branch,
    businessDate: item.businessDate,
    dueDate: item.dueDate,
    amountPaisa: item.amountPaisa,
    paidPaisa: item.paidPaisa,
    creditedPaisa: item.creditedPaisa,
    outstandingPaisa: outstandingOf(item),
    status: item.status,
    daysOverdue: item.status === "open" ? Math.max(0, businessDaysBetween(item.dueDate, asOf)) : 0,
  };
}

function emptyBuckets(): Record<CreditAgeingBucket, number> {
  return Object.fromEntries(CREDIT_AGEING_BUCKETS.map((bucket) => [bucket, 0])) as Record<
    CreditAgeingBucket,
    number
  >;
}

function scopeOf(context: AuthedContext, branchId: string | undefined) {
  if (branchId) assertBranchInScope(context, branchId);
  return listBranchScope(context, branchId);
}

export async function ageing(
  context: AuthedContext,
  query: { branchId?: string | undefined; asOf?: string | undefined },
): Promise<CreditAgeingDto> {
  const asOf = query.asOf ?? businessDateOf(new Date());
  const items = await reportsRepository.openItems(db, {
    branchIds: scopeOf(context, query.branchId),
    asOf,
  });
  const rows = new Map<
    string,
    CreditAgeingRowDto & { buckets: Record<CreditAgeingBucket, number> }
  >();
  for (const view of items) {
    const open = outstandingOf(view.item);
    if (open <= 0) continue;
    const row = rows.get(view.customer.id) ?? {
      customer: view.customer,
      buckets: emptyBuckets(),
      outstandingPaisa: 0,
      overduePaisa: 0,
      oldestDueDate: null,
      items: 0,
    };
    const bucket = creditAgeingBucket(businessDaysBetween(view.item.businessDate, asOf));
    const overdue = view.item.dueDate < asOf;
    rows.set(view.customer.id, {
      ...row,
      buckets: { ...row.buckets, [bucket]: addPaisa(paisa(row.buckets[bucket]), paisa(open)) },
      outstandingPaisa: addPaisa(paisa(row.outstandingPaisa), paisa(open)),
      overduePaisa: overdue ? addPaisa(paisa(row.overduePaisa), paisa(open)) : row.overduePaisa,
      oldestDueDate:
        overdue && (row.oldestDueDate === null || view.item.dueDate < row.oldestDueDate)
          ? view.item.dueDate
          : row.oldestDueDate,
      items: row.items + 1,
    });
  }
  const list = [...rows.values()].sort(
    (a, b) =>
      b.outstandingPaisa - a.outstandingPaisa || a.customer.name.localeCompare(b.customer.name),
  );
  const totals = emptyBuckets();
  for (const row of list) {
    for (const bucket of CREDIT_AGEING_BUCKETS) {
      totals[bucket] = addPaisa(paisa(totals[bucket]), paisa(row.buckets[bucket]));
    }
  }
  return {
    asOf,
    branchId: query.branchId ?? null,
    rows: list,
    totals: {
      ...totals,
      outstandingPaisa: addPaisa(...list.map((row) => paisa(row.outstandingPaisa))),
      overduePaisa: addPaisa(...list.map((row) => paisa(row.overduePaisa))),
    },
  };
}

export async function overdue(
  context: AuthedContext,
  query: {
    page: number;
    pageSize: number;
    sort: SortSpec<"dueDate" | "outstandingPaisa">;
    branchId?: string | undefined;
    minDaysOverdue: number;
  },
): Promise<{ rows: CreditOverdueItemDto[]; total: number; outstandingPaisa: number }> {
  const today = businessDateOf(new Date());
  const dueBefore = addBusinessDays(today, -query.minDaysOverdue);
  const { rows, total, outstandingPaisa } = await reportsRepository.overdueItems(
    db,
    { branchIds: scopeOf(context, query.branchId), dueBefore },
    { ...pageWindow(query), sort: query.sort },
  );
  return {
    rows: rows.map((view) => ({ ...itemDto(view, today), customer: view.customer })),
    total,
    outstandingPaisa,
  };
}

/** The statement shows every entry of the period up to this many. */
const STATEMENT_MAX_ENTRIES = 2000;

/** `context` null: the system (the monthly statement job, a statement link). */
export async function statement(
  context: AuthedContext | null,
  customerId: string,
  query: { from?: string | undefined; to?: string | undefined },
): Promise<CustomerStatementDto> {
  const parties = await reportsRepository.statementParties(db, customerId);
  if (!parties) throw notFound("Credit account");
  const to = query.to ?? businessDateOf(new Date());
  const { page } = await accountsService.ledger(context, customerId, {
    from: query.from,
    to,
    page: 1,
    pageSize: STATEMENT_MAX_ENTRIES,
    sort: { direction: "asc" },
  });
  const items = await reportsRepository.openItems(db, { branchIds: "all", asOf: to, customerId });
  const today = businessDateOf(new Date());
  const openItems = items.map((view) => itemDto(view, today));
  const ageingBuckets = emptyBuckets();
  for (const item of openItems) {
    const bucket = creditAgeingBucket(businessDaysBetween(item.businessDate, to));
    ageingBuckets[bucket] = addPaisa(paisa(ageingBuckets[bucket]), paisa(item.outstandingPaisa));
  }
  return {
    business: parties.business,
    customer: parties.customer,
    from: query.from ?? null,
    to,
    limitPaisa: parties.limitPaisa,
    openingBalancePaisa: page.openingBalancePaisa,
    debitsPaisa: addPaisa(...page.entries.map((entry) => paisa(entry.debitPaisa))),
    creditsPaisa: addPaisa(...page.entries.map((entry) => paisa(entry.creditPaisa))),
    closingBalancePaisa: page.closingBalancePaisa,
    entries: page.entries,
    openItems,
    ageing: ageingBuckets,
    generatedAt: new Date().toISOString(),
  };
}

export async function writeOff(
  context: AuthedContext,
  customerId: string,
  body: {
    readonly id: string;
    readonly items?:
      readonly { readonly itemId: string; readonly amountPaisa: number }[] | undefined;
    readonly reason: string;
  },
): Promise<{ written: number; created: boolean }> {
  const branchId = resolveBranchId(context);
  return db.transaction(async (tx) => {
    const existing = await ledgerRepository.findLedgerEntry(
      tx,
      "write_off",
      "credit_write_off",
      body.id,
    );
    if (existing) {
      if (existing.customerId !== customerId) {
        throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "A different write-off has this id");
      }
      return { written: existing.creditPaisa, created: false };
    }
    const account = await ledgerRepository.findAccount(tx, customerId);
    if (!account) throw notFound("Credit account");
    const amountPaisa = body.items
      ? addPaisa(...body.items.map((item) => paisa(item.amountPaisa)))
      : account.balancePaisa;
    if (amountPaisa <= 0) {
      throw ruleError(BUSINESS_RULES.CREDIT_EXCEEDS_BALANCE, "The customer owes nothing");
    }
    const businessDate = businessDateOf(new Date());
    await ledgerService.postCredit(tx, {
      customerId,
      branchId,
      amountPaisa,
      businessDate,
      ledgerType: "write_off",
      refType: "credit_write_off",
      refId: body.id,
      apply: body.items ? { kind: "items", items: body.items } : { kind: "fifo" },
      note: `Written off: ${body.reason}`,
      createdBy: context.actor.id,
    });
    await posting.post(tx, context, {
      sourceType: "credit_write_off",
      sourceId: body.id,
      businessDate,
      branchId,
      memo: `Bad debt written off: ${body.reason}`,
      lines: [
        { account: "bad_debt", debitPaisa: amountPaisa },
        { account: "accounts_receivable", creditPaisa: amountPaisa },
      ],
    });
    await audit.record(tx, context, {
      action: "credit.written_off",
      entityType: "credit_account",
      entityId: customerId,
      branchId,
      after: { id: body.id, amountPaisa, items: body.items ?? "all" },
      reason: body.reason,
    });
    return { written: amountPaisa, created: true };
  });
}

/**
 * ACC-05: manual journal entries (accountant/owner) and the journal list. A manual entry may not
 * touch an account whose balance belongs to a sub-ledger (stock, customers, suppliers, drawers,
 * store credit): those move only through their documents. Only manual entries are reversed here;
 * a document's entry is reversed by voiding or reversing the document.
 */
import {
  BUSINESS_RULES,
  businessDateOf,
  CONFLICT_REASONS,
  SUBLEDGER_ACCOUNT_KEYS,
  type JournalEntryDto,
  type SortSpec,
} from "@supershop/shared";
import { db } from "../../db/client";
import { conflictError, forbidden, notFound, ruleError } from "../../lib/errors";
import { pageWindow } from "../../lib/pagination";
import type { AuthedContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import { assertBranchInScope, isBranchVisible } from "../inventory/scope";
import * as journalsRepository from "./journals.repository";
import type { EntryView } from "./journals.repository";
import * as posting from "./posting.service";
import { assertUsableCostCentre } from "../finance/budgets.service";

const MANUAL = "manual";

async function toDtos(views: readonly EntryView[]): Promise<JournalEntryDto[]> {
  const lines = await journalsRepository.linesOfEntries(
    db,
    views.map((view) => view.entry.id),
  );
  return views.map((view) => ({
    id: view.entry.id,
    number: view.entry.number,
    businessDate: view.entry.businessDate,
    branch: view.branch?.id ? view.branch : null,
    sourceType: view.entry.sourceType,
    sourceId: view.entry.sourceId,
    memo: view.entry.memo,
    reversalOfId: view.entry.reversalOfId,
    reversedById: view.reversedById ?? null,
    postedAt: view.entry.postedAt.toISOString(),
    postedBy: view.entry.postedBy
      ? { id: view.entry.postedBy, name: view.postedByName ?? "" }
      : null,
    totalPaisa: Number(view.total),
    lines: lines
      .filter((line) => line.entryId === view.entry.id)
      .map(({ entryId: _entryId, ...line }) => line),
  }));
}

function visible(context: AuthedContext, branchId: string | null): boolean {
  return branchId === null ? context.actor.branchIds === "all" : isBranchVisible(context, branchId);
}

export async function get(context: AuthedContext, id: string): Promise<JournalEntryDto> {
  const view = await journalsRepository.entryView(db, id);
  if (!view || !visible(context, view.entry.branchId)) throw notFound("Journal entry");
  const [dto] = await toDtos([view]);
  if (!dto) throw notFound("Journal entry");
  return dto;
}

export async function list(
  context: AuthedContext,
  query: Omit<journalsRepository.JournalFilters, "branchIds"> & {
    page: number;
    pageSize: number;
    sort: SortSpec<"businessDate" | "postedAt" | "number">;
  },
): Promise<{ rows: JournalEntryDto[]; total: number }> {
  if (query.branchId) assertBranchInScope(context, query.branchId);
  const { rows, total } = await journalsRepository.listEntries(
    db,
    {
      ...query,
      branchIds: context.actor.branchIds === "all" ? "all" : [...context.actor.branchIds],
    },
    { ...pageWindow(query), sort: query.sort },
  );
  return { rows: await toDtos(rows), total };
}

export async function create(
  context: AuthedContext,
  body: {
    readonly id: string;
    readonly businessDate: string;
    readonly branchId: string | null;
    readonly memo: string;
    readonly lines: readonly {
      readonly accountId: string;
      readonly debitPaisa: number;
      readonly creditPaisa: number;
      readonly memo?: string | undefined;
      readonly branchId?: string | null | undefined;
      readonly costCentreId?: string | null | undefined;
    }[];
  },
): Promise<{ entry: JournalEntryDto; created: boolean }> {
  const branches = [body.branchId, ...body.lines.map((line) => line.branchId ?? body.branchId)];
  for (const branchId of branches) {
    if (branchId === null) {
      if (context.actor.branchIds !== "all") {
        throw forbidden("Company-level entries are for users of every branch");
      }
    } else assertBranchInScope(context, branchId);
  }
  const existing = await journalsRepository.entryBySource(db, MANUAL, body.id);
  if (existing) {
    if (existing.entry.businessDate !== body.businessDate || existing.entry.memo !== body.memo) {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "A different entry has this id");
    }
    return { entry: await get(context, existing.entry.id), created: false };
  }
  const entryId = await db.transaction(async (tx) => {
    const found = new Map(
      (
        await journalsRepository.accountsByIds(
          tx,
          body.lines.map((line) => line.accountId),
        )
      ).map((row) => [row.id, row]),
    );
    const locked: ReadonlySet<string> = new Set(SUBLEDGER_ACCOUNT_KEYS);
    body.lines.forEach((line, index) => {
      const account = found.get(line.accountId);
      if (!account) throw notFound("Account");
      if (!account.isActive || (account.systemKey !== null && locked.has(account.systemKey))) {
        throw ruleError(
          BUSINESS_RULES.JOURNAL_ACCOUNT_LOCKED,
          account.isActive
            ? `${account.name} moves only through its documents`
            : `${account.name} is switched off`,
          { field: `lines.${index}.accountId` },
        );
      }
    });
    for (const [index, line] of body.lines.entries()) {
      if (line.costCentreId) {
        await assertUsableCostCentre(
          tx,
          line.costCentreId,
          line.branchId === undefined ? body.branchId : line.branchId,
          `lines.${index}.costCentreId`,
        );
      }
    }
    const id = await posting.post(tx, context, {
      sourceType: MANUAL,
      sourceId: body.id,
      businessDate: body.businessDate,
      branchId: body.branchId,
      memo: body.memo,
      // FIN-10: holders of year_end.close post audit adjustments into a year being closed.
      auditAdjustment: context.actor.permissions.has("year_end.close"),
      lines: body.lines.map((line) => ({
        account: { id: line.accountId },
        debitPaisa: line.debitPaisa,
        creditPaisa: line.creditPaisa,
        memo: line.memo ?? null,
        costCentreId: line.costCentreId ?? null,
        ...(line.branchId !== undefined ? { branchId: line.branchId } : {}),
      })),
    });
    await audit.record(tx, context, {
      action: "journal.created",
      entityType: "journal_entry",
      entityId: id,
      branchId: body.branchId,
      after: body,
    });
    return id;
  });
  return { entry: await get(context, entryId), created: true };
}

export async function reverse(
  context: AuthedContext,
  id: string,
  body: { readonly reason: string },
): Promise<JournalEntryDto> {
  const view = await journalsRepository.entryView(db, id);
  if (!view || !visible(context, view.entry.branchId)) throw notFound("Journal entry");
  const { entry } = view;
  if (entry.sourceType !== MANUAL || !entry.sourceId || entry.reversalOfId) {
    throw ruleError(
      BUSINESS_RULES.JOURNAL_ACCOUNT_LOCKED,
      "Only manual entries are reversed here; void or reverse the document instead",
    );
  }
  if (view.reversedById) {
    throw ruleError(BUSINESS_RULES.ALREADY_REVERSED, "This entry was reversed already");
  }
  const sourceId = entry.sourceId;
  const reversalId = await db.transaction(async (tx) => {
    const created = await posting.reverse(tx, context, {
      sourceType: MANUAL,
      sourceId,
      businessDate: businessDateOf(new Date()),
      memo: `Reversal of ${entry.number}: ${body.reason}`,
    });
    await audit.record(tx, context, {
      action: "journal.reversed",
      entityType: "journal_entry",
      entityId: entry.id,
      branchId: entry.branchId,
      after: { reversalId: created },
      reason: body.reason,
    });
    return created;
  });
  return get(context, reversalId);
}

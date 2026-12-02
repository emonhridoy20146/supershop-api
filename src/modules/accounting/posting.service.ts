/**
 * The journal's only writer (ACC-02, docs/07 §12–13). Every posted document calls `post()` in its
 * own transaction with balanced lines; voids and reversals call `reverse()`. An entry is refused
 * when it does not balance, names an unknown or inactive account, or falls on or before the period
 * lock date (`PERIOD_LOCKED`). One original entry per document (unique source).
 */
import {
  addPaisa,
  BUSINESS_RULES,
  paisa,
  subtractPaisa,
  type SystemAccountKey,
} from "@supershop/shared";
import type { Tx } from "../../db/client";
import { AppError, ruleError } from "../../lib/errors";
import { newId } from "../../lib/ids";
import type { RequestContext } from "../../lib/request-context";
import { issueNumber } from "../org/number-series.service";
import * as postingRepository from "./posting.repository";

export interface PostingLine {
  /** A system account (docs/07 §12) or a chosen account by id. */
  readonly account: SystemAccountKey | { readonly id: string };
  readonly debitPaisa?: number;
  readonly creditPaisa?: number;
  readonly memo?: string | null;
  /** Defaults to the entry's branch. */
  readonly branchId?: string | null;
  /** FIN-05: the department the line is charged to. */
  readonly costCentreId?: string | null;
}

export interface Posting {
  readonly sourceType: string;
  readonly sourceId: string | null;
  readonly businessDate: string;
  /** The branch of the document; null for company-level documents (a supplier's opening balance). */
  readonly branchId: string | null;
  readonly memo?: string | null;
  readonly lines: readonly PostingLine[];
  /**
   * FIN-10: an audit adjustment or the closing entry, dated inside a fiscal year that is being
   * closed — allowed past the period lock only while that year is `closing`.
   */
  readonly auditAdjustment?: boolean;
}

/** Refuses a business date on or before the period lock (ACC-07, docs/07 §13). */
export async function assertPeriodOpen(tx: Tx, businessDate: string): Promise<void> {
  const lock = await postingRepository.periodLockDate(tx);
  if (lock !== null && businessDate <= lock) {
    throw ruleError(
      BUSINESS_RULES.PERIOD_LOCKED,
      `The books are closed up to ${lock}; date this in the open period`,
      { periodLockDate: lock, businessDate },
    );
  }
}

async function resolveAccounts(
  tx: Tx,
  lines: readonly PostingLine[],
): Promise<Map<PostingLine, string>> {
  const keys = lines.flatMap((line) => (typeof line.account === "string" ? [line.account] : []));
  const ids = lines.flatMap((line) => (typeof line.account === "string" ? [] : [line.account.id]));
  let byKey = await postingRepository.accountsByKey(tx, keys);
  if (keys.some((key) => !byKey.has(key))) {
    await postingRepository.ensureSystemAccounts(tx);
    byKey = await postingRepository.accountsByKey(tx, keys);
  }
  const byId = await postingRepository.accountsById(tx, ids);
  const resolved = new Map<PostingLine, string>();
  for (const line of lines) {
    const found =
      typeof line.account === "string" ? byKey.get(line.account) : byId.get(line.account.id);
    if (!found) {
      throw new AppError(
        "INTERNAL",
        `posting to an unknown account: ${JSON.stringify(line.account)}`,
      );
    }
    if (!found.isActive) {
      throw ruleError(
        BUSINESS_RULES.ACCOUNT_INACTIVE,
        "A ledger account of this posting is inactive",
        {
          accountId: found.id,
        },
      );
    }
    resolved.set(line, found.id);
  }
  return resolved;
}

/**
 * D-119: an entry whose lines sit in more than one branch (a transfer, a payment made at one
 * branch for another's bill, a provision by branch) balances overall but not inside each branch.
 * Each branch's difference is taken up by the inter-branch current account in that branch (no
 * branch = head office), so every branch's own trial balance balances too. The added lines net
 * to zero across the entry.
 */
export function withInterBranchLines(
  lines: readonly PostingLine[],
  entryBranchId: string | null,
): PostingLine[] {
  const net = new Map<string | null, number>();
  for (const line of lines) {
    const branch = line.branchId === undefined ? entryBranchId : line.branchId;
    net.set(
      branch,
      subtractPaisa(
        addPaisa(paisa(net.get(branch) ?? 0), paisa(line.debitPaisa ?? 0)),
        paisa(line.creditPaisa ?? 0),
      ),
    );
  }
  const balancing: PostingLine[] = [];
  for (const [branchId, difference] of net) {
    if (difference === 0) continue;
    balancing.push(
      difference > 0
        ? { account: "inter_branch", creditPaisa: difference, branchId, memo: "Inter-branch" }
        : { account: "inter_branch", debitPaisa: -difference, branchId, memo: "Inter-branch" },
    );
  }
  return balancing.length === 0 ? [...lines] : [...lines, ...balancing];
}

/** Posts a balanced journal entry for a document; returns its id. */
export async function post(tx: Tx, context: RequestContext, posting: Posting): Promise<string> {
  let lines = posting.lines.filter(
    (line) => (line.debitPaisa ?? 0) !== 0 || (line.creditPaisa ?? 0) !== 0,
  );
  for (const line of lines) {
    const debit = line.debitPaisa ?? 0;
    const credit = line.creditPaisa ?? 0;
    if (debit < 0 || credit < 0 || (debit > 0 && credit > 0)) {
      throw new AppError(
        "INTERNAL",
        `a journal line must be one positive side (${posting.sourceType})`,
      );
    }
  }
  const debits = addPaisa(...lines.map((line) => paisa(line.debitPaisa ?? 0)));
  const credits = addPaisa(...lines.map((line) => paisa(line.creditPaisa ?? 0)));
  if (lines.length === 0 || debits !== credits) {
    throw new AppError(
      "INTERNAL",
      `journal entry for ${posting.sourceType} does not balance (debit ${debits}, credit ${credits})`,
    );
  }
  lines = withInterBranchLines(lines, posting.branchId);
  if (
    !posting.auditAdjustment ||
    !(await postingRepository.isClosingYear(tx, posting.businessDate))
  ) {
    await assertPeriodOpen(tx, posting.businessDate);
  }
  if (posting.sourceId) {
    const existing = await postingRepository.findOriginal(tx, posting.sourceType, posting.sourceId);
    if (existing) {
      throw new AppError("INTERNAL", `${posting.sourceType} ${posting.sourceId} is already posted`);
    }
  }
  const accountIds = await resolveAccounts(tx, lines);
  const id = newId();
  // Company-level entries are numbered in the first branch's journal series.
  const numberingBranch = posting.branchId ?? (await postingRepository.firstBranchId(tx));
  if (!numberingBranch) throw new AppError("INTERNAL", "no branch to number the journal entry");
  const number = await issueNumber(tx, {
    branchId: numberingBranch,
    docType: "journal",
    businessDate: posting.businessDate,
  });
  await postingRepository.insertEntry(
    tx,
    {
      id,
      number,
      businessDate: posting.businessDate,
      branchId: posting.branchId,
      sourceType: posting.sourceType,
      sourceId: posting.sourceId,
      memo: posting.memo ?? null,
      postedBy: context.actor?.id ?? null,
    },
    lines.map((line, index) => ({
      id: newId(),
      journalEntryId: id,
      lineNo: index + 1,
      accountId: accountIds.get(line) ?? "",
      branchId: line.branchId === undefined ? posting.branchId : line.branchId,
      businessDate: posting.businessDate,
      debitPaisa: line.debitPaisa ?? 0,
      creditPaisa: line.creditPaisa ?? 0,
      memo: line.memo ?? null,
      costCentreId: line.costCentreId ?? null,
    })),
  );
  return id;
}

/**
 * Reverses a document's entry on `businessDate` (a void, a reversed expense): every line with its
 * sides swapped. Returns the reversal's id; a document reversed already is refused.
 */
export async function reverse(
  tx: Tx,
  context: RequestContext,
  input: {
    readonly sourceType: string;
    readonly sourceId: string;
    readonly businessDate: string;
    readonly memo?: string | null;
  },
): Promise<string> {
  const original = await postingRepository.findOriginal(tx, input.sourceType, input.sourceId);
  if (!original) {
    throw new AppError("INTERNAL", `${input.sourceType} ${input.sourceId} has no journal entry`);
  }
  if (await postingRepository.findReversal(tx, original.id)) {
    throw new AppError("INTERNAL", `${input.sourceType} ${input.sourceId} is already reversed`);
  }
  await assertPeriodOpen(tx, input.businessDate);
  const lines = await postingRepository.linesOf(tx, original.id);
  const id = newId();
  const numberingBranch = original.branchId ?? (await postingRepository.firstBranchId(tx));
  if (!numberingBranch) throw new AppError("INTERNAL", "no branch to number the journal entry");
  const number = await issueNumber(tx, {
    branchId: numberingBranch,
    docType: "journal",
    businessDate: input.businessDate,
  });
  await postingRepository.insertEntry(
    tx,
    {
      id,
      number,
      businessDate: input.businessDate,
      branchId: original.branchId,
      sourceType: input.sourceType,
      sourceId: input.sourceId,
      memo: input.memo ?? `Reversal of ${original.number}`,
      reversalOfId: original.id,
      postedBy: context.actor?.id ?? null,
    },
    [...lines]
      .sort((a, b) => a.lineNo - b.lineNo)
      .map((line) => ({
        id: newId(),
        journalEntryId: id,
        lineNo: line.lineNo,
        accountId: line.accountId,
        branchId: line.branchId,
        businessDate: input.businessDate,
        debitPaisa: line.creditPaisa,
        creditPaisa: line.debitPaisa,
        memo: line.memo,
        costCentreId: line.costCentreId,
      })),
  );
  return id;
}

/** Σ debits of a document's original entry (0 when it has none). */
export async function postedAmount(tx: Tx, sourceType: string, sourceId: string): Promise<number> {
  const original = await postingRepository.findOriginal(tx, sourceType, sourceId);
  if (!original) return 0;
  return postingRepository.debitsOf(tx, original.id);
}

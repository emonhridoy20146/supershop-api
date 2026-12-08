/**
 * PRC-15 / PRC-16 / PRC-19 (D-192): claims on promotion funders.
 *
 * - A claim gathers a branch's unclaimed funded lines of one funder over closed days. Each source
 *   line is claimed once (unique key); the total must be positive.
 * - A bank or MFS provider pays into a bank or wallet account: Dr that account, Cr funder
 *   receivable. Closing the claim writes off what was not paid: Dr promotion funding income,
 *   Cr funder receivable.
 * - A supplier's or brand's share is billed back through a supplier claim of type
 *   `promotion_funding` raised with it; its settlement (debit note, Cr funder receivable) and any
 *   shortfall or rejection are mirrored here by the supplier-claim flow.
 */
import {
  BUSINESS_RULES,
  CONFLICT_REASONS,
  FUNDER_CLAIM_LINE_SOURCE_LABELS,
  addPaisa,
  businessDateOf,
  formatTakaPlain,
  paisa,
  subtractPaisa,
  type FunderClaimDetailDto,
  type FunderClaimDto,
  type FunderClaimSource,
  type FunderReconciliationDto,
  type closeFunderClaimBodySchema,
  type createFunderClaimBodySchema,
  type funderClaimListQuerySchema,
  type funderClaimReceiptBodySchema,
} from "@supershop/shared";
import { and, asc, desc, eq, inArray, sql, type SQL } from "drizzle-orm";
import type { z } from "zod";
import { db, type DbOrTx, type Tx } from "../../db/client";
import {
  brands,
  cashAccounts,
  funderClaims,
  promotionFunders,
  supplierClaims,
  suppliers,
} from "../../db/schema";
import { csvBytes } from "../../lib/csv";
import { conflictError, notFound, ruleError } from "../../lib/errors";
import { newId } from "../../lib/ids";
import { pageWindow } from "../../lib/pagination";
import type { AuthedContext } from "../../lib/request-context";
import * as posting from "../accounting/posting.service";
import * as audit from "../audit/audit.service";
import { idTaken, invalidState } from "../inventory/doc-support";
import {
  assertBranchInScope,
  branchRefs,
  isBranchVisible,
  resolveBranchId,
} from "../inventory/scope";
import { issueNumber } from "../org/number-series.service";
import { usableAccount } from "../payments/cash-out";
import { supplierRefs, userRefs } from "../purchasing/common";
import * as tradeRepository from "../procurement/trade.repository";
import * as repository from "./funder-claims.repository";

type ClaimRow = repository.ClaimRow;

// Names --------------------------------------------------------------------------------------

async function funderNames(
  database: DbOrTx,
  rows: readonly { source: FunderClaimSource; funderId: string }[],
): Promise<Map<string, string>> {
  const idsOf = (sources: readonly FunderClaimSource[]) => [
    ...new Set(rows.filter((row) => sources.includes(row.source)).map((row) => row.funderId)),
  ];
  const [registered, supplierRows, brandRows] = await Promise.all([
    idsOf(["bank", "mfs"]).length === 0
      ? []
      : database
          .select({ id: promotionFunders.id, name: promotionFunders.name })
          .from(promotionFunders)
          .where(inArray(promotionFunders.id, idsOf(["bank", "mfs"]))),
    idsOf(["supplier"]).length === 0
      ? []
      : database
          .select({ id: suppliers.id, name: suppliers.name })
          .from(suppliers)
          .where(inArray(suppliers.id, idsOf(["supplier"]))),
    idsOf(["brand"]).length === 0
      ? []
      : database
          .select({ id: brands.id, name: brands.name })
          .from(brands)
          .where(inArray(brands.id, idsOf(["brand"]))),
  ]);
  return new Map([...registered, ...supplierRows, ...brandRows].map((row) => [row.id, row.name]));
}

function outstandingOf(row: {
  claimedPaisa: number;
  receivedPaisa: number;
  writtenOffPaisa: number;
}): number {
  return subtractPaisa(
    subtractPaisa(paisa(row.claimedPaisa), paisa(row.receivedPaisa)),
    paisa(row.writtenOffPaisa),
  );
}

async function claimDtos(database: DbOrTx, rows: readonly ClaimRow[]): Promise<FunderClaimDto[]> {
  const supplierClaimIds = rows.flatMap((row) =>
    row.supplierClaimId ? [row.supplierClaimId] : [],
  );
  const [branches, names, supplierMap, users, counts, linked] = await Promise.all([
    branchRefs(database, [...new Set(rows.map((row) => row.branchId))]),
    funderNames(
      database,
      rows.map((row) => ({ source: row.source as FunderClaimSource, funderId: row.funderId })),
    ),
    supplierRefs(
      database,
      rows.flatMap((row) => (row.supplierId ? [row.supplierId] : [])),
    ),
    userRefs(
      database,
      rows.flatMap((row) => [row.createdBy, row.closedBy]),
    ),
    repository.lineCounts(
      database,
      rows.map((row) => row.id),
    ),
    supplierClaimIds.length === 0
      ? []
      : database
          .select({
            id: supplierClaims.id,
            number: supplierClaims.number,
            status: supplierClaims.status,
          })
          .from(supplierClaims)
          .where(inArray(supplierClaims.id, supplierClaimIds)),
  ]);
  const linkedById = new Map(linked.map((row) => [row.id, row]));
  return rows.map((row) => {
    const branch = branches.get(row.branchId);
    const createdBy = users(row.createdBy);
    if (!branch || !createdBy) throw new Error("funder claim references are missing");
    return {
      id: row.id,
      number: row.number,
      branch,
      source: row.source as FunderClaimSource,
      funder: { id: row.funderId, name: names.get(row.funderId) ?? "" },
      supplier: row.supplierId ? (supplierMap.get(row.supplierId) ?? null) : null,
      supplierClaim: row.supplierClaimId ? (linkedById.get(row.supplierClaimId) ?? null) : null,
      from: row.periodFrom,
      to: row.periodTo,
      claimedPaisa: row.claimedPaisa,
      receivedPaisa: row.receivedPaisa,
      writtenOffPaisa: row.writtenOffPaisa,
      outstandingPaisa: outstandingOf(row),
      lineCount: counts.get(row.id) ?? 0,
      status: row.status,
      note: row.note,
      closeReason: row.closeReason,
      createdAt: row.createdAt.toISOString(),
      createdBy,
      closedAt: row.closedAt?.toISOString() ?? null,
      closedBy: users(row.closedBy),
    };
  });
}

async function visibleClaim(context: AuthedContext, id: string): Promise<ClaimRow> {
  const row = await repository.findClaim(db, id);
  if (!row || !isBranchVisible(context, row.branchId)) throw notFound("Claim");
  return row;
}

export async function get(context: AuthedContext, id: string): Promise<FunderClaimDetailDto> {
  const row = await visibleClaim(context, id);
  const [[dto], lines, receipts] = await Promise.all([
    claimDtos(db, [row]),
    repository.linesOf(db, id),
    repository.receiptsOf(db, id),
  ]);
  if (!dto) throw notFound("Claim");
  const [accountRows, users] = await Promise.all([
    receipts.length === 0
      ? []
      : db
          .select({ id: cashAccounts.id, name: cashAccounts.name })
          .from(cashAccounts)
          .where(
            inArray(
              cashAccounts.id,
              receipts.map((receipt) => receipt.cashAccountId),
            ),
          ),
    userRefs(
      db,
      receipts.map((receipt) => receipt.createdBy),
    ),
  ]);
  const accountNames = new Map(accountRows.map((account) => [account.id, account.name]));
  return {
    ...dto,
    lines: lines.map((line) => ({
      lineNo: line.lineNo,
      source: line.source,
      businessDate: line.businessDate,
      documentNumber: line.documentNumber,
      promotion:
        line.promotionId === null ? null : { id: line.promotionId, name: line.promotionName ?? "" },
      cardBin: line.cardBin,
      amountPaisa: line.amountPaisa,
    })),
    receipts: receipts.map((receipt) => {
      const createdBy = users(receipt.createdBy);
      if (!createdBy) throw new Error("receipt user is missing");
      return {
        id: receipt.id,
        amountPaisa: receipt.amountPaisa,
        cashAccount: {
          id: receipt.cashAccountId,
          name: accountNames.get(receipt.cashAccountId) ?? "",
        },
        receivedOn: receipt.receivedOn,
        reference: receipt.reference,
        createdAt: receipt.createdAt.toISOString(),
        createdBy,
      };
    }),
  };
}

const SORT_COLUMNS = {
  createdAt: funderClaims.createdAt,
  number: funderClaims.number,
  claimedPaisa: funderClaims.claimedPaisa,
} as const;

export async function list(
  context: AuthedContext,
  query: z.output<typeof funderClaimListQuerySchema>,
): Promise<{ rows: FunderClaimDto[]; total: number }> {
  const scope = context.actor.branchIds;
  if (query.branchId) assertBranchInScope(context, query.branchId);
  const conditions: (SQL | undefined)[] = [
    query.branchId ? eq(funderClaims.branchId, query.branchId) : undefined,
    scope === "all" ? undefined : inArray(funderClaims.branchId, [...scope]),
    query.source ? eq(funderClaims.source, query.source) : undefined,
    query.funderId ? eq(funderClaims.funderId, query.funderId) : undefined,
    query.status ? eq(funderClaims.status, query.status) : undefined,
    query.q ? sql`${funderClaims.number} ilike ${`%${query.q}%`}` : undefined,
  ];
  const where = and(...conditions);
  const direction = query.sort.direction === "asc" ? asc : desc;
  const { limit, offset } = pageWindow(query);
  const [rows, totals] = await Promise.all([
    db
      .select()
      .from(funderClaims)
      .where(where)
      .orderBy(direction(SORT_COLUMNS[query.sort.field]), asc(funderClaims.id))
      .limit(limit)
      .offset(offset),
    db
      .select({ count: sql<number>`count(*)::int` })
      .from(funderClaims)
      .where(where),
  ]);
  return { rows: await claimDtos(db, rows), total: totals[0]?.count ?? 0 };
}

// Generating -------------------------------------------------------------------------------------

/** Who is billed: a supplier for its own share, the named distributor for a brand's; else none. */
function billedSupplierOf(body: z.output<typeof createFunderClaimBodySchema>): string | null {
  const billed: Record<FunderClaimSource, string | null> = {
    supplier: body.funderId,
    brand: body.supplierId,
    bank: null,
    mfs: null,
  };
  return billed[body.source];
}

async function assertFunder(
  database: DbOrTx,
  source: FunderClaimSource,
  funderId: string,
): Promise<void> {
  const known =
    source === "bank" || source === "mfs"
      ? await database
          .select({ id: promotionFunders.id })
          .from(promotionFunders)
          .where(and(eq(promotionFunders.id, funderId), eq(promotionFunders.kind, source)))
      : await database
          .select({ id: (source === "supplier" ? suppliers : brands).id })
          .from(source === "supplier" ? suppliers : brands)
          .where(eq((source === "supplier" ? suppliers : brands).id, funderId));
  if (known.length === 0) {
    throw ruleError(BUSINESS_RULES.FUNDER_UNKNOWN, "There is no such funder", {
      field: "funderId",
    });
  }
}

function duplicateLine(error: unknown): never {
  if (
    error instanceof Error &&
    "constraint" in error &&
    error.constraint === "funder_claim_lines_source_uq"
  ) {
    throw conflictError(
      CONFLICT_REASONS.STALE,
      "Another claim took some of these lines at the same time; generate again",
    );
  }
  throw error;
}

export async function create(
  context: AuthedContext,
  body: z.output<typeof createFunderClaimBodySchema>,
): Promise<{ claim: FunderClaimDetailDto; created: boolean }> {
  const existing = await repository.findClaim(db, body.id);
  if (existing) {
    if (!isBranchVisible(context, existing.branchId)) throw idTaken();
    if (existing.source !== body.source || existing.funderId !== body.funderId) {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "A different claim already has this id");
    }
    return { claim: await get(context, body.id), created: false };
  }
  const branchId = resolveBranchId(context, body.branchId);
  const today = businessDateOf(new Date());
  if (body.to >= today) {
    throw ruleError(
      BUSINESS_RULES.FUNDER_CLAIM_PERIOD_OPEN,
      "A claim covers closed days: end it yesterday or earlier",
      { field: "to" },
    );
  }
  await assertFunder(db, body.source, body.funderId);
  const supplierId = billedSupplierOf(body);
  if (supplierId !== null) {
    const [supplier] = await db
      .select({ id: suppliers.id })
      .from(suppliers)
      .where(eq(suppliers.id, supplierId));
    if (!supplier) throw notFound("Supplier");
  }
  try {
    await db.transaction(async (tx) => {
      const lines = await repository.fundedLines(tx, {
        branchId,
        source: body.source,
        funderId: body.funderId,
        from: body.from,
        to: body.to,
      });
      const claimed = addPaisa(paisa(0), ...lines.map((line) => paisa(line.amountPaisa)));
      if (lines.length === 0 || claimed <= 0) {
        throw ruleError(
          BUSINESS_RULES.FUNDER_CLAIM_EMPTY,
          lines.length === 0
            ? "Nothing funded is left to claim from this funder in that period"
            : "Returns in that period outweigh the funded sales: nothing is owed",
          { lines: lines.length, netPaisa: claimed },
        );
      }
      const number = await issueNumber(tx, {
        branchId,
        docType: "funder_claim",
        businessDate: today,
      });
      const supplierClaimId =
        supplierId === null
          ? null
          : await raiseBillBack(tx, context, {
              branchId,
              supplierId,
              claimId: body.id,
              claimNumber: number,
              amountPaisa: claimed,
              from: body.from,
              to: body.to,
            });
      await repository.insertClaim(
        tx,
        {
          id: body.id,
          number,
          branchId,
          source: body.source,
          funderId: body.funderId,
          supplierId,
          supplierClaimId,
          periodFrom: body.from,
          periodTo: body.to,
          claimedPaisa: claimed,
          note: body.note,
          createdBy: context.actor.id,
        },
        lines.map((line, index) => ({
          id: newId(),
          claimId: body.id,
          lineNo: index + 1,
          source: line.source,
          sourceId: line.sourceId,
          sourceKey: line.sourceKey,
          promotionId: line.promotionId,
          businessDate: line.businessDate,
          documentNumber: line.documentNumber,
          cardBin: line.cardBin,
          amountPaisa: line.amountPaisa,
        })),
      );
      await audit.record(tx, context, {
        action: "funder_claim.created",
        entityType: "funder_claim",
        entityId: body.id,
        branchId,
        after: {
          number,
          source: body.source,
          funderId: body.funderId,
          from: body.from,
          to: body.to,
          lines: lines.length,
          claimedPaisa: claimed,
          supplierClaimId,
        },
      });
    });
  } catch (error) {
    duplicateLine(error);
  }
  return { claim: await get(context, body.id), created: true };
}

/** The supplier claim that bills a supplier's or brand's share back (SRM-05 flow). */
async function raiseBillBack(
  tx: Tx,
  context: AuthedContext,
  input: {
    branchId: string;
    supplierId: string;
    claimId: string;
    claimNumber: string;
    amountPaisa: number;
    from: string;
    to: string;
  },
): Promise<string> {
  const id = newId();
  const number = await issueNumber(tx, {
    branchId: input.branchId,
    docType: "supplier_claim",
    businessDate: businessDateOf(new Date()),
  });
  const description = `Promotion funding ${input.from} to ${input.to} (claim ${input.claimNumber})`;
  await tradeRepository.insertClaim(tx, {
    id,
    number,
    supplierId: input.supplierId,
    branchId: input.branchId,
    type: "promotion_funding",
    refType: "funder_claim",
    refId: input.claimId,
    amountPaisa: input.amountPaisa,
    description,
    raisedBy: context.actor.id,
  });
  await audit.record(tx, context, {
    action: "claim.raised",
    entityType: "supplier_claim",
    entityId: id,
    branchId: input.branchId,
    after: {
      number,
      type: "promotion_funding",
      amountPaisa: input.amountPaisa,
      refType: "funder_claim",
      refId: input.claimId,
    },
  });
  return id;
}

// Settling -----------------------------------------------------------------------------------

async function lockOpen(tx: Tx, context: AuthedContext, id: string): Promise<ClaimRow> {
  const row = await repository.lockClaim(tx, id);
  if (!row || !isBranchVisible(context, row.branchId)) throw notFound("Claim");
  assertBranchInScope(context, row.branchId);
  if (row.source === "supplier" || row.source === "brand") {
    throw invalidState(
      "A supplier's or brand's share is settled through its supplier claim",
      row.status,
    );
  }
  if (row.status !== "open") throw invalidState("The claim is no longer open", row.status);
  return row;
}

/** Money a bank or MFS provider paid against a claim, into a bank or wallet account. */
export async function receive(
  context: AuthedContext,
  id: string,
  body: z.output<typeof funderClaimReceiptBodySchema>,
): Promise<FunderClaimDetailDto> {
  const done = await repository.receiptExists(db, body.id);
  if (done) {
    if (done.claimId !== id) throw idTaken();
    return get(context, id);
  }
  await db.transaction(async (tx) => {
    const row = await lockOpen(tx, context, id);
    const outstanding = outstandingOf(row);
    if (body.amountPaisa > outstanding) {
      throw ruleError(
        BUSINESS_RULES.FUNDER_CLAIM_OVERPAID,
        `Only ${formatTakaPlain(paisa(outstanding))} is outstanding on this claim`,
        { field: "amountPaisa", outstandingPaisa: outstanding },
      );
    }
    const account = await usableAccount(tx, body.cashAccountId, row.branchId, { allowTill: false });
    const journalEntryId = await posting.post(tx, context, {
      sourceType: "funder_claim_receipt",
      sourceId: body.id,
      businessDate: body.receivedOn,
      branchId: row.branchId,
      memo: `Funder claim ${row.number}`,
      lines: [
        { account: { id: account.ledgerAccountId }, debitPaisa: body.amountPaisa },
        { account: "funder_receivable", creditPaisa: body.amountPaisa },
      ],
    });
    await repository.insertReceipt(tx, {
      id: body.id,
      claimId: id,
      amountPaisa: body.amountPaisa,
      cashAccountId: account.id,
      receivedOn: body.receivedOn,
      reference: body.reference,
      journalEntryId,
      createdBy: context.actor.id,
    });
    const received = addPaisa(paisa(row.receivedPaisa), paisa(body.amountPaisa));
    const settled = received === row.claimedPaisa;
    await repository.updateClaim(tx, id, {
      receivedPaisa: received,
      ...(settled ? { status: "settled", closedAt: new Date(), closedBy: context.actor.id } : {}),
    });
    await audit.record(tx, context, {
      action: "funder_claim.received",
      entityType: "funder_claim",
      entityId: id,
      branchId: row.branchId,
      before: { receivedPaisa: row.receivedPaisa, status: row.status },
      after: {
        receiptId: body.id,
        amountPaisa: body.amountPaisa,
        cashAccountId: account.id,
        receivedPaisa: received,
        status: settled ? "settled" : row.status,
      },
    });
  });
  return get(context, id);
}

async function writeOff(
  tx: Tx,
  context: AuthedContext,
  row: ClaimRow,
  amountPaisa: number,
  memo: string,
): Promise<void> {
  if (amountPaisa <= 0) return;
  await posting.post(tx, context, {
    sourceType: "funder_claim",
    sourceId: row.id,
    businessDate: businessDateOf(new Date()),
    branchId: row.branchId,
    memo,
    lines: [
      { account: "promotion_funding_income", debitPaisa: amountPaisa },
      { account: "funder_receivable", creditPaisa: amountPaisa },
    ],
  });
}

/** Closes a bank or MFS claim; what was not paid is written off. */
export async function close(
  context: AuthedContext,
  id: string,
  body: z.output<typeof closeFunderClaimBodySchema>,
): Promise<FunderClaimDetailDto> {
  await db.transaction(async (tx) => {
    const row = await lockOpen(tx, context, id);
    const unpaid = outstandingOf(row);
    await writeOff(tx, context, row, unpaid, `Funder claim ${row.number} written off`);
    await repository.updateClaim(tx, id, {
      writtenOffPaisa: addPaisa(paisa(row.writtenOffPaisa), paisa(unpaid)),
      status: "closed",
      closeReason: body.reason,
      closedAt: new Date(),
      closedBy: context.actor.id,
    });
    await audit.record(tx, context, {
      action: "funder_claim.closed",
      entityType: "funder_claim",
      entityId: id,
      branchId: row.branchId,
      before: { status: row.status },
      after: { status: "closed", writtenOffPaisa: unpaid },
      reason: body.reason,
    });
  });
  return get(context, id);
}

/**
 * The supplier claim of a supplier's or brand's share was rejected or settled (called inside the
 * supplier-claim transaction). Settled: the accepted amount came in by debit note; the rest, or
 * all of it when rejected, is written off.
 */
export async function onBillBackDecided(
  tx: Tx,
  context: AuthedContext,
  supplierClaimId: string,
  outcome: { readonly receivedPaisa: number; readonly reason: string },
): Promise<void> {
  const row = await repository.claimBySupplierClaim(tx, supplierClaimId);
  if (!row || row.status !== "open") return;
  const unpaid = subtractPaisa(paisa(row.claimedPaisa), paisa(outcome.receivedPaisa));
  await writeOff(tx, context, row, unpaid, `Funder claim ${row.number}: not paid by the supplier`);
  const status = unpaid === 0 ? "settled" : "closed";
  await repository.updateClaim(tx, row.id, {
    receivedPaisa: outcome.receivedPaisa,
    writtenOffPaisa: unpaid,
    status,
    closeReason: unpaid === 0 ? null : outcome.reason,
    closedAt: new Date(),
    closedBy: context.actor.id,
  });
  await audit.record(tx, context, {
    action: "funder_claim.closed",
    entityType: "funder_claim",
    entityId: row.id,
    branchId: row.branchId,
    before: { status: row.status },
    after: {
      status,
      receivedPaisa: outcome.receivedPaisa,
      writtenOffPaisa: unpaid,
      supplierClaimId,
    },
    reason: outcome.reason,
  });
}

// Claim file and reconciliation ----------------------------------------------------------------

/** The claim file sent to the funder: one row per line, then the total. */
export async function claimFile(
  context: AuthedContext,
  id: string,
): Promise<{ bytes: Buffer; fileName: string; contentType: string }> {
  const claim = await get(context, id);
  const header = ["Line", "Date", "Document", "Type", "Promotion", "Card BIN", "Amount (BDT)"];
  const rows = [
    [`Claim ${claim.number}`, `${claim.from} to ${claim.to}`, claim.funder.name, claim.branch.name],
    header,
    ...claim.lines.map((line) => [
      String(line.lineNo),
      line.businessDate,
      line.documentNumber,
      FUNDER_CLAIM_LINE_SOURCE_LABELS[line.source],
      line.promotion?.name ?? "",
      line.cardBin ?? "",
      formatTakaPlain(paisa(line.amountPaisa)),
    ]),
    ["", "", "", "", "", "Total", formatTakaPlain(paisa(claim.claimedPaisa))],
  ];
  await db.transaction(async (tx) => {
    await audit.record(tx, context, {
      action: "data.exported",
      entityType: "funder_claim",
      entityId: id,
      branchId: claim.branch.id,
      after: { file: "funder claim", number: claim.number, rows: claim.lines.length },
    });
  });
  return {
    bytes: csvBytes(rows),
    fileName: `funder-claim-${claim.number}.csv`,
    contentType: "text/csv; charset=utf-8",
  };
}

/** Each funder's position at a branch, tied to the funder receivable account. */
export async function reconciliation(
  context: AuthedContext,
  query: { branchId?: string | undefined },
): Promise<FunderReconciliationDto> {
  const branchId = resolveBranchId(context, query.branchId);
  const [lines, totals, ledger, branches] = await Promise.all([
    repository.fundedLines(db, { branchId, to: businessDateOf(new Date()) }),
    repository.claimTotals(db, branchId),
    repository.receivableBalance(db, branchId),
    branchRefs(db, [branchId]),
  ]);
  const keyOf = (source: string, funderId: string) => `${source}:${funderId}`;
  const unclaimed = lines.reduce<Map<string, number>>(
    (sums, line) =>
      sums.set(
        keyOf(line.funderSource, line.funderId),
        addPaisa(
          paisa(sums.get(keyOf(line.funderSource, line.funderId)) ?? 0),
          paisa(line.amountPaisa),
        ),
      ),
    new Map(),
  );
  const keys = [
    ...new Set([...unclaimed.keys(), ...totals.map((row) => keyOf(row.source, row.funderId))]),
  ];
  const funders = keys.map((key) => {
    const [source = "", funderId = ""] = key.split(":");
    return { source: source as FunderClaimSource, funderId };
  });
  const names = await funderNames(db, funders);
  const rows = funders.map(({ source, funderId }) => {
    const claimed = totals.find((row) => row.source === source && row.funderId === funderId);
    const sums = {
      claimedPaisa: Number(claimed?.claimed ?? 0),
      receivedPaisa: Number(claimed?.received ?? 0),
      writtenOffPaisa: Number(claimed?.writtenOff ?? 0),
    };
    return {
      source,
      funder: { id: funderId, name: names.get(funderId) ?? "" },
      unclaimedPaisa: unclaimed.get(keyOf(source, funderId)) ?? 0,
      ...sums,
      outstandingPaisa: outstandingOf(sums),
    };
  });
  const explained = addPaisa(
    paisa(0),
    ...rows.map((row) => addPaisa(paisa(row.unclaimedPaisa), paisa(row.outstandingPaisa))),
  );
  const branch = branches.get(branchId);
  if (!branch) throw notFound("Branch");
  return {
    branch,
    rows: rows.sort((a, b) => a.funder.name.localeCompare(b.funder.name)),
    ledgerPaisa: ledger,
    explainedPaisa: explained,
    differencePaisa: subtractPaisa(paisa(ledger), explained),
  };
}

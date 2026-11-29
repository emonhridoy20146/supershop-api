import {
  BUSINESS_RULES,
  businessDateOf,
  CONFLICT_REASONS,
  DEFAULT_DOCUMENT_PREFIXES,
  DEFAULT_NUMBER_PADDING,
  DOCUMENT_TYPES,
  formatDocumentNumber,
  isTerminalDocumentType,
  type DocumentType,
  type NumberSeriesDto,
} from "@supershop/shared";
import { db, type Tx } from "../../db/client";
import { conflictError, forbidden, notFound, ruleError } from "../../lib/errors";
import { newId } from "../../lib/ids";
import type { AuthedContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import * as seriesRepository from "./number-series.repository";

type SeriesView = NonNullable<Awaited<ReturnType<typeof seriesRepository.findSeries>>>;

function defaultRow(
  branchId: string,
  terminalId: string | null,
  docType: DocumentType,
  invoicePrefix = "",
) {
  return {
    id: newId(),
    branchId,
    terminalId,
    docType,
    // Counter series take the branch's invoice prefix (ORG-12); others their document default.
    prefix: isTerminalDocumentType(docType) ? invoicePrefix : DEFAULT_DOCUMENT_PREFIXES[docType],
    padding: DEFAULT_NUMBER_PADDING,
  };
}

/** Series a new branch needs: one per branch-level document type. */
export function createBranchSeries(tx: Tx, branchId: string): Promise<void> {
  return seriesRepository.insertSeries(
    tx,
    DOCUMENT_TYPES.filter((type) => !isTerminalDocumentType(type)).map((type) =>
      defaultRow(branchId, null, type),
    ),
  );
}

/** Series a new terminal needs: its own invoice series (docs/07-business-rules.md §6.2). */
export function createTerminalSeries(
  tx: Tx,
  branchId: string,
  terminalId: string,
  invoicePrefix: string,
): Promise<void> {
  return seriesRepository.insertSeries(
    tx,
    DOCUMENT_TYPES.filter(isTerminalDocumentType).map((type) =>
      defaultRow(branchId, terminalId, type, invoicePrefix),
    ),
  );
}

/** Applies a branch's new invoice prefix to the invoice series of all its counters. */
export function setBranchInvoicePrefix(tx: Tx, branchId: string, prefix: string): Promise<number> {
  return seriesRepository.setTerminalSeriesPrefix(
    tx,
    branchId,
    DOCUMENT_TYPES.filter(isTerminalDocumentType),
    prefix,
  );
}

/**
 * Takes the next number of a series inside the caller's transaction: the series row stays
 * locked until that transaction commits, so numbers are gapless and never reused (§6). A series
 * missing for a document type added in a later release is created with its defaults.
 */
export async function issueNumber(
  tx: Tx,
  key: {
    branchId: string;
    terminalId?: string | null;
    docType: DocumentType;
    businessDate: string;
  },
): Promise<string> {
  const terminalId = isTerminalDocumentType(key.docType) ? (key.terminalId ?? null) : null;
  if (isTerminalDocumentType(key.docType) && terminalId === null) {
    throw new Error(`${key.docType} numbers are issued per terminal`);
  }
  const lookup = { branchId: key.branchId, terminalId, docType: key.docType };
  let locked = await seriesRepository.lockSeries(tx, lookup);
  if (!locked) {
    const invoicePrefix = terminalId
      ? await seriesRepository.branchInvoicePrefix(tx, key.branchId)
      : "";
    await seriesRepository.insertSeries(tx, [
      defaultRow(key.branchId, terminalId, key.docType, invoicePrefix),
    ]);
    locked = await seriesRepository.lockSeries(tx, lookup);
  }
  if (!locked) throw new Error("number series could not be created");
  const number = formatDocumentNumber({
    prefix: locked.series.prefix,
    branchCode: locked.branchCode,
    terminalCode: locked.terminalCode,
    businessDate: key.businessDate,
    number: locked.series.nextNumber,
    padding: locked.series.padding,
  });
  await seriesRepository.updateSeries(tx, locked.series.id, {
    nextNumber: locked.series.nextNumber + 1,
  });
  return number;
}

function toDto(view: SeriesView, today: string): NumberSeriesDto {
  const { series } = view;
  return {
    id: series.id,
    branch: { id: series.branchId, code: view.branchCode, name: view.branchName },
    terminal:
      series.terminalId && view.terminalCode && view.terminalName
        ? { id: series.terminalId, code: view.terminalCode, name: view.terminalName }
        : null,
    docType: series.docType,
    prefix: series.prefix,
    nextNumber: series.nextNumber,
    padding: series.padding,
    preview: formatDocumentNumber({
      prefix: series.prefix,
      branchCode: view.branchCode,
      terminalCode: view.terminalCode,
      businessDate: today,
      number: series.nextNumber,
      padding: series.padding,
    }),
    updatedAt: series.updatedAt.toISOString(),
  };
}

function inScope(context: AuthedContext, branchId: string): boolean {
  return context.actor.branchIds === "all" || context.actor.branchIds.has(branchId);
}

export async function list(context: AuthedContext, branchId?: string): Promise<NumberSeriesDto[]> {
  if (branchId && !inScope(context, branchId))
    throw forbidden("You do not have access to this branch");
  const scope = branchId
    ? [branchId]
    : context.actor.branchIds === "all"
      ? "all"
      : [...context.actor.branchIds];
  const today = businessDateOf(new Date());
  return (await seriesRepository.listSeries(db, scope)).map((view) => toDto(view, today));
}

/** Edits a series (ORG-08): prefix and padding, and the next number only forwards. */
export async function update(
  context: AuthedContext,
  id: string,
  body: {
    prefix?: string | undefined;
    nextNumber?: number | undefined;
    padding?: number | undefined;
    ifUnmodifiedSince?: string | undefined;
  },
): Promise<NumberSeriesDto> {
  const view = await seriesRepository.findSeries(db, id);
  if (!view || !inScope(context, view.series.branchId)) throw notFound("Number series");

  await db.transaction(async (tx) => {
    const series = await seriesRepository.lockSeriesById(tx, id);
    if (!series) throw notFound("Number series");
    if (body.ifUnmodifiedSince && series.updatedAt.getTime() > Date.parse(body.ifUnmodifiedSince)) {
      throw conflictError(
        CONFLICT_REASONS.STALE,
        "Someone else changed this series. Reload and try again.",
      );
    }
    if (body.nextNumber !== undefined && body.nextNumber < series.nextNumber) {
      throw ruleError(
        BUSINESS_RULES.NUMBER_SERIES_BACKWARDS,
        "The next number can only move forward",
        {
          field: "nextNumber",
          current: series.nextNumber,
        },
      );
    }
    const changes = {
      ...(body.prefix !== undefined ? { prefix: body.prefix } : {}),
      ...(body.nextNumber !== undefined ? { nextNumber: body.nextNumber } : {}),
      ...(body.padding !== undefined ? { padding: body.padding } : {}),
    };
    await seriesRepository.updateSeries(tx, id, {
      ...changes,
      updatedAt: new Date(),
      updatedBy: context.actor.id,
    });
    await audit.record(tx, context, {
      action: "number_series.updated",
      entityType: "number_series",
      entityId: id,
      branchId: series.branchId,
      before: { prefix: series.prefix, nextNumber: series.nextNumber, padding: series.padding },
      after: changes,
    });
  });
  const updated = await seriesRepository.findSeries(db, id);
  if (!updated) throw notFound("Number series");
  return toDto(updated, businessDateOf(new Date()));
}

/**
 * Counter activity (POS-02, POS-21): bills cancelled before payment and lines removed from a bill.
 * The counter reports them (an offline counter later, in a batch); each is kept append-only with
 * who, when, terminal, shift, the lines as they were and the reason, for the managers' list and
 * the suspicious-activity signals (task 4.10). Values are worked out here from the quantity and
 * the price the counter showed; they move no stock and no money.
 */
import {
  addPaisa,
  businessDateOf,
  CONFLICT_REASONS,
  lineAmount,
  milliQty,
  paisa,
  type PosEventDto,
  type posEventListQuerySchema,
  type recordPosEventsBodySchema,
} from "@supershop/shared";
import type { z } from "zod";
import { db } from "../../db/client";
import { AppError, conflictError } from "../../lib/errors";
import type { AuthedContext } from "../../lib/request-context";
import { assertBranchInScope, resolveBranchId } from "../inventory/scope";
import * as overridesService from "../overrides/overrides.service";
import * as shiftsRepository from "../shifts/shifts.repository";
import * as eventsRepository from "./pos-events.repository";
import type { PosEventView } from "./pos-events.repository";

type RecordBody = z.output<typeof recordPosEventsBodySchema>;

function toDto(row: PosEventView): PosEventDto {
  const { event } = row;
  return {
    id: event.id,
    type: event.type,
    occurredAt: event.occurredAt.toISOString(),
    recordedAt: event.recordedAt.toISOString(),
    businessDate: event.businessDate,
    cartId: event.cartId,
    branch: { id: event.branchId, code: row.branchCode, name: row.branchName },
    terminal:
      event.terminalId && row.terminalCode
        ? { id: event.terminalId, code: row.terminalCode }
        : null,
    shift: event.shiftId && row.shiftNumber ? { id: event.shiftId, number: row.shiftNumber } : null,
    cashier: { id: event.cashierId, name: row.cashierName },
    lines: event.lines.map((line) => ({
      variant: { id: line.variantId, sku: line.sku, name: line.name },
      qtyMilli: line.qtyMilli,
      unitPricePaisa: line.unitPricePaisa,
      amountPaisa: line.amountPaisa,
    })),
    amountPaisa: event.amountPaisa,
    reason: event.reason,
    approvalId: event.approvalId,
  };
}

/** Records the counter's events; ids already recorded by this cashier are returned unchanged. */
export async function record(context: AuthedContext, body: RecordBody): Promise<PosEventDto[]> {
  const branchId = resolveBranchId(context);
  const ids = body.events.map((event) => event.id);
  const existing = await eventsRepository.findEvents(db, ids);
  const foreign = existing.find((row) => row.cashierId !== context.actor.id);
  if (foreign) {
    throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "Another event has this id", {
      id: foreign.id,
    });
  }
  const known = new Set(existing.map((row) => row.id));
  const fresh = body.events.filter((event) => !known.has(event.id));
  const names = await eventsRepository.variantNames(
    db,
    fresh.flatMap((event) => event.lines.map((line) => line.variantId)),
  );
  const shift = await shiftsRepository.openShiftOf(db, { cashierId: context.actor.id });
  const now = new Date();
  await db.transaction(async (tx) => {
    const rows = [];
    for (const [index, event] of fresh.entries()) {
      const occurredAt = new Date(event.occurredAt);
      if (occurredAt.getTime() > now.getTime() + 5 * 60_000) {
        throw new AppError("VALIDATION_FAILED", "Check the highlighted fields", [
          { path: `events.${index}.occurredAt`, message: "This is in the future" },
        ]);
      }
      const lines = event.lines.map((line, lineIndex) => {
        const variant = names.get(line.variantId);
        if (!variant) {
          throw new AppError("VALIDATION_FAILED", "Check the highlighted fields", [
            {
              path: `events.${index}.lines.${lineIndex}.variantId`,
              message: "Unknown product",
            },
          ]);
        }
        return {
          variantId: line.variantId,
          sku: variant.sku,
          name: variant.name,
          qtyMilli: line.qtyMilli,
          unitPricePaisa: line.unitPricePaisa,
          amountPaisa: lineAmount(paisa(line.unitPricePaisa), milliQty(line.qtyMilli)),
        };
      });
      if (event.approvalId) {
        await overridesService.consume(tx, {
          id: event.approvalId,
          types: ["void"],
          branchId,
          refType: "pos_event",
          refId: event.id,
          at: occurredAt,
        });
      }
      rows.push({
        id: event.id,
        branchId,
        terminalId: context.terminalId,
        shiftId: shift?.id ?? null,
        cashierId: context.actor.id,
        type: event.type,
        occurredAt,
        recordedAt: now,
        businessDate: businessDateOf(occurredAt),
        cartId: event.cartId,
        lines,
        amountPaisa: addPaisa(...lines.map((line) => line.amountPaisa)),
        reason: event.reason,
        approvalId: event.approvalId,
      });
    }
    await eventsRepository.insertEvents(tx, rows);
  });
  return (await eventsRepository.viewsOf(db, ids)).map(toDto);
}

/** Managers' list of counter activity in their branches. */
export async function list(
  context: AuthedContext,
  query: z.output<typeof posEventListQuerySchema>,
): Promise<{ rows: PosEventDto[]; total: number }> {
  if (query.branchId) assertBranchInScope(context, query.branchId);
  const scope = context.actor.branchIds;
  const result = await eventsRepository.listEvents(
    db,
    { ...query, branchIds: scope === "all" ? "all" : [...scope] },
    query,
  );
  return { rows: result.rows.map(toDto), total: result.total };
}

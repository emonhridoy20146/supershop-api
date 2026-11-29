/**
 * Held bills (POS-07): a cashier puts bills aside on their counter and recalls them later; one
 * cashier may hold several. A held bill is not a financial record: it is priced again when it
 * is recalled and sold, and recalling removes it. A shift cannot close while its counter holds
 * bills (docs/07 §10.4).
 */
import { CONFLICT_REASONS, type HeldCartDto, type heldCartSchema } from "@supershop/shared";
import type { z } from "zod";
import { db } from "../../db/client";
import { conflictError, notFound } from "../../lib/errors";
import type { AuthedContext } from "../../lib/request-context";
import { lockOpenShiftOf } from "../shifts/shifts.service";
import * as heldRepository from "./held-carts.repository";

type Row = NonNullable<Awaited<ReturnType<typeof heldRepository.find>>>;

function toDto(row: Row): HeldCartDto {
  return {
    id: row.cart.id,
    label: row.cart.label,
    cart: row.cart.cart,
    lineCount: row.cart.lineCount,
    terminal: { id: row.cart.terminalId, code: row.terminalCode },
    cashier: { id: row.cart.cashierId, name: row.cashierName },
    createdAt: row.cart.createdAt.toISOString(),
  };
}

export async function hold(
  context: AuthedContext,
  body: {
    readonly id: string;
    readonly label: string;
    readonly cart: z.output<typeof heldCartSchema>;
  },
): Promise<{ held: HeldCartDto; created: boolean }> {
  const existing = await heldRepository.find(db, body.id);
  if (existing) {
    if (existing.cart.cashierId !== context.actor.id) {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "A different held bill has this id");
    }
    return { held: toDto(existing), created: false };
  }
  await db.transaction(async (tx) => {
    const shift = await lockOpenShiftOf(tx, context.actor.id, context.terminalId);
    await heldRepository.insert(tx, {
      id: body.id,
      branchId: shift.branchId,
      terminalId: shift.terminalId,
      shiftId: shift.id,
      cashierId: context.actor.id,
      label: body.label,
      cart: body.cart,
      lineCount: body.cart.lines.length,
    });
  });
  const row = await heldRepository.find(db, body.id);
  if (!row) throw notFound("Held bill");
  return { held: toDto(row), created: true };
}

/** The bills held on the cashier's counter (their open shift's terminal), oldest first. */
export async function list(context: AuthedContext): Promise<HeldCartDto[]> {
  const rows = await db.transaction(async (tx) => {
    const shift = await lockOpenShiftOf(tx, context.actor.id, context.terminalId);
    return heldRepository.ofTerminal(tx, shift.terminalId);
  });
  return rows.map(toDto);
}

/** Recalls a bill held on the cashier's counter: returns it and takes it off the hold list. */
export async function recall(context: AuthedContext, id: string): Promise<HeldCartDto> {
  return db.transaction(async (tx) => {
    const shift = await lockOpenShiftOf(tx, context.actor.id, context.terminalId);
    const row = await heldRepository.find(tx, id);
    if (!row || row.cart.terminalId !== shift.terminalId) throw notFound("Held bill");
    await heldRepository.remove(tx, id, shift.terminalId);
    return toDto(row);
  });
}

/** Clears a held bill the customer will not come back for. */
export async function discard(context: AuthedContext, id: string): Promise<void> {
  await db.transaction(async (tx) => {
    const shift = await lockOpenShiftOf(tx, context.actor.id, context.terminalId);
    if (!(await heldRepository.remove(tx, id, shift.terminalId))) throw notFound("Held bill");
  });
}

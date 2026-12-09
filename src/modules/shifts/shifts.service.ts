/**
 * Cashier shifts and the cash drawer (POS-11, POS-12, docs/07 §10). A terminal has at most one
 * open shift and a cashier works one shift at a time. Every movement of cash is a row in the
 * append-only `cash_movements` (signed: into the drawer is positive), written only by
 * `recordCash()`; expected cash is their sum. Closing is blind: the count is entered before the
 * expected amount is shown, and the Z report is kept with the shift as it was printed.
 */
import {
  addPaisa,
  BUSINESS_RULES,
  businessDateOf,
  CONFLICT_REASONS,
  denominationTotal,
  paisa,
  subtractPaisa,
  type CashMovementDto,
  type CashMovementType,
  type DenominationCount,
  type ShiftDto,
  type ShiftReportDto,
} from "@supershop/shared";
import { db, type DbOrTx, type Tx } from "../../db/client";
import { AppError, conflictError, forbidden, notFound, ruleError } from "../../lib/errors";
import { newId } from "../../lib/ids";
import type { AuthedContext } from "../../lib/request-context";
import * as posting from "../accounting/posting.service";
import * as audit from "../audit/audit.service";
import { assertBranchInScope, resolveBranchId } from "../inventory/scope";
import { currentReplay, documentNow, noteOnReplay } from "../../lib/document-time";
import { issueNumber } from "../org/number-series.service";
import * as shiftsRepository from "./shifts.repository";
import type { ShiftRow, ShiftView } from "./shifts.repository";

// ---------------------------------------------------------------------------------------------
// The drawer

export interface CashPosting {
  readonly id?: string;
  readonly shift: Pick<ShiftRow, "id" | "branchId" | "terminalId" | "businessDate">;
  readonly type: CashMovementType;
  /** Signed: into the drawer is positive. */
  readonly amountPaisa: number;
  readonly refType?: string | null;
  readonly refId?: string | null;
  readonly reason?: string | null;
  readonly createdBy: string | null;
}

const OUTWARD: ReadonlySet<CashMovementType> = new Set([
  "refund",
  "cash_out",
  "drop",
  "void",
  "wallet_withdraw",
]);
const INWARD: ReadonlySet<CashMovementType> = new Set([
  "float",
  "sale",
  "cash_in",
  "collection",
  "cod",
  "gift_card",
  "wallet_topup",
]);

/** The only writer of `cash_movements`; the caller holds the shift row lock. */
export async function recordCash(tx: Tx, posting: CashPosting): Promise<string> {
  const { amountPaisa, type } = posting;
  if (
    !Number.isSafeInteger(amountPaisa) ||
    amountPaisa === 0 ||
    (OUTWARD.has(type) && amountPaisa > 0) ||
    (INWARD.has(type) && amountPaisa < 0)
  ) {
    throw new AppError("INTERNAL", `invalid ${type} cash movement: ${amountPaisa}`);
  }
  const id = posting.id ?? newId();
  await shiftsRepository.insertCashMovement(tx, {
    id,
    createdAt: new Date(),
    shiftId: posting.shift.id,
    branchId: posting.shift.branchId,
    terminalId: posting.shift.terminalId,
    type,
    amountPaisa,
    // A pushed offline document counts on the day it happened (docs/08, D-252).
    businessDate: businessDateOf(documentNow()),
    refType: posting.refType ?? null,
    refId: posting.refId ?? null,
    reason: posting.reason ?? null,
    createdBy: posting.createdBy,
  });
  return id;
}

/**
 * The open shift a cashier sells on, locked for the caller's transaction (sales, refunds and
 * collections write their cash through it). `SHIFT_NOT_OPEN` when there is none.
 */
export async function lockOpenShiftOf(
  tx: Tx,
  cashierId: string,
  terminalId?: string | null,
): Promise<ShiftRow> {
  // A pushed document names its own shift (D-252): the cashier may have had another open.
  const named = currentReplay()?.shiftId;
  const open = named ? { id: named } : await shiftsRepository.openShiftOf(tx, { cashierId });
  const locked = open ? await shiftsRepository.lockShift(tx, open.id) : undefined;
  if (!locked || locked.status !== "open" || (terminalId && locked.terminalId !== terminalId)) {
    throw ruleError(BUSINESS_RULES.SHIFT_NOT_OPEN, "Open a shift on this counter first");
  }
  return locked;
}

/** The cash the shift's drawer should hold now. */
export function expectedCashOf(tx: Tx, shiftId: string): Promise<number> {
  return shiftsRepository.expectedCash(tx, shiftId);
}

/** The shift, locked, when it is still open (a void puts cash back through the drawer it used). */
export async function lockIfOpen(tx: Tx, shiftId: string): Promise<ShiftRow | null> {
  const shift = await shiftsRepository.lockShift(tx, shiftId);
  return shift && shift.status === "open" ? shift : null;
}

// ---------------------------------------------------------------------------------------------
// Views

function canSeeAll(context: AuthedContext): boolean {
  return context.actor.permissions.has("shift.view");
}

function toDto(context: AuthedContext, view: ShiftView, expected: number | null): ShiftDto {
  const { shift } = view;
  const showExpected = shift.status === "closed" || canSeeAll(context);
  return {
    id: shift.id,
    number: shift.number,
    status: shift.status,
    branch: { id: shift.branchId, code: view.branchCode, name: view.branchName },
    terminal: { id: shift.terminalId, code: view.terminalCode, name: view.terminalName },
    cashier: { id: shift.cashierId, name: view.cashierName },
    businessDate: shift.businessDate,
    openedAt: shift.openedAt.toISOString(),
    openingFloatPaisa: shift.openingFloatPaisa,
    openingNote: shift.openingNote,
    closedAt: shift.closedAt?.toISOString() ?? null,
    closedBy:
      shift.closedBy === null ? null : { id: shift.closedBy, name: view.closedByName ?? "" },
    expectedCashPaisa: showExpected ? (shift.expectedCashPaisa ?? expected) : null,
    countedCashPaisa: shift.countedCashPaisa,
    variancePaisa: shift.variancePaisa,
    denominations: shift.denominations,
    closeNote: shift.closeNote,
  };
}

/** The shift, when it is the actor's own or they may see the branch's shifts. */
async function visibleView(
  database: DbOrTx,
  context: AuthedContext,
  id: string,
): Promise<ShiftView> {
  const view = await shiftsRepository.findView(database, id);
  if (!view) throw notFound("Shift");
  const own = view.shift.cashierId === context.actor.id;
  const scope = context.actor.branchIds;
  const inScope = scope === "all" || scope.has(view.shift.branchId);
  if (!own && !(canSeeAll(context) && inScope)) throw notFound("Shift");
  return view;
}

async function dtoOf(database: DbOrTx, context: AuthedContext, id: string): Promise<ShiftDto> {
  const view = await visibleView(database, context, id);
  const expected =
    view.shift.status === "open" ? await shiftsRepository.expectedCash(database, id) : null;
  return toDto(context, view, expected);
}

export async function list(
  context: AuthedContext,
  query: Omit<Parameters<typeof shiftsRepository.listShifts>[1], "branchIds" | "branchId"> &
    Parameters<typeof shiftsRepository.listShifts>[2],
): Promise<{ rows: ShiftDto[]; total: number }> {
  const scope = context.actor.branchIds;
  const all = canSeeAll(context);
  if (context.branchId) assertBranchInScope(context, context.branchId);
  const result = await shiftsRepository.listShifts(
    db,
    {
      ...query,
      cashierId: all ? query.cashierId : context.actor.id,
      branchIds: scope === "all" ? "all" : [...scope],
      branchId: context.branchId ?? undefined,
    },
    query,
  );
  const rows = await Promise.all(
    result.rows.map(async (view) =>
      toDto(
        context,
        view,
        view.shift.status === "open"
          ? await shiftsRepository.expectedCash(db, view.shift.id)
          : null,
      ),
    ),
  );
  return { rows, total: result.total };
}

export async function get(context: AuthedContext, id: string): Promise<ShiftDto> {
  return dtoOf(db, context, id);
}

/** The actor's open shift, or null. */
export async function current(context: AuthedContext): Promise<ShiftDto | null> {
  const open = await shiftsRepository.openShiftOf(db, { cashierId: context.actor.id });
  return open ? dtoOf(db, context, open.id) : null;
}

export async function movements(context: AuthedContext, id: string): Promise<CashMovementDto[]> {
  await visibleView(db, context, id);
  const rows = await shiftsRepository.movementsOf(db, id);
  return rows.map(({ movement, userName }) => ({
    id: movement.id,
    type: movement.type,
    amountPaisa: movement.amountPaisa,
    reason: movement.reason,
    ref:
      movement.refType !== null && movement.refId !== null
        ? { type: movement.refType, id: movement.refId }
        : null,
    createdBy:
      movement.createdBy === null ? null : { id: movement.createdBy, name: userName ?? "" },
    createdAt: movement.createdAt.toISOString(),
  }));
}

// ---------------------------------------------------------------------------------------------
// Open, move cash, close

export async function open(
  context: AuthedContext,
  body: {
    readonly id: string;
    readonly terminalId?: string | undefined;
    readonly openingFloatPaisa: number;
    readonly floatDenominations: DenominationCount | null;
    readonly note: string | null;
  },
): Promise<{ shift: ShiftDto; created: boolean }> {
  const branchId = resolveBranchId(context);
  if (context.terminalId && body.terminalId && body.terminalId !== context.terminalId) {
    throw new AppError("VALIDATION_FAILED", "Check the highlighted fields", [
      { path: "terminalId", message: "This session is signed in on another counter" },
    ]);
  }
  const terminalId = context.terminalId ?? body.terminalId;
  if (!terminalId) {
    throw new AppError("VALIDATION_FAILED", "Check the highlighted fields", [
      { path: "terminalId", message: "Choose the counter" },
    ]);
  }
  if (
    body.floatDenominations !== null &&
    denominationTotal(body.floatDenominations) !== body.openingFloatPaisa
  ) {
    throw new AppError("VALIDATION_FAILED", "Check the highlighted fields", [
      { path: "floatDenominations", message: "The notes and coins do not add up to the float" },
    ]);
  }
  const existing = await shiftsRepository.findShift(db, body.id);
  if (existing) {
    if (existing.cashierId !== context.actor.id || existing.terminalId !== terminalId) {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "A different shift has this id");
    }
    return { shift: await dtoOf(db, context, body.id), created: false };
  }
  await db.transaction(async (tx) => {
    const terminal = await shiftsRepository.lockTerminal(tx, terminalId);
    if (!terminal || terminal.branchId !== branchId) {
      throw new AppError("VALIDATION_FAILED", "Check the highlighted fields", [
        { path: "terminalId", message: "This counter is not in the branch" },
      ]);
    }
    if (!terminal.isActive) {
      throw ruleError(BUSINESS_RULES.TERMINAL_INACTIVE, `Counter ${terminal.code} is deactivated`);
    }
    const onTerminal = await shiftsRepository.openShiftOf(tx, { terminalId });
    const replay = currentReplay();
    if (onTerminal && replay) {
      // D-252: the desktop counter opened this shift, so the counter's earlier shift still
      // open on the server (a replaced PC, a re-registration) ended before it. It is closed at
      // its expected cash and flagged for a manager to count.
      await closeLeftOpen(tx, context, onTerminal.id, documentNow());
    } else if (onTerminal) {
      throw ruleError(BUSINESS_RULES.SHIFT_ALREADY_OPEN, "This counter already has an open shift", {
        shiftId: onTerminal.id,
      });
    }
    const ofCashier = await shiftsRepository.openShiftOf(tx, { cashierId: context.actor.id });
    if (ofCashier && replay) {
      noteOnReplay("cashierHadOpenShift", {
        shiftId: ofCashier.id,
        terminalId: ofCashier.terminalId,
      });
    } else if (ofCashier) {
      throw ruleError(BUSINESS_RULES.SHIFT_ALREADY_OPEN, "You already have an open shift", {
        shiftId: ofCashier.id,
      });
    }
    const now = new Date();
    const openedAt = documentNow();
    const businessDate = businessDateOf(openedAt);
    const number = await issueNumber(tx, { branchId, docType: "shift", businessDate });
    await shiftsRepository.insertShift(tx, {
      id: body.id,
      branchId,
      terminalId,
      cashierId: context.actor.id,
      number,
      businessDate,
      openedAt,
      openingFloatPaisa: body.openingFloatPaisa,
      openingNote: body.note,
      createdAt: now,
      updatedAt: now,
    });
    if (body.openingFloatPaisa > 0) {
      await recordCash(tx, {
        shift: { id: body.id, branchId, terminalId, businessDate },
        type: "float",
        amountPaisa: body.openingFloatPaisa,
        refType: "shift",
        refId: body.id,
        reason: body.note,
        createdBy: context.actor.id,
      });
      // ACC-02: the float comes from the branch safe into the till.
      await posting.post(tx, context, {
        sourceType: "shift_float",
        sourceId: body.id,
        businessDate,
        branchId,
        memo: `Opening float ${number}`,
        lines: [
          { account: "cash_tills", debitPaisa: body.openingFloatPaisa },
          { account: "cash_safe", creditPaisa: body.openingFloatPaisa },
        ],
      });
    }
    await audit.record(tx, context, {
      action: "shift.opened",
      entityType: "shift",
      entityId: body.id,
      branchId,
      after: { number, terminalId, openingFloatPaisa: body.openingFloatPaisa },
    });
  });
  return { shift: await dtoOf(db, context, body.id), created: true };
}

/**
 * D-252: closes a shift the desktop counter has moved on from (its new shift was pushed), at the
 * expected cash with no variance, noting it for a manager. Inside the opening transaction.
 */
async function closeLeftOpen(
  tx: Tx,
  context: AuthedContext,
  id: string,
  closedAt: Date,
): Promise<void> {
  const shift = await shiftsRepository.lockShift(tx, id);
  const view = await shiftsRepository.findView(tx, id);
  if (!shift || !view || shift.status !== "open") return;
  const expected = await shiftsRepository.expectedCash(tx, id);
  const note = "Closed when the counter's next shift reached the server; count the drawer";
  const closedView: ShiftView = {
    ...view,
    closedByName: context.actor.name,
    shift: {
      ...view.shift,
      status: "closed",
      closedAt,
      closedBy: context.actor.id,
      expectedCashPaisa: expected,
      countedCashPaisa: expected,
      variancePaisa: 0,
      denominations: {},
      closeNote: note,
    },
  };
  const report = await buildReport(tx, "z", toDto(context, closedView, expected), expected);
  await shiftsRepository.updateShift(tx, id, {
    status: "closed",
    closedAt,
    closedBy: context.actor.id,
    expectedCashPaisa: expected,
    countedCashPaisa: expected,
    variancePaisa: 0,
    denominations: {},
    closeNote: note,
    zReport: report,
    updatedAt: new Date(),
  });
  await audit.record(tx, context, {
    action: "shift.closed",
    entityType: "shift",
    entityId: id,
    branchId: shift.branchId,
    after: {
      expectedCashPaisa: expected,
      countedCashPaisa: expected,
      variancePaisa: 0,
      bySync: true,
    },
    reason: note,
  });
  noteOnReplay("shiftClosedBySync", {
    shiftId: id,
    number: shift.number,
    expectedCashPaisa: expected,
  });
}

async function lockWorkableShift(tx: Tx, context: AuthedContext, id: string): Promise<ShiftRow> {
  const shift = await shiftsRepository.lockShift(tx, id);
  if (!shift) throw notFound("Shift");
  const own = shift.cashierId === context.actor.id;
  if (!own) {
    const scope = context.actor.branchIds;
    if (!canSeeAll(context) || (scope !== "all" && !scope.has(shift.branchId))) {
      throw notFound("Shift");
    }
    if (!context.actor.permissions.has("shift.manage")) {
      throw ruleError(BUSINESS_RULES.SHIFT_NOT_OWN, "This is another cashier's shift");
    }
  }
  if (shift.status !== "open") {
    throw conflictError(CONFLICT_REASONS.INVALID_STATE, "This shift is closed");
  }
  return shift;
}

/** Cash in, cash out and drops to the safe, with a reason (POS-11). */
export async function moveCash(
  context: AuthedContext,
  id: string,
  body: {
    readonly id: string;
    readonly type: "cash_in" | "cash_out" | "drop";
    readonly amountPaisa: number;
    readonly reason: string;
  },
): Promise<ShiftDto> {
  await db.transaction(async (tx) => {
    const shift = await lockWorkableShift(tx, context, id);
    const existing = await shiftsRepository.findCashMovement(tx, body.id);
    if (existing) {
      if (existing.shiftId !== id || Math.abs(existing.amountPaisa) !== body.amountPaisa) {
        throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "A different cash movement has this id");
      }
      return;
    }
    const signed = body.type === "cash_in" ? body.amountPaisa : -body.amountPaisa;
    if (signed < 0) {
      const expected = await shiftsRepository.expectedCash(tx, id);
      if (expected < body.amountPaisa) {
        throw ruleError(
          BUSINESS_RULES.CASH_INSUFFICIENT,
          "The drawer does not hold that much cash",
          {
            expectedPaisa: canSeeAll(context) ? expected : undefined,
          },
        );
      }
    }
    await recordCash(tx, {
      id: body.id,
      shift,
      type: body.type,
      amountPaisa: signed,
      refType: "shift",
      refId: id,
      reason: body.reason,
      createdBy: context.actor.id,
    });
    // ACC-02: cash in comes from the safe; cash out and drops go to it.
    const moved = signed > 0 ? signed : -signed;
    await posting.post(tx, context, {
      sourceType: "cash_movement",
      sourceId: body.id,
      businessDate: businessDateOf(documentNow()),
      branchId: shift.branchId,
      memo: `Cash ${body.type.replace("_", " ")}`,
      lines:
        signed > 0
          ? [
              { account: "cash_tills", debitPaisa: moved },
              { account: "cash_safe", creditPaisa: moved },
            ]
          : [
              { account: "cash_safe", debitPaisa: moved },
              { account: "cash_tills", creditPaisa: moved },
            ],
    });
    await audit.record(tx, context, {
      action: "shift.cash_moved",
      entityType: "shift",
      entityId: id,
      branchId: shift.branchId,
      after: { movementId: body.id, type: body.type, amountPaisa: signed },
      reason: body.reason,
    });
  });
  return dtoOf(db, context, id);
}

const money = (value: string | null | undefined) => Number(value ?? 0);

async function buildReport(
  database: DbOrTx,
  kind: "x" | "z",
  shift: ShiftDto,
  counted: number | null,
): Promise<ShiftReportDto> {
  // Sequential: `database` may be the closing transaction, which runs one query at a time.
  const figures = await shiftsRepository.salesFigures(database, shift.id);
  const payments = await shiftsRepository.paymentsByMethod(database, shift.id);
  const returns = await shiftsRepository.returnFigures(database, shift.id);
  const refunds = await shiftsRepository.refundsByMethod(database, shift.id);
  const cash = await shiftsRepository.cashByType(database, shift.id);
  const byType: Partial<Record<CashMovementType, number>> = {};
  let expected = paisa(0);
  for (const row of cash) {
    byType[row.type] = money(row.total);
    expected = addPaisa(expected, paisa(money(row.total)));
  }
  return {
    kind,
    shift,
    generatedAt: new Date().toISOString(),
    sales: {
      count: figures?.count ?? 0,
      subtotalPaisa: money(figures?.subtotal),
      discountPaisa: money(figures?.discount),
      chargesPaisa: money(figures?.charges),
      vatPaisa: money(figures?.vat),
      roundingPaisa: money(figures?.rounding),
      totalPaisa: money(figures?.total),
      creditPaisa: money(figures?.credit),
      pointsRedeemedValuePaisa: money(figures?.points),
    },
    voids: { count: figures?.voidCount ?? 0, totalPaisa: money(figures?.voidTotal) },
    returns: {
      count: returns?.count ?? 0,
      amountPaisa: money(returns?.amount),
      refundPaisa: money(returns?.refund),
    },
    payments: payments.map((row) => ({
      method: row.method,
      count: row.count,
      // Cash taken is what was handed over less the change given back.
      amountPaisa: subtractPaisa(paisa(money(row.amount)), paisa(money(row.change))),
    })),
    refunds: refunds.map((row) => ({ method: row.method, amountPaisa: money(row.amount) })),
    cash: {
      byType,
      expectedPaisa: expected,
      countedPaisa: counted,
      variancePaisa: counted === null ? null : subtractPaisa(paisa(counted), expected),
    },
  };
}

/** X report: the shift so far, without closing it. Needs `shift.view` (it shows expected cash). */
export async function xReport(context: AuthedContext, id: string): Promise<ShiftReportDto> {
  if (!canSeeAll(context)) {
    throw forbidden("The X report shows the expected cash; it needs the shift.view permission");
  }
  const shift = await dtoOf(db, context, id);
  if (shift.status !== "open") {
    throw conflictError(CONFLICT_REASONS.INVALID_STATE, "The shift is closed: see its Z report");
  }
  return buildReport(db, "x", shift, null);
}

/**
 * Blind close (docs/07 §10.3–4): the count first; then expected cash, variance and the Z report.
 * No held bills may be left on the counter.
 */
export async function close(
  context: AuthedContext,
  id: string,
  body: { readonly denominations: DenominationCount; readonly note: string | null },
): Promise<ShiftReportDto> {
  const counted = denominationTotal(body.denominations);
  await db.transaction(async (tx) => {
    const shift = await lockWorkableShift(tx, context, id);
    const held = await shiftsRepository.heldCartCount(tx, shift.terminalId);
    if (held > 0) {
      throw ruleError(
        BUSINESS_RULES.HELD_CARTS_OPEN,
        "Finish or clear the held bills on this counter before closing",
        { heldCarts: held },
      );
    }
    const expected = await shiftsRepository.expectedCash(tx, id);
    const variance = subtractPaisa(paisa(counted), paisa(expected));
    const now = new Date();
    const closedAt = documentNow();
    const view = await shiftsRepository.findView(tx, id);
    if (!view) throw notFound("Shift");
    const closedView: ShiftView = {
      ...view,
      closedByName: context.actor.name,
      shift: {
        ...view.shift,
        status: "closed",
        closedAt,
        closedBy: context.actor.id,
        expectedCashPaisa: expected,
        countedCashPaisa: counted,
        variancePaisa: variance,
        denominations: body.denominations,
        closeNote: body.note,
      },
    };
    // The Z report is kept exactly as printed (POS-12), in the same update that closes the shift.
    const report = await buildReport(tx, "z", toDto(context, closedView, expected), counted);
    await shiftsRepository.updateShift(tx, id, {
      status: "closed",
      closedAt,
      closedBy: context.actor.id,
      expectedCashPaisa: expected,
      countedCashPaisa: counted,
      variancePaisa: variance,
      denominations: body.denominations,
      closeNote: body.note,
      zReport: report,
      updatedAt: now,
    });
    // ACC-02: cash over is other income, cash short is a loss (docs/07 §10.3).
    if (variance !== 0) {
      await posting.post(tx, context, {
        sourceType: "shift_close",
        sourceId: id,
        businessDate: businessDateOf(closedAt),
        branchId: shift.branchId,
        memo: variance > 0 ? "Cash over at close" : "Cash short at close",
        lines:
          variance > 0
            ? [
                { account: "cash_tills", debitPaisa: variance },
                { account: "other_income", creditPaisa: variance },
              ]
            : [
                { account: "shrinkage", debitPaisa: -variance },
                { account: "cash_tills", creditPaisa: -variance },
              ],
      });
    }
    await audit.record(tx, context, {
      action: "shift.closed",
      entityType: "shift",
      entityId: id,
      branchId: shift.branchId,
      after: { expectedCashPaisa: expected, countedCashPaisa: counted, variancePaisa: variance },
    });
  });
  return zReport(context, id);
}

/** The Z report kept with a closed shift. */
export async function zReport(context: AuthedContext, id: string): Promise<ShiftReportDto> {
  const view = await visibleView(db, context, id);
  if (view.shift.status !== "closed" || view.shift.zReport === null) {
    throw conflictError(
      CONFLICT_REASONS.INVALID_STATE,
      "The shift is still open: see its X report",
    );
  }
  return view.shift.zReport;
}

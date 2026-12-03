/**
 * Serial / IMEI tracking and warranty (WMS-11, CAT-15, POS-24). A product flagged `trackSerial`
 * has one serial per piece: captured when a receipt posts, taken from stock when a sale names it,
 * back in stock (or held as returned) when a return names it. Each step is a `serial_events` row
 * (append-only). The warranty runs `warrantyMonths` from the sale's business date (D-133).
 */
import {
  addMonths,
  businessDateOf,
  BUSINESS_RULES,
  type SerialDetailDto,
  type SerialDto,
  type WarrantySlipDto,
  type serialListQuerySchema,
} from "@supershop/shared";
import type { z } from "zod";
import { db, type DbOrTx, type Tx } from "../../db/client";
import { isPgError, PG_ERROR } from "../../db/errors";
import { AppError, notFound, ruleError } from "../../lib/errors";
import { newId } from "../../lib/ids";
import type { AuthedContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import {
  assertBranchInScope,
  branchRefs,
  isBranchVisible,
  lineVariants,
  requireLineVariant,
  resolveBranchId,
} from "../inventory/scope";
import { lockVariants } from "../inventory/stock-ledger.service";
import * as repository from "./serials.repository";
import type { SerialRow } from "./serials.repository";
import * as warehouseRepository from "./warehouse.repository";

function invalid(path: string, message: string): AppError {
  return new AppError("VALIDATION_FAILED", "Check the highlighted fields", [{ path, message }]);
}

const piecesOf = (qtyMilli: number) => Math.floor(qtyMilli / 1000);

function duplicateIn(list: readonly string[]): string | undefined {
  const seen = new Set<string>();
  for (const value of list) {
    if (seen.has(value)) return value;
    seen.add(value);
  }
  return undefined;
}

// ---------------------------------------------------------------------------------------------
// Receipt (CAT-15)

/**
 * Records the serials of a posting receipt's serial-tracked lines: one per piece, new to the
 * product. Serials for lines that are not tracked are refused.
 */
export async function receive(
  tx: Tx,
  context: AuthedContext,
  input: {
    branchId: string;
    goodsReceiptId: string;
    items: readonly { id: string; lineNo: number; variantId: string; qtyMilli: number }[];
    serials: readonly { itemId: string; serialNos: readonly string[] }[];
  },
): Promise<number> {
  const tracking = await repository.trackingOf(
    tx,
    input.items.map((item) => item.variantId),
  );
  const given = new Map(input.serials.map((entry) => [entry.itemId, entry.serialNos]));
  for (const [index, entry] of input.serials.entries()) {
    if (!input.items.some((item) => item.id === entry.itemId)) {
      throw invalid(`serials.${index}.itemId`, "This line is not on the receipt");
    }
  }
  let recorded = 0;
  for (const item of input.items) {
    const track = tracking.get(item.variantId);
    const serialNos = given.get(item.id) ?? [];
    if (!track?.trackSerial) {
      if (serialNos.length > 0) {
        throw invalid("serials", `Line ${item.lineNo} is not a serial-tracked product`);
      }
      continue;
    }
    const pieces = piecesOf(item.qtyMilli);
    if (serialNos.length !== pieces) {
      throw ruleError(
        BUSINESS_RULES.SERIALS_REQUIRED,
        `Line ${item.lineNo} (${track.sku}) needs ${pieces} serial number${pieces === 1 ? "" : "s"}; ${serialNos.length} given`,
        { itemId: item.id, lineNo: item.lineNo, required: pieces, given: serialNos.length },
      );
    }
    const repeated = duplicateIn(serialNos);
    if (repeated) {
      throw ruleError(BUSINESS_RULES.SERIAL_DUPLICATE, `Serial ${repeated} is listed twice`, {
        serialNo: repeated,
      });
    }
    const existing = await repository.findBySerials(tx, item.variantId, serialNos);
    const [clash] = existing;
    if (clash) {
      throw ruleError(
        BUSINESS_RULES.SERIAL_DUPLICATE,
        `${track.sku} already has a unit with serial ${clash.serialNo}`,
        { serialNo: clash.serialNo },
      );
    }
    const rows = await repository.insertSerials(
      tx,
      serialNos.map((serialNo) => ({
        id: newId(),
        variantId: item.variantId,
        serialNo,
        status: "in_stock" as const,
        branchId: input.branchId,
        goodsReceiptItemId: item.id,
      })),
    );
    await repository.insertEvents(
      tx,
      rows.map((row) => ({
        serialId: row.id,
        event: "received" as const,
        branchId: input.branchId,
        refType: "goods_receipt",
        refId: input.goodsReceiptId,
        createdBy: context.actor.id,
      })),
    );
    recorded += rows.length;
  }
  return recorded;
}

// ---------------------------------------------------------------------------------------------
// Sale (POS-24)

/**
 * Takes the serials a sale names out of stock and starts their warranty. A counter sale
 * (`strict`) must name one in-stock serial per piece of every serial-tracked line; offline
 * uploads and online orders keep what they name and are not refused for the rest (the sale has
 * already happened), which is returned for the sale's review notes.
 */
export async function sell(
  tx: Tx,
  context: AuthedContext,
  input: {
    branchId: string;
    saleId: string;
    soldAt: Date;
    businessDate: string;
    strict: boolean;
    rows: readonly { id: string; lineRef: string | null; variantId: string; qtyMilli: number }[];
    serialsByLine: ReadonlyMap<string, readonly string[]>;
  },
): Promise<{ missing: number; unknown: readonly string[] }> {
  const tracking = await repository.trackingOf(
    tx,
    input.rows.map((row) => row.variantId),
  );
  const remaining = new Map<string, string[]>(
    [...input.serialsByLine].map(([lineRef, list]) => [lineRef, [...list]]),
  );
  for (const [lineRef, list] of remaining) {
    const row = input.rows.find((candidate) => candidate.lineRef === lineRef);
    const repeated = duplicateIn(list);
    if (repeated) {
      throw ruleError(BUSINESS_RULES.SERIAL_DUPLICATE, `Serial ${repeated} is listed twice`, {
        serialNo: repeated,
      });
    }
    if (input.strict && list.length > 0 && (!row || !tracking.get(row.variantId)?.trackSerial)) {
      throw invalid("lines", "Serial numbers are given for a product that does not track them");
    }
  }
  let missing = 0;
  const unknown: string[] = [];
  for (const row of input.rows) {
    const track = tracking.get(row.variantId);
    if (!track?.trackSerial || row.lineRef === null) continue;
    const pool = remaining.get(row.lineRef) ?? [];
    const pieces = piecesOf(row.qtyMilli);
    const take = pool.splice(0, pieces);
    if (input.strict && take.length !== pieces) {
      throw ruleError(
        BUSINESS_RULES.SERIALS_REQUIRED,
        `${track.sku} needs ${pieces} serial number${pieces === 1 ? "" : "s"}; ${take.length} given`,
        { lineId: row.lineRef, required: pieces, given: take.length },
      );
    }
    missing += pieces - take.length;
    const found = await repository.findBySerials(tx, row.variantId, take);
    const sellable = found.filter(
      (serial) => serial.status === "in_stock" && serial.branchId === input.branchId,
    );
    const bad = take.filter((serialNo) => !sellable.some((serial) => serial.serialNo === serialNo));
    if (bad.length > 0) {
      if (input.strict) {
        throw ruleError(
          BUSINESS_RULES.SERIAL_INVALID,
          `Serial ${bad.join(", ")} of ${track.sku} is not in stock at this branch`,
          { serialNos: bad },
        );
      }
      unknown.push(...bad);
    }
    const warrantyUntil =
      track.warrantyMonths === null ? null : addMonths(input.businessDate, track.warrantyMonths);
    for (const serial of sellable) {
      await repository.updateSerial(tx, serial.id, {
        status: "sold",
        saleItemId: row.id,
        saleSoldAt: input.soldAt,
        soldOn: input.businessDate,
        warrantyUntil,
      });
    }
    await repository.insertEvents(
      tx,
      sellable.map((serial) => ({
        serialId: serial.id,
        event: "sold" as const,
        branchId: input.branchId,
        refType: "sale",
        refId: input.saleId,
        createdBy: context.actor.id,
      })),
    );
  }
  return { missing, unknown };
}

// ---------------------------------------------------------------------------------------------
// Return (WMS-11)

/**
 * Brings the serials of returned units back: in stock again when restocked, held as `returned`
 * when damaged. A line whose sale recorded serials must name one of them per piece returned.
 */
export async function takeBack(
  tx: Tx,
  context: AuthedContext,
  input: {
    branchId: string;
    returnId: string;
    lines: readonly {
      saleItemId: string;
      qtyMilli: number;
      restock: boolean;
      serialNos: readonly string[];
    }[];
  },
): Promise<void> {
  const sold = await repository.soldOnItems(
    tx,
    input.lines.map((line) => line.saleItemId),
  );
  for (const [index, line] of input.lines.entries()) {
    const ofLine = sold.filter((serial) => serial.saleItemId === line.saleItemId);
    if (ofLine.length === 0) {
      if (line.serialNos.length > 0) {
        throw invalid(`lines.${index}.serialNos`, "No serials were recorded on this sale line");
      }
      continue;
    }
    const pieces = piecesOf(line.qtyMilli);
    if (line.serialNos.length !== pieces) {
      throw ruleError(
        BUSINESS_RULES.SERIALS_REQUIRED,
        `Scan the serial of each returned unit: ${pieces} needed, ${line.serialNos.length} given`,
        { saleItemId: line.saleItemId, required: pieces, given: line.serialNos.length },
      );
    }
    for (const serialNo of line.serialNos) {
      const serial = ofLine.find(
        (candidate) => candidate.serialNo === serialNo && candidate.status === "sold",
      );
      if (!serial) {
        throw ruleError(
          BUSINESS_RULES.SERIAL_INVALID,
          `Serial ${serialNo} was not sold on this line`,
          {
            serialNo,
          },
        );
      }
      await repository.updateSerial(tx, serial.id, {
        status: line.restock ? "in_stock" : "returned",
        branchId: input.branchId,
        saleItemId: null,
        saleSoldAt: null,
        soldOn: null,
        warrantyUntil: null,
      });
      await repository.insertEvents(tx, [
        {
          serialId: serial.id,
          event: line.restock ? "restocked" : "returned",
          branchId: input.branchId,
          refType: "sale_return",
          refId: input.returnId,
          createdBy: context.actor.id,
        },
      ]);
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Look-up, warranty and manual corrections

async function toDtos(database: DbOrTx, rows: readonly SerialRow[]): Promise<SerialDto[]> {
  const [branchMap, variantMap, tracking, receipts, salesMap] = await Promise.all([
    branchRefs(
      database,
      rows.map((row) => row.branchId),
    ),
    lineVariants(
      database,
      rows.map((row) => row.variantId),
    ),
    repository.trackingOf(
      database,
      rows.map((row) => row.variantId),
    ),
    repository.receiptFacts(
      database,
      rows.map((row) => row.goodsReceiptItemId),
    ),
    repository.saleFacts(database, rows),
  ]);
  const today = businessDateOf(new Date());
  return rows.map((row) => {
    const branch = branchMap.get(row.branchId);
    if (!branch) throw notFound("Branch");
    const receipt = row.goodsReceiptItemId ? receipts.get(row.goodsReceiptItemId) : undefined;
    const sale = row.saleItemId ? salesMap.get(row.saleItemId) : undefined;
    return {
      id: row.id,
      serialNo: row.serialNo,
      variant: requireLineVariant(variantMap, row.variantId),
      status: row.status,
      branch,
      goodsReceipt: receipt
        ? {
            id: receipt.receiptId,
            number: receipt.number,
            supplierName: receipt.supplierName,
            receivedOn: receipt.receivedOn,
          }
        : null,
      sale:
        sale && row.soldOn
          ? { id: sale.saleId, invoiceNo: sale.invoiceNo, soldOn: row.soldOn }
          : null,
      warrantyMonths: tracking.get(row.variantId)?.warrantyMonths ?? null,
      warrantyUntil: row.warrantyUntil,
      inWarranty: row.status === "sold" && row.warrantyUntil !== null && row.warrantyUntil >= today,
      createdAt: row.createdAt.toISOString(),
    };
  });
}

async function loadVisible(context: AuthedContext, id: string) {
  const row = await repository.findSerial(db, id);
  if (!row || !isBranchVisible(context, row.branchId)) throw notFound("Serial");
  return row;
}

export async function list(
  context: AuthedContext,
  query: z.output<typeof serialListQuerySchema>,
): Promise<{ rows: SerialDto[]; total: number }> {
  if (query.branchId) assertBranchInScope(context, query.branchId);
  const { page, pageSize, sort, ...filters } = query;
  const result = await repository.listSerials(
    db,
    { ...filters, scope: context.actor.branchIds, today: businessDateOf(new Date()) },
    { page, pageSize, sort },
  );
  return { rows: await toDtos(db, result.rows), total: result.total };
}

export async function get(context: AuthedContext, id: string): Promise<SerialDetailDto> {
  const row = await loadVisible(context, id);
  const [dto] = await toDtos(db, [row]);
  if (!dto) throw notFound("Serial");
  const events = await repository.eventsOf(db, id);
  const [branchMap, people] = await Promise.all([
    branchRefs(
      db,
      events.map((event) => event.branchId),
    ),
    warehouseRepository.userRefs(
      db,
      events.map((event) => event.createdBy),
    ),
  ]);
  return {
    ...dto,
    history: events.map((event) => {
      const branch = branchMap.get(event.branchId);
      if (!branch) throw notFound("Branch");
      return {
        event: event.event,
        branch,
        refType: event.refType,
        refId: event.refId,
        note: event.note,
        at: event.at.toISOString(),
        by: event.createdBy ? (people.get(event.createdBy) ?? null) : null,
      };
    }),
  };
}

/** POS-24: the warranty slip of a sale's serialised units. */
export async function warrantySlip(
  context: AuthedContext,
  saleId: string,
): Promise<WarrantySlipDto> {
  const found = await repository.saleForSlip(db, saleId);
  if (!found || !isBranchVisible(context, found.sale.branchId)) throw notFound("Sale");
  const rows = await repository.soldOnItems(db, found.itemIds);
  const [branchMap, variantMap, tracking] = await Promise.all([
    branchRefs(db, [found.sale.branchId]),
    lineVariants(
      db,
      rows.map((row) => row.variantId),
    ),
    repository.trackingOf(
      db,
      rows.map((row) => row.variantId),
    ),
  ]);
  const branch = branchMap.get(found.sale.branchId);
  if (!branch) throw notFound("Branch");
  return {
    saleId: found.sale.id,
    invoiceNo: found.sale.invoiceNo,
    soldOn: found.sale.businessDate,
    branch,
    customer: found.sale.customerName
      ? { name: found.sale.customerName, phone: found.sale.customerPhone }
      : null,
    lines: rows.map((row) => ({
      variant: requireLineVariant(variantMap, row.variantId),
      serialNo: row.serialNo,
      warrantyMonths: tracking.get(row.variantId)?.warrantyMonths ?? null,
      warrantyUntil: row.warrantyUntil,
    })),
  };
}

/**
 * Registers serials of stock already on hand (opening stock, or stock from before tracking
 * began): never more than the branch's units without a serial.
 */
export async function register(
  context: AuthedContext,
  body: {
    variantId: string;
    branchId?: string | undefined;
    serialNos: readonly string[];
    note: string | null;
  },
): Promise<SerialDto[]> {
  const branchId = resolveBranchId(context, body.branchId);
  const tracking = await repository.trackingOf(db, [body.variantId]);
  const track = tracking.get(body.variantId);
  if (!track) throw notFound("Product");
  if (!track.trackSerial) {
    throw invalid("variantId", "This product does not track serial numbers");
  }
  const rows = await db.transaction(async (tx) => {
    const costs = await lockVariants(tx, branchId, [body.variantId]);
    const onHand = costs.get(body.variantId)?.onHandMilli ?? 0;
    const withSerial = await repository.inStockCount(tx, body.variantId, branchId);
    const room = piecesOf(onHand) - withSerial;
    if (body.serialNos.length > room) {
      throw ruleError(
        BUSINESS_RULES.SERIALS_EXCEED_STOCK,
        `Only ${Math.max(room, 0)} unit${room === 1 ? "" : "s"} in stock lack a serial`,
        { availableUnits: Math.max(room, 0) },
      );
    }
    const clash = (await repository.findBySerials(tx, body.variantId, body.serialNos))[0];
    if (clash) {
      throw ruleError(
        BUSINESS_RULES.SERIAL_DUPLICATE,
        `${track.sku} already has a unit with serial ${clash.serialNo}`,
        { serialNo: clash.serialNo },
      );
    }
    const inserted = await repository.insertSerials(
      tx,
      body.serialNos.map((serialNo) => ({
        id: newId(),
        variantId: body.variantId,
        serialNo,
        status: "in_stock" as const,
        branchId,
      })),
    );
    await repository.insertEvents(
      tx,
      inserted.map((row) => ({
        serialId: row.id,
        event: "registered" as const,
        branchId,
        refType: null,
        refId: null,
        note: body.note,
        createdBy: context.actor.id,
      })),
    );
    await audit.record(tx, context, {
      action: "serial.registered",
      entityType: "variant",
      entityId: body.variantId,
      branchId,
      after: { count: inserted.length, first: body.serialNos[0], note: body.note },
    });
    return inserted;
  });
  return toDtos(db, rows);
}

async function change(
  context: AuthedContext,
  id: string,
  apply: (
    tx: Tx,
    row: SerialRow,
  ) => Promise<{
    changes: Partial<SerialRow>;
    event: "corrected" | "moved" | "scrapped";
    branchId: string;
    action: "serial.corrected" | "serial.moved" | "serial.scrapped";
  }>,
  reason: string,
): Promise<SerialDetailDto> {
  const visible = await loadVisible(context, id);
  assertBranchInScope(context, visible.branchId);
  try {
    await db.transaction(async (tx) => {
      const row = await repository.lockSerial(tx, id);
      if (!row) throw notFound("Serial");
      const step = await apply(tx, row);
      const updated = await repository.updateSerial(tx, id, step.changes);
      await repository.insertEvents(tx, [
        {
          serialId: id,
          event: step.event,
          branchId: step.branchId,
          refType: null,
          refId: null,
          note: reason,
          createdBy: context.actor.id,
        },
      ]);
      await audit.record(tx, context, {
        action: step.action,
        entityType: "serial",
        entityId: id,
        branchId: row.branchId,
        before: { serialNo: row.serialNo, status: row.status, branchId: row.branchId },
        after: { serialNo: updated.serialNo, status: updated.status, branchId: updated.branchId },
        reason,
      });
    });
  } catch (error) {
    if (isPgError(error, PG_ERROR.UNIQUE_VIOLATION, "serials_variant_serial_uq")) {
      throw ruleError(
        BUSINESS_RULES.SERIAL_DUPLICATE,
        "The product already has a unit with this serial",
      );
    }
    throw error;
  }
  return get(context, id);
}

/** Fixes a mistyped serial. */
export function correct(
  context: AuthedContext,
  id: string,
  body: { serialNo: string; reason: string },
): Promise<SerialDetailDto> {
  return change(
    context,
    id,
    async (_tx, row) => ({
      changes: { serialNo: body.serialNo },
      event: "corrected",
      branchId: row.branchId,
      action: "serial.corrected",
    }),
    body.reason,
  );
}

/** Moves an in-stock unit to another branch (it travelled with a transfer). */
export function move(
  context: AuthedContext,
  id: string,
  body: { toBranchId: string; reason: string },
): Promise<SerialDetailDto> {
  assertBranchInScope(context, body.toBranchId);
  return change(
    context,
    id,
    async (_tx, row) => {
      if (row.status !== "in_stock") {
        throw ruleError(BUSINESS_RULES.SERIAL_INVALID, "Only a unit in stock can move", {
          status: row.status,
        });
      }
      if (row.branchId === body.toBranchId) throw invalid("toBranchId", "It is already there");
      return {
        changes: { branchId: body.toBranchId },
        event: "moved",
        branchId: body.toBranchId,
        action: "serial.moved",
      };
    },
    body.reason,
  );
}

/** Writes a unit off (destroyed, returned to the supplier, lost). */
export function scrap(
  context: AuthedContext,
  id: string,
  reason: string,
): Promise<SerialDetailDto> {
  return change(
    context,
    id,
    async (_tx, row) => {
      if (row.status !== "in_stock" && row.status !== "returned") {
        throw ruleError(
          BUSINESS_RULES.SERIAL_INVALID,
          "Only a unit in stock or returned can be scrapped",
          {
            status: row.status,
          },
        );
      }
      return {
        changes: { status: "scrapped" },
        event: "scrapped",
        branchId: row.branchId,
        action: "serial.scrapped",
      };
    },
    reason,
  );
}

// ---------------------------------------------------------------------------------------------
// Transfers, supplier returns, write-offs and finds (D-159, Q-SER1)

type SerialLine = {
  readonly id: string;
  readonly lineNo: number;
  readonly variantId: string;
  readonly qtyMilli: number;
  readonly serialNos: readonly string[];
};

/** Checks a line's serials: one per piece of a serial-tracked SKU, none for others, no repeats. */
async function checkLines(
  database: DbOrTx,
  lines: readonly SerialLine[],
  path: string,
): Promise<Map<string, { sku: string; trackSerial: boolean }>> {
  const tracking = await repository.trackingOf(
    database,
    lines.map((line) => line.variantId),
  );
  for (const line of lines) {
    const track = tracking.get(line.variantId);
    if (!track?.trackSerial) {
      if (line.serialNos.length > 0) {
        throw invalid(path, `Line ${line.lineNo} is not a serial-tracked product`);
      }
      continue;
    }
    const pieces = piecesOf(Math.abs(line.qtyMilli));
    if (line.serialNos.length !== pieces) {
      throw ruleError(
        BUSINESS_RULES.SERIALS_REQUIRED,
        `Line ${line.lineNo} (${track.sku}) needs ${pieces} serial number${pieces === 1 ? "" : "s"}; ${line.serialNos.length} given`,
        { itemId: line.id, lineNo: line.lineNo, required: pieces, given: line.serialNos.length },
      );
    }
    const repeated = duplicateIn(line.serialNos);
    if (repeated) {
      throw ruleError(BUSINESS_RULES.SERIAL_DUPLICATE, `Serial ${repeated} is listed twice`, {
        serialNo: repeated,
      });
    }
  }
  return new Map(
    [...tracking].map(([variantId, track]) => [
      variantId,
      { sku: track.sku, trackSerial: track.trackSerial },
    ]),
  );
}

/** Validates the serials of document lines before anything moves (drafts, approvals). */
export async function assertLineSerials(
  database: DbOrTx,
  lines: readonly SerialLine[],
  path = "lines",
): Promise<void> {
  await checkLines(database, lines, path);
}

/**
 * Takes named units out of stock at a branch: onto a transfer (`in_transit`), back to the supplier
 * (`supplier_returned`) or written off (`scrapped`). Each must be in stock there (a returned,
 * damaged unit may also go back to the supplier or be written off).
 */
export async function issueOut(
  tx: Tx,
  context: AuthedContext,
  input: {
    branchId: string;
    lines: readonly SerialLine[];
    to: "in_transit" | "supplier_returned" | "scrapped";
    refType: string;
    refId: string;
    transferId?: string;
  },
): Promise<number> {
  const tracking = await checkLines(tx, input.lines, "serials");
  const event =
    input.to === "in_transit"
      ? ("dispatched" as const)
      : input.to === "supplier_returned"
        ? ("supplier_returned" as const)
        : ("scrapped" as const);
  let moved = 0;
  for (const line of input.lines) {
    if (!tracking.get(line.variantId)?.trackSerial || line.serialNos.length === 0) continue;
    const found = await repository.findBySerials(tx, line.variantId, line.serialNos);
    const usable = found.filter(
      (serial) =>
        serial.branchId === input.branchId &&
        (serial.status === "in_stock" ||
          (input.to !== "in_transit" && serial.status === "returned")),
    );
    const bad = line.serialNos.filter(
      (serialNo) => !usable.some((serial) => serial.serialNo === serialNo),
    );
    if (bad.length > 0) {
      throw ruleError(
        BUSINESS_RULES.SERIAL_INVALID,
        `Serial ${bad.join(", ")} of line ${line.lineNo} is not in stock at this branch`,
        { lineNo: line.lineNo, serialNos: bad },
      );
    }
    for (const serial of usable) {
      await repository.updateSerial(tx, serial.id, {
        status: input.to,
        transferId: input.to === "in_transit" ? (input.transferId ?? null) : null,
      });
    }
    await repository.insertEvents(
      tx,
      usable.map((serial) => ({
        serialId: serial.id,
        event,
        branchId: input.branchId,
        refType: input.refType,
        refId: input.refId,
        createdBy: context.actor.id,
      })),
    );
    moved += usable.length;
  }
  return moved;
}

/**
 * A transfer arrives: its units in transit come into stock at the receiving branch. When fewer
 * pieces of a line arrive than were sent, the receiver names the units that arrived; the others
 * join the receiver's stock too (as the stock does) and are returned so the transit-loss
 * adjustment names them — approving it writes them off.
 */
export async function arrive(
  tx: Tx,
  context: AuthedContext,
  input: {
    transferId: string;
    toBranchId: string;
    lines: readonly {
      id: string;
      lineNo: number;
      variantId: string;
      receivedMilli: number;
      serialNos: readonly string[];
    }[];
  },
): Promise<Map<string, string[]>> {
  const missing = new Map<string, string[]>();
  for (const line of input.lines) {
    const travelling = await repository.inTransitOf(tx, input.transferId, line.variantId);
    if (travelling.length === 0) {
      if (line.serialNos.length > 0) {
        throw invalid("lines", `Line ${line.lineNo} has no serial-tracked units in transit`);
      }
      continue;
    }
    const pieces = piecesOf(line.receivedMilli);
    if (pieces < travelling.length) {
      if (line.serialNos.length !== pieces) {
        throw ruleError(
          BUSINESS_RULES.SERIALS_REQUIRED,
          `Line ${line.lineNo}: name the ${pieces} serial number${pieces === 1 ? "" : "s"} that arrived`,
          { itemId: line.id, lineNo: line.lineNo, required: pieces, given: line.serialNos.length },
        );
      }
      const bad = line.serialNos.filter(
        (serialNo) => !travelling.some((serial) => serial.serialNo === serialNo),
      );
      if (bad.length > 0) {
        throw ruleError(
          BUSINESS_RULES.SERIAL_INVALID,
          `Serial ${bad.join(", ")} was not sent with this transfer`,
          { lineNo: line.lineNo, serialNos: bad },
        );
      }
      missing.set(
        line.variantId,
        travelling
          .filter((serial) => !line.serialNos.includes(serial.serialNo))
          .map((serial) => serial.serialNo),
      );
    }
    for (const serial of travelling) {
      await repository.updateSerial(tx, serial.id, {
        status: "in_stock",
        branchId: input.toBranchId,
        transferId: null,
      });
    }
    await repository.insertEvents(
      tx,
      travelling.map((serial) => ({
        serialId: serial.id,
        event: "moved" as const,
        branchId: input.toBranchId,
        refType: "transfer",
        refId: input.transferId,
        createdBy: context.actor.id,
      })),
    );
  }
  return missing;
}

/** Units found (a positive adjustment) come into stock with their serials. */
export async function registerFound(
  tx: Tx,
  context: AuthedContext,
  input: { branchId: string; lines: readonly SerialLine[]; refType: string; refId: string },
): Promise<void> {
  const tracking = await checkLines(tx, input.lines, "lines");
  for (const line of input.lines) {
    if (!tracking.get(line.variantId)?.trackSerial || line.serialNos.length === 0) continue;
    const [clash] = await repository.findBySerials(tx, line.variantId, line.serialNos);
    if (clash) {
      throw ruleError(
        BUSINESS_RULES.SERIAL_DUPLICATE,
        `A unit with serial ${clash.serialNo} is already recorded`,
        { serialNo: clash.serialNo },
      );
    }
    const rows = await repository.insertSerials(
      tx,
      line.serialNos.map((serialNo) => ({
        id: newId(),
        variantId: line.variantId,
        serialNo,
        status: "in_stock" as const,
        branchId: input.branchId,
      })),
    );
    await repository.insertEvents(
      tx,
      rows.map((row) => ({
        serialId: row.id,
        event: "registered" as const,
        branchId: input.branchId,
        refType: input.refType,
        refId: input.refId,
        createdBy: context.actor.id,
      })),
    );
  }
}

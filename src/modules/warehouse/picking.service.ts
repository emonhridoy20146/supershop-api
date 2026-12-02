/**
 * Pick lists and waves (WMS-05). The warehouse picks requested transfers: one pick list per
 * transfer, several created together share a wave number. Lines come from the pickable bins
 * holding the stock (first expiry first, walking order), then from unbinned stock. A picker
 * confirms each line on a handheld by scanning the bin and the product; picked units leave the bin
 * for the dispatch area (bin ledger), so the bins show what is really on the shelves. A picked
 * list is packed, and its transfer then ships (shipments.service).
 */
import {
  BUSINESS_RULES,
  type PickListDto,
  type assignPickListBodySchema,
  type createPickListsBodySchema,
  type pickLineBodySchema,
  type pickListListQuerySchema,
} from "@supershop/shared";
import type { z } from "zod";
import { db, type DbOrTx, type Tx } from "../../db/client";
import { AppError, forbidden, notFound, ruleError } from "../../lib/errors";
import { newId } from "../../lib/ids";
import type { AuthedContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import { invalidState, today } from "../inventory/doc-support";
import { resolveLocation, toLocationRef } from "../inventory/locations.service";
import {
  assertBranchInScope,
  branchRefs,
  isBranchVisible,
  lineVariants,
  requireLineVariant,
} from "../inventory/scope";
import { lockVariants } from "../inventory/stock-ledger.service";
import * as transfersRepository from "../inventory/transfers.repository";
import { issueNumber } from "../org/number-series.service";
import * as binLedger from "./bin-ledger.service";
import { batchRef, binRef } from "./bins.service";
import * as repository from "./picking.repository";
import type { PickItemRow, PickListRow } from "./picking.repository";
import * as putaway from "./putaway.service";
import * as links from "./transfer-links.repository";
import * as warehouseRepository from "./warehouse.repository";

type ListQuery = z.output<typeof pickListListQuerySchema>;

function invalid(path: string, message: string): AppError {
  return new AppError("VALIDATION_FAILED", "Check the highlighted fields", [{ path, message }]);
}

export async function toDtos(
  database: DbOrTx,
  rows: readonly PickListRow[],
): Promise<PickListDto[]> {
  const items = await repository.itemsOf(
    database,
    rows.map((row) => row.id),
  );
  const transferRows = await Promise.all(
    [...new Set(rows.filter((row) => row.refType === "transfer").map((row) => row.refId))].map(
      (id) => transfersRepository.findTransfer(database, id),
    ),
  );
  const transferMap = new Map(transferRows.flatMap((row) => (row ? [[row.id, row] as const] : [])));
  const [branchMap, locationMap, variantMap, batchMap, binRows, people] = await Promise.all([
    branchRefs(database, [
      ...rows.map((row) => row.branchId),
      ...[...transferMap.values()].map((row) => row.toBranchId),
    ]),
    warehouseRepository.locationRefs(
      database,
      rows.map((row) => row.locationId),
    ),
    lineVariants(
      database,
      items.map((item) => item.variantId),
    ),
    warehouseRepository.batchRefs(
      database,
      items.map((item) => item.batchId),
    ),
    warehouseRepository.findBinsByIds(
      database,
      items.flatMap((item) => (item.binId ? [item.binId] : [])),
    ),
    warehouseRepository.userRefs(database, [
      ...rows.map((row) => row.assignedTo),
      ...items.map((item) => item.pickedBy),
    ]),
  ]);
  const binMap = new Map(binRows.map((row) => [row.id, row]));
  return rows.map((row) => {
    const branch = branchMap.get(row.branchId);
    const location = locationMap.get(row.locationId);
    if (!branch || !location) throw notFound("Pick list");
    const transfer = transferMap.get(row.refId);
    const toBranch = transfer ? branchMap.get(transfer.toBranchId) : undefined;
    const own = items.filter((item) => item.pickListId === row.id);
    return {
      id: row.id,
      number: row.number,
      branch,
      location: toLocationRef(location),
      waveNo: row.waveNo,
      refType: row.refType,
      refId: row.refId,
      transfer:
        transfer && toBranch ? { id: transfer.id, number: transfer.number, toBranch } : null,
      status: row.status,
      assignedTo: row.assignedTo ? (people.get(row.assignedTo) ?? null) : null,
      lines: own.map((item) => {
        const bin = item.binId ? binMap.get(item.binId) : undefined;
        return {
          id: item.id,
          lineNo: item.lineNo,
          variant: requireLineVariant(variantMap, item.variantId),
          batch: batchRef(batchMap, item.batchId),
          bin: bin ? binRef(bin) : null,
          qtyMilli: item.qtyMilli,
          pickedMilli: item.pickedMilli,
          pickedBy: item.pickedBy ? (people.get(item.pickedBy) ?? null) : null,
          pickedAt: item.pickedAt?.toISOString() ?? null,
        };
      }),
      totalMilli: own.reduce((sum, item) => sum + item.qtyMilli, 0),
      pickedMilli: own.reduce((sum, item) => sum + (item.pickedMilli ?? 0), 0),
      pickedAt: row.pickedAt?.toISOString() ?? null,
      packedAt: row.packedAt?.toISOString() ?? null,
      createdAt: row.createdAt.toISOString(),
    };
  });
}

async function reload(id: string): Promise<PickListDto> {
  const row = await repository.findList(db, id);
  if (!row) throw notFound("Pick list");
  const [dto] = await toDtos(db, [row]);
  if (!dto) throw notFound("Pick list");
  return dto;
}

async function lockWorkable(tx: Tx, context: AuthedContext, id: string) {
  const row = await repository.lockList(tx, id);
  if (!row || !isBranchVisible(context, row.branchId)) throw notFound("Pick list");
  assertBranchInScope(context, row.branchId);
  return row;
}

export async function list(
  context: AuthedContext,
  query: ListQuery,
): Promise<{ rows: PickListDto[]; total: number }> {
  if (query.branchId) assertBranchInScope(context, query.branchId);
  const { page, pageSize, sort, ...filters } = query;
  const result = await repository.listLists(
    db,
    { ...filters, scope: context.actor.branchIds },
    { page, pageSize, sort },
  );
  return { rows: await toDtos(db, result.rows), total: result.total };
}

export async function get(context: AuthedContext, id: string): Promise<PickListDto> {
  const row = await repository.findList(db, id);
  if (!row || !isBranchVisible(context, row.branchId)) throw notFound("Pick list");
  return reload(id);
}

/** Splits each transfer line over the places it can be picked from. */
async function planLines(
  tx: Tx,
  input: { locationId: string; items: readonly { variantId: string; qtyMilli: number }[] },
) {
  const date = today();
  const planned: {
    variantId: string;
    batchId: string | null;
    binId: string | null;
    sort: number | null;
    code: string | null;
    qtyMilli: number;
  }[] = [];
  for (const item of input.items) {
    let left = item.qtyMilli;
    for (const source of await repository.pickSources(tx, {
      locationId: input.locationId,
      variantId: item.variantId,
      today: date,
    })) {
      if (left <= 0) break;
      const take = Math.min(left, source.qtyMilli);
      planned.push({
        variantId: item.variantId,
        batchId: source.batchId,
        binId: source.binId,
        sort: source.binSort,
        code: source.binCode,
        qtyMilli: take,
      });
      left -= take;
    }
    // Not in stock: the line stays for the picker to short-pick.
    if (left > 0) {
      planned.push({
        variantId: item.variantId,
        batchId: null,
        binId: null,
        sort: null,
        code: null,
        qtyMilli: left,
      });
    }
  }
  // Walking order: bins by their sort order and code; unbinned stock at the end.
  return planned.sort((a, b) => {
    if (a.binId === null || b.binId === null) return a.binId === b.binId ? 0 : a.binId ? -1 : 1;
    return (a.sort ?? 0) - (b.sort ?? 0) || (a.code ?? "").localeCompare(b.code ?? "");
  });
}

/** Creates pick lists for requested transfers of the acting warehouse; two or more make a wave. */
export async function create(
  context: AuthedContext,
  body: z.output<typeof createPickListsBodySchema>,
): Promise<PickListDto[]> {
  const ids = await db.transaction(async (tx) => {
    const transferRows = [];
    for (const [index, transferId] of body.transferIds.entries()) {
      const transfer = await transfersRepository.lockTransfer(tx, transferId);
      if (
        !transfer ||
        (!isBranchVisible(context, transfer.fromBranchId) &&
          !isBranchVisible(context, transfer.toBranchId))
      ) {
        throw notFound("Transfer");
      }
      if (!isBranchVisible(context, transfer.fromBranchId)) {
        throw forbidden("Only the sending branch picks a transfer");
      }
      if (transfer.status !== "requested") {
        throw invalidState(
          `Transfer ${transfer.number} is already ${transfer.status}`,
          transfer.status,
        );
      }
      if ((await repository.liveListsOf(tx, "transfer", transfer.id)).length > 0) {
        throw invalid(
          `transferIds.${index}`,
          `Transfer ${transfer.number} already has a pick list`,
        );
      }
      transferRows.push(transfer);
    }
    const branchIds = new Set(transferRows.map((row) => row.fromBranchId));
    const [branchId] = [...branchIds];
    if (!branchId || branchIds.size > 1) {
      throw invalid("transferIds", "A wave is picked in one warehouse");
    }
    assertBranchInScope(context, branchId);
    const location = await resolveLocation(tx, branchId, body.locationId);
    if (body.assignedTo) await assertPicker(tx, body.assignedTo);
    const waveNo = transferRows.length > 1 ? await repository.nextWaveNo(tx, branchId) : null;
    const created: string[] = [];
    for (const transfer of transferRows) {
      const items = await transfersRepository.itemsOf(tx, [transfer.id]);
      const lines = await planLines(tx, { locationId: location.id, items });
      const id = newId();
      const number = await issueNumber(tx, {
        branchId,
        docType: "pick_list",
        businessDate: today(),
      });
      await repository.insertList(
        tx,
        {
          id,
          number,
          branchId,
          locationId: location.id,
          waveNo,
          refType: "transfer",
          refId: transfer.id,
          status: "open",
          assignedTo: body.assignedTo,
          createdAt: new Date(),
          createdBy: context.actor.id,
        },
        lines.map((line, index) => ({
          id: newId(),
          pickListId: id,
          lineNo: index + 1,
          variantId: line.variantId,
          batchId: line.batchId,
          binId: line.binId,
          qtyMilli: line.qtyMilli,
        })),
      );
      await links.syncReplenishment(tx, transfer.id, "picking");
      await audit.record(tx, context, {
        action: "pick_list.created",
        entityType: "pick_list",
        entityId: id,
        branchId,
        after: {
          number,
          transferNumber: transfer.number,
          waveNo,
          location: location.code,
          lines: lines.length,
          fromBins: lines.filter((line) => line.binId !== null).length,
        },
      });
      created.push(id);
    }
    return created;
  });
  return Promise.all(ids.map((id) => reload(id)));
}

async function assertPicker(database: DbOrTx, userId: string) {
  const people = await warehouseRepository.userRefs(database, [userId]);
  if (!people.has(userId)) throw invalid("assignedTo", "No such user");
}

export async function assign(
  context: AuthedContext,
  id: string,
  body: z.output<typeof assignPickListBodySchema>,
): Promise<PickListDto> {
  await db.transaction(async (tx) => {
    const row = await lockWorkable(tx, context, id);
    if (row.status === "packed" || row.status === "cancelled") {
      throw invalidState(`This pick list is ${row.status}`, row.status);
    }
    if (body.userId) await assertPicker(tx, body.userId);
    await repository.updateList(tx, id, { assignedTo: body.userId });
    await audit.record(tx, context, {
      action: "pick_list.assigned",
      entityType: "pick_list",
      entityId: id,
      branchId: row.branchId,
      before: { assignedTo: row.assignedTo },
      after: { assignedTo: body.userId },
    });
  });
  return reload(id);
}

/**
 * Scan-confirm of one line (WMS-05): the scanned bin must be the line's bin, the scanned code the
 * line's product. Re-scanning corrects the picked quantity while the list is still being picked.
 */
export async function pickLine(
  context: AuthedContext,
  id: string,
  itemId: string,
  body: z.output<typeof pickLineBodySchema>,
): Promise<PickListDto> {
  await db.transaction(async (tx) => {
    const row = await lockWorkable(tx, context, id);
    if (row.status !== "open" && row.status !== "picking") {
      throw invalidState(`This pick list is ${row.status}`, row.status);
    }
    const item = await repository.lockItem(tx, itemId);
    if (!item || item.pickListId !== id) throw notFound("Pick line");
    if (body.pickedMilli > item.qtyMilli) {
      throw invalid("pickedMilli", "More than the line asks for");
    }
    const bin = item.binId ? (await warehouseRepository.findBinsByIds(tx, [item.binId]))[0] : null;
    if (bin && body.binCode !== bin.code) {
      throw ruleError(
        BUSINESS_RULES.PICK_SCAN_MISMATCH,
        `Wrong bin: this line is picked from ${bin.code}`,
        { field: "binCode", expected: bin.code },
      );
    }
    if (!(await repository.codeMatchesVariant(tx, item.variantId, body.productCode))) {
      throw ruleError(BUSINESS_RULES.PICK_SCAN_MISMATCH, "Wrong product for this line", {
        field: "productCode",
      });
    }
    await lockVariants(tx, row.branchId, [item.variantId]);
    const delta = body.pickedMilli - (item.pickedMilli ?? 0);
    if (bin && delta !== 0) {
      await binLedger.changeBinStock(tx, context, {
        binId: bin.id,
        binCode: bin.code,
        variantId: item.variantId,
        batchId: item.batchId,
        qtyMilli: -delta,
        ref: { refType: "pick", refId: item.id },
      });
    }
    await repository.updateItem(tx, item.id, {
      pickedMilli: body.pickedMilli,
      pickedBy: context.actor.id,
      pickedAt: new Date(),
    });
    if (row.status === "open") await repository.updateList(tx, id, { status: "picking" });
  });
  return reload(id);
}

/** Every line scanned (short picks included): the list is picked. */
export async function complete(context: AuthedContext, id: string): Promise<PickListDto> {
  await db.transaction(async (tx) => {
    const row = await lockWorkable(tx, context, id);
    if (row.status === "picked") return;
    if (row.status !== "open" && row.status !== "picking") {
      throw invalidState(`This pick list is ${row.status}`, row.status);
    }
    const items = await repository.itemsOf(tx, [id]);
    const open = items.filter((item) => item.pickedMilli === null);
    if (open.length > 0) {
      throw ruleError(
        BUSINESS_RULES.PICK_INCOMPLETE,
        `Scan line ${open.map((item) => item.lineNo).join(", ")} first`,
        { lineNos: open.map((item) => item.lineNo) },
      );
    }
    const asked = items.reduce((sum, item) => sum + item.qtyMilli, 0);
    const picked = items.reduce((sum, item) => sum + (item.pickedMilli ?? 0), 0);
    await repository.updateList(tx, id, { status: "picked", pickedAt: new Date() });
    await audit.record(tx, context, {
      action: "pick_list.picked",
      entityType: "pick_list",
      entityId: id,
      branchId: row.branchId,
      before: { status: row.status },
      after: {
        status: "picked",
        askedMilli: asked,
        pickedMilli: picked,
        shortMilli: asked - picked,
      },
    });
  });
  return reload(id);
}

export async function pack(context: AuthedContext, id: string): Promise<PickListDto> {
  await db.transaction(async (tx) => {
    const row = await lockWorkable(tx, context, id);
    if (row.status === "packed") return;
    if (row.status !== "picked") throw invalidState("Pick the list before packing it", row.status);
    await repository.updateList(tx, id, { status: "packed", packedAt: new Date() });
    await audit.record(tx, context, {
      action: "pick_list.packed",
      entityType: "pick_list",
      entityId: id,
      branchId: row.branchId,
      before: { status: row.status },
      after: { status: "packed" },
    });
  });
  return reload(id);
}

/**
 * Cancels a pick list whose transfer has not left. Units already taken from bins wait outside
 * them, so each gets a put-away task back into a bin.
 */
export async function cancel(
  context: AuthedContext,
  id: string,
  reason: string,
): Promise<PickListDto> {
  await db.transaction(async (tx) => {
    const row = await lockWorkable(tx, context, id);
    if (row.status === "cancelled") return;
    const transfer = await transfersRepository.findTransfer(tx, row.refId);
    if (transfer && transfer.status !== "requested") {
      throw invalidState(`Transfer ${transfer.number} has already left`, transfer.status);
    }
    const items: PickItemRow[] = await repository.itemsOf(tx, [id]);
    let returned = 0;
    for (const item of items) {
      if (!item.binId || !item.pickedMilli) continue;
      await putaway.openTask(tx, context, {
        branchId: row.branchId,
        locationId: row.locationId,
        variantId: item.variantId,
        batchId: item.batchId,
        qtyMilli: item.pickedMilli,
        refType: "pick_cancel",
        refId: item.id,
      });
      returned += item.pickedMilli;
    }
    await repository.updateList(tx, id, { status: "cancelled" });
    await audit.record(tx, context, {
      action: "pick_list.cancelled",
      entityType: "pick_list",
      entityId: id,
      branchId: row.branchId,
      before: { status: row.status },
      after: { status: "cancelled", returnedToPutawayMilli: returned },
      reason,
    });
  });
  return reload(id);
}

/** Units picked per SKU and batch over a transfer's packed pick lists (shipments.service). */
export async function pickedForTransfer(database: DbOrTx, transferId: string) {
  const lists = await repository.liveListsOf(database, "transfer", transferId);
  const items = await repository.itemsOf(
    database,
    lists.map((row) => row.id),
  );
  return { lists, items };
}

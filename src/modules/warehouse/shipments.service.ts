/**
 * Vehicles, shipments, gate passes, branch receiving and cross-dock (WMS-06, 07, 08). A shipment
 * carries one transfer: it is packed (from the transfer's packed pick lists, if any), dispatched
 * with a vehicle and a driver — which dispatches the transfer (Mushak-6.5 challan) and numbers the
 * gate pass — and received by the branch against the dispatch note. What the branch finds short,
 * damaged or different is recorded as discrepancies; shortages become the transfer's pending
 * transit-loss adjustment, damaged units go to the branch's damaged-goods location (D-132).
 */
import {
  BUSINESS_RULES,
  CONFLICT_REASONS,
  formatQty,
  milliQty,
  type GatePassDto,
  type ShipmentDto,
  type VehicleDto,
  type createShipmentBodySchema,
  type createVehicleBodySchema,
  type crossDockBodySchema,
  type dispatchShipmentBodySchema,
  type receiveShipmentBodySchema,
  type shipmentListQuerySchema,
  type updateVehicleBodySchema,
  type vehicleListQuerySchema,
} from "@supershop/shared";
import type { z } from "zod";
import { db, type DbOrTx, type Tx } from "../../db/client";
import { isPgError, PG_ERROR } from "../../db/errors";
import {
  AppError,
  conflictError,
  duplicateError,
  forbidden,
  notFound,
  ruleError,
} from "../../lib/errors";
import { newId } from "../../lib/ids";
import { changesOf } from "../../lib/objects";
import type { AuthedContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import { idTaken, invalidState, today } from "../inventory/doc-support";
import {
  assertBranchInScope,
  branchRefs,
  isBranchVisible,
  lineVariants,
  requireLineVariant,
} from "../inventory/scope";
import * as ledger from "../inventory/stock-ledger.service";
import * as transfersRepository from "../inventory/transfers.repository";
import * as transfers from "../inventory/transfers.service";
import { issueNumber } from "../org/number-series.service";
import * as returnsRepository from "../sales/returns.repository";
import * as picking from "./picking.service";
import * as putaway from "./putaway.service";
import * as replenishmentRepository from "./replenishment.repository";
import * as repository from "./shipments.repository";
import type { ShipmentRow, VehicleRow } from "./shipments.repository";
import * as warehouseRepository from "./warehouse.repository";

function invalid(path: string, message: string): AppError {
  return new AppError("VALIDATION_FAILED", "Check the highlighted fields", [{ path, message }]);
}

// ---------------------------------------------------------------------------------------------
// Vehicles

async function vehicleDtos(database: DbOrTx, rows: readonly VehicleRow[]): Promise<VehicleDto[]> {
  const branchMap = await branchRefs(
    database,
    rows.flatMap((row) => (row.branchId ? [row.branchId] : [])),
  );
  return rows.map((row) => ({
    id: row.id,
    regNo: row.regNo,
    type: row.type,
    capacityKg: row.capacityKg,
    branch: row.branchId ? (branchMap.get(row.branchId) ?? null) : null,
    isActive: row.isActive,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  }));
}

async function vehicleDto(row: VehicleRow): Promise<VehicleDto> {
  const [dto] = await vehicleDtos(db, [row]);
  if (!dto) throw notFound("Vehicle");
  return dto;
}

export async function listVehicles(
  context: AuthedContext,
  query: z.output<typeof vehicleListQuerySchema>,
): Promise<{ rows: VehicleDto[]; total: number }> {
  if (query.branchId) assertBranchInScope(context, query.branchId);
  const { page, pageSize, sort, ...filters } = query;
  const result = await repository.listVehicles(db, filters, { page, pageSize, sort });
  return { rows: await vehicleDtos(db, result.rows), total: result.total };
}

export async function createVehicle(
  context: AuthedContext,
  body: z.output<typeof createVehicleBodySchema>,
): Promise<{ vehicle: VehicleDto; created: boolean }> {
  const existing = await repository.findVehicle(db, body.id);
  if (existing) {
    if (existing.regNo !== body.regNo) {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "A different vehicle already has this id");
    }
    return { vehicle: await vehicleDto(existing), created: false };
  }
  if (body.branchId) assertBranchInScope(context, body.branchId);
  try {
    const row = await db.transaction(async (tx) => {
      const now = new Date();
      const vehicle = await repository.insertVehicle(tx, {
        ...body,
        createdAt: now,
        updatedAt: now,
      });
      await audit.record(tx, context, {
        action: "vehicle.created",
        entityType: "vehicle",
        entityId: vehicle.id,
        branchId: vehicle.branchId,
        after: { regNo: vehicle.regNo, type: vehicle.type, capacityKg: vehicle.capacityKg },
      });
      return vehicle;
    });
    return { vehicle: await vehicleDto(row), created: true };
  } catch (error) {
    if (isPgError(error, PG_ERROR.UNIQUE_VIOLATION, "vehicles_reg_no_uq")) {
      throw duplicateError("regNo", "Another vehicle already has this registration number");
    }
    throw error;
  }
}

export async function updateVehicle(
  context: AuthedContext,
  id: string,
  body: z.output<typeof updateVehicleBodySchema>,
): Promise<VehicleDto> {
  const current = await repository.findVehicle(db, id);
  if (!current) throw notFound("Vehicle");
  if (body.ifUnmodifiedSince && current.updatedAt.getTime() > Date.parse(body.ifUnmodifiedSince)) {
    throw conflictError(
      CONFLICT_REASONS.STALE,
      "Someone else changed this vehicle. Reload and try again.",
    );
  }
  const changes = changesOf(body);
  if (changes.branchId) assertBranchInScope(context, changes.branchId);
  const row = await db.transaction(async (tx) => {
    const updated = await repository.updateVehicle(tx, id, { ...changes, updatedAt: new Date() });
    await audit.record(tx, context, {
      action: "vehicle.updated",
      entityType: "vehicle",
      entityId: id,
      branchId: updated.branchId,
      before: {
        type: current.type,
        capacityKg: current.capacityKg,
        branchId: current.branchId,
        isActive: current.isActive,
      },
      after: {
        type: updated.type,
        capacityKg: updated.capacityKg,
        branchId: updated.branchId,
        isActive: updated.isActive,
      },
    });
    return updated;
  });
  return vehicleDto(row);
}

// ---------------------------------------------------------------------------------------------
// Shipments

const isVisible = (context: AuthedContext, row: ShipmentRow) =>
  isBranchVisible(context, row.fromBranchId) || isBranchVisible(context, row.toBranchId);

async function toDtos(database: DbOrTx, rows: readonly ShipmentRow[]): Promise<ShipmentDto[]> {
  const transferIds = rows.flatMap((row) => (row.transferId ? [row.transferId] : []));
  const transferRows = await Promise.all(
    transferIds.map((id) => transfersRepository.findTransfer(database, id)),
  );
  const transferMap = new Map(transferRows.flatMap((row) => (row ? [[row.id, row] as const] : [])));
  const items = await transfersRepository.itemsOf(database, transferIds);
  const discrepancies = await repository.discrepanciesOf(
    database,
    rows.map((row) => row.id),
  );
  const receiptIds = rows.flatMap((row) =>
    row.refType === "goods_receipt" && row.refId ? [row.refId] : [],
  );
  const receipts = await Promise.all(
    receiptIds.map((id) => warehouseRepository.findReceipt(database, id)),
  );
  const receiptMap = new Map(receipts.flatMap((row) => (row ? [[row.id, row] as const] : [])));
  const [branchMap, variantMap, vehicleMap, people] = await Promise.all([
    branchRefs(
      database,
      rows.flatMap((row) => [row.fromBranchId, row.toBranchId]),
    ),
    lineVariants(database, [
      ...items.map((item) => item.variantId),
      ...discrepancies.map((row) => row.variantId),
    ]),
    repository.findVehicles(
      database,
      rows.map((row) => row.vehicleId),
    ),
    warehouseRepository.userRefs(
      database,
      rows.flatMap((row) => [row.driverId, row.dispatchedBy, row.receivedBy]),
    ),
  ]);
  return rows.map((row) => {
    const fromBranch = branchMap.get(row.fromBranchId);
    const toBranch = branchMap.get(row.toBranchId);
    if (!fromBranch || !toBranch) throw notFound("Branch");
    const transfer = row.transferId ? transferMap.get(row.transferId) : undefined;
    const vehicle = row.vehicleId ? vehicleMap.get(row.vehicleId) : undefined;
    const driverUser = row.driverId ? (people.get(row.driverId) ?? null) : null;
    const receipt =
      row.refType === "goods_receipt" && row.refId ? receiptMap.get(row.refId) : undefined;
    return {
      id: row.id,
      number: row.number,
      fromBranch,
      toBranch,
      transfer: transfer
        ? {
            id: transfer.id,
            number: transfer.number,
            status: transfer.status,
            challanNo: transfer.challanNo,
          }
        : null,
      crossDock: row.crossDock,
      goodsReceipt: receipt ? { id: receipt.id, number: receipt.number } : null,
      status: row.status,
      vehicle: vehicle ? { id: vehicle.id, regNo: vehicle.regNo, type: vehicle.type } : null,
      driver:
        driverUser || row.driverName
          ? {
              user: driverUser,
              name: row.driverName ?? driverUser?.name ?? null,
              phone: row.driverPhone,
            }
          : null,
      gatePassNo: row.gatePassNo,
      lines: items
        .filter((item) => item.transferId === row.transferId)
        .map((item) => ({
          itemId: item.id,
          variant: requireLineVariant(variantMap, item.variantId),
          requestedMilli: item.qtyMilli,
          dispatchedMilli: item.dispatchedMilli,
          receivedMilli: item.receivedMilli,
        })),
      discrepancies: discrepancies
        .filter((entry) => entry.shipmentId === row.id)
        .map((entry) => ({
          id: entry.id,
          variant: requireLineVariant(variantMap, entry.variantId),
          expectedMilli: entry.expectedMilli,
          receivedMilli: entry.receivedMilli,
          damagedMilli: entry.damagedMilli,
          differenceMilli: entry.receivedMilli - entry.expectedMilli,
          note: entry.note,
        })),
      dispatchedAt: row.dispatchedAt?.toISOString() ?? null,
      dispatchedBy: row.dispatchedBy ? (people.get(row.dispatchedBy) ?? null) : null,
      receivedAt: row.receivedAt?.toISOString() ?? null,
      receivedBy: row.receivedBy ? (people.get(row.receivedBy) ?? null) : null,
      createdAt: row.createdAt.toISOString(),
    };
  });
}

async function reload(context: AuthedContext, id: string): Promise<ShipmentDto> {
  const row = await repository.findShipment(db, id);
  if (!row || !isVisible(context, row)) throw notFound("Shipment");
  const [dto] = await toDtos(db, [row]);
  if (!dto) throw notFound("Shipment");
  return dto;
}

async function lockVisible(tx: Tx, context: AuthedContext, id: string) {
  const row = await repository.lockShipment(tx, id);
  if (!row || !isVisible(context, row)) throw notFound("Shipment");
  return row;
}

export async function list(
  context: AuthedContext,
  query: z.output<typeof shipmentListQuerySchema>,
): Promise<{ rows: ShipmentDto[]; total: number }> {
  const branchId = query.branchId ?? context.branchId ?? undefined;
  if (branchId) assertBranchInScope(context, branchId);
  if (query.direction !== "all" && !branchId) {
    throw invalid("query.branchId", "Choose a branch to list incoming or outgoing shipments");
  }
  const { page, pageSize, sort, ...filters } = query;
  const result = await repository.listShipments(
    db,
    { ...filters, branchId, scope: context.actor.branchIds },
    { page, pageSize, sort },
  );
  return { rows: await toDtos(db, result.rows), total: result.total };
}

export function get(context: AuthedContext, id: string): Promise<ShipmentDto> {
  return reload(context, id);
}

interface Transport {
  vehicleId: string | null;
  driverId: string | null;
  driverName: string | null;
  driverPhone: string | null;
}

/** Checks the vehicle and the driver named; `required` at dispatch. */
async function checkTransport(database: DbOrTx, transport: Transport, required: boolean) {
  const vehicle = transport.vehicleId
    ? await repository.findVehicle(database, transport.vehicleId)
    : null;
  if (transport.vehicleId && (!vehicle || !vehicle.isActive)) {
    throw invalid("vehicleId", "Choose an active vehicle");
  }
  const driver = transport.driverId
    ? await repository.activeUser(database, transport.driverId)
    : null;
  if (transport.driverId && (!driver || !driver.isActive)) {
    throw invalid("driverId", "Choose an active user as the driver");
  }
  if (required && (!vehicle || (!driver && !transport.driverName))) {
    throw ruleError(
      BUSINESS_RULES.SHIPMENT_NEEDS_TRANSPORT,
      "A shipment leaves with a vehicle and a driver",
      { vehicle: vehicle !== null, driver: driver !== null || transport.driverName !== null },
    );
  }
  return { vehicle, driver };
}

/** The transfer's pick lists, which must all be packed before it ships. */
async function assertPacked(database: DbOrTx, transferId: string) {
  const picked = await picking.pickedForTransfer(database, transferId);
  const unpacked = picked.lists.filter((row) => row.status !== "packed");
  if (unpacked.length > 0) {
    throw ruleError(
      BUSINESS_RULES.SHIPMENT_NOT_PACKED,
      `Pack pick list ${unpacked.map((row) => row.number).join(", ")} first`,
      { pickListIds: unpacked.map((row) => row.id) },
    );
  }
  return picked;
}

async function insertShipment(
  tx: Tx,
  context: AuthedContext,
  input: Transport & {
    id: string;
    fromBranchId: string;
    toBranchId: string;
    transferId: string;
    crossDock: boolean;
    refType: string | null;
    refId: string | null;
  },
): Promise<ShipmentRow> {
  const number = await issueNumber(tx, {
    branchId: input.fromBranchId,
    docType: "shipment",
    businessDate: today(),
  });
  const row = await repository.insertShipment(tx, {
    ...input,
    number,
    status: "packed",
    createdAt: new Date(),
  });
  await audit.record(tx, context, {
    action: "shipment.created",
    entityType: "shipment",
    entityId: row.id,
    branchId: row.fromBranchId,
    after: {
      number,
      transferId: input.transferId,
      crossDock: input.crossDock,
      vehicleId: input.vehicleId,
      driverId: input.driverId,
    },
  });
  return row;
}

/** Packs a requested transfer of the acting branch into a shipment (WMS-06). Idempotent on `id`. */
export async function create(
  context: AuthedContext,
  body: z.output<typeof createShipmentBodySchema>,
): Promise<{ shipment: ShipmentDto; created: boolean }> {
  const existing = await repository.findShipment(db, body.id);
  if (existing) {
    if (!isVisible(context, existing)) throw idTaken();
    return { shipment: await reload(context, body.id), created: false };
  }
  try {
    await db.transaction(async (tx) => {
      const transfer = await transfersRepository.lockTransfer(tx, body.transferId);
      if (
        !transfer ||
        (!isBranchVisible(context, transfer.fromBranchId) &&
          !isBranchVisible(context, transfer.toBranchId))
      ) {
        throw notFound("Transfer");
      }
      if (!isBranchVisible(context, transfer.fromBranchId)) {
        throw forbidden("Only the sending branch ships a transfer");
      }
      assertBranchInScope(context, transfer.fromBranchId);
      if (transfer.status !== "requested") {
        throw invalidState(
          `Transfer ${transfer.number} is already ${transfer.status}`,
          transfer.status,
        );
      }
      await assertPacked(tx, transfer.id);
      await checkTransport(tx, body, false);
      await insertShipment(tx, context, {
        ...body,
        fromBranchId: transfer.fromBranchId,
        toBranchId: transfer.toBranchId,
        crossDock: false,
        refType: null,
        refId: null,
      });
    });
  } catch (error) {
    if (isPgError(error, PG_ERROR.UNIQUE_VIOLATION, "shipments_transfer_uq")) {
      throw conflictError(CONFLICT_REASONS.DUPLICATE, "This transfer already has a shipment", {
        field: "transferId",
      });
    }
    throw error;
  }
  return { shipment: await reload(context, body.id), created: true };
}

/**
 * Dispatches a packed shipment (WMS-06): what was picked (or, without pick lists, what was
 * requested) leaves with the transfer, and the gate pass is numbered.
 */
export async function dispatch(
  context: AuthedContext,
  id: string,
  body: z.output<typeof dispatchShipmentBodySchema>,
): Promise<ShipmentDto> {
  await db.transaction(async (tx) => {
    const row = await lockVisible(tx, context, id);
    if (!isBranchVisible(context, row.fromBranchId)) {
      throw forbidden("Only the sending branch dispatches a shipment");
    }
    assertBranchInScope(context, row.fromBranchId);
    if (row.status !== "packed")
      throw invalidState("Only a packed shipment can be dispatched", row.status);
    if (!row.transferId) throw new AppError("INTERNAL", "shipment without a transfer");
    const transport: Transport = {
      vehicleId: body.vehicleId !== undefined ? body.vehicleId : row.vehicleId,
      driverId: body.driverId !== undefined ? body.driverId : row.driverId,
      driverName: body.driverName !== undefined ? body.driverName : row.driverName,
      driverPhone: body.driverPhone !== undefined ? body.driverPhone : row.driverPhone,
    };
    const { vehicle, driver } = await checkTransport(tx, transport, true);
    if (!vehicle) throw new AppError("INTERNAL", "vehicle checked above");
    const picked = await assertPacked(tx, row.transferId);
    const items = await transfersRepository.itemsOf(tx, [row.transferId]);
    // D-159 (Q-SER1): the serials of serial-tracked lines travel with the shipment.
    const serialsOf = new Map(body.serials.map((entry) => [entry.itemId, entry.serialNos]));
    for (const [index, entry] of body.serials.entries()) {
      if (!items.some((item) => item.id === entry.itemId))
        throw invalid(`serials.${index}.itemId`, "This line is not on the shipment");
    }
    const lines = items.map((item) => {
      const serialNos = serialsOf.get(item.id) ?? [];
      if (picked.lists.length === 0)
        return { itemId: item.id, qtyMilli: item.qtyMilli, batchId: null, serialNos };
      const parts = picked.items.filter(
        (part) => part.variantId === item.variantId && (part.pickedMilli ?? 0) > 0,
      );
      const qtyMilli = parts.reduce((sum, part) => sum + (part.pickedMilli ?? 0), 0);
      const batches = new Set(parts.map((part) => part.batchId));
      const [only] = [...batches];
      return {
        itemId: item.id,
        qtyMilli,
        batchId: batches.size === 1 && only ? only : null,
        serialNos,
      };
    });
    let fromLocationId = body.fromLocationId;
    if (!fromLocationId && picked.lists[0]) fromLocationId = picked.lists[0].locationId;
    if (!fromLocationId && row.crossDock && row.refId) {
      fromLocationId = (await warehouseRepository.findReceipt(tx, row.refId))?.locationId ?? null;
    }
    const driverName = transport.driverName ?? driver?.name ?? null;
    const { challanNo } = await transfers.dispatchIn(tx, context, row.transferId, {
      fromLocationId,
      vehicleNo: vehicle.regNo.slice(0, 30),
      carrierName: driverName ? driverName.slice(0, 100) : null,
      lines,
    });
    const gatePassNo = await issueNumber(tx, {
      branchId: row.fromBranchId,
      docType: "gate_pass",
      businessDate: today(),
    });
    await repository.updateShipment(tx, id, {
      ...transport,
      driverPhone: transport.driverPhone ?? driver?.phone ?? null,
      gatePassNo,
      status: "dispatched",
      dispatchedAt: new Date(),
      dispatchedBy: context.actor.id,
    });
    await audit.record(tx, context, {
      action: "shipment.dispatched",
      entityType: "shipment",
      entityId: id,
      branchId: row.fromBranchId,
      before: { status: row.status },
      after: {
        status: "dispatched",
        gatePassNo,
        challanNo,
        vehicle: vehicle.regNo,
        driver: driverName,
        units: lines.reduce((sum, line) => sum + line.qtyMilli, 0),
      },
    });
  });
  return reload(context, id);
}

/** What the gate pass prints (WMS-06). */
export async function gatePass(context: AuthedContext, id: string): Promise<GatePassDto> {
  const row = await repository.findShipment(db, id);
  if (!row || !isVisible(context, row)) throw notFound("Shipment");
  if (!row.gatePassNo || !row.dispatchedAt || !row.dispatchedBy) {
    throw invalidState("The gate pass is issued when the shipment is dispatched", row.status);
  }
  const [dto] = await toDtos(db, [row]);
  if (!dto || !dto.vehicle || !dto.dispatchedBy) throw notFound("Shipment");
  return {
    gatePassNo: row.gatePassNo,
    shipmentNumber: row.number,
    transferNumber: dto.transfer?.number ?? null,
    challanNo: dto.transfer?.challanNo ?? null,
    fromBranch: dto.fromBranch,
    toBranch: dto.toBranch,
    vehicleRegNo: dto.vehicle.regNo,
    vehicleType: dto.vehicle.type,
    driverName: dto.driver?.name ?? "",
    driverPhone: dto.driver?.phone ?? null,
    lineCount: dto.lines.filter((line) => (line.dispatchedMilli ?? 0) > 0).length,
    totalMilli: dto.lines.reduce((sum, line) => sum + (line.dispatchedMilli ?? 0), 0),
    dispatchedAt: row.dispatchedAt.toISOString(),
    dispatchedBy: dto.dispatchedBy,
  };
}

/**
 * The branch receives a dispatched shipment against its dispatch note (WMS-07). The transfer is
 * received; damaged units move to the damaged-goods location; every line that differs is kept
 * as a discrepancy for the claim against the warehouse.
 */
export async function receive(
  context: AuthedContext,
  id: string,
  body: z.output<typeof receiveShipmentBodySchema>,
): Promise<ShipmentDto> {
  await db.transaction(async (tx) => {
    const row = await lockVisible(tx, context, id);
    if (!isBranchVisible(context, row.toBranchId)) {
      throw forbidden("Only the receiving branch receives a shipment");
    }
    assertBranchInScope(context, row.toBranchId);
    if (row.status !== "dispatched")
      throw invalidState("Only a dispatched shipment can be received", row.status);
    if (!row.transferId) throw new AppError("INTERNAL", "shipment without a transfer");
    const items = await transfersRepository.itemsOf(tx, [row.transferId]);
    const byId = new Map(items.map((item) => [item.id, item]));
    for (const [index, line] of body.lines.entries()) {
      if (!byId.has(line.itemId))
        throw invalid(`lines.${index}.itemId`, "This line is not on the shipment");
    }
    const { locationId } = await transfers.receiveIn(tx, context, row.transferId, {
      toLocationId: body.toLocationId,
      lines: body.lines.map((line) => ({
        itemId: line.itemId,
        receivedMilli: line.receivedMilli,
        serialNos: line.serialNos,
      })),
      note: body.note,
    });
    const given = new Map(body.lines.map((line) => [line.itemId, line]));
    const damagedAny = body.lines.some((line) => line.damagedMilli > 0);
    const damagedLocation = damagedAny
      ? await returnsRepository.damagedLocation(tx, row.toBranchId)
      : undefined;
    if (damagedAny && !damagedLocation) {
      throw ruleError(
        BUSINESS_RULES.LOCATION_INACTIVE,
        "The branch has no active damaged-goods location",
      );
    }
    const parts = await transfersRepository.itemBatchesOf(
      tx,
      items.map((item) => item.id),
    );
    const now = new Date();
    const discrepancies = [];
    for (const item of items) {
      const expected = item.dispatchedMilli ?? 0;
      const line = given.get(item.id);
      const received = line?.receivedMilli ?? 0;
      const damaged = line?.damagedMilli ?? 0;
      let left = damaged;
      for (const part of parts.filter((candidate) => candidate.transferItemId === item.id)) {
        if (left <= 0 || !damagedLocation) break;
        const take = Math.min(left, part.qtyMilli);
        await ledger.relocate(tx, context, {
          branchId: row.toBranchId,
          fromLocationId: locationId,
          toLocationId: damagedLocation.id,
          variantId: item.variantId,
          qtyMilli: take,
          batchId: part.receivedBatchId,
          ref: {
            refType: "shipment",
            refId: id,
            businessDate: today(),
            note: "Damaged in transit",
          },
        });
        left -= take;
      }
      if (expected === 0 && received === 0) continue;
      if (received !== expected || damaged > 0) {
        discrepancies.push({
          id: newId(),
          shipmentId: id,
          variantId: item.variantId,
          batchId: null,
          expectedMilli: expected,
          receivedMilli: received,
          damagedMilli: damaged,
          note: line?.note ?? null,
          createdAt: now,
          createdBy: context.actor.id,
        });
      }
    }
    await repository.insertDiscrepancies(tx, discrepancies);
    const status = discrepancies.length > 0 ? "received_with_discrepancy" : "received";
    await repository.updateShipment(tx, id, {
      status,
      receivedAt: now,
      receivedBy: context.actor.id,
    });
    await audit.record(tx, context, {
      action: "shipment.received",
      entityType: "shipment",
      entityId: id,
      branchId: row.toBranchId,
      before: { status: row.status },
      after: {
        status,
        discrepancies: discrepancies.length,
        shortMilli: discrepancies.reduce(
          (sum, entry) => sum + Math.max(entry.expectedMilli - entry.receivedMilli, 0),
          0,
        ),
        damagedMilli: discrepancies.reduce((sum, entry) => sum + entry.damagedMilli, 0),
      },
      reason: body.note,
    });
  });
  return reload(context, id);
}

/**
 * Cross-dock (WMS-08): goods of a posted receipt at a warehouse go straight on to branches — one
 * requested transfer and one packed shipment per branch, without put-away. Never more than the
 * receipt brought in, less what was rejected, quarantined or already forwarded.
 */
export async function crossDock(
  context: AuthedContext,
  body: z.output<typeof crossDockBodySchema>,
): Promise<ShipmentDto[]> {
  const receipt = await warehouseRepository.findReceipt(db, body.goodsReceiptId);
  if (!receipt || !isBranchVisible(context, receipt.branchId)) throw notFound("Goods receipt");
  assertBranchInScope(context, receipt.branchId);
  if (receipt.status !== "posted") {
    throw ruleError(BUSINESS_RULES.RECEIPT_NOT_POSTED, "Post the receipt before forwarding it");
  }
  const dc = await replenishmentRepository.branchInfo(db, receipt.branchId);
  if (!dc || dc.type !== "warehouse") {
    throw ruleError(BUSINESS_RULES.NOT_A_WAREHOUSE, "Cross-dock runs at a warehouse", {
      branchId: receipt.branchId,
    });
  }
  for (const [index, allocation] of body.allocations.entries()) {
    if (allocation.toBranchId === receipt.branchId) {
      throw invalid(`allocations.${index}.toBranchId`, "Choose another branch");
    }
  }
  const ids = await db.transaction(async (tx) => {
    const items = await warehouseRepository.receiptItems(tx, receipt.id);
    await ledger.lockVariants(
      tx,
      receipt.branchId,
      items.map((item) => item.variantId),
    );
    for (const item of items) await warehouseRepository.lockReceiptItem(tx, item.id);
    const checked = await warehouseRepository.checkedTotals(
      tx,
      items.map((item) => item.id),
    );
    const already = await repository.crossDocked(tx, receipt.id);
    const room = new Map<string, number>();
    for (const item of items) {
      const out = checked.get(item.id);
      const usable = item.qtyMilli + item.freeQtyMilli - (out ? out.reject + out.quarantine : 0);
      room.set(item.variantId, (room.get(item.variantId) ?? 0) + usable);
    }
    for (const [variantId, qty] of already) room.set(variantId, (room.get(variantId) ?? 0) - qty);
    const wanted = new Map<string, number>();
    for (const allocation of body.allocations) {
      for (const line of allocation.lines) {
        wanted.set(line.variantId, (wanted.get(line.variantId) ?? 0) + line.qtyMilli);
      }
    }
    const variants = await lineVariants(tx, [...wanted.keys()]);
    for (const [variantId, qty] of wanted) {
      const free = room.get(variantId);
      if (free === undefined) throw invalid("allocations", "A product is not on the receipt");
      if (qty > free) {
        throw ruleError(
          BUSINESS_RULES.CROSS_DOCK_QTY_EXCEEDED,
          `Only ${formatQty(milliQty(Math.max(free, 0)))} of ${requireLineVariant(variants, variantId).sku} is left to forward`,
          { variantId, availableMilli: Math.max(free, 0) },
        );
      }
    }
    const created: string[] = [];
    for (const allocation of body.allocations) {
      const transferId = newId();
      await transfers.createIn(tx, context, {
        id: transferId,
        fromBranchId: receipt.branchId,
        toBranchId: allocation.toBranchId,
        notes: `Cross-dock from receipt ${receipt.number ?? ""}`.trim(),
        lines: allocation.lines,
      });
      const shipment = await insertShipment(tx, context, {
        id: newId(),
        fromBranchId: receipt.branchId,
        toBranchId: allocation.toBranchId,
        transferId,
        crossDock: true,
        refType: "goods_receipt",
        refId: receipt.id,
        vehicleId: null,
        driverId: null,
        driverName: null,
        driverPhone: null,
      });
      created.push(shipment.id);
    }
    // Forwarded units are not put away.
    for (const [variantId, qty] of wanted) {
      let left = qty;
      for (const item of items.filter((candidate) => candidate.variantId === variantId)) {
        if (left <= 0) break;
        const take = Math.min(left, item.qtyMilli + item.freeQtyMilli);
        await putaway.reduceForReceiptItem(tx, item.id, take);
        left -= take;
      }
    }
    await audit.record(tx, context, {
      action: "shipment.cross_docked",
      entityType: "goods_receipt",
      entityId: receipt.id,
      branchId: receipt.branchId,
      after: {
        receiptNumber: receipt.number,
        branches: body.allocations.map((allocation) => allocation.toBranchId),
        shipments: created,
      },
    });
    return created;
  });
  return Promise.all(ids.map((shipmentId) => reload(context, shipmentId)));
}

/**
 * Cancels a packed shipment (nothing has left): the transfer can then be re-packed or cancelled.
 * Cross-docked goods get put-away tasks at the warehouse instead.
 */
export async function cancel(context: AuthedContext, id: string, reason: string): Promise<void> {
  await db.transaction(async (tx) => {
    const row = await lockVisible(tx, context, id);
    if (!isBranchVisible(context, row.fromBranchId)) {
      throw forbidden("Only the sending branch cancels a shipment");
    }
    assertBranchInScope(context, row.fromBranchId);
    if (row.status !== "packed") {
      throw invalidState("Only a shipment not yet dispatched can be cancelled", row.status);
    }
    let returned = 0;
    if (row.crossDock && row.refId && row.transferId) {
      const receipt = await warehouseRepository.findReceipt(tx, row.refId);
      for (const item of await transfersRepository.itemsOf(tx, [row.transferId])) {
        if (!receipt) break;
        await putaway.openTask(tx, context, {
          branchId: row.fromBranchId,
          locationId: receipt.locationId,
          variantId: item.variantId,
          batchId: null,
          qtyMilli: item.qtyMilli,
          refType: "cross_dock_cancel",
          refId: row.id,
        });
        returned += item.qtyMilli;
      }
    }
    await repository.deleteShipment(tx, id);
    await audit.record(tx, context, {
      action: "shipment.cancelled",
      entityType: "shipment",
      entityId: id,
      branchId: row.fromBranchId,
      before: { status: row.status, number: row.number, transferId: row.transferId },
      after: { deleted: true, returnedToPutawayMilli: returned },
      reason,
    });
  });
}

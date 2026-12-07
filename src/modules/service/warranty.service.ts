/**
 * SVC-04 (task 7.15, D-182): warranty and service tracking for serialised goods. A sold unit is
 * booked in (under warranty when its `warranty_until` has not passed), may go to the supplier,
 * comes back repaired, replaced (the new unit's serial takes over the warranty) or rejected, and
 * goes back to the customer. Every step is an append-only event and a serial event.
 */
import {
  CONFLICT_REASONS,
  WARRANTY_SERVICE_STATUS_LABELS,
  WARRANTY_SERVICE_TRANSITIONS,
  businessDateOf,
  type createWarrantyServiceBodySchema,
  type SerialEvent,
  type WarrantyCheckDto,
  type warrantyCheckQuerySchema,
  type WarrantyServiceDto,
  type warrantyServiceListQuerySchema,
  type WarrantyServiceStatus,
  type warrantyServiceStatusBodySchema,
} from "@supershop/shared";
import type { z } from "zod";
import { db, type Tx } from "../../db/client";
import { AppError, conflictError, notFound } from "../../lib/errors";
import { newId } from "../../lib/ids";
import { likePattern, pageWindow } from "../../lib/pagination";
import type { AuthedContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import { assertBranchInScope, isBranchVisible } from "../inventory/scope";
import { sendMessage } from "../messaging/messaging.service";
import { issueNumber } from "../org/number-series.service";
import { listBranchScope } from "../purchasing/common";
import { num, type SqlRow } from "../reports/report-kit";
import * as serialsRepository from "../warehouse/serials.repository";
import * as repository from "./warranty.repository";

const text = (value: unknown): string | null =>
  value === null || value === undefined ? null : String(value);

/** The serial event each step writes. */
const SERIAL_EVENT_OF: Partial<Record<WarrantyServiceStatus, SerialEvent>> = {
  received: "service_in",
  sent_to_supplier: "dispatched",
  returned_to_customer: "service_out",
};

function checkDto(row: SqlRow, today: string): WarrantyCheckDto {
  const until = text(row.warranty_until);
  return {
    serial: { id: String(row.id), serialNo: String(row.serial_no), status: String(row.status) },
    variant: { id: String(row.variant_id), sku: String(row.sku), name: String(row.variant_name) },
    soldOn: text(row.sold_on),
    sale:
      row.sale_id === null ? null : { id: String(row.sale_id), number: String(row.sale_number) },
    customer:
      row.customer_id === null
        ? null
        : { id: String(row.customer_id), name: String(row.customer_name) },
    warrantyUntil: until,
    underWarranty: until !== null && until >= today,
    openJob:
      row.open_job_id === null
        ? null
        : { id: String(row.open_job_id), number: String(row.open_job_number) },
  };
}

/** Looks a unit up by serial number before booking it in. */
export async function check(
  query: z.output<typeof warrantyCheckQuerySchema>,
): Promise<WarrantyCheckDto[]> {
  const rows = await repository.unitFacts(db, {
    serialNo: query.serialNo,
    ...(query.variantId ? { variantId: query.variantId } : {}),
  });
  const today = businessDateOf(new Date());
  return rows.map((row) => checkDto(row, today));
}

async function dto(row: SqlRow): Promise<WarrantyServiceDto> {
  const events = await repository.eventsOf(db, String(row.id));
  return {
    id: String(row.id),
    number: String(row.number),
    branch: { id: String(row.branch_id), name: String(row.branch_name) },
    ticket:
      row.ticket_id === null
        ? null
        : { id: String(row.ticket_id), number: String(row.ticket_number) },
    serial: { id: String(row.serial_id), serialNo: String(row.serial_no) },
    variant: { id: String(row.variant_id), sku: String(row.sku), name: String(row.variant_name) },
    customer:
      row.customer_id === null
        ? null
        : { id: String(row.customer_id), name: String(row.customer_name) },
    underWarranty: row.under_warranty === true,
    warrantyUntil: text(row.warranty_until),
    fault: String(row.fault),
    accessories: text(row.accessories),
    chargePaisa: num(row.charge_paisa),
    expectedBy: text(row.expected_by),
    status: String(row.status) as WarrantyServiceStatus,
    supplier:
      row.supplier_id === null
        ? null
        : { id: String(row.supplier_id), name: String(row.supplier_name) },
    replacementSerialNo: text(row.replacement_serial_no),
    events: events.map((event) => ({
      status: String(event.status) as WarrantyServiceStatus,
      note: text(event.note),
      at: new Date(String(event.at)).toISOString(),
      by: { id: String(event.created_by), name: String(event.created_name) },
    })),
    createdAt: new Date(String(row.created_at)).toISOString(),
    updatedAt: new Date(String(row.updated_at)).toISOString(),
  };
}

export async function get(context: AuthedContext, id: string): Promise<WarrantyServiceDto> {
  const row = await repository.findJob(db, id);
  if (!row || !isBranchVisible(context, String(row.branch_id))) {
    throw notFound("Warranty service job");
  }
  return dto(row);
}

export async function list(
  context: AuthedContext,
  query: z.output<typeof warrantyServiceListQuerySchema>,
): Promise<{ rows: WarrantyServiceDto[]; total: number }> {
  if (query.branchId) assertBranchInScope(context, query.branchId);
  const { rows, total } = await repository.listJobs(
    db,
    {
      branchIds: listBranchScope(context, query.branchId),
      status: query.status,
      customerId: query.customerId,
      supplierId: query.supplierId,
      ticketId: query.ticketId,
      search: query.q ? likePattern(query.q) : undefined,
    },
    { sort: query.sort, ...pageWindow(query) },
  );
  return { rows: await Promise.all(rows.map(dto)), total };
}

export async function create(
  context: AuthedContext,
  body: z.output<typeof createWarrantyServiceBodySchema>,
): Promise<{ job: WarrantyServiceDto; created: boolean }> {
  assertBranchInScope(context, body.branchId);
  if (await repository.findJob(db, body.id))
    return { job: await get(context, body.id), created: false };
  const [unit] = await repository.unitFacts(db, { serialId: body.serialId });
  if (!unit) throw notFound("Serial number");
  if (unit.status !== "sold") {
    throw conflictError(CONFLICT_REASONS.INVALID_STATE, "Only a sold unit comes in for service", {
      status: unit.status,
    });
  }
  if (unit.open_job_id !== null) {
    throw conflictError(
      CONFLICT_REASONS.DUPLICATE,
      `This unit is already in for service (${String(unit.open_job_number)})`,
      {
        jobId: unit.open_job_id,
      },
    );
  }
  if (body.ticketId) {
    const ticket = await repository.ticketBrief(db, body.ticketId);
    if (!ticket || !isBranchVisible(context, String(ticket.branch_id))) throw notFound("Ticket");
  }
  const today = businessDateOf(new Date());
  const facts = checkDto(unit, today);
  await db.transaction(async (tx) => {
    const number = await issueNumber(tx, {
      branchId: body.branchId,
      docType: "warranty_service",
      businessDate: today,
    });
    await repository.insertJob(tx, {
      id: body.id,
      number,
      branchId: body.branchId,
      ticketId: body.ticketId,
      serialId: body.serialId,
      variantId: facts.variant.id,
      customerId: facts.customer?.id ?? null,
      underWarranty: facts.underWarranty,
      warrantyUntil: facts.warrantyUntil,
      fault: body.fault,
      accessories: body.accessories,
      chargePaisa: facts.underWarranty ? 0 : body.chargePaisa,
      expectedBy: body.expectedBy,
      supplierId: text(unit.supplier_id),
      createdBy: context.actor.id,
    });
    await repository.insertEvent(tx, {
      id: newId(),
      warrantyServiceId: body.id,
      status: "received",
      note: body.fault,
      createdBy: context.actor.id,
    });
    await serialsRepository.insertEvents(tx, [
      {
        serialId: body.serialId,
        event: "service_in",
        branchId: body.branchId,
        refType: "warranty_service",
        refId: body.id,
        note: number,
        createdBy: context.actor.id,
      },
    ]);
    await audit.record(tx, context, {
      action: "warranty_service.created",
      entityType: "warranty_service",
      entityId: body.id,
      branchId: body.branchId,
      after: { number, serialId: body.serialId, underWarranty: facts.underWarranty },
    });
  });
  return { job: await get(context, body.id), created: true };
}

export async function changeStatus(
  context: AuthedContext,
  id: string,
  body: z.output<typeof warrantyServiceStatusBodySchema>,
): Promise<WarrantyServiceDto> {
  if (body.supplierId && !(await repository.supplierExists(db, body.supplierId))) {
    throw notFound("Supplier");
  }
  await db.transaction(async (tx) => {
    const job = await repository.lockJob(tx, id);
    if (!job || !isBranchVisible(context, job.branchId)) throw notFound("Warranty service job");
    if (!WARRANTY_SERVICE_TRANSITIONS[job.status].includes(body.status)) {
      throw conflictError(
        CONFLICT_REASONS.INVALID_STATE,
        `A job that is ${WARRANTY_SERVICE_STATUS_LABELS[job.status].toLowerCase()} cannot become ${WARRANTY_SERVICE_STATUS_LABELS[body.status].toLowerCase()}`,
        { from: job.status, to: body.status },
      );
    }
    const supplierId = body.supplierId ?? job.supplierId;
    if (body.status === "sent_to_supplier" && !supplierId) {
      throw new AppError("VALIDATION_FAILED", "Choose the supplier it goes to", [
        { path: "supplierId", message: "Required" },
      ]);
    }
    if (body.status === "replaced") {
      await replaceUnit(tx, context, job, body.replacementSerialNo ?? "");
    }
    await repository.updateJob(tx, id, {
      status: body.status,
      ...(body.status === "sent_to_supplier" ? { supplierId } : {}),
      ...(body.status === "replaced" ? { replacementSerialNo: body.replacementSerialNo } : {}),
    });
    await repository.insertEvent(tx, {
      id: newId(),
      warrantyServiceId: id,
      status: body.status,
      note: body.note,
      createdBy: context.actor.id,
    });
    const event = SERIAL_EVENT_OF[body.status];
    if (event) {
      await serialsRepository.insertEvents(tx, [
        {
          serialId: job.serialId,
          event,
          branchId: job.branchId,
          refType: "warranty_service",
          refId: id,
          note: job.number,
          createdBy: context.actor.id,
        },
      ]);
    }
    await audit.record(tx, context, {
      action: "warranty_service.status_changed",
      entityType: "warranty_service",
      entityId: id,
      branchId: job.branchId,
      before: { status: job.status },
      after: { status: body.status, supplierId, replacementSerialNo: body.replacementSerialNo },
    });
  });
  const job = await get(context, id);
  if (body.notifyCustomer && job.customer) {
    await sendMessage({
      template: "warranty_update",
      values: {
        name: job.customer.name,
        job: job.number,
        product: job.variant.name,
        status: WARRANTY_SERVICE_STATUS_LABELS[job.status],
      },
      channels: ["sms"],
      customerId: job.customer.id,
      branchId: job.branch.id,
      related: { type: "warranty_service", id },
    });
  }
  return job;
}

/**
 * The supplier swapped the unit: the new serial is registered as sold to the same customer
 * with the old unit's warranty, and the old one leaves (back with the supplier).
 */
async function replaceUnit(
  tx: Tx,
  context: AuthedContext,
  job: repository.WarrantyServiceRow,
  serialNo: string,
): Promise<void> {
  if (await repository.serialTaken(tx, job.variantId, serialNo)) {
    throw conflictError(CONFLICT_REASONS.DUPLICATE, "That serial number is already registered", {
      serialNo,
    });
  }
  const old = await serialsRepository.lockSerial(tx, job.serialId);
  if (!old) throw notFound("Serial number");
  const [fresh] = await serialsRepository.insertSerials(tx, [
    {
      id: newId(),
      variantId: job.variantId,
      serialNo,
      status: "sold",
      branchId: old.branchId,
      saleItemId: old.saleItemId,
      saleSoldAt: old.saleSoldAt,
      soldOn: old.soldOn,
      warrantyUntil: old.warrantyUntil,
    },
  ]);
  if (!fresh) throw new AppError("INTERNAL", "replacement serial insert returned nothing");
  await serialsRepository.updateSerial(tx, old.id, {
    status: job.supplierId ? "supplier_returned" : "scrapped",
  });
  const ref = { branchId: job.branchId, refType: "warranty_service", refId: job.id };
  await serialsRepository.insertEvents(tx, [
    {
      ...ref,
      serialId: old.id,
      event: "replaced",
      note: `Replaced by ${serialNo}`,
      createdBy: context.actor.id,
    },
    {
      ...ref,
      serialId: fresh.id,
      event: "registered",
      note: `Replaces ${old.serialNo}`,
      createdBy: context.actor.id,
    },
  ]);
}

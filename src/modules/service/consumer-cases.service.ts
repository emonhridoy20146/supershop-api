/**
 * SVC-07 (task 7.E18, D-219): the log of consumer-rights complaints made against the business to
 * DNCRP, a mobile court or a court. A case moves received → responded → hearing → a decision
 * (settled, fined, dismissed, withdrawn), then payment of any fine or compensation. Every step is
 * an append-only event with its documents; the job `service-deadlines` reminds the case owner
 * and the branch's managers of the reply date and of each hearing.
 */
import {
  BUSINESS_RULES,
  CONFLICT_REASONS,
  OPEN_CONSUMER_CASE_STATUSES,
  addBusinessDays,
  businessDateOf,
  type ConsumerCaseAuthority,
  type consumerCaseDecisionBodySchema,
  type ConsumerCaseDetailDto,
  type ConsumerCaseDto,
  type consumerCaseEventBodySchema,
  type ConsumerCaseEventDto,
  type ConsumerCaseEventKind,
  type consumerCaseListQuerySchema,
  type consumerCasePaymentBodySchema,
  type ConsumerCaseStatus,
  type createConsumerCaseBodySchema,
  type updateConsumerCaseBodySchema,
} from "@supershop/shared";
import type { z } from "zod";
import { db, type Tx } from "../../db/client";
import { conflictError, duplicateError, notFound, ruleError } from "../../lib/errors";
import { newId } from "../../lib/ids";
import { likePattern, pageWindow } from "../../lib/pagination";
import type { AuthedContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import { assertFresh, fieldError } from "../catalog/common";
import { assertBranchInScope, isBranchVisible } from "../inventory/scope";
import { notify } from "../notifications/notify";
import { listBranchScope } from "../purchasing/common";
import { num, type SqlRow } from "../reports/report-kit";
import * as repository from "./consumer-cases.repository";

/** Reply dates and hearings are reminded about from this many days ahead. */
const REMIND_DAYS_AHEAD = 2;

const text = (value: unknown): string | null =>
  value === null || value === undefined ? null : String(value);
const named = (id: unknown, name: unknown) =>
  id === null || id === undefined ? null : { id: String(id), name: String(name) };
const amount = (value: unknown): number | null =>
  value === null || value === undefined ? null : num(value);
const isOpen = (status: ConsumerCaseStatus) =>
  (OPEN_CONSUMER_CASE_STATUSES as readonly ConsumerCaseStatus[]).includes(status);

function caseDto(row: SqlRow, today: string): ConsumerCaseDto {
  const status = String(row.status) as ConsumerCaseStatus;
  const respondBy = text(row.respond_by);
  return {
    id: String(row.id),
    branch: { id: String(row.branch_id), name: String(row.branch_name) },
    authority: String(row.authority) as ConsumerCaseAuthority,
    referenceNo: String(row.reference_no),
    receivedOn: String(row.received_on),
    respondBy,
    complainantName: String(row.complainant_name),
    complainantPhone: text(row.complainant_phone),
    customer: named(row.customer_id, row.customer_name),
    ticket:
      row.ticket_id === null
        ? null
        : { id: String(row.ticket_id), number: String(row.ticket_number) },
    sale:
      row.sale_id === null || row.sale_number === null
        ? null
        : { id: String(row.sale_id), number: String(row.sale_number) },
    allegation: String(row.allegation),
    sections: (row.sections as string[] | null) ?? [],
    status,
    nextHearingOn: text(row.next_hearing_on),
    assignedTo: named(row.assigned_to, row.assigned_name),
    replyOverdue: status === "received" && respondBy !== null && respondBy < today,
    decidedOn: text(row.decided_on),
    decisionNote: text(row.decision_note),
    finePaisa: amount(row.fine_paisa),
    complainantSharePaisa: amount(row.complainant_share_paisa),
    compensationPaisa: amount(row.compensation_paisa),
    paidOn: text(row.paid_on),
    paymentReference: text(row.payment_reference),
    expenseId: text(row.expense_id),
    fileIds: (row.file_ids as string[] | null) ?? [],
    createdAt: new Date(String(row.created_at)).toISOString(),
    updatedAt: new Date(String(row.updated_at)).toISOString(),
  };
}

function eventDto(row: SqlRow): ConsumerCaseEventDto {
  return {
    id: String(row.id),
    kind: String(row.kind) as ConsumerCaseEventKind,
    occurredOn: String(row.occurred_on),
    note: text(row.note),
    hearingOn: text(row.hearing_on),
    fileIds: (row.file_ids as string[] | null) ?? [],
    createdBy: { id: String(row.created_by), name: String(row.created_name) },
    createdAt: new Date(String(row.created_at)).toISOString(),
  };
}

export async function get(context: AuthedContext, id: string): Promise<ConsumerCaseDetailDto> {
  const row = await repository.findCase(db, id);
  if (!row || !isBranchVisible(context, String(row.branch_id))) throw notFound("Consumer case");
  const events = await repository.eventsOf(db, id);
  return { ...caseDto(row, businessDateOf(new Date())), events: events.map(eventDto) };
}

export async function list(
  context: AuthedContext,
  query: z.output<typeof consumerCaseListQuerySchema>,
): Promise<{ rows: ConsumerCaseDto[]; total: number }> {
  if (query.branchId) assertBranchInScope(context, query.branchId);
  const { rows, total } = await repository.listCases(
    db,
    {
      branchIds: listBranchScope(context, query.branchId),
      authority: query.authority,
      status: query.status,
      open: query.open,
      search: query.q ? likePattern(query.q) : undefined,
    },
    { sort: query.sort, ...pageWindow(query) },
  );
  const today = businessDateOf(new Date());
  return { rows: rows.map((row) => caseDto(row, today)), total };
}

/** The ticket, receipt and customer the case is about must exist and agree with its branch. */
async function checkLinks(
  branchId: string,
  links: {
    readonly customerId?: string | null | undefined;
    readonly ticketId?: string | null | undefined;
    readonly saleId?: string | null | undefined;
    readonly assignedTo?: string | null | undefined;
  },
): Promise<void> {
  if (links.customerId && !(await repository.customerExists(db, links.customerId))) {
    throw notFound("Customer");
  }
  if (links.assignedTo && !(await repository.isActiveUser(db, links.assignedTo))) {
    throw notFound("User");
  }
  const linked = async (row: SqlRow | undefined, what: string, path: string) => {
    if (!row) throw notFound(what);
    if (String(row.branch_id) !== branchId) {
      throw fieldError(path, `That ${what.toLowerCase()} is another branch's`);
    }
    if (links.customerId && row.customer_id !== null && row.customer_id !== links.customerId) {
      throw fieldError(path, `That ${what.toLowerCase()} is another customer's`);
    }
  };
  if (links.ticketId) {
    await linked(await repository.ticketBrief(db, links.ticketId), "Ticket", "ticketId");
  }
  if (links.saleId) {
    await linked(await repository.saleBrief(db, links.saleId), "Sale", "saleId");
  }
}

async function tellOwners(
  tx: Tx,
  row: { id: string; branchId: string; assignedTo: string | null },
  input: { type: string; title: string; key: string },
): Promise<void> {
  const link = `/service/consumer-cases/${row.id}`;
  await notify(tx, {
    audience: { roleKey: "manager" },
    branchId: row.branchId,
    type: input.type,
    title: input.title,
    link,
    data: { caseId: row.id },
    key: `${input.key}:manager`,
  });
  if (row.assignedTo) {
    await notify(tx, {
      audience: { userId: row.assignedTo },
      branchId: row.branchId,
      type: input.type,
      title: input.title,
      link,
      data: { caseId: row.id },
      key: `${input.key}:assignee`,
    });
  }
}

export async function create(
  context: AuthedContext,
  body: z.output<typeof createConsumerCaseBodySchema>,
): Promise<{ consumerCase: ConsumerCaseDetailDto; created: boolean }> {
  assertBranchInScope(context, body.branchId);
  if (await repository.findCaseRow(db, body.id)) {
    return { consumerCase: await get(context, body.id), created: false };
  }
  const today = businessDateOf(new Date());
  if (body.receivedOn > today) throw fieldError("receivedOn", "The notice cannot be in the future");
  if (await repository.caseByReference(db, body.authority, body.referenceNo)) {
    throw duplicateError("referenceNo", "That case number is already logged");
  }
  await checkLinks(body.branchId, body);
  await db.transaction(async (tx) => {
    await repository.insertCase(tx, {
      id: body.id,
      branchId: body.branchId,
      authority: body.authority,
      referenceNo: body.referenceNo,
      receivedOn: body.receivedOn,
      respondBy: body.respondBy,
      complainantName: body.complainantName,
      complainantPhone: body.complainantPhone,
      customerId: body.customerId,
      ticketId: body.ticketId,
      saleId: body.saleId,
      allegation: body.allegation,
      sections: body.sections,
      assignedTo: body.assignedTo,
      fileIds: body.fileIds,
      createdBy: context.actor.id,
    });
    await repository.insertEvent(tx, {
      id: newId(),
      caseId: body.id,
      kind: "received",
      occurredOn: body.receivedOn,
      note: body.respondBy === null ? null : `Reply by ${body.respondBy}`,
      fileIds: body.fileIds,
      createdBy: context.actor.id,
    });
    await audit.record(tx, context, {
      action: "consumer_case.created",
      entityType: "consumer_case",
      entityId: body.id,
      branchId: body.branchId,
      after: {
        authority: body.authority,
        referenceNo: body.referenceNo,
        receivedOn: body.receivedOn,
        respondBy: body.respondBy,
      },
    });
    await tellOwners(
      tx,
      { id: body.id, branchId: body.branchId, assignedTo: body.assignedTo },
      {
        type: "consumer_case.received",
        title: `Consumer-rights complaint ${body.referenceNo} against the branch${
          body.respondBy === null ? "" : `: reply by ${body.respondBy}`
        }`,
        key: `consumer_case.received:${body.id}`,
      },
    );
  });
  return { consumerCase: await get(context, body.id), created: true };
}

async function lockVisible(tx: Tx, context: AuthedContext, id: string) {
  const row = await repository.lockCase(tx, id);
  if (!row || !isBranchVisible(context, row.branchId)) throw notFound("Consumer case");
  return row;
}

function assertOpen(row: repository.ConsumerCaseRow): void {
  if (!isOpen(row.status)) {
    throw ruleError(BUSINESS_RULES.CONSUMER_CASE_CLOSED, "This case is already decided", {
      status: row.status,
    });
  }
}

export async function update(
  context: AuthedContext,
  id: string,
  body: z.output<typeof updateConsumerCaseBodySchema>,
): Promise<ConsumerCaseDetailDto> {
  const current = await repository.findCaseRow(db, id);
  if (!current || !isBranchVisible(context, current.branchId)) throw notFound("Consumer case");
  await checkLinks(current.branchId, {
    customerId: body.customerId === undefined ? current.customerId : body.customerId,
    ticketId: body.ticketId,
    saleId: body.saleId,
    assignedTo: body.assignedTo,
  });
  await db.transaction(async (tx) => {
    const row = await lockVisible(tx, context, id);
    assertFresh(row, body.ifUnmodifiedSince, "consumer case");
    assertOpen(row);
    if (body.respondBy && body.respondBy < row.receivedOn) {
      throw fieldError("respondBy", "The reply date cannot be before the notice");
    }
    const changes = Object.fromEntries(
      Object.entries(body).filter(
        ([key, value]) => key !== "ifUnmodifiedSince" && value !== undefined,
      ),
    ) as Partial<repository.ConsumerCaseRow>;
    await repository.updateCase(tx, id, changes);
    await audit.record(tx, context, {
      action: "consumer_case.updated",
      entityType: "consumer_case",
      entityId: id,
      branchId: row.branchId,
      before: {
        respondBy: row.respondBy,
        customerId: row.customerId,
        ticketId: row.ticketId,
        saleId: row.saleId,
        sections: row.sections,
        assignedTo: row.assignedTo,
      },
      after: changes,
    });
    if (body.assignedTo && body.assignedTo !== row.assignedTo) {
      await notify(tx, {
        audience: { userId: body.assignedTo },
        branchId: row.branchId,
        type: "consumer_case.assigned",
        title: `Consumer-rights case ${row.referenceNo} is yours`,
        link: `/service/consumer-cases/${id}`,
        data: { caseId: id },
      });
    }
  });
  return get(context, id);
}

/** What a manual step does to the case: its new status and next hearing. */
function stepColumns(
  row: repository.ConsumerCaseRow,
  body: z.output<typeof consumerCaseEventBodySchema>,
): Partial<repository.ConsumerCaseRow> {
  const byKind: Record<typeof body.kind, Partial<repository.ConsumerCaseRow>> = {
    response_submitted: row.status === "received" ? { status: "responded" } : {},
    hearing_scheduled: { status: "hearing", nextHearingOn: body.hearingOn },
    hearing_held:
      row.nextHearingOn !== null && row.nextHearingOn <= body.occurredOn
        ? { nextHearingOn: null }
        : {},
    note: {},
  };
  return byKind[body.kind];
}

/** A reply sent, a hearing set or held, or a note; notes are allowed after the decision too. */
export async function addEvent(
  context: AuthedContext,
  id: string,
  body: z.output<typeof consumerCaseEventBodySchema>,
): Promise<ConsumerCaseDetailDto> {
  const existing = await repository.eventCaseId(db, body.id);
  if (existing !== null) {
    if (existing !== id) {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "That id belongs to another case");
    }
    return get(context, id);
  }
  const today = businessDateOf(new Date());
  if (body.occurredOn > today) throw fieldError("occurredOn", "This cannot be in the future");
  await db.transaction(async (tx) => {
    const row = await lockVisible(tx, context, id);
    if (body.kind !== "note") assertOpen(row);
    if (body.occurredOn < row.receivedOn) {
      throw fieldError("occurredOn", "This cannot be before the notice was received");
    }
    if (body.hearingOn !== null && body.hearingOn < body.occurredOn) {
      throw fieldError("hearingOn", "The hearing cannot be before it was set");
    }
    await repository.insertEvent(tx, {
      id: body.id,
      caseId: id,
      kind: body.kind,
      occurredOn: body.occurredOn,
      note: body.note,
      hearingOn: body.hearingOn,
      fileIds: body.fileIds,
      createdBy: context.actor.id,
    });
    const set = stepColumns(row, body);
    await repository.updateCase(tx, id, set);
    await audit.record(tx, context, {
      action: "consumer_case.event_added",
      entityType: "consumer_case",
      entityId: id,
      branchId: row.branchId,
      before: { status: row.status, nextHearingOn: row.nextHearingOn },
      after: { eventId: body.id, kind: body.kind, ...set },
    });
  });
  return get(context, id);
}

export async function decide(
  context: AuthedContext,
  id: string,
  body: z.output<typeof consumerCaseDecisionBodySchema>,
): Promise<ConsumerCaseDetailDto> {
  if (body.decidedOn > businessDateOf(new Date())) {
    throw fieldError("decidedOn", "The decision cannot be in the future");
  }
  await db.transaction(async (tx) => {
    const row = await lockVisible(tx, context, id);
    assertOpen(row);
    if (body.decidedOn < row.receivedOn) {
      throw fieldError("decidedOn", "The decision cannot be before the notice");
    }
    await repository.insertEvent(tx, {
      id: newId(),
      caseId: id,
      kind: "decision",
      occurredOn: body.decidedOn,
      note: body.note,
      fileIds: body.fileIds,
      createdBy: context.actor.id,
    });
    await repository.updateCase(tx, id, {
      status: body.outcome,
      decidedOn: body.decidedOn,
      decisionNote: body.note,
      finePaisa: body.finePaisa,
      complainantSharePaisa: body.complainantSharePaisa,
      compensationPaisa: body.compensationPaisa,
      nextHearingOn: null,
    });
    await audit.record(tx, context, {
      action: "consumer_case.decided",
      entityType: "consumer_case",
      entityId: id,
      branchId: row.branchId,
      before: { status: row.status },
      after: {
        status: body.outcome,
        decidedOn: body.decidedOn,
        finePaisa: body.finePaisa,
        complainantSharePaisa: body.complainantSharePaisa,
        compensationPaisa: body.compensationPaisa,
      },
    });
    if (body.outcome === "penalised") {
      await tellOwners(
        tx,
        { id, branchId: row.branchId, assignedTo: row.assignedTo },
        {
          type: "consumer_case.penalised",
          title: `Consumer-rights case ${row.referenceNo}: the branch was fined`,
          key: `consumer_case.penalised:${id}`,
        },
      );
    }
  });
  return get(context, id);
}

/** Records payment of the fine or compensation (once), with the expense it was booked as. */
export async function pay(
  context: AuthedContext,
  id: string,
  body: z.output<typeof consumerCasePaymentBodySchema>,
): Promise<ConsumerCaseDetailDto> {
  if (body.paidOn > businessDateOf(new Date())) {
    throw fieldError("paidOn", "The payment cannot be in the future");
  }
  const current = await repository.findCaseRow(db, id);
  if (!current || !isBranchVisible(context, current.branchId)) throw notFound("Consumer case");
  if (body.expenseId) {
    const branch = await repository.expenseBranch(db, body.expenseId);
    if (branch === null) throw notFound("Expense");
    if (branch !== current.branchId) {
      throw fieldError("expenseId", "That expense is another branch's");
    }
  }
  await db.transaction(async (tx) => {
    const row = await lockVisible(tx, context, id);
    const owed = (row.finePaisa ?? 0) + (row.compensationPaisa ?? 0);
    if (row.decidedOn === null || owed === 0) {
      throw ruleError(
        BUSINESS_RULES.CONSUMER_CASE_NOT_DECIDED,
        "Only a decision with a fine or compensation is paid",
        { status: row.status },
      );
    }
    if (row.paidOn !== null) {
      throw conflictError(CONFLICT_REASONS.INVALID_STATE, "The payment is already recorded");
    }
    if (body.paidOn < row.decidedOn) {
      throw fieldError("paidOn", "The payment cannot be before the decision");
    }
    await repository.insertEvent(tx, {
      id: newId(),
      caseId: id,
      kind: "payment",
      occurredOn: body.paidOn,
      note: body.note ?? `Paid: ${body.reference}`,
      fileIds: body.fileIds,
      createdBy: context.actor.id,
    });
    await repository.updateCase(tx, id, {
      paidOn: body.paidOn,
      paymentReference: body.reference,
      expenseId: body.expenseId,
    });
    await audit.record(tx, context, {
      action: "consumer_case.paid",
      entityType: "consumer_case",
      entityId: id,
      branchId: row.branchId,
      after: { paidOn: body.paidOn, reference: body.reference, expenseId: body.expenseId },
    });
  });
  return get(context, id);
}

/** Job `service-deadlines`: reply dates (daily until replied) and each coming hearing (once). */
export async function remindDeadlines(now = new Date()): Promise<number> {
  const today = businessDateOf(now);
  const soon = addBusinessDays(today, REMIND_DAYS_AHEAD);
  const { replies, hearings } = await repository.dueReminders(db, today, soon);
  const owners = (row: SqlRow) => ({
    id: String(row.id),
    branchId: String(row.branch_id),
    assignedTo: text(row.assigned_to),
  });
  await Promise.all([
    ...replies.map((row) =>
      db.transaction(async (tx) => {
        const late = String(row.respond_by) < today;
        await tellOwners(tx, owners(row), {
          type: "consumer_case.reply_due",
          title: `Consumer-rights case ${String(row.reference_no)}: reply ${
            late ? "was due" : "due"
          } by ${String(row.respond_by)}`,
          key: `consumer_case.reply_due:${String(row.id)}:${today}`,
        });
        await repository.markReminded(tx, String(row.id), { replyRemindedOn: today });
      }),
    ),
    ...hearings.map((row) =>
      db.transaction(async (tx) => {
        await tellOwners(tx, owners(row), {
          type: "consumer_case.hearing",
          title: `Consumer-rights case ${String(row.reference_no)}: hearing on ${String(row.next_hearing_on)}`,
          key: `consumer_case.hearing:${String(row.id)}:${String(row.next_hearing_on)}`,
        });
        await repository.markReminded(tx, String(row.id), {
          hearingRemindedOn: String(row.next_hearing_on),
        });
      }),
    ),
  ]);
  return replies.length + hearings.length;
}

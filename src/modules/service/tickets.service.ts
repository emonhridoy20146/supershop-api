/**
 * SVC-01…03, 07 (task 7.15, D-182): customer service tickets — opened by staff (counter, phone,
 * SMS, e-mail, WhatsApp) or by the customer (web shop, app); first-reply and resolution timers
 * from `sales.ticketSlaHours` (the resolution clock stops while waiting for the customer),
 * internal notes and replies, resolution codes, and linked actions (refund, replacement, wallet
 * credit, supplier claim). SVC-06 (task 7.E18, D-219): an online complaint also carries the
 * statutory reply deadline (`sales.onlineComplaintResponseHours`, never paused), cannot be
 * resolved before the customer has a reply, and is warned about and escalated by `ticket-sla`.
 */
import {
  BUSINESS_RULES,
  CONFLICT_REASONS,
  TICKET_STATUS_LABELS,
  TICKET_TRANSITIONS,
  businessDateOf,
  divRoundHalfUp,
  isOnlineComplaint,
  type createTicketBodySchema,
  type StatutoryComplaintCountsDto,
  type StatutoryComplaintReportDto,
  type statutoryComplaintReportQuerySchema,
  type StoreTicketDto,
  type storeTicketBodySchema,
  type storeTicketListQuerySchema,
  type storeTicketMessageBodySchema,
  type TicketActionDto,
  type ticketActionBodySchema,
  type TicketActionRefType,
  type TicketActionType,
  type TicketCategory,
  type TicketChannel,
  type TicketDetailDto,
  type TicketDto,
  type ticketListQuerySchema,
  type TicketMessageDto,
  type ticketMessageBodySchema,
  type TicketMessageKind,
  type TicketPriority,
  type TicketResolution,
  type TicketStatus,
  type ticketStatusBodySchema,
  type TicketStatutoryDto,
  type updateTicketBodySchema,
  type WarrantyServiceStatus,
} from "@supershop/shared";
import type { z } from "zod";
import { db, type Tx } from "../../db/client";
import { conflictError, forbidden, notFound, ruleError, AppError } from "../../lib/errors";
import { newId } from "../../lib/ids";
import { likePattern, pageWindow } from "../../lib/pagination";
import type { AuthedContext, RequestContext } from "../../lib/request-context";
import * as posting from "../accounting/posting.service";
import * as audit from "../audit/audit.service";
import { publicUrl } from "../crm/links";
import * as storeCredit from "../customers/store-credit.service";
import { assertBranchInScope, isBranchVisible } from "../inventory/scope";
import { sendMessage } from "../messaging/messaging.service";
import { notify } from "../notifications/notify";
import { issueNumber } from "../org/number-series.service";
import { getSetting } from "../org/settings.service";
import { listBranchScope } from "../purchasing/common";
import { num, type SqlRow } from "../reports/report-kit";
import * as repository from "./tickets.repository";

const HOUR_MS = 3_600_000;
const MINUTE_MS = 60_000;
const BASIS_POINTS = 10_000;
const LIVE: readonly TicketStatus[] = ["open", "in_progress", "waiting_customer"];

const text = (value: unknown): string | null =>
  value === null || value === undefined ? null : String(value);
const iso = (value: unknown): string | null =>
  value === null || value === undefined ? null : new Date(String(value)).toISOString();
const named = (id: unknown, name: unknown) =>
  id === null || id === undefined ? null : { id: String(id), name: String(name) };

async function slaHours(branchId: string, priority: TicketPriority) {
  const sla = await getSetting("sales.ticketSlaHours", branchId);
  return { firstResponse: sla.firstResponse[priority], resolution: sla.resolution[priority] };
}

/** SVC-06: the statutory clock of an online complaint, or null for any other ticket. */
function statutoryDto(row: SqlRow, now: Date): TicketStatutoryDto | null {
  if (row.statutory_due_at === null || row.statutory_due_at === undefined) return null;
  const dueAt = new Date(String(row.statutory_due_at));
  const respondedAt = iso(row.first_responded_at);
  return {
    dueAt: dueAt.toISOString(),
    respondedAt,
    breached: respondedAt === null ? dueAt < now : new Date(respondedAt) > dueAt,
    warnedAt: iso(row.statutory_warned_at),
  };
}

/** The statutory reply deadline of a new ticket, when it is an online complaint. */
async function statutoryDueAt(
  ticket: { readonly channel: TicketChannel; readonly orderId: string | null },
  from: Date,
): Promise<Date | null> {
  if (!isOnlineComplaint(ticket)) return null;
  const hours = await getSetting("sales.onlineComplaintResponseHours");
  return new Date(from.getTime() + hours * HOUR_MS);
}

function ticketDto(row: SqlRow, now = new Date()): TicketDto {
  const firstDue = new Date(String(row.first_response_due_at));
  const resolutionDue = new Date(String(row.resolution_due_at));
  const live = LIVE.includes(String(row.status) as TicketStatus);
  return {
    id: String(row.id),
    number: String(row.number),
    branch: { id: String(row.branch_id), name: String(row.branch_name) },
    customer:
      row.customer_id === null
        ? null
        : {
            id: String(row.customer_id),
            name: String(row.customer_name),
            phone: text(row.customer_phone),
          },
    contactName: text(row.contact_name),
    contactPhone: text(row.contact_phone),
    channel: String(row.channel) as TicketChannel,
    category: String(row.category) as TicketCategory,
    priority: String(row.priority) as TicketPriority,
    status: String(row.status) as TicketStatus,
    subject: String(row.subject),
    description: String(row.description),
    sale:
      row.sale_id === null || row.sale_number === null
        ? null
        : { id: String(row.sale_id), number: String(row.sale_number) },
    order:
      row.order_id === null ? null : { id: String(row.order_id), number: String(row.order_number) },
    variant:
      row.variant_id === null
        ? null
        : {
            id: String(row.variant_id),
            sku: String(row.variant_sku),
            name: String(row.variant_name),
          },
    batchNo: text(row.batch_no),
    serial:
      row.serial_id === null
        ? null
        : { id: String(row.serial_id), serialNo: String(row.serial_no) },
    assignedTo: named(row.assigned_to, row.assigned_name),
    sla: {
      firstResponseDueAt: firstDue.toISOString(),
      firstRespondedAt: iso(row.first_responded_at),
      resolutionDueAt: resolutionDue.toISOString(),
      pausedSince: iso(row.sla_paused_at),
      firstResponseBreached:
        row.first_responded_at === null
          ? live && firstDue < now
          : new Date(String(row.first_responded_at)) > firstDue,
      resolutionBreached:
        row.resolved_at === null
          ? live && row.sla_paused_at === null && resolutionDue < now
          : new Date(String(row.resolved_at)) > resolutionDue,
    },
    statutory: statutoryDto(row, now),
    resolutionCode: (text(row.resolution_code) as TicketResolution | null) ?? null,
    resolutionNote: text(row.resolution_note),
    resolvedAt: iso(row.resolved_at),
    closedAt: iso(row.closed_at),
    reopenedCount: num(row.reopened_count),
    fileIds: (row.file_ids as string[] | null) ?? [],
    createdBy: named(row.created_by, row.created_name),
    createdAt: new Date(String(row.created_at)).toISOString(),
    updatedAt: new Date(String(row.updated_at)).toISOString(),
  };
}

function messageDto(row: SqlRow): TicketMessageDto {
  return {
    id: String(row.id),
    kind: String(row.kind) as TicketMessageKind,
    body: String(row.body),
    fileIds: (row.file_ids as string[] | null) ?? [],
    author: named(row.author_id, row.author_name),
    createdAt: new Date(String(row.created_at)).toISOString(),
  };
}

function actionDto(row: SqlRow): TicketActionDto {
  return {
    id: String(row.id),
    type: String(row.type) as TicketActionType,
    refType: text(row.ref_type) as TicketActionRefType | null,
    refId: text(row.ref_id),
    refNumber: text(row.ref_number),
    amountPaisa: row.amount_paisa === null ? null : num(row.amount_paisa),
    note: String(row.note),
    createdBy: { id: String(row.created_by), name: String(row.created_name) },
    createdAt: new Date(String(row.created_at)).toISOString(),
  };
}

async function visibleRow(context: AuthedContext, id: string): Promise<SqlRow> {
  const row = await repository.findTicket(db, id);
  if (!row || !isBranchVisible(context, String(row.branch_id))) throw notFound("Ticket");
  return row;
}

export async function get(context: AuthedContext, id: string): Promise<TicketDetailDto> {
  const row = await visibleRow(context, id);
  const [messages, actions, jobs] = await Promise.all([
    repository.messagesOf(db, id),
    repository.actionsOf(db, id),
    repository.warrantyJobsOf(db, id),
  ]);
  return {
    ...ticketDto(row),
    messages: messages.map(messageDto),
    actions: actions.map(actionDto),
    warrantyServices: jobs.map((job) => ({
      id: String(job.id),
      number: String(job.number),
      status: String(job.status) as WarrantyServiceStatus,
    })),
  };
}

export async function list(
  context: AuthedContext,
  query: z.output<typeof ticketListQuerySchema>,
): Promise<{ rows: TicketDto[]; total: number }> {
  if (query.branchId) assertBranchInScope(context, query.branchId);
  const { rows, total } = await repository.listTickets(
    db,
    {
      branchIds: listBranchScope(context, query.branchId),
      status: query.status,
      priority: query.priority,
      category: query.category,
      channel: query.channel,
      assignedTo: query.assignedTo,
      customerId: query.customerId,
      queue: query.queue,
      statutory: query.statutory,
      actorId: context.actor.id,
      search: query.q ? likePattern(query.q) : undefined,
      searchText: query.q,
    },
    { sort: query.sort, ...pageWindow(query) },
  );
  const now = new Date();
  return { rows: rows.map((row) => ticketDto(row, now)), total };
}

/** SVC-07: what the ticket is about must exist and belong to its customer. */
async function checkLinks(
  body: Pick<
    z.output<typeof createTicketBodySchema>,
    "customerId" | "saleId" | "orderId" | "variantId" | "serialNo" | "assignedTo"
  >,
): Promise<{ serialId: string | null }> {
  if (body.customerId && !(await repository.customerExists(db, body.customerId))) {
    throw notFound("Customer");
  }
  const owned = async (row: SqlRow | undefined, label: string) => {
    if (!row) throw notFound(label);
    if (body.customerId && row.customer_id !== null && row.customer_id !== body.customerId) {
      throw new AppError("VALIDATION_FAILED", `That ${label.toLowerCase()} is another customer's`, [
        { path: label === "Sale" ? "saleId" : "orderId", message: "Belongs to another customer" },
      ]);
    }
  };
  if (body.saleId) await owned(await repository.saleBrief(db, body.saleId), "Sale");
  if (body.orderId) await owned(await repository.orderBrief(db, body.orderId), "Order");
  if (body.variantId && !(await repository.variantExists(db, body.variantId))) {
    throw notFound("Product");
  }
  if (body.assignedTo && !(await repository.isActiveUser(db, body.assignedTo))) {
    throw notFound("User");
  }
  if (!body.serialNo || !body.variantId) return { serialId: null };
  const serial = await repository.serialByNo(db, body.variantId, body.serialNo);
  if (!serial) throw notFound("Serial number");
  return { serialId: String(serial.id) };
}

async function dueTimes(branchId: string, priority: TicketPriority, from: Date) {
  const hours = await slaHours(branchId, priority);
  return {
    firstResponseDueAt: new Date(from.getTime() + hours.firstResponse * HOUR_MS),
    resolutionDueAt: new Date(from.getTime() + hours.resolution * HOUR_MS),
  };
}

async function tellAssignee(
  tx: Tx,
  ticket: { id: string; number: string; branchId: string; subject: string },
  userId: string,
  title: string,
) {
  await notify(tx, {
    audience: { userId },
    branchId: ticket.branchId,
    type: "ticket.assigned",
    title: `${title}: ${ticket.number} — ${ticket.subject}`,
    link: `/service/tickets/${ticket.id}`,
    data: { ticketId: ticket.id },
  });
}

export async function create(
  context: AuthedContext,
  body: z.output<typeof createTicketBodySchema>,
): Promise<{ ticket: TicketDetailDto; created: boolean }> {
  assertBranchInScope(context, body.branchId);
  const existing = await repository.findTicket(db, body.id);
  if (existing) return { ticket: await get(context, body.id), created: false };
  const { serialId } = await checkLinks(body);
  const now = new Date();
  const due = await dueTimes(body.branchId, body.priority, now);
  const statutory = await statutoryDueAt(body, now);
  await db.transaction(async (tx) => {
    const number = await issueNumber(tx, {
      branchId: body.branchId,
      docType: "ticket",
      businessDate: businessDateOf(now),
    });
    await repository.insertTicket(tx, {
      id: body.id,
      number,
      branchId: body.branchId,
      customerId: body.customerId,
      contactName: body.contactName,
      contactPhone: body.contactPhone,
      channel: body.channel,
      category: body.category,
      priority: body.priority,
      subject: body.subject,
      description: body.description,
      saleId: body.saleId,
      orderId: body.orderId,
      variantId: body.variantId,
      batchNo: body.batchNo,
      serialId,
      assignedTo: body.assignedTo,
      fileIds: body.fileIds,
      ...due,
      statutoryDueAt: statutory,
      createdBy: context.actor.id,
      createdAt: now,
      updatedAt: now,
    });
    await audit.record(tx, context, {
      action: "ticket.created",
      entityType: "ticket",
      entityId: body.id,
      branchId: body.branchId,
      after: {
        number,
        channel: body.channel,
        category: body.category,
        priority: body.priority,
        statutoryDueAt: statutory?.toISOString() ?? null,
      },
    });
    if (body.assignedTo && body.assignedTo !== context.actor.id) {
      await tellAssignee(
        tx,
        { id: body.id, number, branchId: body.branchId, subject: body.subject },
        body.assignedTo,
        "Ticket for you",
      );
    }
  });
  return { ticket: await get(context, body.id), created: true };
}

async function lockLive(tx: Tx, context: AuthedContext, id: string) {
  const ticket = await repository.lockTicket(tx, id);
  if (!ticket || !isBranchVisible(context, ticket.branchId)) throw notFound("Ticket");
  return ticket;
}

export async function update(
  context: AuthedContext,
  id: string,
  body: z.output<typeof updateTicketBodySchema>,
): Promise<TicketDetailDto> {
  if (body.assignedTo && !(await repository.isActiveUser(db, body.assignedTo))) {
    throw notFound("User");
  }
  await db.transaction(async (tx) => {
    const ticket = await lockLive(tx, context, id);
    if (ticket.status === "closed") {
      throw conflictError(CONFLICT_REASONS.INVALID_STATE, "A closed ticket cannot change");
    }
    // A new priority moves both timers, keeping any time the clock was paused.
    const retimed =
      body.priority && body.priority !== ticket.priority
        ? await (async () => {
            const [before, after] = await Promise.all([
              slaHours(ticket.branchId, ticket.priority),
              slaHours(ticket.branchId, body.priority ?? ticket.priority),
            ]);
            const paused =
              ticket.resolutionDueAt.getTime() -
              (ticket.createdAt.getTime() + before.resolution * HOUR_MS);
            return {
              firstResponseDueAt: new Date(
                ticket.createdAt.getTime() + after.firstResponse * HOUR_MS,
              ),
              resolutionDueAt: new Date(
                ticket.createdAt.getTime() + after.resolution * HOUR_MS + paused,
              ),
              firstResponseBreachedAt: null,
              resolutionBreachedAt: null,
            };
          })()
        : {};
    await repository.updateTicket(tx, id, {
      ...(body.priority === undefined ? {} : { priority: body.priority }),
      ...(body.category === undefined ? {} : { category: body.category }),
      ...(body.subject === undefined ? {} : { subject: body.subject }),
      ...(body.assignedTo === undefined ? {} : { assignedTo: body.assignedTo }),
      ...retimed,
    });
    await audit.record(tx, context, {
      action: "ticket.updated",
      entityType: "ticket",
      entityId: id,
      branchId: ticket.branchId,
      before: {
        priority: ticket.priority,
        category: ticket.category,
        subject: ticket.subject,
        assignedTo: ticket.assignedTo,
      },
      after: body,
    });
    if (
      body.assignedTo &&
      body.assignedTo !== ticket.assignedTo &&
      body.assignedTo !== context.actor.id
    ) {
      await tellAssignee(
        tx,
        {
          id,
          number: ticket.number,
          branchId: ticket.branchId,
          subject: body.subject ?? ticket.subject,
        },
        body.assignedTo,
        "Ticket for you",
      );
    }
  });
  return get(context, id);
}

/** The columns a move from one status to another sets (pausing and resuming the clock). */
function movedColumns(
  ticket: repository.TicketRow,
  to: TicketStatus,
  now: Date,
  resolution: { code: TicketResolution | null; note: string | null },
): Partial<repository.TicketRow> {
  const resumed =
    ticket.status === "waiting_customer" && ticket.slaPausedAt
      ? {
          slaPausedAt: null,
          resolutionDueAt: new Date(
            ticket.resolutionDueAt.getTime() + (now.getTime() - ticket.slaPausedAt.getTime()),
          ),
        }
      : {};
  const reopened =
    ticket.status === "resolved"
      ? {
          reopenedCount: ticket.reopenedCount + 1,
          resolvedAt: null,
          resolutionCode: null,
          resolutionNote: null,
        }
      : {};
  const byTarget: Record<TicketStatus, Partial<repository.TicketRow>> = {
    open: {},
    in_progress: { ...resumed, ...reopened },
    waiting_customer: { ...resumed, ...reopened, slaPausedAt: now },
    resolved: {
      ...resumed,
      resolvedAt: now,
      resolutionCode: resolution.code,
      resolutionNote: resolution.note,
    },
    closed: { closedAt: now },
  };
  return { status: to, ...byTarget[to] };
}

function assertMove(from: TicketStatus, to: TicketStatus) {
  if (!TICKET_TRANSITIONS[from].includes(to)) {
    throw conflictError(
      CONFLICT_REASONS.INVALID_STATE,
      `A ticket that is ${TICKET_STATUS_LABELS[from].toLowerCase()} cannot become ${TICKET_STATUS_LABELS[to].toLowerCase()}`,
      { from, to },
    );
  }
}

export async function changeStatus(
  context: AuthedContext,
  id: string,
  body: z.output<typeof ticketStatusBodySchema>,
): Promise<TicketDetailDto> {
  await db.transaction(async (tx) => {
    const ticket = await lockLive(tx, context, id);
    assertMove(ticket.status, body.status);
    if (body.status === "resolved" && ticket.statutoryDueAt && !ticket.firstRespondedAt) {
      throw ruleError(
        BUSINESS_RULES.TICKET_REPLY_REQUIRED,
        "This is an online complaint: send the customer a reply before resolving it",
        { statutoryDueAt: ticket.statutoryDueAt.toISOString() },
      );
    }
    const now = new Date();
    await repository.updateTicket(
      tx,
      id,
      movedColumns(ticket, body.status, now, {
        code: body.resolutionCode ?? null,
        note: body.note,
      }),
    );
    if (body.note && body.status !== "resolved") {
      await repository.insertMessage(tx, {
        id: newId(),
        ticketId: id,
        kind: "note",
        body: body.note,
        authorId: context.actor.id,
      });
    }
    await audit.record(tx, context, {
      action: "ticket.status_changed",
      entityType: "ticket",
      entityId: id,
      branchId: ticket.branchId,
      before: { status: ticket.status },
      after: { status: body.status, resolutionCode: body.resolutionCode ?? null },
    });
  });
  return get(context, id);
}

async function tellCustomer(row: SqlRow) {
  if (row.customer_id === null && row.contact_phone === null) return;
  await sendMessage({
    template: "ticket_reply",
    values: {
      name: String(row.customer_name ?? row.contact_name ?? ""),
      ticket: String(row.number),
      status: TICKET_STATUS_LABELS[String(row.status) as TicketStatus],
      link: publicUrl(`/account/tickets/${String(row.id)}`),
    },
    channels: ["sms"],
    customerId: text(row.customer_id),
    phone: row.customer_id === null ? text(row.contact_phone) : null,
    branchId: String(row.branch_id),
    related: { type: "ticket", id: String(row.id) },
  });
}

/** An internal note or a reply to the customer; the first reply stops the first-reply timer. */
export async function addMessage(
  context: AuthedContext,
  id: string,
  body: z.output<typeof ticketMessageBodySchema>,
): Promise<TicketDetailDto> {
  if (await repository.messageExists(db, body.id)) return get(context, id);
  await db.transaction(async (tx) => {
    const ticket = await lockLive(tx, context, id);
    if (ticket.status === "closed") {
      throw conflictError(CONFLICT_REASONS.INVALID_STATE, "This ticket is closed");
    }
    await repository.insertMessage(tx, {
      id: body.id,
      ticketId: id,
      kind: body.kind,
      body: body.body,
      fileIds: body.fileIds,
      authorId: context.actor.id,
    });
    const now = new Date();
    if (body.kind === "reply") {
      await repository.updateTicket(tx, id, {
        ...(ticket.firstRespondedAt ? {} : { firstRespondedAt: now }),
        ...(ticket.status === "open" ? { status: "in_progress" } : {}),
      });
    } else {
      await repository.updateTicket(tx, id, {});
    }
    await audit.record(tx, context, {
      action: "ticket.replied",
      entityType: "ticket",
      entityId: id,
      branchId: ticket.branchId,
      after: { messageId: body.id, kind: body.kind },
    });
  });
  if (body.kind === "reply" && body.notifyCustomer) {
    const row = await repository.findTicket(db, id);
    if (row) await tellCustomer(row);
  }
  return get(context, id);
}

// Linked actions (SVC-03) -----------------------------------------------------------------------

export async function takeAction(
  context: AuthedContext,
  id: string,
  body: z.output<typeof ticketActionBodySchema>,
): Promise<TicketDetailDto> {
  if (await repository.actionExists(db, body.id)) return get(context, id);
  if (body.refType && body.refId) {
    const target = await repository.actionTarget(db, body.refType, body.refId);
    if (!target) throw notFound("Linked document");
    if (target.branchId && !isBranchVisible(context, target.branchId)) {
      throw notFound("Linked document");
    }
    const ticket = await visibleRow(context, id);
    if (
      ticket.customer_id !== null &&
      target.customerId !== null &&
      target.customerId !== ticket.customer_id
    ) {
      throw new AppError("VALIDATION_FAILED", "That document is another customer's", [
        { path: "refId", message: "Belongs to another customer" },
      ]);
    }
  }
  const limit = await getSetting("sales.ticketGoodwillLimitPaisa");
  const mayExceed = context.actor.permissions.has("wallet.adjust");
  await db.transaction(async (tx) => {
    const ticket = await lockLive(tx, context, id);
    if (ticket.status === "closed") {
      throw conflictError(CONFLICT_REASONS.INVALID_STATE, "This ticket is closed");
    }
    if (body.type === "wallet_credit") {
      const amount = body.amountPaisa ?? 0;
      if (!ticket.customerId) {
        throw new AppError("VALIDATION_FAILED", "Only a registered customer has a wallet", [
          { path: "type", message: "Link the ticket to a customer first" },
        ]);
      }
      const given = await repository.walletCreditedOn(tx, id);
      if (given + amount > limit && !mayExceed) {
        throw ruleError(
          BUSINESS_RULES.GOODWILL_LIMIT,
          "This is more goodwill than customer service may give on one ticket",
          { limitPaisa: limit, givenPaisa: given, requestedPaisa: amount },
        );
      }
      const businessDate = businessDateOf(new Date());
      await storeCredit.post(tx, {
        customerId: ticket.customerId,
        branchId: ticket.branchId,
        type: "goodwill",
        amountPaisa: amount,
        businessDate,
        refType: "ticket_action",
        refId: body.id,
        note: `${ticket.number}: ${body.note}`,
        createdBy: context.actor.id,
      });
      await posting.post(tx, context, {
        sourceType: "ticket_action",
        sourceId: body.id,
        businessDate,
        branchId: ticket.branchId,
        memo: `Goodwill on ${ticket.number}: ${body.note}`,
        lines: [
          { account: "customer_goodwill", debitPaisa: amount },
          { account: "store_credit", creditPaisa: amount },
        ],
      });
    }
    await repository.insertAction(tx, {
      id: body.id,
      ticketId: id,
      type: body.type,
      refType: body.refType,
      refId: body.refId,
      amountPaisa: body.amountPaisa,
      note: body.note,
      createdBy: context.actor.id,
    });
    await repository.updateTicket(tx, id, {});
    await audit.record(tx, context, {
      action: "ticket.action_taken",
      entityType: "ticket",
      entityId: id,
      branchId: ticket.branchId,
      after: {
        actionId: body.id,
        type: body.type,
        refType: body.refType,
        refId: body.refId,
        amountPaisa: body.amountPaisa,
      },
    });
  });
  return get(context, id);
}

// The customer's own tickets (web shop and app) -------------------------------------------------

function storeDto(row: SqlRow, messages: readonly SqlRow[]): StoreTicketDto {
  return {
    id: String(row.id),
    number: String(row.number),
    category: String(row.category) as TicketCategory,
    status: String(row.status) as TicketStatus,
    subject: String(row.subject),
    description: String(row.description),
    order:
      row.order_id === null ? null : { id: String(row.order_id), number: String(row.order_number) },
    createdAt: new Date(String(row.created_at)).toISOString(),
    updatedAt: new Date(String(row.updated_at)).toISOString(),
    messages: messages
      .filter((message) => message.kind !== "note")
      .map((message) => ({
        id: String(message.id),
        fromCustomer: message.kind === "customer",
        body: String(message.body),
        fileIds: (message.file_ids as string[] | null) ?? [],
        createdAt: new Date(String(message.created_at)).toISOString(),
      })),
  };
}

async function ownRow(customerId: string, id: string): Promise<SqlRow> {
  const row = await repository.findTicket(db, id);
  if (!row || row.customer_id !== customerId) throw notFound("Request");
  return row;
}

export async function storeGet(customerId: string, id: string): Promise<StoreTicketDto> {
  const row = await ownRow(customerId, id);
  return storeDto(row, await repository.messagesOf(db, id));
}

export async function storeList(
  customerId: string,
  query: z.output<typeof storeTicketListQuerySchema>,
): Promise<{ rows: StoreTicketDto[]; total: number }> {
  const { rows, total } = await repository.listTickets(
    db,
    { branchIds: "all", customerId, status: query.status, actorId: customerId },
    { sort: query.sort, ...pageWindow(query) },
  );
  return { rows: rows.map((row) => storeDto(row, [])), total };
}

export async function storeCreate(
  context: RequestContext & { actor: { id: string } },
  customerId: string,
  body: z.output<typeof storeTicketBodySchema>,
): Promise<{ ticket: StoreTicketDto; created: boolean }> {
  const existing = await repository.findTicket(db, body.id);
  if (existing) {
    if (existing.customer_id !== customerId) throw forbidden("Not your request");
    return { ticket: await storeGet(customerId, body.id), created: false };
  }
  const order = body.orderId ? await repository.orderBrief(db, body.orderId) : undefined;
  if (body.orderId && (!order || order.customer_id !== customerId)) throw notFound("Order");
  const branchId = order
    ? String(order.branch_id)
    : await repository.defaultBranchOf(db, customerId);
  if (!branchId) throw new AppError("INTERNAL", "no branch takes customer requests");
  const now = new Date();
  const due = await dueTimes(branchId, "normal", now);
  const statutory = await statutoryDueAt(body, now);
  await db.transaction(async (tx) => {
    const number = await issueNumber(tx, {
      branchId,
      docType: "ticket",
      businessDate: businessDateOf(now),
    });
    await repository.insertTicket(tx, {
      id: body.id,
      number,
      branchId,
      customerId,
      channel: body.channel,
      category: body.category,
      subject: body.subject,
      description: body.description,
      orderId: body.orderId,
      fileIds: body.fileIds,
      ...due,
      statutoryDueAt: statutory,
      createdAt: now,
      updatedAt: now,
    });
    await audit.record(tx, context, {
      action: "ticket.created",
      entityType: "ticket",
      entityId: body.id,
      branchId,
      after: {
        number,
        channel: body.channel,
        category: body.category,
        byCustomer: true,
        statutoryDueAt: statutory?.toISOString() ?? null,
      },
    });
    await notify(tx, {
      audience: { roleKey: "call_centre_agent" },
      branchId,
      type: "ticket.new",
      title: `New customer request ${number}: ${body.subject}`,
      link: `/service/tickets/${body.id}`,
      data: { ticketId: body.id },
    });
  });
  return { ticket: await storeGet(customerId, body.id), created: true };
}

/** The customer writes back: waiting or resolved tickets come back to the desk. */
export async function storeReply(
  context: RequestContext & { actor: { id: string } },
  customerId: string,
  id: string,
  body: z.output<typeof storeTicketMessageBodySchema>,
): Promise<StoreTicketDto> {
  await ownRow(customerId, id);
  if (await repository.messageExists(db, body.id)) return storeGet(customerId, id);
  await db.transaction(async (tx) => {
    const ticket = await repository.lockTicket(tx, id);
    if (!ticket) throw notFound("Request");
    if (ticket.status === "closed") {
      throw conflictError(CONFLICT_REASONS.INVALID_STATE, "This request is closed; open a new one");
    }
    await repository.insertMessage(tx, {
      id: body.id,
      ticketId: id,
      kind: "customer",
      body: body.body,
      fileIds: body.fileIds,
      authorId: null,
    });
    const back = ticket.status === "waiting_customer" || ticket.status === "resolved";
    await repository.updateTicket(
      tx,
      id,
      back ? movedColumns(ticket, "in_progress", new Date(), { code: null, note: null }) : {},
    );
    await audit.record(tx, context, {
      action: "ticket.replied",
      entityType: "ticket",
      entityId: id,
      branchId: ticket.branchId,
      after: { messageId: body.id, kind: "customer" },
    });
    if (ticket.assignedTo) {
      await tellAssignee(
        tx,
        { id, number: ticket.number, branchId: ticket.branchId, subject: ticket.subject },
        ticket.assignedTo,
        "The customer wrote back",
      );
    }
  });
  return storeGet(customerId, id);
}

// SLA watch (job `ticket-sla`) -------------------------------------------------------------------

/** Tells the assignee (or the branch's managers) once when a timer runs out. */
export async function alertBreaches(now = new Date()): Promise<number> {
  const rows = await repository.newlyBreached(db, now);
  await Promise.all(
    rows.map(async (row) => {
      const which = {
        firstResponse: row.first_response === true,
        resolution: row.resolution === true,
      };
      const label = which.firstResponse ? "No reply yet" : "Past its resolution time";
      await db.transaction(async (tx) => {
        await notify(tx, {
          audience:
            row.assigned_to === null ? { roleKey: "manager" } : { userId: String(row.assigned_to) },
          branchId: String(row.branch_id),
          type: "ticket.sla",
          title: `${label}: ${String(row.number)} — ${String(row.subject)}`,
          link: `/service/tickets/${String(row.id)}`,
          data: { ticketId: String(row.id), ...which },
          key: `ticket.sla:${String(row.id)}:${which.firstResponse ? "first" : "resolution"}`,
        });
        await repository.markBreached(tx, String(row.id), which, now);
      });
    }),
  );
  return rows.length;
}

/**
 * SVC-06: warns before an online complaint's statutory reply deadline and escalates to the
 * branch's managers when it passes unanswered — once each.
 */
export async function alertStatutory(now = new Date()): Promise<number> {
  const warnHours = await getSetting("sales.onlineComplaintWarnHours");
  const rows = await repository.statutoryDue(
    db,
    now,
    new Date(now.getTime() + warnHours * HOUR_MS),
  );
  await Promise.all(
    rows.map(async (row) => {
      const breached = row.breached === true;
      const ticketId = String(row.id);
      const link = `/service/tickets/${ticketId}`;
      const due = new Date(String(row.statutory_due_at));
      const subject = `${String(row.number)} — ${String(row.subject)}`;
      await db.transaction(async (tx) => {
        const assignee =
          row.assigned_to === null
            ? { roleKey: "call_centre_agent" as const }
            : { userId: String(row.assigned_to) };
        await notify(tx, {
          audience: assignee,
          branchId: String(row.branch_id),
          type: "ticket.statutory",
          title: breached
            ? `Legal reply deadline missed: ${subject}`
            : `Reply needed by law before ${due.toISOString()}: ${subject}`,
          link,
          data: { ticketId, breached, dueAt: due.toISOString() },
          key: `ticket.statutory:${ticketId}:${breached ? "breach" : "warn"}`,
        });
        if (breached) {
          await notify(tx, {
            audience: { roleKey: "manager" },
            branchId: String(row.branch_id),
            type: "ticket.statutory",
            title: `Online complaint unanswered past the legal deadline: ${subject}`,
            link,
            data: { ticketId, breached, dueAt: due.toISOString() },
            key: `ticket.statutory:${ticketId}:breach:manager`,
          });
        }
        await repository.markStatutory(tx, ticketId, breached, now);
      });
    }),
  );
  return rows.length;
}

// Statutory complaint report (SVC-06) ------------------------------------------------------------

function counts(row: SqlRow | undefined): StatutoryComplaintCountsDto {
  const answeredInTime = num(row?.answered_in_time);
  const answeredLate = num(row?.answered_late);
  const overdue = num(row?.overdue);
  const judged = answeredInTime + answeredLate + overdue;
  const median = row?.median_response_ms;
  return {
    received: num(row?.received),
    answeredInTime,
    answeredLate,
    waiting: num(row?.waiting),
    overdue,
    complianceBp:
      judged === 0
        ? null
        : Number(divRoundHalfUp(BigInt(answeredInTime * BASIS_POINTS), BigInt(judged))),
    medianResponseMinutes:
      median === null || median === undefined ? null : Math.round(Number(median) / MINUTE_MS),
  };
}

/** How the business met the statutory reply deadline for online complaints, per branch. */
export async function statutoryReport(
  context: AuthedContext,
  query: z.output<typeof statutoryComplaintReportQuerySchema>,
): Promise<StatutoryComplaintReportDto> {
  if (query.branchId) assertBranchInScope(context, query.branchId);
  const scope = {
    branchIds: listBranchScope(context, query.branchId),
    from: query.from,
    to: query.to,
  };
  const [rows, responseHours] = await Promise.all([
    repository.statutoryCounts(db, scope, new Date()),
    getSetting("sales.onlineComplaintResponseHours"),
  ]);
  const total = rows.find((row) => row.branch_id === null);
  return {
    from: query.from,
    to: query.to,
    responseHours,
    ...counts(total),
    branches: rows
      .filter((row) => row.branch_id !== null)
      .map((row) => ({
        branch: { id: String(row.branch_id), name: String(row.branch_name) },
        ...counts(row),
      })),
  };
}

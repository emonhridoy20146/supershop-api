/**
 * Customer service (SVC-01…05; task 7.15, D-182): tickets with their messages and linked actions,
 * warranty service jobs for serialised units, and product recalls. `ticket_messages`,
 * `ticket_actions`, `warranty_service_events` and `recall_notices` are append-only (trigger).
 * An open recall blocks its batches in the stock ledger (read through `recall_items`).
 * SVC-06 (D-219): online complaints carry the statutory reply deadline; SVC-08: a recall keeps
 * its notices to the authority and the public in `recall_disclosures` (append-only).
 */
import {
  RECALL_AUTHORITIES,
  RECALL_AUTHORITY_METHODS,
  RECALL_DISCLOSURE_KINDS,
  RECALL_PUBLIC_CHANNELS,
  RECALL_SEVERITIES,
  RECALL_STATUSES,
  TICKET_ACTION_REF_TYPES,
  TICKET_ACTION_TYPES,
  TICKET_CATEGORIES,
  TICKET_CHANNELS,
  TICKET_MESSAGE_KINDS,
  TICKET_PRIORITIES,
  TICKET_RESOLUTIONS,
  TICKET_STATUSES,
  WARRANTY_SERVICE_STATUSES,
} from "@supershop/shared";
import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  date,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  text,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { variants } from "./catalog";
import { createdAt, id, paisaColumn, restrict, timestamptz, updatedAt } from "./columns";
import { customers } from "./customers";
import { branches } from "./org";
import { suppliers } from "./suppliers";
import { users } from "./users";
import { serials } from "./warehouse";

export const ticketStatus = pgEnum("ticket_status", TICKET_STATUSES);
export const ticketPriority = pgEnum("ticket_priority", TICKET_PRIORITIES);
export const ticketChannel = pgEnum("ticket_channel", TICKET_CHANNELS);
export const ticketCategory = pgEnum("ticket_category", TICKET_CATEGORIES);
export const ticketResolution = pgEnum("ticket_resolution", TICKET_RESOLUTIONS);
export const ticketMessageKind = pgEnum("ticket_message_kind", TICKET_MESSAGE_KINDS);
export const ticketActionType = pgEnum("ticket_action_type", TICKET_ACTION_TYPES);
export const ticketActionRefType = pgEnum("ticket_action_ref_type", TICKET_ACTION_REF_TYPES);
export const warrantyServiceStatus = pgEnum("warranty_service_status", WARRANTY_SERVICE_STATUSES);
export const recallStatus = pgEnum("recall_status", RECALL_STATUSES);
export const recallSeverity = pgEnum("recall_severity", RECALL_SEVERITIES);
export const recallDisclosureKind = pgEnum("recall_disclosure_kind", RECALL_DISCLOSURE_KINDS);
export const recallAuthority = pgEnum("recall_authority", RECALL_AUTHORITIES);
export const recallAuthorityMethod = pgEnum("recall_authority_method", RECALL_AUTHORITY_METHODS);
export const recallPublicChannel = pgEnum("recall_public_channel", RECALL_PUBLIC_CHANNELS);

export const tickets = pgTable(
  "tickets",
  {
    id: id(),
    number: text().notNull().unique("tickets_number_uq"),
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    customerId: uuid().references(() => customers.id, restrict),
    contactName: text(),
    contactPhone: text(),
    channel: ticketChannel().notNull(),
    category: ticketCategory().notNull(),
    priority: ticketPriority().notNull().default("normal"),
    status: ticketStatus().notNull().default("open"),
    subject: text().notNull(),
    description: text().notNull(),
    /** SVC-07: the receipt (sales are partitioned: no foreign key), order, SKU, batch, unit. */
    saleId: uuid(),
    orderId: uuid(),
    variantId: uuid().references(() => variants.id, restrict),
    batchNo: text(),
    serialId: uuid().references(() => serials.id, restrict),
    assignedTo: uuid().references(() => users.id, restrict),
    fileIds: jsonb().$type<string[]>().notNull().default([]),
    firstResponseDueAt: timestamptz().notNull(),
    firstRespondedAt: timestamptz(),
    resolutionDueAt: timestamptz().notNull(),
    /** The resolution clock is paused while waiting for the customer. */
    slaPausedAt: timestamptz(),
    firstResponseBreachedAt: timestamptz(),
    resolutionBreachedAt: timestamptz(),
    /** SVC-06 (D-219): an online complaint's legal reply deadline (null: not an online complaint). */
    statutoryDueAt: timestamptz(),
    statutoryWarnedAt: timestamptz(),
    statutoryBreachedAt: timestamptz(),
    resolutionCode: ticketResolution(),
    resolutionNote: text(),
    resolvedAt: timestamptz(),
    closedAt: timestamptz(),
    reopenedCount: integer().notNull().default(0),
    /** Null when the customer opened it from the web shop or app. */
    createdBy: uuid().references(() => users.id, restrict),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("tickets_branch_status_idx").on(t.branchId, t.status),
    index("tickets_customer_idx").on(t.customerId),
    index("tickets_assigned_idx").on(t.assignedTo),
    index("tickets_sale_idx").on(t.saleId),
    index("tickets_order_idx").on(t.orderId),
    index("tickets_variant_idx").on(t.variantId),
    index("tickets_serial_idx").on(t.serialId),
    index("tickets_created_by_idx").on(t.createdBy),
    index("tickets_statutory_due_idx")
      .on(t.statutoryDueAt)
      .where(sql`${t.statutoryDueAt} is not null and ${t.firstRespondedAt} is null`),
    index("tickets_resolution_due_idx")
      .on(t.resolutionDueAt)
      .where(sql`${t.status} not in ('resolved', 'closed')`),
    check(
      "tickets_contact_ck",
      sql`${t.customerId} is not null or ${t.contactName} is not null or ${t.contactPhone} is not null`,
    ),
    check(
      "tickets_resolved_ck",
      sql`${t.status} not in ('resolved', 'closed') or (${t.resolutionCode} is not null and ${t.resolvedAt} is not null)`,
    ),
    check("tickets_closed_ck", sql`(${t.status} = 'closed') = (${t.closedAt} is not null)`),
    check("tickets_reopened_ck", sql`${t.reopenedCount} >= 0`),
  ],
);

export const ticketMessages = pgTable(
  "ticket_messages",
  {
    id: id(),
    ticketId: uuid()
      .notNull()
      .references(() => tickets.id, restrict),
    kind: ticketMessageKind().notNull(),
    body: text().notNull(),
    fileIds: jsonb().$type<string[]>().notNull().default([]),
    /** Null for the customer's own messages. */
    authorId: uuid().references(() => users.id, restrict),
    createdAt: createdAt(),
  },
  (t) => [
    index("ticket_messages_ticket_idx").on(t.ticketId, t.createdAt),
    index("ticket_messages_author_idx").on(t.authorId),
    check("ticket_messages_author_ck", sql`(${t.kind} = 'customer') = (${t.authorId} is null)`),
  ],
);

export const ticketActions = pgTable(
  "ticket_actions",
  {
    id: id(),
    ticketId: uuid()
      .notNull()
      .references(() => tickets.id, restrict),
    type: ticketActionType().notNull(),
    refType: ticketActionRefType(),
    refId: uuid(),
    amountPaisa: paisaColumn(),
    note: text().notNull(),
    createdBy: uuid()
      .notNull()
      .references(() => users.id, restrict),
    createdAt: createdAt(),
  },
  (t) => [
    index("ticket_actions_ticket_idx").on(t.ticketId),
    index("ticket_actions_ref_idx").on(t.refType, t.refId),
    index("ticket_actions_created_by_idx").on(t.createdBy),
    uniqueIndex("ticket_actions_ref_uq")
      .on(t.ticketId, t.refType, t.refId)
      .where(sql`${t.refId} is not null`),
    check(
      "ticket_actions_shape_ck",
      sql`case when ${t.type} = 'wallet_credit' then ${t.amountPaisa} > 0 and ${t.refId} is null
        else ${t.amountPaisa} is null and ${t.refId} is not null and ${t.refType} is not null end`,
    ),
  ],
);

export const warrantyServices = pgTable(
  "warranty_services",
  {
    id: id(),
    number: text().notNull().unique("warranty_services_number_uq"),
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    ticketId: uuid().references(() => tickets.id, restrict),
    serialId: uuid()
      .notNull()
      .references(() => serials.id, restrict),
    variantId: uuid()
      .notNull()
      .references(() => variants.id, restrict),
    customerId: uuid().references(() => customers.id, restrict),
    underWarranty: boolean().notNull(),
    warrantyUntil: date({ mode: "string" }),
    fault: text().notNull(),
    accessories: text(),
    chargePaisa: paisaColumn().notNull().default(0),
    expectedBy: date({ mode: "string" }),
    status: warrantyServiceStatus().notNull().default("received"),
    supplierId: uuid().references(() => suppliers.id, restrict),
    replacementSerialNo: text(),
    createdBy: uuid()
      .notNull()
      .references(() => users.id, restrict),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("warranty_services_branch_status_idx").on(t.branchId, t.status),
    index("warranty_services_ticket_idx").on(t.ticketId),
    index("warranty_services_variant_idx").on(t.variantId),
    index("warranty_services_customer_idx").on(t.customerId),
    index("warranty_services_supplier_idx").on(t.supplierId),
    index("warranty_services_created_by_idx").on(t.createdBy),
    /** One unfinished job per unit. */
    uniqueIndex("warranty_services_open_uq")
      .on(t.serialId)
      .where(sql`${t.status} <> 'returned_to_customer'`),
    check("warranty_services_charge_ck", sql`${t.chargePaisa} >= 0`),
    check(
      "warranty_services_replacement_ck",
      sql`${t.status} <> 'replaced' or ${t.replacementSerialNo} is not null`,
    ),
  ],
);

export const warrantyServiceEvents = pgTable(
  "warranty_service_events",
  {
    id: id(),
    warrantyServiceId: uuid()
      .notNull()
      .references(() => warrantyServices.id, restrict),
    status: warrantyServiceStatus().notNull(),
    note: text(),
    at: createdAt(),
    createdBy: uuid()
      .notNull()
      .references(() => users.id, restrict),
  },
  (t) => [
    index("warranty_service_events_job_idx").on(t.warrantyServiceId, t.at),
    index("warranty_service_events_created_by_idx").on(t.createdBy),
  ],
);

export const recalls = pgTable(
  "recalls",
  {
    id: id(),
    number: text().notNull().unique("recalls_number_uq"),
    reason: text().notNull(),
    severity: recallSeverity().notNull(),
    customerAction: text().notNull(),
    status: recallStatus().notNull().default("open"),
    openedBy: uuid()
      .notNull()
      .references(() => users.id, restrict),
    openedAt: createdAt(),
    closedBy: uuid().references(() => users.id, restrict),
    closedAt: timestamptz(),
    closeNote: text(),
    /** SVC-08 (D-219): when the regulator must have been told; set at opening. */
    authorityNoticeDueAt: timestamptz(),
    /** When managers were alerted that the authority notice is late (once). */
    authorityAlertedAt: timestamptz(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("recalls_status_idx").on(t.status),
    index("recalls_opened_by_idx").on(t.openedBy),
    index("recalls_closed_by_idx").on(t.closedBy),
    check(
      "recalls_closed_ck",
      sql`(${t.status} = 'closed') = (${t.closedAt} is not null and ${t.closedBy} is not null)`,
    ),
  ],
);

export const recallItems = pgTable(
  "recall_items",
  {
    id: id(),
    recallId: uuid()
      .notNull()
      .references(() => recalls.id, restrict),
    variantId: uuid()
      .notNull()
      .references(() => variants.id, restrict),
    /** Null recalls every batch of the SKU (and its stock without a batch). */
    batchNo: text(),
  },
  (t) => [
    uniqueIndex("recall_items_uq").on(t.recallId, t.variantId, sql`coalesce(${t.batchNo}, '')`),
    index("recall_items_variant_idx").on(t.variantId, t.batchNo),
  ],
);

export const recallNotices = pgTable(
  "recall_notices",
  {
    id: id(),
    recallId: uuid()
      .notNull()
      .references(() => recalls.id, restrict),
    customerId: uuid()
      .notNull()
      .references(() => customers.id, restrict),
    /** The `messages` row, when a message went out. */
    messageId: uuid(),
    sent: boolean().notNull(),
    createdBy: uuid()
      .notNull()
      .references(() => users.id, restrict),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("recall_notices_sent_uq")
      .on(t.recallId, t.customerId)
      .where(sql`${t.sent}`),
    index("recall_notices_recall_idx").on(t.recallId, t.customerId),
    index("recall_notices_customer_idx").on(t.customerId),
    index("recall_notices_created_by_idx").on(t.createdBy),
  ],
);

export const recallDisclosures = pgTable(
  "recall_disclosures",
  {
    id: id(),
    recallId: uuid()
      .notNull()
      .references(() => recalls.id, restrict),
    kind: recallDisclosureKind().notNull(),
    authority: recallAuthority(),
    method: recallAuthorityMethod(),
    channel: recallPublicChannel(),
    recipient: text().notNull(),
    reference: text(),
    madeAt: timestamptz().notNull(),
    summary: text().notNull(),
    fileIds: jsonb().$type<string[]>().notNull().default([]),
    createdBy: uuid()
      .notNull()
      .references(() => users.id, restrict),
    createdAt: createdAt(),
  },
  (t) => [
    index("recall_disclosures_recall_idx").on(t.recallId, t.kind),
    index("recall_disclosures_created_by_idx").on(t.createdBy),
    check(
      "recall_disclosures_kind_ck",
      sql`(${t.kind} = 'authority' and ${t.authority} is not null and ${t.method} is not null and ${t.channel} is null) or (${t.kind} = 'public' and ${t.channel} is not null and ${t.authority} is null and ${t.method} is null)`,
    ),
  ],
);

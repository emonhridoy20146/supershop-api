/**
 * SRM-12 (task 7.E15, D-213): EDI with large suppliers. One connection per supplier (its key is
 * stored as a SHA-256 hash, the push signing secret encrypted), and the message log: every
 * document sent or received, exactly as it went, with its delivery or processing outcome.
 */
import {
  EDI_DIRECTIONS,
  EDI_DOCUMENT_TYPES,
  EDI_FORMATS,
  EDI_MESSAGE_STATUSES,
} from "@supershop/shared";
import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  index,
  integer,
  pgEnum,
  pgTable,
  text,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { createdAt, id, restrict, timestamptz, updatedAt } from "./columns";
import { branches } from "./org";
import { purchaseOrders } from "./purchasing";
import { suppliers } from "./suppliers";
import { users } from "./users";

export const ediFormat = pgEnum("edi_format", EDI_FORMATS);
export const ediDirection = pgEnum("edi_direction", EDI_DIRECTIONS);
export const ediDocumentType = pgEnum("edi_document_type", EDI_DOCUMENT_TYPES);
export const ediMessageStatus = pgEnum("edi_message_status", EDI_MESSAGE_STATUSES);

export const ediConnections = pgTable(
  "edi_connections",
  {
    id: id(),
    supplierId: uuid()
      .notNull()
      .references(() => suppliers.id, restrict),
    /** The supplier's portal user the key acts as (portal rules and permissions apply). */
    actingUserId: uuid()
      .notNull()
      .references(() => users.id, restrict),
    format: ediFormat().notNull(),
    partnerId: text().notNull(),
    ourId: text(),
    /** null = pull mode. */
    outboundUrl: text(),
    sendPrices: boolean().notNull().default(true),
    allowedIps: text()
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    /** The 8 characters after `sse_`: finds the row; the rest of the key is only hashed. */
    keyLookup: text().notNull(),
    /** SHA-256 (hex) of the whole key. */
    keyHash: text().notNull(),
    keyRotatedAt: timestamptz().notNull().defaultNow(),
    /** AES-256-GCM (secret-box, purpose "edi-signing") of the push signing secret. */
    secretEnc: text().notNull(),
    /** The interchange counter for outbound control references. */
    lastControlNo: integer().notNull().default(0),
    isActive: boolean().notNull().default(true),
    disabledReason: text(),
    lastInboundAt: timestamptz(),
    lastOutboundAt: timestamptz(),
    createdBy: uuid()
      .notNull()
      .references(() => users.id, restrict),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex("edi_connections_supplier_uq").on(t.supplierId),
    uniqueIndex("edi_connections_key_lookup_uq").on(t.keyLookup),
    index("edi_connections_acting_user_idx").on(t.actingUserId),
    index("edi_connections_created_by_idx").on(t.createdBy),
    check("edi_connections_control_ck", sql`${t.lastControlNo} >= 0`),
    check("edi_connections_disabled_ck", sql`${t.isActive} or ${t.disabledReason} is not null`),
  ],
);

export const ediMessages = pgTable(
  "edi_messages",
  {
    id: id(),
    connectionId: uuid()
      .notNull()
      .references(() => ediConnections.id, restrict),
    supplierId: uuid()
      .notNull()
      .references(() => suppliers.id, restrict),
    /** The branch of the order or receipt; null only for an interchange that could not be read. */
    branchId: uuid().references(() => branches.id, restrict),
    direction: ediDirection().notNull(),
    /** null only for an inbound interchange that could not be read at all. */
    documentType: ediDocumentType(),
    format: ediFormat().notNull(),
    controlRef: text().notNull(),
    partnerDocumentNo: text(),
    /** The document exactly as sent or received. */
    payload: text().notNull(),
    status: ediMessageStatus().notNull(),
    entityType: text(),
    entityId: uuid(),
    entityNumber: text(),
    purchaseOrderId: uuid().references(() => purchaseOrders.id, restrict),
    error: text(),
    attempts: integer().notNull().default(0),
    /** Push mode: when the next attempt is due; null = nothing to send (pull mode or settled). */
    nextAttemptAt: timestamptz(),
    lastStatusCode: integer(),
    deliveredAt: timestamptz(),
    acknowledgedAt: timestamptz(),
    acknowledgementRef: text(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    // Each interchange is processed (or sent) once; a rejected one may be sent again.
    uniqueIndex("edi_messages_control_uq")
      .on(t.connectionId, t.direction, t.controlRef)
      .where(sql`${t.status} <> 'rejected'`),
    index("edi_messages_connection_idx").on(t.connectionId, t.createdAt),
    index("edi_messages_supplier_idx").on(t.supplierId, t.createdAt),
    index("edi_messages_purchase_order_idx").on(t.purchaseOrderId),
    index("edi_messages_branch_idx").on(t.branchId, t.createdAt),
    index("edi_messages_due_idx")
      .on(t.nextAttemptAt)
      .where(sql`${t.status} in ('pending', 'failed') and ${t.nextAttemptAt} is not null`),
    index("edi_messages_outbox_idx")
      .on(t.connectionId, t.createdAt)
      .where(sql`${t.direction} = 'out' and ${t.acknowledgedAt} is null`),
    check(
      "edi_messages_status_ck",
      sql`(${t.direction} = 'out' and ${t.status} in ('pending', 'delivered', 'failed', 'gave_up', 'acknowledged'))
        or (${t.direction} = 'in' and ${t.status} in ('accepted', 'rejected'))`,
    ),
    check("edi_messages_attempts_ck", sql`${t.attempts} >= 0`),
  ],
);

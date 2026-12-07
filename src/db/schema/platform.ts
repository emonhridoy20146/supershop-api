/**
 * Platform (INT-05; task 7.16, D-183): API keys for third-party systems (stored as a SHA-256
 * hash, shown once) and outbound webhooks — endpoints with an encrypted signing secret, and the
 * delivery outbox filled in the same transaction as the audited change that raised the event.
 */
import { WEBHOOK_DELIVERY_STATUSES } from "@supershop/shared";
import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  text,
  uuid,
} from "drizzle-orm/pg-core";
import { createdAt, id, restrict, timestamptz, updatedAt } from "./columns";
import { users } from "./users";

export const webhookDeliveryStatus = pgEnum("webhook_delivery_status", WEBHOOK_DELIVERY_STATUSES);

export const apiKeys = pgTable(
  "api_keys",
  {
    id: id(),
    name: text().notNull(),
    /** The 8 characters after `ssk_`: finds the row; the rest of the key is only hashed. */
    lookup: text().notNull().unique("api_keys_lookup_uq"),
    /** SHA-256 (hex) of the whole key. */
    keyHash: text().notNull(),
    scopes: text().array().notNull(),
    /** null = every branch the issuer may act in. */
    branchIds: uuid().array(),
    allowedIps: text().array().notNull().default(sql`'{}'::text[]`),
    expiresAt: timestamptz(),
    lastUsedAt: timestamptz(),
    lastUsedIp: text(),
    /** The key acts with (its scopes ∩) this person's current rights; it dies with the account. */
    createdBy: uuid()
      .notNull()
      .references(() => users.id, restrict),
    createdAt: createdAt(),
    revokedAt: timestamptz(),
    revokedBy: uuid().references(() => users.id, restrict),
    revokeReason: text(),
  },
  (t) => [
    index("api_keys_created_by_idx").on(t.createdBy),
    index("api_keys_revoked_by_idx").on(t.revokedBy),
    check(
      "api_keys_revoked_ck",
      sql`(${t.revokedAt} is null) = (${t.revokedBy} is null) and (${t.revokedAt} is null) = (${t.revokeReason} is null)`,
    ),
  ],
);

export const webhookEndpoints = pgTable(
  "webhook_endpoints",
  {
    id: id(),
    name: text().notNull(),
    url: text().notNull(),
    events: text().array().notNull(),
    /** null = every branch; events without a branch always go. */
    branchIds: uuid().array(),
    /** AES-256-GCM (iv.tag.ciphertext, base64url) of the signing secret. */
    secretEnc: text().notNull(),
    /** The secret before the last rotation: still signs (second signature) until it lapses. */
    previousSecretEnc: text(),
    previousSecretUntil: timestamptz(),
    secretRotatedAt: timestamptz().notNull().defaultNow(),
    isActive: boolean().notNull().default(true),
    disabledReason: text(),
    /** Deliveries that gave up in a row; reset by a delivered one. */
    failureStreak: integer().notNull().default(0),
    createdBy: uuid()
      .notNull()
      .references(() => users.id, restrict),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("webhook_endpoints_created_by_idx").on(t.createdBy),
    index("webhook_endpoints_events_idx").using("gin", t.events),
  ],
);

export const webhookDeliveries = pgTable(
  "webhook_deliveries",
  {
    id: id(),
    endpointId: uuid()
      .notNull()
      .references(() => webhookEndpoints.id, restrict),
    event: text().notNull(),
    /** The branch of the event, if it has one. */
    branchId: uuid(),
    payload: jsonb().notNull(),
    status: webhookDeliveryStatus().notNull().default("pending"),
    attempts: integer().notNull().default(0),
    nextAttemptAt: timestamptz(),
    lastStatusCode: integer(),
    lastError: text(),
    lastDurationMs: integer(),
    deliveredAt: timestamptz(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("webhook_deliveries_endpoint_idx").on(t.endpointId, t.createdAt),
    index("webhook_deliveries_due_idx")
      .on(t.nextAttemptAt)
      .where(sql`${t.status} in ('pending', 'failed')`),
  ],
);

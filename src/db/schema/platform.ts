/**
 * Platform (INT-05; task 7.16, D-183): API keys for third-party systems (stored as a SHA-256
 * hash, shown once) and outbound webhooks — endpoints with an encrypted signing secret, and the
 * delivery outbox filled in the same transaction as the audited change that raised the event.
 * OPS-05 / OPS-08 (D-184): feature flags with branch exceptions, and "view as user" sessions.
 */
import { IMPERSONATION_END_REASONS, WEBHOOK_DELIVERY_STATUSES } from "@supershop/shared";
import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  index,
  primaryKey,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  text,
  uuid,
} from "drizzle-orm/pg-core";
import { createdAt, id, restrict, timestamptz, updatedAt } from "./columns";
import { branches } from "./org";
import { sessions, users } from "./users";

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
    allowedIps: text()
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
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

/** OPS-05: a flag someone has set (flags never set run at their catalogue default). */
export const featureFlags = pgTable(
  "feature_flags",
  {
    key: text().primaryKey(),
    enabled: boolean().notNull(),
    note: text().notNull(),
    updatedBy: uuid()
      .notNull()
      .references(() => users.id, restrict),
    updatedAt: updatedAt(),
  },
  (t) => [index("feature_flags_updated_by_idx").on(t.updatedBy)],
);

/** Branch exceptions to a flag's business-wide state (the rollout). */
export const featureFlagBranches = pgTable(
  "feature_flag_branches",
  {
    flagKey: text()
      .notNull()
      .references(() => featureFlags.key, restrict),
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    enabled: boolean().notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.flagKey, t.branchId] }),
    index("feature_flag_branches_branch_idx").on(t.branchId),
  ],
);

export const impersonationEndReason = pgEnum("impersonation_end_reason", IMPERSONATION_END_REASONS);

/** OPS-08: one "view as user" period of a support user's session. */
export const impersonations = pgTable(
  "impersonations",
  {
    id: id(),
    sessionId: uuid()
      .notNull()
      .references(() => sessions.id, restrict),
    impersonatorId: uuid()
      .notNull()
      .references(() => users.id, restrict),
    targetUserId: uuid()
      .notNull()
      .references(() => users.id, restrict),
    reason: text().notNull(),
    startedAt: timestamptz().notNull().defaultNow(),
    endsAt: timestamptz().notNull(),
    endedAt: timestamptz(),
    endReason: impersonationEndReason(),
  },
  (t) => [
    index("impersonations_session_idx").on(t.sessionId),
    index("impersonations_impersonator_idx").on(t.impersonatorId, t.startedAt),
    index("impersonations_target_idx").on(t.targetUserId, t.startedAt),
    check("impersonations_ended_ck", sql`(${t.endedAt} is null) = (${t.endReason} is null)`),
    check("impersonations_not_self_ck", sql`${t.impersonatorId} <> ${t.targetUserId}`),
  ],
);

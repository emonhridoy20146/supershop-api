import { sql } from "drizzle-orm";
import {
  bigint,
  check,
  index,
  jsonb,
  pgTable,
  primaryKey,
  smallint,
  text,
  uuid,
} from "drizzle-orm/pg-core";
import { createdAt, timestamptz, updatedAt, restrict } from "./columns";
import { branches, terminals } from "./org";
import { users } from "./users";

/**
 * Append-only, hash-chained audit log (docs/03-database.md, docs/06-security.md §9).
 * Range-partitioned by month on `at` (`PARTITION BY RANGE (at)` is added by hand in
 * migrations/0000_foundation.sql; partitions come from `ensure_monthly_partitions()`). `seq` is gapless: a missing number means a removed row.
 * `hash = sha256(prev_hash ‖ canonical row)`, computed by `modules/audit`.
 */
export const auditLog = pgTable(
  "audit_log",
  {
    id: uuid().notNull(),
    seq: bigint({ mode: "number" }).notNull(),
    at: timestamptz().notNull(),
    actorId: uuid().references(() => users.id, restrict),
    actorRole: text(),
    branchId: uuid().references(() => branches.id, restrict),
    terminalId: uuid().references(() => terminals.id, restrict),
    ip: text(),
    userAgent: text(),
    action: text().notNull(),
    entityType: text().notNull(),
    entityId: uuid(),
    before: jsonb(),
    after: jsonb(),
    reason: text(),
    requestId: text(),
    prevHash: text().notNull(),
    hash: text().notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.id, t.at] }),
    index("audit_log_seq_idx").on(t.seq),
    index("audit_log_at_seq_idx").on(t.at, t.seq),
    index("audit_log_entity_idx").on(t.entityType, t.entityId, t.at),
    index("audit_log_actor_id_at_idx").on(t.actorId, t.at),
    index("audit_log_branch_id_at_idx").on(t.branchId, t.at),
    index("audit_log_action_at_idx").on(t.action, t.at),
    index("audit_log_terminal_id_idx").on(t.terminalId),
    check("audit_log_hash_ck", sql`${t.hash} ~ '^[0-9a-f]{64}$'`),
    check("audit_log_prev_hash_ck", sql`${t.prevHash} ~ '^[0-9a-f]{64}$'`),
    check("audit_log_seq_ck", sql`${t.seq} >= 1`),
  ],
);

/**
 * The head of the audit hash chain: a single row locked (`FOR UPDATE`) by every audit insert so
 * the chain stays linear under concurrency.
 */
export const auditChainHead = pgTable(
  "audit_chain_head",
  {
    id: smallint().primaryKey().default(1),
    lastSeq: bigint({ mode: "number" }).notNull().default(0),
    lastHash: text().notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    check("audit_chain_head_singleton_ck", sql`${t.id} = 1`),
    check("audit_chain_head_last_seq_ck", sql`${t.lastSeq} >= 0`),
    check("audit_chain_head_last_hash_ck", sql`${t.lastHash} ~ '^[0-9a-f]{64}$'`),
  ],
);

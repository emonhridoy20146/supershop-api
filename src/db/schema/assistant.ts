/**
 * Staff AI assistant (task 7.E21, AIA-01…02, D-226).
 *
 * - `sop_documents`: the shop's standard operating procedures the assistant answers from, for
 *   every branch or one, and every staff role or some. Searched with PostgreSQL full text.
 * - `assistant_conversations`: one staff member's thread of questions.
 * - `assistant_messages`: each question and answer (append-only, trigger). An answer keeps its
 *   sources, the report queries that ran (AIA-02) and the exchange with the model (`transcript`),
 *   which is sent back unchanged when the conversation continues.
 */
import {
  ASSISTANT_ANSWER_STATUSES,
  SOP_STATUSES,
  type AssistantQueryDto,
  type AssistantSourceDto,
} from "@supershop/shared";
import type { BetaMessageParam } from "@anthropic-ai/sdk/resources/beta/messages/messages";
import { sql } from "drizzle-orm";
import {
  check,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  text,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { createdAt, id, restrict, timestamptz, updatedAt } from "./columns";
import { branches } from "./org";
import { users } from "./users";

export const sopStatus = pgEnum("sop_status", SOP_STATUSES);
export const assistantMessageRole = pgEnum("assistant_message_role", ["user", "assistant"]);
export const assistantAnswerStatus = pgEnum("assistant_answer_status", ASSISTANT_ANSWER_STATUSES);

export const sopDocuments = pgTable(
  "sop_documents",
  {
    id: id(),
    /** Null = every branch. */
    branchId: uuid().references(() => branches.id, restrict),
    title: text().notNull(),
    category: text(),
    body: text().notNull(),
    /** Staff roles it is for; empty = every staff role. */
    roleIds: uuid().array().notNull().default([]),
    status: sopStatus().notNull().default("draft"),
    version: integer().notNull().default(1),
    publishedAt: timestamptz(),
    createdBy: uuid()
      .notNull()
      .references(() => users.id, restrict),
    updatedBy: uuid()
      .notNull()
      .references(() => users.id, restrict),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    index("sop_documents_search_idx").using(
      "gin",
      sql`to_tsvector('simple', ${table.title} || ' ' || coalesce(${table.category}, '') || ' ' || ${table.body})`,
    ),
    index("sop_documents_status_idx").on(table.status, table.title),
    check("sop_documents_version_check", sql`${table.version} >= 1`),
    check(
      "sop_documents_published_check",
      sql`${table.status} = 'draft' or ${table.publishedAt} is not null`,
    ),
  ],
);

export const assistantConversations = pgTable(
  "assistant_conversations",
  {
    id: id(),
    userId: uuid()
      .notNull()
      .references(() => users.id, restrict),
    /** The branch the asker was acting in when the conversation began. */
    branchId: uuid().references(() => branches.id, restrict),
    title: text().notNull(),
    questions: integer().notNull().default(0),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    index("assistant_conversations_user_idx").on(table.userId, table.updatedAt),
    check("assistant_conversations_questions_check", sql`${table.questions} >= 0`),
  ],
);

export const assistantMessages = pgTable(
  "assistant_messages",
  {
    id: id(),
    conversationId: uuid()
      .notNull()
      .references(() => assistantConversations.id, restrict),
    /** Denormalised from the conversation: the daily question count reads it. */
    userId: uuid()
      .notNull()
      .references(() => users.id, restrict),
    branchId: uuid().references(() => branches.id, restrict),
    seq: integer().notNull(),
    role: assistantMessageRole().notNull(),
    text: text().notNull(),
    status: assistantAnswerStatus(),
    sources: jsonb().$type<AssistantSourceDto[]>().notNull().default([]),
    queries: jsonb().$type<AssistantQueryDto[]>().notNull().default([]),
    /** Answers: the turn's messages with the model, replayed as they are (thinking included). */
    transcript: jsonb().$type<BetaMessageParam[]>(),
    model: text(),
    inputTokens: integer(),
    outputTokens: integer(),
    cacheReadTokens: integer(),
    durationMs: integer(),
    createdAt: createdAt(),
  },
  (table) => [
    uniqueIndex("assistant_messages_seq_key").on(table.conversationId, table.seq),
    index("assistant_messages_user_day_idx").on(table.userId, table.role, table.createdAt),
    check(
      "assistant_messages_status_check",
      sql`(${table.role} = 'assistant') = (${table.status} is not null and ${table.transcript} is not null)`,
    ),
  ],
);

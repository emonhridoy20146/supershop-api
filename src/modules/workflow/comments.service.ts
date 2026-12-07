/**
 * WFL-06 (task 7.4, D-165): comments with mentions and attachments on every document, and each
 * document's activity feed (audit trail, comments and approval steps, newest first).
 */
import {
  CONFLICT_REASONS,
  DOC_REF_TYPE_LABELS,
  type CommentDto,
  type DocRefType,
  type DocumentActivityDto,
  type commentListQuerySchema,
  type createCommentBodySchema,
} from "@supershop/shared";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import type { z } from "zod";
import { db, type DbOrTx } from "../../db/client";
import { approvalRequests, approvalSteps, auditLog, comments, files } from "../../db/schema";
import { AppError, conflictError, notFound } from "../../lib/errors";
import { pageWindow } from "../../lib/pagination";
import type { AuthedContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import { attachToOwner, fileUrl, requireFreeFileFor } from "../files/files.service";
import { notify } from "../notifications/notify";
import { userRefs } from "../purchasing/common";
import { DOCUMENT_LOCATORS, canPersonRead, readableDocument } from "./documents";
import { accessOf } from "./workflow.repository";

type CommentRow = typeof comments.$inferSelect;

function invalid(path: string, message: string): AppError {
  return new AppError("VALIDATION_FAILED", "Check the highlighted fields", [{ path, message }]);
}

async function commentDtos(database: DbOrTx, rows: readonly CommentRow[]): Promise<CommentDto[]> {
  const fileIds = [...new Set(rows.flatMap((row) => row.fileIds))];
  const [people, attached] = await Promise.all([
    userRefs(database, [
      ...rows.map((row) => row.authorId),
      ...rows.flatMap((row) => row.mentions),
    ]),
    fileIds.length === 0 ? [] : database.select().from(files).where(inArray(files.id, fileIds)),
  ]);
  const byId = new Map(attached.map((file) => [file.id, file]));
  return rows.map((row) => {
    const author = people(row.authorId);
    if (!author) throw notFound("User");
    const removed = row.removedAt !== null;
    return {
      id: row.id,
      refType: row.refType,
      refId: row.refId,
      body: removed ? null : row.body,
      author,
      mentions: removed
        ? []
        : row.mentions.flatMap((id) => {
            const ref = people(id);
            return ref ? [ref] : [];
          }),
      files: removed
        ? []
        : row.fileIds.flatMap((id) => {
            const file = byId.get(id);
            return file ? [{ id: file.id, name: file.originalName, url: fileUrl(file) }] : [];
          }),
      createdAt: row.createdAt.toISOString(),
      removedAt: row.removedAt?.toISOString() ?? null,
    };
  });
}

export async function list(
  context: AuthedContext,
  query: z.output<typeof commentListQuerySchema>,
): Promise<{ rows: CommentDto[]; total: number }> {
  await readableDocument(db, context, query.refType, query.refId);
  const where = and(eq(comments.refType, query.refType), eq(comments.refId, query.refId));
  const by = query.sort.direction === "asc" ? asc : desc;
  const window = pageWindow(query);
  const [rows, total] = await Promise.all([
    db
      .select()
      .from(comments)
      .where(where)
      .orderBy(by(comments.createdAt), asc(comments.id))
      .limit(window.limit)
      .offset(window.offset),
    db.$count(comments, where),
  ]);
  return { rows: await commentDtos(db, rows), total };
}

async function getComment(id: string): Promise<CommentDto> {
  const [row] = await db.select().from(comments).where(eq(comments.id, id));
  if (!row) throw notFound("Comment");
  const [dto] = await commentDtos(db, [row]);
  if (!dto) throw notFound("Comment");
  return dto;
}

export async function add(
  context: AuthedContext,
  body: z.output<typeof createCommentBodySchema>,
): Promise<{ comment: CommentDto; created: boolean }> {
  const [existing] = await db.select().from(comments).where(eq(comments.id, body.id));
  if (existing) {
    if (
      existing.authorId !== context.actor.id ||
      existing.refId !== body.refId ||
      existing.refType !== body.refType
    ) {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "A different comment has this id");
    }
    return { comment: await getComment(existing.id), created: false };
  }
  const located = await readableDocument(db, context, body.refType, body.refId);
  const mentions = [...new Set(body.mentionUserIds)].filter((id) => id !== context.actor.id);
  const people = await accessOf(db, mentions);
  for (const [index, userId] of mentions.entries()) {
    const person = people.get(userId);
    if (!person || !canPersonRead(person, body.refType, located)) {
      throw invalid(
        `mentionUserIds.${String(index)}`,
        "This person cannot see the document, so they cannot be mentioned",
      );
    }
  }
  const owner = { type: "comment", id: body.id };
  for (const [index, fileId] of body.fileIds.entries()) {
    await requireFreeFileFor(fileId, "document_attachment", `fileIds.${String(index)}`, owner);
  }
  const branchId = located.branchIds[0] ?? null;
  await db.transaction(async (tx) => {
    await tx.insert(comments).values({
      id: body.id,
      refType: body.refType,
      refId: body.refId,
      branchId,
      authorId: context.actor.id,
      body: body.body,
      mentions,
      fileIds: body.fileIds,
    });
    for (const fileId of body.fileIds) await attachToOwner(tx, fileId, "comment", body.id);
    await audit.record(tx, context, {
      action: "comment.added",
      entityType: "comment",
      entityId: body.id,
      branchId,
      after: {
        refType: body.refType,
        refId: body.refId,
        mentions,
        files: body.fileIds.length,
      },
    });
    for (const userId of mentions) {
      await notify(tx, {
        audience: { userId },
        branchId,
        type: "workflow.mention",
        title: `${context.actor.name} mentioned you on a ${DOC_REF_TYPE_LABELS[body.refType].toLowerCase()}`,
        body: body.body.slice(0, 200),
        link: `/activity/${body.refType}/${body.refId}`,
        data: { refType: body.refType, refId: body.refId, commentId: body.id },
      });
    }
  });
  return { comment: await getComment(body.id), created: true };
}

/** Only the author removes a comment; the row stays as "removed" (the audit keeps the text). */
export async function remove(context: AuthedContext, id: string): Promise<CommentDto> {
  const [row] = await db.select().from(comments).where(eq(comments.id, id));
  if (!row) throw notFound("Comment");
  await readableDocument(db, context, row.refType, row.refId);
  if (row.authorId !== context.actor.id) {
    throw new AppError("FORBIDDEN", "Only the author removes a comment");
  }
  if (!row.removedAt) {
    await db.transaction(async (tx) => {
      await tx
        .update(comments)
        .set({ removedAt: new Date(), removedBy: context.actor.id })
        .where(eq(comments.id, id));
      await audit.record(tx, context, {
        action: "comment.removed",
        entityType: "comment",
        entityId: id,
        branchId: row.branchId,
        before: { body: row.body, refType: row.refType, refId: row.refId },
      });
    });
  }
  return getComment(id);
}

/** WFL-06: the document's audit trail, comments and approval steps together, newest first. */
export async function activity(
  context: AuthedContext,
  refType: DocRefType,
  refId: string,
  limit = 200,
): Promise<DocumentActivityDto[]> {
  await readableDocument(db, context, refType, refId);
  const entity = DOCUMENT_LOCATORS[refType].auditEntity;
  const [trail, notes, steps] = await Promise.all([
    db
      .select({
        at: auditLog.at,
        actorId: auditLog.actorId,
        action: auditLog.action,
        reason: auditLog.reason,
      })
      .from(auditLog)
      .where(and(eq(auditLog.entityType, entity), eq(auditLog.entityId, refId)))
      .orderBy(desc(auditLog.at))
      .limit(limit),
    db
      .select()
      .from(comments)
      .where(and(eq(comments.refType, refType), eq(comments.refId, refId)))
      .orderBy(desc(comments.createdAt))
      .limit(limit),
    db
      .select({
        at: approvalSteps.decidedAt,
        approverId: approvalSteps.approverId,
        action: approvalSteps.action,
        level: approvalSteps.level,
        comment: approvalSteps.comment,
      })
      .from(approvalSteps)
      .innerJoin(approvalRequests, eq(approvalRequests.id, approvalSteps.requestId))
      .where(
        and(
          sql`${approvalRequests.docType}::text = ${refType === "adjustment" ? "stock_adjustment" : refType}`,
          eq(approvalRequests.refId, refId),
        ),
      )
      .orderBy(desc(approvalSteps.decidedAt))
      .limit(limit),
  ]);
  const people = await userRefs(db, [
    ...trail.map((row) => row.actorId),
    ...notes.map((row) => row.authorId),
    ...steps.map((row) => row.approverId),
  ]);
  const entries: DocumentActivityDto[] = [
    ...trail.map((row) => ({
      kind: "audit" as const,
      at: row.at.toISOString(),
      by: people(row.actorId),
      action: row.action,
      text: row.reason,
      commentId: null,
    })),
    ...notes.map((row) => ({
      kind: "comment" as const,
      at: row.createdAt.toISOString(),
      by: people(row.authorId),
      action: row.removedAt ? "removed" : null,
      text: row.removedAt ? null : row.body,
      commentId: row.id,
    })),
    ...steps.map((row) => ({
      kind: "approval" as const,
      at: row.at.toISOString(),
      by: people(row.approverId),
      action: row.action,
      text: `Level ${String(row.level)}${row.comment ? `: ${row.comment}` : ""}`,
      commentId: null,
    })),
  ];
  return entries.sort((a, b) => b.at.localeCompare(a.at)).slice(0, limit);
}

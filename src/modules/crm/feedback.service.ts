/**
 * MKT-10 (task 7.6, D-168): customer feedback. A `{feedback}` link in a campaign or automation
 * message (e.g. "after purchase") opens a public form that takes one answer — NPS 0–10, a 1–5
 * rating and/or a comment; staff can type in feedback given at the counter or from the receipt.
 * Answers are kept as given (append-only) and summarised as NPS per branch.
 */
import {
  CONFLICT_REASONS,
  businessDateEnd,
  businessDateStart,
  netPromoterScore,
  type FeedbackDto,
  type FeedbackFormDto,
  type FeedbackSummaryDto,
  type feedbackAnswerBodySchema,
  type feedbackListQuerySchema,
  type feedbackSummaryQuerySchema,
  type recordFeedbackBodySchema,
} from "@supershop/shared";
import {
  and,
  asc,
  desc,
  eq,
  gte,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  or,
  type SQL,
} from "drizzle-orm";
import type { z } from "zod";
import { db } from "../../db/client";
import { feedback, feedbackRequests } from "../../db/schema";
import { conflictError, notFound } from "../../lib/errors";
import { newId } from "../../lib/ids";
import { pageWindow } from "../../lib/pagination";
import { systemContext, type AuthedContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import { assertBranchInScope } from "../inventory/scope";
import { shopName } from "../sms/sms.service";
import * as repository from "./feedback.repository";
import { hashFeedbackToken } from "./links";

/** Rows of branches the caller works in, plus business-wide ones. */
function scopeOf(
  context: AuthedContext,
  column: typeof feedback.branchId | typeof feedbackRequests.branchId,
): SQL | undefined {
  const scope = context.actor.branchIds;
  if (scope === "all") return undefined;
  return scope.size === 0 ? isNull(column) : or(isNull(column), inArray(column, [...scope]));
}

function dateRange(
  column: typeof feedback.createdAt | typeof feedbackRequests.createdAt,
  from: string | undefined,
  to: string | undefined,
): SQL[] {
  return [
    ...(from ? [gte(column, businessDateStart(from))] : []),
    ...(to ? [lt(column, businessDateEnd(to))] : []),
  ];
}

// Public form ------------------------------------------------------------------------------------

async function requestOf(token: string) {
  if (!/^[A-Za-z0-9_-]{32}$/.test(token)) throw notFound("Feedback link");
  const request = await repository.requestByHash(db, hashFeedbackToken(token));
  if (!request) throw notFound("Feedback link");
  return request;
}

export async function form(token: string, now = new Date()): Promise<FeedbackFormDto> {
  const request = await requestOf(token);
  const names = await repository.branchAndCustomer(db, request.branchId, request.customerId);
  return {
    shop: await shopName(),
    branch: names.branch ?? "",
    reference: request.reference,
    // First name only: the link may be forwarded.
    customerName: names.customer?.split(/\s+/)[0] ?? null,
    answered: request.answeredAt !== null,
    expired: request.expiresAt <= now,
  };
}

export async function answer(
  token: string,
  body: z.output<typeof feedbackAnswerBodySchema>,
  now = new Date(),
): Promise<FeedbackFormDto> {
  const found = await requestOf(token);
  await db.transaction(async (tx) => {
    const request = await repository.lockRequest(tx, found.id);
    if (!request) throw notFound("Feedback link");
    if (request.answeredAt !== null) {
      throw conflictError(CONFLICT_REASONS.INVALID_STATE, "Thank you — this was answered already");
    }
    if (request.expiresAt <= now) {
      throw conflictError(CONFLICT_REASONS.INVALID_STATE, "This feedback link has expired");
    }
    await repository.insertFeedback(tx, {
      id: newId(),
      branchId: request.branchId,
      customerId: request.customerId,
      saleId: request.saleId,
      saleNumber: request.reference,
      requestId: request.id,
      source: "sms_link",
      nps: body.nps,
      rating: body.rating,
      comment: body.comment,
      createdAt: now,
    });
    await repository.markAnswered(tx, request.id, now);
    await audit.record(tx, systemContext(`feedback:${request.id}`), {
      action: "feedback.recorded",
      entityType: "feedback",
      entityId: request.id,
      branchId: request.branchId,
      after: { source: "sms_link", nps: body.nps, rating: body.rating },
    });
  });
  return form(token, now);
}

// Staff -------------------------------------------------------------------------------------------

export async function record(
  context: AuthedContext,
  body: z.output<typeof recordFeedbackBodySchema>,
): Promise<{ feedback: FeedbackDto; created: boolean }> {
  assertBranchInScope(context, body.branchId);
  const existing = await repository.findFeedback(db, body.id);
  if (existing) return { feedback: await get(context, body.id), created: false };
  await db.transaction(async (tx) => {
    await repository.insertFeedback(tx, {
      id: body.id,
      branchId: body.branchId,
      customerId: body.customerId,
      saleId: body.saleId,
      source: body.source,
      nps: body.nps,
      rating: body.rating,
      comment: body.comment,
      recordedBy: context.actor.id,
    });
    await audit.record(tx, context, {
      action: "feedback.recorded",
      entityType: "feedback",
      entityId: body.id,
      branchId: body.branchId,
      after: {
        source: body.source,
        nps: body.nps,
        rating: body.rating,
        customerId: body.customerId,
      },
    });
  });
  return { feedback: await get(context, body.id), created: true };
}

type ListedRow = Awaited<ReturnType<typeof repository.listFeedback>>["rows"][number];

function dto(row: ListedRow): FeedbackDto {
  const item = row.feedback;
  return {
    id: item.id,
    branch: item.branchId
      ? { id: item.branchId, code: row.branchCode ?? "", name: row.branchName ?? "" }
      : null,
    customer: item.customerId ? { id: item.customerId, name: row.customerName ?? "" } : null,
    sale: item.saleId ? { id: item.saleId, number: item.saleNumber ?? "" } : null,
    source: item.source,
    nps: item.nps,
    rating: item.rating,
    comment: item.comment,
    recordedBy: item.recordedBy ? { id: item.recordedBy, name: row.recordedByName ?? "" } : null,
    createdAt: item.createdAt.toISOString(),
  };
}

export async function get(context: AuthedContext, id: string): Promise<FeedbackDto> {
  const { rows } = await repository.listFeedback(
    db,
    and(eq(feedback.id, id), scopeOf(context, feedback.branchId)),
    [],
    { limit: 1, offset: 0 },
  );
  const [row] = rows;
  if (!row) throw notFound("Feedback");
  return dto(row);
}

export async function list(
  context: AuthedContext,
  query: z.output<typeof feedbackListQuerySchema>,
): Promise<{ rows: FeedbackDto[]; total: number }> {
  if (query.branchId) assertBranchInScope(context, query.branchId);
  const band =
    query.band === "promoter"
      ? gte(feedback.nps, 9)
      : query.band === "passive"
        ? and(gte(feedback.nps, 7), lte(feedback.nps, 8))
        : query.band === "detractor"
          ? lte(feedback.nps, 6)
          : undefined;
  const where = and(
    scopeOf(context, feedback.branchId),
    query.branchId ? eq(feedback.branchId, query.branchId) : undefined,
    query.customerId ? eq(feedback.customerId, query.customerId) : undefined,
    query.source ? eq(feedback.source, query.source) : undefined,
    band,
    query.maxRating ? lte(feedback.rating, query.maxRating) : undefined,
    query.withComment === "true" ? isNotNull(feedback.comment) : undefined,
    query.withComment === "false" ? isNull(feedback.comment) : undefined,
    ...dateRange(feedback.createdAt, query.from, query.to),
  );
  const by = query.sort.direction === "asc" ? asc : desc;
  const column =
    query.sort.field === "nps"
      ? feedback.nps
      : query.sort.field === "rating"
        ? feedback.rating
        : feedback.createdAt;
  const { rows, total } = await repository.listFeedback(db, where, [by(column)], pageWindow(query));
  return { rows: rows.map(dto), total };
}

export async function summary(
  context: AuthedContext,
  query: z.output<typeof feedbackSummaryQuerySchema>,
): Promise<FeedbackSummaryDto> {
  if (query.branchId) assertBranchInScope(context, query.branchId);
  const where = and(
    scopeOf(context, feedback.branchId),
    query.branchId ? eq(feedback.branchId, query.branchId) : undefined,
    ...dateRange(feedback.createdAt, query.from, query.to),
  );
  const requestWhere = and(
    scopeOf(context, feedbackRequests.branchId),
    query.branchId ? eq(feedbackRequests.branchId, query.branchId) : undefined,
    ...dateRange(feedbackRequests.createdAt, query.from, query.to),
  );
  const { rows, requests } = await repository.summary(db, where, requestWhere);
  const total = (pick: (row: (typeof rows)[number]) => number) =>
    rows.reduce((sum, row) => sum + pick(row), 0);
  const promoters = total((row) => row.promoters);
  const detractors = total((row) => row.detractors);
  const npsResponses = total((row) => row.npsResponses);
  return {
    responses: total((row) => row.responses),
    npsResponses,
    promoters,
    passives: total((row) => row.passives),
    detractors,
    nps: netPromoterScore(promoters, detractors, npsResponses),
    ratings: [
      total((row) => row.r1),
      total((row) => row.r2),
      total((row) => row.r3),
      total((row) => row.r4),
      total((row) => row.r5),
    ],
    requestsSent: requests.sent,
    requestsAnswered: requests.answered,
    byBranch: rows.flatMap((row) =>
      row.branchId
        ? [
            {
              branch: { id: row.branchId, code: row.branchCode ?? "", name: row.branchName ?? "" },
              npsResponses: row.npsResponses,
              nps: netPromoterScore(row.promoters, row.detractors, row.npsResponses),
            },
          ]
        : [],
    ),
  };
}

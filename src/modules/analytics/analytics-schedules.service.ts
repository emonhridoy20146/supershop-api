/**
 * BIZ-02 scheduled email (D-174): a saved question sent as a spreadsheet to a list of addresses
 * on a day, week or month rhythm. A schedule always runs with its owner's access as it is on the
 * day it runs: a deactivated owner, or one who lost the permission, stops it.
 */
import {
  ANALYTICS_PERIOD_LABELS,
  CONFLICT_REASONS,
  addBusinessDays,
  analyticsPeriodRange,
  businessDateOf,
  nextAnalyticsRunOn,
  type AnalyticsScheduleDto,
  type AnalyticsScheduleRunDto,
  type AnalyticsSendResultDto,
  type analyticsScheduleBodySchema,
  type analyticsScheduleListQuerySchema,
  type updateAnalyticsScheduleBodySchema,
} from "@supershop/shared";
import { asc, desc } from "drizzle-orm";
import type { z } from "zod";
import { env } from "../../config/env";
import { db } from "../../db/client";
import { AppError, conflictError, forbidden, notFound } from "../../lib/errors";
import { newId } from "../../lib/ids";
import { logger } from "../../lib/logger";
import { likePattern, pageWindow } from "../../lib/pagination";
import type { Actor, AuthedContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import { CONTENT_TYPES } from "../imports/tabular";
import { sendMessage } from "../messaging/messaging.service";
import { loadAccess } from "../users/access.service";
import * as repo from "./analytics.repository";
import { ask, assertCanAsk, resultXlsx } from "./analytics.service";

type CreateBody = z.output<typeof analyticsScheduleBodySchema>;
type UpdateBody = z.output<typeof updateAnalyticsScheduleBodySchema>;
type ListQuery = z.output<typeof analyticsScheduleListQuerySchema>;

const ERROR_MAX = 500;
/**
 * Runs of anything but ASCII letters, digits and hyphens, replaced in attachment names:
 * "Weekly sales (Dhaka)" becomes "Weekly-sales-Dhaka-"; "weekly-sales" is left alone.
 */
const FILE_NAME_UNSAFE = /[^A-Za-z0-9-]+/g;

function runDto(run: repo.ScheduleRunRow): AnalyticsScheduleRunDto {
  return {
    id: run.id,
    runOn: run.runOn,
    status: run.status,
    from: run.fromDate,
    to: run.toDate,
    rows: run.rows,
    error: run.error,
    messageIds: run.messageIds,
    at: run.createdAt.toISOString(),
  };
}

function toDto(row: repo.ScheduleWithOwner): AnalyticsScheduleDto {
  const { schedule } = row;
  return {
    id: schedule.id,
    name: schedule.name,
    query: schedule.query,
    period: schedule.period,
    frequency: schedule.frequency,
    weekday: schedule.weekday,
    monthDay: schedule.monthDay,
    recipients: schedule.recipients,
    isActive: schedule.isActive,
    owner: { id: schedule.ownerId, name: row.ownerName },
    nextRunOn: schedule.nextRunOn,
    lastRun: row.lastRun
      ? {
          runOn: row.lastRun.runOn,
          status: row.lastRun.status,
          rows: row.lastRun.rows,
          error: row.lastRun.error,
          at: row.lastRun.createdAt.toISOString(),
        }
      : null,
    createdAt: schedule.createdAt.toISOString(),
    updatedAt: schedule.updatedAt.toISOString(),
  };
}

/**
 * Schedules are private to their owner; the business owner sees and manages every one. Anyone
 * else gets 404, never a hint that the schedule exists.
 */
async function loadOwn(context: AuthedContext, id: string): Promise<repo.ScheduleWithOwner> {
  const row = await repo.findSchedule(db, id);
  if (!row || (row.schedule.ownerId !== context.actor.id && !context.actor.isOwner)) {
    throw notFound("Scheduled email");
  }
  return row;
}

/** The first send day on or after today. */
function firstRunOn(timing: Parameters<typeof nextAnalyticsRunOn>[0]): string {
  const today = businessDateOf(new Date());
  return nextAnalyticsRunOn(timing, addBusinessDays(today, -1));
}

export async function list(
  context: AuthedContext,
  query: ListQuery,
): Promise<{ rows: AnalyticsScheduleDto[]; total: number }> {
  const mineOnly = !context.actor.isOwner || query.mine === true;
  const { limit, offset } = pageWindow(query);
  const column = repo.SCHEDULE_SORT[query.sort.field];
  const { rows, total } = await repo.listSchedules(db, {
    ownerId: mineOnly ? context.actor.id : null,
    active: query.active,
    q: query.q ? likePattern(query.q) : undefined,
    order: query.sort.direction === "asc" ? asc(column) : desc(column),
    limit,
    offset,
  });
  return { rows: rows.map(toDto), total };
}

export async function get(context: AuthedContext, id: string): Promise<AnalyticsScheduleDto> {
  return toDto(await loadOwn(context, id));
}

export async function runs(context: AuthedContext, id: string): Promise<AnalyticsScheduleRunDto[]> {
  await loadOwn(context, id);
  return (await repo.runsOf(db, id)).map(runDto);
}

export async function create(
  context: AuthedContext,
  body: CreateBody,
): Promise<AnalyticsScheduleDto> {
  assertCanAsk(context.actor, body.query);
  if (await repo.findSchedule(db, body.id)) {
    throw conflictError(CONFLICT_REASONS.DUPLICATE, "This scheduled email already exists", {
      field: "id",
    });
  }
  const timing = timingOf(body);
  await db.transaction(async (tx) => {
    await repo.insertSchedule(tx, {
      id: body.id,
      name: body.name,
      ownerId: context.actor.id,
      query: body.query,
      period: body.period,
      frequency: body.frequency,
      ...timing,
      recipients: body.recipients,
      isActive: body.isActive,
      nextRunOn: firstRunOn({ frequency: body.frequency, ...timing }),
    });
    await audit.record(tx, context, {
      action: "analytics_schedule.created",
      entityType: "analytics_schedule",
      entityId: body.id,
      branchId: null,
      after: { name: body.name, query: body.query, recipients: body.recipients },
    });
  });
  return get(context, body.id);
}

/** Only the day field that matters for the rhythm is kept. */
function timingOf(body: {
  readonly frequency: CreateBody["frequency"];
  readonly weekday: number | null;
  readonly monthDay: number | null;
}): { weekday: number | null; monthDay: number | null } {
  return {
    weekday: body.frequency === "weekly" ? body.weekday : null,
    monthDay: body.frequency === "monthly" ? body.monthDay : null,
  };
}

function invalid(path: string, message: string): AppError {
  return new AppError("VALIDATION_FAILED", "Check the highlighted fields", [{ path, message }]);
}

export async function update(
  context: AuthedContext,
  id: string,
  body: UpdateBody,
): Promise<AnalyticsScheduleDto> {
  const { schedule } = await loadOwn(context, id);
  const query = body.query ?? schedule.query;
  if (body.query) assertCanAsk(context.actor, query);
  const frequency = body.frequency ?? schedule.frequency;
  const weekday = body.weekday === undefined ? schedule.weekday : body.weekday;
  const monthDay = body.monthDay === undefined ? schedule.monthDay : body.monthDay;
  if (frequency === "weekly" && weekday === null)
    throw invalid("weekday", "Choose the day of the week");
  if (frequency === "monthly" && monthDay === null) {
    throw invalid("monthDay", "Choose the day of the month");
  }
  const timing = timingOf({ frequency, weekday, monthDay });
  const isActive = body.isActive ?? schedule.isActive;
  const retimed =
    frequency !== schedule.frequency ||
    timing.weekday !== schedule.weekday ||
    timing.monthDay !== schedule.monthDay ||
    (isActive && !schedule.isActive);
  const after = {
    name: body.name ?? schedule.name,
    query,
    period: body.period ?? schedule.period,
    frequency,
    ...timing,
    recipients: body.recipients ?? schedule.recipients,
    isActive,
    nextRunOn: retimed ? firstRunOn({ frequency, ...timing }) : schedule.nextRunOn,
  };
  await db.transaction(async (tx) => {
    await repo.updateSchedule(tx, id, after);
    await audit.record(tx, context, {
      action: "analytics_schedule.updated",
      entityType: "analytics_schedule",
      entityId: id,
      branchId: null,
      before: {
        name: schedule.name,
        query: schedule.query,
        period: schedule.period,
        frequency: schedule.frequency,
        weekday: schedule.weekday,
        monthDay: schedule.monthDay,
        recipients: schedule.recipients,
        isActive: schedule.isActive,
      },
      after,
    });
  });
  return get(context, id);
}

export async function remove(context: AuthedContext, id: string): Promise<void> {
  const { schedule } = await loadOwn(context, id);
  await db.transaction(async (tx) => {
    await repo.deleteSchedule(tx, id);
    await audit.record(tx, context, {
      action: "analytics_schedule.deleted",
      entityType: "analytics_schedule",
      entityId: id,
      branchId: null,
      before: { name: schedule.name, query: schedule.query, recipients: schedule.recipients },
    });
  });
}

// Sending ----------------------------------------------------------------------------------------

interface Delivery {
  readonly from: string;
  readonly to: string;
  readonly rows: number;
  readonly sent: number;
  readonly failed: number;
  readonly messageIds: readonly string[];
}

/** Runs the saved question for the period ending before `runOn` and mails it to each address. */
async function deliver(schedule: repo.ScheduleRow, actor: Actor, runOn: string): Promise<Delivery> {
  const range = analyticsPeriodRange(schedule.period, runOn);
  const result = await ask(actor, { ...schedule.query, ...range });
  const periodLabel = range.from === range.to ? range.from : `${range.from} to ${range.to}`;
  const content = await resultXlsx(result, schedule.name);
  const attachment = {
    filename: `${schedule.name.replace(FILE_NAME_UNSAFE, "-")}-${range.to}.xlsx`,
    contentType: CONTENT_TYPES.xlsx,
    content,
  };
  const outcomes = await Promise.all(
    schedule.recipients.map((email) =>
      sendMessage({
        template: "analytics_report",
        channels: ["email"],
        email,
        values: {
          name: actor.name,
          report: schedule.name,
          period: `${ANALYTICS_PERIOD_LABELS[schedule.period]} (${periodLabel})`,
          rows: String(result.rows.length),
          link: `${env.PUBLIC_WEB_URL}/analytics?schedule=${schedule.id}`,
        },
        related: { type: "analytics_schedule", id: schedule.id },
        attachments: [attachment],
      }),
    ),
  );
  const sent = outcomes.filter((outcome) => outcome.channel === "email").length;
  return {
    ...range,
    rows: result.rows.length,
    sent,
    failed: outcomes.length - sent,
    messageIds: outcomes.flatMap((outcome) => outcome.attempts.map((attempt) => attempt.id)),
  };
}

/** The owner as they are today, or why the schedule cannot run for them. */
async function ownerActor(schedule: repo.ScheduleRow): Promise<Actor | string> {
  const user = await repo.userForRun(db, schedule.ownerId);
  if (!user || !user.isActive) return "The schedule's owner is deactivated";
  const access = await loadAccess(user);
  if (!access.permissions.has("analytics.manage")) {
    return "The schedule's owner may no longer schedule analytics emails";
  }
  return {
    id: user.id,
    type: user.type,
    name: user.name,
    roleKeys: access.roles.map((role) => role.key),
    permissions: access.permissions,
    isOwner: access.isOwner,
    branchIds: access.branchIds,
    sessionId: `analytics-schedule:${schedule.id}`,
  };
}

/** Send it now, to check it (no run is recorded; the next scheduled day is unchanged). */
export async function sendNow(context: AuthedContext, id: string): Promise<AnalyticsSendResultDto> {
  const { schedule } = await loadOwn(context, id);
  const actor = await ownerActor(schedule);
  if (typeof actor === "string") throw forbidden(actor);
  const delivery = await deliver(schedule, actor, businessDateOf(new Date()));
  await db.transaction(async (tx) => {
    await audit.record(tx, context, {
      action: "analytics_schedule.sent",
      entityType: "analytics_schedule",
      entityId: id,
      branchId: null,
      after: delivery,
    });
  });
  return {
    from: delivery.from,
    to: delivery.to,
    rows: delivery.rows,
    sent: delivery.sent,
    failed: delivery.failed,
  };
}

function reasonOf(error: unknown): string {
  return error instanceof AppError ? error.message : "The report could not be prepared";
}

function runError(delivery: Delivery, recipients: number): string | null {
  if (delivery.sent === 0) {
    return "No e-mail could be sent: check the e-mail settings and the addresses";
  }
  if (delivery.failed === 0) return null;
  return `${String(delivery.failed)} of ${String(recipients)} addresses failed`;
}

type RunOutcome = "sent" | "failed" | "skipped";

/** One schedule's run for `today`; null when another worker already claimed it. */
async function runOne(schedule: repo.ScheduleRow, today: string): Promise<RunOutcome | null> {
  const runId = newId();
  const range = analyticsPeriodRange(schedule.period, today);
  const claimed = await repo.claimRun(db, {
    id: runId,
    scheduleId: schedule.id,
    runOn: today,
    status: "skipped",
    fromDate: range.from,
    toDate: range.to,
    error: "Sending",
  });
  if (!claimed) return null;
  await repo.updateSchedule(db, schedule.id, { nextRunOn: nextAnalyticsRunOn(schedule, today) });
  const actor = await ownerActor(schedule);
  if (typeof actor === "string") {
    await repo.finishRun(db, runId, { status: "skipped", rows: 0, error: actor, messageIds: [] });
    return "skipped";
  }
  try {
    const delivery = await deliver(schedule, actor, today);
    const status = delivery.sent > 0 ? "sent" : "failed";
    await repo.finishRun(db, runId, {
      status,
      rows: delivery.rows,
      error: runError(delivery, schedule.recipients.length),
      messageIds: [...delivery.messageIds],
    });
    return status;
  } catch (error) {
    logger.warn({ scheduleId: schedule.id, err: error }, "analytics email failed");
    await repo.finishRun(db, runId, {
      status: "failed",
      rows: 0,
      error: reasonOf(error).slice(0, ERROR_MAX),
      messageIds: [],
    });
    return "failed";
  }
}

/**
 * The `analytics-emails` job: every schedule due today (or missed), once per day each. One at a
 * time, so a long list never floods the mail server.
 */
export async function runDue(): Promise<Record<RunOutcome, number>> {
  const today = businessDateOf(new Date());
  const due = await repo.dueSchedules(db, today);
  return due.reduce<Promise<Record<RunOutcome, number>>>(
    async (previous, schedule) => {
      const counts = await previous;
      const outcome = await runOne(schedule, today);
      return outcome ? { ...counts, [outcome]: counts[outcome] + 1 } : counts;
    },
    Promise.resolve({ sent: 0, failed: 0, skipped: 0 }),
  );
}

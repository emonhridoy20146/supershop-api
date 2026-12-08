/**
 * MKT-04 (task 7.6, D-168): automations — welcome (first purchase), birthday, win-back (lapsed),
 * abandoned cart, points-expiry reminder, post-purchase (feedback via `{feedback}`), tier change.
 * Job `automation-run` (hourly) queues the customers each active automation is due to message,
 * once per customer and event; `campaign-dispatch` sends them with the campaigns' throttle and
 * consent checks. Switching one on needs `campaign.send`.
 */
import {
  CONFLICT_REASONS,
  businessDateOf,
  type AutomationDto,
  type CampaignMessageDto,
  type automationBodySchema,
  type automationListQuerySchema,
  type automationMessageQuerySchema,
  type createAutomationBodySchema,
} from "@supershop/shared";
import { and, asc, desc, eq, gte, lt, type SQL } from "drizzle-orm";
import type { z } from "zod";
import { businessDateEnd, businessDateStart } from "@supershop/shared";
import { db, type DbOrTx } from "../../db/client";
import { automations, campaignMessages } from "../../db/schema";
import { conflictError, forbidden, notFound } from "../../lib/errors";
import { pageWindow } from "../../lib/pagination";
import type { AuthedContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import * as repository from "./campaigns.repository";
import type { AutomationRow } from "./campaigns.repository";
import { checkMessageRefs, messageDtos, statsDto } from "./campaigns.service";

type Body = z.output<typeof automationBodySchema>;
const DAY_MS = 86_400_000;

async function toDtos(database: DbOrTx, rows: readonly AutomationRow[]): Promise<AutomationDto[]> {
  const [names, stats] = await Promise.all([
    repository.namesOf(database, {
      segments: rows.flatMap((row) => (row.segmentId ? [row.segmentId] : [])),
      promotions: rows.flatMap((row) => (row.promotionId ? [row.promotionId] : [])),
    }),
    repository.stats(
      database,
      "automation",
      rows.map((row) => row.id),
      new Date(Date.now() - 30 * DAY_MS),
    ),
  ]);
  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    trigger: row.trigger,
    delay: row.delay,
    segment: row.segmentId
      ? { id: row.segmentId, name: names.segments.get(row.segmentId) ?? "" }
      : null,
    channel: row.channel,
    fallbackToSms: row.fallbackToSms,
    subject: row.subject,
    text: row.body,
    promotion: row.promotionId
      ? { id: row.promotionId, name: names.promotions.get(row.promotionId) ?? "" }
      : null,
    couponValidDays: row.couponValidDays,
    isActive: row.isActive,
    stats: statsDto(stats.get(row.id)),
    lastRunAt: row.lastRunAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  }));
}

export async function list(
  query: z.output<typeof automationListQuerySchema>,
): Promise<{ rows: AutomationDto[]; total: number }> {
  const where = and(
    query.trigger ? eq(automations.trigger, query.trigger) : undefined,
    query.active === "all" ? undefined : eq(automations.isActive, query.active === "active"),
  );
  const by = query.sort.direction === "asc" ? asc : desc;
  const column = query.sort.field === "createdAt" ? automations.createdAt : automations.name;
  const { rows, total } = await repository.listAutomations(
    db,
    where,
    [by(column)],
    pageWindow(query),
  );
  return { rows: await toDtos(db, rows), total };
}

export async function get(id: string): Promise<AutomationDto> {
  const row = await repository.findAutomation(db, id);
  if (!row) throw notFound("Automation");
  const [dto] = await toDtos(db, [row]);
  if (!dto) throw notFound("Automation");
  return dto;
}

function canSwitchOn(context: AuthedContext): void {
  if (!context.actor.permissions.has("campaign.send")) {
    throw forbidden("Switching an automation on needs the right to send campaigns");
  }
}

function values(body: Body) {
  return {
    name: body.name,
    trigger: body.trigger,
    delay: body.delay,
    segmentId: body.segmentId,
    channel: body.channel,
    fallbackToSms: body.fallbackToSms,
    subject: body.subject,
    body: body.text,
    promotionId: body.promotionId,
    couponValidDays: body.couponValidDays,
    isActive: body.isActive,
  };
}

export async function create(
  context: AuthedContext,
  body: z.output<typeof createAutomationBodySchema>,
): Promise<{ automation: AutomationDto; created: boolean }> {
  const { id, ...rest } = body;
  const existing = await repository.findAutomation(db, id);
  if (existing) {
    if (existing.name !== rest.name) {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "A different automation has this id");
    }
    return { automation: await get(id), created: false };
  }
  if (rest.isActive) canSwitchOn(context);
  await checkMessageRefs(context, rest);
  await db.transaction(async (tx) => {
    await repository.insertAutomation(tx, {
      id,
      ...values(rest),
      // Starts counting from now: no backlog of old events.
      lastRunAt: rest.isActive ? new Date() : null,
      createdBy: context.actor.id,
      updatedBy: context.actor.id,
    });
    await audit.record(tx, context, {
      action: "automation.created",
      entityType: "automation",
      entityId: id,
      branchId: null,
      after: rest,
    });
  });
  return { automation: await get(id), created: true };
}

export async function update(
  context: AuthedContext,
  id: string,
  body: Body,
): Promise<AutomationDto> {
  await checkMessageRefs(context, body);
  await db.transaction(async (tx) => {
    const row = await repository.lockAutomation(tx, id);
    if (!row) throw notFound("Automation");
    if (body.isActive && !row.isActive) canSwitchOn(context);
    const now = new Date();
    await repository.updateAutomation(tx, id, {
      ...values(body),
      ...(body.isActive && !row.isActive ? { lastRunAt: now } : {}),
      updatedAt: now,
      updatedBy: context.actor.id,
    });
    await audit.record(tx, context, {
      action: "automation.updated",
      entityType: "automation",
      entityId: id,
      branchId: null,
      before: { name: row.name, trigger: row.trigger, body: row.body, isActive: row.isActive },
      after: body,
    });
  });
  return get(id);
}

export async function messages(
  id: string,
  query: z.output<typeof automationMessageQuerySchema>,
): Promise<{ rows: CampaignMessageDto[]; total: number }> {
  if (!(await repository.findAutomation(db, id))) throw notFound("Automation");
  const filters: (SQL | undefined)[] = [
    eq(campaignMessages.automationId, id),
    query.status ? eq(campaignMessages.status, query.status) : undefined,
    query.from ? gte(campaignMessages.createdAt, businessDateStart(query.from)) : undefined,
    query.to ? lt(campaignMessages.createdAt, businessDateEnd(query.to)) : undefined,
  ];
  const { rows, total } = await repository.listMessages(
    db,
    and(...filters) ?? eq(campaignMessages.automationId, id),
    query.sort.direction === "asc",
    pageWindow(query),
  );
  return { rows: await messageDtos(rows), total };
}

/** Job `automation-run`: queues what each active automation is due to send. */
export async function runAll(now = new Date()): Promise<{ automations: number; queued: number }> {
  const today = businessDateOf(now);
  let queued = 0;
  const active = await repository.activeAutomations(db);
  for (const automation of active) {
    const since = automation.lastRunAt ?? new Date(now.getTime() - DAY_MS);
    const due = await repository.candidates(db, automation.trigger, {
      delay: automation.delay,
      segmentId: automation.segmentId,
      today,
      since,
      now,
    });
    queued += await db.transaction(async (tx) => {
      const added = await repository.queueAutomation(tx, automation.id, due);
      await repository.updateAutomation(tx, automation.id, { lastRunAt: now });
      return added;
    });
  }
  return { automations: active.length, queued };
}

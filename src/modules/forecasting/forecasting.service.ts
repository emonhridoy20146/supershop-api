/**
 * BIZ-03 demand forecast and BIZ-03/11 forecast events (task 7.13, D-175). The nightly
 * `demand-forecast` job (and `POST /forecasting/forecasts/run`) rebuilds each branch's forecast
 * for the configured horizon; reorder and replenishment suggestions read it (`forecastDaily`).
 */
import {
  CONFLICT_REASONS,
  FORECAST_MODEL,
  addBusinessDays,
  businessDateOf,
  divRoundHalfUp,
  type ForecastAccuracyDto,
  type ForecastDetailDto,
  type ForecastEventDto,
  type ForecastRowDto,
  type ForecastRunResultDto,
  type forecastDetailQuerySchema,
  type forecastEventBodySchema,
  type forecastEventListQuerySchema,
  type forecastListQuerySchema,
  type updateForecastEventBodySchema,
} from "@supershop/shared";
import { asc, desc } from "drizzle-orm";
import type { z } from "zod";
import { db, type DbOrTx } from "../../db/client";
import { conflictError, notFound } from "../../lib/errors";
import { likePattern, pageWindow } from "../../lib/pagination";
import type { AuthedContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import { assertBranchInScope } from "../inventory/scope";
import { getSetting } from "../org/settings.service";
import { num } from "../reports/report-kit";
import {
  baseDaily,
  BP,
  combinedUplift,
  dayForecast,
  promotionLift,
  weekdayIndexes,
} from "./forecast-model";
import * as repo from "./forecasting.repository";

type EventBody = z.output<typeof forecastEventBodySchema>;
type EventUpdate = z.output<typeof updateForecastEventBodySchema>;
type EventListQuery = z.output<typeof forecastEventListQuerySchema>;
type ListQuery = z.output<typeof forecastListQuerySchema>;
type DetailQuery = z.output<typeof forecastDetailQuerySchema>;

const DAYS_PER_WEEK = 7;
/** Forecast rows older than this many days are pruned. */
const KEEP_DAYS = 400;
const ACCURACY_DAYS = 28;
/** The longest horizon `inventory.forecasting` allows. */
const MAX_HORIZON_DAYS = 90;

const today = () => businessDateOf(new Date());
const weekdayOf = (date: string) => new Date(`${date}T00:00:00Z`).getUTCDay();

function datesFrom(from: string, count: number): string[] {
  return Array.from({ length: count }, (_, index) => addBusinessDays(from, index));
}

/** The events that touch a product at the branch on a day. */
function eventsOn(
  events: readonly repo.ForecastEventRow[],
  branchId: string,
  categories: readonly string[],
  day: string,
): repo.ForecastEventRow[] {
  return events.filter(
    (event) =>
      event.startsOn <= day &&
      event.endsOn >= day &&
      (event.branchIds === null || event.branchIds.includes(branchId)) &&
      (event.categoryIds === null ||
        categories.some((category) => event.categoryIds?.includes(category) === true)),
  );
}

/** Rebuilds one branch's forecast from today for the horizon; returns products and rows. */
async function forecastBranch(branchId: string): Promise<{ variants: number; rows: number }> {
  const config = await getSetting("inventory.forecasting", branchId);
  const start = today();
  const historyTo = addBusinessDays(start, -1);
  const historyFrom = addBusinessDays(start, -config.lookbackWeeks * DAYS_PER_WEEK);
  const historyDates = datesFrom(historyFrom, config.lookbackWeeks * DAYS_PER_WEEK);
  const futureDates = datesFrom(start, config.horizonDays);
  const futureTo = futureDates.at(-1) ?? start;
  const range = { branchId, from: historyFrom, to: historyTo };
  const [history, chains, events, promotions] = await Promise.all([
    repo.salesHistory(db, range),
    repo.categoryChains(db, range),
    repo.eventsBetween(db, historyFrom, futureTo),
    repo.promotionDays(db, {
      branchId,
      historyFrom,
      historyTo,
      from: start,
      to: futureTo,
    }),
  ]);

  const byDay = history.reduce((totals, row) => {
    totals.set(row.day, (totals.get(row.day) ?? 0) + row.qtyMilli);
    return totals;
  }, new Map<string, number>());
  const indexes = weekdayIndexes(
    historyDates.map((day) => ({ weekday: weekdayOf(day), qtyMilli: byDay.get(day) ?? 0 })),
  );
  const byVariant = history.reduce((rows, row) => {
    const list = rows.get(row.variantId) ?? [];
    list.push(row);
    rows.set(row.variantId, list);
    return rows;
  }, new Map<string, typeof history>());

  const generatedAt = new Date();
  const rows: repo.ForecastInsert[] = [...byVariant.entries()].flatMap(([variantId, sold]) => {
    const categories = chains.get(variantId) ?? [];
    const soldOn = new Map(sold.map((row) => [row.day, row]));
    const days = historyDates.map((day) => {
      const row = soldOn.get(day);
      const event = eventsOn(events, branchId, categories, day).some(
        (match) => match.upliftBp !== 0,
      );
      return {
        qtyMilli: row?.qtyMilli ?? 0,
        excluded: event || row?.promo === true,
        promo: row?.promo === true,
      };
    });
    const base = baseDaily(days);
    const lift = promotionLift(
      days.filter((day) => day.promo).map((day) => day.qtyMilli),
      base,
      config.promotionUpliftBp,
    );
    return futureDates.map((day) => {
      const matching = eventsOn(events, branchId, categories, day);
      const eventUpliftBp = combinedUplift(matching.map((event) => event.upliftBp));
      const promotionUpliftBp = promotions.has(`${variantId}|${day}`) ? lift : 0;
      const weekdayIndexBp = indexes[weekdayOf(day)] ?? BP;
      return {
        branchId,
        variantId,
        forecastDate: day,
        qtyMilli: dayForecast({
          baseDailyMilli: base,
          weekdayIndexBp,
          eventUpliftBp,
          promotionUpliftBp,
        }),
        baseDailyMilli: base,
        weekdayIndexBp,
        eventUpliftBp,
        promotionUpliftBp,
        eventNames: matching.map((event) => event.name),
        model: FORECAST_MODEL,
        generatedAt,
      };
    });
  });

  await db.transaction(async (tx) => {
    await repo.replaceForecasts(tx, {
      branchId,
      from: start,
      keepFrom: addBusinessDays(start, -KEEP_DAYS),
      rows,
    });
  });
  return { variants: byVariant.size, rows: rows.length };
}

/** Rebuilds the forecast of one branch or of every active branch. */
export async function runForecasts(branchIds: readonly string[]): Promise<ForecastRunResultDto> {
  return branchIds.reduce<Promise<ForecastRunResultDto>>(
    async (previous, branchId) => {
      const total = await previous;
      const done = await forecastBranch(branchId);
      return {
        branches: total.branches + 1,
        variants: total.variants + done.variants,
        rows: total.rows + done.rows,
      };
    },
    Promise.resolve({ branches: 0, variants: 0, rows: 0 }),
  );
}

/** The nightly job. */
export async function runNightly(): Promise<ForecastRunResultDto> {
  return runForecasts(await repo.activeBranchIds(db));
}

export async function run(
  context: AuthedContext,
  body: { readonly branchId: string | null },
): Promise<ForecastRunResultDto> {
  if (body.branchId) assertBranchInScope(context, body.branchId);
  const scope = context.actor.branchIds;
  const all = await repo.activeBranchIds(db);
  const branchIds = body.branchId
    ? [body.branchId]
    : all.filter((id) => scope === "all" || scope.has(id));
  const result = await runForecasts(branchIds);
  await db.transaction(async (tx) => {
    await audit.record(tx, context, {
      action: "forecast.run",
      entityType: "forecast",
      entityId: body.branchId ?? context.actor.id,
      branchId: body.branchId,
      after: result,
    });
  });
  return result;
}

/**
 * Expected sales per day for each product over the next `days` from today, when a forecast
 * exists and the branch lets it feed reorders; null to fall back on the sales average.
 */
export async function forecastDaily(
  database: DbOrTx,
  branchId: string,
): Promise<((variantId: string, days: number) => number | null) | null> {
  const config = await getSetting("inventory.forecasting", branchId, database);
  if (!config.feedReorder) return null;
  const series = await repo.forecastSeries(database, {
    branchId,
    from: today(),
    days: config.horizonDays,
  });
  return (variantId, days) => {
    const values = series.get(variantId);
    if (!values || days <= 0) return null;
    const span = values.slice(0, days);
    const total = span.reduce((sum, value) => sum + value, 0);
    return Number(divRoundHalfUp(BigInt(total), BigInt(span.length)));
  };
}

// Reading -----------------------------------------------------------------------------------------

function accuracyOf(row: {
  readonly days: number;
  readonly absError: number;
  readonly error: number;
  readonly actual: number;
}): ForecastAccuracyDto {
  const share = (value: number) =>
    row.actual > 0 ? Number(divRoundHalfUp(BigInt(value) * BigInt(BP), BigInt(row.actual))) : null;
  return { wapeBp: share(row.absError), biasBp: share(row.error), days: row.days };
}

export async function list(
  context: AuthedContext,
  query: ListQuery,
): Promise<{ rows: ForecastRowDto[]; total: number }> {
  assertBranchInScope(context, query.branchId);
  const { limit, offset } = pageWindow(query);
  const column = repo.FORECAST_SORT[query.sort.field];
  const rows = await repo.forecastList(db, {
    branchId: query.branchId,
    today: today(),
    days: query.days,
    accuracyFrom: addBusinessDays(today(), -ACCURACY_DAYS),
    categoryId: query.categoryId,
    q: query.q ? likePattern(query.q) : undefined,
    order: query.sort.direction === "asc" ? asc(column) : desc(column),
    limit,
    offset,
  });
  return {
    total: num(rows[0]?.total_rows),
    rows: rows.map((row) => {
      const forecast = num(row.forecast);
      const onHand = num(row.on_hand);
      return {
        variant: { id: String(row.variant_id), sku: String(row.sku), name: String(row.name) },
        category: { id: String(row.category_id), name: String(row.category_name) },
        branchId: query.branchId,
        forecastMilli: forecast,
        baseDailyMilli: num(row.base),
        onHandMilli: onHand,
        coverDays:
          forecast > 0
            ? Number((BigInt(Math.max(onHand, 0)) * BigInt(query.days)) / BigInt(forecast))
            : null,
        accuracy: accuracyOf({
          days: num(row.accuracy_days),
          absError: num(row.abs_error),
          error: num(row.error),
          actual: num(row.actual),
        }),
        generatedAt: new Date(String(row.generated_at)).toISOString(),
      };
    }),
  };
}

export async function detail(
  context: AuthedContext,
  variantId: string,
  query: DetailQuery,
): Promise<ForecastDetailDto> {
  assertBranchInScope(context, query.branchId);
  const variant = await repo.variantRef(db, variantId);
  if (!variant) throw notFound("Product");
  const start = today();
  const historyFrom = addBusinessDays(start, -query.historyDays);
  const yesterday = addBusinessDays(start, -1);
  const scope = { branchId: query.branchId, variantId };
  const [rows, actual] = await Promise.all([
    repo.forecastDays(db, {
      ...scope,
      from: historyFrom,
      to: addBusinessDays(start, MAX_HORIZON_DAYS),
    }),
    repo.actualDays(db, { ...scope, from: historyFrom, to: yesterday }),
  ]);
  const future = rows.filter((row) => row.forecastDate >= start);
  const past = new Map(
    rows.filter((row) => row.forecastDate < start).map((row) => [row.forecastDate, row.qtyMilli]),
  );
  const history = datesFrom(historyFrom, query.historyDays).map((date) => ({
    date,
    actualMilli: actual.get(date) ?? 0,
    forecastMilli: past.get(date) ?? null,
  }));
  const measured = history
    .slice(-ACCURACY_DAYS)
    .filter((day) => day.forecastMilli !== null)
    .map((day) => ({ forecast: day.forecastMilli ?? 0, actual: day.actualMilli }));
  return {
    variant,
    branchId: query.branchId,
    model: future[0]?.model ?? FORECAST_MODEL,
    baseDailyMilli: future[0]?.baseDailyMilli ?? 0,
    generatedAt: future[0]?.generatedAt.toISOString() ?? null,
    days: future.map((row) => ({
      date: row.forecastDate,
      qtyMilli: row.qtyMilli,
      weekdayIndexBp: row.weekdayIndexBp,
      eventUpliftBp: row.eventUpliftBp,
      promotionUpliftBp: row.promotionUpliftBp,
      eventNames: row.eventNames,
      onPromotion: row.promotionUpliftBp !== 0,
    })),
    history,
    accuracy: accuracyOf({
      days: measured.length,
      absError: measured.reduce((sum, day) => sum + Math.abs(day.forecast - day.actual), 0),
      error: measured.reduce((sum, day) => sum + day.forecast - day.actual, 0),
      actual: measured.reduce((sum, day) => sum + day.actual, 0),
    }),
  };
}

// Events ------------------------------------------------------------------------------------------

async function eventDto(row: repo.ForecastEventRow): Promise<ForecastEventDto> {
  const [branchNames, categoryNames] = await Promise.all([
    repo.namesOf(db, "branches", row.branchIds ?? []),
    repo.namesOf(db, "categories", row.categoryIds ?? []),
  ]);
  const refs = (ids: string[] | null, names: Map<string, string>) =>
    ids === null ? null : ids.map((id) => ({ id, name: names.get(id) ?? "" }));
  return {
    id: row.id,
    name: row.name,
    kind: row.kind,
    startsOn: row.startsOn,
    endsOn: row.endsOn,
    upliftBp: row.upliftBp,
    branches: refs(row.branchIds, branchNames),
    categories: refs(row.categoryIds, categoryNames),
    note: row.note,
    isActive: row.isActive,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function listEvents(
  query: EventListQuery,
): Promise<{ rows: ForecastEventDto[]; total: number }> {
  const { limit, offset } = pageWindow(query);
  const column = repo.EVENT_SORT[query.sort.field];
  const { rows, total } = await repo.listEvents(db, {
    kind: query.kind,
    from: query.from,
    to: query.to,
    active: query.active,
    q: query.q ? likePattern(query.q) : undefined,
    order: query.sort.direction === "asc" ? asc(column) : desc(column),
    limit,
    offset,
  });
  return { rows: await Promise.all(rows.map(eventDto)), total };
}

export async function getEvent(id: string): Promise<ForecastEventDto> {
  const row = await repo.findEvent(db, id);
  if (!row) throw notFound("Forecast event");
  return eventDto(row);
}

export async function createEvent(
  context: AuthedContext,
  body: EventBody,
): Promise<ForecastEventDto> {
  if (await repo.findEvent(db, body.id)) {
    throw conflictError(CONFLICT_REASONS.DUPLICATE, "This event already exists", { field: "id" });
  }
  await db.transaction(async (tx) => {
    await repo.insertEvent(tx, {
      ...body,
      createdBy: context.actor.id,
      updatedBy: context.actor.id,
    });
    await audit.record(tx, context, {
      action: "forecast_event.created",
      entityType: "forecast_event",
      entityId: body.id,
      branchId: null,
      after: body,
    });
  });
  return getEvent(body.id);
}

export async function updateEvent(
  context: AuthedContext,
  id: string,
  body: EventUpdate,
): Promise<ForecastEventDto> {
  const before = await repo.findEvent(db, id);
  if (!before) throw notFound("Forecast event");
  const startsOn = body.startsOn ?? before.startsOn;
  const endsOn = body.endsOn ?? before.endsOn;
  if (endsOn < startsOn) {
    throw conflictError(CONFLICT_REASONS.INVALID_STATE, "The event ends before it starts");
  }
  const changes = Object.fromEntries(
    Object.entries(body).filter(([, value]) => value !== undefined),
  ) as Partial<repo.ForecastEventRow>;
  await db.transaction(async (tx) => {
    await repo.updateEvent(tx, id, { ...changes, updatedBy: context.actor.id });
    await audit.record(tx, context, {
      action: "forecast_event.updated",
      entityType: "forecast_event",
      entityId: id,
      branchId: null,
      before,
      after: { ...before, ...changes },
    });
  });
  return getEvent(id);
}

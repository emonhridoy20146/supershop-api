/**
 * BIZ-03 demand forecast and BIZ-03/11/12 forecast events (task 7.13, D-175; event calendar with
 * Hijri, yearly, monthly and dated events, ramps and promotion lifts: task 7.E16, D-214). The nightly
 * `demand-forecast` job (and `POST /forecasting/forecasts/run`) rebuilds each branch's forecast
 * for the configured horizon; reorder and replenishment suggestions read it (`forecastDaily`).
 */
import {
  CONFLICT_REASONS,
  FORECAST_MODEL,
  STANDARD_FORECAST_EVENTS,
  addBusinessDays,
  businessDateOf,
  businessDaysBetween,
  divRoundHalfUp,
  gregorianToHijri,
  hijriToGregorian,
  missingCycles,
  occurrencesBetween,
  ruleProblems,
  upliftOnDay,
  type EventOccurrence,
  type ForecastCalendarDto,
  type ForecastEventRecurrence,
  type addStandardForecastEventsBodySchema,
  type confirmForecastEventDatesBodySchema,
  type forecastCalendarQuerySchema,
  type promotionForecastLiftBodySchema,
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
import { asc, desc, sql } from "drizzle-orm";
import type { z } from "zod";
import { db, type DbOrTx } from "../../db/client";
import { AppError, conflictError, notFound } from "../../lib/errors";
import { newId } from "../../lib/ids";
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
type StandardBody = z.output<typeof addStandardForecastEventsBodySchema>;
type DatesBody = z.output<typeof confirmForecastEventDatesBodySchema>;
type CalendarQuery = z.output<typeof forecastCalendarQuerySchema>;
type LiftBody = z.output<typeof promotionForecastLiftBodySchema>;

const DAYS_PER_WEEK = 7;
/** Forecast rows older than this many days are pruned. */
const KEEP_DAYS = 400;
const ACCURACY_DAYS = 28;
/** The longest horizon `inventory.forecasting` allows. */
const MAX_HORIZON_DAYS = 90;
/** The longest build-up or wind-down: a dated event this far out can still reach the window. */
const MAX_RAMP_DAYS = 30;
/** How far ahead an event's next occurrence is looked for. */
const NEXT_WITHIN_DAYS = 366;
/** Confirmed dates may move a computed occurrence by at most this many days (a typo guard). */
const MAX_SHIFT_DAYS = 7;
const MAX_EVENT_DAYS = 60;

const today = () => businessDateOf(new Date());
const weekdayOf = (date: string) => new Date(`${date}T00:00:00Z`).getUTCDay();

function datesFrom(from: string, count: number): string[] {
  return Array.from({ length: count }, (_, index) => addBusinessDays(from, index));
}

/** One event acting on one day, with the change it makes that day. */
interface EventDay {
  readonly event: repo.ForecastEventRow;
  readonly upliftBp: number;
  readonly label: string;
}

const forBranch = (event: repo.ForecastEventRow, branchId: string) =>
  event.branchIds === null || event.branchIds.includes(branchId);

const forProduct = (event: repo.ForecastEventRow, categories: readonly string[]) =>
  event.categoryIds === null ||
  categories.some((category) => event.categoryIds?.includes(category) === true);

function phaseLabel(name: string, occurrence: EventOccurrence, day: string): string {
  if (day < occurrence.startsOn) return `${name} (build-up)`;
  if (day > occurrence.endsOn) return `${name} (wind-down)`;
  return name;
}

/**
 * BIZ-11/12: every day of `from`…`to` with the events acting on it — on their own days always,
 * on build-up and wind-down days when they change demand there.
 */
function eventCalendar(
  events: readonly repo.ForecastEventRow[],
  dates: ReadonlyMap<string, readonly repo.ForecastEventDatesRow[]>,
  window: { readonly from: string; readonly to: string; readonly hijriAdjustDays: number },
): Map<string, EventDay[]> {
  const entries = events.flatMap((event) =>
    occurrencesBetween(
      event,
      window.from,
      window.to,
      dates.get(event.id) ?? [],
      window.hijriAdjustDays,
    ).flatMap((occurrence) => {
      const first = addBusinessDays(occurrence.startsOn, -event.rampUpDays);
      const last = addBusinessDays(occurrence.endsOn, event.rampDownDays);
      const start = first > window.from ? first : window.from;
      const end = last < window.to ? last : window.to;
      return datesFrom(start, businessDaysBetween(start, end) + 1)
        .map((day) => ({
          day,
          inside: day >= occurrence.startsOn && day <= occurrence.endsOn,
          entry: {
            event,
            upliftBp: upliftOnDay(event, occurrence, day),
            label: phaseLabel(event.name, occurrence, day),
          },
        }))
        .filter((item) => item.inside || item.entry.upliftBp !== 0);
    }),
  );
  return entries.reduce((byDay, item) => {
    byDay.set(item.day, [...(byDay.get(item.day) ?? []), item.entry]);
    return byDay;
  }, new Map<string, EventDay[]>());
}

/**
 * The weekday pattern from days no branch-wide event moved; from every day when that leaves a
 * weekday without any.
 */
function cleanWeekdayTotals(
  totals: readonly { readonly day: string; readonly weekday: number; readonly qtyMilli: number }[],
  calendar: ReadonlyMap<string, readonly EventDay[]>,
) {
  const clean = totals.filter(
    (total) =>
      !(calendar.get(total.day) ?? []).some(
        (entry) => entry.event.categoryIds === null && entry.upliftBp !== 0,
      ),
  );
  return new Set(clean.map((total) => total.weekday)).size === DAYS_PER_WEEK ? clean : totals;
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
  const [history, chains, allEvents, promotions] = await Promise.all([
    repo.salesHistory(db, range),
    repo.categoryChains(db, range),
    repo.eventsBetween(
      db,
      addBusinessDays(historyFrom, -MAX_RAMP_DAYS),
      addBusinessDays(futureTo, MAX_RAMP_DAYS),
    ),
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
  const events = allEvents.filter((event) => forBranch(event, branchId));
  const calendar = eventCalendar(
    events,
    await repo.datesOf(
      db,
      events.map((event) => event.id),
    ),
    {
      from: historyFrom,
      to: futureTo,
      hijriAdjustDays: config.hijriAdjustDays,
    },
  );
  const indexes = weekdayIndexes(
    cleanWeekdayTotals(
      historyDates.map((day) => ({
        day,
        weekday: weekdayOf(day),
        qtyMilli: byDay.get(day) ?? 0,
      })),
      calendar,
    ),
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
    const onDay = (day: string) =>
      (calendar.get(day) ?? []).filter((entry) => forProduct(entry.event, categories));
    const days = historyDates.map((day) => {
      const row = soldOn.get(day);
      const event = onDay(day).some((match) => match.upliftBp !== 0);
      return {
        qtyMilli: row?.qtyMilli ?? 0,
        excluded: event || row?.promo === true,
        promo: row?.promo === true,
      };
    });
    const base = baseDaily(days, config.spikeFactor);
    const lift = promotionLift(
      days.filter((day) => day.promo).map((day) => day.qtyMilli),
      base,
      config.promotionUpliftBp,
    );
    return futureDates.map((day) => {
      const matching = onDay(day);
      const eventUpliftBp = combinedUplift(matching.map((entry) => entry.upliftBp));
      // BIZ-12: a lift set on a promotion wins over the learnt one; the higher when both run.
      const promotion = promotions.get(`${variantId}|${day}`);
      const promotionUpliftBp = promotion
        ? Math.max(promotion.setBp ?? 0, promotion.learnt ? lift : 0)
        : 0;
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
        eventNames: matching.map((entry) => entry.label),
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

interface EventContext {
  readonly dates: ReadonlyMap<string, readonly repo.ForecastEventDatesRow[]>;
  readonly hijriAdjustDays: number;
}

async function eventContext(eventIds: readonly string[]): Promise<EventContext> {
  const [dates, config] = await Promise.all([
    repo.datesOf(db, eventIds),
    getSetting("inventory.forecasting"),
  ]);
  return { dates, hijriAdjustDays: config.hijriAdjustDays };
}

async function eventDto(
  row: repo.ForecastEventRow,
  context: EventContext,
): Promise<ForecastEventDto> {
  const [branchNames, categoryNames] = await Promise.all([
    repo.namesOf(db, "branches", row.branchIds ?? []),
    repo.namesOf(db, "categories", row.categoryIds ?? []),
  ]);
  const refs = (ids: string[] | null, names: Map<string, string>) =>
    ids === null ? null : ids.map((id) => ({ id, name: names.get(id) ?? "" }));
  const confirmed = context.dates.get(row.id) ?? [];
  const from = today();
  const next = occurrencesBetween(
    row,
    from,
    addBusinessDays(from, NEXT_WITHIN_DAYS),
    confirmed,
    context.hijriAdjustDays,
  ).find((occurrence) => occurrence.endsOn >= from);
  return {
    id: row.id,
    name: row.name,
    kind: row.kind,
    recurrence: row.recurrence,
    startsOn: row.startsOn,
    endsOn: row.endsOn,
    hijriMonth: row.hijriMonth,
    hijriDay: row.hijriDay,
    month: row.month,
    dayOfMonth: row.dayOfMonth,
    lengthDays: row.lengthDays,
    upliftBp: row.upliftBp,
    rampUpDays: row.rampUpDays,
    rampUpBp: row.rampUpBp,
    rampDownDays: row.rampDownDays,
    rampDownBp: row.rampDownBp,
    standardKey: row.standardKey,
    next: next ?? null,
    confirmedDates: confirmed.map((dates) => ({
      cycle: dates.cycle,
      startsOn: dates.startsOn,
      endsOn: dates.endsOn,
      note: dates.note,
    })),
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
  const context = await eventContext(rows.map((row) => row.id));
  return { rows: await Promise.all(rows.map((row) => eventDto(row, context))), total };
}

export async function getEvent(id: string): Promise<ForecastEventDto> {
  const row = await repo.findEvent(db, id);
  if (!row) throw notFound("Forecast event");
  return eventDto(row, await eventContext([id]));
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
  const changes = Object.fromEntries(
    Object.entries(body).filter(([, value]) => value !== undefined),
  ) as Partial<repo.ForecastEventRow>;
  const problems = ruleProblems({ ...before, ...changes });
  if (problems.length > 0) {
    throw new AppError("VALIDATION_FAILED", "Check the highlighted fields", problems);
  }
  if (changes.recurrence && changes.recurrence !== before.recurrence) {
    const confirmed = (await repo.datesOf(db, [id])).get(id) ?? [];
    if (confirmed.length > 0) {
      throw conflictError(
        CONFLICT_REASONS.INVALID_STATE,
        "Remove the confirmed dates before changing how the event recurs",
      );
    }
  }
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

// Standard calendar, confirmed dates, calendar view (BIZ-11) and promotion lifts (BIZ-12) ---------

/**
 * Adds events of the standard Bangladesh calendar not added yet (each once); switched off unless
 * asked, so the planner reviews the expected changes before they move reorders.
 */
export async function addStandardEvents(
  context: AuthedContext,
  body: StandardBody,
): Promise<ForecastEventDto[]> {
  const ids = await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('forecast-standard', 0))`);
    const taken = await repo.standardKeysTaken(tx);
    const keys = [...new Set(body.keys)].filter((key) => !taken.has(key));
    return keys.reduce<Promise<string[]>>(async (previous, key) => {
      const done = await previous;
      const { note, ...rule } = STANDARD_FORECAST_EVENTS[key];
      const row = {
        ...rule,
        id: newId(),
        standardKey: key,
        startsOn: null,
        endsOn: null,
        branchIds: null,
        categoryIds: null,
        note,
        isActive: body.activate,
      };
      await repo.insertEvent(tx, {
        ...row,
        createdBy: context.actor.id,
        updatedBy: context.actor.id,
      });
      await audit.record(tx, context, {
        action: "forecast_event.created",
        entityType: "forecast_event",
        entityId: row.id,
        branchId: null,
        after: row,
      });
      return [...done, row.id];
    }, Promise.resolve([]));
  });
  return Promise.all(ids.map(getEvent));
}

const HIJRI_YEARS = { min: 1400, max: 1600 } as const;
const YEARS = { min: 2000, max: 2200 } as const;
const YEAR_DIGITS = 4;
const DECEMBER = 12;
const within = (value: number, range: { readonly min: number; readonly max: number }) =>
  value >= range.min && value <= range.max;

/** Whether a cycle key fits the recurrence: a Hijri year, a year, or a month. */
const CYCLE_FITS: Readonly<Record<ForecastEventRecurrence, (cycle: string) => boolean>> = {
  once: () => false,
  hijri: (cycle) => cycle.length === YEAR_DIGITS && within(Number(cycle), HIJRI_YEARS),
  yearly: (cycle) => cycle.length === YEAR_DIGITS && within(Number(cycle), YEARS),
  dated: (cycle) => cycle.length === YEAR_DIGITS && within(Number(cycle), YEARS),
  monthly: (cycle) =>
    cycle.length > YEAR_DIGITS &&
    within(Number(cycle.slice(0, YEAR_DIGITS)), YEARS) &&
    within(Number(cycle.slice(YEAR_DIGITS + 1)), { min: 1, max: DECEMBER }),
};

/** The dates a cycle would have from the rule alone (none for `dated` events). */
function computedCycle(event: repo.ForecastEventRow, cycle: string): EventOccurrence | undefined {
  const year = Number(cycle.slice(0, YEAR_DIGITS));
  const window =
    event.recurrence === "hijri"
      ? {
          from: hijriToGregorian({ year, month: 1, day: 1 }),
          to: hijriToGregorian({ year: year + 1, month: 1, day: 1 }),
        }
      : { from: `${String(year)}-01-01`, to: `${String(year)}-12-31` };
  return occurrencesBetween(event, window.from, window.to, [], 0).find(
    (occurrence) => occurrence.cycle === cycle,
  );
}

function datesProblems(event: repo.ForecastEventRow, cycle: string, body: DatesBody) {
  if (event.recurrence === "once") {
    return [{ path: "cycle", message: "A one-off event has its dates on the event itself" }];
  }
  if (!CYCLE_FITS[event.recurrence](cycle)) {
    return [{ path: "cycle", message: "This is not a cycle of this event" }];
  }
  if (businessDaysBetween(body.startsOn, body.endsOn) >= MAX_EVENT_DAYS) {
    return [{ path: "endsOn", message: "An event lasts at most 60 days" }];
  }
  if (event.recurrence === "dated") {
    return body.startsOn.startsWith(cycle)
      ? []
      : [{ path: "startsOn", message: `Choose a date in ${cycle}` }];
  }
  const expected = computedCycle(event, cycle);
  const shift = expected ? Math.abs(businessDaysBetween(expected.startsOn, body.startsOn)) : 0;
  return expected && shift <= MAX_SHIFT_DAYS
    ? []
    : [{ path: "startsOn", message: "More than a week from the expected start: check the date" }];
}

/** Records the dates of one cycle (the moon sighting, this year's Puja); they replace the rule's. */
export async function confirmDates(
  context: AuthedContext,
  id: string,
  cycle: string,
  body: DatesBody,
): Promise<ForecastEventDto> {
  const event = await repo.findEvent(db, id);
  if (!event) throw notFound("Forecast event");
  const problems = datesProblems(event, cycle, body);
  if (problems.length > 0) {
    throw new AppError("VALIDATION_FAILED", "Check the highlighted fields", problems);
  }
  const before = (await repo.datesOf(db, [id])).get(id)?.find((row) => row.cycle === cycle);
  await db.transaction(async (tx) => {
    await repo.upsertDates(tx, {
      eventId: id,
      cycle,
      ...body,
      createdBy: context.actor.id,
      updatedBy: context.actor.id,
    });
    await audit.record(tx, context, {
      action: "forecast_event.dates_confirmed",
      entityType: "forecast_event",
      entityId: id,
      branchId: null,
      before: before ?? null,
      after: { cycle, ...body },
    });
  });
  return getEvent(id);
}

export async function removeDates(
  context: AuthedContext,
  id: string,
  cycle: string,
): Promise<ForecastEventDto> {
  const before = (await repo.datesOf(db, [id])).get(id)?.find((row) => row.cycle === cycle);
  if (!before) throw notFound("Confirmed dates");
  await db.transaction(async (tx) => {
    await repo.deleteDates(tx, id, cycle);
    await audit.record(tx, context, {
      action: "forecast_event.dates_removed",
      entityType: "forecast_event",
      entityId: id,
      branchId: null,
      before,
    });
  });
  return getEvent(id);
}

/** BIZ-11/12: the events and promotions of a window, as the forecast sees them. */
export async function calendar(
  context: AuthedContext,
  query: CalendarQuery,
): Promise<ForecastCalendarDto> {
  if (query.branchId) assertBranchInScope(context, query.branchId);
  const branchId = query.branchId ?? null;
  const [allEvents, config, promotions] = await Promise.all([
    repo.eventsBetween(
      db,
      addBusinessDays(query.from, -MAX_RAMP_DAYS),
      addBusinessDays(query.to, MAX_RAMP_DAYS),
      false,
    ),
    getSetting("inventory.forecasting", query.branchId),
    repo.promotionsBetween(db, { from: query.from, to: query.to, branchId }),
  ]);
  const events = allEvents.filter((event) => branchId === null || forBranch(event, branchId));
  const dates = await repo.datesOf(
    db,
    events.map((event) => event.id),
  );
  return {
    from: query.from,
    to: query.to,
    events: events
      .map((event) => {
        const confirmed = dates.get(event.id) ?? [];
        return {
          id: event.id,
          name: event.name,
          kind: event.kind,
          recurrence: event.recurrence,
          isActive: event.isActive,
          occurrences: occurrencesBetween(
            event,
            query.from,
            query.to,
            confirmed,
            config.hijriAdjustDays,
          ).map((occurrence) => ({
            ...occurrence,
            impactFrom: addBusinessDays(occurrence.startsOn, -event.rampUpDays),
            impactTo: addBusinessDays(occurrence.endsOn, event.rampDownDays),
            hijri: event.recurrence === "hijri" ? gregorianToHijri(occurrence.startsOn) : null,
          })),
          missingCycles: missingCycles(event, query.from, query.to, confirmed),
        };
      })
      .filter((event) => event.occurrences.length > 0 || event.missingCycles.length > 0),
    promotions,
  };
}

/** BIZ-12: the change in demand the forecast gives a promotion; null to learn it again. */
export async function setPromotionLift(
  context: AuthedContext,
  promotionId: string,
  body: LiftBody,
): Promise<{ promotionId: string; upliftBp: number | null }> {
  const promotion = await repo.findPromotion(db, promotionId);
  if (!promotion) throw notFound("Promotion");
  await db.transaction(async (tx) => {
    await repo.setLift(tx, { promotionId, upliftBp: body.upliftBp, updatedBy: context.actor.id });
    await audit.record(tx, context, {
      action: "promotion.forecast_lift_set",
      entityType: "promotion",
      entityId: promotionId,
      branchId: null,
      before: { forecastUpliftBp: promotion.upliftBp },
      after: { forecastUpliftBp: body.upliftBp },
    });
  });
  return { promotionId, upliftBp: body.upliftBp };
}

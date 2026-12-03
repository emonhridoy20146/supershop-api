/**
 * Cold chain module (task 6.E10, D-156).
 *
 * - CLD-01 cold units (chillers, freezers, cold rooms, delivery cool boxes) per branch with their
 *   safe range; readings by hand or in batches from a sensor gateway (replays ignored), kept
 *   append-only with the range in force; a day's log sheet per unit with its gaps.
 * - CLD-02 a reading outside the range opens a deviation (sensor readings only once the excursion
 *   lasted the unit's alert delay) and tells the branch managers; critical ones (far outside)
 *   also the owner and area managers. The `cold-chain-watch` job opens a missed-log deviation when
 *   no reading came in time and escalates deviations nobody acknowledged. A deviation is resolved
 *   only once the unit is back in range (or out of service), with the corrective action, the
 *   action taken on the goods and, when they were discarded, the write-off document.
 * - CLD-03 before a delivery order with chilled or frozen goods goes out, a cool-box check per
 *   condition: the latest check must have passed within the configured time (`assertDispatchReady`
 *   is called by the order dispatch).
 */
import {
  BUSINESS_RULES,
  CONFLICT_REASONS,
  breachMarginDeci,
  businessDateEnd,
  businessDateStart,
  dispatchRange,
  formatTemperature,
  temperatureBreach,
  type ColdChainDashboardDto,
  type ColdDeviationDto,
  type ColdDispatchCondition,
  type ColdUnitDto,
  type ColdUnitState,
  type DispatchCheckDto,
  type LogSheetDto,
  type OrderColdCheckDto,
  type SensorReadingsResultDto,
  type TemperatureLogDto,
  type TemperatureSource,
  type acknowledgeDeviationBodySchema,
  type coldChainDashboardQuerySchema,
  type coldDeviationListQuerySchema,
  type coldUnitListQuerySchema,
  type createColdUnitBodySchema,
  type dispatchCheckListQuerySchema,
  type logTemperatureBodySchema,
  type recordDispatchCheckBodySchema,
  type resolveDeviationBodySchema,
  type sensorReadingsBodySchema,
  type temperatureLogQuerySchema,
  type updateColdUnitBodySchema,
} from "@supershop/shared";
import { and, asc, desc, eq, gte, ne, sql, type SQL } from "drizzle-orm";
import type { z } from "zod";
import { db, type DbOrTx, type Tx } from "../../db/client";
import { isPgError, PG_ERROR } from "../../db/errors";
import { coldDeviations, coldDispatchChecks, coldUnits, temperatureLogs } from "../../db/schema";
import { AppError, conflictError, notFound, ruleError } from "../../lib/errors";
import { newId } from "../../lib/ids";
import { pageWindow } from "../../lib/pagination";
import type { AuthedContext, RequestContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import { attachToOwner, requireFreeFileFor } from "../files/files.service";
import { assertBranchInScope, branchRefs, isBranchVisible } from "../inventory/scope";
import { notify } from "../notifications/notify";
import { getSetting } from "../org/settings.service";
import { userRefs } from "../purchasing/common";
import * as repository from "./cold-chain.repository";
import type {
  ColdUnitRow,
  DeviationRow,
  DispatchCheckRow,
  TemperatureLogRow,
} from "./cold-chain.repository";

const MINUTE = 60_000;
const MANUAL_BACKDATE_MS = 24 * 60 * MINUTE;
const SENSOR_BACKDATE_MS = 7 * 24 * 60 * MINUTE;
const FUTURE_SKEW_MS = 5 * MINUTE;

function invalid(path: string, message: string): AppError {
  return new AppError("VALIDATION_FAILED", "Check the highlighted fields", [{ path, message }]);
}

function stateError(message: string, details?: Record<string, unknown>): AppError {
  return ruleError(BUSINESS_RULES.COLD_CHAIN_STATE, message, details);
}

function scopeOf(context: AuthedContext): "all" | string[] {
  const scope = context.actor.branchIds;
  return scope === "all" ? "all" : [...scope];
}

function dayRange(
  column: SQL | typeof temperatureLogs.readAt,
  from: string | undefined,
  to: string | undefined,
): SQL[] {
  return [
    ...(from ? [sql`${column} >= ${businessDateStart(from).toISOString()}::timestamptz`] : []),
    ...(to ? [sql`${column} <= ${businessDateEnd(to).toISOString()}::timestamptz`] : []),
  ];
}

async function attachFiles(
  tx: Tx,
  fileIds: readonly string[],
  owner: { type: string; id: string },
): Promise<void> {
  for (const [index, fileId] of fileIds.entries()) {
    await requireFreeFileFor(fileId, "document_attachment", `fileIds.${index}`, owner, tx);
    await attachToOwner(tx, fileId, owner.type, owner.id);
  }
}

type UnitRef = { id: string; code: string; name: string };
const unitRef = (row: ColdUnitRow): UnitRef => ({ id: row.id, code: row.code, name: row.name });

// Units (CLD-01) ---------------------------------------------------------------------------------

async function unitDtos(database: DbOrTx, rows: readonly ColdUnitRow[]): Promise<ColdUnitDto[]> {
  const ids = rows.map((row) => row.id);
  const [branches, last, open] = await Promise.all([
    branchRefs(
      database,
      rows.map((row) => row.branchId),
    ),
    repository.lastReadings(database, ids),
    repository.openDeviationCounts(database, ids),
  ]);
  const now = Date.now();
  return rows.map((row) => {
    const branch = branches.get(row.branchId);
    if (!branch) throw notFound("Branch");
    const reading = last.find((candidate) => candidate.unitId === row.id);
    const nextDue = reading
      ? new Date(reading.readAt.getTime() + row.logIntervalMinutes * MINUTE)
      : null;
    let state: ColdUnitState;
    if (!row.isActive) state = "inactive";
    else if (!reading) state = "no_readings";
    else if (
      temperatureBreach(reading.temperatureDeci, {
        minDeci: row.minTempDeci,
        maxDeci: row.maxTempDeci,
      })
    )
      state = "out_of_range";
    else if (nextDue && nextDue.getTime() < now) state = "overdue";
    else state = "ok";
    return {
      id: row.id,
      branch,
      code: row.code,
      name: row.name,
      kind: row.kind,
      minTempDeci: row.minTempDeci,
      maxTempDeci: row.maxTempDeci,
      sensorId: row.sensorId,
      logIntervalMinutes: row.logIntervalMinutes,
      alertDelayMinutes: row.alertDelayMinutes,
      location: row.location,
      note: row.note,
      isActive: row.isActive,
      state,
      lastReading: reading
        ? {
            temperatureDeci: reading.temperatureDeci,
            readAt: reading.readAt.toISOString(),
            source: reading.source,
          }
        : null,
      nextDueAt: nextDue?.toISOString() ?? null,
      openDeviationCount: open.get(row.id) ?? 0,
      createdAt: row.createdAt.toISOString(),
    };
  });
}

async function visibleUnit(context: AuthedContext, id: string): Promise<ColdUnitRow> {
  const row = await repository.findUnit(db, id);
  if (!row || !isBranchVisible(context, row.branchId)) throw notFound("Cold unit");
  return row;
}

export async function getUnit(context: AuthedContext, id: string): Promise<ColdUnitDto> {
  const [dto] = await unitDtos(db, [await visibleUnit(context, id)]);
  if (!dto) throw notFound("Cold unit");
  return dto;
}

export async function listUnits(
  context: AuthedContext,
  query: z.output<typeof coldUnitListQuerySchema>,
): Promise<{ rows: ColdUnitDto[]; total: number }> {
  if (query.branchId) assertBranchInScope(context, query.branchId);
  const where = and(
    repository.branchScope(sql`${coldUnits.branchId}`, scopeOf(context)),
    query.branchId ? eq(coldUnits.branchId, query.branchId) : undefined,
    query.kind ? eq(coldUnits.kind, query.kind) : undefined,
    query.active === "all" ? undefined : eq(coldUnits.isActive, query.active === "true"),
    query.q
      ? sql`(${coldUnits.code} ilike ${`%${query.q}%`} or ${coldUnits.name} ilike ${`%${query.q}%`})`
      : undefined,
  );
  const by = query.sort.direction === "asc" ? asc : desc;
  const column =
    query.sort.field === "name"
      ? coldUnits.name
      : query.sort.field === "kind"
        ? coldUnits.kind
        : coldUnits.code;
  const { rows, total } = await repository.listUnits(
    db,
    where,
    [by(column), asc(coldUnits.id)],
    pageWindow(query),
  );
  return { rows: await unitDtos(db, rows), total };
}

async function assertSensorFree(database: DbOrTx, sensorId: string | null, unitId: string) {
  if (!sensorId) return;
  const holder = await repository.findUnitBySensor(database, sensorId);
  if (holder && holder.id !== unitId) {
    throw invalid("sensorId", `Sensor ${sensorId} is assigned to unit ${holder.code}`);
  }
}

export async function registerUnit(
  context: AuthedContext,
  body: z.output<typeof createColdUnitBodySchema>,
): Promise<{ unit: ColdUnitDto; created: boolean }> {
  const existing = await repository.findUnit(db, body.id);
  if (existing) {
    if (existing.code !== body.code || existing.branchId !== body.branchId) {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "A different cold unit has this id");
    }
    return { unit: await getUnit(context, existing.id), created: false };
  }
  assertBranchInScope(context, body.branchId);
  if (await repository.findUnitByCode(db, body.branchId, body.code)) {
    throw invalid("code", "The branch has a cold unit with this code");
  }
  await assertSensorFree(db, body.sensorId, body.id);
  try {
    await db.transaction(async (tx) => {
      await repository.insertUnit(tx, {
        id: body.id,
        branchId: body.branchId,
        code: body.code,
        name: body.name,
        kind: body.kind,
        minTempDeci: body.minTempDeci,
        maxTempDeci: body.maxTempDeci,
        sensorId: body.sensorId,
        logIntervalMinutes: body.logIntervalMinutes,
        alertDelayMinutes: body.alertDelayMinutes,
        location: body.location,
        note: body.note,
        createdBy: context.actor.id,
      });
      await audit.record(tx, context, {
        action: "cold_unit.created",
        entityType: "cold_unit",
        entityId: body.id,
        branchId: body.branchId,
        after: { ...body },
      });
    });
  } catch (err) {
    if (isPgError(err, PG_ERROR.UNIQUE_VIOLATION, "cold_units_code_uq")) {
      throw invalid("code", "The branch has a cold unit with this code");
    }
    if (isPgError(err, PG_ERROR.UNIQUE_VIOLATION, "cold_units_sensor_uq")) {
      throw invalid("sensorId", "This sensor is assigned to another unit");
    }
    throw err;
  }
  return { unit: await getUnit(context, body.id), created: true };
}

export async function updateUnit(
  context: AuthedContext,
  id: string,
  body: z.output<typeof updateColdUnitBodySchema>,
): Promise<ColdUnitDto> {
  await visibleUnit(context, id);
  try {
    await db.transaction(async (tx) => {
      const before = await repository.lockUnit(tx, id);
      if (!before) throw notFound("Cold unit");
      const min = body.minTempDeci ?? before.minTempDeci;
      const max = body.maxTempDeci ?? before.maxTempDeci;
      if (max <= min)
        throw invalid("maxTempDeci", "The highest temperature must be above the lowest");
      if (body.sensorId !== undefined) await assertSensorFree(tx, body.sensorId, id);
      const changes = Object.fromEntries(
        Object.entries(body).filter(([, value]) => value !== undefined),
      ) as Partial<typeof coldUnits.$inferInsert>;
      await repository.updateUnit(tx, id, changes);
      await audit.record(tx, context, {
        action: "cold_unit.updated",
        entityType: "cold_unit",
        entityId: id,
        branchId: before.branchId,
        before: Object.fromEntries(
          Object.keys(changes).map((key) => [key, before[key as keyof ColdUnitRow]]),
        ),
        after: changes,
      });
    });
  } catch (err) {
    if (isPgError(err, PG_ERROR.UNIQUE_VIOLATION, "cold_units_sensor_uq")) {
      throw invalid("sensorId", "This sensor is assigned to another unit");
    }
    throw err;
  }
  return getUnit(context, id);
}

// Readings and deviations (CLD-01, CLD-02) -------------------------------------------------------

type Reading = {
  id: string;
  temperatureDeci: number;
  readAt: Date;
  source: TemperatureSource;
  recordedBy: string | null;
  fileIds: readonly string[];
  note: string | null;
};

type Alert = { deviationId: string; branchId: string; critical: boolean; title: string };

/**
 * Records one reading of a locked unit: updates or opens its deviations, then writes the log row.
 * Returns null for a sensor replay, else the alert to send (when a deviation opened or turned
 * critical).
 */
async function recordReading(
  tx: Tx,
  context: RequestContext,
  unit: ColdUnitRow,
  reading: Reading,
): Promise<{ logged: boolean; opened: boolean; alert: Alert | null }> {
  const range = { minDeci: unit.minTempDeci, maxDeci: unit.maxTempDeci };
  const breach = temperatureBreach(reading.temperatureDeci, range);
  const monitoring = await getSetting("inventory.coldMonitoring", unit.branchId, tx);
  const open = await repository.lockOpenDeviations(tx, unit.id);
  let deviationId: string | null = null;
  let alert: Alert | null = null;
  let opened = false;

  // Any reading ends a missed-log period.
  for (const missed of open.filter((row) => row.kind === "missed_log" && !row.backInRangeAt)) {
    await repository.updateDeviation(tx, missed.id, { backInRangeAt: reading.readAt });
  }
  // In range, or out on the other side: those excursions are over.
  for (const row of open.filter(
    (candidate) => candidate.kind !== "missed_log" && candidate.kind !== breach,
  )) {
    if (!row.backInRangeAt) {
      await repository.updateDeviation(tx, row.id, { backInRangeAt: reading.readAt });
    }
  }

  if (breach) {
    const margin = breachMarginDeci(reading.temperatureDeci, range);
    const critical = margin >= monitoring.criticalMarginDeci;
    const current = open.find((row) => row.kind === breach);
    if (current) {
      const peak = current.peakReadingDeci ?? reading.temperatureDeci;
      const further =
        breachMarginDeci(reading.temperatureDeci, range) > breachMarginDeci(peak, range);
      const turnsCritical = critical && current.severity !== "critical";
      await repository.updateDeviation(tx, current.id, {
        readingCount: current.readingCount + 1,
        peakReadingDeci: further ? reading.temperatureDeci : peak,
        backInRangeAt: null,
        ...(turnsCritical ? { severity: "critical" as const } : {}),
      });
      deviationId = current.id;
      if (turnsCritical) {
        alert = {
          deviationId: current.id,
          branchId: unit.branchId,
          critical: true,
          title: `${unit.name} (${unit.code}) is at ${formatTemperature(reading.temperatureDeci)} — critical`,
        };
      }
    } else {
      // Sensors: only once the excursion lasted the alert delay (door openings, defrost).
      let opensAt = reading.readAt;
      let firstDeci = reading.temperatureDeci;
      if (reading.source === "sensor" && unit.alertDelayMinutes > 0) {
        const lastIn = await repository.lastInRangeBefore(tx, unit, reading.readAt);
        const first = await repository.firstOutOfRangeSince(
          tx,
          unit,
          lastIn?.readAt ?? null,
          breach,
        );
        if (first && first.readAt < reading.readAt) {
          opensAt = first.readAt;
          firstDeci = first.temperatureDeci;
        }
      }
      const lasted = reading.readAt.getTime() - opensAt.getTime();
      if (reading.source === "manual" || lasted >= unit.alertDelayMinutes * MINUTE) {
        deviationId = newId();
        opened = true;
        await repository.insertDeviation(tx, {
          id: deviationId,
          number: await repository.nextDeviationNumber(tx),
          branchId: unit.branchId,
          unitId: unit.id,
          kind: breach,
          severity: critical ? "critical" : "minor",
          minTempDeci: unit.minTempDeci,
          maxTempDeci: unit.maxTempDeci,
          firstReadingDeci: firstDeci,
          peakReadingDeci: reading.temperatureDeci,
          readingCount: 1,
          openedAt: opensAt,
        });
        await audit.record(tx, context, {
          action: "cold_deviation.opened",
          entityType: "cold_deviation",
          entityId: deviationId,
          branchId: unit.branchId,
          after: { unitId: unit.id, kind: breach, readingDeci: reading.temperatureDeci },
        });
        alert = {
          deviationId,
          branchId: unit.branchId,
          critical,
          title: `${unit.name} (${unit.code}) is ${breach === "too_warm" ? "too warm" : "too cold"}: ${formatTemperature(reading.temperatureDeci)}`,
        };
      }
    }
  }

  const inserted = await repository.insertLogs(tx, [
    {
      id: reading.id,
      branchId: unit.branchId,
      unitId: unit.id,
      temperatureDeci: reading.temperatureDeci,
      minTempDeci: unit.minTempDeci,
      maxTempDeci: unit.maxTempDeci,
      readAt: reading.readAt,
      source: reading.source,
      deviationId,
      fileIds: [...reading.fileIds],
      note: reading.note,
      recordedBy: reading.recordedBy,
    },
  ]);
  return { logged: inserted.length > 0, opened, alert };
}

async function sendAlert(alert: Alert): Promise<void> {
  const roles = alert.critical ? ["manager", "area_manager", "owner"] : ["manager"];
  for (const roleKey of roles) {
    await notify(db, {
      audience: { roleKey },
      branchId: alert.branchId,
      type: "cold_chain.deviation",
      title: alert.title,
      link: `/cold-chain/deviations/${alert.deviationId}`,
      data: { deviationId: alert.deviationId, critical: alert.critical },
      key: `cold-deviation:${alert.deviationId}:${alert.critical ? "critical" : "opened"}`,
    });
  }
}

function checkReadAt(readAt: Date, path: string, backMs: number): void {
  const now = Date.now();
  if (readAt.getTime() > now + FUTURE_SKEW_MS) throw invalid(path, "The time is in the future");
  if (readAt.getTime() < now - backMs) {
    throw invalid(
      path,
      backMs === MANUAL_BACKDATE_MS
        ? "A reading can be entered at most 24 hours late"
        : "Readings older than 7 days are not accepted",
    );
  }
}

async function logDtos(
  database: DbOrTx,
  rows: readonly TemperatureLogRow[],
): Promise<TemperatureLogDto[]> {
  const [units, branches, users] = await Promise.all([
    repository.unitsByIds(
      database,
      rows.map((row) => row.unitId),
    ),
    branchRefs(
      database,
      rows.map((row) => row.branchId),
    ),
    userRefs(
      database,
      rows.map((row) => row.recordedBy),
    ),
  ]);
  return rows.map((row) => {
    const unit = units.find((candidate) => candidate.id === row.unitId);
    const branch = branches.get(row.branchId);
    if (!unit || !branch) throw notFound("Cold unit");
    return {
      id: row.id,
      unit: unitRef(unit),
      branch,
      temperatureDeci: row.temperatureDeci,
      minTempDeci: row.minTempDeci,
      maxTempDeci: row.maxTempDeci,
      breach: temperatureBreach(row.temperatureDeci, {
        minDeci: row.minTempDeci,
        maxDeci: row.maxTempDeci,
      }),
      readAt: row.readAt.toISOString(),
      source: row.source,
      recordedBy: users(row.recordedBy),
      fileIds: row.fileIds,
      note: row.note,
      deviationId: row.deviationId,
    };
  });
}

export async function logTemperature(
  context: AuthedContext,
  body: z.output<typeof logTemperatureBodySchema>,
): Promise<{ log: TemperatureLogDto; created: boolean }> {
  const existing = await repository.findLog(db, body.id);
  if (existing) {
    if (existing.unitId !== body.unitId || existing.temperatureDeci !== body.temperatureDeci) {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "A different reading has this id");
    }
    if (!isBranchVisible(context, existing.branchId)) throw notFound("Reading");
    const [log] = await logDtos(db, [existing]);
    if (!log) throw notFound("Reading");
    return { log, created: false };
  }
  const readAt = body.readAt ? new Date(body.readAt) : new Date();
  checkReadAt(readAt, "readAt", MANUAL_BACKDATE_MS);
  const visible = await visibleUnit(context, body.unitId);
  if (!visible.isActive) throw stateError("This unit is out of service", { unitId: visible.id });
  const alert = await db.transaction(async (tx) => {
    const unit = await repository.lockUnit(tx, body.unitId);
    if (!unit) throw notFound("Cold unit");
    const { alert: raised } = await recordReading(tx, context, unit, {
      id: body.id,
      temperatureDeci: body.temperatureDeci,
      readAt,
      source: "manual",
      recordedBy: context.actor.id,
      fileIds: body.fileIds,
      note: body.note,
    });
    await attachFiles(tx, body.fileIds, { type: "temperature_log", id: body.id });
    await audit.record(tx, context, {
      action: "temperature.logged",
      entityType: "temperature_log",
      entityId: body.id,
      branchId: unit.branchId,
      after: {
        unitId: unit.id,
        temperatureDeci: body.temperatureDeci,
        readAt: readAt.toISOString(),
      },
    });
    return raised;
  });
  if (alert) await sendAlert(alert);
  const row = await repository.findLog(db, body.id);
  if (!row) throw notFound("Reading");
  const [log] = await logDtos(db, [row]);
  if (!log) throw notFound("Reading");
  return { log, created: true };
}

export async function ingestSensorReadings(
  context: AuthedContext,
  body: z.output<typeof sensorReadingsBodySchema>,
): Promise<SensorReadingsResultDto> {
  for (const [index, reading] of body.readings.entries()) {
    checkReadAt(new Date(reading.readAt), `readings.${index}.readAt`, SENSOR_BACKDATE_MS);
  }
  const sensorIds = [...new Set(body.readings.map((reading) => reading.sensorId))];
  const alerts: Alert[] = [];
  const result = await db.transaction(async (tx) => {
    const units = (await repository.unitsBySensors(tx, sensorIds)).filter((unit) =>
      isBranchVisible(context, unit.branchId),
    );
    const bySensor = new Map(units.map((unit) => [unit.sensorId, unit]));
    let accepted = 0;
    let duplicates = 0;
    let opened = 0;
    const sorted = [...body.readings].sort((a, b) => a.readAt.localeCompare(b.readAt));
    for (const reading of sorted) {
      const unit = bySensor.get(reading.sensorId);
      if (!unit) continue;
      const readAt = new Date(reading.readAt);
      const replay = await tx
        .select({ id: temperatureLogs.id })
        .from(temperatureLogs)
        .where(
          and(
            eq(temperatureLogs.unitId, unit.id),
            eq(temperatureLogs.readAt, readAt),
            eq(temperatureLogs.source, "sensor"),
          ),
        );
      if (replay.length > 0) {
        duplicates += 1;
        continue;
      }
      const {
        logged,
        opened: openedOne,
        alert,
      } = await recordReading(tx, context, unit, {
        id: newId(),
        temperatureDeci: reading.temperatureDeci,
        readAt,
        source: "sensor",
        recordedBy: context.actor.id,
        fileIds: [],
        note: null,
      });
      if (!logged) {
        duplicates += 1;
        continue;
      }
      accepted += 1;
      if (openedOne) opened += 1;
      if (alert) alerts.push(alert);
    }
    if (accepted > 0) {
      await audit.record(tx, context, {
        action: "temperature.sensor_batch",
        entityType: "temperature_log",
        entityId: null,
        branchId: units[0]?.branchId ?? null,
        after: { accepted, duplicates, sensors: sensorIds.length },
      });
    }
    return {
      accepted,
      duplicates,
      unknownSensors: sensorIds.filter((sensorId) => !bySensor.has(sensorId)),
      deviationsOpened: opened,
    };
  });
  for (const alert of alerts) await sendAlert(alert);
  return result;
}

export async function listLogs(
  context: AuthedContext,
  query: z.output<typeof temperatureLogQuerySchema>,
): Promise<{ rows: TemperatureLogDto[]; total: number }> {
  if (query.branchId) assertBranchInScope(context, query.branchId);
  if (query.unitId) await visibleUnit(context, query.unitId);
  const where = and(
    repository.branchScope(sql`${temperatureLogs.branchId}`, scopeOf(context)),
    query.branchId ? eq(temperatureLogs.branchId, query.branchId) : undefined,
    query.unitId ? eq(temperatureLogs.unitId, query.unitId) : undefined,
    query.source ? eq(temperatureLogs.source, query.source) : undefined,
    query.outOfRange === undefined
      ? undefined
      : query.outOfRange === "true"
        ? sql`${temperatureLogs.temperatureDeci} not between ${temperatureLogs.minTempDeci} and ${temperatureLogs.maxTempDeci}`
        : sql`${temperatureLogs.temperatureDeci} between ${temperatureLogs.minTempDeci} and ${temperatureLogs.maxTempDeci}`,
    ...dayRange(temperatureLogs.readAt, query.from, query.to),
  );
  const { rows, total } = await repository.listLogs(
    db,
    where,
    query.sort.direction === "asc",
    pageWindow(query),
  );
  return { rows: await logDtos(db, rows), total };
}

export async function logSheet(
  context: AuthedContext,
  unitId: string,
  date: string,
): Promise<LogSheetDto> {
  const unit = await visibleUnit(context, unitId);
  const start = businessDateStart(date);
  const end = businessDateEnd(date);
  const { rows } = await repository.listLogs(
    db,
    and(
      eq(temperatureLogs.unitId, unitId),
      gte(temperatureLogs.readAt, start),
      sql`${temperatureLogs.readAt} <= ${end.toISOString()}::timestamptz`,
    ),
    true,
    null,
  );
  const readings = await logDtos(db, rows);
  const interval = unit.logIntervalMinutes * MINUTE;
  const gaps: { from: string; to: string }[] = [];
  const now = Date.now();
  const stop = Math.min(end.getTime(), now);
  let cursor = Math.max(start.getTime(), unit.createdAt.getTime());
  for (const row of rows) {
    if (row.readAt.getTime() - cursor > interval) {
      gaps.push({ from: new Date(cursor).toISOString(), to: row.readAt.toISOString() });
    }
    cursor = Math.max(cursor, row.readAt.getTime());
  }
  if (stop - cursor > interval) {
    gaps.push({ from: new Date(cursor).toISOString(), to: new Date(stop).toISOString() });
  }
  const temperatures = rows.map((row) => row.temperatureDeci);
  const { rows: deviationRows } = await repository.listDeviations(
    db,
    and(
      eq(coldDeviations.unitId, unitId),
      sql`${coldDeviations.openedAt} <= ${end.toISOString()}::timestamptz`,
      sql`(${coldDeviations.resolvedAt} is null or ${coldDeviations.resolvedAt} >= ${start.toISOString()}::timestamptz)`,
    ),
    true,
    null,
  );
  const [unitDto] = await unitDtos(db, [unit]);
  if (!unitDto) throw notFound("Cold unit");
  return {
    unit: unitDto,
    date,
    readings,
    minDeci: temperatures.length ? Math.min(...temperatures) : null,
    maxDeci: temperatures.length ? Math.max(...temperatures) : null,
    outOfRangeCount: readings.filter((reading) => reading.breach !== null).length,
    gaps,
    deviations: await deviationDtos(db, deviationRows),
  };
}

// Deviations (CLD-02) ----------------------------------------------------------------------------

async function deviationDtos(
  database: DbOrTx,
  rows: readonly DeviationRow[],
): Promise<ColdDeviationDto[]> {
  const [units, branches, users, documents] = await Promise.all([
    repository.unitsByIds(
      database,
      rows.map((row) => row.unitId),
    ),
    branchRefs(
      database,
      rows.map((row) => row.branchId),
    ),
    userRefs(
      database,
      rows.flatMap((row) => [row.acknowledgedBy, row.resolvedBy]),
    ),
    Promise.all(
      rows.map(async (row) =>
        row.stockDocumentType && row.stockDocumentId
          ? repository.stockDocument(
              database,
              row.stockDocumentType === "destruction" ? "destruction" : "adjustment",
              row.stockDocumentId,
            )
          : undefined,
      ),
    ),
  ]);
  return rows.map((row, index) => {
    const unit = units.find((candidate) => candidate.id === row.unitId);
    const branch = branches.get(row.branchId);
    if (!unit || !branch) throw notFound("Cold unit");
    const document = documents[index];
    return {
      id: row.id,
      number: row.number,
      unit: unitRef(unit),
      branch,
      kind: row.kind,
      severity: row.severity,
      status: row.status,
      minTempDeci: row.minTempDeci,
      maxTempDeci: row.maxTempDeci,
      firstReadingDeci: row.firstReadingDeci,
      peakReadingDeci: row.peakReadingDeci,
      readingCount: row.readingCount,
      openedAt: row.openedAt.toISOString(),
      backInRangeAt: row.backInRangeAt?.toISOString() ?? null,
      escalatedAt: row.escalatedAt?.toISOString() ?? null,
      acknowledgedAt: row.acknowledgedAt?.toISOString() ?? null,
      acknowledgedBy: users(row.acknowledgedBy),
      acknowledgeNote: row.acknowledgeNote,
      resolvedAt: row.resolvedAt?.toISOString() ?? null,
      resolvedBy: users(row.resolvedBy),
      correctiveAction: row.correctiveAction,
      rootCause: row.rootCause,
      productAction: row.productAction,
      stockDocument:
        row.stockDocumentType && row.stockDocumentId
          ? {
              type: row.stockDocumentType === "destruction" ? "destruction" : "adjustment",
              id: row.stockDocumentId,
              number: document?.number ?? null,
            }
          : null,
      fileIds: row.fileIds,
    };
  });
}

async function visibleDeviation(context: AuthedContext, id: string): Promise<DeviationRow> {
  const row = await repository.findDeviation(db, id);
  if (!row || !isBranchVisible(context, row.branchId)) throw notFound("Deviation");
  return row;
}

export async function getDeviation(context: AuthedContext, id: string): Promise<ColdDeviationDto> {
  const [dto] = await deviationDtos(db, [await visibleDeviation(context, id)]);
  if (!dto) throw notFound("Deviation");
  return dto;
}

export async function listDeviations(
  context: AuthedContext,
  query: z.output<typeof coldDeviationListQuerySchema>,
): Promise<{ rows: ColdDeviationDto[]; total: number }> {
  if (query.branchId) assertBranchInScope(context, query.branchId);
  if (query.unitId) await visibleUnit(context, query.unitId);
  const where = and(
    repository.branchScope(sql`${coldDeviations.branchId}`, scopeOf(context)),
    query.branchId ? eq(coldDeviations.branchId, query.branchId) : undefined,
    query.unitId ? eq(coldDeviations.unitId, query.unitId) : undefined,
    query.kind ? eq(coldDeviations.kind, query.kind) : undefined,
    query.severity ? eq(coldDeviations.severity, query.severity) : undefined,
    query.status === undefined
      ? undefined
      : query.status === "unresolved"
        ? ne(coldDeviations.status, "resolved")
        : eq(coldDeviations.status, query.status),
    ...dayRange(sql`${coldDeviations.openedAt}`, query.from, query.to),
  );
  const { rows, total } = await repository.listDeviations(
    db,
    where,
    query.sort.direction === "asc",
    pageWindow(query),
  );
  return { rows: await deviationDtos(db, rows), total };
}

export async function acknowledgeDeviation(
  context: AuthedContext,
  id: string,
  body: z.output<typeof acknowledgeDeviationBodySchema>,
): Promise<ColdDeviationDto> {
  await visibleDeviation(context, id);
  await db.transaction(async (tx) => {
    const row = await repository.lockDeviation(tx, id);
    if (!row) throw notFound("Deviation");
    if (row.status !== "open") {
      throw stateError(
        row.status === "resolved" ? "This deviation is resolved" : "Someone has acknowledged it",
        { status: row.status },
      );
    }
    const now = new Date();
    await repository.updateDeviation(tx, id, {
      status: "acknowledged",
      acknowledgedAt: now,
      acknowledgedBy: context.actor.id,
      acknowledgeNote: body.note,
    });
    await audit.record(tx, context, {
      action: "cold_deviation.acknowledged",
      entityType: "cold_deviation",
      entityId: id,
      branchId: row.branchId,
      before: { status: row.status },
      after: { status: "acknowledged", note: body.note },
    });
  });
  return getDeviation(context, id);
}

export async function resolveDeviation(
  context: AuthedContext,
  id: string,
  body: z.output<typeof resolveDeviationBodySchema>,
): Promise<ColdDeviationDto> {
  await visibleDeviation(context, id);
  await db.transaction(async (tx) => {
    const row = await repository.lockDeviation(tx, id);
    if (!row) throw notFound("Deviation");
    if (row.status === "resolved") throw stateError("This deviation is resolved already");
    const unit = await repository.lockUnit(tx, row.unitId);
    if (!unit) throw notFound("Cold unit");
    if (!row.backInRangeAt && unit.isActive) {
      throw stateError(
        row.kind === "missed_log"
          ? "Record a temperature reading of the unit first"
          : "The unit is still out of range. Record a reading within range, or take the unit out of service, first.",
        { kind: row.kind },
      );
    }
    if (body.stockDocument) {
      const document = await repository.stockDocument(
        tx,
        body.stockDocument.type,
        body.stockDocument.id,
      );
      if (!document || document.branchId !== row.branchId) {
        throw invalid("stockDocument.id", "No stock document of that kind at this branch");
      }
    }
    await attachFiles(tx, body.fileIds, { type: "cold_deviation", id });
    const now = new Date();
    await repository.updateDeviation(tx, id, {
      status: "resolved",
      resolvedAt: now,
      resolvedBy: context.actor.id,
      correctiveAction: body.correctiveAction,
      rootCause: body.rootCause,
      productAction: body.productAction,
      stockDocumentType: body.stockDocument?.type ?? null,
      stockDocumentId: body.stockDocument?.id ?? null,
      fileIds: [...row.fileIds, ...body.fileIds],
      ...(row.acknowledgedAt ? {} : { acknowledgedAt: now, acknowledgedBy: context.actor.id }),
    });
    await audit.record(tx, context, {
      action: "cold_deviation.resolved",
      entityType: "cold_deviation",
      entityId: id,
      branchId: row.branchId,
      before: { status: row.status },
      after: { status: "resolved", ...body },
    });
  });
  return getDeviation(context, id);
}

/**
 * The `cold-chain-watch` job: opens a missed-log deviation for each active unit whose reading is
 * overdue (interval plus grace) and escalates open deviations nobody acknowledged in time.
 */
export async function watch(
  context: RequestContext,
  now = new Date(),
): Promise<{ missedLogs: number; escalated: number }> {
  let missedLogs = 0;
  let escalated = 0;
  const alerts: Alert[] = [];
  for (const { unit, lastReadAt } of await repository.activeUnitsWithLastRead(db)) {
    const monitoring = await getSetting("inventory.coldMonitoring", unit.branchId);
    const last = lastReadAt ?? unit.createdAt;
    const due = new Date(
      last.getTime() + (unit.logIntervalMinutes + monitoring.missedLogGraceMinutes) * MINUTE,
    );
    if (due > now) continue;
    const opened = await db.transaction(async (tx) => {
      const locked = await repository.lockUnit(tx, unit.id);
      if (!locked?.isActive) return null;
      const open = await repository.lockOpenDeviations(tx, unit.id);
      // One missed-log deviation at a time: a previous gap waits for its corrective action.
      if (open.some((row) => row.kind === "missed_log")) return null;
      const deviationId = newId();
      await repository.insertDeviation(tx, {
        id: deviationId,
        number: await repository.nextDeviationNumber(tx),
        branchId: unit.branchId,
        unitId: unit.id,
        kind: "missed_log",
        severity: "minor",
        minTempDeci: unit.minTempDeci,
        maxTempDeci: unit.maxTempDeci,
        openedAt: due,
      });
      await audit.record(tx, context, {
        action: "cold_deviation.opened",
        entityType: "cold_deviation",
        entityId: deviationId,
        branchId: unit.branchId,
        after: { unitId: unit.id, kind: "missed_log", lastReadAt: last.toISOString() },
      });
      return deviationId;
    });
    if (opened) {
      missedLogs += 1;
      alerts.push({
        deviationId: opened,
        branchId: unit.branchId,
        critical: false,
        title: `${unit.name} (${unit.code}): no temperature reading since ${last.toISOString()}`,
      });
    }
  }
  for (const row of await repository.deviationsToEscalate(db)) {
    const monitoring = await getSetting("inventory.coldMonitoring", row.branchId);
    if (row.openedAt.getTime() + monitoring.escalateAfterMinutes * MINUTE > now.getTime()) continue;
    const done = await db.transaction(async (tx) => {
      const locked = await repository.lockDeviation(tx, row.id);
      if (!locked || locked.status !== "open" || locked.escalatedAt) return false;
      await repository.updateDeviation(tx, row.id, { escalatedAt: now });
      await audit.record(tx, context, {
        action: "cold_deviation.escalated",
        entityType: "cold_deviation",
        entityId: row.id,
        branchId: row.branchId,
        after: { escalatedAt: now.toISOString() },
      });
      return true;
    });
    if (!done) continue;
    escalated += 1;
    const [unit] = await repository.unitsByIds(db, [row.unitId]);
    for (const roleKey of ["owner", "area_manager"]) {
      await notify(db, {
        audience: { roleKey },
        branchId: row.branchId,
        type: "cold_chain.escalated",
        title: `Unacknowledged ${row.kind.replace("_", " ")} at ${unit?.name ?? "a cold unit"} (${row.number})`,
        link: `/cold-chain/deviations/${row.id}`,
        data: { deviationId: row.id },
        key: `cold-deviation:${row.id}:escalated`,
      });
    }
  }
  for (const alert of alerts) await sendAlert(alert);
  return { missedLogs, escalated };
}

export async function dashboard(
  context: AuthedContext,
  query: z.output<typeof coldChainDashboardQuerySchema>,
): Promise<ColdChainDashboardDto> {
  if (query.branchId) assertBranchInScope(context, query.branchId);
  const scope = query.branchId ? [query.branchId] : scopeOf(context);
  const { rows } = await repository.listUnits(
    db,
    and(repository.branchScope(sql`${coldUnits.branchId}`, scope), eq(coldUnits.isActive, true)),
    [asc(coldUnits.code), asc(coldUnits.id)],
    null,
  );
  const units = await unitDtos(db, rows);
  const counts = {
    ok: 0,
    out_of_range: 0,
    overdue: 0,
    no_readings: 0,
    inactive: 0,
  } satisfies Record<ColdUnitState, number>;
  for (const unit of units) counts[unit.state] += 1;
  const since = new Date(Date.now() - 24 * 60 * MINUTE);
  const [open, stats, checks] = await Promise.all([
    repository.listDeviations(
      db,
      and(
        repository.branchScope(sql`${coldDeviations.branchId}`, scope),
        ne(coldDeviations.status, "resolved"),
      ),
      false,
      { limit: 100, offset: 0 },
    ),
    repository.readingStats(
      db,
      and(
        repository.branchScope(sql`${temperatureLogs.branchId}`, scope),
        gte(temperatureLogs.readAt, since),
      ),
    ),
    repository.checkStats(
      db,
      and(
        repository.branchScope(sql`${coldDispatchChecks.branchId}`, scope),
        gte(coldDispatchChecks.checkedAt, since),
      ),
    ),
  ]);
  return {
    units,
    counts,
    openDeviations: await deviationDtos(db, open.rows),
    last24h: stats,
    dispatchChecks24h: checks,
  };
}

// Dispatch checks (CLD-03) -----------------------------------------------------------------------

async function checkDtos(
  database: DbOrTx,
  rows: readonly DispatchCheckRow[],
): Promise<DispatchCheckDto[]> {
  const [orders, units, branches, users] = await Promise.all([
    repository.orderNumbers(
      database,
      rows.map((row) => row.orderId),
    ),
    repository.unitsByIds(
      database,
      rows.flatMap((row) => (row.unitId ? [row.unitId] : [])),
    ),
    branchRefs(
      database,
      rows.map((row) => row.branchId),
    ),
    userRefs(
      database,
      rows.map((row) => row.checkedBy),
    ),
  ]);
  return rows.map((row) => {
    const branch = branches.get(row.branchId);
    if (!branch) throw notFound("Branch");
    const unit = units.find((candidate) => candidate.id === row.unitId);
    return {
      id: row.id,
      orderId: row.orderId,
      orderNumber: orders.find((order) => order.id === row.orderId)?.number ?? "",
      branch,
      condition: row.condition,
      unit: unit ? unitRef(unit) : null,
      temperatureDeci: row.temperatureDeci,
      minTempDeci: row.minTempDeci,
      maxTempDeci: row.maxTempDeci,
      passed: row.passed,
      coolantPacks: row.coolantPacks,
      note: row.note,
      checkedAt: row.checkedAt.toISOString(),
      checkedBy: users(row.checkedBy),
    };
  });
}

type ColdNeeds = {
  required: boolean;
  maxAgeMinutes: number;
  conditions: Map<ColdDispatchCondition, { variantId: string; name: string }[]>;
  config: Awaited<ReturnType<typeof getSetting<"online.coldDispatchCheck">>>;
};

async function coldNeeds(
  database: DbOrTx,
  order: { id: string; branchId: string },
): Promise<ColdNeeds> {
  const config = await getSetting("online.coldDispatchCheck", order.branchId, database);
  const conditions = new Map<ColdDispatchCondition, { variantId: string; name: string }[]>();
  for (const item of await repository.coldItemsOf(database, order.id)) {
    if (item.condition !== "chilled" && item.condition !== "frozen") continue;
    const list = conditions.get(item.condition) ?? [];
    if (!list.some((entry) => entry.variantId === item.variantId)) {
      list.push({ variantId: item.variantId, name: item.name });
    }
    conditions.set(item.condition, list);
  }
  return { required: config.required, maxAgeMinutes: config.maxAgeMinutes, conditions, config };
}

/** The check that still counts for a condition: the latest one, if it passed and is recent. */
function validCheck(
  checks: readonly DispatchCheckRow[],
  condition: ColdDispatchCondition,
  maxAgeMinutes: number,
  now: number,
): DispatchCheckRow | null {
  const latest = checks.find((check) => check.condition === condition);
  if (!latest?.passed) return null;
  return now - latest.checkedAt.getTime() <= maxAgeMinutes * MINUTE ? latest : null;
}

async function visibleOrder(context: AuthedContext, orderId: string) {
  const order = await repository.findOrder(db, orderId);
  if (!order || !isBranchVisible(context, order.branchId)) throw notFound("Order");
  return order;
}

export async function orderColdCheck(
  context: AuthedContext,
  orderId: string,
): Promise<OrderColdCheckDto> {
  const order = await visibleOrder(context, orderId);
  const needs = await coldNeeds(db, order);
  const checks = await repository.checksOfOrder(db, order.id);
  const now = Date.now();
  const conditions = [...needs.conditions.entries()].map(([condition, items]) => {
    const range = dispatchRange(condition, needs.config);
    return {
      condition,
      minTempDeci: range.minDeci,
      maxTempDeci: range.maxDeci,
      items,
      validCheckId: validCheck(checks, condition, needs.maxAgeMinutes, now)?.id ?? null,
    };
  });
  return {
    orderId: order.id,
    required: needs.required,
    maxAgeMinutes: needs.maxAgeMinutes,
    conditions,
    checks: await checkDtos(db, checks),
    ready: conditions.every((entry) => entry.validCheckId !== null),
  };
}

const CHECKABLE_STATUSES = new Set(["placed", "confirmed", "picking", "packed"]);

export async function recordDispatchCheck(
  context: AuthedContext,
  body: z.output<typeof recordDispatchCheckBodySchema>,
): Promise<{ check: DispatchCheckDto; created: boolean }> {
  const existing = await repository.findCheck(db, body.id);
  if (existing) {
    if (existing.orderId !== body.orderId || existing.condition !== body.condition) {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "A different check has this id");
    }
    if (!isBranchVisible(context, existing.branchId)) throw notFound("Check");
    const [check] = await checkDtos(db, [existing]);
    if (!check) throw notFound("Check");
    return { check, created: false };
  }
  const order = await visibleOrder(context, body.orderId);
  if (order.fulfilment !== "delivery") {
    throw stateError("A pickup order is not sent out in a cool box", {
      fulfilment: order.fulfilment,
    });
  }
  if (!CHECKABLE_STATUSES.has(order.status)) {
    throw stateError("The order has already left or is closed", { status: order.status });
  }
  const needs = await coldNeeds(db, order);
  if (!needs.conditions.has(body.condition)) {
    throw invalid("condition", `This order has no ${body.condition} goods`);
  }
  if (body.unitId) {
    const unit = await repository.findUnit(db, body.unitId);
    if (!unit || unit.branchId !== order.branchId || !unit.isActive || unit.kind !== "cool_box") {
      throw invalid("unitId", "Choose an active cool box of the order's branch");
    }
  }
  const range = dispatchRange(body.condition, needs.config);
  const passed = temperatureBreach(body.temperatureDeci, range) === null;
  await db.transaction(async (tx) => {
    await repository.insertCheck(tx, {
      id: body.id,
      branchId: order.branchId,
      orderId: order.id,
      condition: body.condition,
      unitId: body.unitId,
      temperatureDeci: body.temperatureDeci,
      minTempDeci: range.minDeci,
      maxTempDeci: range.maxDeci,
      passed,
      coolantPacks: body.coolantPacks,
      note: body.note,
      checkedBy: context.actor.id,
    });
    await audit.record(tx, context, {
      action: passed ? "cold_check.passed" : "cold_check.failed",
      entityType: "order",
      entityId: order.id,
      branchId: order.branchId,
      after: { ...body, passed, number: order.number },
    });
  });
  const row = await repository.findCheck(db, body.id);
  if (!row) throw notFound("Check");
  const [check] = await checkDtos(db, [row]);
  if (!check) throw notFound("Check");
  return { check, created: true };
}

export async function listChecks(
  context: AuthedContext,
  query: z.output<typeof dispatchCheckListQuerySchema>,
): Promise<{ rows: DispatchCheckDto[]; total: number }> {
  if (query.branchId) assertBranchInScope(context, query.branchId);
  const where = and(
    repository.branchScope(sql`${coldDispatchChecks.branchId}`, scopeOf(context)),
    query.branchId ? eq(coldDispatchChecks.branchId, query.branchId) : undefined,
    query.orderId ? eq(coldDispatchChecks.orderId, query.orderId) : undefined,
    query.passed ? eq(coldDispatchChecks.passed, query.passed === "true") : undefined,
    ...dayRange(sql`${coldDispatchChecks.checkedAt}`, query.from, query.to),
  );
  const { rows, total } = await repository.listChecks(db, where, pageWindow(query));
  return { rows: await checkDtos(db, rows), total };
}

/** CLD-03: called by the order dispatch inside its transaction. */
export async function assertDispatchReady(
  tx: Tx,
  order: { id: string; branchId: string },
): Promise<void> {
  const needs = await coldNeeds(tx, order);
  if (!needs.required || needs.conditions.size === 0) return;
  const checks = await repository.checksOfOrder(tx, order.id);
  const now = Date.now();
  const missing = [...needs.conditions.keys()].filter(
    (condition) => !validCheck(checks, condition, needs.maxAgeMinutes, now),
  );
  if (missing.length > 0) {
    throw ruleError(
      BUSINESS_RULES.COLD_CHECK_REQUIRED,
      `Check the cool box first: the ${missing.join(" and ")} goods need a passed temperature check from the last ${needs.maxAgeMinutes} minutes`,
      { conditions: missing, maxAgeMinutes: needs.maxAgeMinutes },
    );
  }
}

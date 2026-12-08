/**
 * Courier location lists and mappings (INT-14) and the customer-phone risk check (INT-13), task
 * 7.E17, D-215. A booking resolves the recipient's district / upazila / area to the courier's
 * own ids through the most specific mapping; the phone check is asked of eCourier.
 */
import {
  BUSINESS_RULES,
  CONFLICT_REASONS,
  COURIER_LOCATION_NEEDS,
  COURIER_PROVIDER_LABELS,
  courierRiskLevel,
  maskPhone,
  type CourierLocationDto,
  type CourierLocationGapDto,
  type CourierLocationLevel,
  type CourierLocationMapDto,
  type CourierLocationResolvedDto,
  type CourierLocationSyncResultDto,
  type CourierProvider,
  type CourierRiskCheckDto,
  type courierLocationGapQuerySchema,
  type courierLocationListQuerySchema,
  type courierLocationMapBodySchema,
  type courierLocationMapListQuerySchema,
  type courierRiskCheckBodySchema,
  type importCourierLocationsBodySchema,
} from "@supershop/shared";
import { asc, desc } from "drizzle-orm";
import type { z } from "zod";
import { db, type DbOrTx } from "../../db/client";
import { AppError, conflictError, notFound, ruleError } from "../../lib/errors";
import { newId } from "../../lib/ids";
import { logger } from "../../lib/logger";
import { likePattern, pageWindow } from "../../lib/pagination";
import type { AuthedContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import { assertBranchInScope } from "../inventory/scope";
import {
  courierOf,
  phoneRiskCourier,
  type CourierLocationRow,
  type CourierPlace,
} from "../integrations/couriers";
import { getSetting } from "../org/settings.service";
import * as repo from "./locations.repository";

type MapBody = z.output<typeof courierLocationMapBodySchema>;
type Place = {
  readonly district: string;
  readonly upazila: string | null;
  readonly area: string | null;
};

const MS_PER_HOUR = 3_600_000;
const MS_PER_DAY = 86_400_000;

function locationDto(row: repo.CourierLocationRecord): CourierLocationDto {
  return {
    courier: row.courier,
    level: row.level,
    externalId: row.externalId,
    name: row.name,
    parentId: row.parentId,
    postcode: row.postcode,
    isActive: row.isActive,
    syncedAt: row.syncedAt.toISOString(),
  };
}

export async function listLocations(
  query: z.output<typeof courierLocationListQuerySchema>,
): Promise<{ rows: CourierLocationDto[]; total: number }> {
  const { limit, offset } = pageWindow(query);
  const { rows, total } = await repo.listLocations(db, {
    courier: query.courier,
    level: query.level,
    parentId: query.parentId,
    q: query.q ? likePattern(query.q) : undefined,
    direction: query.sort.direction,
    limit,
    offset,
  });
  return { rows: rows.map(locationDto), total };
}

/** Replaces the courier's list: new and changed rows are written, missing ones switched off. */
async function storeList(
  context: AuthedContext,
  courier: CourierProvider,
  rows: readonly CourierLocationRow[],
  action: "courier_locations.synced" | "courier_locations.imported",
): Promise<CourierLocationSyncResultDto> {
  const syncedAt = new Date();
  return db.transaction(async (tx) => {
    const before = new Map(
      (await repo.allLocations(tx, courier)).map((row) => [`${row.level}|${row.externalId}`, row]),
    );
    const changed = (row: CourierLocationRow) => {
      const old = before.get(`${row.level}|${row.externalId}`);
      return (
        old !== undefined &&
        (old.name !== row.name ||
          old.parentId !== row.parentId ||
          old.postcode !== row.postcode ||
          !old.isActive)
      );
    };
    const added = rows.filter((row) => !before.has(`${row.level}|${row.externalId}`)).length;
    const updated = rows.filter(changed).length;
    await repo.upsertLocations(
      tx,
      rows.map((row) => ({ ...row, courier, isActive: true, syncedAt })),
    );
    const deactivated = await repo.deactivateStale(tx, courier, syncedAt);
    const result = { courier, added, updated, deactivated };
    await audit.record(tx, context, {
      action,
      entityType: "courier_location",
      entityId: context.actor.id,
      branchId: null,
      after: { ...result, rows: rows.length },
    });
    return result;
  });
}

/** Pulls the courier's location list from its API. */
export async function syncLocations(
  context: AuthedContext,
  courier: CourierProvider,
): Promise<CourierLocationSyncResultDto> {
  const adapter = courierOf(courier);
  if (!adapter) {
    throw conflictError(
      CONFLICT_REASONS.INVALID_STATE,
      `${COURIER_PROVIDER_LABELS[courier]} is not set up on this server`,
    );
  }
  if (!adapter.locations) {
    throw conflictError(
      CONFLICT_REASONS.INVALID_STATE,
      `${COURIER_PROVIDER_LABELS[courier]} has no location list API: import its file instead`,
    );
  }
  let rows: readonly CourierLocationRow[];
  try {
    rows = await adapter.locations();
  } catch (error) {
    logger.warn({ courier }, "courier location list unavailable");
    throw ruleError(
      BUSINESS_RULES.COURIER_UNAVAILABLE,
      `${COURIER_PROVIDER_LABELS[courier]} did not send its location list`,
      { reason: error instanceof Error ? error.message : "unknown" },
    );
  }
  if (rows.length === 0) {
    // An empty answer would switch every location off: treated as a failure, not a list.
    throw ruleError(
      BUSINESS_RULES.COURIER_UNAVAILABLE,
      `${COURIER_PROVIDER_LABELS[courier]} sent an empty location list`,
    );
  }
  return storeList(context, courier, rows, "courier_locations.synced");
}

export async function importLocations(
  context: AuthedContext,
  body: z.output<typeof importCourierLocationsBodySchema>,
): Promise<CourierLocationSyncResultDto> {
  return storeList(context, body.courier, body.rows, "courier_locations.imported");
}

// Mappings ----------------------------------------------------------------------------------

const LEVEL_FIELD: Readonly<Record<CourierLocationLevel, "cityId" | "zoneId" | "areaId">> = {
  city: "cityId",
  zone: "zoneId",
  area: "areaId",
};

const LEVELS: readonly CourierLocationLevel[] = ["city", "zone", "area"];

type Ids = Readonly<Record<"cityId" | "zoneId" | "areaId", string | null>>;

async function namedRefs(database: DbOrTx, courier: CourierProvider, ids: Ids) {
  const named = await repo.locationsByKey(
    database,
    courier,
    [ids.cityId, ids.zoneId, ids.areaId].filter((id): id is string => id !== null),
  );
  const ref = (level: CourierLocationLevel) => {
    const id = ids[LEVEL_FIELD[level]];
    const row = id === null ? undefined : named.get(`${level}|${id}`);
    return id === null ? null : { id, name: row?.name ?? "", isActive: row?.isActive === true };
  };
  return { city: ref("city"), zone: ref("zone"), area: ref("area") };
}

async function mapDto(row: repo.CourierLocationMapRow): Promise<CourierLocationMapDto> {
  const refs = await namedRefs(db, row.courier, row);
  return {
    id: row.id,
    courier: row.courier,
    district: row.district,
    upazila: row.upazila,
    area: row.area,
    city: refs.city,
    zone: refs.zone,
    courierArea: refs.area,
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function listMaps(
  query: z.output<typeof courierLocationMapListQuerySchema>,
): Promise<{ rows: CourierLocationMapDto[]; total: number }> {
  const { limit, offset } = pageWindow(query);
  const column = repo.MAP_SORT[query.sort.field];
  const { rows, total } = await repo.listMaps(db, {
    courier: query.courier,
    q: query.q ? likePattern(query.q) : undefined,
    order: query.sort.direction === "asc" ? asc(column) : desc(column),
    limit,
    offset,
  });
  return { rows: await Promise.all(rows.map(mapDto)), total };
}

/** The chosen ids must be active rows of the courier's list, each inside its parent. */
async function mappingProblems(body: MapBody) {
  const named = await repo.locationsByKey(
    db,
    body.courier,
    [body.cityId, body.zoneId, body.areaId].filter((id): id is string => id !== null),
  );
  const missing = LEVELS.flatMap((level) => {
    const id = body[LEVEL_FIELD[level]];
    const row = id === null ? null : named.get(`${level}|${id}`);
    return id !== null && row?.isActive !== true
      ? [{ path: LEVEL_FIELD[level], message: "Not in the courier's current list" }]
      : [];
  });
  const zone = body.zoneId === null ? undefined : named.get(`zone|${body.zoneId}`);
  const area = body.areaId === null ? undefined : named.get(`area|${body.areaId}`);
  const nesting = [
    ...(body.cityId !== null && zone && zone.parentId !== body.cityId
      ? [{ path: "zoneId", message: "This zone is not in the chosen city" }]
      : []),
    ...(body.zoneId !== null && area && area.parentId !== body.zoneId
      ? [{ path: "areaId", message: "This area is not in the chosen zone" }]
      : []),
  ];
  return [...missing, ...nesting];
}

/** Creates or replaces the mapping of a place. */
export async function saveMap(
  context: AuthedContext,
  body: MapBody,
): Promise<CourierLocationMapDto> {
  const problems = await mappingProblems(body);
  if (problems.length > 0) {
    throw new AppError("VALIDATION_FAILED", "Check the highlighted fields", problems);
  }
  const id = await db.transaction(async (tx) => {
    const before = await repo.findMapOfPlace(tx, body);
    const values = {
      cityId: body.cityId,
      zoneId: body.zoneId,
      areaId: body.areaId,
      updatedBy: context.actor.id,
    };
    const mapId = before?.id ?? newId();
    if (before) {
      await repo.updateMap(tx, before.id, values);
    } else {
      await repo.insertMap(tx, {
        id: mapId,
        courier: body.courier,
        district: body.district,
        upazila: body.upazila,
        area: body.area,
        ...values,
        createdBy: context.actor.id,
      });
    }
    await audit.record(tx, context, {
      action: "courier_location_map.saved",
      entityType: "courier_location_map",
      entityId: mapId,
      branchId: null,
      before,
      after: body,
    });
    return mapId;
  });
  const saved = await repo.findMap(db, id);
  if (!saved) throw notFound("Courier location mapping");
  return mapDto(saved);
}

export async function deleteMap(context: AuthedContext, id: string): Promise<void> {
  const before = await repo.findMap(db, id);
  if (!before) throw notFound("Courier location mapping");
  await db.transaction(async (tx) => {
    await repo.deleteMap(tx, id);
    await audit.record(tx, context, {
      action: "courier_location_map.deleted",
      entityType: "courier_location_map",
      entityId: id,
      branchId: null,
      before,
    });
  });
}

/** An area mapping outranks an upazila's, which outranks the district's. */
const AREA_WEIGHT = 2;
const specificity = (row: repo.CourierLocationMapRow) =>
  (row.area === null ? 0 : AREA_WEIGHT) + (row.upazila === null ? 0 : 1);

/**
 * The courier's ids for a place: each level from the most specific mapping that sets it (an
 * area mapping may set only the area id and take the city from the district's).
 */
export async function resolve(
  database: DbOrTx,
  courier: CourierProvider,
  place: Place,
): Promise<
  CourierLocationResolvedDto & {
    readonly places: Record<CourierLocationLevel, CourierPlace | null>;
  }
> {
  const maps = (await repo.mapsCovering(database, { courier, ...place })).sort(
    (a, b) => specificity(b) - specificity(a),
  );
  const pick = (field: "cityId" | "zoneId" | "areaId") =>
    maps.find((row) => row[field] !== null)?.[field] ?? null;
  const ids = { cityId: pick("cityId"), zoneId: pick("zoneId"), areaId: pick("areaId") };
  const refs = await namedRefs(database, courier, ids);
  const live = (ref: { id: string; name: string; isActive: boolean } | null) =>
    ref?.isActive === true ? { id: ref.id, name: ref.name } : null;
  const places = { city: live(refs.city), zone: live(refs.zone), area: live(refs.area) };
  return {
    courier,
    mapId: maps[0]?.id ?? null,
    ...ids,
    missing: COURIER_LOCATION_NEEDS[courier].filter((level) => places[level] === null),
    places,
  };
}

export async function resolvePlace(
  courier: CourierProvider,
  place: { district: string; upazila?: string | undefined; area?: string | undefined },
): Promise<CourierLocationResolvedDto> {
  const resolved = await resolve(db, courier, {
    district: place.district,
    upazila: place.upazila ?? null,
    area: place.area ?? null,
  });
  return {
    courier: resolved.courier,
    mapId: resolved.mapId,
    cityId: resolved.cityId,
    zoneId: resolved.zoneId,
    areaId: resolved.areaId,
    missing: resolved.missing,
  };
}

/** Places recent courier orders went to that the courier cannot be booked for yet. */
export async function gaps(
  query: z.output<typeof courierLocationGapQuerySchema>,
  now = new Date(),
): Promise<CourierLocationGapDto[]> {
  if (COURIER_LOCATION_NEEDS[query.courier].length === 0) return [];
  const places = await repo.recentPlaces(db, new Date(now.getTime() - query.days * MS_PER_DAY));
  const resolved = await Promise.all(
    places.map(async (place) => ({
      ...place,
      missing: (await resolve(db, query.courier, place)).missing,
    })),
  );
  return resolved.filter((place) => place.missing.length > 0);
}

// Phone risk check (INT-13) -----------------------------------------------------------------

function checkDto(row: repo.CourierRiskCheckRow, cached: boolean): CourierRiskCheckDto {
  return {
    id: row.id,
    provider: row.provider,
    phone: maskPhone(row.phone),
    level: row.level,
    parcels: row.parcels,
    delivered: row.delivered,
    returned: row.returned,
    successBp: row.successBp,
    note: row.note,
    checkedAt: row.checkedAt.toISOString(),
    cached,
  };
}

export function riskCheckOf(row: repo.CourierRiskCheckRow): CourierRiskCheckDto {
  return checkDto(row, false);
}

export async function riskCheckDto(id: string | null): Promise<CourierRiskCheckDto | null> {
  const row = id === null ? null : await repo.findCheck(db, id);
  return row ? checkDto(row, false) : null;
}

/**
 * The phone's delivery record: a recent check is reused (`reuseHours`), else eCourier is asked
 * and the answer kept. Null when the check is off or no courier offers it; throws when the
 * courier does not answer (the booking flow carries on without it).
 */
export async function checkPhone(
  context: AuthedContext,
  input: { branchId: string; phone: string; fresh: boolean },
  now = new Date(),
): Promise<{ row: repo.CourierRiskCheckRow; cached: boolean } | null> {
  const config = await getSetting("online.courierRiskCheck", input.branchId);
  const adapter = phoneRiskCourier();
  if (!adapter?.phoneRecord) return null;
  if (!input.fresh && config.reuseHours > 0) {
    const recent = await repo.latestCheck(
      db,
      input.phone,
      new Date(now.getTime() - config.reuseHours * MS_PER_HOUR),
    );
    if (recent) return { row: recent, cached: true };
  }
  const record = await adapter.phoneRecord(input.phone);
  const graded = courierRiskLevel(record, config);
  const row = {
    id: newId(),
    branchId: input.branchId,
    provider: adapter.name,
    phone: input.phone,
    parcels: record.parcels,
    delivered: record.delivered,
    returned: record.returned,
    successBp: graded.successBp,
    level: graded.level,
    note: record.note,
    checkedBy: context.actor.id,
    checkedAt: now,
  };
  await repo.insertCheck(db, row);
  return { row, cached: false };
}

/** `POST /couriers/risk-checks`: on demand, from the order screen. */
export async function checkPhoneNow(
  context: AuthedContext,
  body: z.output<typeof courierRiskCheckBodySchema>,
): Promise<CourierRiskCheckDto> {
  assertBranchInScope(context, body.branchId);
  let checked: Awaited<ReturnType<typeof checkPhone>>;
  try {
    checked = await checkPhone(context, body);
  } catch {
    throw ruleError(BUSINESS_RULES.COURIER_UNAVAILABLE, "The courier's phone check did not answer");
  }
  if (!checked) {
    throw conflictError(
      CONFLICT_REASONS.INVALID_STATE,
      "No courier with a phone check (eCourier) is set up on this server",
    );
  }
  return checkDto(checked.row, checked.cached);
}

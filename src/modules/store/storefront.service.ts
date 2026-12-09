/**
 * Storefront set-up (ONL-02, ONL-03, ONL-13; D-123): delivery zones and weekly slots per branch,
 * banners and featured products, the public shop details and the customer's account summary.
 * Every change is audited in the transaction that makes it.
 */
import { storeMembership } from "../crm/tiers.service";
import {
  BUSINESS_RULES,
  CONFLICT_REASONS,
  bannerState,
  businessDateOf,
  paisa,
  subtractPaisa,
  type BannerDto,
  type BannerState,
  type CreateBannerBody,
  type CreateDeliverySlotBody,
  type CreateDeliveryZoneBody,
  type DeliverySlotDto,
  type DeliveryZoneDto,
  type FeaturedProductDto,
  type RestrictedClass,
  type StoreAccountDto,
  type StoreBannerDto,
  type StoreInfoDto,
  type StoreProductCardDto,
  type UpdateBannerBody,
  type UpdateDeliverySlotBody,
  type UpdateDeliveryZoneBody,
  showsImagesOnline,
} from "@supershop/shared";
import { db } from "../../db/client";
import { isPgError, PG_ERROR } from "../../db/errors";
import { AppError, conflictError, duplicateError, notFound, ruleError } from "../../lib/errors";
import { newId } from "../../lib/ids";
import { changesOf } from "../../lib/objects";
import type { AuthedContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import * as customersRepository from "../customers/customers.repository";
import * as pointsRepository from "../customers/points.repository";
import * as pointsService from "../customers/points.service";
import {
  attachToOwner,
  detachFromOwner,
  fileRef,
  fileUrl,
  requireFreeFileFor,
} from "../files/files.service";
import { assertBranchInScope, isBranchVisible } from "../inventory/scope";
import { getSetting } from "../org/settings.service";
import { assertOnlineBranch, mediaUrl, productCards } from "./catalog.service";
import * as storeRepository from "./store.repository";
import * as repository from "./storefront.repository";

type Scope = readonly string[] | "all";

function scopeOf(context: AuthedContext): Scope {
  const ids = context.actor.branchIds;
  return ids === "all" ? "all" : [...ids];
}

function assertFresh(updatedAt: Date, ifUnmodifiedSince: string | undefined, what: string): void {
  if (ifUnmodifiedSince && updatedAt.getTime() > Date.parse(ifUnmodifiedSince)) {
    throw conflictError(
      CONFLICT_REASONS.STALE,
      `Someone else changed this ${what}. Reload and try again.`,
    );
  }
}

const timeOf = (value: string): string => value.slice(0, 5);

// ---------------------------------------------------------------------------------------------
// Delivery zones (ONL-03)

function zoneSnapshot(row: repository.ZoneRow) {
  return {
    branchId: row.branchId,
    name: row.name,
    areas: row.areas,
    postcodes: row.postcodes,
    polygon: row.polygon ?? null,
    feePaisa: row.feePaisa,
    minOrderPaisa: row.minOrderPaisa,
    sortOrder: row.sortOrder,
    expressEnabled: row.expressEnabled,
    expressSurchargePaisa: row.expressSurchargePaisa,
    expressMinutes: row.expressMinutes,
    nextDayEnabled: row.nextDayEnabled,
    isActive: row.isActive,
  };
}

async function zoneDtos(rows: readonly repository.ZoneRow[]): Promise<DeliveryZoneDto[]> {
  const [branchMap, open] = await Promise.all([
    repository.branchRows(
      db,
      rows.map((row) => row.branchId),
    ),
    repository.openOrdersByZone(
      db,
      rows.map((row) => row.id),
    ),
  ]);
  return rows.map((row) => ({
    id: row.id,
    branch: branchMap.get(row.branchId) ?? { id: row.branchId, code: "", name: "" },
    name: row.name,
    areas: row.areas,
    postcodes: row.postcodes,
    polygon: row.polygon ?? null,
    feePaisa: row.feePaisa,
    minOrderPaisa: row.minOrderPaisa,
    sortOrder: row.sortOrder,
    expressEnabled: row.expressEnabled,
    expressSurchargePaisa: row.expressSurchargePaisa,
    expressMinutes: row.expressMinutes,
    nextDayEnabled: row.nextDayEnabled,
    isActive: row.isActive,
    openOrders: open.get(row.id) ?? 0,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  }));
}

async function zoneDto(row: repository.ZoneRow): Promise<DeliveryZoneDto> {
  const [dto] = await zoneDtos([row]);
  if (!dto) throw notFound("Delivery zone");
  return dto;
}

/** A zone the actor may see; 404 for others (docs/06 §3, check 3). */
async function visibleZone(context: AuthedContext, id: string): Promise<repository.ZoneRow> {
  const row = await repository.findZone(db, id);
  if (!row || !isBranchVisible(context, row.branchId)) throw notFound("Delivery zone");
  return row;
}

export async function listZones(
  context: AuthedContext,
  query: { branchId?: string | undefined; isActive?: boolean | undefined },
): Promise<DeliveryZoneDto[]> {
  if (query.branchId) assertBranchInScope(context, query.branchId);
  const rows = await repository.listZones(db, {
    scope: scopeOf(context),
    ...(query.branchId ? { branchId: query.branchId } : {}),
    ...(query.isActive === undefined ? {} : { isActive: query.isActive }),
  });
  return zoneDtos(rows);
}

export async function getZone(context: AuthedContext, id: string): Promise<DeliveryZoneDto> {
  return zoneDto(await visibleZone(context, id));
}

function mapZoneUnique(error: unknown): never {
  if (isPgError(error, PG_ERROR.UNIQUE_VIOLATION, "delivery_zones_branch_name_uq")) {
    throw duplicateError("name", "This branch already has a zone with this name");
  }
  throw error;
}

const trimmed = (values: readonly string[]): string[] => values.map((value) => value.trim());

export async function createZone(
  context: AuthedContext,
  body: CreateDeliveryZoneBody,
): Promise<{ zone: DeliveryZoneDto; created: boolean }> {
  assertBranchInScope(context, body.branchId);
  const id = body.id ?? newId();
  const existing = await repository.findZone(db, id);
  if (existing) {
    if (existing.branchId !== body.branchId || existing.name !== body.name) {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "A different zone already has this id");
    }
    return { zone: await zoneDto(existing), created: false };
  }
  if (await repository.isZoneNameTaken(db, body.branchId, body.name)) {
    throw duplicateError("name", "This branch already has a zone with this name");
  }
  try {
    const row = await db.transaction(async (tx) => {
      const now = new Date();
      const created = await repository.insertZone(tx, {
        id,
        branchId: body.branchId,
        name: body.name,
        areas: trimmed(body.areas),
        postcodes: body.postcodes,
        polygon: body.polygon,
        feePaisa: body.feePaisa,
        minOrderPaisa: body.minOrderPaisa,
        sortOrder: body.sortOrder,
        expressEnabled: body.expressEnabled,
        expressSurchargePaisa: body.expressSurchargePaisa,
        expressMinutes: body.expressMinutes,
        nextDayEnabled: body.nextDayEnabled,
        createdAt: now,
        updatedAt: now,
        createdBy: context.actor.id,
        updatedBy: context.actor.id,
      });
      await audit.record(tx, context, {
        action: "delivery_zone.created",
        entityType: "delivery_zone",
        entityId: created.id,
        branchId: created.branchId,
        after: zoneSnapshot(created),
      });
      return created;
    });
    return { zone: await zoneDto(row), created: true };
  } catch (error) {
    return mapZoneUnique(error);
  }
}

/** Fee and minimum changes apply to orders placed from now on; placed orders keep theirs. */
export async function updateZone(
  context: AuthedContext,
  id: string,
  body: UpdateDeliveryZoneBody,
): Promise<DeliveryZoneDto> {
  await visibleZone(context, id);
  const changes = changesOf(body);
  try {
    const row = await db.transaction(async (tx) => {
      const current = await repository.lockZone(tx, id);
      if (!current) throw notFound("Delivery zone");
      assertBranchInScope(context, current.branchId);
      assertFresh(current.updatedAt, body.ifUnmodifiedSince, "zone");
      const areas = changes.areas ? trimmed(changes.areas) : current.areas;
      const postcodes = changes.postcodes ?? current.postcodes;
      const polygon = changes.polygon === undefined ? current.polygon : changes.polygon;
      if (areas.length + postcodes.length === 0 && !polygon) {
        throw new AppError("VALIDATION_FAILED", "Check the highlighted fields", [
          { path: "areas", message: "List at least one area or postcode, or draw the zone" },
        ]);
      }
      if (
        changes.name &&
        (await repository.isZoneNameTaken(tx, current.branchId, changes.name, current.id))
      ) {
        throw duplicateError("name", "This branch already has a zone with this name");
      }
      const updated = await repository.updateZone(tx, id, {
        ...changes,
        areas,
        postcodes,
        updatedAt: new Date(),
        updatedBy: context.actor.id,
      });
      await audit.record(tx, context, {
        action: "delivery_zone.updated",
        entityType: "delivery_zone",
        entityId: id,
        branchId: current.branchId,
        before: zoneSnapshot(current),
        after: zoneSnapshot(updated),
      });
      return updated;
    });
    return zoneDto(row);
  } catch (error) {
    return mapZoneUnique(error);
  }
}

/** Deactivating stops new orders to the zone; orders already placed are still delivered. */
export async function setZoneActive(
  context: AuthedContext,
  id: string,
  active: boolean,
  reason: string | null,
): Promise<DeliveryZoneDto> {
  await visibleZone(context, id);
  const row = await db.transaction(async (tx) => {
    const current = await repository.lockZone(tx, id);
    if (!current) throw notFound("Delivery zone");
    assertBranchInScope(context, current.branchId);
    if (current.isActive === active) return current;
    const updated = await repository.updateZone(tx, id, {
      isActive: active,
      updatedAt: new Date(),
      updatedBy: context.actor.id,
    });
    await audit.record(tx, context, {
      action: active ? "delivery_zone.activated" : "delivery_zone.deactivated",
      entityType: "delivery_zone",
      entityId: id,
      branchId: current.branchId,
      before: { isActive: current.isActive },
      after: { isActive: active },
      reason,
    });
    return updated;
  });
  return zoneDto(row);
}

// ---------------------------------------------------------------------------------------------
// Delivery slots (ONL-02, ONL-20)

function slotSnapshot(row: repository.SlotRow) {
  return {
    branchId: row.branchId,
    weekday: row.weekday,
    startTime: timeOf(row.startTime),
    endTime: timeOf(row.endTime),
    capacity: row.capacity,
    cutoffMinutes: row.cutoffMinutes,
    isActive: row.isActive,
  };
}

async function slotDtos(rows: readonly repository.SlotRow[]): Promise<DeliverySlotDto[]> {
  const [branchMap, open] = await Promise.all([
    repository.branchRows(
      db,
      rows.map((row) => row.branchId),
    ),
    repository.openOrdersBySlot(
      db,
      rows.map((row) => row.id),
      businessDateOf(new Date()),
    ),
  ]);
  return rows.map((row) => ({
    id: row.id,
    branch: branchMap.get(row.branchId) ?? { id: row.branchId, code: "", name: "" },
    weekday: row.weekday,
    startTime: timeOf(row.startTime),
    endTime: timeOf(row.endTime),
    capacity: row.capacity,
    cutoffMinutes: row.cutoffMinutes,
    isActive: row.isActive,
    openOrders: open.get(row.id) ?? 0,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  }));
}

async function slotDto(row: repository.SlotRow): Promise<DeliverySlotDto> {
  const [dto] = await slotDtos([row]);
  if (!dto) throw notFound("Delivery slot");
  return dto;
}

async function visibleSlot(context: AuthedContext, id: string): Promise<repository.SlotRow> {
  const row = await repository.findSlot(db, id);
  if (!row || !isBranchVisible(context, row.branchId)) throw notFound("Delivery slot");
  return row;
}

export async function listSlots(
  context: AuthedContext,
  query: { branchId?: string | undefined; isActive?: boolean | undefined },
): Promise<DeliverySlotDto[]> {
  if (query.branchId) assertBranchInScope(context, query.branchId);
  const rows = await repository.listSlots(db, {
    scope: scopeOf(context),
    ...(query.branchId ? { branchId: query.branchId } : {}),
    ...(query.isActive === undefined ? {} : { isActive: query.isActive }),
  });
  return slotDtos(rows);
}

export async function getSlot(context: AuthedContext, id: string): Promise<DeliverySlotDto> {
  return slotDto(await visibleSlot(context, id));
}

function slotTaken(): never {
  throw duplicateError("startTime", "This branch already has a slot starting then on that day");
}

function mapSlotUnique(error: unknown): never {
  if (isPgError(error, PG_ERROR.UNIQUE_VIOLATION, "delivery_slots_window_uq")) slotTaken();
  throw error;
}

export async function createSlot(
  context: AuthedContext,
  body: CreateDeliverySlotBody,
): Promise<{ slot: DeliverySlotDto; created: boolean }> {
  assertBranchInScope(context, body.branchId);
  const id = body.id ?? newId();
  const existing = await repository.findSlot(db, id);
  if (existing) {
    if (
      existing.branchId !== body.branchId ||
      existing.weekday !== body.weekday ||
      timeOf(existing.startTime) !== body.startTime
    ) {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "A different slot already has this id");
    }
    return { slot: await slotDto(existing), created: false };
  }
  if (await repository.isSlotWindowTaken(db, body.branchId, body.weekday, body.startTime)) {
    slotTaken();
  }
  try {
    const row = await db.transaction(async (tx) => {
      const now = new Date();
      const created = await repository.insertSlot(tx, {
        id,
        branchId: body.branchId,
        weekday: body.weekday,
        startTime: body.startTime,
        endTime: body.endTime,
        capacity: body.capacity,
        cutoffMinutes: body.cutoffMinutes,
        createdAt: now,
        updatedAt: now,
        createdBy: context.actor.id,
        updatedBy: context.actor.id,
      });
      await audit.record(tx, context, {
        action: "delivery_slot.created",
        entityType: "delivery_slot",
        entityId: created.id,
        branchId: created.branchId,
        after: slotSnapshot(created),
      });
      return created;
    });
    return { slot: await slotDto(row), created: true };
  } catch (error) {
    return mapSlotUnique(error);
  }
}

/**
 * Capacity and cut-off can always change (a lower capacity only stops new bookings). The
 * window cannot move while open orders are booked into it from today on (D-123).
 */
export async function updateSlot(
  context: AuthedContext,
  id: string,
  body: UpdateDeliverySlotBody,
): Promise<DeliverySlotDto> {
  await visibleSlot(context, id);
  const changes = changesOf(body);
  try {
    const row = await db.transaction(async (tx) => {
      const current = await repository.lockSlot(tx, id);
      if (!current) throw notFound("Delivery slot");
      assertBranchInScope(context, current.branchId);
      assertFresh(current.updatedAt, body.ifUnmodifiedSince, "slot");
      const next = {
        weekday: changes.weekday ?? current.weekday,
        startTime: changes.startTime ?? timeOf(current.startTime),
        endTime: changes.endTime ?? timeOf(current.endTime),
      };
      const windowMoves =
        next.weekday !== current.weekday ||
        next.startTime !== timeOf(current.startTime) ||
        next.endTime !== timeOf(current.endTime);
      if (windowMoves) {
        if (next.endTime <= next.startTime) {
          throw new AppError("VALIDATION_FAILED", "Check the highlighted fields", [
            { path: "endTime", message: "The slot must end after it starts" },
          ]);
        }
        const open =
          (await repository.openOrdersBySlot(tx, [id], businessDateOf(new Date()))).get(id) ?? 0;
        if (open > 0) {
          throw ruleError(
            BUSINESS_RULES.DELIVERY_SLOT_BOOKED,
            `${open} open order(s) are booked into this slot. Add a new slot and deactivate this one instead.`,
            { openOrders: open },
          );
        }
        if (
          await repository.isSlotWindowTaken(
            tx,
            current.branchId,
            next.weekday,
            next.startTime,
            current.id,
          )
        ) {
          slotTaken();
        }
      }
      const updated = await repository.updateSlot(tx, id, {
        ...changes,
        updatedAt: new Date(),
        updatedBy: context.actor.id,
      });
      await audit.record(tx, context, {
        action: "delivery_slot.updated",
        entityType: "delivery_slot",
        entityId: id,
        branchId: current.branchId,
        before: slotSnapshot(current),
        after: slotSnapshot(updated),
      });
      return updated;
    });
    return slotDto(row);
  } catch (error) {
    return mapSlotUnique(error);
  }
}

/** Deactivating stops new bookings; orders already booked keep their slot. */
export async function setSlotActive(
  context: AuthedContext,
  id: string,
  active: boolean,
  reason: string | null,
): Promise<DeliverySlotDto> {
  await visibleSlot(context, id);
  const row = await db.transaction(async (tx) => {
    const current = await repository.lockSlot(tx, id);
    if (!current) throw notFound("Delivery slot");
    assertBranchInScope(context, current.branchId);
    if (current.isActive === active) return current;
    const updated = await repository.updateSlot(tx, id, {
      isActive: active,
      updatedAt: new Date(),
      updatedBy: context.actor.id,
    });
    await audit.record(tx, context, {
      action: active ? "delivery_slot.activated" : "delivery_slot.deactivated",
      entityType: "delivery_slot",
      entityId: id,
      branchId: current.branchId,
      before: { isActive: current.isActive },
      after: { isActive: active },
      reason,
    });
    return updated;
  });
  return slotDto(row);
}

// ---------------------------------------------------------------------------------------------
// Banners (ONL-13) — business-wide

const BANNER_OWNER = "banner";

function bannerSnapshot(row: repository.BannerRow) {
  return {
    title: row.title,
    imageFileId: row.imageFileId,
    link: row.link,
    placement: row.placement,
    sortOrder: row.sortOrder,
    startsAt: row.startsAt?.toISOString() ?? null,
    endsAt: row.endsAt?.toISOString() ?? null,
    isActive: row.isActive,
  };
}

function bannerDto(
  row: repository.BannerRow & { storageKey: string; visibility: "public" | "private" },
  now: Date,
): BannerDto {
  const startsAt = row.startsAt?.toISOString() ?? null;
  const endsAt = row.endsAt?.toISOString() ?? null;
  return {
    id: row.id,
    title: row.title,
    image: {
      id: row.imageFileId,
      url: fileUrl({ id: row.imageFileId, storageKey: row.storageKey, visibility: row.visibility }),
    },
    link: row.link,
    placement: row.placement,
    sortOrder: row.sortOrder,
    startsAt,
    endsAt,
    isActive: row.isActive,
    state: bannerState({ isActive: row.isActive, startsAt, endsAt }, now),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function listBanners(query: {
  placement?: repository.BannerRow["placement"] | undefined;
  state?: BannerState | undefined;
}): Promise<BannerDto[]> {
  const now = new Date();
  const rows = await repository.listBanners(db, query.placement);
  const dtos = rows.map((row) => bannerDto(row, now));
  return query.state ? dtos.filter((dto) => dto.state === query.state) : dtos;
}

export async function getBanner(id: string): Promise<BannerDto> {
  const now = new Date();
  const row = (await repository.listBanners(db, undefined)).find((banner) => banner.id === id);
  if (!row) throw notFound("Banner");
  return bannerDto(row, now);
}

export async function createBanner(
  context: AuthedContext,
  body: CreateBannerBody,
): Promise<{ banner: BannerDto; created: boolean }> {
  const id = body.id ?? newId();
  const existing = await repository.findBanner(db, id);
  if (existing) {
    if (existing.title !== body.title || existing.imageFileId !== body.imageFileId) {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "A different banner already has this id");
    }
    return { banner: await getBanner(id), created: false };
  }
  await requireFreeFileFor(body.imageFileId, "banner_image", "imageFileId", {
    type: BANNER_OWNER,
    id,
  });
  await db.transaction(async (tx) => {
    const now = new Date();
    const row = await repository.insertBanner(tx, {
      id,
      title: body.title,
      imageFileId: body.imageFileId,
      link: body.link,
      placement: body.placement,
      sortOrder: body.sortOrder,
      startsAt: body.startsAt ? new Date(body.startsAt) : null,
      endsAt: body.endsAt ? new Date(body.endsAt) : null,
      createdAt: now,
      updatedAt: now,
      createdBy: context.actor.id,
      updatedBy: context.actor.id,
    });
    await attachToOwner(tx, body.imageFileId, BANNER_OWNER, id);
    await audit.record(tx, context, {
      action: "banner.created",
      entityType: "banner",
      entityId: id,
      branchId: null,
      after: bannerSnapshot(row),
    });
  });
  return { banner: await getBanner(id), created: true };
}

export async function updateBanner(
  context: AuthedContext,
  id: string,
  body: UpdateBannerBody,
): Promise<BannerDto> {
  if (!(await repository.findBanner(db, id))) throw notFound("Banner");
  const changes = changesOf(body);
  if (changes.imageFileId) {
    await requireFreeFileFor(changes.imageFileId, "banner_image", "imageFileId", {
      type: BANNER_OWNER,
      id,
    });
  }
  await db.transaction(async (tx) => {
    const current = await repository.lockBanner(tx, id);
    if (!current) throw notFound("Banner");
    assertFresh(current.updatedAt, body.ifUnmodifiedSince, "banner");
    const startsAt =
      changes.startsAt === undefined
        ? current.startsAt
        : changes.startsAt === null
          ? null
          : new Date(changes.startsAt);
    const endsAt =
      changes.endsAt === undefined
        ? current.endsAt
        : changes.endsAt === null
          ? null
          : new Date(changes.endsAt);
    if (startsAt && endsAt && endsAt <= startsAt) {
      throw new AppError("VALIDATION_FAILED", "Check the highlighted fields", [
        { path: "endsAt", message: "The banner must end after it starts" },
      ]);
    }
    const updated = await repository.updateBanner(tx, id, {
      ...(changes.title === undefined ? {} : { title: changes.title }),
      ...(changes.imageFileId === undefined ? {} : { imageFileId: changes.imageFileId }),
      ...(changes.link === undefined ? {} : { link: changes.link }),
      ...(changes.placement === undefined ? {} : { placement: changes.placement }),
      ...(changes.sortOrder === undefined ? {} : { sortOrder: changes.sortOrder }),
      startsAt,
      endsAt,
      updatedAt: new Date(),
      updatedBy: context.actor.id,
    });
    if (changes.imageFileId && changes.imageFileId !== current.imageFileId) {
      await detachFromOwner(tx, current.imageFileId, BANNER_OWNER, id);
      await attachToOwner(tx, changes.imageFileId, BANNER_OWNER, id);
    }
    await audit.record(tx, context, {
      action: "banner.updated",
      entityType: "banner",
      entityId: id,
      branchId: null,
      before: bannerSnapshot(current),
      after: bannerSnapshot(updated),
    });
  });
  return getBanner(id);
}

export async function setBannerActive(
  context: AuthedContext,
  id: string,
  active: boolean,
): Promise<BannerDto> {
  await db.transaction(async (tx) => {
    const current = await repository.lockBanner(tx, id);
    if (!current) throw notFound("Banner");
    if (current.isActive === active) return;
    await repository.updateBanner(tx, id, {
      isActive: active,
      updatedAt: new Date(),
      updatedBy: context.actor.id,
    });
    await audit.record(tx, context, {
      action: active ? "banner.activated" : "banner.deactivated",
      entityType: "banner",
      entityId: id,
      branchId: null,
      before: { isActive: current.isActive },
      after: { isActive: active },
    });
  });
  return getBanner(id);
}

/** Banners are content, not documents: they may be deleted (the audit row keeps what it was). */
export async function deleteBanner(context: AuthedContext, id: string): Promise<void> {
  await db.transaction(async (tx) => {
    const current = await repository.lockBanner(tx, id);
    if (!current) throw notFound("Banner");
    await repository.deleteBanner(tx, id);
    await detachFromOwner(tx, current.imageFileId, BANNER_OWNER, id);
    await audit.record(tx, context, {
      action: "banner.deleted",
      entityType: "banner",
      entityId: id,
      branchId: null,
      before: bannerSnapshot(current),
    });
  });
}

// ---------------------------------------------------------------------------------------------
// Featured products (ONL-13) — business-wide

export async function listFeatured(): Promise<FeaturedProductDto[]> {
  const rows = await repository.featured(db);
  return rows.map((row) => ({
    productId: row.product_id,
    name: row.name,
    slug: row.slug,
    imageUrl: showsImagesOnline(row.restricted_class as RestrictedClass | null)
      ? mediaUrl(row.image_key)
      : null,
    sortOrder: row.sort_order,
    shownOnline: row.status === "active" && row.is_online,
  }));
}

export async function putFeatured(
  context: AuthedContext,
  productIds: readonly string[],
): Promise<FeaturedProductDto[]> {
  const online = await repository.onlineProductIds(db, productIds);
  const missing = productIds.filter((id) => !online.has(id));
  if (missing.length > 0) {
    throw ruleError(
      BUSINESS_RULES.PRODUCT_NOT_ONLINE,
      "Only active products sold online can be featured",
      { productIds: missing },
    );
  }
  const before = (await repository.featured(db)).map((row) => row.product_id);
  await db.transaction(async (tx) => {
    await repository.replaceFeatured(tx, productIds, context.actor.id);
    await audit.record(tx, context, {
      action: "featured_products.updated",
      entityType: "featured_products",
      entityId: null,
      branchId: null,
      before: { productIds: before },
      after: { productIds },
    });
  });
  return listFeatured();
}

// ---------------------------------------------------------------------------------------------
// Public storefront

/** The shop and, ONL-34, its legal identity and published terms. */
export async function storeInfo(): Promise<StoreInfoDto> {
  const [row, refundPolicy, returnPolicy, deliveryTerms] = await Promise.all([
    repository.businessInfo(db),
    getSetting("online.refundPolicy"),
    getSetting("online.returnPolicy"),
    getSetting("online.deliveryTerms"),
  ]);
  const terms = { refundPolicy, returnPolicy, deliveryTerms };
  if (!row) {
    return {
      name: "SuperShop",
      logoUrl: null,
      address: null,
      phone: null,
      email: null,
      website: null,
      legal: {
        legalName: null,
        tradeLicenceNo: null,
        vatRegistered: false,
        bin: null,
        tin: null,
        dbid: null,
        ...terms,
      },
    };
  }
  const logo = await fileRef(row.logoFileId);
  return {
    name: row.name,
    logoUrl: logo?.url ?? null,
    address: row.address,
    phone: row.phone,
    email: row.email,
    website: row.website,
    legal: {
      legalName: row.legalName,
      tradeLicenceNo: row.tradeLicenceNo,
      vatRegistered: row.vatRegistered,
      bin: row.vatRegistered ? row.bin : null,
      tin: row.tin,
      dbid: row.dbid,
      ...terms,
    },
  };
}

export async function storeBanners(
  placement: repository.BannerRow["placement"],
): Promise<StoreBannerDto[]> {
  const rows = await repository.liveBanners(db, placement, new Date());
  return rows.map((row) => ({
    id: row.id,
    title: row.title,
    imageUrl: `/api/v1/media/${row.storageKey}`,
    link: row.link,
    placement,
  }));
}

/** Featured products as cards with the branch's price, offers and stock; unsold ones skipped. */
export async function storeFeatured(branchId: string): Promise<StoreProductCardDto[]> {
  await assertOnlineBranch(branchId);
  const ids = (await repository.featured(db))
    .filter((row) => row.status === "active" && row.is_online)
    .map((row) => row.product_id);
  return productCards(branchId, ids);
}

/**
 * APP-01 (D-263): the customer sets their own name. It changes the customer record staff see and
 * the sign-in's display name, with an audit row.
 */
export async function renameSelf(context: AuthedContext, name: string): Promise<StoreAccountDto> {
  const customerId = await storeRepository.customerIdOfUser(db, context.actor.id);
  if (!customerId) throw notFound("Customer");
  await db.transaction(async (tx) => {
    const current = await customersRepository.findCustomer(tx, customerId);
    if (!current) throw notFound("Customer");
    if (current.name === name) return;
    const now = new Date();
    await customersRepository.updateCustomer(tx, customerId, {
      name,
      updatedAt: now,
      updatedBy: context.actor.id,
    });
    await storeRepository.renameUser(tx, context.actor.id, name);
    await audit.record(tx, context, {
      action: "customer.updated",
      entityType: "customer",
      entityId: customerId,
      before: { name: current.name },
      after: { name },
      reason: "Changed by the customer in the app",
    });
  });
  return storeAccount(context);
}

export async function storeAccount(context: AuthedContext): Promise<StoreAccountDto> {
  const customerId = await storeRepository.customerIdOfUser(db, context.actor.id);
  const customer = customerId ? await customersRepository.findCustomer(db, customerId) : undefined;
  if (!customerId || !customer) throw notFound("Customer");
  const [enabled, redeemValuePaisa, minRedeemPoints, balance, soon, credit, membership] =
    await Promise.all([
      getSetting("loyalty.enabled"),
      getSetting("loyalty.redeemValuePaisa"),
      getSetting("loyalty.minRedeemPoints"),
      pointsRepository.balanceOf(db, customerId),
      pointsService.expiringSoon(customerId),
      repository.creditAccountOf(db, customerId),
      storeMembership(customerId),
    ]);
  const onlineCredit = credit?.allowedChannels.includes("online") ? credit : undefined;
  return {
    customer: {
      id: customer.id,
      code: customer.code,
      name: customer.name,
      phone: customer.phone,
    },
    points: {
      enabled,
      balance,
      expiringSoon: Math.min(balance, soon.points),
      nextExpiryOn: soon.nextExpiryOn,
      redeemValuePaisa,
      minRedeemPoints,
    },
    credit: onlineCredit
      ? {
          onHold: onlineCredit.status !== "active",
          limitPaisa: onlineCredit.limitPaisa,
          balancePaisa: onlineCredit.balancePaisa,
          availablePaisa: Math.max(
            0,
            subtractPaisa(paisa(onlineCredit.limitPaisa), paisa(onlineCredit.balancePaisa)),
          ),
        }
      : null,
    membership,
  };
}

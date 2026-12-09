/**
 * ADS-01 (D-224): supplier ad bookings, and sponsored products in the storefront and app.
 *
 * A booking is drafted (numbered at once), changed while a draft, then confirmed or cancelled.
 * Confirming a display booking (customer displays or in-store screens) makes an active playlist
 * that plays its pictures at its branches (or every branch) for its dates, with its priority; the
 * pictures keep their ids as the playlist's images, so plays name them. Cancelling switches the
 * playlist off. The playlist is changed only through its booking.
 *
 * Sponsored products: the store asks for the sponsored products of a page (search, category or
 * home) at a branch. Live bookings for that place compete by priority, then the one shown least;
 * a per-thousand booking stops once its budget's views are served. The server counts a view
 * (`ad_events`) for each product it serves and returns the view's id; a tap counts only against a
 * served view, once, within a day of it.
 *
 * Someone limited to some branches sees bookings booked by, or running at, their branches; making
 * one that runs at every branch needs someone who sees every branch.
 */
import {
  CONFLICT_REASONS,
  adBookingIssues,
  adUnitsWithinBudget,
  businessDateOf,
  paisa,
  type AdBookingDto,
  type CreateAdBookingBody,
  type RecordAdClicksResultDto,
  type SponsoredSlot,
  type StoreSponsoredItemDto,
  type UpdateAdBookingBody,
  type adBookingListQuerySchema,
  type cancelAdBookingBodySchema,
  type confirmAdBookingBodySchema,
  type recordAdClicksBodySchema,
  type storeSponsoredQuerySchema,
} from "@supershop/shared";
import { createHmac } from "node:crypto";
import { and, asc, desc, eq, type SQL } from "drizzle-orm";
import type { z } from "zod";
import { env } from "../../config/env";
import { db, type DbOrTx, type Tx } from "../../db/client";
import { adBookings } from "../../db/schema";
import { AppError, conflictError, duplicateError, forbidden, notFound } from "../../lib/errors";
import { newId } from "../../lib/ids";
import { pageWindow } from "../../lib/pagination";
import type { AuthedContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import { assertFresh } from "../catalog/common";
import { fileUrl, requireFileFor } from "../files/files.service";
import { assertBranchInScope, branchRefs } from "../inventory/scope";
import { issueNumber } from "../org/number-series.service";
import { getSetting } from "../org/settings.service";
import { fieldError, userRefs } from "../purchasing/common";
import * as catalog from "../store/catalog.service";
import { requireActiveSupplier } from "../suppliers/suppliers.service";
import * as repository from "./ad-bookings.repository";
import type { BookingListRow, BookingRow } from "./ad-bookings.repository";
import * as displayRepository from "./display-ads.repository";

/** Every ISO weekday: a booked playlist plays all day, every day of its dates. */
const DAYS_PER_WEEK = 7;
const EVERY_DAY = Array.from({ length: DAYS_PER_WEEK }, (_, index) => index + 1);
/** A tap counts within a day of its view. */
const CLICK_WINDOW_MS = 86_400_000;
const MINUTE_MS = 60_000;
/** A device's clock may run a little off. */
const CLOCK_SKEW_MS = 600_000;

type BookingShape = Omit<CreateAdBookingBody, "id" | "supplierId">;

function today(now = new Date()): string {
  return businessDateOf(now);
}

function isLive(row: Pick<BookingRow, "status" | "startsOn" | "endsOn">, date: string): boolean {
  return row.status === "confirmed" && row.startsOn <= date && row.endsOn >= date;
}

async function dtos(database: DbOrTx, rows: readonly BookingListRow[]): Promise<AdBookingDto[]> {
  const ids = rows.map((row) => row.id);
  const [branchRows, creatives, productRows, users] = await Promise.all([
    repository.branchesOf(database, ids),
    repository.creativesOf(database, ids),
    repository.productsOf(database, ids),
    userRefs(
      database,
      rows.flatMap((row) => [row.createdBy, row.confirmedBy]),
    ),
  ]);
  const branches = await branchRefs(database, [
    ...rows.map((row) => row.branchId),
    ...branchRows.map((row) => row.branchId),
  ]);
  const date = today();
  return rows.map((row) => {
    const branch = branches.get(row.branchId);
    if (!branch) throw notFound("Branch");
    return {
      id: row.id,
      number: row.number,
      supplier: { id: row.supplierId, name: row.supplierName },
      branch,
      name: row.name,
      placement: row.placement,
      status: row.status,
      live: isLive(row, date),
      startsOn: row.startsOn,
      endsOn: row.endsOn,
      branches: branchRows
        .filter((entry) => entry.bookingId === row.id)
        .flatMap((entry) => {
          const ref = branches.get(entry.branchId);
          return ref ? [ref] : [];
        })
        .sort((a, b) => a.name.localeCompare(b.name)),
      pricing: row.pricing,
      amountPaisa: row.amountPaisa,
      ratePerThousandPaisa: row.ratePerThousandPaisa,
      guaranteedUnits: row.guaranteedUnits,
      priority: row.priority,
      creatives: creatives
        .filter((creative) => creative.bookingId === row.id)
        .map((creative) => ({
          id: creative.id,
          file: { id: creative.file.id, url: fileUrl(creative.file) },
          durationSeconds: creative.durationSeconds,
          title: creative.title,
        })),
      products: productRows
        .filter((product) => product.bookingId === row.id)
        .map((product) => ({ id: product.productId, name: product.name })),
      slots: row.slots,
      keywords: row.keywords,
      playlistId: row.playlistId,
      note: row.note,
      createdBy: users(row.createdBy),
      createdAt: row.createdAt.toISOString(),
      confirmedBy: users(row.confirmedBy),
      confirmedAt: row.confirmedAt?.toISOString() ?? null,
      cancelledAt: row.cancelledAt?.toISOString() ?? null,
      cancelReason: row.cancelReason,
      updatedAt: row.updatedAt.toISOString(),
    };
  });
}

function scopeCondition(context: AuthedContext): SQL | undefined {
  const scope = context.actor.branchIds;
  return scope === "all" ? undefined : repository.touchesBranches([...scope]);
}

async function isVisible(
  context: AuthedContext,
  database: DbOrTx,
  row: BookingRow,
): Promise<boolean> {
  const scope = context.actor.branchIds;
  if (scope === "all" || scope.has(row.branchId)) return true;
  const runs = await repository.branchesOf(database, [row.id]);
  return runs.length === 0 || runs.some((entry) => scope.has(entry.branchId));
}

async function visible(
  context: AuthedContext,
  database: DbOrTx,
  row: BookingRow | undefined,
): Promise<BookingRow> {
  if (!row || !(await isVisible(context, database, row))) throw notFound("Ad booking");
  return row;
}

/** ADS-02: a booking the caller may see (404 otherwise), for its proof of play and bills. */
export async function findVisible(
  context: AuthedContext,
  database: DbOrTx,
  id: string,
): Promise<BookingRow> {
  return visible(context, database, await repository.findBooking(database, id));
}

export async function get(context: AuthedContext, id: string): Promise<AdBookingDto> {
  const row = await repository.findListRow(db, id);
  await visible(context, db, row);
  const [dto] = row ? await dtos(db, [row]) : [];
  if (!dto) throw notFound("Ad booking");
  return dto;
}

const SORT_COLUMNS = {
  startsOn: adBookings.startsOn,
  createdAt: adBookings.createdAt,
  number: adBookings.number,
} as const;

export async function list(
  context: AuthedContext,
  query: z.output<typeof adBookingListQuerySchema>,
): Promise<{ rows: AdBookingDto[]; total: number }> {
  if (query.branchId) assertBranchInScope(context, query.branchId);
  const date = today();
  const liveFilter: Record<"true" | "false", SQL | undefined> = {
    true: repository.liveOn(date),
    false: undefined,
  };
  const where = and(
    scopeCondition(context),
    query.supplierId ? eq(adBookings.supplierId, query.supplierId) : undefined,
    query.placement ? eq(adBookings.placement, query.placement) : undefined,
    query.status ? eq(adBookings.status, query.status) : undefined,
    query.branchId ? repository.runsAt(query.branchId) : undefined,
    query.live ? liveFilter[query.live] : undefined,
    query.q ? repository.matchesText(query.q) : undefined,
  );
  const direction = query.sort.direction === "asc" ? asc : desc;
  const result = await repository.listBookings(
    db,
    where,
    direction(SORT_COLUMNS[query.sort.field]),
    pageWindow(query),
  );
  return { rows: await dtos(db, result.rows), total: result.total };
}

/** Running a booking at a branch needs that branch; at every branch, every branch. */
function assertCanRun(context: AuthedContext, booking: BookingShape): void {
  assertBranchInScope(context, booking.branchId);
  if (booking.branchIds.length === 0 && context.actor.branchIds !== "all") {
    throw forbidden("Only someone who sees every branch can book an ad at every branch");
  }
  booking.branchIds.forEach((branchId) => assertBranchInScope(context, branchId));
}

function assertConsistent(booking: BookingShape): void {
  const issues = adBookingIssues(booking);
  if (issues.length > 0) {
    throw new AppError("VALIDATION_FAILED", "Check the highlighted fields", [...issues]);
  }
}

/** Branches exist, pictures are display images not used elsewhere, products are sold online. */
async function checkReferences(tx: Tx, bookingId: string, booking: BookingShape): Promise<void> {
  const branches = await branchRefs(tx, booking.branchIds);
  const missing = booking.branchIds.find((branchId) => !branches.has(branchId));
  if (missing) throw fieldError("branchIds", "A branch does not exist");
  await Promise.all(
    booking.creatives.map((creative, index) =>
      requireFileFor(creative.fileId, "display_image", `creatives.${index}.fileId`, tx),
    ),
  );
  const taken = await repository.takenCreativeIds(
    tx,
    bookingId,
    booking.creatives.map((creative) => creative.id),
  );
  if (taken.length > 0) {
    throw duplicateError("creatives", "A picture id is already used by another ad or playlist");
  }
  const states = await repository.productStates(tx, booking.productIds);
  booking.productIds.forEach((productId, index) => {
    const state = states.find((row) => row.id === productId);
    if (!state) throw fieldError(`productIds.${index}`, "The product does not exist");
    if (state.status !== "active" || !state.isOnline) {
      throw fieldError(`productIds.${index}`, "The product is not sold online");
    }
  });
}

function children(bookingId: string, booking: BookingShape) {
  return {
    branchIds: booking.branchIds,
    creatives: booking.creatives.map((creative, position) => ({
      id: creative.id,
      bookingId,
      position,
      fileId: creative.fileId,
      durationSeconds: creative.durationSeconds,
      title: creative.title,
    })),
    productIds: booking.productIds,
  };
}

function columns(booking: BookingShape) {
  return {
    branchId: booking.branchId,
    name: booking.name,
    placement: booking.placement,
    startsOn: booking.startsOn,
    endsOn: booking.endsOn,
    pricing: booking.pricing,
    amountPaisa: booking.amountPaisa,
    ratePerThousandPaisa: booking.ratePerThousandPaisa,
    guaranteedUnits: booking.guaranteedUnits,
    priority: booking.priority,
    slots: [...booking.slots],
    keywords: [...booking.keywords],
    note: booking.note,
  };
}

function summary(booking: BookingShape) {
  return {
    ...columns(booking),
    branchIds: booking.branchIds,
    creatives: booking.creatives.length,
    productIds: booking.productIds,
  };
}

export async function create(
  context: AuthedContext,
  body: CreateAdBookingBody,
): Promise<{ booking: AdBookingDto; created: boolean }> {
  const existing = await repository.findBooking(db, body.id);
  if (existing) {
    if (existing.name !== body.name || existing.supplierId !== body.supplierId) {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "A different ad booking has this id");
    }
    return { booking: await get(context, body.id), created: false };
  }
  assertCanRun(context, body);
  await db.transaction(async (tx) => {
    await requireActiveSupplier(tx, body.supplierId);
    await checkReferences(tx, body.id, body);
    const number = await issueNumber(tx, {
      branchId: body.branchId,
      docType: "ad_booking",
      businessDate: today(),
    });
    await repository.insertBooking(tx, {
      id: body.id,
      number,
      supplierId: body.supplierId,
      ...columns(body),
      createdBy: context.actor.id,
      updatedBy: context.actor.id,
    });
    await repository.replaceChildren(tx, body.id, children(body.id, body));
    await audit.record(tx, context, {
      action: "ad_booking.created",
      entityType: "ad_booking",
      entityId: body.id,
      branchId: body.branchId,
      after: { number, supplierId: body.supplierId, ...summary(body) },
    });
  });
  return { booking: await get(context, body.id), created: true };
}

async function lockDraft(tx: Tx, context: AuthedContext, id: string): Promise<BookingRow> {
  const row = await visible(context, tx, await repository.lockBooking(tx, id));
  if (row.status !== "draft") {
    throw conflictError(CONFLICT_REASONS.INVALID_STATE, "Only a draft ad booking can change");
  }
  return row;
}

async function shapeOf(database: DbOrTx, row: BookingRow): Promise<BookingShape> {
  const [branchRows, creatives, productRows] = await Promise.all([
    repository.branchesOf(database, [row.id]),
    repository.creativesOf(database, [row.id]),
    repository.productsOf(database, [row.id]),
  ]);
  return {
    branchId: row.branchId,
    name: row.name,
    placement: row.placement,
    startsOn: row.startsOn,
    endsOn: row.endsOn,
    branchIds: branchRows.map((entry) => entry.branchId),
    pricing: row.pricing,
    amountPaisa: paisa(row.amountPaisa),
    ratePerThousandPaisa:
      row.ratePerThousandPaisa === null ? null : paisa(row.ratePerThousandPaisa),
    guaranteedUnits: row.guaranteedUnits,
    priority: row.priority,
    creatives: creatives.map((creative) => ({
      id: creative.id,
      fileId: creative.fileId,
      durationSeconds: creative.durationSeconds,
      title: creative.title,
    })),
    productIds: productRows.map((product) => product.productId),
    slots: row.slots,
    keywords: row.keywords,
    note: row.note,
  };
}

export async function update(
  context: AuthedContext,
  id: string,
  body: UpdateAdBookingBody,
): Promise<AdBookingDto> {
  await db.transaction(async (tx) => {
    const current = await lockDraft(tx, context, id);
    assertFresh(current, body.ifUnmodifiedSince, "ad booking");
    const before = await shapeOf(tx, current);
    assertCanRun(context, before);
    const changes = Object.entries(body).filter(
      ([key, value]) => key !== "ifUnmodifiedSince" && value !== undefined,
    );
    const next: BookingShape = { ...before, ...Object.fromEntries(changes) };
    assertConsistent(next);
    assertCanRun(context, next);
    await checkReferences(tx, id, next);
    await repository.updateBooking(tx, id, { ...columns(next), updatedBy: context.actor.id });
    await repository.replaceChildren(tx, id, children(id, next));
    await audit.record(tx, context, {
      action: "ad_booking.updated",
      entityType: "ad_booking",
      entityId: id,
      branchId: next.branchId,
      before: summary(before),
      after: summary(next),
    });
  });
  return get(context, id);
}

/** Makes the playlist that plays a display booking's pictures; returns its id. */
async function bookPlaylist(
  tx: Tx,
  context: AuthedContext,
  row: BookingRow,
  booking: BookingShape,
): Promise<string> {
  const playlistId = newId();
  const surface = row.placement === "in_store_screen" ? "in_store_screen" : "customer_display";
  await displayRepository.insertPlaylist(tx, {
    id: playlistId,
    name: `${row.number} · ${row.name}`,
    isActive: true,
    surfaces: [surface],
    createdBy: context.actor.id,
    updatedBy: context.actor.id,
  });
  await displayRepository.replaceItems(
    tx,
    playlistId,
    booking.creatives.map((creative, position) => ({
      id: creative.id,
      playlistId,
      position,
      fileId: creative.fileId,
      durationSeconds: creative.durationSeconds,
      title: creative.title,
      removedAt: null,
    })),
  );
  const where: readonly (string | null)[] =
    booking.branchIds.length === 0 ? [null] : booking.branchIds;
  await displayRepository.replaceSchedules(
    tx,
    playlistId,
    where.map((branchId, position) => ({
      id: newId(),
      playlistId,
      position,
      branchId,
      weekly: { daysOfWeek: EVERY_DAY, windows: [] },
      startsOn: row.startsOn,
      endsOn: row.endsOn,
      priority: row.priority,
    })),
  );
  await audit.record(tx, context, {
    action: "display_playlist.created",
    entityType: "display_playlist",
    entityId: playlistId,
    branchId: null,
    after: { adBookingId: row.id, surfaces: [surface], items: booking.creatives.length },
  });
  return playlistId;
}

export async function confirm(
  context: AuthedContext,
  id: string,
  body: z.output<typeof confirmAdBookingBodySchema>,
): Promise<AdBookingDto> {
  await db.transaction(async (tx) => {
    const row = await lockDraft(tx, context, id);
    const booking = await shapeOf(tx, row);
    assertCanRun(context, booking);
    if (row.endsOn < today()) throw fieldError("endsOn", "The booking has already ended");
    await requireActiveSupplier(tx, row.supplierId);
    await checkReferences(tx, id, booking);
    const playlistId =
      row.placement === "sponsored_product" ? null : await bookPlaylist(tx, context, row, booking);
    await repository.updateBooking(tx, id, {
      status: "confirmed",
      playlistId,
      confirmedBy: context.actor.id,
      confirmedAt: new Date(),
      updatedBy: context.actor.id,
    });
    await audit.record(tx, context, {
      action: "ad_booking.confirmed",
      entityType: "ad_booking",
      entityId: id,
      branchId: row.branchId,
      before: { status: row.status },
      after: { status: "confirmed", playlistId, note: body.note },
    });
  });
  return get(context, id);
}

export async function cancel(
  context: AuthedContext,
  id: string,
  body: z.output<typeof cancelAdBookingBodySchema>,
): Promise<AdBookingDto> {
  await db.transaction(async (tx) => {
    const row = await visible(context, tx, await repository.lockBooking(tx, id));
    if (row.status === "cancelled") {
      throw conflictError(CONFLICT_REASONS.INVALID_STATE, "The ad booking is already cancelled");
    }
    assertCanRun(context, await shapeOf(tx, row));
    if (row.playlistId) {
      await displayRepository.updatePlaylist(tx, row.playlistId, {
        isActive: false,
        updatedBy: context.actor.id,
      });
    }
    await repository.updateBooking(tx, id, {
      status: "cancelled",
      cancelledBy: context.actor.id,
      cancelledAt: new Date(),
      cancelReason: body.reason,
      updatedBy: context.actor.id,
    });
    await audit.record(tx, context, {
      action: "ad_booking.cancelled",
      entityType: "ad_booking",
      entityId: id,
      branchId: row.branchId,
      before: { status: row.status },
      after: { status: "cancelled", reason: body.reason, playlistId: row.playlistId },
    });
  });
  return get(context, id);
}

// The store and app ---------------------------------------------------------------------------

/** A per-thousand booking is served until its budget's views are used. */
function withinBudget(row: repository.LiveSponsoredRow): boolean {
  return (
    row.pricing === "flat" ||
    row.ratePerThousandPaisa === null ||
    row.views < adUnitsWithinBudget(paisa(row.amountPaisa), paisa(row.ratePerThousandPaisa))
  );
}

function wordsOf(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .split(" ")
      .map((word) => word.trim())
      .filter((word) => word.length > 0),
  );
}

/** Each served view mapped to the counted view a tap on it counts against (itself if counted). */
async function countedViews(
  served: readonly repository.EventRow[],
): Promise<Map<string, repository.EventRow>> {
  const minutes = await getSetting("online.sponsoredViewDedupMinutes");
  const pairs = await Promise.all(
    served.map(async (view) => {
      if (view.counted) return [view.id, view] as const;
      const since = new Date(view.occurredAt.getTime() - minutes * MINUTE_MS);
      const behind = await repository.countedViewBehind(db, view, since);
      return behind ? ([view.id, behind] as const) : undefined;
    }),
  );
  return new Map(pairs.filter((pair) => pair !== undefined));
}

/** D-227: who a view went to, keyed so the address or account cannot be read back. */
function visitorHashOf(visitor: string): string {
  return createHmac("sha256", env.SESSION_SECRET).update(`ad-view:${visitor}`).digest("hex");
}

/**
 * Logs the views served; a booking-product pair already counted for the same visitor within the
 * de-duplication window is logged as not counted (D-227), so a refresh loop bills nothing.
 */
async function logViews(
  branchId: string,
  slot: SponsoredSlot,
  visitor: string,
  chosen: readonly { bookingId: string; productId: string; impressionId: string }[],
  now: Date,
): Promise<void> {
  const minutes = await getSetting("online.sponsoredViewDedupMinutes");
  const visitorHash = visitorHashOf(visitor);
  const since = new Date(now.getTime() - minutes * MINUTE_MS);
  await db.transaction(async (tx) => {
    await repository.lockVisitor(tx, visitorHash);
    const counted = await repository.countedViewKeys(
      tx,
      visitorHash,
      [...new Set(chosen.map((pair) => pair.bookingId))],
      since,
    );
    await repository.insertEvents(
      tx,
      chosen.map((pair) => ({
        id: pair.impressionId,
        kind: "impression" as const,
        bookingId: pair.bookingId,
        productId: pair.productId,
        branchId,
        slot,
        impressionId: null,
        occurredAt: now,
        businessDate: businessDateOf(now),
        visitorHash,
        counted: !counted.has(`${pair.bookingId}:${pair.productId}`),
      })),
    );
  });
}

/**
 * The sponsored products of a store page at a branch; each one served is logged as a view, and
 * counted once per visitor (`user:<id>` or `ip:<address>`) within the window (D-227).
 */
export async function sponsored(
  query: z.output<typeof storeSponsoredQuerySchema>,
  visitor: string,
  now = new Date(),
): Promise<StoreSponsoredItemDto[]> {
  await catalog.assertOnlineBranch(query.branchId);
  const limit = await getSetting("online.sponsoredSlotsPerPage", query.branchId);
  const q = query.q ?? "";
  const needs: Record<SponsoredSlot, boolean> = {
    search: q.length > 0,
    category: query.categoryId !== undefined,
    home: true,
  };
  if (limit === 0 || !needs[query.slot]) return [];
  const date = today(now);
  const bookings = (await repository.liveSponsored(db, query.branchId, query.slot, date)).filter(
    withinBudget,
  );
  const productRows = await repository.productsOf(
    db,
    bookings.map((booking) => booking.id),
  );
  const words = wordsOf(q);
  const byKeyword = new Set(
    bookings
      .filter(
        (booking) =>
          query.slot === "search" && booking.keywords.some((keyword) => words.has(keyword)),
      )
      .map((booking) => booking.id),
  );
  const ordered = bookings.flatMap((booking) =>
    productRows
      .filter((product) => product.bookingId === booking.id)
      .map((product) => ({ bookingId: booking.id, productId: product.productId })),
  );
  const keywordIds = ordered.filter((pair) => byKeyword.has(pair.bookingId));
  const otherIds = ordered.filter((pair) => !byKeyword.has(pair.bookingId));
  const categoryId = query.slot === "category" ? query.categoryId : undefined;
  const [keywordCards, otherCards] = await Promise.all([
    catalog.matchingCards(
      query.branchId,
      keywordIds.map((pair) => pair.productId),
      { categoryId },
    ),
    catalog.matchingCards(
      query.branchId,
      otherIds.map((pair) => pair.productId),
      { categoryId, q: query.slot === "search" ? q : undefined },
    ),
  ]);
  const cardOf = (pair: { bookingId: string; productId: string }) =>
    (byKeyword.has(pair.bookingId) ? keywordCards : otherCards).find(
      (card) => card.productId === pair.productId && card.variant.stock.state !== "out",
    );
  const chosen = ordered
    .flatMap((pair) => {
      const card = cardOf(pair);
      return card ? [{ ...pair, card }] : [];
    })
    .filter(
      (pair, index, all) => all.findIndex((other) => other.productId === pair.productId) === index,
    )
    .slice(0, limit)
    .map((pair) => ({ ...pair, impressionId: newId() }));
  if (chosen.length === 0) return [];
  await logViews(query.branchId, query.slot, visitor, chosen, now);
  return chosen.map((pair) => ({
    impressionId: pair.impressionId,
    bookingId: pair.bookingId,
    slot: query.slot,
    label: "Sponsored" as const,
    product: pair.card,
  }));
}

/**
 * Taps on served views: unknown or stale views are not counted; a counted view counts one tap.
 * A tap on a view that was not counted (served again within the window, D-227) is counted
 * against the visitor's counted view of the same booking and product it repeated, in that view's
 * slot, so the tap is not lost and taps still never outnumber counted views.
 */
export async function recordClicks(
  body: z.output<typeof recordAdClicksBodySchema>,
  now = new Date(),
): Promise<RecordAdClicksResultDto> {
  const served = await repository.impressionsByIds(
    db,
    body.clicks.map((click) => click.impressionId),
  );
  const views = await countedViews(served);
  const valid = body.clicks.flatMap((click) => {
    const tapped = served.find((row) => row.id === click.impressionId);
    const view = tapped ? views.get(tapped.id) : undefined;
    const at = new Date(click.occurredAt);
    const seen = tapped?.occurredAt.getTime() ?? 0;
    const fresh =
      view !== undefined &&
      at.getTime() >= seen - CLOCK_SKEW_MS &&
      at.getTime() <= seen + CLICK_WINDOW_MS &&
      at.getTime() <= now.getTime() + CLOCK_SKEW_MS;
    return fresh ? [{ click, view, at }] : [];
  });
  const written = await db.transaction((tx) =>
    repository.insertEvents(
      tx,
      valid.map(({ view, at }) => ({
        id: newId(),
        kind: "click" as const,
        bookingId: view.bookingId,
        productId: view.productId,
        branchId: view.branchId,
        slot: view.slot,
        impressionId: view.id,
        occurredAt: at,
        businessDate: businessDateOf(at),
      })),
    ),
  );
  return {
    recorded: written.length,
    duplicates: valid.length - written.length,
    ignored: body.clicks.length - valid.length,
  };
}

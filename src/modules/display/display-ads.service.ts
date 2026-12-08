/**
 * CFD-09 (D-196): the customer display's idle ad playlists and their proof-of-play log.
 *
 * A playlist is scheduled by branch (or every branch), weekdays and time-of-day windows, a date
 * range and a priority. The counter downloads the playlists that can play at its branch and picks
 * the live one with the shared `activeDisplayPlaylist`, so the display keeps going offline; it
 * reports each image shown, and the report counts the plays for the advertiser.
 *
 * Someone limited to some branches manages only playlists scheduled at their branches; a playlist
 * that plays at every branch needs someone who sees every branch.
 */
import {
  CONFLICT_REASONS,
  activeDisplayPlaylist,
  businessDateOf,
  type DisplayPlaylistDto,
  type DisplaySurface,
  type DisplayPlayReportDto,
  type DisplayScheduleDto,
  type RecordDisplayPlaysResultDto,
  type createDisplayPlaylistBodySchema,
  type displayPlaylistListQuerySchema,
  type displayPlayReportQuerySchema,
  type recordDisplayPlaysBodySchema,
  type updateDisplayPlaylistBodySchema,
} from "@supershop/shared";
import { and, asc, desc, eq, or, sql, type SQL } from "drizzle-orm";
import type { z } from "zod";
import { db, type DbOrTx, type Tx } from "../../db/client";
import { displayPlaylists } from "../../db/schema";
import { conflictError, duplicateError, forbidden, notFound } from "../../lib/errors";
import { newId } from "../../lib/ids";
import { pageWindow } from "../../lib/pagination";
import type { AuthedContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import { assertFresh } from "../catalog/common";
import { fileUrl, requireFileFor } from "../files/files.service";
import { assertBranchInScope, branchRefs, resolveBranchId } from "../inventory/scope";
import { fieldError, userRefs } from "../purchasing/common";
import * as repository from "./display-ads.repository";
import type { PlaylistRow, ScheduleRow } from "./display-ads.repository";

const MS_PER_SECOND = 1000;
const MS_PER_DAY = 86_400_000;
/** The report covers the last 30 days when no dates are given. */
const DEFAULT_REPORT_DAYS = 29;
/** A counter's clock may run a little ahead; a play further in the future is refused. */
const CLOCK_SKEW_MS = 600_000;

type CreateBody = z.output<typeof createDisplayPlaylistBodySchema>;
type ScheduleInput = CreateBody["schedules"][number];
type ItemInput = CreateBody["items"][number];

async function dtos(
  database: DbOrTx,
  rows: readonly PlaylistRow[],
  onlyBranchId?: string,
): Promise<DisplayPlaylistDto[]> {
  const ids = rows.map((row) => row.id);
  const [items, schedules, users] = await Promise.all([
    repository.itemsOf(database, ids),
    repository.schedulesOf(database, ids),
    userRefs(
      database,
      rows.map((row) => row.createdBy),
    ),
  ]);
  const shown = schedules.filter(
    (schedule) =>
      onlyBranchId === undefined ||
      schedule.branchId === null ||
      schedule.branchId === onlyBranchId,
  );
  const branches = await branchRefs(
    database,
    shown.flatMap((schedule) => (schedule.branchId ? [schedule.branchId] : [])),
  );
  return rows.map((row) => {
    const own = items.filter((item) => item.playlistId === row.id);
    return {
      id: row.id,
      name: row.name,
      isActive: row.isActive,
      surfaces: row.surfaces,
      items: own.map((item) => ({
        id: item.id,
        file: { id: item.file.id, url: fileUrl(item.file) },
        durationSeconds: item.durationSeconds,
        title: item.title,
      })),
      schedules: shown
        .filter((schedule) => schedule.playlistId === row.id)
        .map((schedule) => ({
          daysOfWeek: schedule.weekly.daysOfWeek,
          windows: schedule.weekly.windows,
          branch: schedule.branchId ? (branches.get(schedule.branchId) ?? null) : null,
          startsOn: schedule.startsOn,
          endsOn: schedule.endsOn,
          priority: schedule.priority,
        })),
      loopSeconds: own.reduce((total, item) => total + item.durationSeconds, 0),
      createdBy: users(row.createdBy),
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    };
  });
}

/** Branch-limited people see playlists scheduled at their branches, at every branch, or nowhere. */
function scopeCondition(context: AuthedContext): SQL | undefined {
  const scope = context.actor.branchIds;
  if (scope === "all") return undefined;
  const unscheduled = sql`not exists (select 1 from display_playlist_schedules s
    where s.playlist_id = ${displayPlaylists.id})`;
  return scope.size === 0 ? unscheduled : or(repository.scheduledFor([...scope]), unscheduled);
}

function isVisible(context: AuthedContext, schedules: readonly { branchId: string | null }[]) {
  const scope = context.actor.branchIds;
  return (
    scope === "all" ||
    schedules.length === 0 ||
    schedules.some((schedule) => schedule.branchId === null || scope.has(schedule.branchId))
  );
}

/** Changing a schedule needs access to its branch; an every-branch schedule needs every branch. */
function assertCanSchedule(
  context: AuthedContext,
  schedules: readonly { readonly branchId: string | null }[],
): void {
  schedules.forEach((schedule) => {
    if (schedule.branchId !== null) {
      assertBranchInScope(context, schedule.branchId);
    } else if (context.actor.branchIds !== "all") {
      throw forbidden("Only someone who sees every branch can schedule a playlist at every branch");
    }
  });
}

async function visiblePlaylist(
  context: AuthedContext,
  database: DbOrTx,
  row: PlaylistRow | undefined,
): Promise<PlaylistRow> {
  if (!row) throw notFound("Playlist");
  if (!isVisible(context, await repository.schedulesOf(database, [row.id]))) {
    throw notFound("Playlist");
  }
  return row;
}

export async function get(context: AuthedContext, id: string): Promise<DisplayPlaylistDto> {
  const row = await visiblePlaylist(context, db, await repository.findPlaylist(db, id));
  const [dto] = await dtos(db, [row]);
  if (!dto) throw notFound("Playlist");
  return dto;
}

export async function list(
  context: AuthedContext,
  query: z.output<typeof displayPlaylistListQuerySchema>,
): Promise<{ rows: DisplayPlaylistDto[]; total: number }> {
  if (query.branchId) assertBranchInScope(context, query.branchId);
  const where = and(
    scopeCondition(context),
    query.branchId ? repository.scheduledFor([query.branchId]) : undefined,
    query.surface ? repository.onSurface(query.surface) : undefined,
    query.isActive === undefined ? undefined : eq(displayPlaylists.isActive, query.isActive),
  );
  const column = query.sort.field === "name" ? displayPlaylists.name : displayPlaylists.createdAt;
  const direction = query.sort.direction === "asc" ? asc : desc;
  const result = await repository.listPlaylists(db, where, direction(column), pageWindow(query));
  return { rows: await dtos(db, result.rows), total: result.total };
}

/** Images must be uploaded display images, and an image id may not belong to another playlist. */
async function checkItems(tx: Tx, playlistId: string, items: readonly ItemInput[]): Promise<void> {
  await Promise.all(
    items.map((item, index) =>
      requireFileFor(item.fileId, "display_image", `items.${index}.fileId`, tx),
    ),
  );
  const taken = await repository.itemsByIds(
    tx,
    items.map((item) => item.id),
  );
  const elsewhere = taken.find((row) => row.playlistId !== playlistId);
  if (elsewhere) {
    throw duplicateError("items", "An image id is already used by another playlist");
  }
}

function itemRows(playlistId: string, items: readonly ItemInput[]) {
  return items.map((item, position) => ({
    id: item.id,
    playlistId,
    position,
    fileId: item.fileId,
    durationSeconds: item.durationSeconds,
    title: item.title,
    removedAt: null,
  }));
}

function scheduleRows(playlistId: string, schedules: readonly ScheduleInput[]) {
  return schedules.map((schedule, position) => ({
    id: newId(),
    playlistId,
    position,
    branchId: schedule.branchId,
    weekly: { daysOfWeek: schedule.daysOfWeek, windows: schedule.windows },
    startsOn: schedule.startsOn,
    endsOn: schedule.endsOn,
    priority: schedule.priority,
  }));
}

function scheduleSummary(schedules: readonly Pick<ScheduleRow, "branchId" | "priority">[]) {
  return schedules.map((schedule) => ({
    branchId: schedule.branchId,
    priority: schedule.priority,
  }));
}

export async function create(
  context: AuthedContext,
  body: CreateBody,
): Promise<{ playlist: DisplayPlaylistDto; created: boolean }> {
  const existing = await repository.findPlaylist(db, body.id);
  if (existing) {
    if (existing.name !== body.name) {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "A different playlist already has this id");
    }
    return { playlist: await get(context, body.id), created: false };
  }
  assertCanSchedule(context, body.schedules);
  await db.transaction(async (tx) => {
    await checkItems(tx, body.id, body.items);
    await repository.insertPlaylist(tx, {
      id: body.id,
      name: body.name,
      isActive: body.isActive,
      surfaces: body.surfaces,
      createdBy: context.actor.id,
      updatedBy: context.actor.id,
    });
    await repository.replaceItems(tx, body.id, itemRows(body.id, body.items));
    await repository.replaceSchedules(tx, body.id, scheduleRows(body.id, body.schedules));
    await audit.record(tx, context, {
      action: "display_playlist.created",
      entityType: "display_playlist",
      entityId: body.id,
      branchId: null,
      after: {
        name: body.name,
        isActive: body.isActive,
        surfaces: body.surfaces,
        items: body.items.length,
        schedules: scheduleSummary(body.schedules),
      },
    });
  });
  return { playlist: await get(context, body.id), created: true };
}

export async function update(
  context: AuthedContext,
  id: string,
  body: z.output<typeof updateDisplayPlaylistBodySchema>,
): Promise<DisplayPlaylistDto> {
  await db.transaction(async (tx) => {
    const current = await visiblePlaylist(context, tx, await repository.lockPlaylist(tx, id));
    const booking = await repository.bookingNumberOf(tx, id);
    if (booking) {
      throw conflictError(
        CONFLICT_REASONS.INVALID_STATE,
        `This playlist plays ad booking ${booking}; change or cancel the booking instead`,
      );
    }
    const schedules = await repository.schedulesOf(tx, [id]);
    assertCanSchedule(context, schedules);
    if (body.schedules) assertCanSchedule(context, body.schedules);
    assertFresh(current, body.ifUnmodifiedSince, "playlist");
    const next = {
      name: body.name ?? current.name,
      isActive: body.isActive ?? current.isActive,
      surfaces: body.surfaces ?? current.surfaces,
    };
    await repository.updatePlaylist(tx, id, { ...next, updatedBy: context.actor.id });
    if (body.items) {
      await checkItems(tx, id, body.items);
      await repository.replaceItems(tx, id, itemRows(id, body.items));
    }
    if (body.schedules) {
      await repository.replaceSchedules(tx, id, scheduleRows(id, body.schedules));
    }
    await audit.record(tx, context, {
      action: "display_playlist.updated",
      entityType: "display_playlist",
      entityId: id,
      branchId: null,
      before: { ...current, schedules: scheduleSummary(schedules) },
      after: {
        ...next,
        items: body.items?.length,
        schedules: body.schedules ? scheduleSummary(body.schedules) : undefined,
      },
    });
  });
  return get(context, id);
}

/** What the counter's display plays: the playlists for its branch and the one live now. */
export async function scheduleFor(
  context: AuthedContext,
  now = new Date(),
): Promise<DisplayScheduleDto> {
  return scheduleAt(resolveBranchId(context), "customer_display", now);
}

/** The playlists of a surface at a branch and the one live now (counters and screens, D-223). */
export async function scheduleAt(
  branchId: string,
  surface: DisplaySurface,
  now = new Date(),
): Promise<DisplayScheduleDto> {
  const rows = await repository.activeForBranch(db, branchId, surface);
  const playlists = (await dtos(db, rows, branchId)).filter(
    (playlist) => playlist.items.length > 0,
  );
  return {
    branchId,
    generatedAt: now.toISOString(),
    playlists,
    activePlaylistId: activeDisplayPlaylist(playlists, branchId, now.getTime())?.id ?? null,
  };
}

/**
 * Records the plays the counter reports, at its branch. A play sent again is counted once; each
 * must name an image of the playlist (removed images still count: the play may be older).
 */
export async function recordPlays(
  context: AuthedContext,
  body: z.output<typeof recordDisplayPlaysBodySchema>,
  now = new Date(),
): Promise<RecordDisplayPlaysResultDto> {
  const branchId = resolveBranchId(context);
  assertBranchInScope(context, branchId);
  return writePlays(
    context,
    body,
    { branchId, terminalId: context.terminalId, screenId: null },
    now,
  );
}

/**
 * Writes the plays of one source (a counter, or an in-store screen) at its branch. A play sent
 * again is counted once; each must name an image of the playlist.
 */
export async function writePlays(
  context: AuthedContext,
  body: z.output<typeof recordDisplayPlaysBodySchema>,
  source: { branchId: string; terminalId: string | null; screenId: string | null },
  now = new Date(),
): Promise<RecordDisplayPlaysResultDto> {
  const { branchId } = source;
  const items = new Map(
    (
      await repository.itemsByIds(
        db,
        body.plays.map((play) => play.itemId),
      )
    ).map((item) => [item.id, item]),
  );
  const rows = body.plays.map((play, index) => {
    const item = items.get(play.itemId);
    if (!item || item.playlistId !== play.playlistId) {
      throw fieldError(`plays.${index}.itemId`, "This image is not in that playlist");
    }
    const startedAt = new Date(play.startedAt);
    if (startedAt.getTime() > now.getTime() + CLOCK_SKEW_MS) {
      throw fieldError(`plays.${index}.startedAt`, "This play starts in the future");
    }
    return {
      id: play.id,
      branchId,
      terminalId: source.terminalId,
      screenId: source.screenId,
      playlistId: play.playlistId,
      itemId: play.itemId,
      fileId: item.fileId,
      startedAt,
      businessDate: businessDateOf(startedAt),
      playedMs: play.playedMs,
      completed: play.completed,
      recordedBy: context.actor.id,
    };
  });
  const recorded = await db.transaction((tx) => repository.insertPlays(tx, rows));
  return { recorded, duplicates: rows.length - recorded };
}

/** The branches a report covers: the one asked for, the caller's, or null for every branch. */
/** Plays of a surface: counters report with no screen, in-store screens with theirs. */
const SURFACE_PLAYS: Readonly<Record<DisplaySurface, SQL>> = {
  customer_display: sql`p.screen_id is null`,
  in_store_screen: sql`p.screen_id is not null`,
};

function reportBranches(context: AuthedContext, branchId: string | undefined): string[] | null {
  if (branchId) return [branchId];
  const scope = context.actor.branchIds;
  return scope === "all" ? null : [...scope];
}

/** Proof of play: plays counted by image, branch or day, within the caller's branches. */
export async function playReport(
  context: AuthedContext,
  query: z.output<typeof displayPlayReportQuerySchema>,
  now = new Date(),
): Promise<DisplayPlayReportDto> {
  const to = query.to ?? businessDateOf(now);
  const from =
    query.from ??
    businessDateOf(new Date(Date.parse(`${to}T00:00:00Z`) - DEFAULT_REPORT_DAYS * MS_PER_DAY));
  if (query.branchId) assertBranchInScope(context, query.branchId);
  const branchFilter = reportBranches(context, query.branchId);
  const where = sql.join(
    [
      sql`p.business_date between ${from}::date and ${to}::date`,
      ...(branchFilter === null
        ? []
        : [
            branchFilter.length === 0
              ? sql`false`
              : sql`p.branch_id in (${sql.join(
                  branchFilter.map((branchId) => sql`${branchId}::uuid`),
                  sql`, `,
                )})`,
          ]),
      ...(query.playlistId ? [sql`p.playlist_id = ${query.playlistId}::uuid`] : []),
      ...(query.surface ? [SURFACE_PLAYS[query.surface]] : []),
      ...(query.screenId ? [sql`p.screen_id = ${query.screenId}::uuid`] : []),
    ],
    sql` and `,
  );
  const groups = await repository.playGroups(db, query.groupBy, where);
  const rows = groups.map((group) => ({
    key: group.key,
    label: group.label ?? group.key,
    playlist:
      group.playlistId && group.playlistName
        ? { id: group.playlistId, name: group.playlistName }
        : null,
    plays: group.plays,
    completedPlays: group.completedPlays,
    playedSeconds: Math.floor(group.playedMs / MS_PER_SECOND),
    firstPlayedAt: group.firstPlayedAt.toISOString(),
    lastPlayedAt: group.lastPlayedAt.toISOString(),
  }));
  const playedMs = groups.reduce((total, group) => total + group.playedMs, 0);
  return {
    from,
    to,
    groupBy: query.groupBy,
    rows,
    totals: {
      plays: groups.reduce((total, group) => total + group.plays, 0),
      completedPlays: groups.reduce((total, group) => total + group.completedPlays, 0),
      playedSeconds: Math.floor(playedMs / MS_PER_SECOND),
    },
  };
}

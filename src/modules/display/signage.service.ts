/**
 * ADS-01 (task 7.E20 part 1, D-223): in-store screens. A screen on the shop floor belongs to a
 * branch; its player signs in with an API key scoped `signage.play`, fetches the in-store-screen
 * playlists of its branch (the counter's schedule shape, so it decides offline what plays) and
 * reports each image shown, which joins the proof-of-play log with the screen named. Managers are
 * told once when an active screen stops fetching its schedule.
 */
import {
  CONFLICT_REASONS,
  type createSignageScreenBodySchema,
  type DisplayScheduleDto,
  type recordDisplayPlaysBodySchema,
  type RecordDisplayPlaysResultDto,
  type SignageScreenDto,
  type signageScreenListQuerySchema,
  type updateSignageScreenBodySchema,
} from "@supershop/shared";
import type { z } from "zod";
import { db } from "../../db/client";
import { isPgError, PG_ERROR } from "../../db/errors";
import { conflictError, duplicateError, notFound } from "../../lib/errors";
import { pageWindow } from "../../lib/pagination";
import type { AuthedContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import { assertFresh, fieldError } from "../catalog/common";
import { assertBranchInScope, branchRefs, isBranchVisible } from "../inventory/scope";
import { notify } from "../notifications/notify";
import { listBranchScope } from "../purchasing/common";
import { getSetting } from "../org/settings.service";
import { scheduleAt, writePlays } from "./display-ads.service";
import * as repository from "./signage.repository";
import type { ScreenRow } from "./signage.repository";

const MS_PER_MINUTE = 60_000;
const PAGE = "/marketing/screens";
const NAME_TAKEN = "signage_screens_name_uq";

function silentOf(screen: ScreenRow, minutes: number, now: Date): boolean {
  if (!screen.isActive) return false;
  const since = screen.lastSeenAt ?? screen.createdAt;
  return now.getTime() - since.getTime() > minutes * MS_PER_MINUTE;
}

async function dtos(rows: readonly ScreenRow[], now = new Date()): Promise<SignageScreenDto[]> {
  const branchIds = [...new Set(rows.map((row) => row.branchId))];
  const [branches, limits] = await Promise.all([
    branchRefs(db, branchIds),
    Promise.all(
      branchIds.map(
        async (branchId) =>
          [branchId, await getSetting("display.screenSilentMinutes", branchId)] as const,
      ),
    ),
  ]);
  const minutes = new Map(limits);
  return rows.map((row) => {
    const branch = branches.get(row.branchId);
    if (!branch) throw notFound("Branch");
    return {
      id: row.id,
      branch,
      name: row.name,
      location: row.location,
      orientation: row.orientation,
      isActive: row.isActive,
      lastSeenAt: row.lastSeenAt?.toISOString() ?? null,
      lastPlayAt: row.lastPlayAt?.toISOString() ?? null,
      silent: silentOf(row, minutes.get(row.branchId) ?? 0, now),
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    };
  });
}

async function one(row: ScreenRow): Promise<SignageScreenDto> {
  const [dto] = await dtos([row]);
  if (!dto) throw notFound("Screen");
  return dto;
}

async function visibleScreen(context: AuthedContext, id: string): Promise<ScreenRow> {
  const row = await repository.findScreen(db, id);
  if (!row || !isBranchVisible(context, row.branchId)) throw notFound("Screen");
  return row;
}

export async function get(context: AuthedContext, id: string): Promise<SignageScreenDto> {
  return one(await visibleScreen(context, id));
}

export async function list(
  context: AuthedContext,
  query: z.output<typeof signageScreenListQuerySchema>,
): Promise<{ rows: SignageScreenDto[]; total: number }> {
  if (query.branchId) assertBranchInScope(context, query.branchId);
  const { rows, total } = await repository.listScreens(
    db,
    {
      branchIds: listBranchScope(context, query.branchId),
      branchId: query.branchId,
      isActive: query.isActive,
    },
    { sort: query.sort, ...pageWindow(query) },
  );
  return { rows: await dtos(rows), total };
}

function nameTaken(error: unknown): never {
  if (isPgError(error, PG_ERROR.UNIQUE_VIOLATION, NAME_TAKEN)) {
    throw duplicateError("name", "This branch already has a screen with this name");
  }
  throw error;
}

export async function create(
  context: AuthedContext,
  body: z.output<typeof createSignageScreenBodySchema>,
): Promise<{ screen: SignageScreenDto; created: boolean }> {
  assertBranchInScope(context, body.branchId);
  const existing = await repository.findScreen(db, body.id);
  if (existing) {
    if (existing.branchId !== body.branchId || existing.name !== body.name) {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "A different screen already has this id");
    }
    return { screen: await one(existing), created: false };
  }
  try {
    await db.transaction(async (tx) => {
      await repository.insertScreen(tx, {
        id: body.id,
        branchId: body.branchId,
        name: body.name,
        location: body.location,
        orientation: body.orientation,
        isActive: body.isActive,
        createdBy: context.actor.id,
        updatedBy: context.actor.id,
      });
      await audit.record(tx, context, {
        action: "signage_screen.created",
        entityType: "signage_screen",
        entityId: body.id,
        branchId: body.branchId,
        after: {
          name: body.name,
          location: body.location,
          orientation: body.orientation,
          isActive: body.isActive,
        },
      });
    });
  } catch (error) {
    nameTaken(error);
  }
  return { screen: await get(context, body.id), created: true };
}

export async function update(
  context: AuthedContext,
  id: string,
  body: z.output<typeof updateSignageScreenBodySchema>,
): Promise<SignageScreenDto> {
  try {
    await db.transaction(async (tx) => {
      const current = await repository.lockScreen(tx, id);
      if (!current || !isBranchVisible(context, current.branchId)) throw notFound("Screen");
      assertFresh(current, body.ifUnmodifiedSince, "screen");
      const next = {
        name: body.name ?? current.name,
        location: body.location === undefined ? current.location : body.location,
        orientation: body.orientation ?? current.orientation,
        isActive: body.isActive ?? current.isActive,
      };
      await repository.updateScreen(tx, id, {
        ...next,
        updatedBy: context.actor.id,
        updatedAt: new Date(),
      });
      await audit.record(tx, context, {
        action: "signage_screen.updated",
        entityType: "signage_screen",
        entityId: id,
        branchId: current.branchId,
        before: {
          name: current.name,
          location: current.location,
          orientation: current.orientation,
          isActive: current.isActive,
        },
        after: next,
      });
    });
  } catch (error) {
    nameTaken(error);
  }
  return get(context, id);
}

// The player ----------------------------------------------------------------------------------

async function playingScreen(context: AuthedContext, id: string): Promise<ScreenRow> {
  const screen = await visibleScreen(context, id);
  if (!screen.isActive) {
    throw conflictError(CONFLICT_REASONS.INVALID_STATE, "This screen is switched off");
  }
  return screen;
}

/** What the screen plays: its branch's in-store-screen playlists and the one live now. */
export async function schedule(
  context: AuthedContext,
  id: string,
  now = new Date(),
): Promise<DisplayScheduleDto> {
  const screen = await playingScreen(context, id);
  await repository.updateScreen(db, id, { lastSeenAt: now, silentAlertedAt: null });
  return scheduleAt(screen.branchId, "in_store_screen", now);
}

/** Proof of play from the screen; each play must be of a playlist that plays on screens. */
export async function recordPlays(
  context: AuthedContext,
  id: string,
  body: z.output<typeof recordDisplayPlaysBodySchema>,
  now = new Date(),
): Promise<RecordDisplayPlaysResultDto> {
  const screen = await playingScreen(context, id);
  const surfaces = await repository.playlistSurfaces(
    db,
    body.plays.map((play) => play.playlistId),
  );
  body.plays.forEach((play, index) => {
    if (!surfaces.get(play.playlistId)?.includes("in_store_screen")) {
      throw fieldError(`plays.${index}.playlistId`, "This playlist does not play on screens");
    }
  });
  const result = await writePlays(
    context,
    body,
    { branchId: screen.branchId, terminalId: null, screenId: id },
    now,
  );
  const latest = body.plays.reduce(
    (max, play) => Math.max(max, Date.parse(play.startedAt)),
    screen.lastPlayAt?.getTime() ?? 0,
  );
  await repository.updateScreen(db, id, {
    lastSeenAt: now,
    lastPlayAt: new Date(Math.min(latest, now.getTime())),
    silentAlertedAt: null,
  });
  return result;
}

// The job -------------------------------------------------------------------------------------

/**
 * Job `signage-check`: tells the branch's managers, once per silence, when an active screen has
 * not fetched its schedule for `display.screenSilentMinutes`.
 */
export async function checkSilent(
  now: Date = new Date(),
): Promise<{ screens: number; told: number }> {
  const screens = (await repository.activeScreens(db)).filter(
    (screen) => screen.silentAlertedAt === null,
  );
  const told = await screens.reduce<Promise<number>>(async (done, screen) => {
    const count = await done;
    const minutes = await getSetting("display.screenSilentMinutes", screen.branchId);
    if (!silentOf(screen, minutes, now)) return count;
    await db.transaction(async (tx) => {
      await repository.updateScreen(tx, screen.id, { silentAlertedAt: now });
      await notify(tx, {
        audience: { roleKey: "manager" },
        branchId: screen.branchId,
        type: "signage_screen.silent",
        title: `Screen ${screen.name} has been silent for ${String(minutes)} minutes`,
        body: "Check the screen's player and its connection: its ads are not being shown.",
        link: `${PAGE}/${screen.id}`,
        data: { screenId: screen.id },
      });
    });
    return count + 1;
  }, Promise.resolve(0));
  return { screens: screens.length, told };
}

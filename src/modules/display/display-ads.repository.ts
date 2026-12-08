/** CFD-09 (D-196): queries for customer display ad playlists and plays. */
import type { DisplaySurface } from "@supershop/shared";
import { and, asc, eq, inArray, isNull, sql, type SQL } from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import {
  adBookings,
  displayPlaylistItems,
  displayPlaylists,
  displayPlaylistSchedules,
  displayPlays,
  files,
} from "../../db/schema";
import { num, rowsOf } from "../reports/report-kit";

export type PlaylistRow = typeof displayPlaylists.$inferSelect;
export type ItemRow = typeof displayPlaylistItems.$inferSelect;
export type ScheduleRow = typeof displayPlaylistSchedules.$inferSelect;

export interface ItemWithFile extends ItemRow {
  readonly file: { id: string; storageKey: string; visibility: "public" | "private" };
}

export async function findPlaylist(database: DbOrTx, id: string): Promise<PlaylistRow | undefined> {
  const [row] = await database.select().from(displayPlaylists).where(eq(displayPlaylists.id, id));
  return row;
}

/** ADS-01 (D-224): the number of the ad booking that made the playlist, if one did. */
export async function bookingNumberOf(
  database: DbOrTx,
  playlistId: string,
): Promise<string | undefined> {
  const [row] = await database
    .select({ number: adBookings.number })
    .from(adBookings)
    .where(eq(adBookings.playlistId, playlistId));
  return row?.number;
}

export async function lockPlaylist(tx: Tx, id: string): Promise<PlaylistRow | undefined> {
  const [row] = await tx
    .select()
    .from(displayPlaylists)
    .where(eq(displayPlaylists.id, id))
    .for("update");
  return row;
}

/** Playlists with a schedule for one of the branches (or for every branch). */
export function scheduledFor(branchIds: readonly string[]): SQL {
  return sql`exists (select 1 from display_playlist_schedules s
    where s.playlist_id = ${displayPlaylists.id}
      and (s.branch_id is null or s.branch_id in (${sql.join(
        branchIds.map((branchId) => sql`${branchId}::uuid`),
        sql`, `,
      )})))`;
}

export async function listPlaylists(
  database: DbOrTx,
  where: SQL | undefined,
  order: SQL,
  window: { readonly limit: number; readonly offset: number },
): Promise<{ rows: PlaylistRow[]; total: number }> {
  const [rows, totals] = await Promise.all([
    database
      .select()
      .from(displayPlaylists)
      .where(where)
      .orderBy(order, asc(displayPlaylists.id))
      .limit(window.limit)
      .offset(window.offset),
    database
      .select({ count: sql<number>`count(*)::int` })
      .from(displayPlaylists)
      .where(where),
  ]);
  return { rows, total: totals[0]?.count ?? 0 };
}

/** Playlists that play on a surface (D-223). */
export function onSurface(surface: DisplaySurface): SQL {
  return sql`${surface}::display_surface = any(${displayPlaylists.surfaces})`;
}

/**
 * Every playlist for a surface at a branch (the counter's display, or an in-store screen):
 * active ones with a schedule at the branch or every branch.
 */
export async function activeForBranch(
  database: DbOrTx,
  branchId: string,
  surface: DisplaySurface = "customer_display",
): Promise<PlaylistRow[]> {
  return database
    .select()
    .from(displayPlaylists)
    .where(and(eq(displayPlaylists.isActive, true), scheduledFor([branchId]), onSurface(surface)))
    .orderBy(asc(displayPlaylists.name), asc(displayPlaylists.id));
}

/** The current (not removed) images of the playlists, in order, with their files. */
export async function itemsOf(
  database: DbOrTx,
  playlistIds: readonly string[],
): Promise<ItemWithFile[]> {
  if (playlistIds.length === 0) return [];
  const rows = await database
    .select({
      item: displayPlaylistItems,
      file: { id: files.id, storageKey: files.storageKey, visibility: files.visibility },
    })
    .from(displayPlaylistItems)
    .innerJoin(files, eq(files.id, displayPlaylistItems.fileId))
    .where(
      and(
        inArray(displayPlaylistItems.playlistId, [...playlistIds]),
        isNull(displayPlaylistItems.removedAt),
      ),
    )
    .orderBy(asc(displayPlaylistItems.playlistId), asc(displayPlaylistItems.position));
  return rows.map((row) => ({ ...row.item, file: row.file }));
}

export async function schedulesOf(
  database: DbOrTx,
  playlistIds: readonly string[],
): Promise<ScheduleRow[]> {
  if (playlistIds.length === 0) return [];
  return database
    .select()
    .from(displayPlaylistSchedules)
    .where(inArray(displayPlaylistSchedules.playlistId, [...playlistIds]))
    .orderBy(asc(displayPlaylistSchedules.playlistId), asc(displayPlaylistSchedules.position));
}

/** Every image row with one of the ids, removed or not, in any playlist. */
export async function itemsByIds(database: DbOrTx, ids: readonly string[]): Promise<ItemRow[]> {
  if (ids.length === 0) return [];
  return database
    .select()
    .from(displayPlaylistItems)
    .where(inArray(displayPlaylistItems.id, [...ids]));
}

export async function insertPlaylist(
  tx: Tx,
  row: typeof displayPlaylists.$inferInsert,
): Promise<void> {
  await tx.insert(displayPlaylists).values(row);
}

export async function updatePlaylist(
  tx: Tx,
  id: string,
  patch: Partial<typeof displayPlaylists.$inferInsert>,
): Promise<void> {
  await tx
    .update(displayPlaylists)
    .set({ ...patch, updatedAt: new Date() })
    .where(eq(displayPlaylists.id, id));
}

/**
 * Makes the playlist's images exactly `items`: each is written (back) at its position, and the
 * playlist's other images are marked removed (kept for their plays).
 */
export async function replaceItems(
  tx: Tx,
  playlistId: string,
  items: readonly (typeof displayPlaylistItems.$inferInsert)[],
): Promise<void> {
  const keep = items.map((item) => item.id).filter((id): id is string => id !== undefined);
  await tx
    .update(displayPlaylistItems)
    .set({ removedAt: new Date() })
    .where(
      and(
        eq(displayPlaylistItems.playlistId, playlistId),
        isNull(displayPlaylistItems.removedAt),
        keep.length > 0
          ? sql`${displayPlaylistItems.id} not in (${sql.join(
              keep.map((id) => sql`${id}::uuid`),
              sql`, `,
            )})`
          : undefined,
      ),
    );
  if (items.length === 0) return;
  await tx
    .insert(displayPlaylistItems)
    .values([...items])
    .onConflictDoUpdate({
      target: displayPlaylistItems.id,
      set: {
        position: sql`excluded.position`,
        fileId: sql`excluded.file_id`,
        durationSeconds: sql`excluded.duration_seconds`,
        title: sql`excluded.title`,
        removedAt: sql`null`,
      },
    });
}

export async function replaceSchedules(
  tx: Tx,
  playlistId: string,
  schedules: readonly (typeof displayPlaylistSchedules.$inferInsert)[],
): Promise<void> {
  await tx
    .delete(displayPlaylistSchedules)
    .where(eq(displayPlaylistSchedules.playlistId, playlistId));
  if (schedules.length > 0) await tx.insert(displayPlaylistSchedules).values([...schedules]);
}

/** Writes the plays not yet on file; gives back how many were new. */
export async function insertPlays(
  tx: Tx,
  rows: readonly (typeof displayPlays.$inferInsert)[],
): Promise<number> {
  if (rows.length === 0) return 0;
  const inserted = await tx
    .insert(displayPlays)
    .values([...rows])
    .onConflictDoNothing({ target: displayPlays.id })
    .returning({ id: displayPlays.id });
  return inserted.length;
}

export interface PlayGroupRow {
  readonly key: string;
  readonly label: string | null;
  readonly playlistId: string | null;
  readonly playlistName: string | null;
  readonly plays: number;
  readonly completedPlays: number;
  readonly playedMs: number;
  readonly firstPlayedAt: Date;
  readonly lastPlayedAt: Date;
}

const GROUP_SQL = {
  item: {
    key: sql`p.item_id::text`,
    label: sql`coalesce(max(i.title), max(pl.name))`,
    playlist: sql`max(p.playlist_id::text)`,
    playlistName: sql`max(pl.name)`,
    group: sql`p.item_id`,
  },
  branch: {
    key: sql`p.branch_id::text`,
    label: sql`max(b.name)`,
    playlist: sql`null`,
    playlistName: sql`null`,
    group: sql`p.branch_id`,
  },
  day: {
    key: sql`p.business_date::text`,
    label: sql`p.business_date::text`,
    playlist: sql`null`,
    playlistName: sql`null`,
    group: sql`p.business_date`,
  },
  screen: {
    key: sql`coalesce(p.screen_id::text, 'customer_display')`,
    label: sql`coalesce(max(sc.name) || ' · ' || max(b.name), 'Customer displays')`,
    playlist: sql`null`,
    playlistName: sql`null`,
    group: sql`p.screen_id`,
  },
} as const;

/** Plays counted by image, branch or day within the filters. */
export async function playGroups(
  database: DbOrTx,
  groupBy: keyof typeof GROUP_SQL,
  where: SQL,
): Promise<PlayGroupRow[]> {
  const g = GROUP_SQL[groupBy];
  const rows = await rowsOf(
    database,
    sql`select ${g.key} as key, ${g.label} as label, ${g.playlist} as playlist_id,
        ${g.playlistName} as playlist_name, count(*)::text as plays,
        count(*) filter (where p.completed)::text as completed_plays,
        coalesce(sum(p.played_ms), 0)::text as played_ms,
        min(p.started_at) as first_played_at, max(p.started_at) as last_played_at
      from display_plays p
      join display_playlist_items i on i.id = p.item_id
      join display_playlists pl on pl.id = p.playlist_id
      join branches b on b.id = p.branch_id
      left join signage_screens sc on sc.id = p.screen_id
      where ${where}
      group by ${g.group}
      order by count(*) desc, 1 asc`,
  );
  return rows.map((row) => ({
    key: String(row.key),
    label: row.label === null ? null : String(row.label),
    playlistId: row.playlist_id === null ? null : String(row.playlist_id),
    playlistName: row.playlist_name === null ? null : String(row.playlist_name),
    plays: num(row.plays),
    completedPlays: num(row.completed_plays),
    playedMs: num(row.played_ms),
    firstPlayedAt: new Date(String(row.first_played_at)),
    lastPlayedAt: new Date(String(row.last_played_at)),
  }));
}

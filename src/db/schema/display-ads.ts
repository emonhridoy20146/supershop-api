/** CFD-09 (D-196): customer display idle ad playlists and the proof-of-play log. */
import type { PromotionSchedule } from "@supershop/shared";
import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  date,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  uuid,
} from "drizzle-orm/pg-core";
import { createdAt, id, restrict, timestamptz, updatedAt } from "./columns";
import { files } from "./files";
import { branches, terminals } from "./org";
import { users } from "./users";

export const displayPlaylists = pgTable(
  "display_playlists",
  {
    id: id(),
    name: text().notNull(),
    isActive: boolean().notNull().default(true),
    createdBy: uuid()
      .notNull()
      .references(() => users.id, restrict),
    updatedBy: uuid()
      .notNull()
      .references(() => users.id, restrict),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("display_playlists_created_by_idx").on(t.createdBy),
    index("display_playlists_updated_by_idx").on(t.updatedBy),
  ],
);

/**
 * The images of a playlist, in order. An image taken out of the playlist is kept with
 * `removed_at` set, so its plays still name it.
 */
export const displayPlaylistItems = pgTable(
  "display_playlist_items",
  {
    id: id(),
    playlistId: uuid()
      .notNull()
      .references(() => displayPlaylists.id, restrict),
    position: integer().notNull(),
    fileId: uuid()
      .notNull()
      .references(() => files.id, restrict),
    durationSeconds: integer().notNull(),
    title: text(),
    removedAt: timestamptz(),
  },
  (t) => [
    index("display_playlist_items_playlist_idx").on(t.playlistId, t.position),
    index("display_playlist_items_file_id_idx").on(t.fileId),
    check("display_playlist_items_duration_ck", sql`${t.durationSeconds} between 3 and 300`),
  ],
);

/** Where and when a playlist plays; replaced whole when the playlist is saved. */
export const displayPlaylistSchedules = pgTable(
  "display_playlist_schedules",
  {
    id: id(),
    playlistId: uuid()
      .notNull()
      .references(() => displayPlaylists.id, restrict),
    position: integer().notNull(),
    /** Null: every branch. */
    branchId: uuid().references(() => branches.id, restrict),
    /** ISO weekdays and time-of-day windows in Asia/Dhaka. */
    weekly: jsonb().$type<PromotionSchedule>().notNull(),
    startsOn: date({ mode: "string" }),
    endsOn: date({ mode: "string" }),
    priority: integer().notNull().default(0),
  },
  (t) => [
    index("display_playlist_schedules_playlist_idx").on(t.playlistId, t.position),
    index("display_playlist_schedules_branch_id_idx").on(t.branchId),
    check(
      "display_playlist_schedules_range_ck",
      sql`${t.startsOn} is null or ${t.endsOn} is null or ${t.startsOn} <= ${t.endsOn}`,
    ),
    check("display_playlist_schedules_priority_ck", sql`${t.priority} between 0 and 100`),
  ],
);

/** Append-only (trigger): every image the customer display showed, as the counter reported it. */
export const displayPlays = pgTable(
  "display_plays",
  {
    id: id(),
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    terminalId: uuid().references(() => terminals.id, restrict),
    playlistId: uuid()
      .notNull()
      .references(() => displayPlaylists.id, restrict),
    itemId: uuid()
      .notNull()
      .references(() => displayPlaylistItems.id, restrict),
    fileId: uuid()
      .notNull()
      .references(() => files.id, restrict),
    startedAt: timestamptz().notNull(),
    businessDate: date({ mode: "string" }).notNull(),
    playedMs: integer().notNull(),
    completed: boolean().notNull(),
    recordedBy: uuid()
      .notNull()
      .references(() => users.id, restrict),
    createdAt: createdAt(),
  },
  (t) => [
    index("display_plays_branch_idx").on(t.branchId, t.businessDate),
    index("display_plays_playlist_idx").on(t.playlistId, t.businessDate),
    index("display_plays_item_id_idx").on(t.itemId),
    index("display_plays_terminal_id_idx").on(t.terminalId),
    index("display_plays_file_id_idx").on(t.fileId),
    index("display_plays_recorded_by_idx").on(t.recordedBy),
    check("display_plays_played_ck", sql`${t.playedMs} between 0 and 3600000`),
  ],
);

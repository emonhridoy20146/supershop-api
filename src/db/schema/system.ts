/**
 * ADM-05 (task 8.2, D-230): the backup log. The backup script and restore drills report here
 * (`pnpm backup:record`); the system health page and its watch job read it. Append-only.
 */
import { BACKUP_KINDS, BACKUP_STATUSES } from "@supershop/shared";
import { sql } from "drizzle-orm";
import { bigint, check, index, pgEnum, pgTable, text } from "drizzle-orm/pg-core";
import { createdAt, id, timestamptz } from "./columns";

export const backupKind = pgEnum("backup_kind", BACKUP_KINDS);
export const backupStatus = pgEnum("backup_status", BACKUP_STATUSES);

export const backupRuns = pgTable(
  "backup_runs",
  {
    id: id(),
    kind: backupKind().notNull(),
    status: backupStatus().notNull(),
    startedAt: timestamptz().notNull(),
    finishedAt: timestamptz().notNull(),
    sizeBytes: bigint({ mode: "number" }),
    destination: text(),
    checksum: text(),
    note: text(),
    createdAt: createdAt(),
  },
  (t) => [
    index("backup_runs_kind_finished_idx").on(t.kind, t.finishedAt),
    check("backup_runs_times_ck", sql`${t.startedAt} <= ${t.finishedAt}`),
    check("backup_runs_size_ck", sql`${t.sizeBytes} is null or ${t.sizeBytes} >= 0`),
    check(
      "backup_runs_checksum_ck",
      sql`${t.checksum} is null or ${t.checksum} ~ '^[0-9a-f]{64}$'`,
    ),
    check(
      "backup_runs_failed_note_ck",
      sql`${t.status} = 'succeeded' or nullif(btrim(${t.note}), '') is not null`,
    ),
  ],
);

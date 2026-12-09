/**
 * OPS-06 (task 8.2c, D-235): old months of the large tables move to the archive tablespace (slower,
 * cheaper storage the DBA sets up). A moved partition stays attached to its table, so every
 * report, ledger balance and the audit chain still read it; nothing is removed (VAT-08).
 */
import type { PartitionArchiveDto } from "@supershop/shared";
import { env } from "../../config/env";
import { db } from "../../db/client";
import { PARTITIONED_TABLES } from "../../db/partitioned-tables";
import { AppError } from "../../lib/errors";
import { newId } from "../../lib/ids";
import { logger } from "../../lib/logger";
import { systemContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import { monthHeld } from "../legal-holds/hold-scope";
import { activePeriods } from "../legal-holds/legal-holds.repository";
import { getSetting } from "../org/settings.service";
import * as repo from "./system.repository";

export const ARCHIVE_JOB = "partition-archive";
/** Partitions moved per run: each move copies a month of data while holding its lock. */
const MAX_MOVES_PER_RUN = 6;
const LOCK_TIMEOUT_MS = 5_000;
const MONTH_DIGITS = 2;
const MONTHS_PER_YEAR = 12;

/**
 * The first day (UTC) of the month a partition holds, from its name `<table>_pYYYYMM`;
 * null for any other name (a default partition, say).
 */
export function partitionMonth(table: string, partition: string): Date | null {
  const prefix = `${table}_p`;
  if (!partition.startsWith(prefix)) return null;
  const digits = partition.slice(prefix.length);
  // Matches "202611"; rejects "20261" and "2026-11".
  // https://regex101.com/?regex=%5E%5Cd%7B6%7D%24&testString=202611
  if (!/^\d{6}$/.test(digits)) return null;
  const year = Number(digits.slice(0, -MONTH_DIGITS));
  const month = Number(digits.slice(-MONTH_DIGITS));
  if (month < 1 || month > MONTHS_PER_YEAR) return null;
  return new Date(Date.UTC(year, month - 1, 1));
}

/** Whether a partition's month ended at least `afterMonths` months before `now`. */
export function isDue(monthStart: Date, afterMonths: number, now: Date): boolean {
  const due = new Date(monthStart);
  due.setUTCMonth(due.getUTCMonth() + 1 + afterMonths);
  return due.getTime() <= now.getTime();
}

type HoldPeriod = Parameters<typeof monthHeld>[1][number];

/** `YYYY-MM` of a month's first day. */
const monthKey = (month: Date): string => month.toISOString().slice(0, "YYYY-MM".length);

/**
 * The partitions to move to `tablespace`, oldest first. A month an active legal hold touches stays
 * where it is until the hold is released (VAT-21, D-241).
 */
export function archivePlan(
  partitions: readonly repo.PartitionRow[],
  options: {
    readonly tablespace: string;
    readonly afterMonths: number;
    readonly now: Date;
    readonly held?: readonly HoldPeriod[];
  },
): repo.PartitionRow[] {
  return dueMonths(partitions, options)
    .filter(({ month }) => !monthHeld(monthKey(month), options.held ?? []))
    .map(({ row }) => row);
}

/** Due partitions not yet in `tablespace`, oldest first, with their month. */
function dueMonths(
  partitions: readonly repo.PartitionRow[],
  options: { readonly tablespace: string; readonly afterMonths: number; readonly now: Date },
): { row: repo.PartitionRow; month: Date }[] {
  return partitions
    .flatMap((row) => {
      const month = partitionMonth(row.table, row.partition);
      return month &&
        row.tablespace !== options.tablespace &&
        isDue(month, options.afterMonths, options.now)
        ? [{ row, month }]
        : [];
    })
    .sort(
      (a, b) =>
        a.month.getTime() - b.month.getTime() || a.row.partition.localeCompare(b.row.partition),
    );
}

/** Job `partition-archive`: moves due partitions; nothing to do without `ARCHIVE_TABLESPACE`. */
export async function archivePartitions(
  now = new Date(),
  tablespace: string | undefined = env.ARCHIVE_TABLESPACE,
  tables: readonly string[] = PARTITIONED_TABLES,
): Promise<{ moved: number; waiting: number }> {
  if (!tablespace) return { moved: 0, waiting: 0 };
  if (!(await repo.tablespaceExists(db, tablespace))) {
    throw new AppError(
      "UNAVAILABLE",
      `The archive tablespace "${tablespace}" does not exist; ask the DBA to create it`,
    );
  }
  const { archiveAfterMonths } = await getSetting("security.dataRetention");
  const plan = archivePlan(await repo.partitionsOf(db, tables), {
    tablespace,
    afterMonths: archiveAfterMonths,
    now,
    held: await activePeriods(db),
  });
  const batch = plan.slice(0, MAX_MOVES_PER_RUN);
  await batch.reduce(async (previous, row) => {
    await previous;
    await db.transaction((tx) =>
      repo.moveToTablespace(tx, row.partition, tablespace, LOCK_TIMEOUT_MS),
    );
    logger.info({ partition: row.partition, tablespace }, "partition archived");
  }, Promise.resolve());
  if (batch.length > 0) {
    await db.transaction((tx) =>
      audit.record(tx, systemContext(`job:${ARCHIVE_JOB}:${newId()}`), {
        action: "system.partitions_archived",
        entityType: "system",
        entityId: null,
        after: { tablespace, partitions: batch.map((row) => row.partition), archiveAfterMonths },
      }),
    );
  }
  return { moved: batch.length, waiting: plan.length - batch.length };
}

/** The archive part of `GET /system/retention`. */
export async function archiveState(
  afterMonths: number,
  now = new Date(),
  tablespace: string | undefined = env.ARCHIVE_TABLESPACE,
): Promise<PartitionArchiveDto> {
  if (!tablespace) return { tablespace: null, afterMonths, archived: 0, waiting: 0, held: 0 };
  const partitions = await repo.partitionsOf(db, PARTITIONED_TABLES);
  const due = dueMonths(partitions, { tablespace, afterMonths, now }).length;
  const held = await activePeriods(db);
  const waiting = archivePlan(partitions, { tablespace, afterMonths, now, held }).length;
  return {
    tablespace,
    afterMonths,
    archived: partitions.filter((row) => row.tablespace === tablespace).length,
    waiting,
    held: due - waiting,
  };
}

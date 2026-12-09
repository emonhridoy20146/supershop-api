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
  // e.g. "202611"; https://regex101.com/r/Wd3dVt/1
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

/** The partitions to move to `tablespace`, oldest first. */
export function archivePlan(
  partitions: readonly repo.PartitionRow[],
  options: { readonly tablespace: string; readonly afterMonths: number; readonly now: Date },
): repo.PartitionRow[] {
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
    )
    .map(({ row }) => row);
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
  const partitions = await repo.partitionsOf(db, PARTITIONED_TABLES);
  return {
    tablespace: tablespace ?? null,
    afterMonths,
    archived: tablespace ? partitions.filter((row) => row.tablespace === tablespace).length : 0,
    waiting: tablespace ? archivePlan(partitions, { tablespace, afterMonths, now }).length : 0,
  };
}

/**
 * ADM-05 (task 8.2, D-230): the system health page — API, database, background jobs, backups and
 * restore tests, terminals and their last sync — with the problems it finds, a watch job that
 * alerts the owner, and the backup log the backup script writes to.
 */
import {
  businessDateOf,
  type BackupRunDto,
  type BackupRunInput,
  type HealthLevel,
  type HealthProblemDto,
  type SettingValue,
  type SystemHealthDto,
  type TerminalHealthDto,
} from "@supershop/shared";
import { performance } from "node:perf_hooks";
import { sql } from "drizzle-orm";
import { env } from "../../config/env";
import { db } from "../../db/client";
import { replicaState, type ReplicaState } from "../../db/replica";
import { systemContext, type AuthedContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import { notify } from "../notifications/notify";
import { getSetting } from "../org/settings.service";
import * as repository from "./system.repository";
import type { WalArchiveState } from "./system.repository";

type Thresholds = SettingValue<"security.healthThresholds">;

const STARTED_AT = new Date();
const RECENT_BACKUPS = 14;
const MS_PER_SECOND = 1000;
const SECONDS_PER_MINUTE = 60;
const MINUTES_PER_HOUR = 60;
const HOURS_PER_DAY = 24;
const MS_PER_MINUTE = SECONDS_PER_MINUTE * MS_PER_SECOND;
const MS_PER_HOUR = MINUTES_PER_HOUR * MS_PER_MINUTE;
const MS_PER_DAY = HOURS_PER_DAY * MS_PER_HOUR;
const SLOW_DATABASE_MS = 500;
const HEALTH_PAGE = "/system/health";

/** What the problems are worked out from (pure input, so the rules are unit-tested). */
export interface HealthFacts {
  readonly now: Date;
  readonly databaseLatencyMs: number;
  readonly workerLastRunAt: Date | null;
  readonly failingJobs: readonly { readonly job: string }[];
  readonly lastBackupAt: Date | null;
  readonly latestBackupFailed: boolean;
  readonly lastRestoreTestAt: Date | null;
  readonly terminals: readonly Pick<TerminalHealthDto, "code" | "state" | "syncStale">[];
  /** OPS-06 (D-235): the reports replica; absent = not set up. */
  readonly replica?: ReplicaState;
  /** OPS-07 (D-245): continuous WAL archiving; absent = archive_mode is off (development). */
  readonly walArchive?: WalArchiveState;
}

/** OPS-07: a failed WAL archive attempt not followed by a success means PITR falls behind. */
function walArchiveProblems(archive: WalArchiveState | undefined): HealthProblemDto[] {
  if (!archive?.lastFailedAt) return [];
  if (archive.lastArchivedAt && archive.lastArchivedAt > archive.lastFailedAt) return [];
  return [
    problem(
      "backup",
      "critical",
      "wal_archiving_failed",
      "WAL archiving is failing: point-in-time recovery falls behind the 15-minute objective",
    ),
  ];
}

/** OPS-06: a set-up replica that lags or does not answer sends reports to the main database. */
function replicaProblems(replica: ReplicaState | undefined): HealthProblemDto[] {
  if (!replica?.configured || replica.usedForReports) return [];
  const message =
    replica.lagSeconds === null
      ? "The reports replica does not answer; reports read the main database"
      : `The reports replica is ${Math.round(replica.lagSeconds)} s behind; reports read the main database`;
  return [problem("database", "warning", "replica_lagging", message)];
}

const ageMs = (now: Date, at: Date | null): number =>
  at ? now.getTime() - at.getTime() : Number.POSITIVE_INFINITY;

function problem(
  area: HealthProblemDto["area"],
  level: HealthProblemDto["level"],
  code: string,
  message: string,
): HealthProblemDto {
  return { area, level, code, message };
}

function workerProblems(facts: HealthFacts, limits: Thresholds): HealthProblemDto[] {
  const silent =
    ageMs(facts.now, facts.workerLastRunAt) > limits.workerSilentMinutes * MS_PER_MINUTE;
  return [
    ...(silent
      ? [
          problem(
            "worker",
            "critical",
            "worker_silent",
            `No background job has run for more than ${limits.workerSilentMinutes} minutes; the worker may be down`,
          ),
        ]
      : []),
    ...(facts.failingJobs.length > 0
      ? [
          problem(
            "worker",
            "warning",
            "jobs_failing",
            `The latest run failed: ${facts.failingJobs.map((job) => job.job).join(", ")}`,
          ),
        ]
      : []),
  ];
}

function backupProblems(facts: HealthFacts, limits: Thresholds): HealthProblemDto[] {
  const stale = ageMs(facts.now, facts.lastBackupAt) > limits.backupMaxAgeHours * MS_PER_HOUR;
  const restoreDue =
    ageMs(facts.now, facts.lastRestoreTestAt) > limits.restoreTestMaxAgeDays * MS_PER_DAY;
  return [
    ...(facts.latestBackupFailed
      ? [problem("backup", "critical", "backup_failed", "The latest backup failed")]
      : []),
    ...(stale
      ? [
          problem(
            "backup",
            "critical",
            facts.lastBackupAt ? "backup_stale" : "backup_never",
            facts.lastBackupAt
              ? `No successful backup in the last ${limits.backupMaxAgeHours} hours`
              : "No successful backup has been recorded",
          ),
        ]
      : []),
    ...(restoreDue
      ? [
          problem(
            "backup",
            "warning",
            "restore_test_due",
            `No restore test in the last ${limits.restoreTestMaxAgeDays} days`,
          ),
        ]
      : []),
  ];
}

function terminalProblems(facts: HealthFacts): HealthProblemDto[] {
  const offline = facts.terminals.filter((terminal) => terminal.state === "offline");
  const behind = facts.terminals.filter((terminal) => terminal.syncStale);
  return [
    ...(offline.length > 0
      ? [
          problem(
            "terminals",
            "warning",
            "terminals_offline",
            `Offline: ${offline.map((terminal) => terminal.code).join(", ")}`,
          ),
        ]
      : []),
    ...(behind.length > 0
      ? [
          problem(
            "terminals",
            "warning",
            "terminals_sync_stale",
            `Not synced recently: ${behind.map((terminal) => terminal.code).join(", ")}`,
          ),
        ]
      : []),
  ];
}

/** ADM-05: the problems in the facts, most serious first. */
export function healthProblems(facts: HealthFacts, limits: Thresholds): HealthProblemDto[] {
  const all = [
    ...(facts.databaseLatencyMs > SLOW_DATABASE_MS
      ? [
          problem(
            "database",
            "warning",
            "database_slow",
            `The database answered in ${facts.databaseLatencyMs} ms`,
          ),
        ]
      : []),
    ...replicaProblems(facts.replica),
    ...walArchiveProblems(facts.walArchive),
    ...workerProblems(facts, limits),
    ...backupProblems(facts, limits),
    ...terminalProblems(facts),
  ];
  return [
    ...all.filter((item) => item.level === "critical"),
    ...all.filter((item) => item.level === "warning"),
  ];
}

export function healthLevel(problems: readonly HealthProblemDto[]): HealthLevel {
  if (problems.some((item) => item.level === "critical")) return "critical";
  return problems.length > 0 ? "warning" : "ok";
}

export function terminalState(
  terminal: {
    readonly type: string;
    readonly lastSeenAt: Date | null;
    readonly lastSyncAt: Date | null;
  },
  now: Date,
  limits: Thresholds,
): Pick<TerminalHealthDto, "state" | "syncStale"> {
  const seenRecently =
    ageMs(now, terminal.lastSeenAt) <= limits.terminalOfflineMinutes * MS_PER_MINUTE;
  const state: TerminalHealthDto["state"] = seenRecently ? "online" : "offline";
  const syncStale =
    terminal.type === "desktop" &&
    terminal.lastSeenAt !== null &&
    ageMs(now, terminal.lastSyncAt) > limits.syncStaleMinutes * MS_PER_MINUTE;
  return { state: terminal.lastSeenAt === null ? "never" : state, syncStale };
}

function toBackupDto(row: repository.BackupRunRow): BackupRunDto {
  return {
    id: row.id,
    kind: row.kind,
    status: row.status,
    startedAt: row.startedAt.toISOString(),
    finishedAt: row.finishedAt.toISOString(),
    sizeBytes: row.sizeBytes,
    destination: row.destination,
    checksum: row.checksum,
    note: row.note,
  };
}

async function databaseLatencyMs(): Promise<number> {
  const started = performance.now();
  await db.execute(sql`select 1`);
  return Math.round(performance.now() - started);
}

const iso = (value: Date | null): string | null => (value ? value.toISOString() : null);

/** ADM-05: everything the health page shows; terminals of the viewer's branches only. */
export async function systemHealth(
  context: AuthedContext | null,
  now = new Date(),
): Promise<SystemHealthDto> {
  const limits = await getSetting("security.healthThresholds");
  const latency = await databaseLatencyMs();
  const replica = await replicaState();
  const walArchive = await repository.walArchiveState(db);
  const [facts, journal, jobs, recent, lastBackupAt, lastRestoreTestAt, terminalRows] =
    await Promise.all([
      repository.databaseFacts(db),
      repository.migrationJournal(db),
      repository.jobRunStates(db, new Date(now.getTime() - MS_PER_DAY)),
      repository.recentBackupRuns(db, RECENT_BACKUPS),
      repository.lastSucceeded(db, "backup"),
      repository.lastSucceeded(db, "restore_test"),
      repository.activeTerminals(db, context ? context.actor.branchIds : "all"),
    ]);
  const terminals: TerminalHealthDto[] = terminalRows.flatMap((row) =>
    row.type === "online"
      ? []
      : [
          {
            id: row.id,
            code: row.code,
            name: row.name,
            type: row.type,
            branch: row.branch,
            appVersion: row.appVersion,
            lastSeenAt: iso(row.lastSeenAt),
            lastSyncAt: iso(row.lastSyncAt),
            ...terminalState(row, now, limits),
          },
        ],
  );
  const lastRunAt = jobs.reduce<Date | null>(
    (latest, job) =>
      job.lastStartedAt && (!latest || job.lastStartedAt > latest) ? job.lastStartedAt : latest,
    null,
  );
  const failingJobs = jobs.flatMap((job) =>
    job.lastStatus === "failed"
      ? [{ job: job.job, failedAt: iso(job.lastFinishedAt ?? job.lastStartedAt) ?? "" }]
      : [],
  );
  const latestBackup = recent.find((row) => row.kind === "backup");
  const problems = healthProblems(
    {
      now,
      databaseLatencyMs: latency,
      replica,
      ...(walArchive ? { walArchive } : {}),
      workerLastRunAt: lastRunAt,
      failingJobs,
      lastBackupAt,
      latestBackupFailed: latestBackup?.status === "failed",
      lastRestoreTestAt,
      terminals,
    },
    limits,
  );
  const count = (predicate: (row: TerminalHealthDto) => boolean) =>
    terminals.filter(predicate).length;
  return {
    checkedAt: now.toISOString(),
    level: healthLevel(problems),
    problems,
    api: {
      version: env.APP_VERSION,
      environment: env.NODE_ENV,
      startedAt: STARTED_AT.toISOString(),
      uptimeSeconds: Math.floor((now.getTime() - STARTED_AT.getTime()) / MS_PER_SECOND),
    },
    database: {
      latencyMs: latency,
      sizeBytes: facts.sizeBytes,
      migrationsApplied: journal?.applied ?? null,
      lastMigrationAt: iso(journal?.lastAt ?? null),
      replica,
    },
    worker: {
      lastRunAt: iso(lastRunAt),
      runningNow: jobs.reduce((total, job) => total + job.running, 0),
      failedLast24h: jobs.reduce((total, job) => total + job.failedSince, 0),
      failingJobs,
    },
    backup: {
      lastSucceededAt: iso(lastBackupAt),
      lastRestoreTestAt: iso(lastRestoreTestAt),
      recent: recent.map(toBackupDto),
    },
    terminals: {
      total: terminals.length,
      online: count((row) => row.state === "online"),
      offline: count((row) => row.state === "offline"),
      syncStale: count((row) => row.syncStale),
      rows: terminals,
    },
  };
}

/** Problems the owner is told about by the watch job (terminals offline overnight are not). */
const ALERTED: ReadonlySet<string> = new Set([
  "worker_silent",
  "jobs_failing",
  "backup_failed",
  "backup_stale",
  "backup_never",
  "restore_test_due",
  "database_slow",
  "replica_lagging",
  "wal_archiving_failed",
]);

/** Job `system-health-watch`: alerts the owner once a day for each problem still open. */
export async function watchSystemHealth(
  now = new Date(),
): Promise<{ alerted: number; problems: number }> {
  const health = await systemHealth(null, now);
  const date = businessDateOf(now);
  const due = health.problems.filter((item) => ALERTED.has(item.code));
  const written = await Promise.all(
    due.map((item) =>
      notify(db, {
        audience: { roleKey: "owner" },
        branchId: null,
        type: "system.health",
        title: item.message,
        link: HEALTH_PAGE,
        data: { code: item.code, level: item.level, area: item.area, date },
        key: `system.health:${item.code}:${date}`,
      }),
    ),
  );
  return { alerted: written.filter(Boolean).length, problems: health.problems.length };
}

/** `pnpm backup:record`: one backup or restore test, audited; a failure alerts the owner now. */
export async function recordBackup(input: BackupRunInput): Promise<BackupRunDto> {
  const row = await db.transaction(async (tx) => {
    const inserted = await repository.insertBackupRun(tx, input);
    await audit.record(tx, systemContext("script:backup-record"), {
      action: "system.backup_recorded",
      entityType: "backup_run",
      entityId: inserted.id,
      branchId: null,
      after: {
        kind: inserted.kind,
        status: inserted.status,
        sizeBytes: inserted.sizeBytes,
        destination: inserted.destination,
      },
    });
    if (inserted.status === "failed") {
      await notify(tx, {
        audience: { roleKey: "owner" },
        branchId: null,
        type: "system.health",
        title: inserted.kind === "backup" ? "The backup failed" : "The restore test failed",
        body: inserted.note,
        link: HEALTH_PAGE,
        data: { code: `${inserted.kind}_failed`, level: "critical", area: "backup" },
        key: `backup-run:${inserted.id}`,
      });
    }
    return inserted;
  });
  return toBackupDto(row);
}

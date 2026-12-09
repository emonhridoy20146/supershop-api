/**
 * OPS-01: the job admin screen — every job with its schedule and last run, the run log, the
 * dead-letter list (runs that failed on their last attempt), running a job now and retrying.
 */
import {
  CONFLICT_REASONS,
  type JobDefinitionDto,
  type JobName,
  type JobRunDto,
  type JobRunStatus,
  type SortSpec,
} from "@supershop/shared";
import { and, desc, eq, inArray, sql, type SQL } from "drizzle-orm";
import { db } from "../../db/client";
import { jobRuns } from "../../db/schema";
import { getBoss } from "../../jobs/boss";
import { JOB_DEFINITIONS, jobDefinition } from "../../jobs/definitions";
import { conflictError, notFound } from "../../lib/errors";
import { pageWindow } from "../../lib/pagination";
import type { AuthedContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import { assertBranchInScope } from "../inventory/scope";

type RunRow = typeof jobRuns.$inferSelect;

function runDto(row: RunRow): JobRunDto {
  return {
    id: row.id,
    job: row.job,
    status: row.status,
    attempt: row.attempt,
    startedAt: row.startedAt.toISOString(),
    finishedAt: row.finishedAt?.toISOString() ?? null,
    detail: (row.detail as Record<string, unknown> | null) ?? null,
    correlationId: row.correlationId,
  };
}

export async function list(): Promise<JobDefinitionDto[]> {
  const latest = await db
    .selectDistinctOn([jobRuns.job])
    .from(jobRuns)
    .where(
      inArray(
        jobRuns.job,
        JOB_DEFINITIONS.map((job) => job.name),
      ),
    )
    .orderBy(jobRuns.job, desc(jobRuns.startedAt));
  const last = new Map(latest.map((row) => [row.job, row]));
  return JOB_DEFINITIONS.map((job) => {
    const run = last.get(job.name);
    return {
      name: job.name,
      label: job.label,
      description: job.description,
      schedule: job.schedule,
      retryLimit: job.retryLimit,
      lastRun: run ? runDto(run) : null,
    };
  });
}

const DEAD = sql`${jobRuns.status} = 'failed' and ${jobRuns.detail}->>'final' = 'true'`;

export async function runs(query: {
  page: number;
  pageSize: number;
  sort: SortSpec<"startedAt">;
  job?: JobName | undefined;
  status?: JobRunStatus | undefined;
  deadOnly?: boolean;
}): Promise<{ rows: JobRunDto[]; total: number }> {
  const where: SQL | undefined = and(
    query.job ? eq(jobRuns.job, query.job) : undefined,
    query.status ? eq(jobRuns.status, query.status) : undefined,
    query.deadOnly ? DEAD : undefined,
  );
  const { limit, offset } = pageWindow(query);
  const rows = await db
    .select()
    .from(jobRuns)
    .where(where)
    .orderBy(query.sort.direction === "asc" ? jobRuns.startedAt : desc(jobRuns.startedAt))
    .limit(limit)
    .offset(offset);
  const [count] = await db
    .select({ total: sql<number>`count(*)::int` })
    .from(jobRuns)
    .where(where);
  return { rows: rows.map(runDto), total: count?.total ?? 0 };
}

/** Puts the job on its queue now; the worker runs it like a scheduled run. */
export async function runNow(
  context: AuthedContext,
  name: JobName,
  body: { readonly branchId?: string | undefined },
): Promise<{ queued: boolean; jobId: string | null }> {
  const definition = jobDefinition(name);
  if (!definition) throw notFound("Job");
  if (body.branchId) assertBranchInScope(context, body.branchId);
  const boss = await getBoss();
  const jobId = await boss.send(name, {
    requestedBy: context.actor.id,
    correlationId: context.requestId,
    ...(body.branchId ? { branchId: body.branchId } : {}),
  });
  await db.transaction((tx) =>
    audit.record(tx, context, {
      action: "job.run_requested",
      entityType: "system",
      entityId: null,
      branchId: body.branchId ?? null,
      after: { job: name, jobId },
    }),
  );
  return { queued: jobId !== null, jobId };
}

/** A dead-lettered run, sent again. */
export async function retry(context: AuthedContext, runId: string) {
  const [row] = await db.select().from(jobRuns).where(eq(jobRuns.id, runId));
  if (!row) throw notFound("Job run");
  const detail = (row.detail as Record<string, unknown> | null) ?? {};
  if (row.status !== "failed" || detail.final !== true) {
    throw conflictError(
      CONFLICT_REASONS.INVALID_STATE,
      "Only runs that failed on their last attempt are retried",
    );
  }
  const definition = jobDefinition(row.job);
  if (!definition) throw notFound("Job");
  return runNow(context, definition.name, {});
}

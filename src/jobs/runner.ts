/**
 * Runs one job and keeps its run log in `job_runs` (status, attempt, what it did or the error).
 * OPS-02 (D-233): the run works inside a correlation context (the queuing request's id for a
 * manual run, else `job:<name>:<run id>`), so its log lines, run row and error report match.
 */
import { eq } from "drizzle-orm";
import { db } from "../db/client";
import { jobRuns } from "../db/schema";
import { withCorrelation } from "../lib/correlation";
import { reportError } from "../lib/error-tracking";
import { newId } from "../lib/ids";
import { logger } from "../lib/logger";
import type { JobData, JobDefinition } from "./definitions";

export function runJob(
  definition: JobDefinition,
  data: JobData = {},
  attempt = 1,
): Promise<Record<string, unknown>> {
  const id = newId();
  const correlationId = data.correlationId ?? `job:${definition.name}:${id}`;
  return withCorrelation(correlationId, () =>
    recordRun(definition, data, attempt, { id, correlationId }),
  );
}

async function recordRun(
  definition: JobDefinition,
  data: JobData,
  attempt: number,
  { id, correlationId }: { id: string; correlationId: string },
): Promise<Record<string, unknown>> {
  await db
    .insert(jobRuns)
    .values({ id, job: definition.name, attempt, status: "running", correlationId });
  const started = Date.now();
  try {
    const detail = await definition.run(data);
    await db
      .update(jobRuns)
      .set({
        status: "succeeded",
        finishedAt: new Date(),
        detail: { ...detail, ms: Date.now() - started },
      })
      .where(eq(jobRuns.id, id));
    return detail;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    // The last attempt's failure puts the job on the dead-letter list (OPS-01).
    const final = attempt > definition.retryLimit;
    await db
      .update(jobRuns)
      .set({
        status: "failed",
        finishedAt: new Date(),
        detail: { error: message, final, ms: Date.now() - started },
      })
      .where(eq(jobRuns.id, id));
    logger.error({ err: error, job: definition.name, attempt }, "job failed");
    reportError(error, { job: definition.name, attempt: String(attempt), final: String(final) });
    throw error;
  }
}

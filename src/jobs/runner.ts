/** Runs one job and keeps its run log in `job_runs` (status, attempt, what it did or the error). */
import { eq } from "drizzle-orm";
import { db } from "../db/client";
import { jobRuns } from "../db/schema";
import { newId } from "../lib/ids";
import { logger } from "../lib/logger";
import type { JobData, JobDefinition } from "./definitions";

export async function runJob(
  definition: JobDefinition,
  data: JobData = {},
  attempt = 1,
): Promise<Record<string, unknown>> {
  const id = newId();
  await db.insert(jobRuns).values({ id, job: definition.name, attempt, status: "running" });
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
    throw error;
  }
}

/**
 * The worker process (docs/02-architecture.md §2): works the pg-boss queues and keeps the job
 * schedules. Started next to the API from the same codebase: `pnpm worker`.
 */
import { closeDatabase } from "./db/client";
import { closeReplica } from "./db/replica";
import { getBoss, JOB_TIME_ZONE, stopBoss } from "./jobs/boss";
import { JOB_DEFINITIONS, type JobData } from "./jobs/definitions";
import { runJob } from "./jobs/runner";
import { flushErrorTracking, initErrorTracking, reportError } from "./lib/error-tracking";
import { logger } from "./lib/logger";

initErrorTracking("worker");

async function main(): Promise<void> {
  const boss = await getBoss({ worker: true });
  for (const definition of JOB_DEFINITIONS) {
    await boss.schedule(definition.name, definition.schedule, null, { tz: JOB_TIME_ZONE });
    await boss.work<JobData>(definition.name, { includeMetadata: true }, async ([job]) => {
      if (!job) return;
      await runJob(definition, job.data ?? {}, job.retryCount + 1);
    });
  }
  logger.info({ jobs: JOB_DEFINITIONS.length }, "worker started");
}

function shutdown(signal: string): void {
  logger.info(`${signal} received, stopping the worker`);
  void stopBoss()
    .then(() => closeDatabase())
    .then(() => closeReplica())
    .then(() => flushErrorTracking())
    .then(() => process.exit(0));
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));

main().catch((error: unknown) => {
  logger.fatal({ err: error }, "worker failed to start");
  reportError(error, { phase: "start" });
  void flushErrorTracking().finally(() => process.exit(1));
});

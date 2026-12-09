/**
 * The pg-boss queue (docs/02-architecture.md §3), in its own `pgboss` schema of the API database.
 * The worker process works the queues and keeps the schedules; the API only sends jobs (a manual
 * run, a retry) and reads the dead-letter queue.
 */
import { PgBoss } from "pg-boss";
import { env } from "../config/env";
import { JOB_DEFINITIONS } from "./definitions";
import { QUEUE_SCHEMA } from "./queue-schema";

export const DEAD_LETTER_QUEUE = "dead-letter";
export const JOB_TIME_ZONE = "Asia/Dhaka";

let boss: PgBoss | undefined;
let starting: Promise<PgBoss> | undefined;

/** The shared instance; `worker` turns on scheduling and maintenance (the worker process only). */
export function getBoss(options: { worker?: boolean } = {}): Promise<PgBoss> {
  if (boss) return Promise.resolve(boss);
  if (!starting) {
    const instance = new PgBoss({
      connectionString: env.DATABASE_URL,
      schema: QUEUE_SCHEMA,
      application_name: options.worker ? "supershop-worker" : "supershop-api",
      // D-245: in production the migration step installs and upgrades the queue schema; the
      // runtime role may not change it, so the API and worker only check its version.
      migrate: env.NODE_ENV !== "production",
      schedule: options.worker === true,
      supervise: options.worker === true,
    });
    starting = instance.start().then(async (started) => {
      await ensureQueues(started);
      boss = started;
      return started;
    });
  }
  return starting;
}

export async function ensureQueues(instance: PgBoss): Promise<void> {
  if (!(await instance.getQueue(DEAD_LETTER_QUEUE))) {
    await instance.createQueue(DEAD_LETTER_QUEUE, { retentionSeconds: 30 * 24 * 3600 });
  }
  for (const job of JOB_DEFINITIONS) {
    if (await instance.getQueue(job.name)) continue;
    await instance.createQueue(job.name, {
      retryLimit: job.retryLimit,
      retryDelay: 60,
      retryBackoff: true,
      deadLetter: DEAD_LETTER_QUEUE,
    });
  }
}

export async function stopBoss(): Promise<void> {
  const current = boss ?? (starting ? await starting.catch(() => undefined) : undefined);
  boss = undefined;
  starting = undefined;
  if (current) await current.stop({ graceful: true });
}

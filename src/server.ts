import cluster from "node:cluster";
import { createApp } from "./app";
import { env } from "./config/env";
import { closeDatabase } from "./db/client";
import { closeReplica } from "./db/replica";
import { stopBoss } from "./jobs/boss";
import { flushErrorTracking, initErrorTracking } from "./lib/error-tracking";
import { logger } from "./lib/logger";

/** A worker that dies within this long of starting is not restarted (it would only loop). */
const RESTART_GRACE_MS = 10_000;

/**
 * 8.5 (D-242): with `API_WORKERS` above 1 this process only forks the API processes, which share
 * the port; rate-limit counters live in PostgreSQL, so every process counts against one limit.
 */
function runPrimary(): void {
  const startedAt = new Map<number, number>();
  let stopping = false;
  const fork = (): void => {
    const worker = cluster.fork();
    startedAt.set(worker.id, Date.now());
  };
  Array.from({ length: env.API_WORKERS }).forEach(fork);
  logger.info(`API primary started ${String(env.API_WORKERS)} workers`);
  cluster.on("exit", (worker, code, signal) => {
    const lived = Date.now() - (startedAt.get(worker.id) ?? 0);
    startedAt.delete(worker.id);
    if (stopping) return;
    logger.error({ pid: worker.process.pid, code, signal }, "API worker exited");
    if (lived > RESTART_GRACE_MS) fork();
    if (Object.keys(cluster.workers ?? {}).length === 0) process.exit(1);
  });
  const stop = (signal: NodeJS.Signals): void => {
    stopping = true;
    logger.info(`${signal} received, stopping API workers`);
    Object.values(cluster.workers ?? {}).forEach((worker) => worker?.process.kill(signal));
    cluster.on("exit", () => {
      if (Object.keys(cluster.workers ?? {}).length === 0) process.exit(0);
    });
  };
  process.on("SIGTERM", () => stop("SIGTERM"));
  process.on("SIGINT", () => stop("SIGINT"));
}

async function closeAll(): Promise<never> {
  await stopBoss();
  await closeDatabase();
  await closeReplica();
  await flushErrorTracking();
  return process.exit(0);
}

function runServer(): void {
  initErrorTracking("api");

  // Scheduled work runs in the worker process (`src/worker.ts`, task 4.10), not here.
  const server = createApp().listen(env.API_PORT, () => {
    logger.info(`API listening on http://localhost:${String(env.API_PORT)}`);
  });

  let closing = false;
  const shutdown = (signal: string): void => {
    if (closing) return;
    closing = true;
    logger.info(`${signal} received, shutting down`);
    server.close(() => {
      void closeAll();
    });
  };

  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}

if (env.API_WORKERS > 1 && cluster.isPrimary) runPrimary();
else runServer();

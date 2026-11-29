import { createApp } from "./app";
import { env } from "./config/env";
import { closeDatabase } from "./db/client";
import { partitionMaintenanceJob } from "./jobs/partitions";
import { startScheduler } from "./jobs/scheduler";
import { logger } from "./lib/logger";

const server = createApp().listen(env.API_PORT, () => {
  logger.info(`API listening on http://localhost:${env.API_PORT}`);
});

const scheduler = startScheduler([partitionMaintenanceJob], logger);

function shutdown(signal: string): void {
  logger.info(`${signal} received, shutting down`);
  scheduler.stop();
  server.close(() => {
    void closeDatabase().then(() => process.exit(0));
  });
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));

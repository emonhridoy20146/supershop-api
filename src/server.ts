import { createApp } from "./app";
import { env } from "./config/env";
import { closeDatabase } from "./db/client";
import { stopBoss } from "./jobs/boss";
import { logger } from "./lib/logger";

// Scheduled work runs in the worker process (`src/worker.ts`, task 4.10), not here.
const server = createApp().listen(env.API_PORT, () => {
  logger.info(`API listening on http://localhost:${env.API_PORT}`);
});

function shutdown(signal: string): void {
  logger.info(`${signal} received, shutting down`);
  server.close(() => {
    void stopBoss()
      .then(() => closeDatabase())
      .then(() => process.exit(0));
  });
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));

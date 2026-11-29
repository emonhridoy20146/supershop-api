import { db } from "../db/client";
import { ensurePartitions } from "../db/migrate";
import { logger } from "../lib/logger";
import type { ScheduledJob } from "./scheduler";

const DAY_MS = 24 * 60 * 60 * 1000;

/** Keeps monthly partitions three months ahead for every partitioned table (docs/03 §2a). */
export const partitionMaintenanceJob: ScheduledJob = {
  name: "partition-maintenance",
  intervalMs: DAY_MS,
  runAtStart: true,
  async run() {
    const created = await ensurePartitions(db);
    if (created > 0) logger.info({ created }, "monthly partitions created");
  },
};

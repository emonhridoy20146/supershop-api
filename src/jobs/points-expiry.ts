import { logger } from "../lib/logger";
import { newId } from "../lib/ids";
import { systemContext } from "../lib/request-context";
import { expireAllDue } from "../modules/customers/points.service";
import type { ScheduledJob } from "./scheduler";

const HOUR_MS = 60 * 60 * 1000;

/**
 * Expires unused loyalty points whose lots have come due (CUS-03, docs/07 §11.3), oldest lots
 * first. Runs hourly so a restart never skips a day; a second run on the same day finds nothing
 * left to expire. Each customer is handled in its own transaction under a lock on the balance.
 */
export const pointsExpiryJob: ScheduledJob = {
  name: "points-expiry",
  intervalMs: HOUR_MS,
  runAtStart: false,
  async run() {
    const result = await expireAllDue(systemContext(`job-points-expiry-${newId()}`));
    if (result.points > 0) logger.info(result, "loyalty points expired");
  },
};

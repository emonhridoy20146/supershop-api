import { logger } from "../lib/logger";
import { newId } from "../lib/ids";
import { systemContext } from "../lib/request-context";
import { applyDue } from "../modules/pricing/price-changes.service";
import type { ScheduledJob } from "./scheduler";

const MINUTE_MS = 60 * 1000;

/**
 * Applies scheduled price changes when their time comes (PRC-02), every minute, oldest first.
 * A change whose price is by then above the SKU's MRP is marked failed and audited instead.
 * Safe on several instances: each change is taken with `SKIP LOCKED`.
 */
export const priceChangesJob: ScheduledJob = {
  name: "scheduled-price-changes",
  intervalMs: MINUTE_MS,
  runAtStart: true,
  async run() {
    const result = await applyDue(systemContext(`job-price-changes-${newId()}`));
    if (result.applied > 0) logger.info(result, "scheduled price changes applied");
    if (result.failed > 0) logger.warn(result, "scheduled price changes failed the MRP guard");
  },
};

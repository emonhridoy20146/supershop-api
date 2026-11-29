import { logger } from "../lib/logger";
import { refreshAllOverdue } from "../modules/credit/credit-ledger.service";
import type { ScheduledJob } from "./scheduler";

const HOUR_MS = 60 * 60 * 1000;

/**
 * Credit bills fall due with no write to the account, so the cached `overdue_since` (shown in
 * lists and synced to terminals) is refreshed hourly. The sale-time check never relies on the
 * cache: it reads the open items under the account lock (docs/07 §8.2).
 */
export const creditOverdueJob: ScheduledJob = {
  name: "credit-overdue-refresh",
  intervalMs: HOUR_MS,
  runAtStart: true,
  async run() {
    const changed = await refreshAllOverdue();
    if (changed > 0) logger.info({ changed }, "credit overdue dates refreshed");
  },
};

import { logger } from "../lib/logger";
import { checkIntegrity } from "../modules/inventory/stock.service";
import type { ScheduledJob } from "./scheduler";

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Nightly check that cached stock levels equal the sum of their movements (docs/03-database.md
 * §3.1, §3.6). A mismatch is logged at error level and never corrected automatically; task 4.11
 * adds the owner notification. Read-only, so safe on several instances.
 */
export const stockIntegrityJob: ScheduledJob = {
  name: "stock-integrity-check",
  intervalMs: DAY_MS,
  runAtStart: false,
  async run() {
    const result = await checkIntegrity();
    if (result.ok) {
      logger.info({ checkedLevels: result.checkedLevels }, "stock levels match the ledger");
    } else {
      logger.error(
        { mismatches: result.mismatches.slice(0, 20), checkedLevels: result.checkedLevels },
        "STOCK LEVELS DO NOT MATCH THE LEDGER",
      );
    }
  },
};

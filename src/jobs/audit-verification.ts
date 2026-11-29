import { logger } from "../lib/logger";
import { verifyChain } from "../modules/audit/audit.service";
import type { ScheduledJob } from "./scheduler";

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Nightly audit hash-chain check (docs/06-security.md §9). A failure is logged at error level;
 * task 4.11 adds the owner notification. Read-only, so safe on several instances.
 */
export const auditVerificationJob: ScheduledJob = {
  name: "audit-chain-verification",
  intervalMs: DAY_MS,
  runAtStart: false,
  async run() {
    const result = await verifyChain();
    if (result.ok) {
      logger.info({ checkedRows: result.checkedRows }, "audit chain verified");
    } else {
      logger.error(
        { problem: result.problem, checkedRows: result.checkedRows },
        "AUDIT CHAIN BROKEN",
      );
    }
  },
};

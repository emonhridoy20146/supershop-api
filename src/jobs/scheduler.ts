import type { Logger } from "pino";

/**
 * In-process scheduler for the few maintenance jobs of phase 1. Task 4.10 moves scheduled work
 * to the pg-boss worker process; until then each API instance runs these jobs itself, so every
 * job must be idempotent and safe to run on several instances at once.
 */
export interface ScheduledJob {
  readonly name: string;
  readonly intervalMs: number;
  readonly runAtStart: boolean;
  readonly run: () => Promise<void>;
}

export interface Scheduler {
  stop(): void;
}

export function startScheduler(jobs: readonly ScheduledJob[], log: Logger): Scheduler {
  const timers: NodeJS.Timeout[] = [];

  for (const job of jobs) {
    let running = false;
    const execute = async () => {
      if (running) {
        log.warn({ job: job.name }, "job still running; skipping this run");
        return;
      }
      running = true;
      const started = Date.now();
      try {
        await job.run();
        log.info({ job: job.name, ms: Date.now() - started }, "job finished");
      } catch (err) {
        log.error({ err, job: job.name }, "job failed");
      } finally {
        running = false;
      }
    };
    if (job.runAtStart) void execute();
    const timer = setInterval(() => void execute(), job.intervalMs);
    timer.unref();
    timers.push(timer);
  }

  return {
    stop() {
      for (const timer of timers) clearInterval(timer);
    },
  };
}

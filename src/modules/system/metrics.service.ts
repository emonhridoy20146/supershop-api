/**
 * OPS-02 (D-233): gauges read when Prometheus scrapes `/metrics`: the database pool of this API
 * process, and the system health (ADM-05) that also covers the worker, backups and terminals.
 * The health read is cached briefly so a scrape every few seconds costs one read.
 */
import type { SystemHealthDto } from "@supershop/shared";
import { Gauge } from "prom-client";
import { pool } from "../../db/client";
import { METRIC_PREFIX, registry } from "../../lib/metrics";
import { systemHealth } from "./health.service";

const HEALTH_CACHE_MS = 15_000;
const MS_PER_SECOND = 1000;
/** Health level as a number for alert rules: ok, warning, critical. */
const LEVEL_ORDER = ["ok", "warning", "critical"] as const;

let cached: { at: number; health: Promise<SystemHealthDto> } | undefined;

async function readHealth(): Promise<SystemHealthDto> {
  try {
    return await systemHealth(null);
  } catch (error) {
    cached = undefined;
    throw error;
  }
}

/** The health for this scrape, shared by the gauges; a failed read is not kept. */
function currentHealth(now = Date.now()): Promise<SystemHealthDto> {
  if (cached && now - cached.at < HEALTH_CACHE_MS) return cached.health;
  cached = { at: now, health: readHealth() };
  return cached.health;
}

export function resetHealthCache(): void {
  cached = undefined;
}

const seconds = (iso: string | null): number =>
  iso === null ? 0 : Date.parse(iso) / MS_PER_SECOND;

new Gauge({
  name: `${METRIC_PREFIX}db_pool_connections`,
  help: "Connections of this process's database pool, by state",
  labelNames: ["state"] as const,
  registers: [registry],
  collect() {
    this.set({ state: "total" }, pool.totalCount);
    this.set({ state: "idle" }, pool.idleCount);
    this.set({ state: "waiting" }, pool.waitingCount);
  },
});

new Gauge({
  name: `${METRIC_PREFIX}health_level`,
  help: "System health: 0 ok, 1 warning, 2 critical (GET /system/health)",
  registers: [registry],
  async collect() {
    this.set(LEVEL_ORDER.indexOf((await currentHealth()).level));
  },
});

new Gauge({
  name: `${METRIC_PREFIX}health_problem`,
  help: "1 for each open health problem, by code and level",
  labelNames: ["code", "level"] as const,
  registers: [registry],
  async collect() {
    const { problems } = await currentHealth();
    this.reset();
    problems.forEach((problem) => this.set({ code: problem.code, level: problem.level }, 1));
  },
});

new Gauge({
  name: `${METRIC_PREFIX}db_latency_seconds`,
  help: "Round trip of a trivial query, as measured by the health check",
  registers: [registry],
  async collect() {
    this.set((await currentHealth()).database.latencyMs / MS_PER_SECOND);
  },
});

new Gauge({
  name: `${METRIC_PREFIX}db_replica_lag_seconds`,
  help: "Seconds the reports replica is behind; -1 when set up but not answering (absent when none)",
  registers: [registry],
  async collect() {
    this.reset();
    const { replica } = (await currentHealth()).database;
    if (replica.configured) this.set(replica.lagSeconds ?? -1);
  },
});

new Gauge({
  name: `${METRIC_PREFIX}db_size_bytes`,
  help: "Size of the database",
  registers: [registry],
  async collect() {
    this.set((await currentHealth()).database.sizeBytes);
  },
});

new Gauge({
  name: `${METRIC_PREFIX}worker_last_run_timestamp_seconds`,
  help: "When the worker last started a job (0 = never)",
  registers: [registry],
  async collect() {
    this.set(seconds((await currentHealth()).worker.lastRunAt));
  },
});

new Gauge({
  name: `${METRIC_PREFIX}job_failures_24h`,
  help: "Job runs that failed in the last 24 hours",
  registers: [registry],
  async collect() {
    this.set((await currentHealth()).worker.failedLast24h);
  },
});

new Gauge({
  name: `${METRIC_PREFIX}job_failing`,
  help: "1 for each job whose latest run failed",
  labelNames: ["job"] as const,
  registers: [registry],
  async collect() {
    const { failingJobs } = (await currentHealth()).worker;
    this.reset();
    failingJobs.forEach((item) => this.set({ job: item.job }, 1));
  },
});

new Gauge({
  name: `${METRIC_PREFIX}backup_last_success_timestamp_seconds`,
  help: "When the last backup succeeded (0 = never)",
  registers: [registry],
  async collect() {
    this.set(seconds((await currentHealth()).backup.lastSucceededAt));
  },
});

new Gauge({
  name: `${METRIC_PREFIX}backup_last_restore_test_timestamp_seconds`,
  help: "When a restore was last tested (0 = never)",
  registers: [registry],
  async collect() {
    this.set(seconds((await currentHealth()).backup.lastRestoreTestAt));
  },
});

new Gauge({
  name: `${METRIC_PREFIX}terminals`,
  help: "POS terminals, by state",
  labelNames: ["state"] as const,
  registers: [registry],
  async collect() {
    const { terminals } = await currentHealth();
    this.set({ state: "total" }, terminals.total);
    this.set({ state: "online" }, terminals.online);
    this.set({ state: "offline" }, terminals.offline);
    this.set({ state: "sync_stale" }, terminals.syncStale);
  },
});

/** The exposition text for one scrape. */
export async function scrape(): Promise<{ contentType: string; body: string }> {
  return { contentType: registry.contentType, body: await registry.metrics() };
}

/**
 * OPS-06 (D-235): the read replica that reports and analytics read from. Unset, or lagging past
 * `DATABASE_REPLICA_MAX_LAG_SECONDS`, or not answering: reads go to the main database. The
 * replica's sessions are read-only, so a report can never write through it.
 */
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import { env } from "../config/env";
import { logger } from "../lib/logger";
import { db, type Db } from "./client";
import * as schema from "./schema/index";

const LAG_CACHE_MS = 15_000;
const REPLICA_POOL_SHARE = 2;
const CONNECT_TIMEOUT_MS = 3_000;

export interface ReplicaState {
  readonly configured: boolean;
  /** Seconds behind the main database; null when not set up or not answering. */
  readonly lagSeconds: number | null;
  readonly usedForReports: boolean;
}

function replicaPool(url: string): pg.Pool {
  const replica = new pg.Pool({
    connectionString: url,
    max: Math.max(1, Math.ceil(env.DATABASE_POOL_MAX / REPLICA_POOL_SHARE)),
    application_name: "supershop-api-reports",
    connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
    options: "-c default_transaction_read_only=on",
  });
  replica.on("error", (err) => {
    logger.error({ err }, "idle replica client failed");
  });
  return replica;
}

const pool = env.DATABASE_REPLICA_URL ? replicaPool(env.DATABASE_REPLICA_URL) : null;
const replicaDb: Db | null = pool ? drizzle(pool, { schema, casing: "snake_case" }) : null;

let cached: { state: ReplicaState; at: number } | null = null;

/** Whether a measured lag lets reports read from the replica. */
export function replicaUsable(lagSeconds: number | null, maxLagSeconds: number): boolean {
  return lagSeconds !== null && lagSeconds <= maxLagSeconds;
}

/** Lag on the replica: 0 once it has replayed all it received, else the age of the last replay. */
async function measureLag(replica: Db): Promise<number | null> {
  try {
    const result = await replica.execute<{ lag: number | string | null }>(sql`select case
        when not pg_is_in_recovery() then 0
        when pg_last_wal_receive_lsn() = pg_last_wal_replay_lsn() then 0
        else extract(epoch from now() - pg_last_xact_replay_timestamp())
      end as lag`);
    const lag = result.rows[0]?.lag;
    return lag === null || lag === undefined ? null : Math.max(0, Number(lag));
  } catch (err) {
    logger.warn({ err }, "read replica did not answer");
    return null;
  }
}

/** The replica's state, measured at most every 15 s. */
export async function replicaState(now = Date.now()): Promise<ReplicaState> {
  if (!replicaDb) return { configured: false, lagSeconds: null, usedForReports: false };
  if (cached && now - cached.at < LAG_CACHE_MS) return cached.state;
  const lagSeconds = await measureLag(replicaDb);
  const state = {
    configured: true,
    lagSeconds,
    usedForReports: replicaUsable(lagSeconds, env.DATABASE_REPLICA_MAX_LAG_SECONDS),
  };
  cached = { state, at: now };
  return state;
}

/** Where a report or analytics read goes: the replica when it is set up and current. */
export async function reportDb(): Promise<Db> {
  if (!replicaDb) return db;
  const { usedForReports } = await replicaState();
  return usedForReports ? replicaDb : db;
}

export async function closeReplica(): Promise<void> {
  await pool?.end();
}

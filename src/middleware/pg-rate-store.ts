/**
 * 8.5 (D-242): an express-rate-limit store in PostgreSQL, so every API instance counts against
 * the same limit (docs/06 §6). Windows run on the database clock; the key is an HMAC of the
 * limiter key under the session secret, so the table holds no phone number, e-mail or address.
 */
import { createHmac } from "node:crypto";
import { sql } from "drizzle-orm";
import type { ClientRateLimitInfo, Options, Store } from "express-rate-limit";
import { env } from "../config/env";
import { db } from "../db/client";

const DEFAULT_WINDOW_MS = 60_000;

interface CounterRow extends Record<string, unknown> {
  readonly hits: number;
  readonly reset_at: Date | string;
}

function counterKey(key: string): string {
  return createHmac("sha256", env.SESSION_SECRET).update(`rate-limit:${key}`).digest("hex");
}

function infoOf(row: CounterRow | undefined): ClientRateLimitInfo | undefined {
  if (!row) return undefined;
  return { totalHits: Number(row.hits), resetTime: new Date(row.reset_at) };
}

/** Removes counters whose window has ended (the data-retention job). */
export async function purgeRateLimitCounters(): Promise<number> {
  const result = await db.execute(sql`delete from rate_limit_counters where reset_at < now()`);
  return result.rowCount ?? 0;
}

export function postgresRateLimitStore(): Store {
  let windowMs = DEFAULT_WINDOW_MS;
  const window = (): string => `${String(windowMs)} milliseconds`;
  return {
    localKeys: false,
    init: (options: Options) => {
      windowMs = options.windowMs;
    },
    get: async (key) => {
      const result = await db.execute<CounterRow>(sql`
        select hits, reset_at from rate_limit_counters
        where key = ${counterKey(key)} and reset_at > now()`);
      return infoOf(result.rows[0]);
    },
    increment: async (key) => {
      // A window that has ended starts again at one hit.
      const result = await db.execute<CounterRow>(sql`
        insert into rate_limit_counters as c (key, hits, reset_at)
        values (${counterKey(key)}, 1, now() + ${window()}::interval)
        on conflict (key) do update set
          hits = case when c.reset_at <= now() then 1 else c.hits + 1 end,
          reset_at = case when c.reset_at <= now() then excluded.reset_at else c.reset_at end
        returning hits, reset_at`);
      return infoOf(result.rows[0]) ?? { totalHits: 1, resetTime: undefined };
    },
    decrement: async (key) => {
      await db.execute(sql`
        update rate_limit_counters set hits = greatest(hits - 1, 0)
        where key = ${counterKey(key)} and reset_at > now()`);
    },
    resetKey: async (key) => {
      await db.execute(sql`delete from rate_limit_counters where key = ${counterKey(key)}`);
    },
    resetAll: async () => {
      await db.execute(sql`delete from rate_limit_counters`);
    },
  };
}

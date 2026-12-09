import { sql } from "drizzle-orm";
import type { Options } from "express-rate-limit";
import { beforeEach, describe, expect, it } from "vitest";
import { db } from "../db/client";
import { postgresRateLimitStore, purgeRateLimitCounters } from "./pg-rate-store";

const MINUTE = 60_000;

function storeWithWindow(windowMs: number) {
  const store = postgresRateLimitStore();
  store.init?.({ windowMs } as Options);
  return store;
}

async function storedKeys(): Promise<string[]> {
  const result = await db.execute<{ key: string }>(sql`select key from rate_limit_counters`);
  return result.rows.map((row) => row.key);
}

describe("PostgreSQL rate-limit store (8.5, D-242)", () => {
  beforeEach(async () => {
    await db.execute(sql`delete from rate_limit_counters where true`);
  });

  it("counts one limit across processes, keyed by an HMAC of the limiter key", async () => {
    const first = storeWithWindow(MINUTE);
    const second = storeWithWindow(MINUTE);
    const key = "otp-phone:01712345678";
    expect((await first.increment(key)).totalHits).toBe(1);
    expect((await second.increment(key)).totalHits).toBe(2);
    const third = await first.increment(key);
    expect(third.totalHits).toBe(3);
    expect(third.resetTime?.getTime()).toBeGreaterThan(Date.now());

    const keys = await storedKeys();
    expect(keys).toHaveLength(1);
    expect(keys[0]).toHaveLength(64);
    expect(keys[0]).not.toContain("01712345678");

    await second.decrement(key);
    expect((await first.get?.(key))?.totalHits).toBe(2);
    await first.resetKey(key);
    expect(await second.get?.(key)).toBeUndefined();
  });

  it("starts a fresh window once the last one ends, and purges ended windows", async () => {
    const store = storeWithWindow(1);
    const key = "login-ip:203.0.113.9";
    await store.increment(key);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(await store.get?.(key)).toBeUndefined();
    expect((await store.increment(key)).totalHits).toBe(1);

    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(await purgeRateLimitCounters()).toBe(1);
    expect(await storedKeys()).toEqual([]);
  });

  it("never lets a decrement go below zero", async () => {
    const store = storeWithWindow(MINUTE);
    const key = "pin:someone";
    await store.increment(key);
    await store.decrement(key);
    await store.decrement(key);
    expect((await store.get?.(key))?.totalHits).toBe(0);
  });
});

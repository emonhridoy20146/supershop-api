import { readFileSync } from "node:fs";
import type { ErrorEvent } from "@sentry/node";
import { eq } from "drizzle-orm";
import { Router } from "express";
import request from "supertest";
import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../../app";
import { db } from "../../db/client";
import { jobRuns } from "../../db/schema";
import { JOB_DEFINITIONS } from "../../jobs/definitions";
import { runJob } from "../../jobs/runner";
import { acceptedCorrelationId, currentCorrelationId } from "../../lib/correlation";
import { scrubEvent } from "../../lib/error-tracking";
import { registry } from "../../lib/metrics";
import { resetRateLimits } from "../../middleware/rate-limit";
import { tokenMatches } from "./metrics.routes";
import { resetHealthCache } from "./metrics.service";

const TOKEN = "metrics-token-metrics-token-metrics-token";

const app = createApp({
  metricsToken: TOKEN,
  mount: (instance) => {
    const probe = Router();
    probe.get("/:id", async (_req, res) => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      res.json({ data: { correlationId: currentCorrelationId() ?? null } });
    });
    instance.use("/api/v1/test-correlation", probe);
  },
});

beforeEach(() => {
  resetRateLimits();
  resetHealthCache();
});

describe("Correlation ids (OPS-02, D-233)", () => {
  it("keeps a well-formed inbound X-Request-Id through async work, replaces a bad one", async () => {
    const inbound = "edge-3f2a9c1e7b4d4e0f";
    const kept = await request(app).get("/api/v1/test-correlation/1").set("X-Request-Id", inbound);
    expect(kept.headers["x-request-id"]).toBe(inbound);
    expect(kept.body.data.correlationId).toBe(inbound);

    const bad = await request(app)
      .get("/api/v1/test-correlation/2")
      .set("X-Request-Id", "short id with spaces");
    // A new UUID: matches "3f2a9c1e-7b4d-4e0f-9a51-2c6d8e7f1a0b", not "short id". https://regex101.com/r/Hc4lFZ/1
    expect(bad.headers["x-request-id"]).toMatch(/^[0-9a-f-]{36}$/);
    expect(bad.body.data.correlationId).toBe(bad.headers["x-request-id"]);

    expect(acceptedCorrelationId("x".repeat(129))).not.toBe("x".repeat(129));
    expect(acceptedCorrelationId("abc:def.123_45")).toBe("abc:def.123_45");
  });

  it("records the correlation id on a job run", async () => {
    const [template] = JOB_DEFINITIONS;
    if (!template) throw new Error("no job definitions");
    const definition = {
      ...template,
      run: () => Promise.resolve({ seen: currentCorrelationId() ?? null }),
    };
    const detail = await runJob(definition, { correlationId: "req-from-manual-run-1" });
    expect(detail).toEqual({ seen: "req-from-manual-run-1" });
    const [manual] = await db
      .select()
      .from(jobRuns)
      .where(eq(jobRuns.correlationId, "req-from-manual-run-1"));
    expect(manual?.status).toBe("succeeded");

    const scheduled = await runJob(definition);
    // A scheduled run's own id: matches "job:<name>:<run id>", not "req-…". https://regex101.com/r/2bDq5n/1
    expect(String(scheduled.seen)).toMatch(new RegExp(`^job:${template.name}:`));
  });
});

describe("Metrics and readiness (OPS-02, D-233)", () => {
  it("serves /metrics only with the bearer token, labelled by route pattern", async () => {
    expect((await request(createApp()).get("/metrics")).status).toBe(404);
    expect((await request(app).get("/metrics")).status).toBe(401);
    expect(
      (await request(app).get("/metrics").set("Authorization", "Bearer wrong-token")).status,
    ).toBe(401);

    await request(app).get("/api/v1/health");
    await request(app).get("/api/v1/test-correlation/7d0f6a6e-0000-4000-8000-000000000001");
    const scraped = await request(app).get("/metrics").set("Authorization", `Bearer ${TOKEN}`);
    expect(scraped.status).toBe(200);
    expect(scraped.headers["content-type"]).toContain("text/plain");
    expect(scraped.text).toContain(
      'supershop_http_requests_total{method="GET",route="/api/v1/health/",status="200"}',
    );
    expect(scraped.text).toContain('route="/api/v1/test-correlation/:id"');
    expect(scraped.text).not.toContain("7d0f6a6e-0000-4000-8000-000000000001");
    // The gauge line: matches "supershop_health_level 1", not "supershop_health_level{". https://regex101.com/r/xU3m8T/1
    expect(scraped.text).toMatch(/supershop_health_level \d/);
    expect(scraped.text).toContain('supershop_db_pool_connections{state="total"}');
    expect(scraped.text).toContain("supershop_process_resident_memory_bytes");
  });

  it("answers the readiness check when the database is reachable", async () => {
    const ready = await request(app).get("/api/v1/health/ready");
    expect(ready.status).toBe(200);
    expect(ready.body.data.status).toBe("ready");
  });

  it("compares the metrics token in constant time and only as a bearer", () => {
    expect(tokenMatches(`Bearer ${TOKEN}`, TOKEN)).toBe(true);
    expect(tokenMatches(TOKEN, TOKEN)).toBe(false);
    expect(tokenMatches(undefined, TOKEN)).toBe(false);
    expect(tokenMatches("Bearer x", TOKEN)).toBe(false);
  });

  it("uses only metrics that exist in its alert rules", () => {
    const rules = readFileSync(
      new URL("../../../ops/prometheus/alerts.yml", import.meta.url),
      "utf8",
    );
    // Metric names: matches "supershop_db_size_bytes", not "supershop-api". https://regex101.com/r/9mWc1K/1
    const used = new Set(rules.match(/supershop_[a-z0-9_]+/g) ?? []);
    expect(used.size).toBeGreaterThan(5);
    const missing = [...used].filter(
      // Histogram series suffix: matches "_bucket" in "x_seconds_bucket", not "x_total". https://regex101.com/r/Lq7Vb0/1
      (name) => !registry.getSingleMetric(name.replace(/_(bucket|sum|count)$/, "")),
    );
    expect(missing).toEqual([]);
  });
});

describe("Error reports (OPS-02, D-233)", () => {
  it("strips request data, user, breadcrumbs and bound SQL parameters", () => {
    const event = {
      type: undefined,
      event_id: "e1",
      request: { headers: { cookie: "session=secret" }, data: '{"password":"x"}' },
      user: { ip_address: "10.0.0.1", id: "u1" },
      breadcrumbs: [{ message: "GET /statement/abc-token" }],
      extra: { body: "01712345678" },
      tags: { correlation_id: "req-1" },
      exception: {
        values: [
          { type: "DrizzleQueryError", value: "Failed query: insert\nparams: 01712345678,secret" },
        ],
      },
    } as ErrorEvent;
    const scrubbed = scrubEvent(event);
    expect(scrubbed).not.toHaveProperty("request");
    expect(scrubbed).not.toHaveProperty("user");
    expect(scrubbed).not.toHaveProperty("breadcrumbs");
    expect(scrubbed).not.toHaveProperty("extra");
    expect(scrubbed.tags).toEqual({ correlation_id: "req-1" });
    expect(scrubbed.exception?.values?.[0]?.value).toBe("Failed query: insert");
    expect(JSON.stringify(scrubbed)).not.toContain("01712345678");
  });
});

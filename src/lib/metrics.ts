/**
 * OPS-02 (D-233): the Prometheus registry served at `/metrics`, the process metrics and the
 * HTTP request metrics. Routes are labelled by their pattern (`/api/v1/employees/:id`), never
 * the concrete path, so ids and phone numbers stay out and the label set stays small.
 */
import type { Request, RequestHandler } from "express";
import {
  collectDefaultMetrics,
  Counter,
  exponentialBuckets,
  Histogram,
  Registry,
} from "prom-client";

export const METRIC_PREFIX = "supershop_";
const NANOS_PER_SECOND = 1e9;
const UNMATCHED_ROUTE = "unmatched";
/** Duration buckets in seconds: 25 ms doubling ten times, up to 12.8 s. */
const FIRST_BUCKET_SECONDS = 0.025;
const BUCKET_FACTOR = 2;
const BUCKET_COUNT = 10;

export const registry = new Registry();
collectDefaultMetrics({ register: registry, prefix: METRIC_PREFIX });

const requestsTotal = new Counter({
  name: `${METRIC_PREFIX}http_requests_total`,
  help: "HTTP requests answered, by method, route pattern and status code",
  labelNames: ["method", "route", "status"] as const,
  registers: [registry],
});

const requestSeconds = new Histogram({
  name: `${METRIC_PREFIX}http_request_duration_seconds`,
  help: "Time to answer an HTTP request, by method and route pattern",
  labelNames: ["method", "route"] as const,
  buckets: exponentialBuckets(FIRST_BUCKET_SECONDS, BUCKET_FACTOR, BUCKET_COUNT),
  registers: [registry],
});

export function routeLabel(req: Request): string {
  const pattern: unknown = req.route?.path;
  return typeof pattern === "string" ? `${req.baseUrl}${pattern}` : UNMATCHED_ROUTE;
}

export const httpMetrics: RequestHandler = (req, res, next) => {
  const started = process.hrtime.bigint();
  res.on("finish", () => {
    const route = routeLabel(req);
    const seconds = Number(process.hrtime.bigint() - started) / NANOS_PER_SECOND;
    requestsTotal.inc({ method: req.method, route, status: String(res.statusCode) });
    requestSeconds.observe({ method: req.method, route }, seconds);
  });
  next();
};

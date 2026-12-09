import { createHash, timingSafeEqual } from "node:crypto";
import { Router } from "express";
import { AppError, notFound } from "../../lib/errors";
import { metricsLimiter } from "../../middleware/rate-limit";
import { scrape } from "./metrics.service";

const BEARER = "Bearer ";

const digest = (value: string) => createHash("sha256").update(value).digest();

/** Compares in constant time; hashing first makes the lengths equal. */
export function tokenMatches(header: string | undefined, token: string): boolean {
  if (!header?.startsWith(BEARER)) return false;
  return timingSafeEqual(digest(header.slice(BEARER.length)), digest(token));
}

/**
 * `GET /metrics` in the Prometheus text format (OPS-02, D-233), outside `/api/v1` and its
 * envelope because Prometheus reads it. Closed by default: without `METRICS_TOKEN` it answers
 * 404; with it, a scrape must send `Authorization: Bearer <token>`.
 */
export function metricsRouter(token: string | undefined): Router {
  const router = Router();
  router.get("/", metricsLimiter, async (req, res) => {
    if (token === undefined) throw notFound("Route");
    if (!tokenMatches(req.get("authorization"), token)) {
      throw new AppError("UNAUTHENTICATED", "A metrics token is required");
    }
    const { contentType, body } = await scrape();
    res.setHeader("Content-Type", contentType);
    res.setHeader("Cache-Control", "no-store");
    res.send(body);
  });
  return router;
}

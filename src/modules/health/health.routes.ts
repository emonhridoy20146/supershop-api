import { sql } from "drizzle-orm";
import { Router } from "express";
import { db } from "../../db/client";
import { AppError } from "../../lib/errors";

export const healthRouter: Router = Router();

/** Liveness: the process answers. Public, for load balancers and uptime checks (OPS-02). */
healthRouter.get("/", (_req, res) => {
  res.json({ data: { status: "ok", time: new Date().toISOString() } });
});

/**
 * Readiness (OPS-02, D-233): the process can reach the database. Public, and answers no more
 * than ready or not, so an uptime check can tell a dead database from a dead API.
 */
healthRouter.get("/ready", async (_req, res) => {
  try {
    await db.execute(sql`select 1`);
  } catch {
    throw new AppError("UNAVAILABLE", "The database is not answering");
  }
  res.json({ data: { status: "ready", time: new Date().toISOString() } });
});

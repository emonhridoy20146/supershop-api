import { eq, inArray } from "drizzle-orm";
import request from "supertest";
import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../../app";
import { db } from "../../db/client";
import {
  auditLog,
  carts,
  impersonations,
  jobRuns,
  notificationReads,
  notifications,
  sessions,
  smsMessages,
} from "../../db/schema";
import { newId } from "../../lib/ids";
import { resetRateLimits } from "../../middleware/rate-limit";
import { buildBranch, buildSession, buildUser } from "../../test/builders";
import { actor } from "../inventory/doc-test-helpers";
import { replicaState, replicaUsable, reportDb } from "../../db/replica";
import {
  archivePartitions,
  archivePlan,
  archiveState,
  isDue,
  partitionMonth,
} from "./archive.service";
import { healthProblems } from "./health.service";
import { RETENTION_POLICIES, applyRetention, cutoffOf } from "./retention.service";
import { partitionsOf } from "./system.repository";

const app = createApp();

beforeEach(() => resetRateLimits());

// The run is dated in 2001 so it only reaches rows these tests date before then; other tests
// sharing the database keep theirs.
const runAt = new Date("2001-06-01T00:00:00Z");
const ancient = new Date("1998-01-01T00:00:00Z");
const recent = new Date("2001-05-31T00:00:00Z");

describe("retention periods (OPS-09, D-235)", () => {
  it("counts days, months and years back from the run", () => {
    const now = new Date("2026-03-31T10:00:00Z");
    expect(cutoffOf({ amount: 90, unit: "days" }, now).toISOString()).toBe(
      "2025-12-31T10:00:00.000Z",
    );
    expect(cutoffOf({ amount: 12, unit: "months" }, now).toISOString()).toBe(
      "2025-03-31T10:00:00.000Z",
    );
    expect(cutoffOf({ amount: 12, unit: "years" }, now).toISOString()).toBe(
      "2014-03-31T10:00:00.000Z",
    );
  });

  it("never deletes or redacts financial, audit or compliance records", () => {
    const kept = RETENTION_POLICIES.filter((policy) =>
      ["financial", "audit", "compliance"].includes(policy.dataClass),
    );
    expect(kept.length).toBe(3);
    expect(kept.every((policy) => policy.action === "keep" && policy.batch === undefined)).toBe(
      true,
    );
    const touched = RETENTION_POLICIES.filter((policy) => policy.batch).flatMap((p) => p.tables);
    const protectedTables = kept.flatMap((policy) => policy.tables);
    expect(touched.filter((table) => protectedTables.includes(table))).toEqual([]);
  });
});

describe("applying retention (OPS-09, D-235)", () => {
  it("deletes and redacts expired rows, keeps recent ones and audits the run", async () => {
    const { user } = await buildUser(db, { roles: ["owner"] });
    const { user: target } = await buildUser(db);
    const old = { createdAt: ancient, lastSeenAt: ancient, expiresAt: ancient };
    const { session: expired } = await buildSession(db, user.id, old);
    const { session: viewAs } = await buildSession(db, user.id, old);
    const { session: live } = await buildSession(db, user.id, {
      createdAt: recent,
      lastSeenAt: recent,
      expiresAt: new Date("2001-06-08T00:00:00Z"),
    });
    await db.insert(impersonations).values({
      id: newId(),
      sessionId: viewAs.id,
      impersonatorId: user.id,
      targetUserId: target.id,
      reason: "Checking a cashier's screen",
      startedAt: ancient,
      endsAt: ancient,
      endedAt: ancient,
      endReason: "expired",
    });

    const sms = { template: "otp", purpose: "otp", provider: "log" } as const;
    const oldSms = newId();
    const newSms = newId();
    await db.insert(smsMessages).values([
      { ...sms, id: oldSms, toPhone: "8801711000001", body: "Old text", createdAt: ancient },
      { ...sms, id: newSms, toPhone: "8801711000002", body: "New text", createdAt: recent },
    ]);

    const branch = await buildBranch(db);
    const oldCart = newId();
    const newCart = newId();
    await db.insert(carts).values([
      {
        id: oldCart,
        branchId: branch.id,
        tokenHash: newId(),
        createdAt: ancient,
        updatedAt: ancient,
        expiresAt: ancient,
      },
      {
        id: newCart,
        branchId: branch.id,
        tokenHash: newId(),
        createdAt: recent,
        updatedAt: recent,
        expiresAt: recent,
      },
    ]);

    const oldRun = newId();
    const runningRun = newId();
    await db.insert(jobRuns).values([
      { id: oldRun, job: "stock-alerts", startedAt: ancient, status: "succeeded" },
      { id: runningRun, job: "stock-alerts", startedAt: ancient, status: "running" },
    ]);

    const oldNote = newId();
    await db.insert(notifications).values({
      id: oldNote,
      userId: user.id,
      type: "system.health",
      title: "Old alert",
      createdAt: ancient,
    });
    await db.insert(notificationReads).values({ notificationId: oldNote, userId: user.id });

    const counts = await applyRetention(runAt);

    expect(counts.sessions).toBeGreaterThanOrEqual(1);
    expect(counts["sms-content"]).toBeGreaterThanOrEqual(1);
    expect(counts.carts).toBeGreaterThanOrEqual(1);
    expect(counts["job-runs"]).toBeGreaterThanOrEqual(1);
    expect(counts.notifications).toBeGreaterThanOrEqual(1);

    const leftSessions = await db
      .select({ id: sessions.id })
      .from(sessions)
      .where(inArray(sessions.id, [expired.id, viewAs.id, live.id]));
    expect(leftSessions.map((row) => row.id).sort()).toEqual([viewAs.id, live.id].sort());

    const texts = await db
      .select({ id: smsMessages.id, toPhone: smsMessages.toPhone, body: smsMessages.body })
      .from(smsMessages)
      .where(inArray(smsMessages.id, [oldSms, newSms]));
    expect(texts.find((row) => row.id === oldSms)).toMatchObject({ toPhone: "", body: "" });
    expect(texts.find((row) => row.id === newSms)).toMatchObject({ body: "New text" });

    const leftCarts = await db
      .select({ id: carts.id })
      .from(carts)
      .where(inArray(carts.id, [oldCart, newCart]));
    expect(leftCarts.map((row) => row.id)).toEqual([newCart]);

    const leftRuns = await db
      .select({ id: jobRuns.id })
      .from(jobRuns)
      .where(inArray(jobRuns.id, [oldRun, runningRun]));
    expect(leftRuns.map((row) => row.id)).toEqual([runningRun]);

    const leftNotes = await db
      .select({ id: notifications.id })
      .from(notifications)
      .where(eq(notifications.id, oldNote));
    expect(leftNotes).toEqual([]);

    const audits = await db
      .select({ after: auditLog.after })
      .from(auditLog)
      .where(eq(auditLog.action, "system.retention_applied"));
    expect(audits.length).toBeGreaterThan(0);
  });
});

describe("GET /system/retention (OPS-09, D-235)", () => {
  it("lists every policy with its period for the owner and refuses a cashier", async () => {
    const branch = await buildBranch(db);
    const owner = await actor({ roles: ["owner"] }, branch.id);
    const res = await request(app).get("/api/v1/system/retention").set(owner.headers);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const policies = res.body.data.policies as { key: string; keep: object; action: string }[];
    expect(policies.map((policy) => policy.key)).toEqual(
      RETENTION_POLICIES.map((policy) => policy.key),
    );
    expect(policies.find((policy) => policy.key === "financial")).toMatchObject({
      action: "keep",
      keep: { amount: 12, unit: "years" },
    });
    expect(res.body.data.archive).toMatchObject({ tablespace: null, afterMonths: 24, waiting: 0 });
    expect(policies.find((policy) => policy.key === "sessions")).toMatchObject({
      action: "delete",
      keep: { amount: 90, unit: "days" },
    });

    const cashier = await actor({ roles: ["cashier"], branchIds: [branch.id] }, branch.id);
    const refused = await request(app).get("/api/v1/system/retention").set(cashier.headers);
    expect(refused.status).toBe(403);
  });
});

describe("partition archive (OPS-06, D-235)", () => {
  const row = (table: string, partition: string, tablespace = "pg_default") => ({
    table,
    partition,
    tablespace,
  });

  it("reads the month from a partition name and ignores other names", () => {
    expect(partitionMonth("audit_log", "audit_log_p202611")?.toISOString()).toBe(
      "2026-11-01T00:00:00.000Z",
    );
    expect(partitionMonth("audit_log", "audit_log_default")).toBeNull();
    expect(partitionMonth("audit_log", "audit_log_p202613")).toBeNull();
    expect(partitionMonth("sales", "sale_items_p202611")).toBeNull();
  });

  it("moves a month only once it ended the set number of months ago, oldest first", () => {
    const now = new Date("2026-12-09T00:00:00Z");
    const plan = archivePlan(
      [
        row("sales", "sales_p202412"),
        row("sales", "sales_p202411"),
        row("audit_log", "audit_log_p202410", "archive_hdd"),
        row("audit_log", "audit_log_p202411"),
        row("sales", "sales_p202501"),
        row("sales", "sales_default"),
      ],
      { tablespace: "archive_hdd", afterMonths: 24, now },
    );
    expect(plan.map((item) => item.partition)).toEqual(["audit_log_p202411", "sales_p202411"]);
    expect(isDue(new Date("2024-11-01T00:00:00Z"), 24, now)).toBe(true);
    expect(isDue(new Date("2024-12-01T00:00:00Z"), 24, now)).toBe(false);
  });

  it("does nothing without a tablespace and fails loudly when the named one is missing", async () => {
    expect(await archivePartitions(new Date("2100-01-01T00:00:00Z"), undefined)).toEqual({
      moved: 0,
      waiting: 0,
    });
    await expect(
      archivePartitions(new Date("2100-01-01T00:00:00Z"), "no_such_space"),
    ).rejects.toMatchObject({ code: "UNAVAILABLE" });
  });

  it("lists the partitions of the large tables with their tablespace", async () => {
    const partitions = await partitionsOf(db, ["audit_log"]);
    expect(partitions.length).toBeGreaterThan(0);
    expect(partitions.every((item) => item.table === "audit_log")).toBe(true);
    expect(partitions.every((item) => item.tablespace === "pg_default")).toBe(true);
    const state = await archiveState(24, new Date("2100-01-01T00:00:00Z"), "pg_default");
    expect(state).toMatchObject({ tablespace: "pg_default", afterMonths: 24, waiting: 0 });
    expect(state.archived).toBeGreaterThan(0);
  });
});

describe("reports replica (OPS-06, D-235)", () => {
  it("is used only while it answers within the lag limit", () => {
    expect(replicaUsable(0, 120)).toBe(true);
    expect(replicaUsable(120, 120)).toBe(true);
    expect(replicaUsable(121, 120)).toBe(false);
    expect(replicaUsable(null, 120)).toBe(false);
  });

  it("reads the main database when no replica is set up", async () => {
    expect(await replicaState()).toEqual({
      configured: false,
      lagSeconds: null,
      usedForReports: false,
    });
    expect(await reportDb()).toBe(db);
  });

  it("warns on the health page while a set-up replica lags or is silent", () => {
    const facts = {
      now: runAt,
      databaseLatencyMs: 3,
      workerLastRunAt: runAt,
      failingJobs: [],
      lastBackupAt: runAt,
      latestBackupFailed: false,
      lastRestoreTestAt: runAt,
      terminals: [],
    };
    const limits = {
      terminalOfflineMinutes: 10,
      syncStaleMinutes: 60,
      backupMaxAgeHours: 26,
      restoreTestMaxAgeDays: 35,
      workerSilentMinutes: 10,
    };
    const lagging = { configured: true, lagSeconds: 400, usedForReports: false };
    expect(healthProblems({ ...facts, replica: lagging }, limits)).toEqual([
      expect.objectContaining({ code: "replica_lagging", level: "warning" }),
    ]);
    const silent = { configured: true, lagSeconds: null, usedForReports: false };
    expect(healthProblems({ ...facts, replica: silent }, limits)[0]?.message).toContain(
      "does not answer",
    );
    const current = { configured: true, lagSeconds: 2, usedForReports: true };
    expect(healthProblems({ ...facts, replica: current }, limits)).toEqual([]);
  });
});

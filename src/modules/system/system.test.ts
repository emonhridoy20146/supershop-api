import ExcelJS from "exceljs";
import { and, desc, eq } from "drizzle-orm";
import request from "supertest";
import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../../app";
import { db } from "../../db/client";
import { auditLog, notifications, suppliers, terminals } from "../../db/schema";
import { newId } from "../../lib/ids";
import { resetRateLimits } from "../../middleware/rate-limit";
import { buildBranch } from "../../test/builders";
import { backupRunFromArgs, backupRunFromJson } from "../../db/record-backup";
import { actor } from "../inventory/doc-test-helpers";
import { healthLevel, healthProblems, recordBackup, terminalState } from "./health.service";

const app = createApp();

beforeEach(() => resetRateLimits());

function binary(req: request.Test) {
  return req.buffer(true).parse((res, callback) => {
    const chunks: Buffer[] = [];
    res.on("data", (chunk: Buffer) => chunks.push(chunk));
    res.on("end", () => callback(null, Buffer.concat(chunks)));
  });
}

const limits = {
  terminalOfflineMinutes: 10,
  syncStaleMinutes: 60,
  backupMaxAgeHours: 26,
  restoreTestMaxAgeDays: 35,
  workerSilentMinutes: 10,
};
const now = new Date("2026-12-09T06:00:00Z");
const minutesAgo = (minutes: number) => new Date(now.getTime() - minutes * 60_000);

describe("health rules (ADM-05, D-230)", () => {
  const healthy = {
    now,
    databaseLatencyMs: 3,
    workerLastRunAt: minutesAgo(1),
    failingJobs: [],
    lastBackupAt: minutesAgo(60 * 5),
    latestBackupFailed: false,
    lastRestoreTestAt: minutesAgo(60 * 24 * 10),
    terminals: [{ code: "C1", state: "online" as const, syncStale: false }],
  };

  it("is ok when everything is recent", () => {
    expect(healthProblems(healthy, limits)).toEqual([]);
    expect(healthLevel([])).toBe("ok");
  });

  it("puts critical problems first", () => {
    const problems = healthProblems(
      {
        ...healthy,
        workerLastRunAt: minutesAgo(30),
        failingJobs: [{ job: "stock-alerts" }],
        lastBackupAt: null,
        lastRestoreTestAt: minutesAgo(60 * 24 * 40),
        terminals: [
          { code: "C1", state: "offline", syncStale: true },
          { code: "C2", state: "never", syncStale: false },
        ],
      },
      limits,
    );
    expect(problems.map((item) => item.code)).toEqual([
      "worker_silent",
      "backup_never",
      "jobs_failing",
      "restore_test_due",
      "terminals_offline",
      "terminals_sync_stale",
    ]);
    expect(healthLevel(problems)).toBe("critical");
    expect(
      healthProblems(
        { ...healthy, lastBackupAt: minutesAgo(60 * 27), latestBackupFailed: true },
        limits,
      ).map((item) => item.code),
    ).toEqual(["backup_failed", "backup_stale"]);
  });

  it("raises a critical problem while WAL archiving fails (OPS-07, D-245)", () => {
    const codes = (walArchive: { lastArchivedAt: Date | null; lastFailedAt: Date | null }) =>
      healthProblems({ ...healthy, walArchive }, limits).map((item) => item.code);
    expect(codes({ lastArchivedAt: minutesAgo(1), lastFailedAt: null })).toEqual([]);
    expect(codes({ lastArchivedAt: minutesAgo(1), lastFailedAt: minutesAgo(30) })).toEqual([]);
    expect(codes({ lastArchivedAt: minutesAgo(30), lastFailedAt: minutesAgo(1) })).toEqual([
      "wal_archiving_failed",
    ]);
    expect(codes({ lastArchivedAt: null, lastFailedAt: minutesAgo(1) })).toEqual([
      "wal_archiving_failed",
    ]);
  });

  it("reads a till as online, offline or never seen, and a desktop till as behind on sync", () => {
    expect(terminalState({ type: "web", lastSeenAt: null, lastSyncAt: null }, now, limits)).toEqual(
      {
        state: "never",
        syncStale: false,
      },
    );
    expect(
      terminalState(
        { type: "desktop", lastSeenAt: minutesAgo(2), lastSyncAt: minutesAgo(90) },
        now,
        limits,
      ),
    ).toEqual({ state: "online", syncStale: true });
    expect(
      terminalState({ type: "web", lastSeenAt: minutesAgo(20), lastSyncAt: null }, now, limits),
    ).toEqual({ state: "offline", syncStale: false });
  });
});

describe("backup log (ADM-04/05, D-230)", () => {
  it("checks the script's flags", () => {
    const run = backupRunFromArgs([
      "--status",
      "succeeded",
      "--started",
      "2026-12-09T20:00:00Z",
      "--finished",
      "2026-12-09T20:04:00Z",
      "--size",
      "123456",
      "--checksum",
      "A".repeat(64),
    ]);
    expect(run).toMatchObject({ kind: "backup", sizeBytes: 123_456, checksum: "a".repeat(64) });
    expect(() =>
      backupRunFromArgs([
        "--status",
        "failed",
        "--started",
        "2026-12-09T20:00:00Z",
        "--finished",
        "2026-12-09T20:04:00Z",
      ]),
    ).toThrow();
    expect(() => backupRunFromArgs(["--status", "succeeded", "--password", "x"])).toThrow();
  });

  it("checks a run the database server sends as JSON (D-245)", () => {
    const run = backupRunFromJson(
      JSON.stringify({
        kind: "restore_test",
        status: "failed",
        startedAt: "2026-12-09T20:00:00Z",
        finishedAt: "2026-12-09T21:10:00Z",
        destination: "repo2 (off-site)",
        note: "pgbackrest restore exited 1; see restore-drill log",
      }),
    );
    expect(run).toMatchObject({ kind: "restore_test", status: "failed" });
    expect(() => backupRunFromJson('{"status":"succeeded","secret":"x"}')).toThrow();
    expect(() => backupRunFromJson("not json")).toThrow();
  });

  it("shows recorded runs on the health page and alerts the owner about a failure", async () => {
    const branch = await buildBranch(db);
    const owner = await actor({ roles: ["owner"] }, branch.id);
    const finishedAt = new Date().toISOString();
    const startedAt = new Date(Date.now() - 60_000).toISOString();
    const ok = await recordBackup({
      kind: "backup",
      status: "succeeded",
      startedAt,
      finishedAt,
      sizeBytes: 1024,
    });
    const note = `disk full ${newId()}`;
    const failed = await recordBackup({
      kind: "restore_test",
      status: "failed",
      startedAt,
      finishedAt,
      note,
    });

    const res = await request(app).get("/api/v1/system/health").set(owner.headers);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const health = res.body.data;
    expect(health.api.version).toBeTypeOf("string");
    expect(health.database.latencyMs).toBeGreaterThanOrEqual(0);
    expect(health.database.migrationsApplied).toBeGreaterThan(0);
    expect(health.backup.lastSucceededAt).not.toBeNull();
    expect(health.backup.recent.map((run: { id: string }) => run.id)).toEqual(
      expect.arrayContaining([ok.id, failed.id]),
    );
    expect(["ok", "warning", "critical"]).toContain(health.level);

    const [alert] = await db
      .select({ title: notifications.title, body: notifications.body })
      .from(notifications)
      .where(and(eq(notifications.type, "system.health"), eq(notifications.body, note)));
    expect(alert?.title).toBe("The restore test failed");
    const [audited] = await db
      .select({ action: auditLog.action })
      .from(auditLog)
      .where(eq(auditLog.entityId, failed.id));
    expect(audited?.action).toBe("system.backup_recorded");
  });

  it("shows a branch viewer only their own tills and refuses other roles", async () => {
    const mine = await buildBranch(db);
    const other = await buildBranch(db);
    const owner = await actor({ roles: ["owner"] }, mine.id);
    await db.insert(terminals).values(
      [mine, other].map((branch) => ({
        id: newId(),
        branchId: branch.id,
        code: "H1",
        name: "Health till",
        type: "desktop" as const,
        lastSeenAt: new Date(),
        lastSyncAt: new Date(Date.now() - 3 * 60 * 60_000),
      })),
    );
    const admin = await actor({ roles: ["system_admin"], branchIds: [mine.id] }, mine.id);
    const res = await request(app).get("/api/v1/system/health").set(admin.headers);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const branchIds = new Set(
      res.body.data.terminals.rows.map((row: { branch: { id: string } }) => row.branch.id),
    );
    expect(branchIds.has(other.id)).toBe(false);
    const till = res.body.data.terminals.rows.find(
      (row: { branch: { id: string } }) => row.branch.id === mine.id,
    );
    expect(till).toMatchObject({ code: "H1", state: "online", syncStale: true });
    const all = await request(app).get("/api/v1/system/health").set(owner.headers);
    expect(
      all.body.data.terminals.rows.some(
        (row: { branch: { id: string } }) => row.branch.id === other.id,
      ),
    ).toBe(true);
    const picker = await actor({ roles: ["picker"], branchIds: [mine.id] }, mine.id);
    expect((await request(app).get("/api/v1/system/health").set(picker.headers)).status).toBe(403);
  });
});

describe("master data export (ADM-03, D-230)", () => {
  it("lists the tables, writes a workbook without secrets and masks identity numbers", async () => {
    const branch = await buildBranch(db);
    const owner = await actor({ roles: ["owner"] }, branch.id);
    const supplierId = newId();
    await db.insert(suppliers).values({
      id: supplierId,
      code: `S${supplierId.slice(-6).toUpperCase()}`,
      name: "Export test supplier",
      nidNo: "19901234567890123",
    });

    const tables = await request(app).get("/api/v1/data-exports/master/tables").set(owner.headers);
    expect(tables.status, JSON.stringify(tables.body)).toBe(200);
    const users = tables.body.data.find((row: { key: string }) => row.key === "users");
    expect(users).toMatchObject({ area: "people", label: "Users" });
    expect(users.rows).toBeGreaterThan(0);

    const book = await binary(
      request(app).get("/api/v1/data-exports/master?tables=users,suppliers").set(owner.headers),
    );
    expect(book.status).toBe(200);
    expect(book.headers["content-disposition"]).toContain("master-data-");
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(book.body as unknown as ExcelJS.Buffer);
    expect(workbook.worksheets.map((sheet) => sheet.name)).toEqual(["About", "users", "suppliers"]);
    const userHeader = (workbook.getWorksheet("users")?.getRow(1).values as unknown[]).map(String);
    expect(userHeader).toContain("username");
    expect(userHeader).not.toContain("password_hash");
    expect(userHeader).not.toContain("pin_hash");

    const masked = await request(app)
      .get("/api/v1/data-exports/master?tables=suppliers&format=csv")
      .set(owner.headers);
    expect(masked.status).toBe(200);
    expect(masked.text).toContain("Export test supplier");
    expect(masked.text).not.toContain("19901234567890123");
    expect(masked.text).toContain("••••0123");

    const full = await request(app)
      .get("/api/v1/data-exports/master?tables=suppliers&format=csv&personal=full")
      .set(owner.headers);
    expect(full.text).toContain("19901234567890123");
    const [audited] = await db
      .select({ after: auditLog.after })
      .from(auditLog)
      .where(and(eq(auditLog.action, "data.exported"), eq(auditLog.actorId, owner.id)))
      .orderBy(desc(auditLog.at))
      .limit(1);
    expect(audited?.after).toMatchObject({
      what: "master_data",
      personal: "full",
      tables: ["suppliers"],
    });
  });

  it("needs one table for CSV, every branch and the export permission", async () => {
    const branch = await buildBranch(db);
    const owner = await actor({ roles: ["owner"] }, branch.id);
    const two = await request(app)
      .get("/api/v1/data-exports/master?tables=users,suppliers&format=csv")
      .set(owner.headers);
    expect(two.status).toBe(400);
    const unknown = await request(app)
      .get("/api/v1/data-exports/master?tables=sessions")
      .set(owner.headers);
    expect(unknown.status).toBe(400);
    const manager = await actor({ roles: ["manager"], branchIds: [branch.id] }, branch.id);
    expect(
      (await request(app).get("/api/v1/data-exports/master/tables").set(manager.headers)).status,
    ).toBe(403);
  });
});

import { businessDateOf } from "@supershop/shared";
import { asc, eq, sql } from "drizzle-orm";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import { createApp } from "../../app";
import { db, type Tx } from "../../db/client";
import { auditLog } from "../../db/schema";
import { newId } from "../../lib/ids";
import { systemContext, type RequestContext } from "../../lib/request-context";
import { buildBranch, buildRole, buildSession, buildUser } from "../../test/builders";
import { withRollback } from "../../test/db";
import { cookieHeaders } from "../../test/http";
import { auditHash } from "./audit-hash";
import * as auditRepository from "./audit.repository";
import { record, verifyChain } from "./audit.service";

const app = createApp();

function contextFor(branchId: string | null = null): RequestContext {
  return { ...systemContext(newId()), branchId, ip: "127.0.0.1" };
}

async function writeEntries(tx: Tx, count: number): Promise<void> {
  for (let index = 0; index < count; index += 1) {
    await record(tx, contextFor(), {
      action: "setting.changed",
      entityType: "setting",
      entityId: newId(),
      before: { value: index },
      after: { value: index + 1, nested: { b: 2, a: 1 } },
    });
  }
}

async function tamper(tx: Tx, statement: ReturnType<typeof sql>): Promise<void> {
  await tx.execute(sql`alter table audit_log disable trigger audit_log_append_only`);
  await tx.execute(statement);
  await tx.execute(sql`alter table audit_log enable trigger audit_log_append_only`);
}

describe("audit.record()", () => {
  it("strips secrets from snapshots and keeps the stored hash verifiable", () =>
    withRollback(async (tx) => {
      const before = await tx.$count(auditLog);
      await record(tx, contextFor(), {
        action: "user.updated",
        entityType: "user",
        entityId: newId(),
        before: { name: "Old", passwordHash: "$argon2id$secret", nested: { pinHash: "x" } },
        after: { name: "New", when: new Date("2026-11-29T06:00:00.000Z"), token: "abc" },
      });
      const [row] = await tx.select().from(auditLog).orderBy(asc(auditLog.seq)).offset(before);
      expect(row?.before).toEqual({ name: "Old", nested: {} });
      expect(row?.after).toEqual({ name: "New", when: "2026-11-29T06:00:00.000Z" });
      expect((await verifyChain(tx)).ok).toBe(true);
    }));
});

describe("verifyChain()", () => {
  it("accepts an intact chain", () =>
    withRollback(async (tx) => {
      await writeEntries(tx, 5);
      const result = await verifyChain(tx);
      expect(result).toMatchObject({ ok: true, problem: null });
      expect(result.checkedRows).toBe(result.lastSeq);
    }));

  it("detects an altered row", () =>
    withRollback(async (tx) => {
      await writeEntries(tx, 3);
      const [second] = await tx
        .select()
        .from(auditLog)
        .orderBy(asc(auditLog.seq))
        .offset(1)
        .limit(1);
      await tamper(
        tx,
        sql`update audit_log set after = '{"value": 999}' where id = ${second?.id ?? ""}`,
      );
      expect((await verifyChain(tx)).problem).toEqual({ seq: second?.seq, kind: "altered_row" });
    }));

  it("detects a row whose hash was recomputed to cover the change", () =>
    withRollback(async (tx) => {
      await writeEntries(tx, 3);
      const rows = await tx.select().from(auditLog).orderBy(asc(auditLog.seq));
      const target = rows.at(-2);
      if (!target) throw new Error("missing rows");
      const forged = auditHash(target.prevHash, {
        ...target,
        at: target.at.toISOString(),
        after: { value: 999 },
      });
      await tamper(
        tx,
        sql`update audit_log set after = '{"value": 999}', hash = ${forged} where id = ${target.id}`,
      );
      expect((await verifyChain(tx)).problem).toEqual({ seq: target.seq + 1, kind: "broken_link" });
    }));

  it("detects a removed row in the middle and at the end", () =>
    withRollback(async (tx) => {
      await writeEntries(tx, 4);
      const rows = await tx.select().from(auditLog).orderBy(asc(auditLog.seq));
      const last = rows.at(-1);
      await tamper(tx, sql`delete from audit_log where id = ${last?.id ?? ""}`);
      expect((await verifyChain(tx)).problem?.kind).toBe("head_mismatch");
      const middle = rows.at(-3);
      await tamper(tx, sql`delete from audit_log where id = ${middle?.id ?? ""}`);
      expect((await verifyChain(tx)).problem).toEqual({ seq: middle?.seq, kind: "missing_row" });
    }));

  it("stays linear when many transactions audit at the same time", async () => {
    const before = await verifyChain();
    await Promise.all(
      Array.from({ length: 25 }, (_, index) =>
        db.transaction(async (tx) => {
          await tx.execute(sql`select pg_sleep(${(index % 5) / 1000})`);
          await record(tx, contextFor(), {
            action: "setting.changed",
            entityType: "setting",
            entityId: newId(),
            after: { index },
          });
        }),
      ),
    );
    const after = await verifyChain();
    expect(after.ok).toBe(true);
    expect(after.lastSeq).toBe(before.lastSeq + 25);
  });
});

describe("verifyChain() while the system is in use", () => {
  it("does not mistake a row written during the check for tampering", async () => {
    await db.transaction((tx) => writeEntries(tx, 3));
    const realBatch = auditRepository.chainBatch;
    const spy = vi.spyOn(auditRepository, "chainBatch").mockImplementation(async (...args) => {
      const rows = await realBatch(...args);
      // Another request commits an audit row after this batch was read.
      await db.transaction((tx) => writeEntries(tx, 1));
      return rows;
    });
    try {
      const result = await verifyChain();
      expect(result.problem).toBeNull();
      expect(result.ok).toBe(true);
    } finally {
      spy.mockRestore();
    }
    expect((await verifyChain()).ok).toBe(true);
  });
});

describe("GET /audit", () => {
  it("lists entries newest first with filters and paging", async () => {
    const { user } = await buildUser(db, { roles: ["owner"] });
    const { token } = await buildSession(db, user.id);
    const entityId = newId();
    await db.transaction(async (tx) => {
      for (const value of [1, 2, 3]) {
        await record(tx, contextFor(), {
          action: "branch.updated",
          entityType: "branch",
          entityId,
          after: { value },
        });
      }
    });
    const today = businessDateOf(new Date());
    const res = await request(app)
      .get(
        `/api/v1/audit?entityType=branch&entityId=${entityId}&from=${today}&to=${today}&pageSize=2`,
      )
      .set(cookieHeaders(token));
    expect(res.status).toBe(200);
    expect(res.body.meta).toEqual({ page: 1, pageSize: 2, total: 3 });
    expect(res.body.data).toHaveLength(2);
    expect(res.body.data[0].seq).toBeGreaterThan(res.body.data[1].seq);
    expect(res.body.data[0]).toMatchObject({ action: "branch.updated", entityId, actor: null });
    expect(res.body.data[0].after).toBeUndefined();

    const page2 = await request(app)
      .get(`/api/v1/audit?entityId=${entityId}&pageSize=2&page=2`)
      .set(cookieHeaders(token));
    expect(page2.body.data).toHaveLength(1);
  });

  it("shows a branch-scoped viewer only the rows of their branches", async () => {
    const own = await buildBranch(db);
    const other = await buildBranch(db);
    const viewerRole = await buildRole(db, { permissions: ["audit.view"] });
    const { user } = await buildUser(db, { roles: [viewerRole], branchIds: [own.id] });
    const { token } = await buildSession(db, user.id);
    const marker = newId();
    await db.transaction(async (tx) => {
      await record(tx, contextFor(own.id), {
        action: "setting.changed",
        entityType: "setting",
        entityId: marker,
      });
      await record(tx, contextFor(other.id), {
        action: "setting.changed",
        entityType: "setting",
        entityId: marker,
      });
      await record(tx, contextFor(null), {
        action: "setting.changed",
        entityType: "setting",
        entityId: marker,
      });
    });
    const res = await request(app)
      .get(`/api/v1/audit?entityId=${marker}`)
      .set(cookieHeaders(token));
    expect(res.status).toBe(200);
    expect(res.body.data).toHaveLength(1);
    expect(res.body.data[0].branch).toMatchObject({ id: own.id, code: own.code });
  });

  it("is forbidden without audit.view", async () => {
    const { user } = await buildUser(db, { roles: ["manager"] });
    const { token } = await buildSession(db, user.id);
    const res = await request(app).get("/api/v1/audit").set(cookieHeaders(token));
    expect(res.status).toBe(403);
  });

  it("validates filters", async () => {
    const { user } = await buildUser(db, { roles: ["owner"] });
    const { token } = await buildSession(db, user.id);
    const res = await request(app)
      .get("/api/v1/audit?action=made.up&sort=seq")
      .set(cookieHeaders(token));
    expect(res.status).toBe(400);
  });
});

describe("GET /audit/:id", () => {
  it("returns before and after for viewers in scope only", async () => {
    const branch = await buildBranch(db);
    const { user: owner } = await buildUser(db, { roles: ["owner"] });
    const ownerSession = await buildSession(db, owner.id);
    const viewerRole = await buildRole(db, { permissions: ["audit.view"] });
    const { user: viewer } = await buildUser(db, { roles: [viewerRole] });
    const viewerSession = await buildSession(db, viewer.id);
    const entityId = newId();
    await db.transaction((tx) =>
      record(tx, contextFor(branch.id), {
        action: "branch.updated",
        entityType: "branch",
        entityId,
        before: { name: "A" },
        after: { name: "B" },
        reason: "Typo",
      }),
    );
    const [row] = await db.select().from(auditLog).where(eq(auditLog.entityId, entityId));
    const res = await request(app)
      .get(`/api/v1/audit/${row?.id}`)
      .set(cookieHeaders(ownerSession.token));
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({
      before: { name: "A" },
      after: { name: "B" },
      reason: "Typo",
    });
    expect(res.body.data.hash).toMatch(/^[0-9a-f]{64}$/);

    const hidden = await request(app)
      .get(`/api/v1/audit/${row?.id}`)
      .set(cookieHeaders(viewerSession.token));
    expect(hidden.status).toBe(404);
  });
});

describe("POST /audit/verify", () => {
  it("verifies the chain and audits the check", async () => {
    const { user } = await buildUser(db, { roles: ["owner"] });
    const { token } = await buildSession(db, user.id);
    const res = await request(app).post("/api/v1/audit/verify").set(cookieHeaders(token));
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ ok: true, problem: null });
    const [last] = await db
      .select()
      .from(auditLog)
      .orderBy(sql`seq desc`)
      .limit(1);
    expect(last).toMatchObject({ action: "audit.verified", actorId: user.id });
  });

  it("needs audit.verify", async () => {
    const role = await buildRole(db, { permissions: ["audit.view"] });
    const { user } = await buildUser(db, { roles: [role] });
    const { token } = await buildSession(db, user.id);
    expect((await request(app).post("/api/v1/audit/verify").set(cookieHeaders(token))).status).toBe(
      403,
    );
  });
});

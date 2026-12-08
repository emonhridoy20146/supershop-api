import { eq } from "drizzle-orm";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { createApp } from "../../app";
import { db } from "../../db/client";
import { auditLog, overrides } from "../../db/schema";
import { newId } from "../../lib/ids";
import { resetRateLimits } from "../../middleware/rate-limit";
import { buildBranch, buildRole, TEST_PIN } from "../../test/builders";
import { actor } from "../inventory/doc-test-helpers";
import * as overridesService from "./overrides.service";

const app = createApp();
const URL = "/api/v1/overrides";

async function scene() {
  const branch = await buildBranch(db);
  const cashier = await actor({ roles: ["cashier"], branchIds: [branch.id] }, branch.id);
  const manager = await actor(
    { roles: ["manager"], branchIds: [branch.id], pin: TEST_PIN },
    branch.id,
  );
  const elsewhere = await actor({ roles: ["manager"], pin: TEST_PIN });
  const discountsOnly = await buildRole(db, { permissions: ["pos.access", "override.discount"] });
  const supervisor = await actor(
    { roles: [discountsOnly], branchIds: [branch.id], pin: TEST_PIN },
    branch.id,
  );
  return { branch, cashier, manager, elsewhere, supervisor };
}

const ask = (headers: Record<string, string>, body: object) =>
  request(app)
    .post(URL)
    .set(headers)
    .send({
      id: newId(),
      type: "discount",
      reason: "Damaged box",
      details: { billBp: 1500 },
      ...body,
    });

describe("manager approvals (docs/06 §3)", () => {
  it("checks the approver's PIN, permission and branch, and is used once", async () => {
    resetRateLimits();
    const { branch, cashier, manager, elsewhere, supervisor } = await scene();
    const list = await request(app).get(`${URL}/approvers?type=discount`).set(cashier.headers);
    expect(list.body.data.map((u: { id: string }) => u.id)).toContain(manager.id);
    expect(list.body.data.map((u: { id: string }) => u.id)).not.toContain(elsewhere.id);

    const wrong = await ask(cashier.headers, { approverId: manager.id, pin: "9999" });
    expect(wrong.body.error.details.rule).toBe("OVERRIDE_REFUSED");
    const outside = await ask(cashier.headers, { approverId: elsewhere.id, pin: TEST_PIN });
    expect(outside.body.error.details.rule).toBe("OVERRIDE_REFUSED");
    const notAllowed = await ask(cashier.headers, {
      type: "price",
      approverId: supervisor.id,
      pin: TEST_PIN,
    });
    expect(notAllowed.body).toMatchObject({ error: { details: { rule: "OVERRIDE_REFUSED" } } });

    const approved = await ask(cashier.headers, { approverId: manager.id, pin: TEST_PIN });
    expect(approved.status).toBe(201);
    expect(approved.body.data).toMatchObject({
      type: "discount",
      requestedBy: { id: cashier.id },
      approvedBy: { id: manager.id },
      details: { billBp: 1500 },
      usedAt: null,
    });
    const id = approved.body.data.id;
    const refId = newId();
    await db.transaction((tx) =>
      overridesService.consume(tx, {
        id,
        types: ["discount"],
        branchId: branch.id,
        refType: "sale",
        refId,
      }),
    );
    // The same action may ask again (a retried request); another may not.
    await db.transaction((tx) =>
      overridesService.consume(tx, {
        id,
        types: ["discount"],
        branchId: branch.id,
        refType: "sale",
        refId,
      }),
    );
    await expect(
      db.transaction((tx) =>
        overridesService.consume(tx, {
          id,
          types: ["discount"],
          branchId: branch.id,
          refType: "sale",
          refId: newId(),
        }),
      ),
    ).rejects.toMatchObject({ details: { rule: "OVERRIDE_INVALID" } });

    const lapsed = await ask(cashier.headers, { approverId: manager.id, pin: TEST_PIN });
    await expect(
      db.transaction((tx) =>
        overridesService.consume(tx, {
          id: lapsed.body.data.id,
          types: ["discount"],
          branchId: branch.id,
          refType: "sale",
          refId: newId(),
          at: new Date(Date.now() + 6 * 60_000),
        }),
      ),
    ).rejects.toMatchObject({ details: { rule: "OVERRIDE_INVALID" } });
    await expect(
      db.transaction((tx) =>
        overridesService.consume(tx, {
          id: lapsed.body.data.id,
          types: ["void"],
          branchId: branch.id,
          refType: "sale",
          refId: newId(),
        }),
      ),
    ).rejects.toMatchObject({ details: { rule: "OVERRIDE_INVALID" } });

    const refused = await db.select().from(auditLog).where(eq(auditLog.action, "override.refused"));
    expect(refused.length).toBeGreaterThanOrEqual(3);
    // The PIN is never logged: no field holds it and no key names it. (Hashes and ids are random
    // hex, so a substring search over the whole row could match "9999" by chance.)
    const logged = refused.flatMap((row) =>
      [row.before, row.after, row.reason].flatMap((part) =>
        part !== null && typeof part === "object" ? Object.entries(part) : [["reason", part]],
      ),
    );
    expect(logged.map(([, value]) => value)).not.toContain("9999");
    expect(logged.map(([key]) => String(key).toLowerCase())).not.toContain("pin");
    await expect(db.delete(overrides).where(eq(overrides.id, id))).rejects.toThrow();
  });

  it("limits PIN attempts per approver", async () => {
    resetRateLimits();
    const { cashier, manager } = await scene();
    for (let i = 0; i < 5; i += 1) {
      expect((await ask(cashier.headers, { approverId: manager.id, pin: "1111" })).status).toBe(
        422,
      );
    }
    expect((await ask(cashier.headers, { approverId: manager.id, pin: TEST_PIN })).status).toBe(
      429,
    );
    resetRateLimits();
  });
});

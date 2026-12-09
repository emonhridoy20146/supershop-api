import { and, eq } from "drizzle-orm";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { createApp } from "../../app";
import { db } from "../../db/client";
import { auditLog, overrides, users } from "../../db/schema";
import { newId } from "../../lib/ids";
import { resetRateLimits } from "../../middleware/rate-limit";
import { buildBranch, buildRole, TEST_PIN } from "../../test/builders";
import { actor } from "../inventory/doc-test-helpers";
import * as overridesService from "./overrides.service";

const app = createApp();

interface Leaf {
  readonly key: string;
  readonly value: string;
}

/** Every string inside a logged value, with the key it sits under. */
function leaves(value: unknown, key: string): Leaf[] {
  if (typeof value === "string") return [{ key, value }];
  if (Array.isArray(value)) return value.flatMap((item) => leaves(item, key));
  if (value !== null && typeof value === "object") {
    return Object.entries(value).flatMap(([inner, item]) => leaves(item, inner));
  }
  return [];
}

/** Every key at any depth of a logged value. */
function keysOf(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(keysOf);
  if (value !== null && typeof value === "object") {
    return Object.entries(value).flatMap(([key, item]) => [key, ...keysOf(item)]);
  }
  return [];
}

// A key naming an id or hash, e.g. "approverId", "refId", "id", "pinHash".
// https://regex101.com/?regex=(%3F%3A%5E%7CId%7Cid%7C%5BhH%5Dash)%24&testString=approverId
const ID_OR_HASH_KEY = /(?:^id|Id|[hH]ash)$/;
// A uuid or plain hex value, e.g. "0190f0a0-0000-7000-8000-000000000000" or "9f86d081".
// https://regex101.com/?regex=%5E%5B0-9a-f-%5D%2B%24&testString=0190f0a0-0000-7000-8000-000000000000
const ID_OR_HASH_VALUE = /^[0-9a-f-]+$/i;

function notIdOrHash(leaf: Leaf): boolean {
  return !(ID_OR_HASH_KEY.test(leaf.key) && ID_OR_HASH_VALUE.test(leaf.value));
}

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

    const refused = await db
      .select()
      .from(auditLog)
      .where(and(eq(auditLog.action, "override.refused"), eq(auditLog.branchId, branch.id)));
    expect(refused.length).toBeGreaterThanOrEqual(3);
    // The PIN is never logged: no string at any depth of before, after or reason contains a PIN
    // tried here, and no key at any depth is "pin". Only ids and hashes are skipped (random hex
    // could hold "9999" by chance).
    const parts = refused.flatMap((row) => [row.before, row.after, row.reason]);
    const strings = parts.flatMap((part) => leaves(part, "reason")).filter(notIdOrHash);
    const tried = ["9999", TEST_PIN];
    expect(strings.filter((leaf) => tried.some((pin) => leaf.value.includes(pin)))).toEqual([]);
    expect(parts.flatMap(keysOf).filter((key) => key.toLowerCase() === "pin")).toEqual([]);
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

  it("takes a supervisor card instead of the PIN, finds who swiped it, and stops a removed card (AUTH-17)", async () => {
    resetRateLimits();
    const { branch, cashier, manager, supervisor } = await scene();
    const owner = await actor({ roles: ["owner"] }, branch.id);
    const enrol = (id: string, cardCode: string) =>
      request(app).put(`/api/v1/users/${id}/supervisor-card`).set(owner.headers).send({ cardCode });
    const set = await enrol(manager.id, ";0004512344?");
    expect(set.status, JSON.stringify(set.body)).toBe(200);
    expect(set.body.data.hasSupervisorCard).toBe(true);
    // One card, one person.
    expect((await enrol(supervisor.id, "0004512344")).status).toBe(409);

    const approved = await ask(cashier.headers, { cardCode: "0004512344" });
    expect(approved.status, JSON.stringify(approved.body)).toBe(201);
    expect(approved.body.data).toMatchObject({ approvedBy: { id: manager.id }, method: "card" });
    const unknown = await ask(cashier.headers, { cardCode: "9999999999" });
    expect(unknown.body.error.message).toBe("This card is not enrolled");

    // Never kept or logged as it was swiped; tills get the argon2id verifier.
    const [row] = await db.select().from(users).where(eq(users.id, manager.id));
    expect(row?.cardHash).toMatch(/^\$argon2id/);
    const logged = await db.select().from(auditLog);
    expect(JSON.stringify(logged)).not.toContain("0004512344");

    const removed = await request(app)
      .delete(`/api/v1/users/${manager.id}/supervisor-card`)
      .set(owner.headers);
    expect(removed.body.data.hasSupervisorCard).toBe(false);
    const after = await ask(cashier.headers, { cardCode: "0004512344" });
    expect(after.body.error.details.rule).toBe("OVERRIDE_REFUSED");
  });
});

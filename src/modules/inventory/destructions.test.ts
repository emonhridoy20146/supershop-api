import { eq } from "drizzle-orm";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { createApp } from "../../app";
import { db } from "../../db/client";
import { auditLog, destructions, stockBatches } from "../../db/schema";
import { newId } from "../../lib/ids";
import {
  actor,
  branchScene,
  expectLevelsMatchMovements,
  movementsOf,
  onHand,
  openStock,
  type Headers,
} from "./doc-test-helpers";
import { insertTestVariant } from "./test-helpers";
import { requireSecondPerson } from "../../test/owner-self-approval";

const app = createApp();
const URL = "/api/v1/destructions";

function record(headers: Headers, body: object, id = newId()) {
  return request(app)
    .post(URL)
    .set(headers)
    .send({ id, ...body });
}

describe("destruction register (INV-12)", () => {
  it("records, approves by a second person and takes expired stock out at average cost", async () => {
    const { owner, manager, keeper, branch, location } = await branchScene();
    // D-272/D-273: with both exemptions off, every maker needs a second person.
    await requireSecondPerson(owner.headers);
    const second = await actor({ roles: ["manager"], branchIds: [branch.id] }, branch.id);
    const milk = await insertTestVariant(db, { trackExpiry: true, name: "Milk 1 L" });
    await openStock(app, owner.headers, [
      {
        variantId: milk.variantId,
        locationId: location("DMG"),
        qtyMilli: 6000,
        unitCostPaisa: 8000,
        batchNo: "OLD",
        expiryDate: "2026-01-31",
      },
    ]);
    const [batch] = await db
      .select()
      .from(stockBatches)
      .where(eq(stockBatches.variantId, milk.variantId));

    // The inventory keeper may see the register but not record destructions.
    const body = {
      reason: "expired",
      method: "authority",
      methodNote: "Collected by the city corporation",
      witnesses: ["Rahim Uddin, store manager", "Karim Mia, sanitary inspector"],
      authorityRef: "DNCC/2026/1182",
      locationId: location("DMG"),
      lines: [{ variantId: milk.variantId, batchId: batch?.id, qtyMilli: 4000 }],
    };
    expect((await record(keeper.headers, body)).status).toBe(403);
    const id = newId();
    const created = await record(manager.headers, body, id);
    expect(created.status).toBe(201);
    expect(created.body.data).toMatchObject({
      id,
      number: null,
      status: "draft",
      reason: "expired",
      method: "authority",
      witnesses: body.witnesses,
      authorityRef: "DNCC/2026/1182",
      location: { code: "DMG" },
      lines: [{ lineNo: 1, batch: { id: batch?.id, batchNo: "OLD" }, qtyMilli: 4000 }],
      businessDate: null,
    });
    expect((await record(manager.headers, body, id)).status).toBe(200);
    // A draft moves nothing.
    expect(await movementsOf("destruction", id)).toEqual([]);

    const noWitness = await record(manager.headers, { ...body, witnesses: [] });
    expect(noWitness.status).toBe(400);
    expect(noWitness.body.error.details[0].path).toBe("witnesses");

    const self = await request(app).post(`${URL}/${id}/approve`).set(manager.headers).send({});
    expect(self.status).toBe(422);
    expect(self.body.error.details.rule).toBe("SELF_APPROVAL");
    expect(
      (await request(app).post(`${URL}/${id}/approve`).set(keeper.headers).send({})).status,
    ).toBe(403);

    const approved = await request(app)
      .post(`${URL}/${id}/approve`)
      .set(second.headers)
      .send({ note: "Seen the certificate" });
    expect(approved.status).toBe(200);
    expect(approved.body.data).toMatchObject({
      status: "posted",
      approvedBy: { id: second.id },
      approvalNote: "Seen the certificate",
      // 4 L × ৳80.00, managers see cost.
      valuePaisa: 32_000,
      lines: [{ unitCostPaisa: 8000, valuePaisa: 32_000 }],
    });
    expect(approved.body.data.number).toMatch(/^DS|-/);
    const moved = await movementsOf("destruction", id);
    expect(moved.map((movement) => [movement.type, movement.qtyMilli])).toEqual([
      ["destruction", -4000],
    ]);
    expect(await onHand(milk.variantId, branch.id)).toBe(2000);
    await expectLevelsMatchMovements(milk.variantId);

    // Posted records stay: no edit, no delete, no second approval; the database refuses a delete.
    expect(
      (await request(app).patch(`${URL}/${id}`).set(manager.headers).send({ notes: "x" })).status,
    ).toBe(409);
    expect((await request(app).delete(`${URL}/${id}`).set(manager.headers)).status).toBe(409);
    await expect(db.delete(destructions).where(eq(destructions.id, id))).rejects.toThrow();

    // The register lists posted records of the period; the keeper sees no amounts.
    const register = await request(app)
      .get(`${URL}?status=posted&reason=expired`)
      .set(keeper.headers);
    expect(register.status).toBe(200);
    expect(register.body.data.map((row: { id: string }) => row.id)).toContain(id);
    const seen = register.body.data.find((row: { id: string }) => row.id === id);
    expect(seen).not.toHaveProperty("valuePaisa");
    expect(seen.lines[0]).not.toHaveProperty("unitCostPaisa");
    const actions = (
      await db.select({ action: auditLog.action }).from(auditLog).where(eq(auditLog.entityId, id))
    ).map((row) => row.action);
    expect(actions).toEqual(["destruction.created", "destruction.posted"]);
  });

  it("never destroys more than there is, and keeps rejected drafts in the register", async () => {
    const { owner, manager, branch } = await branchScene();
    const second = await actor({ roles: ["manager"], branchIds: [branch.id] }, branch.id);
    const soap = await insertTestVariant(db, { name: "Soap" });
    await openStock(app, owner.headers, [
      { variantId: soap.variantId, qtyMilli: 3000, unitCostPaisa: 2500 },
    ]);
    const body = {
      reason: "damaged",
      method: "crushing",
      witnesses: ["Store manager"],
      lines: [{ variantId: soap.variantId, qtyMilli: 5000 }],
    };
    const tooMuch = newId();
    await record(manager.headers, body, tooMuch);
    const refused = await request(app)
      .post(`${URL}/${tooMuch}/approve`)
      .set(second.headers)
      .send({});
    expect(refused.status).toBe(422);
    expect(refused.body.error.details).toMatchObject({
      rule: "NEGATIVE_STOCK",
      availableMilli: 3000,
    });
    expect(await movementsOf("destruction", tooMuch)).toEqual([]);

    const fixed = await request(app)
      .patch(`${URL}/${tooMuch}`)
      .set(manager.headers)
      .send({ lines: [{ variantId: soap.variantId, qtyMilli: 1000 }], destroyedOn: "2026-11-01" });
    expect(fixed.body.data).toMatchObject({
      destroyedOn: "2026-11-01",
      lines: [{ qtyMilli: 1000 }],
    });
    const future = await request(app)
      .patch(`${URL}/${tooMuch}`)
      .set(manager.headers)
      .send({ destroyedOn: "2999-01-01" });
    expect(future.status).toBe(400);

    const rejected = await request(app)
      .post(`${URL}/${tooMuch}/reject`)
      .set(second.headers)
      .send({ reason: "Use a purchase return: the supplier takes them back" });
    expect(rejected.body.data).toMatchObject({ status: "rejected", number: null });
    expect((await request(app).delete(`${URL}/${tooMuch}`).set(manager.headers)).status).toBe(409);
    expect(await onHand(soap.variantId, branch.id)).toBe(3000);

    // Drafts can be deleted; other branches' records are not found.
    const draft = newId();
    await record(
      manager.headers,
      { ...body, lines: [{ variantId: soap.variantId, qtyMilli: 1000 }] },
      draft,
    );
    expect((await request(app).delete(`${URL}/${draft}`).set(manager.headers)).status).toBe(204);
    const other = await branchScene();
    expect((await request(app).get(`${URL}/${tooMuch}`).set(other.manager.headers)).status).toBe(
      404,
    );
  });
});

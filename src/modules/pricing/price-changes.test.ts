import { and, asc, eq } from "drizzle-orm";
import request from "supertest";
import { beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../../app";
import { db } from "../../db/client";
import { auditLog, priceChanges, variantBranch, variants } from "../../db/schema";
import { jobDefinition } from "../../jobs/definitions";
import { runJob } from "../../jobs/runner";
import { newId } from "../../lib/ids";
import { systemContext } from "../../lib/request-context";
import {
  buildSetting,
  buildBranch,
  buildProduct,
  buildRole,
  buildSession,
  buildUser,
} from "../../test/builders";
import { cookieHeaders } from "../../test/http";
import { applyDue } from "./price-changes.service";

const app = createApp();
const HOUR_MS = 60 * 60 * 1000;

async function actor(options: Parameters<typeof buildUser>[1] = {}) {
  const built = await buildUser(db, options);
  const { token } = await buildSession(db, built.user.id);
  return { ...built, token, headers: cookieHeaders(token) };
}

function change(headers: Record<string, string>, body: Record<string, unknown>) {
  return request(app)
    .post("/api/v1/price-changes")
    .set(headers)
    .send({ id: newId(), ...body });
}

async function basePrice(variantId: string): Promise<number | undefined> {
  const [row] = await db.select().from(variants).where(eq(variants.id, variantId));
  return row?.pricePaisa;
}

async function override(variantId: string, branchId: string): Promise<number | null | undefined> {
  const [row] = await db
    .select()
    .from(variantBranch)
    .where(and(eq(variantBranch.variantId, variantId), eq(variantBranch.branchId, branchId)));
  return row?.pricePaisa;
}

function inHours(hours: number): string {
  return new Date(Date.now() + hours * HOUR_MS).toISOString();
}

describe("price changes (PRC-01, PRC-02)", () => {
  // These cases cover the one-person flow; the maker-checker default (AUTH-16) has its own file.
  beforeAll(async () => {
    await buildSetting(db, "sales.priceChangeApproval", false);
  });

  it("changes a base price with history, idempotently, and audits it", async () => {
    const owner = await actor({ roles: ["owner"] });
    const { product, variant } = await buildProduct(db, {
      variant: { mrpPaisa: 12_000, pricePaisa: 10_000 },
    });
    const id = newId();
    const body = { id, variantId: variant.id, newPricePaisa: 11_500, reason: "Supplier increase" };

    const created = await request(app).post("/api/v1/price-changes").set(owner.headers).send(body);
    expect(created.status).toBe(201);
    expect(created.body.data).toMatchObject({
      id,
      variant: {
        id: variant.id,
        sku: variant.sku,
        productId: product.id,
        productName: product.name,
      },
      branch: null,
      oldPricePaisa: 10_000,
      newPricePaisa: 11_500,
      status: "applied",
      reason: "Supplier increase",
      failureReason: null,
      createdBy: { id: owner.user.id, name: owner.user.name },
      cancelledBy: null,
    });
    expect(created.body.data.appliedAt).toBe(created.body.data.effectiveAt);
    expect(await basePrice(variant.id)).toBe(11_500);

    // The same id again writes nothing; a different change under the same id is refused.
    const again = await request(app).post("/api/v1/price-changes").set(owner.headers).send(body);
    expect(again.status).toBe(200);
    expect(again.body.data.oldPricePaisa).toBe(10_000);
    expect(await db.$count(priceChanges, eq(priceChanges.variantId, variant.id))).toBe(1);
    const mismatch = await request(app)
      .post("/api/v1/price-changes")
      .set(owner.headers)
      .send({ ...body, newPricePaisa: 11_000 });
    expect(mismatch.status).toBe(409);
    expect(mismatch.body.error.details.reason).toBe("ID_MISMATCH");
    expect(await basePrice(variant.id)).toBe(11_500);

    // A past effective time means now.
    const second = await change(owner.headers, {
      variantId: variant.id,
      newPricePaisa: 12_000,
      effectiveAt: inHours(-5),
    });
    expect(second.body.data).toMatchObject({ status: "applied", oldPricePaisa: 11_500 });

    const audit = await db
      .select()
      .from(auditLog)
      .where(and(eq(auditLog.action, "price.changed"), eq(auditLog.entityId, id)));
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      actorId: owner.user.id,
      entityType: "price_change",
      reason: "Supplier increase",
      before: { pricePaisa: 10_000, sku: variant.sku },
      after: { pricePaisa: 11_500, branchId: null },
    });

    const history = await request(app)
      .get(`/api/v1/price-changes?variantId=${variant.id}&sort=createdAt`)
      .set(owner.headers);
    expect(history.body.meta.total).toBe(2);
    expect(
      history.body.data.map((row: { oldPricePaisa: number; newPricePaisa: number }) => [
        row.oldPricePaisa,
        row.newPricePaisa,
      ]),
    ).toEqual([
      [10_000, 11_500],
      [11_500, 12_000],
    ]);
    const byProduct = await request(app)
      .get(`/api/v1/price-changes?productId=${product.id}&branchId=base&status=applied`)
      .set(owner.headers);
    expect(byProduct.body.meta.total).toBe(2);
    const tomorrowOnly = await request(app)
      .get(`/api/v1/price-changes?variantId=${variant.id}&from=2099-01-01`)
      .set(owner.headers);
    expect(tomorrowOnly.body.data).toEqual([]);
  });

  it("never lets a base price or a branch override exceed the MRP", async () => {
    const owner = await actor({ roles: ["owner"] });
    const branch = await buildBranch(db);
    const { variant } = await buildProduct(db, {
      variant: { mrpPaisa: 12_000, pricePaisa: 10_000 },
    });

    const base = await change(owner.headers, { variantId: variant.id, newPricePaisa: 12_001 });
    expect(base.status).toBe(422);
    expect(base.body.error.details).toMatchObject({
      rule: "PRICE_ABOVE_MRP",
      mrpPaisa: 12_000,
      pricePaisa: 12_001,
      sku: variant.sku,
    });
    const branchPrice = await change(owner.headers, {
      variantId: variant.id,
      branchId: branch.id,
      newPricePaisa: 12_001,
    });
    expect(branchPrice.status).toBe(422);
    expect(branchPrice.body.error.details.rule).toBe("PRICE_ABOVE_MRP");
    const scheduled = await change(owner.headers, {
      variantId: variant.id,
      newPricePaisa: 13_000,
      effectiveAt: inHours(24),
    });
    expect(scheduled.status).toBe(422);
    expect(await basePrice(variant.id)).toBe(10_000);
    expect(await override(variant.id, branch.id)).toBeUndefined();
    expect(await db.$count(priceChanges, eq(priceChanges.variantId, variant.id))).toBe(0);

    // At the MRP is allowed; money is whole paisa.
    const atMrp = await change(owner.headers, { variantId: variant.id, newPricePaisa: 12_000 });
    expect(atMrp.status).toBe(201);
    const fraction = await change(owner.headers, { variantId: variant.id, newPricePaisa: 99.5 });
    expect(fraction.status).toBe(400);
    const negative = await change(owner.headers, { variantId: variant.id, newPricePaisa: -1 });
    expect(negative.status).toBe(400);
    const noBase = await change(owner.headers, { variantId: variant.id, newPricePaisa: null });
    expect(noBase.status).toBe(400);
    const unknown = await change(owner.headers, { variantId: newId(), newPricePaisa: 100 });
    expect(unknown.status).toBe(400);
    expect(unknown.body.error.details[0].path).toBe("variantId");

    // The MRP cannot drop below a branch price in force or a scheduled price.
    await change(owner.headers, { variantId: variant.id, newPricePaisa: 9_000 }).expect(201);
    await change(owner.headers, {
      variantId: variant.id,
      branchId: branch.id,
      newPricePaisa: 11_000,
    }).expect(201);
    const belowOverride = await request(app)
      .patch(`/api/v1/variants/${variant.id}`)
      .set(owner.headers)
      .send({ mrpPaisa: 10_500 });
    expect(belowOverride.status).toBe(422);
    expect(belowOverride.body.error.details).toMatchObject({
      rule: "PRICE_ABOVE_MRP",
      branchId: branch.id,
      pricePaisa: 11_000,
    });
    await change(owner.headers, {
      variantId: variant.id,
      newPricePaisa: 11_800,
      effectiveAt: inHours(48),
    }).expect(201);
    const belowScheduled = await request(app)
      .patch(`/api/v1/variants/${variant.id}`)
      .set(owner.headers)
      .send({ mrpPaisa: 11_500 });
    expect(belowScheduled.status).toBe(422);
    expect(belowScheduled.body.error.details).toMatchObject({
      rule: "PRICE_ABOVE_MRP",
      pricePaisa: 11_800,
    });
    const fine = await request(app)
      .patch(`/api/v1/variants/${variant.id}`)
      .set(owner.headers)
      .send({ mrpPaisa: 11_800 });
    expect(fine.status).toBe(200);
  });

  it("sets and removes a branch override, only in the actor's branches", async () => {
    const mine = await buildBranch(db);
    const theirs = await buildBranch(db);
    const role = await buildRole(db, {
      permissions: ["product.view", "product.price.update"],
    });
    const manager = await actor({ roles: [role], branchIds: [mine.id] });
    const { variant } = await buildProduct(db, { variant: { pricePaisa: 10_000 } });

    const set = await change(manager.headers, {
      variantId: variant.id,
      branchId: mine.id,
      newPricePaisa: 9_500,
    });
    expect(set.status).toBe(201);
    expect(set.body.data).toMatchObject({
      branch: { id: mine.id, code: mine.code, name: mine.name },
      oldPricePaisa: null,
      newPricePaisa: 9_500,
      status: "applied",
    });
    expect(await override(variant.id, mine.id)).toBe(9_500);
    expect(await basePrice(variant.id)).toBe(10_000);
    const settings = await request(app)
      .get(`/api/v1/variants/${variant.id}/branches/${mine.id}`)
      .set(manager.headers);
    expect(settings.body.data).toMatchObject({
      overridePricePaisa: 9_500,
      effectivePricePaisa: 9_500,
    });

    const foreign = await change(manager.headers, {
      variantId: variant.id,
      branchId: theirs.id,
      newPricePaisa: 9_000,
    });
    expect(foreign.status).toBe(403);
    expect(await override(variant.id, theirs.id)).toBeUndefined();

    const removed = await change(manager.headers, {
      variantId: variant.id,
      branchId: mine.id,
      newPricePaisa: null,
    });
    expect(removed.body.data).toMatchObject({ oldPricePaisa: 9_500, newPricePaisa: null });
    expect(await override(variant.id, mine.id)).toBeNull();
    const after = await request(app)
      .get(`/api/v1/variants/${variant.id}/branches/${mine.id}`)
      .set(manager.headers);
    expect(after.body.data).toMatchObject({
      overridePricePaisa: null,
      effectivePricePaisa: 10_000,
    });

    // The list shows base changes and the overrides of the viewer's own branches only.
    const owner = await actor({ roles: ["owner"] });
    await change(owner.headers, {
      variantId: variant.id,
      branchId: theirs.id,
      newPricePaisa: 9_900,
    }).expect(201);
    const visible = await request(app)
      .get(`/api/v1/price-changes?variantId=${variant.id}`)
      .set(manager.headers);
    expect(visible.body.meta.total).toBe(2);
    expect(
      visible.body.data.every(
        (row: { branch: { id: string } | null }) => row.branch?.id === mine.id,
      ),
    ).toBe(true);
    const all = await request(app)
      .get(`/api/v1/price-changes?variantId=${variant.id}&branchId=${theirs.id}`)
      .set(owner.headers);
    expect(all.body.meta.total).toBe(1);

    const [entry] = await db
      .select()
      .from(auditLog)
      .where(and(eq(auditLog.action, "price.changed"), eq(auditLog.entityId, set.body.data.id)));
    expect(entry).toMatchObject({ branchId: mine.id, before: { pricePaisa: null } });
  });

  it("changes many prices in one transaction: all or none", async () => {
    const owner = await actor({ roles: ["owner"] });
    const branch = await buildBranch(db);
    const first = await buildProduct(db, { variant: { mrpPaisa: 5_000, pricePaisa: 4_000 } });
    const second = await buildProduct(db, { variant: { pricePaisa: 8_000 } });
    const lines = [
      { id: newId(), variantId: first.variant.id, newPricePaisa: 4_500 },
      { id: newId(), variantId: second.variant.id, newPricePaisa: 8_500 },
      { id: newId(), variantId: second.variant.id, branchId: branch.id, newPricePaisa: 8_200 },
    ];

    const bad = await request(app)
      .post("/api/v1/price-changes/bulk")
      .set(owner.headers)
      .send({
        changes: [
          ...lines,
          { id: newId(), variantId: first.variant.id, branchId: branch.id, newPricePaisa: 5_001 },
        ],
      });
    expect(bad.status).toBe(422);
    expect(bad.body.error.details).toMatchObject({
      rule: "PRICE_ABOVE_MRP",
      field: "changes.3.newPricePaisa",
    });
    expect(await basePrice(first.variant.id)).toBe(4_000);
    expect(await basePrice(second.variant.id)).toBe(8_000);
    expect(await db.$count(priceChanges, eq(priceChanges.variantId, second.variant.id))).toBe(0);

    const twice = await request(app)
      .post("/api/v1/price-changes/bulk")
      .set(owner.headers)
      .send({ changes: [lines[0], { ...lines[0], id: newId() }] });
    expect(twice.status).toBe(400);

    const done = await request(app)
      .post("/api/v1/price-changes/bulk")
      .set(owner.headers)
      .send({ changes: lines, reason: "Eid price list" });
    expect(done.status).toBe(201);
    expect(done.body.data.map((row: { id: string }) => row.id)).toEqual(
      lines.map((line) => line.id),
    );
    expect(
      done.body.data.every((row: { status: string; reason: string }) => {
        return row.status === "applied" && row.reason === "Eid price list";
      }),
    ).toBe(true);
    expect(await basePrice(first.variant.id)).toBe(4_500);
    expect(await basePrice(second.variant.id)).toBe(8_500);
    expect(await override(second.variant.id, branch.id)).toBe(8_200);

    const again = await request(app)
      .post("/api/v1/price-changes/bulk")
      .set(owner.headers)
      .send({ changes: lines, reason: "Eid price list" });
    expect(again.status).toBe(200);
    expect(await db.$count(priceChanges, eq(priceChanges.variantId, second.variant.id))).toBe(2);
    const audited = await db
      .select({ id: auditLog.entityId })
      .from(auditLog)
      .where(eq(auditLog.action, "price.changed"));
    for (const line of lines) {
      expect(audited.filter((row) => row.id === line.id)).toHaveLength(1);
    }
  });

  it("schedules a change, lets it be cancelled, and applies due ones in order", async () => {
    const owner = await actor({ roles: ["owner"] });
    const { variant } = await buildProduct(db, {
      variant: { mrpPaisa: 20_000, pricePaisa: 10_000 },
    });
    const at = inHours(2);

    const scheduled = await change(owner.headers, {
      variantId: variant.id,
      newPricePaisa: 11_000,
      effectiveAt: at,
      reason: "Monthly review",
    });
    expect(scheduled.status).toBe(201);
    expect(scheduled.body.data).toMatchObject({
      status: "scheduled",
      oldPricePaisa: null,
      newPricePaisa: 11_000,
      appliedAt: null,
      effectiveAt: at,
    });
    expect(await basePrice(variant.id)).toBe(10_000);
    const later = await change(owner.headers, {
      variantId: variant.id,
      newPricePaisa: 12_000,
      effectiveAt: inHours(3),
    });
    const dropped = await change(owner.headers, {
      variantId: variant.id,
      newPricePaisa: 19_000,
      effectiveAt: inHours(1),
    });

    const cancelled = await request(app)
      .post(`/api/v1/price-changes/${dropped.body.data.id}/cancel`)
      .set(owner.headers);
    expect(cancelled.status).toBe(200);
    expect(cancelled.body.data).toMatchObject({
      status: "cancelled",
      cancelledBy: { id: owner.user.id },
    });

    // Nothing is due yet.
    expect(await applyDue(systemContext("test-run"), new Date())).toEqual({
      applied: 0,
      failed: 0,
    });
    expect(await basePrice(variant.id)).toBe(10_000);

    // Four hours on, both remaining changes are due and land in order of their effective time.
    const result = await applyDue(systemContext("test-run"), new Date(Date.now() + 4 * HOUR_MS));
    expect(result).toEqual({ applied: 2, failed: 0 });
    expect(await basePrice(variant.id)).toBe(12_000);
    const history = await request(app)
      .get(`/api/v1/price-changes?variantId=${variant.id}&sort=effectiveAt`)
      .set(owner.headers);
    expect(
      history.body.data.map(
        (row: { status: string; oldPricePaisa: number | null; newPricePaisa: number }) => [
          row.status,
          row.oldPricePaisa,
          row.newPricePaisa,
        ],
      ),
    ).toEqual([
      ["cancelled", null, 19_000],
      ["applied", 10_000, 11_000],
      ["applied", 11_000, 12_000],
    ]);
    // Running again applies nothing twice.
    expect(await applyDue(systemContext("test-run"), new Date(Date.now() + 5 * HOUR_MS))).toEqual({
      applied: 0,
      failed: 0,
    });

    const applied = await request(app)
      .post(`/api/v1/price-changes/${later.body.data.id}/cancel`)
      .set(owner.headers);
    expect(applied.status).toBe(409);
    expect(applied.body.error.details).toMatchObject({
      reason: "INVALID_STATE",
      status: "applied",
    });

    const actions = await db
      .select({ action: auditLog.action, actorId: auditLog.actorId })
      .from(auditLog)
      .where(eq(auditLog.entityId, scheduled.body.data.id))
      .orderBy(asc(auditLog.seq));
    expect(actions).toEqual([
      { action: "price.scheduled", actorId: owner.user.id },
      // Applied by the system, not by a signed-in user.
      { action: "price.changed", actorId: null },
    ]);
    const [cancelAudit] = await db
      .select()
      .from(auditLog)
      .where(eq(auditLog.action, "price.change_cancelled"));
    expect(cancelAudit).toMatchObject({ entityId: dropped.body.data.id, actorId: owner.user.id });
  });

  it("marks a scheduled change failed when the MRP guard no longer holds", async () => {
    const owner = await actor({ roles: ["owner"] });
    const branch = await buildBranch(db);
    const { variant } = await buildProduct(db, {
      variant: { mrpPaisa: 20_000, pricePaisa: 10_000 },
    });
    const base = await change(owner.headers, {
      variantId: variant.id,
      newPricePaisa: 15_000,
      effectiveAt: inHours(1),
    });
    const branchPrice = await change(owner.headers, {
      variantId: variant.id,
      branchId: branch.id,
      newPricePaisa: 9_000,
      effectiveAt: inHours(1),
    });
    expect(base.status).toBe(201);
    expect(branchPrice.status).toBe(201);

    // The API refuses to lower the MRP below a scheduled price, so the MRP is lowered here the
    // way an import or a correction could: directly.
    await db.update(variants).set({ mrpPaisa: 14_000 }).where(eq(variants.id, variant.id));

    // The registered job is what applies due changes; it runs with the current time.
    await db
      .update(priceChanges)
      .set({ effectiveAt: new Date(Date.now() - 1_000) })
      .where(eq(priceChanges.variantId, variant.id));
    const job = jobDefinition("price-changes");
    if (!job) throw new Error("the price-changes job is not registered");
    await runJob(job);

    expect(await basePrice(variant.id)).toBe(10_000);
    expect(await override(variant.id, branch.id)).toBe(9_000);
    const rows = await request(app)
      .get(`/api/v1/price-changes?variantId=${variant.id}&status=failed`)
      .set(owner.headers);
    expect(rows.body.data).toHaveLength(1);
    expect(rows.body.data[0]).toMatchObject({
      id: base.body.data.id,
      status: "failed",
      appliedAt: null,
      oldPricePaisa: null,
    });
    expect(rows.body.data[0].failureReason).toContain(variant.sku);
    const [failure] = await db
      .select()
      .from(auditLog)
      .where(eq(auditLog.action, "price.change_failed"));
    expect(failure).toMatchObject({
      entityId: base.body.data.id,
      actorId: null,
      after: { status: "failed", newPricePaisa: 15_000, mrpPaisa: 14_000 },
    });
    const failed = await request(app)
      .post(`/api/v1/price-changes/${base.body.data.id}/cancel`)
      .set(owner.headers);
    expect(failed.status).toBe(409);
  });

  it("is closed to people without product.price.update", async () => {
    // The stock keeper edits products but not prices.
    const keeper = await actor({ roles: ["inventory"] });
    const { variant } = await buildProduct(db);
    const single = await change(keeper.headers, { variantId: variant.id, newPricePaisa: 1 });
    expect(single.status).toBe(403);
    expect(single.body.error.details.missing).toEqual(["product.price.update"]);
    const bulk = await request(app)
      .post("/api/v1/price-changes/bulk")
      .set(keeper.headers)
      .send({ changes: [{ id: newId(), variantId: variant.id, newPricePaisa: 1 }] });
    expect(bulk.status).toBe(403);
    const cancel = await request(app)
      .post(`/api/v1/price-changes/${newId()}/cancel`)
      .set(keeper.headers);
    expect(cancel.status).toBe(403);
    expect((await request(app).get("/api/v1/price-changes").set(keeper.headers)).status).toBe(200);
    expect(await basePrice(variant.id)).toBe(variant.pricePaisa);
    const nobody = await actor({ roles: [await buildRole(db, { permissions: ["stock.view"] })] });
    expect((await request(app).get("/api/v1/price-changes").set(nobody.headers)).status).toBe(403);
    expect((await request(app).get("/api/v1/price-changes")).status).toBe(401);
  });
});

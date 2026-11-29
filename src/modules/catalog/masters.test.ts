import { asc, eq } from "drizzle-orm";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { createApp } from "../../app";
import { db } from "../../db/client";
import { auditLog } from "../../db/schema";
import { newId } from "../../lib/ids";
import {
  buildBrand,
  buildCategory,
  buildProduct,
  buildSession,
  buildUnit,
  buildUser,
} from "../../test/builders";
import { cookieHeaders } from "../../test/http";

const app = createApp();

async function actor(options: Parameters<typeof buildUser>[1] = {}) {
  const built = await buildUser(db, options);
  const { token } = await buildSession(db, built.user.id);
  return { ...built, headers: cookieHeaders(token) };
}

function createCategory(headers: Record<string, string>, body: Record<string, unknown>) {
  return request(app)
    .post("/api/v1/categories")
    .set(headers)
    .send({ id: newId(), ...body });
}

describe("categories (CAT-01)", () => {
  it("builds a tree of at most three levels, idempotently, with slugs and audited changes", async () => {
    const owner = await actor({ roles: ["owner"] });
    const grocery = await createCategory(owner.headers, { name: "Grocery & Staples" });
    expect(grocery.status).toBe(201);
    expect(grocery.body.data).toMatchObject({
      slug: "grocery-staples",
      depth: 1,
      parent: null,
      path: ["Grocery & Staples"],
      productCount: 0,
      childCount: 0,
      image: null,
      isActive: true,
    });

    const again = await request(app)
      .post("/api/v1/categories")
      .set(owner.headers)
      .send({ id: grocery.body.data.id, name: "Grocery & Staples" });
    expect(again.status).toBe(200);
    const mismatch = await request(app)
      .post("/api/v1/categories")
      .set(owner.headers)
      .send({ id: grocery.body.data.id, name: "Something else" });
    expect(mismatch.status).toBe(409);
    expect(mismatch.body.error.details.reason).toBe("ID_MISMATCH");

    const rice = await createCategory(owner.headers, {
      name: "Rice",
      parentId: grocery.body.data.id,
    });
    const aromatic = await createCategory(owner.headers, {
      name: "Aromatic",
      parentId: rice.body.data.id,
    });
    expect(aromatic.body.data).toMatchObject({
      depth: 3,
      path: ["Grocery & Staples", "Rice", "Aromatic"],
      parent: { id: rice.body.data.id, name: "Rice" },
    });
    const tooDeep = await createCategory(owner.headers, {
      name: "Too deep",
      parentId: aromatic.body.data.id,
    });
    expect(tooDeep.status).toBe(422);
    expect(tooDeep.body.error.details.rule).toBe("CATEGORY_DEPTH");

    // Sibling names are unique without regard to case; the same name elsewhere is fine.
    const sibling = await createCategory(owner.headers, {
      name: "rice",
      parentId: grocery.body.data.id,
    });
    expect(sibling.body.error.details).toMatchObject({ reason: "DUPLICATE", field: "name" });
    const elsewhere = await createCategory(owner.headers, { name: "Rice" });
    expect(elsewhere.status).toBe(201);
    // The derived slug is made unique.
    expect(elsewhere.body.data.slug).toBe("rice-2");
    const takenSlug = await createCategory(owner.headers, { name: "Paddy", slug: "rice" });
    expect(takenSlug.body.error.details).toMatchObject({ reason: "DUPLICATE", field: "slug" });

    const actions = await db
      .select({ action: auditLog.action })
      .from(auditLog)
      .where(eq(auditLog.entityType, "category"))
      .orderBy(asc(auditLog.seq));
    expect(actions.map((row) => row.action)).toEqual([
      "category.created",
      "category.created",
      "category.created",
      "category.created",
    ]);
  });

  it("refuses cycles and moves that would push a subtree below level three", async () => {
    const owner = await actor({ roles: ["owner"] });
    const top = await buildCategory(db);
    const middle = await buildCategory(db, { parentId: top.id });
    const leaf = await buildCategory(db, { parentId: middle.id });
    const other = await buildCategory(db);
    const otherChild = await buildCategory(db, { parentId: other.id });

    const cycle = await request(app)
      .patch(`/api/v1/categories/${top.id}`)
      .set(owner.headers)
      .send({ parentId: leaf.id });
    expect(cycle.status).toBe(422);
    expect(cycle.body.error.details.rule).toBe("CATEGORY_CYCLE");

    // `middle` has a child, so below `otherChild` (level 2) its leaf would be at level 4.
    const deep = await request(app)
      .patch(`/api/v1/categories/${middle.id}`)
      .set(owner.headers)
      .send({ parentId: otherChild.id });
    expect(deep.body.error.details.rule).toBe("CATEGORY_DEPTH");

    const moved = await request(app)
      .patch(`/api/v1/categories/${middle.id}`)
      .set(owner.headers)
      .send({ parentId: null, sortOrder: 5 });
    expect(moved.status).toBe(200);
    expect(moved.body.data).toMatchObject({ depth: 1, parent: null, sortOrder: 5 });
    const leafAfter = await request(app).get(`/api/v1/categories/${leaf.id}`).set(owner.headers);
    expect(leafAfter.body.data).toMatchObject({ depth: 2, path: [middle.name, leaf.name] });

    const stale = await request(app)
      .patch(`/api/v1/categories/${middle.id}`)
      .set(owner.headers)
      .send({ name: "Late edit", ifUnmodifiedSince: "2020-01-01T00:00:00.000Z" });
    expect(stale.status).toBe(409);
    expect(stale.body.error.details.reason).toBe("STALE");

    const roots = await request(app)
      .get("/api/v1/categories?parentId=root&pageSize=100")
      .set(owner.headers);
    const rootIds = roots.body.data.map((row: { id: string }) => row.id);
    expect(rootIds).toEqual(expect.arrayContaining([top.id, middle.id, other.id]));
    expect(rootIds).not.toContain(leaf.id);
    expect(roots.body.meta.total).toBe(rootIds.length);
  });

  it("cannot deactivate a category with active sub-categories or products", async () => {
    const owner = await actor({ roles: ["owner"] });
    const parent = await buildCategory(db);
    const child = await buildCategory(db, { parentId: parent.id });
    const { product } = await buildProduct(db, { categoryId: child.id });

    const counted = await request(app).get(`/api/v1/categories/${parent.id}`).set(owner.headers);
    expect(counted.body.data).toMatchObject({ productCount: 1, childCount: 1 });

    const withChild = await request(app)
      .post(`/api/v1/categories/${parent.id}/deactivate`)
      .set(owner.headers)
      .send({ reason: "Range closed" });
    expect(withChild.status).toBe(422);
    expect(withChild.body.error.details).toMatchObject({
      rule: "CATEGORY_IN_USE",
      activeChildren: 1,
    });
    const withProduct = await request(app)
      .post(`/api/v1/categories/${child.id}/deactivate`)
      .set(owner.headers)
      .send({ reason: "Range closed" });
    expect(withProduct.body.error.details).toMatchObject({
      rule: "CATEGORY_IN_USE",
      activeProducts: 1,
    });

    await request(app)
      .post(`/api/v1/products/${product.id}/status`)
      .set(owner.headers)
      .send({ status: "blocked", reason: "Range closed" })
      .expect(200);
    const closed = await request(app)
      .post(`/api/v1/categories/${child.id}/deactivate`)
      .set(owner.headers)
      .send({ reason: "Range closed" });
    expect(closed.status).toBe(200);
    expect(closed.body.data.isActive).toBe(false);

    // Nothing new goes into a deactivated category.
    const intoClosed = await createCategory(owner.headers, { name: "New", parentId: child.id });
    expect(intoClosed.body.error.details.rule).toBe("CATEGORY_INACTIVE");

    await request(app)
      .post(`/api/v1/categories/${parent.id}/deactivate`)
      .set(owner.headers)
      .send({ reason: "Range closed" })
      .expect(200);
    const orphan = await request(app)
      .post(`/api/v1/categories/${child.id}/activate`)
      .set(owner.headers);
    expect(orphan.body.error.details.rule).toBe("CATEGORY_INACTIVE");

    const inactive = await request(app)
      .get("/api/v1/categories?status=inactive&pageSize=100")
      .set(owner.headers);
    expect(inactive.body.data.map((row: { id: string }) => row.id)).toEqual(
      expect.arrayContaining([parent.id, child.id]),
    );
  });

  it("is closed to people without category.manage", async () => {
    const cashier = await actor({ roles: ["cashier"] });
    const category = await buildCategory(db);
    const read = await request(app).get("/api/v1/categories").set(cashier.headers);
    expect(read.status).toBe(200);
    const write = await createCategory(cashier.headers, { name: "Mine" });
    expect(write.status).toBe(403);
    expect(write.body.error.details.missing).toEqual(["category.manage"]);
    const close = await request(app)
      .post(`/api/v1/categories/${category.id}/deactivate`)
      .set(cashier.headers)
      .send({ reason: "No" });
    expect(close.status).toBe(403);
    expect((await request(app).get("/api/v1/categories")).status).toBe(401);
  });
});

describe("brands (CAT-01)", () => {
  it("creates idempotently, keeps names unique and refuses to close a brand in use", async () => {
    const owner = await actor({ roles: ["owner"] });
    const id = newId();
    const created = await request(app)
      .post("/api/v1/brands")
      .set(owner.headers)
      .send({ id, name: "Pran" });
    expect(created.status).toBe(201);
    expect(created.body.data).toMatchObject({ id, name: "Pran", isActive: true, productCount: 0 });
    const again = await request(app)
      .post("/api/v1/brands")
      .set(owner.headers)
      .send({ id, name: "Pran" });
    expect(again.status).toBe(200);
    const duplicate = await request(app)
      .post("/api/v1/brands")
      .set(owner.headers)
      .send({ id: newId(), name: "PRAN" });
    expect(duplicate.status).toBe(409);
    expect(duplicate.body.error.details).toMatchObject({ reason: "DUPLICATE", field: "name" });

    const renamed = await request(app)
      .patch(`/api/v1/brands/${id}`)
      .set(owner.headers)
      .send({ name: "PRAN Foods", ifUnmodifiedSince: created.body.data.updatedAt });
    expect(renamed.body.data.name).toBe("PRAN Foods");
    const stale = await request(app)
      .patch(`/api/v1/brands/${id}`)
      .set(owner.headers)
      .send({ name: "Old tab", ifUnmodifiedSince: created.body.data.updatedAt });
    expect(stale.body.error.details.reason).toBe("STALE");

    const { product } = await buildProduct(db, { brandId: id });
    const inUse = await request(app)
      .post(`/api/v1/brands/${id}/deactivate`)
      .set(owner.headers)
      .send({ reason: "Delisted" });
    expect(inUse.status).toBe(422);
    expect(inUse.body.error.details).toMatchObject({ rule: "BRAND_IN_USE", activeProducts: 1 });
    await request(app)
      .post(`/api/v1/products/${product.id}/status`)
      .set(owner.headers)
      .send({ status: "blocked", reason: "Delisted" })
      .expect(200);
    const closed = await request(app)
      .post(`/api/v1/brands/${id}/deactivate`)
      .set(owner.headers)
      .send({ reason: "Delisted" });
    expect(closed.body.data.isActive).toBe(false);
    const listed = await request(app).get("/api/v1/brands?q=pran").set(owner.headers);
    expect(listed.body.data).toEqual([]);
    const reopened = await request(app).post(`/api/v1/brands/${id}/activate`).set(owner.headers);
    expect(reopened.body.data.isActive).toBe(true);

    const actions = await db
      .select({ action: auditLog.action })
      .from(auditLog)
      .where(eq(auditLog.entityId, id))
      .orderBy(asc(auditLog.seq));
    expect(actions.map((row) => row.action)).toEqual([
      "brand.created",
      "brand.updated",
      "brand.deactivated",
      "brand.activated",
    ]);
  });

  it("is closed to people without brand.manage", async () => {
    const cashier = await actor({ roles: ["cashier"] });
    const brand = await buildBrand(db);
    expect((await request(app).get("/api/v1/brands").set(cashier.headers)).status).toBe(200);
    const write = await request(app)
      .patch(`/api/v1/brands/${brand.id}`)
      .set(cashier.headers)
      .send({ name: "Renamed" });
    expect(write.status).toBe(403);
    expect(write.body.error.details.missing).toEqual(["brand.manage"]);
  });
});

describe("units (CAT-01)", () => {
  it("creates idempotently with a fixed code and refuses to close a unit in use", async () => {
    const owner = await actor({ roles: ["owner"] });
    const id = newId();
    const body = { id, code: "CTN", name: "Carton", allowsFraction: false };
    const created = await request(app).post("/api/v1/units").set(owner.headers).send(body);
    expect(created.status).toBe(201);
    expect(created.body.data).toMatchObject({ code: "ctn", name: "Carton", allowsFraction: false });
    expect((await request(app).post("/api/v1/units").set(owner.headers).send(body)).status).toBe(
      200,
    );
    const duplicate = await request(app)
      .post("/api/v1/units")
      .set(owner.headers)
      .send({ ...body, id: newId() });
    expect(duplicate.body.error.details).toMatchObject({ reason: "DUPLICATE", field: "code" });

    // The code cannot be edited: the update body takes a name only.
    const recode = await request(app)
      .patch(`/api/v1/units/${id}`)
      .set(owner.headers)
      .send({ name: "Carton", code: "box" });
    expect(recode.status).toBe(400);
    const renamed = await request(app)
      .patch(`/api/v1/units/${id}`)
      .set(owner.headers)
      .send({ name: "Carton (master)" });
    expect(renamed.body.data).toMatchObject({ code: "ctn", name: "Carton (master)" });

    const { product } = await buildProduct(db, { baseUnitId: id });
    const inUse = await request(app)
      .post(`/api/v1/units/${id}/deactivate`)
      .set(owner.headers)
      .send({ reason: "Unused" });
    expect(inUse.status).toBe(422);
    expect(inUse.body.error.details).toMatchObject({ rule: "UNIT_IN_USE", activeProducts: 1 });
    await request(app)
      .post(`/api/v1/products/${product.id}/status`)
      .set(owner.headers)
      .send({ status: "blocked", reason: "Gone" })
      .expect(200);
    const closed = await request(app)
      .post(`/api/v1/units/${id}/deactivate`)
      .set(owner.headers)
      .send({ reason: "Unused" });
    expect(closed.body.data.isActive).toBe(false);
    const active = await request(app).get("/api/v1/units?pageSize=100").set(owner.headers);
    expect(active.body.data.map((unit: { id: string }) => unit.id)).not.toContain(id);
  });

  it("is closed to people without unit.manage", async () => {
    const cashier = await actor({ roles: ["cashier"] });
    const unit = await buildUnit(db);
    expect((await request(app).get(`/api/v1/units/${unit.id}`).set(cashier.headers)).status).toBe(
      200,
    );
    const write = await request(app)
      .post("/api/v1/units")
      .set(cashier.headers)
      .send({ id: newId(), code: "bag", name: "Bag", allowsFraction: false });
    expect(write.status).toBe(403);
    expect(write.body.error.details.missing).toEqual(["unit.manage"]);
  });
});

describe("category loyalty flag", () => {
  it("marks a category as earning no loyalty points (CUS-03)", async () => {
    const owner = await actor({ roles: ["owner"] });
    const tobacco = await createCategory(owner.headers, {
      name: `Tobacco ${newId().slice(-6)}`,
      pointsExcluded: true,
    });
    expect(tobacco.body.data.pointsExcluded).toBe(true);
    const plain = await createCategory(owner.headers, { name: `Snacks ${newId().slice(-6)}` });
    expect(plain.body.data.pointsExcluded).toBe(false);
    const flipped = await request(app)
      .patch(`/api/v1/categories/${plain.body.data.id}`)
      .set(owner.headers)
      .send({ pointsExcluded: true });
    expect(flipped.body.data.pointsExcluded).toBe(true);
  });
});

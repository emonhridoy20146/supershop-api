import request from "supertest";
import { describe, expect, it } from "vitest";
import { createApp } from "../../app";
import { db } from "../../db/client";
import { newId } from "../../lib/ids";
import { buildSession, buildUser } from "../../test/builders";
import { cookieHeaders } from "../../test/http";

const app = createApp();

async function actor(options: Parameters<typeof buildUser>[1] = {}) {
  const built = await buildUser(db, options);
  const { token } = await buildSession(db, built.user.id);
  return { ...built, headers: cookieHeaders(token) };
}

const config = {
  filters: { status: "approved" },
  columns: ["number", "supplier"],
  sort: "-createdAt",
};

describe("saved views (05 §6a)", () => {
  it("saves a private view idempotently and lists own and shared views of a screen", async () => {
    const [ayesha, karim] = await Promise.all([actor(), actor()]);
    const body = { id: newId(), screen: "purchase-orders", name: "Open orders", config };
    const created = await request(app).post("/api/v1/saved-views").set(ayesha.headers).send(body);
    expect(created.status).toBe(201);
    expect(created.body.data).toMatchObject({
      ...body,
      isShared: false,
      isMine: true,
      owner: { id: ayesha.user.id },
    });
    expect(
      (await request(app).post("/api/v1/saved-views").set(ayesha.headers).send(body)).status,
    ).toBe(200);
    const sameName = await request(app)
      .post("/api/v1/saved-views")
      .set(ayesha.headers)
      .send({ ...body, id: newId(), name: "open ORDERS" });
    expect(sameName.status).toBe(409);
    expect(sameName.body.error.details).toMatchObject({ reason: "DUPLICATE", field: "name" });

    const list = (who: typeof ayesha, screen = "purchase-orders") =>
      request(app).get(`/api/v1/saved-views?screen=${screen}`).set(who.headers);
    expect((await list(ayesha)).body.data).toHaveLength(1);
    expect((await list(karim)).body.data).toEqual([]);
    expect((await list(ayesha, "products")).body.data).toEqual([]);

    const shared = await request(app)
      .patch(`/api/v1/saved-views/${body.id}`)
      .set(ayesha.headers)
      .send({ isShared: true });
    expect(shared.body.data.isShared).toBe(true);
    const seen = await list(karim);
    expect(seen.body.data).toEqual([
      expect.objectContaining({ id: body.id, isMine: false, isShared: true }),
    ]);
  });

  it("lets only the owner change or delete a view, and hides private views of others", async () => {
    const [ayesha, karim] = await Promise.all([actor(), actor()]);
    const privateId = newId();
    const sharedId = newId();
    await request(app)
      .post("/api/v1/saved-views")
      .set(ayesha.headers)
      .send({ id: privateId, screen: "stock", name: "Mine", config });
    await request(app)
      .post("/api/v1/saved-views")
      .set(ayesha.headers)
      .send({ id: sharedId, screen: "stock", name: "Team", config, isShared: true });

    expect(
      (
        await request(app)
          .patch(`/api/v1/saved-views/${privateId}`)
          .set(karim.headers)
          .send({ name: "X" })
      ).status,
    ).toBe(404);
    expect(
      (await request(app).delete(`/api/v1/saved-views/${privateId}`).set(karim.headers)).status,
    ).toBe(404);
    expect(
      (
        await request(app)
          .patch(`/api/v1/saved-views/${sharedId}`)
          .set(karim.headers)
          .send({ name: "X" })
      ).status,
    ).toBe(403);
    expect(
      (await request(app).delete(`/api/v1/saved-views/${sharedId}`).set(karim.headers)).status,
    ).toBe(403);
    // The same id from someone else is a conflict, never a silent read of the owner's view.
    const stolen = await request(app)
      .post("/api/v1/saved-views")
      .set(karim.headers)
      .send({ id: privateId, screen: "stock", name: "Mine", config });
    expect(stolen.status).toBe(409);

    expect(
      (await request(app).delete(`/api/v1/saved-views/${sharedId}`).set(ayesha.headers)).status,
    ).toBe(204);
    const left = await request(app).get("/api/v1/saved-views?screen=stock").set(ayesha.headers);
    expect(left.body.data.map((view: { id: string }) => view.id)).toEqual([privateId]);
  });

  it("needs a session and validates the request", async () => {
    expect((await request(app).get("/api/v1/saved-views?screen=stock")).status).toBe(401);
    const user = await actor();
    expect((await request(app).get("/api/v1/saved-views").set(user.headers)).status).toBe(400);
    const bad = await request(app)
      .post("/api/v1/saved-views")
      .set(user.headers)
      .send({ id: newId(), screen: "Stock List", name: "", config: {} });
    expect(bad.status).toBe(400);
  });
});

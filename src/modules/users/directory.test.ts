import { inArray } from "drizzle-orm";
import request from "supertest";
import { beforeEach, describe, expect, it } from "vitest";
import { db } from "../../db/client";
import { users } from "../../db/schema";
import { resetRateLimits } from "../../middleware/rate-limit";
import { buildBranch } from "../../test/builders";
import { app, scene, staff } from "../purchasing/test-support";

beforeEach(() => {
  resetRateLimits();
});

describe("colleague directory (D-167)", () => {
  it("finds active staff who share a branch, names only, for task or approval users", async () => {
    const { branch, owner } = await scene();
    const other = await buildBranch(db);
    const me = await staff(branch.id, ["task.view"]);
    const tag = `zq${String(Date.now()).slice(-6)}`;
    const mate = await staff(branch.id, ["po.view"]);
    const stranger = await staff(other.id, ["po.view"]);
    await db
      .update(users)
      .set({ name: `${tag} colleague` })
      .where(inArray(users.id, [mate.user.id, stranger.user.id]));

    const found = await request(app).get(`/api/v1/users/directory?q=${tag}`).set(me.headers);
    expect(found.status, JSON.stringify(found.body)).toBe(200);
    expect(found.body.data).toEqual([
      { id: mate.user.id, name: `${tag} colleague`, username: expect.anything() },
    ]);
    expect(Object.keys(found.body.data[0] as object).sort()).toEqual(["id", "name", "username"]);

    // The owner works everywhere and sees both.
    const all = await request(app).get(`/api/v1/users/directory?q=${tag}`).set(owner.headers);
    expect(all.body.data).toHaveLength(2);

    // Another branch's filter is refused for someone who does not work there.
    const elsewhere = await request(app)
      .get(`/api/v1/users/directory?branchId=${other.id}`)
      .set(me.headers);
    expect(elsewhere.status).toBe(403);

    const nobody = await staff(branch.id, ["po.view"]);
    expect((await request(app).get("/api/v1/users/directory").set(nobody.headers)).status).toBe(
      403,
    );
  });
});

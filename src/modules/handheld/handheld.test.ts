import request from "supertest";
import { describe, expect, it } from "vitest";
import { createApp } from "../../app";
import { db } from "../../db/client";
import { newId } from "../../lib/ids";
import { buildRole } from "../../test/builders";
import { actor, branchScene } from "../inventory/doc-test-helpers";

const app = createApp();
const summary = (headers: Record<string, string>) =>
  request(app).get("/api/v1/handheld/summary").set(headers);

describe("staff app summary (design pass S2)", () => {
  it("counts the open counts of the branch for someone who counts, and only their tasks", async () => {
    const { branch, keeper } = await branchScene();
    const counter = await actor(
      {
        roles: [await buildRole(db, { permissions: ["stock.count", "stock.view", "hr.self"] })],
        branchIds: [branch.id],
      },
      branch.id,
    );
    const before = await summary(counter.headers);
    expect(before.status, JSON.stringify(before.body)).toBe(200);
    expect(before.body.data).toEqual({ counts: { count: 0 } });

    const started = await request(app)
      .post("/api/v1/stock-counts")
      .set(keeper.headers)
      .send({ id: newId(), type: "full" });
    expect(started.status, JSON.stringify(started.body)).toBe(201);
    expect((await summary(counter.headers)).body.data.counts).toEqual({ count: 1 });
  });

  it("is refused to someone with no counted task, and takes no input", async () => {
    const { branch } = await branchScene();
    const clerk = await actor(
      {
        roles: [await buildRole(db, { permissions: ["hr.self"] })],
        branchIds: [branch.id],
      },
      branch.id,
    );
    expect((await summary(clerk.headers)).status).toBe(403);
    const { keeper } = await branchScene();
    const odd = await request(app).get("/api/v1/handheld/summary?extra=1").set(keeper.headers);
    expect(odd.status).toBe(400);
  });
});

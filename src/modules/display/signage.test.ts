import { eq } from "drizzle-orm";
import sharp from "sharp";
import request from "supertest";
import { beforeEach, describe, expect, it } from "vitest";
import { db } from "../../db/client";
import { signageScreens } from "../../db/schema";
import { newId } from "../../lib/ids";
import { resetRateLimits } from "../../middleware/rate-limit";
import { app, scene, staff } from "../purchasing/test-support";
import { checkSilent } from "./signage.service";

const EVERY_DAY = [1, 2, 3, 4, 5, 6, 7];
const bearer = (key: string) => ({ authorization: `Bearer ${key}` });

beforeEach(() => {
  resetRateLimits();
});

async function uploadImage(headers: Record<string, string>): Promise<string> {
  const picture = await sharp({
    create: { width: 40, height: 30, channels: 3, background: "#336644" },
  })
    .png()
    .toBuffer();
  const res = await request(app)
    .post("/api/v1/files")
    .set(headers)
    .field("purpose", "display_image")
    .attach("file", picture, { filename: "screen.png", contentType: "image/png" });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.data.id as string;
}

describe("in-store screens (ADS-01, D-223)", () => {
  it("plays screen playlists at the screen's branch and logs proof of play", async () => {
    const { owner, branch } = await scene();
    const cashier = await staff(branch.id, ["pos.access"]);
    const file = await uploadImage(owner.headers);
    const playlist = async (name: string, surfaces: string[]) => {
      const id = newId();
      const itemId = newId();
      const made = await request(app)
        .post("/api/v1/display-playlists")
        .set(owner.headers)
        .send({
          id,
          name,
          surfaces,
          items: [{ id: itemId, fileId: file, durationSeconds: 15 }],
          schedules: [{ daysOfWeek: EVERY_DAY, branchId: branch.id }],
        });
      expect(made.status, JSON.stringify(made.body)).toBe(201);
      expect(made.body.data.surfaces).toEqual(surfaces);
      return { id, itemId };
    };
    const onScreens = await playlist(`Aisle ads ${newId().slice(-4)}`, ["in_store_screen"]);
    const atCounter = await playlist(`Counter ads ${newId().slice(-4)}`, ["customer_display"]);
    const listed = await request(app)
      .get(`/api/v1/display-playlists?branchId=${branch.id}&surface=in_store_screen`)
      .set(owner.headers);
    expect(listed.body.data.map((row: { id: string }) => row.id)).toEqual([onScreens.id]);

    // Screens are registered by people who manage display ads; names are unique per branch.
    const screen = { id: newId(), branchId: branch.id, name: "Entrance", location: "Door" };
    expect(
      (await request(app).post("/api/v1/signage-screens").set(cashier.headers).send(screen)).status,
    ).toBe(403);
    const made = await request(app).post("/api/v1/signage-screens").set(owner.headers).send(screen);
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    expect(made.body.data).toMatchObject({ orientation: "landscape", lastSeenAt: null });
    const twin = await request(app)
      .post("/api/v1/signage-screens")
      .set(owner.headers)
      .send({ ...screen, id: newId(), name: "ENTRANCE" });
    expect(twin.status).toBe(409);

    // The player uses a key scoped `signage.play`.
    const issued = await request(app)
      .post("/api/v1/api-keys")
      .set(owner.headers)
      .send({
        id: newId(),
        name: `Screen player ${screen.id.slice(-4)}`,
        scopes: ["signage.play"],
      });
    expect(issued.status, JSON.stringify(issued.body)).toBe(201);
    const key = bearer(issued.body.data.key as string);
    expect((await request(app).get("/api/v1/signage-screens").set(key)).status).toBe(403);
    const plan = await request(app).get(`/api/v1/signage-screens/${screen.id}/schedule`).set(key);
    expect(plan.status, JSON.stringify(plan.body)).toBe(200);
    const planned = plan.body.data.playlists.map((row: { id: string }) => row.id);
    expect(planned).toContain(onScreens.id);
    expect(planned).not.toContain(atCounter.id);

    const play = {
      id: newId(),
      playlistId: onScreens.id,
      itemId: onScreens.itemId,
      startedAt: new Date(Date.now() - 60_000).toISOString(),
      playedMs: 15_000,
      completed: true,
    };
    const counterOnly = await request(app)
      .post(`/api/v1/signage-screens/${screen.id}/plays`)
      .set(key)
      .send({
        plays: [{ ...play, id: newId(), playlistId: atCounter.id, itemId: atCounter.itemId }],
      });
    expect(counterOnly.status).toBe(400);
    const sent = await request(app)
      .post(`/api/v1/signage-screens/${screen.id}/plays`)
      .set(key)
      .send({ plays: [play] });
    expect(sent.status, JSON.stringify(sent.body)).toBe(200);
    expect(sent.body.data).toEqual({ recorded: 1, duplicates: 0 });
    const again = await request(app)
      .post(`/api/v1/signage-screens/${screen.id}/plays`)
      .set(key)
      .send({ plays: [play] });
    expect(again.body.data).toEqual({ recorded: 0, duplicates: 1 });

    const report = await request(app)
      .get(`/api/v1/display-plays?groupBy=screen&surface=in_store_screen&branchId=${branch.id}`)
      .set(owner.headers);
    expect(report.status, JSON.stringify(report.body)).toBe(200);
    expect(report.body.data.rows).toEqual([
      expect.objectContaining({
        key: screen.id,
        label: expect.stringContaining("Entrance"),
        plays: 1,
      }),
    ]);
    const seen = await request(app).get(`/api/v1/signage-screens/${screen.id}`).set(owner.headers);
    expect(seen.body.data).toMatchObject({ silent: false });
    expect(seen.body.data.lastPlayAt).not.toBeNull();

    // A screen that stops fetching is reported once.
    await db
      .update(signageScreens)
      .set({ lastSeenAt: new Date(Date.now() - 3 * 60 * 60_000) })
      .where(eq(signageScreens.id, screen.id));
    expect((await checkSilent()).told).toBeGreaterThanOrEqual(1);
    const [alerted] = await db
      .select()
      .from(signageScreens)
      .where(eq(signageScreens.id, screen.id));
    expect(alerted?.silentAlertedAt).not.toBeNull();
    const quiet = await request(app).get(`/api/v1/signage-screens/${screen.id}`).set(owner.headers);
    expect(quiet.body.data).toMatchObject({ silent: true });

    // Switched off, it gets nothing to play.
    await request(app)
      .patch(`/api/v1/signage-screens/${screen.id}`)
      .set(owner.headers)
      .send({ isActive: false })
      .expect(200);
    expect(
      (await request(app).get(`/api/v1/signage-screens/${screen.id}/schedule`).set(key)).status,
    ).toBe(409);
  });
});

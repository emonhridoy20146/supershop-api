import { eq } from "drizzle-orm";
import sharp from "sharp";
import request from "supertest";
import { beforeEach, describe, expect, it } from "vitest";
import { db } from "../../db/client";
import { auditLog, displayPlays } from "../../db/schema";
import { newId } from "../../lib/ids";
import { resetRateLimits } from "../../middleware/rate-limit";
import { buildBranch } from "../../test/builders";
import { app, scene, staff } from "../purchasing/test-support";

const PLAYLISTS = "/api/v1/display-playlists";

beforeEach(() => {
  resetRateLimits();
});

async function uploadImage(headers: Record<string, string>): Promise<string> {
  const picture = await sharp({
    create: { width: 40, height: 30, channels: 3, background: "#224466" },
  })
    .png()
    .toBuffer();
  const res = await request(app)
    .post("/api/v1/files")
    .set(headers)
    .field("purpose", "display_image")
    .attach("file", picture, { filename: "ad.png", contentType: "image/png" });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.data.id as string;
}

const EVERY_DAY = [1, 2, 3, 4, 5, 6, 7];

describe("customer display ad playlists (CFD-09, D-196)", () => {
  it("schedules playlists by branch and priority, and logs proof of play", async () => {
    const { owner, branch } = await scene();
    const other = await buildBranch(db);
    const marketer = await staff(branch.id, ["promotion.view", "display.manage"]);
    const cashier = await staff(branch.id, ["pos.access"]);
    const fileA = await uploadImage(owner.headers);
    const fileB = await uploadImage(owner.headers);

    // Cashiers cannot manage playlists.
    const denied = await request(app).get(PLAYLISTS).set(cashier.headers);
    expect(denied.status).toBe(403);

    // A branch-limited marketer cannot schedule at every branch.
    const wideId = newId();
    const itemWide = newId();
    const narrow = await request(app)
      .post(PLAYLISTS)
      .set(marketer.headers)
      .send({
        id: wideId,
        name: "Company ads",
        items: [{ id: itemWide, fileId: fileA, durationSeconds: 10 }],
        schedules: [{ daysOfWeek: EVERY_DAY }],
      });
    expect(narrow.status).toBe(403);
    const wide = await request(app)
      .post(PLAYLISTS)
      .set(owner.headers)
      .send({
        id: wideId,
        name: "Company ads",
        items: [{ id: itemWide, fileId: fileA, durationSeconds: 10, title: "Brand A" }],
        schedules: [{ daysOfWeek: EVERY_DAY, priority: 1 }],
      });
    expect(wide.status, JSON.stringify(wide.body)).toBe(201);
    expect(wide.body.data).toMatchObject({ loopSeconds: 10, schedules: [{ branch: null }] });

    // A file that is not a display image is refused.
    const badFile = await request(app)
      .post(PLAYLISTS)
      .set(marketer.headers)
      .send({
        id: newId(),
        name: "Bad",
        items: [{ id: newId(), fileId: newId(), durationSeconds: 10 }],
      });
    expect(badFile.status).toBe(400);

    const localId = newId();
    const itemB1 = newId();
    const itemB2 = newId();
    const local = await request(app)
      .post(PLAYLISTS)
      .set(marketer.headers)
      .send({
        id: localId,
        name: "Branch offers",
        items: [
          { id: itemB1, fileId: fileB, durationSeconds: 8 },
          { id: itemB2, fileId: fileA, durationSeconds: 12 },
        ],
        schedules: [{ branchId: branch.id, daysOfWeek: EVERY_DAY, priority: 5 }],
      });
    expect(local.status, JSON.stringify(local.body)).toBe(201);
    expect(local.body.data.loopSeconds).toBe(20);
    // An image id from another playlist is refused.
    const stolen = await request(app)
      .post(PLAYLISTS)
      .set(owner.headers)
      .send({
        id: newId(),
        name: "Copy",
        items: [{ id: itemB1, fileId: fileB, durationSeconds: 8 }],
      });
    expect(stolen.status).toBe(409);
    // Another branch's marketer cannot see it.
    const outsider = await staff(other.id, ["promotion.view", "display.manage"]);
    const hidden = await request(app).get(`${PLAYLISTS}/${localId}`).set(outsider.headers);
    expect(hidden.status).toBe(404);
    const listed = await request(app).get(PLAYLISTS).set(outsider.headers);
    expect(listed.body.data.map((p: { id: string }) => p.id)).toEqual([wideId]);
    // The marketer cannot change the every-branch playlist.
    const cannot = await request(app)
      .patch(`${PLAYLISTS}/${wideId}`)
      .set(marketer.headers)
      .send({ name: "Mine" });
    expect(cannot.status).toBe(403);

    // The counter gets both playlists; the branch one wins on priority.
    const schedule = await request(app).get("/api/v1/pos/display-schedule").set(cashier.headers);
    expect(schedule.status, JSON.stringify(schedule.body)).toBe(200);
    expect(schedule.body.data.activePlaylistId).toBe(localId);
    expect(schedule.body.data.playlists).toHaveLength(2);
    const atOther = await request(app)
      .get("/api/v1/pos/display-schedule")
      .set((await staff(other.id, ["pos.access"])).headers);
    expect(atOther.body.data.activePlaylistId).toBe(wideId);

    // Proof of play: resending counts once; a wrong image is refused.
    const startedAt = new Date(Date.now() - 60_000).toISOString();
    const plays = [
      {
        id: newId(),
        playlistId: localId,
        itemId: itemB1,
        startedAt,
        playedMs: 8000,
        completed: true,
      },
      {
        id: newId(),
        playlistId: localId,
        itemId: itemB2,
        startedAt,
        playedMs: 4000,
        completed: false,
      },
    ];
    const sent = await request(app)
      .post("/api/v1/pos/display-plays")
      .set(cashier.headers)
      .send({ plays });
    expect(sent.status, JSON.stringify(sent.body)).toBe(200);
    expect(sent.body.data).toEqual({ recorded: 2, duplicates: 0 });
    const resent = await request(app)
      .post("/api/v1/pos/display-plays")
      .set(cashier.headers)
      .send({ plays });
    expect(resent.body.data).toEqual({ recorded: 0, duplicates: 2 });
    const wrong = await request(app)
      .post("/api/v1/pos/display-plays")
      .set(cashier.headers)
      .send({ plays: [{ ...plays[0], id: newId(), itemId: itemWide }] });
    expect(wrong.status).toBe(400);

    // Removing an image keeps its plays; the counter no longer gets it.
    const updated = await request(app)
      .patch(`${PLAYLISTS}/${localId}`)
      .set(marketer.headers)
      .send({ items: [{ id: itemB1, fileId: fileB, durationSeconds: 8 }] });
    expect(updated.status, JSON.stringify(updated.body)).toBe(200);
    expect(updated.body.data.items).toHaveLength(1);

    const byItem = await request(app)
      .get("/api/v1/display-plays")
      .query({ playlistId: localId })
      .set(marketer.headers);
    expect(byItem.status, JSON.stringify(byItem.body)).toBe(200);
    expect(byItem.body.data.totals).toEqual({ plays: 2, completedPlays: 1, playedSeconds: 12 });
    expect(byItem.body.data.rows).toHaveLength(2);
    const byBranch = await request(app)
      .get("/api/v1/display-plays")
      .query({ groupBy: "branch" })
      .set(outsider.headers);
    expect(byBranch.body.data.totals.plays).toBe(0);

    // The log is append-only.
    await expect(
      db.update(displayPlays).set({ playedMs: 1 }).where(eq(displayPlays.playlistId, localId)),
    ).rejects.toThrow();
    const audits = await db.select().from(auditLog).where(eq(auditLog.entityId, localId));
    expect(audits.map((row) => row.action).sort()).toEqual([
      "display_playlist.created",
      "display_playlist.updated",
    ]);
  });
});

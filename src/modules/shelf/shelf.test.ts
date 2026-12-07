import { and, eq } from "drizzle-orm";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { db } from "../../db/client";
import { locations, variantBranch } from "../../db/schema";
import { newId } from "../../lib/ids";
import { buildCategory, buildProduct } from "../../test/builders";
import { app, crmScene } from "../crm/test-support";
import { openStock } from "../inventory/doc-test-helpers";
import type { Headers } from "../purchasing/test-support";
import { refreshAll } from "./esl.service";

const send = (method: "post" | "put" | "patch", headers: Headers, path: string, body: object) =>
  request(app)[method](`/api/v1${path}`).set(headers).send(body);
const get = (headers: Headers, path: string) => request(app).get(`/api/v1${path}`).set(headers);

async function world() {
  const scene = await crmScene();
  const tag = newId().slice(-6);
  const category = await buildCategory(db, { name: `Shelf ${tag}` });
  const soap = await buildProduct(db, {
    name: `Soap ${tag}`,
    categoryId: category.id,
    variant: { pricePaisa: 1_500, barcode: `88${Date.now()}`.slice(0, 13) },
  });
  const rice = await buildProduct(db, {
    name: `Loose rice ${tag}`,
    categoryId: category.id,
    saleType: "weight",
    variant: { pricePaisa: 7_000 },
  });
  const salt = await buildProduct(db, {
    name: `Salt ${tag}`,
    categoryId: category.id,
    variant: { pricePaisa: 4_000 },
  });
  await openStock(app, scene.owner.headers, [
    { variantId: soap.variant.id, qtyMilli: 30_000, unitCostPaisa: 1_000 },
    { variantId: salt.variant.id, qtyMilli: 5_000, unitCostPaisa: 3_000 },
  ]);
  const [location] = await db
    .select({ id: locations.id })
    .from(locations)
    .where(and(eq(locations.branchId, scene.branch.id), eq(locations.isDefault, true)));
  return { ...scene, soap, rice, salt, locationId: location?.id ?? null };
}

describe("planograms (CAT-17)", () => {
  it("lays out a fixture, refuses bad slots and grades the shelf against stock", async () => {
    const w = await world();
    const id = newId();
    const fixture = {
      id,
      branchId: w.branch.id,
      code: "g-01",
      name: "Home care gondola",
      kind: "gondola",
      aisle: "3",
      bays: 2,
      shelvesPerBay: 4,
      locationId: w.locationId,
    };
    const made = await send("post", w.owner.headers, "/planogram/fixtures", fixture);
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    expect(made.body.data).toMatchObject({ code: "G-01", positionCount: 0, isActive: true });
    expect((await send("post", w.owner.headers, "/planogram/fixtures", fixture)).status).toBe(200);
    const twin = await send("post", w.owner.headers, "/planogram/fixtures", {
      ...fixture,
      id: newId(),
    });
    expect(twin.status).toBe(409);

    const slot = {
      bay: 1,
      shelf: 2,
      position: 1,
      variantId: w.soap.variant.id,
      facings: 2,
      depth: 3,
    };
    const outside = await send("put", w.owner.headers, `/planogram/fixtures/${id}/positions`, {
      positions: [{ ...slot, bay: 3 }],
    });
    expect(outside.status).toBe(422);
    expect(outside.body.error.details.rule).toBe("PLANOGRAM_SLOT_OUTSIDE");
    const weighed = await send("put", w.owner.headers, `/planogram/fixtures/${id}/positions`, {
      positions: [{ ...slot, variantId: w.rice.variant.id }],
    });
    expect(weighed.status).toBe(422);
    expect(weighed.body.error.details.rule).toBe("PLANOGRAM_CAPACITY_REQUIRED");

    const laid = await send("put", w.owner.headers, `/planogram/fixtures/${id}/positions`, {
      positions: [
        slot,
        { ...slot, position: 2, variantId: w.rice.variant.id, capacityMilli: 25_000 },
      ],
      reason: "Spring reset",
    });
    expect(laid.status, JSON.stringify(laid.body)).toBe(200);
    expect(laid.body.data.positions[0]).toMatchObject({
      effectiveCapacityMilli: 6_000,
      effectiveMinDisplayMilli: 2_000,
    });

    const shrink = await send("patch", w.owner.headers, `/planogram/fixtures/${id}`, {
      shelvesPerBay: 1,
    });
    expect(shrink.status).toBe(409);
    const renamed = await send("patch", w.owner.headers, `/planogram/fixtures/${id}`, {
      name: "Home care",
      bays: 1,
    });
    expect(renamed.status, JSON.stringify(renamed.body)).toBe(200);
    expect(renamed.body.data).toMatchObject({ name: "Home care", bays: 1, positionCount: 2 });

    const report = await get(w.owner.headers, `/planogram/compliance?branchId=${w.branch.id}`);
    expect(report.status, JSON.stringify(report.body)).toBe(200);
    const bySku = new Map(
      report.body.data.slots.map((s: { variant: { id: string }; status: string }) => [
        s.variant.id,
        s.status,
      ]),
    );
    expect(bySku.get(w.soap.variant.id)).toBe("backstock");
    expect(bySku.get(w.rice.variant.id)).toBe("out_of_stock");

    const unplaced = await get(w.owner.headers, `/planogram/unplaced?branchId=${w.branch.id}`);
    const ids = unplaced.body.data.map((row: { variant: { id: string } }) => row.variant.id);
    expect(ids).toContain(w.salt.variant.id);
    expect(ids).not.toContain(w.soap.variant.id);

    const where = await get(w.cashier.headers, `/planogram/variants/${w.soap.variant.id}`);
    expect(where.status, JSON.stringify(where.body)).toBe(200);
    expect(where.body.data).toEqual([
      expect.objectContaining({ fixture: expect.objectContaining({ code: "G-01" }), shelf: 2 }),
    ]);
    expect(
      (
        await send("put", w.cashier.headers, `/planogram/fixtures/${id}/positions`, {
          positions: [],
        })
      ).status,
    ).toBe(403);
  });
});

describe("shelf label feed (INT-06)", () => {
  it("feeds the till price, takes acknowledgements and follows price and listing changes", async () => {
    const w = await world();
    const fixtureId = newId();
    await send("post", w.owner.headers, "/planogram/fixtures", {
      id: fixtureId,
      branchId: w.branch.id,
      code: "C-02",
      name: "Counter",
      kind: "counter",
      bays: 1,
      shelvesPerBay: 2,
    }).expect(201);
    await send("put", w.owner.headers, `/planogram/fixtures/${fixtureId}/positions`, {
      positions: [
        { bay: 1, shelf: 1, position: 4, variantId: w.soap.variant.id, facings: 1, depth: 5 },
      ],
    }).expect(200);

    const off = await send("post", w.owner.headers, "/esl/refresh", { branchId: w.branch.id });
    expect(off.status).toBe(422);
    expect(off.body.error.details.rule).toBe("ESL_DISABLED");
    await send("put", w.owner.headers, "/settings/display.eslEnabled", {
      value: true,
      branchId: w.branch.id,
    }).expect(200);

    const first = await send("post", w.owner.headers, "/esl/refresh", { branchId: w.branch.id });
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(first.body.data.added).toBeGreaterThanOrEqual(3);
    const again = await refreshAll();
    expect(again.branches).toBeGreaterThanOrEqual(1);
    const quiet = await send("post", w.owner.headers, "/esl/refresh", { branchId: w.branch.id });
    expect(quiet.body.data).toMatchObject({ added: 0, changed: 0, removed: 0 });

    const feed = await get(w.owner.headers, `/esl/feed?branchId=${w.branch.id}&after=0&limit=1000`);
    expect(feed.status).toBe(200);
    const soapAdded = feed.body.data.changes.find(
      (c: { variantId: string }) => c.variantId === w.soap.variant.id,
    );
    expect(soapAdded).toMatchObject({
      kind: "added",
      label: {
        pricePaisa: 1_500,
        regularPricePaisa: 1_500,
        promotion: null,
        location: { fixtureCode: "C-02", bay: 1, shelf: 1, position: 4 },
        saleBlocked: false,
      },
    });
    const page = await get(w.owner.headers, `/esl/feed?branchId=${w.branch.id}&after=0&limit=1`);
    expect(page.body.data).toMatchObject({ nextAfter: 1, hasMore: true });
    const lastSeq: number = feed.body.data.nextAfter;

    // A branch price: the next refresh changes that one label.
    await db.insert(variantBranch).values({
      id: newId(),
      variantId: w.soap.variant.id,
      branchId: w.branch.id,
      pricePaisa: 1_400,
    });
    const priced = await send("post", w.owner.headers, "/esl/refresh", { branchId: w.branch.id });
    expect(priced.body.data).toMatchObject({ added: 0, changed: 1, removed: 0 });
    const newer = await get(w.owner.headers, `/esl/feed?branchId=${w.branch.id}&after=${lastSeq}`);
    expect(newer.body.data.changes).toEqual([
      expect.objectContaining({
        kind: "changed",
        label: expect.objectContaining({ pricePaisa: 1_400 }),
      }),
    ]);
    const changedSeq: number = newer.body.data.changes[0].seq;

    const ack = await send("post", w.owner.headers, "/esl/ack", {
      branchId: w.branch.id,
      shown: [changedSeq, soapAdded.seq],
      failed: [
        {
          seq: feed.body.data.changes.find(
            (c: { variantId: string }) => c.variantId === w.salt.variant.id,
          ).seq,
          error: "Label offline",
        },
      ],
    });
    expect(ack.status, JSON.stringify(ack.body)).toBe(200);
    expect(ack.body.data).toEqual({ shown: 1, failed: 1, ignored: [soapAdded.seq] });

    const failed = await get(w.owner.headers, `/esl/labels?branchId=${w.branch.id}&status=failed`);
    expect(failed.body.data).toEqual([
      expect.objectContaining({ variantId: w.salt.variant.id, failure: "Label offline" }),
    ]);
    const summary = await get(w.owner.headers, `/esl/summary?branchId=${w.branch.id}`);
    expect(summary.body.data).toMatchObject({ enabled: true, counts: { failed: 1 } });
    expect(summary.body.data.counts.shown).toBe(1);

    const csv = await get(w.owner.headers, `/esl/export?branchId=${w.branch.id}&format=csv`);
    expect(csv.status).toBe(200);
    expect(csv.headers["content-type"]).toContain("text/csv");
    expect(csv.text).toContain(w.soap.variant.sku);

    // Taken off the branch's list: the label is removed.
    await db
      .update(variantBranch)
      .set({ isListed: false })
      .where(
        and(
          eq(variantBranch.variantId, w.soap.variant.id),
          eq(variantBranch.branchId, w.branch.id),
        ),
      );
    const gone = await send("post", w.owner.headers, "/esl/refresh", { branchId: w.branch.id });
    expect(gone.body.data).toMatchObject({ removed: 1 });

    expect((await get(w.cashier.headers, `/esl/feed?branchId=${w.branch.id}`)).status).toBe(403);
  });
});

import { addBusinessDays, businessDateOf, weekdayOf } from "@supershop/shared";
import { and, eq } from "drizzle-orm";
import request from "supertest";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { db } from "../../db/client";
import { supplierProducts } from "../../db/schema";
import { newId } from "../../lib/ids";
import { resetRateLimits } from "../../middleware/rate-limit";
import { buildSupplier, systemRole } from "../../test/builders";
import { insertTestVariant } from "../inventory/test-helpers";
import { app, scene, staff, type Headers } from "../purchasing/test-support";
import { supplierUser } from "./test-helpers";

beforeAll(async () => {
  await systemRole(db, "supplier");
});
beforeEach(() => resetRateLimits());

const portalGet = (headers: Headers, path: string) =>
  request(app).get(`/api/v1/supplier-portal${path}`).set(headers);
const portalPost = (headers: Headers, path: string, body: object = {}) =>
  request(app).post(`/api/v1/supplier-portal${path}`).set(headers).send(body);
const get = (headers: Headers, path: string) => request(app).get(`/api/v1${path}`).set(headers);
const post = (headers: Headers, path: string, body: object = {}) =>
  request(app).post(`/api/v1${path}`).set(headers).send(body);

/** The next open day (not Friday) after today. */
function nextOpenDay(): string {
  let day = addBusinessDays(businessDateOf(new Date()), 1);
  while (weekdayOf(day) === 5) day = addBusinessDays(day, 1);
  return day;
}

describe("new products and cost proposals (SUP-13, SUP-17)", () => {
  it("proposes a product, links it on approval, then proposes new costs for it", async () => {
    const { owner, approver, supplier } = await scene();
    const portal = await supplierUser(owner.headers, supplier.id);
    const badPhoto = await portalPost(portal, "/product-proposals", {
      id: newId(),
      name: "Mango pickle",
      packDescription: "400 g jar",
      proposedCostPaisa: 12_000,
      imageFileIds: [newId()],
    });
    expect(badPhoto.body.error.details[0].path).toBe("imageFileIds.0");
    const proposalId = newId();
    const proposed = await portalPost(portal, "/product-proposals", {
      id: proposalId,
      name: "Mango pickle",
      brand: "Ruchi",
      barcode: "4006381333931",
      supplierSku: "RP-400",
      packDescription: "400 g jar",
      shelfLifeDays: 365,
      proposedCostPaisa: 12_000,
      proposedMrpPaisa: 16_000,
      categoryHint: "Pickles and sauces",
    });
    expect(proposed.status, JSON.stringify(proposed.body)).toBe(201);
    expect(proposed.body.data).toMatchObject({ status: "submitted", decidedBy: null });
    expect(proposed.body.data.number).toMatch(/^PP-\d{6}$/);
    const again = await portalPost(portal, "/product-proposals", {
      id: newId(),
      name: "Mango pickle again",
      barcode: "4006381333931",
      packDescription: "400 g jar",
      proposedCostPaisa: 12_000,
    });
    expect(again.body.error.details[0].path).toBe("barcode");

    // Purchasing creates the catalog item and approves against it.
    const waiting = await get(
      owner.headers,
      `/product-proposals?status=submitted&supplierId=${supplier.id}`,
    );
    expect(waiting.body.data.map((row: { id: string }) => row.id)).toEqual([proposalId]);
    expect(
      (
        await post(owner.headers, `/product-proposals/${proposalId}/decide`, {
          decision: "approve",
        })
      ).status,
    ).toBe(400);
    const pickle = await insertTestVariant(db, { name: "Mango pickle 400 g", pricePaisa: 16_000 });
    const approved = await post(owner.headers, `/product-proposals/${proposalId}/decide`, {
      decision: "approve",
      variantId: pickle.variantId,
    });
    expect(approved.status, JSON.stringify(approved.body)).toBe(200);
    expect(approved.body.data).toMatchObject({
      status: "approved",
      variant: { id: pickle.variantId },
    });
    const links = await db
      .select()
      .from(supplierProducts)
      .where(
        and(
          eq(supplierProducts.supplierId, supplier.id),
          eq(supplierProducts.variantId, pickle.variantId),
        ),
      );
    expect(links).toEqual([expect.objectContaining({ supplierSku: "RP-400" })]);
    expect((await portalPost(portal, `/product-proposals/${proposalId}/withdraw`)).status).toBe(
      422,
    );

    // SUP-17: costs only for products the supplier supplies; sent straight for approval.
    const stranger = await insertTestVariant(db, { name: "Not theirs" });
    const notOwn = await portalPost(portal, "/price-lists", {
      id: newId(),
      effectiveFrom: nextOpenDay(),
      lines: [{ variantId: stranger.variantId, costPaisa: 1_000 }],
    });
    expect(notOwn.body.error.details[0].path).toBe("lines.0.variantId");
    const listId = newId();
    const costs = await portalPost(portal, "/price-lists", {
      id: listId,
      effectiveFrom: nextOpenDay(),
      note: "Mango prices up after the season",
      lines: [{ variantId: pickle.variantId, costPaisa: 12_600 }],
    });
    expect(costs.status, JSON.stringify(costs.body)).toBe(201);
    expect(costs.body.data).toMatchObject({ status: "submitted", proposedBySupplier: true });
    const staffView = await get(owner.headers, `/supplier-price-lists/${listId}`);
    expect(staffView.body.data).toMatchObject({ proposedBySupplier: true, status: "submitted" });
    await post(approver.headers, `/supplier-price-lists/${listId}/approve`, {}).expect(200);
    expect((await portalGet(portal, `/price-lists/${listId}`)).body.data.status).toBe("approved");
    // The catalog: the item is supplied; the new cost starts later, so none is in force yet.
    const catalog = await portalGet(portal, "/catalog");
    expect(catalog.status, JSON.stringify(catalog.body)).toBe(200);
    expect(catalog.body.data).toEqual([
      expect.objectContaining({
        variantId: pickle.variantId,
        supplierSku: "RP-400",
        currentCostPaisa: null,
      }),
    ]);

    // Another supplier sees none of it.
    const outsider = await supplierUser(owner.headers, (await buildSupplier(db)).id);
    expect((await portalGet(outsider, `/product-proposals/${proposalId}`)).status).toBe(404);
    expect((await portalGet(outsider, `/price-lists/${listId}`)).status).toBe(404);
    expect((await portalGet(outsider, "/price-lists")).body.data).toEqual([]);
  });

  it("rejects with a reason and lets the supplier withdraw a waiting proposal", async () => {
    const { owner, supplier } = await scene();
    const portal = await supplierUser(owner.headers, supplier.id);
    const ids = [newId(), newId()];
    for (const id of ids) {
      await portalPost(portal, "/product-proposals", {
        id,
        name: `Tea ${id.slice(-4)}`,
        packDescription: "200 g box",
        proposedCostPaisa: 9_000,
      }).expect(201);
    }
    const first = ids[0] ?? "";
    const second = ids[1] ?? "";
    expect(
      (await post(owner.headers, `/product-proposals/${first}/decide`, { decision: "reject" }))
        .status,
    ).toBe(400);
    const rejected = await post(owner.headers, `/product-proposals/${first}/decide`, {
      decision: "reject",
      note: "We list this brand already",
    });
    expect(rejected.body.data.status).toBe("rejected");
    const withdrawn = await portalPost(portal, `/product-proposals/${second}/withdraw`);
    expect(withdrawn.body.data.status).toBe("withdrawn");
    const viewer = await staff((await scene()).branch.id, ["supplier.view"]);
    expect(
      (
        await post(viewer.headers, `/product-proposals/${second}/decide`, {
          decision: "reject",
          note: "x",
        })
      ).status,
    ).toBe(403);
  });
});

describe("delivery appointments (SUP-16)", () => {
  it("books dock slots within capacity and records the delivery", async () => {
    const { owner, branch, supplier } = await scene();
    const day = nextOpenDay();
    const portal = await supplierUser(owner.headers, supplier.id);
    const book = (body: object) =>
      portalPost(portal, "/dock-appointments", {
        id: newId(),
        branchId: branch.id,
        date: day,
        ...body,
      });

    expect((await book({ startTime: "10:00" })).body.error.details.rule).toBe(
      "DOCK_SLOT_UNAVAILABLE",
    );
    await request(app)
      .put("/api/v1/settings/purchasing.dock")
      .set(owner.headers)
      .send({
        branchId: branch.id,
        value: {
          enabled: true,
          docks: 2,
          slotMinutes: 60,
          opensAt: "09:00",
          closesAt: "13:00",
          closedWeekdays: [5],
          bookAheadDays: 7,
        },
      })
      .expect(200);
    const bookable = await portalGet(portal, "/dock-branches");
    expect(bookable.body.data).toContainEqual(
      expect.objectContaining({
        id: branch.id,
        opensAt: "09:00",
        closesAt: "13:00",
        bookAheadDays: 7,
      }),
    );
    const slots = await portalGet(portal, `/dock-slots?branchId=${branch.id}&date=${day}`);
    expect(slots.body.data.map((slot: { startTime: string }) => slot.startTime)).toEqual([
      "09:00",
      "10:00",
      "11:00",
      "12:00",
    ]);

    const first = await book({ startTime: "10:00", slots: 2, vehicleNo: "DHAKA METRO-T 11-2233" });
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    expect(first.body.data).toMatchObject({
      status: "booked",
      startTime: "10:00",
      endTime: "12:00",
      supplier: { id: supplier.id },
    });
    expect(first.body.data.number).toMatch(/^DA-\d{6}$/);
    // A second supplier fills 10:00; a third booking there is refused.
    const other = await buildSupplier(db);
    const staffBooked = await post(owner.headers, "/dock-appointments", {
      id: newId(),
      supplierId: other.id,
      branchId: branch.id,
      date: day,
      startTime: "10:00",
    });
    expect(staffBooked.status, JSON.stringify(staffBooked.body)).toBe(201);
    const full = await book({ startTime: "09:00", slots: 2 });
    expect(full.body.error.details).toMatchObject({
      rule: "DOCK_SLOT_UNAVAILABLE",
      full: ["10:00"],
    });
    expect((await book({ startTime: "09:30" })).body.error.details.rule).toBe(
      "DOCK_SLOT_UNAVAILABLE",
    );
    expect((await book({ startTime: "12:00", slots: 2 })).body.error.details.rule).toBe(
      "DOCK_SLOT_UNAVAILABLE",
    );
    expect(
      (await book({ startTime: "10:00", date: addBusinessDays(day, 9) })).body.error.details.rule,
    ).toBe("DOCK_SLOT_UNAVAILABLE");
    const free = (
      await get(owner.headers, `/dock-appointments/slots?branchId=${branch.id}&date=${day}`)
    ).body.data;
    expect(free.find((slot: { startTime: string }) => slot.startTime === "10:00").free).toBe(0);
    expect(free.find((slot: { startTime: string }) => slot.startTime === "11:00").free).toBe(1);

    // Staff record the delivery; the supplier cancels another booking.
    const id = first.body.data.id as string;
    expect(
      (await post(owner.headers, `/dock-appointments/${id}/status`, { status: "completed" })).body
        .error.details.rule,
    ).toBe("DOCK_APPOINTMENT_STATE");
    await post(owner.headers, `/dock-appointments/${id}/status`, { status: "arrived" }).expect(200);
    const done = await post(owner.headers, `/dock-appointments/${id}/status`, {
      status: "completed",
    });
    expect(done.body.data.status).toBe("completed");
    const later = await book({ startTime: "12:00" });
    expect(later.status).toBe(201);
    const cancelled = await portalPost(portal, `/dock-appointments/${later.body.data.id}/cancel`, {
      reason: "Truck broke down",
    });
    expect(cancelled.body.data).toMatchObject({
      status: "cancelled",
      cancelReason: "Truck broke down",
    });
    const mine = await portalGet(portal, `/dock-appointments?date=${day}`);
    expect(mine.body.data.map((row: { id: string }) => row.id)).toEqual([id, later.body.data.id]);
    // Not another supplier's.
    expect(
      (
        await portalPost(portal, `/dock-appointments/${staffBooked.body.data.id}/cancel`, {
          reason: "x",
        })
      ).status,
    ).toBe(404);
  });
});

import { businessDateOf, paisa, percentOf } from "@supershop/shared";
import { sql } from "drizzle-orm";
import sharp from "sharp";
import request from "supertest";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { db } from "../../db/client";
import { displayPlays } from "../../db/schema";
import { newId } from "../../lib/ids";
import { resetRateLimits } from "../../middleware/rate-limit";
import { buildSupplier, systemRole } from "../../test/builders";
import { app, pdfText, staff, supplierBalance } from "../purchasing/test-support";
import { onlineShop } from "../store/test-support";
import { supplierUser } from "../supplier-portal/test-helpers";
import { outputByRate } from "../vat/vat.repository";

beforeAll(async () => {
  await systemRole(db, "supplier");
});

beforeEach(() => {
  resetRateLimits();
});

type Headers = Record<string, string>;

async function journal(sourceId: string): Promise<Record<string, number>> {
  const rows = await db.execute<{ key: string; net: string }>(sql`
    select a.system_key as key, sum(l.debit_paisa - l.credit_paisa)::text as net
    from journal_lines l
    join journal_entries e on e.id = l.journal_entry_id
    join accounts a on a.id = l.account_id
    where e.source_type = 'ad_bill' and e.source_id = ${sourceId}
    group by a.system_key`);
  return Object.fromEntries(rows.rows.map((row) => [row.key, Number(row.net)]));
}

async function book(headers: Headers, body: Record<string, unknown>): Promise<string> {
  const made = await request(app).post("/api/v1/ad-bookings").set(headers).send(body);
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  const id = made.body.data.id as string;
  const confirmed = await request(app)
    .post(`/api/v1/ad-bookings/${id}/confirm`)
    .set(headers)
    .send({});
  expect(confirmed.status, JSON.stringify(confirmed.body)).toBe(200);
  return id;
}

describe("ad proof of play and billing (ADS-02, D-225)", () => {
  it("bills sponsored views at the rate, with VAT, against the supplier's account", async () => {
    const shop = await onlineShop();
    const supplier = await buildSupplier(db);
    const today = businessDateOf(new Date());
    const id = await book(shop.owner.headers, {
      id: newId(),
      supplierId: supplier.id,
      branchId: shop.branch.id,
      name: "Oil on the home page",
      placement: "sponsored_product",
      startsOn: today,
      endsOn: "2099-12-31",
      branchIds: [shop.branch.id],
      pricing: "per_thousand",
      amountPaisa: 100_000,
      ratePerThousandPaisa: 50_000,
      guaranteedUnits: 10,
      productIds: [shop.oil.product.id],
      slots: ["home"],
    });
    // Each visitor's view counts once within the window (D-227); the repeat is shown as excluded.
    const serve = (visitor: string) =>
      request(app)
        .get(`/api/v1/store/sponsored?branchId=${shop.branch.id}&slot=home`)
        .set("X-Forwarded-For", visitor);
    const first = await serve("203.0.113.1");
    await serve("203.0.113.2");
    await serve("203.0.113.3");
    await serve("203.0.113.1");
    await request(app)
      .post("/api/v1/store/ad-clicks")
      .send({
        clicks: [
          { impressionId: first.body.data[0].impressionId, occurredAt: new Date().toISOString() },
        ],
      })
      .expect(200);

    const viewer = await staff(shop.branch.id, ["ad_booking.view"]);
    const shown = await request(app)
      .get(`/api/v1/ad-bookings/${id}/performance`)
      .set(viewer.headers);
    expect(shown.status, JSON.stringify(shown.body)).toBe(200);
    expect(shown.body.data).toMatchObject({
      unit: "view",
      from: today,
      to: today,
      delivered: 3,
      deliveredToDate: 3,
      excluded: 1,
      guaranteeBp: 3000,
      plays: null,
      clicks: 1,
      clickThroughBp: 3333,
      byDay: [{ date: today, units: 3, excluded: 1, clicks: 1 }],
      byBranch: [{ branch: { id: shop.branch.id }, units: 3, excluded: 1, clicks: 1 }],
      // 3 views at 500 taka per 1,000.
      charge: { toDatePaisa: 150, billedPaisa: 0, unbilledPaisa: 150 },
    });

    // Billing needs its own permission.
    expect(
      (
        await request(app)
          .post(`/api/v1/ad-bookings/${id}/bills`)
          .set(viewer.headers)
          .send({ id: newId() })
      ).status,
    ).toBe(403);
    const accountant = await staff(shop.branch.id, ["ad_booking.view", "ad_booking.bill"]);
    const before = await supplierBalance(supplier.id);
    const billId = newId();
    const billed = await request(app)
      .post(`/api/v1/ad-bookings/${id}/bills`)
      .set(accountant.headers)
      .send({ id: billId });
    expect(billed.status, JSON.stringify(billed.body)).toBe(201);
    const bill = billed.body.data;
    expect(bill).toMatchObject({
      booking: { id },
      supplier: { id: supplier.id },
      status: "posted",
      throughDate: today,
      unit: "view",
      unitsFrom: 0,
      unitsTo: 3,
      netPaisa: 150,
    });
    expect(String(bill.number).startsWith("ADI")).toBe(true);
    expect(bill.vatPaisa).toBe(percentOf(paisa(150), bill.vatRateBp));
    expect(bill.totalPaisa).toBe(150 + bill.vatPaisa);
    expect(await supplierBalance(supplier.id)).toBe(before - bill.totalPaisa);
    expect(await journal(billId)).toMatchObject({
      accounts_payable: bill.totalPaisa,
      supplier_income: -150,
      ...(bill.vatPaisa > 0 ? { output_vat: -bill.vatPaisa } : {}),
    });
    const replay = await request(app)
      .post(`/api/v1/ad-bookings/${id}/bills`)
      .set(accountant.headers)
      .send({ id: billId });
    expect(replay.status).toBe(200);

    // Nothing more delivered: nothing to bill.
    const empty = await request(app)
      .post(`/api/v1/ad-bookings/${id}/bills`)
      .set(accountant.headers)
      .send({ id: newId() });
    expect(empty.status).toBe(422);
    expect(empty.body.error.details.rule).toBe("NOTHING_TO_BILL");

    // A fourth view is billed from where the last bill stopped.
    await serve("203.0.113.4");
    const secondId = newId();
    const second = await request(app)
      .post(`/api/v1/ad-bookings/${id}/bills`)
      .set(accountant.headers)
      .send({ id: secondId, note: "Second run" });
    expect(second.status, JSON.stringify(second.body)).toBe(201);
    expect(second.body.data).toMatchObject({ unitsFrom: 3, unitsTo: 4, netPaisa: 50 });

    // Both bills are output VAT in the sales register.
    const register = await outputByRate(db, {
      branchIds: [shop.branch.id],
      from: today,
      to: today,
    });
    const taxable = (kind: string) =>
      register
        .filter((row) => row.kind === kind)
        .reduce((total, row) => total + Number(row.taxable), 0);
    expect(taxable("sale")).toBe(200);

    const pdf = await request(app)
      .get(`/api/v1/ad-bills/${billId}/pdf`)
      .set(viewer.headers)
      .buffer(true);
    expect(pdf.status).toBe(200);
    expect(pdf.headers["content-type"]).toBe("application/pdf");
    expect(pdfText(pdf.body as Buffer)).toContain(bill.number);

    // Only the latest bill may be cancelled; cancelling reverses it.
    expect(
      (
        await request(app)
          .post(`/api/v1/ad-bills/${billId}/cancel`)
          .set(accountant.headers)
          .send({ reason: "Wrong period" })
      ).status,
    ).toBe(409);
    const cancelled = await request(app)
      .post(`/api/v1/ad-bills/${secondId}/cancel`)
      .set(accountant.headers)
      .send({ reason: "Billed too early" });
    expect(cancelled.status, JSON.stringify(cancelled.body)).toBe(200);
    expect(cancelled.body.data).toMatchObject({
      status: "cancelled",
      cancelReason: "Billed too early",
    });
    expect(await supplierBalance(supplier.id)).toBe(before - bill.totalPaisa);
    const after = await outputByRate(db, { branchIds: [shop.branch.id], from: today, to: today });
    expect(
      after
        .filter((row) => row.kind === "return")
        .reduce((total, row) => total + Number(row.taxable), 0),
    ).toBe(-50);
    const listed = await request(app)
      .get(`/api/v1/ad-bills?bookingId=${id}&status=posted`)
      .set(viewer.headers);
    expect(listed.body.data.map((row: { id: string }) => row.id)).toEqual([billId]);

    // The supplier sees its booking, the proof of play and its bills; never a draft.
    const portal = await supplierUser(shop.owner.headers, supplier.id);
    const draft = await request(app)
      .post("/api/v1/ad-bookings")
      .set(shop.owner.headers)
      .send({
        id: newId(),
        supplierId: supplier.id,
        branchId: shop.branch.id,
        name: "Not agreed yet",
        placement: "sponsored_product",
        startsOn: today,
        endsOn: "2099-12-31",
        pricing: "flat",
        amountPaisa: 1_000,
        productIds: [shop.oil.product.id],
        slots: ["home"],
      });
    expect(draft.status).toBe(201);
    const own = await request(app).get("/api/v1/supplier-portal/ad-bookings").set(portal);
    expect(own.status, JSON.stringify(own.body)).toBe(200);
    expect(own.body.data.map((row: { id: string }) => row.id)).toEqual([id]);
    expect(own.body.data[0]).toMatchObject({
      status: "confirmed",
      live: true,
      products: [{ id: shop.oil.product.id }],
    });
    expect(
      (
        await request(app)
          .get(`/api/v1/supplier-portal/ad-bookings/${draft.body.data.id}`)
          .set(portal)
      ).status,
    ).toBe(404);
    const proof = await request(app)
      .get(`/api/v1/supplier-portal/ad-bookings/${id}/performance`)
      .set(portal);
    expect(proof.status, JSON.stringify(proof.body)).toBe(200);
    expect(proof.body.data).toMatchObject({
      deliveredToDate: 4,
      clicks: 1,
      charge: { billedPaisa: 150 },
    });
    const portalBills = await request(app).get("/api/v1/supplier-portal/ad-bills").set(portal);
    expect(portalBills.body.data).toHaveLength(2);
    expect(portalBills.body.data[0].createdBy).toBeNull();
    const portalPdf = await request(app)
      .get(`/api/v1/supplier-portal/ad-bills/${billId}/pdf`)
      .set(portal)
      .buffer(true);
    expect(portalPdf.status).toBe(200);

    // Another supplier sees none of it.
    const other = await buildSupplier(db);
    const stranger = await supplierUser(shop.owner.headers, other.id);
    expect(
      (await request(app).get("/api/v1/supplier-portal/ad-bookings").set(stranger)).body.data,
    ).toEqual([]);
    expect(
      (
        await request(app)
          .get(`/api/v1/supplier-portal/ad-bookings/${id}/performance`)
          .set(stranger)
      ).status,
    ).toBe(404);
    expect(
      (await request(app).get(`/api/v1/supplier-portal/ad-bills/${billId}/pdf`).set(stranger))
        .status,
    ).toBe(404);
  });

  it("counts completed plays of a screen booking and bills its fixed fee once", async () => {
    const shop = await onlineShop();
    const supplier = await buildSupplier(db);
    const today = businessDateOf(new Date());
    const picture = await sharp({
      create: { width: 40, height: 30, channels: 3, background: "#224488" },
    })
      .png()
      .toBuffer();
    const file = await request(app)
      .post("/api/v1/files")
      .set(shop.owner.headers)
      .field("purpose", "display_image")
      .attach("file", picture, { filename: "screen.png", contentType: "image/png" });
    expect(file.status, JSON.stringify(file.body)).toBe(201);
    const creativeId = newId();
    const id = await book(shop.owner.headers, {
      id: newId(),
      supplierId: supplier.id,
      branchId: shop.branch.id,
      name: "Biscuits on the aisle screen",
      placement: "in_store_screen",
      startsOn: today,
      endsOn: "2099-12-31",
      branchIds: [shop.branch.id],
      pricing: "flat",
      amountPaisa: 2_000_000,
      guaranteedUnits: 4,
      creatives: [{ id: creativeId, fileId: file.body.data.id, durationSeconds: 10 }],
    });
    const booking = await request(app).get(`/api/v1/ad-bookings/${id}`).set(shop.owner.headers);
    const play = (completed: boolean) => ({
      id: newId(),
      branchId: shop.branch.id,
      playlistId: booking.body.data.playlistId as string,
      itemId: creativeId,
      fileId: file.body.data.id as string,
      startedAt: new Date(),
      businessDate: today,
      playedMs: completed ? 10_000 : 4_000,
      completed,
      recordedBy: shop.owner.id,
    });
    await db.insert(displayPlays).values([play(true), play(true), play(false)]);

    const shown = await request(app)
      .get(`/api/v1/ad-bookings/${id}/performance`)
      .set(shop.owner.headers);
    expect(shown.status, JSON.stringify(shown.body)).toBe(200);
    expect(shown.body.data).toMatchObject({
      unit: "play",
      delivered: 2,
      guaranteeBp: 5000,
      plays: { started: 3, completed: 2, playedMs: 24_000 },
      clicks: 0,
      clickThroughBp: null,
      charge: { toDatePaisa: 2_000_000, unbilledPaisa: 2_000_000 },
    });
    const billed = await request(app)
      .post(`/api/v1/ad-bookings/${id}/bills`)
      .set(shop.owner.headers)
      .send({ id: newId() });
    expect(billed.status, JSON.stringify(billed.body)).toBe(201);
    expect(billed.body.data).toMatchObject({ unit: "play", unitsTo: 2, netPaisa: 2_000_000 });
    const again = await request(app)
      .post(`/api/v1/ad-bookings/${id}/bills`)
      .set(shop.owner.headers)
      .send({ id: newId() });
    expect(again.status).toBe(422);
    const future = await request(app)
      .post(`/api/v1/ad-bookings/${id}/bills`)
      .set(shop.owner.headers)
      .send({ id: newId(), throughDate: "2099-01-01" });
    expect(future.status).toBe(400);
  });
});

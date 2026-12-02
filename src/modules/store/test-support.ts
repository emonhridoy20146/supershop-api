/** Storefront test helpers: an online branch with a zone, a slot and stock; a signed-in shopper. */
import { addBusinessDays, businessDateOf } from "@supershop/shared";
import request from "supertest";
import { expect } from "vitest";
import { createApp } from "../../app";
import { db } from "../../db/client";
import { deliverySlots, deliveryZones } from "../../db/schema";
import { newId } from "../../lib/ids";
import { buildBranch, buildProduct, uniquePhone } from "../../test/builders";
import { actor, openStock } from "../inventory/doc-test-helpers";
import { devOutbox } from "../sms/provider";

const app = createApp();
export type Headers = Record<string, string>;

/** A customer signed in by SMS code; returns the cookie header. */
export async function shopper(): Promise<Headers> {
  const phone = uniquePhone();
  await request(app).post("/api/v1/auth/otp/request").send({ phone }).expect(202);
  const code = [...devOutbox()]
    .reverse()
    .find((sent) => sent.to === phone)
    ?.text.match(/\b(\d{6})\b/)?.[1];
  const res = await request(app)
    .post("/api/v1/auth/otp/verify")
    .send({ phone, code, name: "Shopper" });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  const cookie = String(res.headers["set-cookie"]).split(";")[0] ?? "";
  // A browser sends its Origin with every state-changing request (CSRF check, docs/06 §5).
  return { Cookie: cookie, Origin: "http://localhost:3000" };
}

export async function onlineShop() {
  const branch = await buildBranch(db);
  const owner = await actor({ roles: ["owner"] }, branch.id);
  for (const [key, value] of [
    ["online.enabled", true],
    ["online.stockBufferMilli", 1_000],
    ["online.lowStockMilli", 5_000],
  ] as const) {
    const res = await request(app)
      .put(`/api/v1/settings/${key}`)
      .set(owner.headers)
      .send({ value, branchId: branch.id });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
  }
  const zoneId = newId();
  await db.insert(deliveryZones).values({
    id: zoneId,
    branchId: branch.id,
    name: "Sadar",
    areas: ["Sadar", "College Road"],
    postcodes: ["5700"],
    feePaisa: 5_000,
    minOrderPaisa: 10_000,
  });
  const tomorrow = addBusinessDays(businessDateOf(new Date()), 1);
  const slotId = newId();
  await db.insert(deliverySlots).values({
    id: slotId,
    branchId: branch.id,
    weekday: new Date(`${tomorrow}T00:00:00Z`).getUTCDay(),
    startTime: "18:00",
    endTime: "20:00",
    capacity: 1,
  });
  const slug = `oil-${newId().slice(-8)}`;
  const oil = await buildProduct(db, {
    name: "Soybean Oil 1L",
    slug,
    isOnline: true,
    vatRateBp: 1500,
    variant: { pricePaisa: 23_000 },
  });
  const hidden = await buildProduct(db, { isOnline: false, variant: { pricePaisa: 10_000 } });
  await openStock(app, owner.headers, [
    { variantId: oil.variant.id, qtyMilli: 6_000, unitCostPaisa: 18_000 },
    { variantId: hidden.variant.id, qtyMilli: 6_000, unitCostPaisa: 8_000 },
  ]);
  return { branch, owner, zoneId, slotId, tomorrow, oil, hidden, slug };
}

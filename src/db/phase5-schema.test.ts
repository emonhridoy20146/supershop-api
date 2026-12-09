import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { newId } from "../lib/ids";
import { buildBranch, buildProduct, uniquePhone } from "../test/builders";
import { expectPgError, withRollback } from "../test/db";
import type { Tx } from "./client";
import { PG_ERROR } from "./errors";
import {
  cartItems,
  carts,
  customers,
  deliverySlots,
  deliveryZones,
  orderEvents,
  orderItems,
  orders,
  smsMessages,
} from "./schema";
import { sealCustomer } from "../modules/customers/sealed";

async function scene(tx: Tx) {
  const branch = await buildBranch(tx);
  const customerId = newId();
  await tx.insert(customers).values(
    sealCustomer({
      id: customerId,
      code: `C${customerId.slice(-7).toUpperCase()}`,
      name: "Online Shopper",
      phone: uniquePhone(),
    }),
  );
  const zoneId = newId();
  await tx
    .insert(deliveryZones)
    .values({ id: zoneId, branchId: branch.id, name: "Sadar", areas: ["Sadar"], feePaisa: 5_000 });
  const product = await buildProduct(tx, { variant: { pricePaisa: 10_000 } });
  return { branch, customerId, zoneId, variantId: product.variant.id };
}

const orderValues = (s: Awaited<ReturnType<typeof scene>>) => {
  const id = newId();
  return {
    id,
    number: `ORD-T-${id.slice(-8)}`,
    branchId: s.branch.id,
    customerId: s.customerId,
    contactName: "Online Shopper",
    contactPhone: "01711000000",
    fulfilment: "delivery" as const,
    address: { line: "12 College Road", area: "Sadar" },
    zoneId: s.zoneId,
    source: "web" as const,
    paymentMethod: "cod" as const,
    subtotalPaisa: 20_000,
    deliveryFeePaisa: 5_000,
    totalPaisa: 25_000,
    placedAt: new Date(),
  };
};

describe("online orders and SMS schema (task 5.1)", () => {
  it("keeps orders whole: totals add up, delivery needs an address, events are append-only", () =>
    withRollback(async (tx) => {
      const s = await scene(tx);
      const values = orderValues(s);
      await tx.insert(orders).values(values);
      await tx.insert(orderItems).values({
        id: newId(),
        orderId: values.id,
        lineNo: 1,
        variantId: s.variantId,
        qtyMilli: 2_000,
        unitPricePaisa: 10_000,
        lineTotalPaisa: 20_000,
      });
      const eventId = newId();
      await tx.insert(orderEvents).values({ id: eventId, orderId: values.id, status: "placed" });

      await expectPgError(tx, PG_ERROR.CHECK_VIOLATION, (sp) =>
        sp.insert(orders).values({ ...orderValues(s), totalPaisa: 1 }),
      );
      await expectPgError(tx, PG_ERROR.CHECK_VIOLATION, (sp) =>
        sp.insert(orders).values({ ...orderValues(s), address: null }),
      );
      await expectPgError(tx, PG_ERROR.CHECK_VIOLATION, (sp) =>
        sp.insert(orders).values({
          ...orderValues(s),
          fulfilment: "pickup",
          address: null,
          zoneId: null,
          deliveryFeePaisa: 0,
          totalPaisa: 20_000,
          status: "cancelled",
        }),
      );
      // The workflow moves the status; the number and the customer never change.
      await tx.update(orders).set({ status: "confirmed" }).where(eq(orders.id, values.id));
      await expectPgError(tx, PG_ERROR.IMMUTABLE_UPDATE, (sp) =>
        sp.update(orders).set({ number: "ORD-OTHER" }).where(eq(orders.id, values.id)),
      );
      await expectPgError(tx, PG_ERROR.IMMUTABLE_UPDATE, (sp) =>
        sp.update(orderItems).set({ unitPricePaisa: 1 }).where(eq(orderItems.orderId, values.id)),
      );
      await tx
        .update(orderItems)
        .set({ pickedMilli: 2_000, status: "picked" })
        .where(eq(orderItems.orderId, values.id));
      await expectPgError(tx, PG_ERROR.APPEND_ONLY, (sp) =>
        sp.update(orderEvents).set({ note: "x" }).where(eq(orderEvents.id, eventId)),
      );
      await expectPgError(tx, PG_ERROR.POSTED_DELETE, (sp) =>
        sp.delete(orders).where(eq(orders.id, values.id)),
      );
    }));

  it("checks slots and carts, and keeps the SMS log", () =>
    withRollback(async (tx) => {
      const s = await scene(tx);
      const slot = {
        id: newId(),
        branchId: s.branch.id,
        weekday: 1,
        startTime: "10:00",
        endTime: "12:00",
        capacity: 20,
      };
      await tx.insert(deliverySlots).values(slot);
      await expectPgError(tx, PG_ERROR.CHECK_VIOLATION, (sp) =>
        sp
          .insert(deliverySlots)
          .values({ ...slot, id: newId(), startTime: "13:00", endTime: "12:00" }),
      );
      await expectPgError(tx, PG_ERROR.UNIQUE_VIOLATION, (sp) =>
        sp.insert(deliverySlots).values({ ...slot, id: newId() }),
      );

      const expiresAt = new Date(Date.now() + 86_400_000);
      // A cart belongs to a customer or to an anonymous token, never both or neither.
      await expectPgError(tx, PG_ERROR.CHECK_VIOLATION, (sp) =>
        sp.insert(carts).values({ id: newId(), branchId: s.branch.id, expiresAt }),
      );
      const cartId = newId();
      await tx
        .insert(carts)
        .values({ id: cartId, customerId: s.customerId, branchId: s.branch.id, expiresAt });
      await expectPgError(tx, PG_ERROR.UNIQUE_VIOLATION, (sp) =>
        sp
          .insert(carts)
          .values({ id: newId(), customerId: s.customerId, branchId: s.branch.id, expiresAt }),
      );
      await tx
        .insert(cartItems)
        .values({ id: newId(), cartId, variantId: s.variantId, qtyMilli: 1000 });
      await expectPgError(tx, PG_ERROR.CHECK_VIOLATION, (sp) =>
        sp.insert(cartItems).values({ id: newId(), cartId, variantId: s.variantId, qtyMilli: 0 }),
      );
      // Emptying a cart removes its lines with it.
      await tx.delete(carts).where(eq(carts.id, cartId));
      expect(await tx.$count(cartItems, eq(cartItems.cartId, cartId))).toBe(0);

      const smsId = newId();
      await tx.insert(smsMessages).values({
        id: smsId,
        toPhone: "8801711000000",
        template: "otp",
        purpose: "otp",
        body: "Your SuperShop code is ******",
        provider: "log",
      });
      await tx
        .update(smsMessages)
        .set({ status: "sent", sentAt: new Date() })
        .where(eq(smsMessages.id, smsId));
      await expectPgError(tx, PG_ERROR.POSTED_DELETE, (sp) =>
        sp.delete(smsMessages).where(eq(smsMessages.id, smsId)),
      );
    }));
});

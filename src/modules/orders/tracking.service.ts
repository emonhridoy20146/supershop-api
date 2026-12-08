/**
 * The public tracking page of an order (ONL-15, D-172): opened from the signed link in the
 * "out for delivery" SMS. It shows the order's progress, the rider's first name and position
 * while they are on the way (when the branch shares it), or the courier's tracking — nothing
 * about the customer, the goods or the money.
 */
import { COURIER_PROVIDER_LABELS, type PublicOrderTrackingDto } from "@supershop/shared";
import { db } from "../../db/client";
import { notFound } from "../../lib/errors";
import * as bookings from "../couriers/bookings.service";
import { readOrderToken } from "../online-payments/pay-links";
import { findBranches } from "../org/branches.repository";
import { findBusiness } from "../org/business.repository";
import * as ordersRepository from "./orders.repository";
import { riderCallNumber } from "./masked-calls.service";
import { riderForCustomer } from "./rider.service";

export async function trackingPage(
  token: string,
  now = new Date(),
): Promise<PublicOrderTrackingDto> {
  const orderId = readOrderToken(token, "order-track");
  const order = orderId ? await ordersRepository.findOrder(db, orderId) : undefined;
  if (!order) throw notFound("Tracking link");
  const [business, [branch], events, parcels] = await Promise.all([
    findBusiness(db),
    findBranches(db, [order.branchId]),
    ordersRepository.eventsOf(db, order.id),
    order.fulfilment === "courier" ? bookings.ofOrders(db, [order.id]) : Promise.resolve(null),
  ]);
  const parcel = parcels?.get(order.id);
  return {
    shop: business?.name ?? "",
    orderNumber: order.number,
    branch: { name: branch?.name ?? "", phone: branch?.phone ?? null },
    status: order.status,
    fulfilment: order.fulfilment,
    placedAt: order.placedAt.toISOString(),
    etaAt: order.etaAt?.toISOString() ?? null,
    deliveredAt: order.deliveredAt?.toISOString() ?? null,
    events: events.map((event) => ({ status: event.status, at: new Date(event.at).toISOString() })),
    rider: await riderForCustomer(order, now),
    riderCallNumber: await riderCallNumber(order),
    courier: parcel
      ? {
          name: COURIER_PROVIDER_LABELS[parcel.courier],
          trackingCode: parcel.trackingCode,
          trackingUrl: parcel.trackingUrl,
        }
      : null,
  };
}

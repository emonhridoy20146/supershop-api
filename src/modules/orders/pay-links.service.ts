/**
 * PAY-12 (D-204): an order's payment link by WhatsApp or SMS, for phone and agent orders. Sent
 * when an order to be paid online is placed, and again by staff on request — to the order's
 * contact or to another payer's mobile, optionally with more time to pay. The channels are tried
 * in order until one sends (`payments.payLinkChannels`, or the ones staff choose). A pay link is
 * a service message: marketing consent does not hold it back.
 */
import {
  CONFLICT_REASONS,
  maskPhone,
  PAY_LINK_CHANNELS,
  type OrderPayLinkSentDto,
  type PayLinkChannel,
  type sendOrderPayLinkBodySchema,
} from "@supershop/shared";
import type { z } from "zod";
import { db } from "../../db/client";
import { conflictError, notFound } from "../../lib/errors";
import type { AuthedContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import { assertBranchInScope, isBranchVisible } from "../inventory/scope";
import { sendMessage } from "../messaging/messaging.service";
import * as onlinePayments from "../online-payments/intents.service";
import * as onlinePaymentsRepository from "../online-payments/online-payments.repository";
import { payUrl } from "../online-payments/pay-links";
import { getSetting } from "../org/settings.service";
import { smsMoney } from "../sms/sms.service";
import * as ordersRepository from "./orders.repository";
import type { OrderRow } from "./orders.repository";

const MS_PER_MINUTE = 60_000;

const isPayLinkChannel = (value: string): value is PayLinkChannel =>
  PAY_LINK_CHANNELS.some((channel) => channel === value);

/** Sends the pay link of an order waiting for its online payment; reports how it went. */
export async function deliver(
  order: OrderRow,
  input: { readonly channels?: readonly PayLinkChannel[]; readonly phone?: string },
  now = new Date(),
): Promise<Omit<OrderPayLinkSentDto, "orderId" | "payBy">> {
  const channels = input.channels ?? (await getSetting("payments.payLinkChannels", order.branchId));
  const phone = input.phone ?? order.contactPhone;
  const link = payUrl(order.id);
  const minutes = order.onlinePayBy
    ? Math.max(Math.round((order.onlinePayBy.getTime() - now.getTime()) / MS_PER_MINUTE), 0)
    : 0;
  const delivery = await sendMessage({
    template: "order_payment_link",
    values: {
      name: order.contactName,
      order: order.number,
      total: smsMoney(order.totalPaisa),
      link,
      minutes: String(minutes),
    },
    channels,
    // Another payer's number is not the customer's: their consent records do not apply.
    customerId: input.phone ? null : order.customerId,
    phone,
    branchId: order.branchId,
    related: { type: "order", id: order.id },
  });
  const attempts = delivery.attempts.flatMap((attempt) =>
    isPayLinkChannel(attempt.channel) ? [{ channel: attempt.channel, status: attempt.status }] : [],
  );
  const channel = delivery.channel && isPayLinkChannel(delivery.channel) ? delivery.channel : null;
  return { payUrl: link, channel, to: maskPhone(phone), attempts };
}

/** Staff send the pay link again (and may give more time); audited. */
export async function send(
  context: AuthedContext,
  id: string,
  body: z.output<typeof sendOrderPayLinkBodySchema>,
  now = new Date(),
): Promise<OrderPayLinkSentDto> {
  const order = await db.transaction(async (tx) => {
    const current = await ordersRepository.lockOrder(tx, id);
    if (!current || !isBranchVisible(context, current.branchId)) throw notFound("Order");
    assertBranchInScope(context, current.branchId);
    const intents = await onlinePaymentsRepository.lockIntentsOfOrder(tx, current.id);
    const payment = onlinePayments.onlinePaymentOf(current, intents, now);
    if (payment?.status !== "awaiting") {
      throw conflictError(
        CONFLICT_REASONS.INVALID_STATE,
        payment ? "This order is not waiting for its payment" : "This order is not paid online",
        { status: payment?.status ?? null },
      );
    }
    if (body.extendMinutes === undefined) return current;
    const wanted = new Date(now.getTime() + body.extendMinutes * MS_PER_MINUTE);
    const payBy =
      current.onlinePayBy && current.onlinePayBy > wanted ? current.onlinePayBy : wanted;
    await ordersRepository.updateOrder(tx, current.id, { onlinePayBy: payBy });
    return { ...current, onlinePayBy: payBy };
  });
  const sent = await deliver(
    order,
    {
      ...(body.channels ? { channels: body.channels } : {}),
      ...(body.phone ? { phone: body.phone } : {}),
    },
    now,
  );
  await db.transaction((tx) =>
    audit.record(tx, context, {
      action: "order.payment_link_sent",
      entityType: "order",
      entityId: order.id,
      branchId: order.branchId,
      after: {
        to: sent.to,
        otherPayer: body.phone !== undefined,
        channel: sent.channel,
        payBy: order.onlinePayBy?.toISOString() ?? null,
      },
    }),
  );
  return { orderId: order.id, payBy: order.onlinePayBy?.toISOString() ?? null, ...sent };
}

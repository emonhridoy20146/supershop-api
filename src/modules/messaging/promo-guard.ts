/**
 * NTF-06 (D-212): the checks every promotional (marketing) message passes, on every channel,
 * just before it is sent — the send window, one a customer a day, and the do-not-call list for
 * numbers. Campaign dispatch checks first and waits instead of dropping; this is the last wall
 * for any other sender.
 */
import {
  businessDateEnd,
  businessDateOf,
  isInSendWindow,
  nextSendWindowStart,
  PROMO_MESSAGES_PER_DAY,
  type MessageChannel,
} from "@supershop/shared";
import { db } from "../../db/client";
import { getSetting } from "../org/settings.service";
import { onDoNotCallList, promosToday } from "./do-not-call.repository";

const PHONE_CHANNELS: ReadonlySet<MessageChannel> = new Set(["sms", "whatsapp"]);

export const PROMO_PROBLEMS = {
  window: "Outside the promotional send window",
  doNotCall: "The number is on the do-not-call list",
  daily: "The customer already had a promotional message today",
} as const;

/** Why this promotional message may not go now, if it may not. */
export async function promoProblem(
  input: {
    readonly channel: MessageChannel;
    readonly customerId: string | null;
    readonly phone: string | null;
  },
  now = new Date(),
): Promise<string | null> {
  if (!isInSendWindow(now, await getSetting("sms.promoSendWindow", undefined, db))) {
    return PROMO_PROBLEMS.window;
  }
  if (
    input.phone &&
    PHONE_CHANNELS.has(input.channel) &&
    (await onDoNotCallList(db, input.phone))
  ) {
    return PROMO_PROBLEMS.doNotCall;
  }
  const sent = await promosToday(db, { customerId: input.customerId, phone: input.phone }, now);
  return sent >= PROMO_MESSAGES_PER_DAY ? PROMO_PROBLEMS.daily : null;
}

/** When the next day's window opens: where a message waits once today's message has gone. */
export async function tomorrowsWindow(now: Date): Promise<Date> {
  const window = await getSetting("sms.promoSendWindow", undefined, db);
  return nextSendWindowStart(businessDateEnd(businessDateOf(now)), window);
}

/** Whether promotional messages may go out at all now. */
export async function promoWindowOpen(now: Date): Promise<boolean> {
  return isInSendWindow(now, await getSetting("sms.promoSendWindow", undefined, db));
}

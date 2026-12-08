/**
 * MKT-03 opt-out (D-168): the "Stop" link in every campaign and automation message. Opening it
 * shows the state; confirming records a withdrawal of marketing consent (source
 * `unsubscribe_link`, no user) on every channel unless the customer narrows it to the link's one.
 */
import { consentAllows, type UnsubscribeResultDto } from "@supershop/shared";
import { db } from "../../db/client";
import { notFound } from "../../lib/errors";
import { systemContext } from "../../lib/request-context";
import * as consents from "../messaging/consents.service";
import { recordConsentIn } from "../messaging/messaging.service";
import { shopName } from "../sms/sms.service";
import { readUnsubscribeToken } from "./links";

function decode(token: string) {
  const found = readUnsubscribeToken(token);
  if (!found) throw notFound("Link");
  return found;
}

export async function view(token: string): Promise<UnsubscribeResultDto> {
  const { customerId, channel } = decode(token);
  const events = await consents.effectiveEventsOf(db, customerId);
  return {
    shop: await shopName(),
    channel,
    unsubscribed: !consentAllows(events, "marketing", channel),
  };
}

export async function confirm(token: string, everyChannel: boolean): Promise<UnsubscribeResultDto> {
  const { customerId, channel } = decode(token);
  const events = await consents.effectiveEventsOf(db, customerId);
  if (everyChannel || consentAllows(events, "marketing", channel)) {
    await db.transaction((tx) =>
      recordConsentIn(tx, systemContext(`unsubscribe:${customerId}`), {
        customerId,
        purpose: "marketing",
        channel: everyChannel ? null : channel,
        action: "withdraw",
        source: "unsubscribe_link",
        note: "Unsubscribe link",
      }),
    );
  }
  return view(token);
}

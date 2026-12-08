/**
 * CUS-08 (D-197): replies to the shop's SMS number. STOP / UNSUBSCRIBE / NO / বন্ধ withdraw
 * marketing on every channel, STOP ALL / বন্ধ সব also profiling and loyalty, START / SUBSCRIBE /
 * চালু give marketing on SMS (not for a minor: a guardian must). Every reply is logged once, by the
 * gateway's id, in the append-only `inbound_sms`.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import {
  consentKeywordOf,
  normalizeBdPhone,
  type InboundSmsResultDto,
  type inboundSmsBodySchema,
} from "@supershop/shared";
import type { z } from "zod";
import { env } from "../../config/env";
import { db } from "../../db/client";
import { isPgError, PG_ERROR } from "../../db/errors";
import { inboundSms } from "../../db/schema";
import { newId } from "../../lib/ids";
import { systemContext } from "../../lib/request-context";
import { customerIdOf, needsGuardian, recordConsentIn } from "./messaging.service";

/** Bangladesh numbers come as 8801XXXXXXXXX or +8801…; the country code is "88". */
const COUNTRY_PREFIX = "88";
const MAX_LOGGED_TEXT = 160;

function digest(value: string): Buffer {
  return createHash("sha256").update(value).digest();
}

/** Whether the hook is on and the gateway sent the right secret (compared in constant time). */
export function inboundSecretValid(sent: string | undefined): boolean | null {
  if (!env.SMS_INBOUND_SECRET) return null;
  return sent !== undefined && timingSafeEqual(digest(sent), digest(env.SMS_INBOUND_SECRET));
}

/**
 * The number without a leading plus: "+8801711000000" → "8801711000000".
 * https://regex101.com/?regex=%5E%5C%2B&testString=%2B8801711000000
 */
function localNumber(from: string): string | null {
  const digits = from.replace(/^\+/, "");
  return normalizeBdPhone(digits.startsWith(COUNTRY_PREFIX) ? digits.slice(2) : digits);
}

export async function handleInboundSms(
  body: z.output<typeof inboundSmsBodySchema>,
): Promise<InboundSmsResultDto> {
  const context = systemContext(`webhook:sms:${newId()}`);
  const phone = localNumber(body.from);
  const keyword = consentKeywordOf(body.text);
  const customerId = phone ? await customerIdOf(db, phone) : null;
  const blocked =
    keyword !== null &&
    customerId !== null &&
    keyword.action === "grant" &&
    (await needsGuardian(db, {
      customerId,
      purpose: "marketing",
      action: "grant",
      guardian: null,
    }));
  const outcome = ((): InboundSmsResultDto["outcome"] => {
    if (keyword === null) return "no_keyword";
    if (customerId === null) return "unknown_number";
    return blocked ? "guardian_required" : "consent";
  })();
  try {
    return await db.transaction(async (tx) => {
      await tx.insert(inboundSms).values({
        id: newId(),
        providerRef: body.id,
        phone: phone ?? body.from,
        body: body.text.slice(0, MAX_LOGGED_TEXT),
        outcome,
        customerId,
      });
      if (outcome !== "consent" || keyword === null || customerId === null) {
        return { outcome, consents: 0 };
      }
      await keyword.purposes.reduce(async (previous, purpose) => {
        await previous;
        await recordConsentIn(tx, context, {
          customerId,
          purpose,
          channel: keyword.everyChannel ? null : "sms",
          action: keyword.action,
          source: "sms_reply",
          note: `Replied ${body.text.trim().slice(0, 40)}`,
        });
      }, Promise.resolve());
      return { outcome, consents: keyword.purposes.length };
    });
  } catch (error) {
    if (isPgError(error, PG_ERROR.UNIQUE_VIOLATION)) return { outcome: "duplicate", consents: 0 };
    throw error;
  }
}

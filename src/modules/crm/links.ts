/**
 * Public links in campaign messages (D-168): the unsubscribe link (opt-out, MKT-03) is signed, not
 * stored — HMAC over the customer and channel with `SESSION_SECRET`; a feedback link (MKT-10) is a
 * random token whose SHA-256 is stored in `feedback_requests`.
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { MESSAGE_CHANNELS, type MessageChannel } from "@supershop/shared";
import { env } from "../../config/env";

const SIGNATURE_HEX = 24;

function signature(payload: string): string {
  return createHmac("sha256", env.SESSION_SECRET)
    .update(`unsubscribe:${payload}`)
    .digest("hex")
    .slice(0, SIGNATURE_HEX);
}

/** `<customer id without dashes><channel index><signature>` — URL-safe, no state. */
export function unsubscribeToken(customerId: string, channel: MessageChannel): string {
  const payload = `${customerId.replace(/-/g, "")}${String(MESSAGE_CHANNELS.indexOf(channel))}`;
  return `${payload}${signature(payload)}`;
}

export function readUnsubscribeToken(
  token: string,
): { customerId: string; channel: MessageChannel } | null {
  if (!/^[0-9a-f]{32}[0-9][0-9a-f]{24}$/.test(token)) return null;
  const payload = token.slice(0, 33);
  const given = Buffer.from(token.slice(33), "utf8");
  const expected = Buffer.from(signature(payload), "utf8");
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  const channel = MESSAGE_CHANNELS[Number(payload.charAt(32))];
  if (!channel) return null;
  const hex = payload.slice(0, 32);
  const customerId = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  return { customerId, channel };
}

export function publicUrl(path: string): string {
  return `${env.PUBLIC_WEB_URL.replace(/\/$/, "")}${path}`;
}

/** A new feedback token and its hash (only the hash is kept). */
export function newFeedbackToken(): { token: string; hash: string } {
  const token = randomBytes(24).toString("base64url");
  return { token, hash: hashFeedbackToken(token) };
}

export function hashFeedbackToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

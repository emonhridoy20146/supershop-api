/**
 * ONL-14 (D-170): the pay page of an order is a signed link, not stored — HMAC over the order id
 * with `SESSION_SECRET`. The customer who placed the order and anyone they forward the link to can
 * pay it; it shows the order number, the amount and the branch, nothing else.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import { env } from "../../config/env";

const SIGNATURE_HEX = 24;
const UUID_HEX = 32;
/**
 * 32 hex digits of the order id, then 24 of the signature. Matches "0193…" (56 hex digits);
 * rejects anything shorter or with other characters.
 * https://regex101.com/?regex=%5E%5B0-9a-f%5D%7B56%7D%24&testString=0193
 */
const TOKEN_PATTERN = /^[0-9a-f]{56}$/;
/**
 * The dashes of a UUID. Matches "-" in "0193-…".
 * https://regex101.com/?regex=-&testString=01935b2a-6c3e
 */
const DASHES = /-/g;
/** UUID groups are 8-4-4-4-12 hex digits; where each dash goes back into the 32. */
const UUID_GROUP_ENDS: readonly number[] = [8, 12, 16, 20];
/**
 * One trailing slash. Matches the "/" of "https://shop.example/"; leaves "https://shop.example".
 * https://regex101.com/?regex=%5C%2F%24&testString=https%3A%2F%2Fshop.example%2F
 */
const TRAILING_SLASH = /\/$/;

const base = (url: string) => url.replace(TRAILING_SLASH, "");

/** What a signed order link opens: its pay page or (ONL-15, D-172) its tracking page. */
export type OrderLinkPurpose = "order-pay" | "order-track";

function signature(payload: string, purpose: OrderLinkPurpose): string {
  return createHmac("sha256", env.SESSION_SECRET)
    .update(`${purpose}:${payload}`)
    .digest("hex")
    .slice(0, SIGNATURE_HEX);
}

export function orderToken(orderId: string, purpose: OrderLinkPurpose): string {
  const payload = orderId.replace(DASHES, "");
  return `${payload}${signature(payload, purpose)}`;
}

export const payToken = (orderId: string): string => orderToken(orderId, "order-pay");

/** The order id of a genuine token for that purpose, else null. */
export function readOrderToken(token: string, purpose: OrderLinkPurpose): string | null {
  if (!TOKEN_PATTERN.test(token)) return null;
  const payload = token.slice(0, UUID_HEX);
  const given = Buffer.from(token.slice(UUID_HEX), "utf8");
  const expected = Buffer.from(signature(payload, purpose), "utf8");
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  const ends = [...UUID_GROUP_ENDS, UUID_HEX];
  return ends.map((end, index) => payload.slice(index === 0 ? 0 : ends[index - 1], end)).join("-");
}

export const readPayToken = (token: string): string | null => readOrderToken(token, "order-pay");

/** ONL-15 (D-172): the public tracking page of an order. */
export function trackUrl(orderId: string): string {
  return `${base(env.PUBLIC_WEB_URL)}/track/${orderToken(orderId, "order-track")}`;
}

/** CRD-19 (D-201): where a customer lands after paying dues; the page reads the attempt by reference. */
export function repaymentResultUrl(reference: string): string {
  return `${base(env.PUBLIC_WEB_URL)}/repay/result?ref=${reference}`;
}

export function payUrl(orderId: string): string {
  return `${base(env.PUBLIC_WEB_URL)}/pay/${payToken(orderId)}`;
}

/** Where a gateway sends the customer back (`ref` is the attempt's reference). */
export function returnUrl(gateway: string, reference: string): string {
  return `${base(env.PUBLIC_API_URL)}/api/v1/public/payments/${gateway}/return?ref=${reference}`;
}

export function notifyUrl(gateway: string): string {
  return `${base(env.PUBLIC_API_URL)}/api/v1/public/payments/${gateway}/notify`;
}

/**
 * ONL-15 (D-172): the code the customer gives the rider at the door. Four random digits, sent by
 * SMS when the order goes out; only an HMAC of it is stored. Five wrong tries lock it (the rider
 * then proves the delivery with a photo, where the branch allows one).
 */
import { createHmac, randomInt, timingSafeEqual } from "node:crypto";
import { env } from "../../config/env";

const CODE_DIGITS = 4;
const CODE_RANGE = 10 ** CODE_DIGITS;
export const MAX_CODE_ATTEMPTS = 5;

export const newDeliveryCode = (): string =>
  String(randomInt(0, CODE_RANGE)).padStart(CODE_DIGITS, "0");

export const hashDeliveryCode = (orderId: string, code: string): string =>
  createHmac("sha256", env.SESSION_SECRET).update(`delivery-code:${orderId}:${code}`).digest("hex");

export function deliveryCodeMatches(orderId: string, code: string, hash: string): boolean {
  const given = Buffer.from(hashDeliveryCode(orderId, code), "utf8");
  const expected = Buffer.from(hash, "utf8");
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/** Personal coupon codes for segments, campaigns and automations (MKT-08, D-168). */
import { randomInt } from "node:crypto";
import type { DbOrTx, Tx } from "../../db/client";
import { newId } from "../../lib/ids";
import * as repository from "./segments.repository";

/** No 0/O or 1/I, so codes read out over the phone survive. */
const CODE_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";

export function randomCode(prefix: string): string {
  let tail = "";
  for (let i = 0; i < 8; i += 1) tail += CODE_ALPHABET.charAt(randomInt(CODE_ALPHABET.length));
  return `${prefix}-${tail}`;
}

/** `count` new codes no coupon has yet. */
export async function uniqueCodes(
  database: DbOrTx,
  prefix: string,
  count: number,
): Promise<string[]> {
  const codes = new Set<string>();
  while (codes.size < count) {
    const wanted = Array.from({ length: count - codes.size }, () => randomCode(prefix));
    const taken = await repository.codesTaken(database, wanted);
    for (const code of wanted) if (!taken.has(code)) codes.add(code);
  }
  return [...codes];
}

/** A prefix from a campaign's name: its first letters and digits, else OFFER. */
export function prefixFrom(name: string): string {
  const letters = name
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "")
    .slice(0, 6);
  return letters.length >= 2 ? letters : "OFFER";
}

/** One single-use coupon of the promotion for the customer, valid `validDays` from now. */
export async function issuePersonalCoupon(
  tx: Tx,
  options: {
    readonly promotionId: string;
    readonly customerId: string;
    readonly prefix: string;
    readonly validDays: number;
    readonly now: Date;
  },
): Promise<{ id: string; code: string; validTo: Date }> {
  const [unique] = await uniqueCodes(tx, options.prefix, 1);
  const code = unique ?? randomCode(options.prefix);
  const id = newId();
  const validTo = new Date(options.now.getTime() + options.validDays * 86_400_000);
  await repository.insertCoupons(tx, [
    {
      id,
      code,
      promotionId: options.promotionId,
      customerId: options.customerId,
      maxUses: 1,
      maxUsesPerCustomer: 1,
      minBillPaisa: 0,
      validFrom: options.now,
      validTo,
      createdAt: options.now,
      updatedAt: options.now,
      createdBy: null,
      updatedBy: null,
    },
  ]);
  return { id, code, validTo };
}

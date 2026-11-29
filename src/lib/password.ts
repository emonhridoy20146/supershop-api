import { randomBytes } from "node:crypto";
import argon2 from "argon2";

/**
 * argon2id for passwords and PINs (docs/06-security.md §1): ≥ 19 MiB memory, ≥ 2 iterations
 * (the OWASP minimum profile). Raising these later is safe: `secretNeedsRehash` tells the login
 * flow to upgrade a hash when the user next signs in.
 */
const OPTIONS = {
  type: argon2.argon2id,
  memoryCost: 19_456,
  timeCost: 2,
  parallelism: 1,
} as const;

export function hashSecret(secret: string): Promise<string> {
  return argon2.hash(secret, OPTIONS);
}

/** False for a wrong secret and for a malformed hash; never throws. */
export async function verifySecret(hash: string, secret: string): Promise<boolean> {
  try {
    return await argon2.verify(hash, secret);
  } catch {
    return false;
  }
}

export function secretNeedsRehash(hash: string): boolean {
  return argon2.needsRehash(hash, OPTIONS);
}

let dummyHash: Promise<string> | undefined;

/**
 * Spends the same time as a real verification when there is no account or no password, so the
 * response time does not reveal whether an account exists. Always false.
 */
export async function verifyAgainstDummy(secret: string): Promise<false> {
  dummyHash ??= hashSecret(randomBytes(32).toString("base64url"));
  await verifySecret(await dummyHash, secret);
  return false;
}

/** A random password that satisfies the staff password policy (used for bootstrap and resets). */
export function generatePassword(): string {
  return randomBytes(15).toString("base64url");
}
